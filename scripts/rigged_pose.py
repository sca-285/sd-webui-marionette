"""Marionette: a 3D posing editor for rigged models (GLB / VRM / FBX).

Works on Forge, reForge and Forge Neo (and A1111). The editor is a static
Three.js app served by the WebUI's FastAPI server and embedded via iframe, so it
does not depend on the Gradio version each fork ships.
"""
import base64
import io
import json
import os
import sys
import threading

import gradio as gr
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from modules import paths, script_callbacks, scripts

EXT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(EXT_DIR, "web")
if EXT_DIR not in sys.path:
    sys.path.append(EXT_DIR)


class _FreshStatic(StaticFiles):
    """The editor's own files. The page is loaded from /rigged-pose/v<version>/,
    a path that changes with every update of the extension, so a browser can
    never mix cached modules of an older version with new ones; the version
    segment is dropped here. Every file is also revalidated (no-cache)."""

    async def get_response(self, path, scope):
        parts = path.replace("\\", "/").split("/", 1)
        if len(parts) == 2 and parts[0][:1] == "v" and parts[0][1:].isdigit():
            path = parts[1]
        resp = await super().get_response(path, scope)
        resp.headers["Cache-Control"] = "no-cache"
        return resp


def _web_version():
    # Newest file time under web/: changes whenever the extension is updated.
    newest = 0
    for root, _dirs, files in os.walk(WEB_DIR):
        for f in files:
            try:
                newest = max(newest, os.path.getmtime(os.path.join(root, f)))
            except OSError:
                pass
    return str(int(newest))


MODEL_DIRS = {
    "ext": os.path.join(EXT_DIR, "models"),
    "user": os.path.join(paths.models_path, "RiggedPose"),
}
MODEL_EXTS = (".glb", ".gltf", ".vrm", ".fbx")


def list_models():
    out = []
    for key, root in MODEL_DIRS.items():
        if not os.path.isdir(root):
            continue
        for dirpath, _dirs, files in os.walk(root):
            for name in sorted(files):
                if not name.lower().endswith(MODEL_EXTS):
                    continue
                rel = os.path.relpath(os.path.join(dirpath, name), root).replace(os.sep, "/")
                out.append({"name": rel, "url": f"../rigged-pose-files/{key}/{rel}"})
    return out


# ---------------------------------------------------------------- pose detection
# Forge / reForge / Neo ship ControlNet without the /controlnet/detect API, so
# the editor asks us instead. We call whatever OpenPose / DWPose annotator the
# WebUI already has (Forge's legacy preprocessors or sd-webui-controlnet), or the
# controlnet_aux package, and answer with OpenPose JSON (pixel coordinates).

_det_lock = threading.Lock()
_detectors = {}


def _annotator_roots():
    base = getattr(paths, "script_path", os.getcwd())
    roots = []
    for parent in ("extensions-builtin", "extensions"):
        d = os.path.join(base, parent)
        if not os.path.isdir(d):
            continue
        for name in sorted(os.listdir(d)):
            root = os.path.join(d, name)
            if os.path.isfile(os.path.join(root, "annotator", "openpose", "__init__.py")):
                roots.append(root)
    # Forge's legacy preprocessors first, then anything else that has them.
    roots.sort(key=lambda r: 0 if "forge_legacy_preprocessors" in r else 1)
    return roots


def _annotator_detector():
    try:
        from annotator.openpose import OpenposeDetector  # noqa: F401
    except Exception:
        for root in _annotator_roots():
            if root not in sys.path:
                sys.path.insert(0, root)
            try:
                from annotator.openpose import OpenposeDetector  # noqa: F811
                break
            except Exception:
                continue
        else:
            return None
    from annotator.openpose import OpenposeDetector
    return OpenposeDetector()


def _detect_annotator(img, dw, hands, face):
    det = _detectors.get("annotator")
    if det is None:
        det = _annotator_detector()
        if det is None:
            raise RuntimeError("no OpenPose annotator found in the WebUI")
        _detectors["annotator"] = det
    out = {}

    def cb(poses):
        out["poses"] = json.loads(poses) if isinstance(poses, str) else poses

    try:
        det(img, include_body=True, include_hand=hands, include_face=face, use_dw_pose=dw, json_pose_callback=cb)
    except TypeError:  # older annotators without DW / json callback arguments
        det(img, include_body=True, include_hand=hands, include_face=face, json_pose_callback=cb)
    if "poses" not in out:
        raise RuntimeError("the annotator returned no keypoints")
    return out["poses"]


def _detect_aux(img, hands, face):
    det = _detectors.get("aux")
    if det is None:
        from controlnet_aux import OpenposeDetector as AuxDetector
        det = AuxDetector.from_pretrained("lllyasviel/Annotators")
        _detectors["aux"] = det
    H, W = img.shape[:2]
    poses = det.detect_poses(img, include_hand=hands, include_face=face)

    def flat(kps, n):
        vals = []
        for i in range(n):
            k = kps[i] if kps is not None and i < len(kps) else None
            vals += [float(k.x) * W, float(k.y) * H, float(getattr(k, "score", 1.0) or 1.0)] if k is not None else [0.0, 0.0, 0.0]
        return vals

    people = []
    for p in poses:
        people.append({
            "pose_keypoints_2d": flat(p.body.keypoints, 18),
            "hand_left_keypoints_2d": flat(p.left_hand, 21) if p.left_hand else [],
            "hand_right_keypoints_2d": flat(p.right_hand, 21) if p.right_hand else [],
            "face_keypoints_2d": flat(p.face, 70) if p.face else [],
        })
    return {"people": people, "canvas_width": W, "canvas_height": H}


def detect_pose(data):
    import numpy as np
    from PIL import Image

    raw = data.get("image", "")
    if "," in raw[:100]:
        raw = raw.split(",", 1)[1]
    img = Image.open(io.BytesIO(base64.b64decode(raw))).convert("RGB")
    limit = int(data.get("max_side", 1024))
    if max(img.size) > limit:
        img.thumbnail((limit, limit))
    arr = np.array(img)
    hands, face = bool(data.get("hands", True)), bool(data.get("face", True))
    errors = []
    if data.get("engine") == "sam3d":
        # SAM 3D Body: DWPose first only to find each person's box, then the
        # 3D body. Any failure falls back to the DWPose answer.
        res = _detect_2d(arr, hands, face, errors)
        try:
            from lib_marionette_sam3d import boxes_from_openpose, detect as sam3d_detect
            boxes = boxes_from_openpose(res.get("pose"), arr.shape[1], arr.shape[0]) if res.get("ok") else None
            with _det_lock:
                pose3d = sam3d_detect(arr, boxes, hands, data.get("sam3d_model"))
            if pose3d["people"]:
                out = dict(res) if res.get("ok") else {"ok": True, "pose": None}
                out.update(detector="sam3d_body", pose3d=pose3d)
                return out
            errors.append("sam3d_body: no person found")
        except Exception as e:
            errors.append(f"sam3d_body: {e}")
        if res.get("ok"):
            res["warning"] = "SAM 3D Body failed, used " + res.get("detector", "DWPose") + ": " + errors[-1]
            return res
        return {"ok": False, "error": "; ".join(errors)}
    return _detect_2d(arr, hands, face, errors)


def _detect_2d(arr, hands, face, errors):
    with _det_lock:
        for name, fn in (("dwpose", lambda: _detect_annotator(arr, True, hands, face)),
                         ("openpose", lambda: _detect_annotator(arr, False, hands, face)),
                         ("controlnet_aux", lambda: _detect_aux(arr, hands, face))):
            try:
                poses = fn()
                if poses and poses.get("people") is not None:
                    poses.setdefault("canvas_width", arr.shape[1])
                    poses.setdefault("canvas_height", arr.shape[0])
                    return {"ok": True, "detector": name, "pose": poses}
            except Exception as e:  # try the next detector
                errors.append(f"{name}: {e}")
    return {"ok": False, "error": "; ".join(errors) or "no detector available"}


def on_app_started(_demo, app):
    routes = app.router.routes
    first_new = len(routes)

    @app.get("/rigged-pose-api/models")
    def _models():
        return JSONResponse(list_models())

    @app.get("/rigged-pose-api/engines")
    def _engines():
        try:
            from lib_marionette_sam3d import status
            sam3d = status()
        except Exception as e:
            sam3d = {"available": False, "models": [], "reason": str(e)}
        return JSONResponse({"dwpose": {"available": True}, "sam3d": sam3d})

    @app.post("/rigged-pose-api/detect")
    def _detect(payload: dict):
        try:
            res = detect_pose(payload)
        except Exception as e:
            res = {"ok": False, "error": str(e)}
        return JSONResponse(res, status_code=200 if res.get("ok") else 422)

    for key, root in MODEL_DIRS.items():
        os.makedirs(root, exist_ok=True)
        app.mount(f"/rigged-pose-files/{key}", StaticFiles(directory=root), name=f"rigged-pose-files-{key}")
    app.mount("/rigged-pose", _FreshStatic(directory=WEB_DIR, html=True), name="rigged-pose")

    # Move our routes ahead of any catch-all route the Gradio app registered.
    ours = routes[first_new:]
    del routes[first_new:]
    routes[0:0] = ours


def frame_html(ctx, height):
    # data-src: the bridge script only loads the iframe once it becomes visible,
    # so closed accordions don't each hold a WebGL context.
    return (
        f'<iframe class="rigged-pose-frame" data-src="rigged-pose/v{_web_version()}/index.html?ctx={ctx}" '
        f'style="width:100%;height:{height};border:0;border-radius:8px;display:block" '
        f'allow="clipboard-write"></iframe>'
    )


def on_ui_tabs():
    with gr.Blocks(analytics_enabled=False) as tab:
        gr.HTML(frame_html("tab", "calc(100vh - 160px)"), elem_id="rigged_pose_tab_frame")
    return [(tab, "Marionette", "rigged_pose")]


script_callbacks.on_app_started(on_app_started)
script_callbacks.on_ui_tabs(on_ui_tabs)


class RiggedPoseScript(scripts.Script):
    def title(self):
        return "Marionette 3D Pose"

    def show(self, is_img2img):
        return scripts.AlwaysVisible

    def ui(self, is_img2img):
        tab = "img2img" if is_img2img else "txt2img"
        with gr.Accordion("Marionette 3D Pose", open=False, elem_id=f"rigged_pose_{tab}"):
            gr.HTML(frame_html(tab, "720px"))
            with gr.Row():
                auto_tags = gr.Checkbox(
                    label="Append camera shot tags to the prompt on Generate",
                    value=False,
                    elem_id=f"rigged_pose_autotags_{tab}",
                )
            # Hidden through CSS rather than visible=False: Gradio 4 does not
            # render invisible components, and the bridge needs the textarea.
            state = gr.Textbox(
                value="{}",
                show_label=False,
                elem_id=f"rigged_pose_state_{tab}",
                elem_classes=["rigged-pose-hidden"],
            )
        with gr.Accordion("Marionette Cast", open=False, elem_id=f"marionette_cast_{tab}"):
            gr.Markdown(
                "Each character's **Cast prompt** (Marionette, Model tab) acts only on that figure, "
                "LoRAs included (`<lora:name:0.8>`). Masks come from the figures as seen by the shot camera. "
                "The main prompt is the scene: it leads every character and fills the background."
            )
            with gr.Row():
                cast_on = gr.Checkbox(label="Enable", value=False, elem_id=f"marionette_cast_on_{tab}")
                cast_common = gr.Checkbox(label="Main prompt leads each character's prompt", value=True)
            with gr.Row():
                cast_until = gr.Slider(0.3, 1.0, value=0.75, step=0.05, label="Characters apart until (share of steps)")
                cast_final_lora = gr.Slider(0.0, 1.0, value=0.35, step=0.05, label="Character LoRAs at the last step")
                cast_final_prompt = gr.Slider(0.0, 1.0, value=0.0, step=0.05, label="Character prompts at the last step")
            with gr.Row():
                cast_feather = gr.Slider(0, 32, value=6, step=1, label="Mask feather (px)")
                cast_grow = gr.Slider(0, 24, value=4, step=1, label="Mask grow (px)")
        self.infotext_fields = []
        return [auto_tags, state, cast_on, cast_common, cast_until, cast_final_lora, cast_final_prompt, cast_feather, cast_grow]

    @staticmethod
    def _tags(state):
        try:
            return (json.loads(state or "{}").get("tags") or "").strip()
        except (ValueError, AttributeError):
            return ""

    @staticmethod
    def _append(prompt, tags):
        if not tags or tags in (prompt or ""):
            return prompt
        prompt = (prompt or "").rstrip().rstrip(",")
        return f"{prompt}, {tags}" if prompt else tags

    def before_process(self, p, auto_tags=False, state="{}", *args):
        tags = self._tags(state)
        if not auto_tags or not tags:
            return
        p.prompt = self._append(p.prompt, tags)
        if getattr(p, "hr_prompt", None):
            p.hr_prompt = self._append(p.hr_prompt, tags)
        p.extra_generation_params["Marionette shot"] = tags

    # ------------------------------------------------------------ Marionette Cast
    @staticmethod
    def _cast_args(args):
        keys = ("on", "common", "until", "final_lora", "final_prompt", "feather", "grow")
        defaults = (True, True, 0.75, 0.35, 0.0, 6, 4)
        return dict(zip(keys, list(args[: len(keys)]) + list(defaults[len(args):])))

    def _cast_plan(self, p, state, args):
        a = self._cast_args(args)
        if not a["on"]:
            return None
        try:
            cast = json.loads(state or "{}").get("cast") or {}
        except (ValueError, AttributeError):
            return None
        chars = [c for c in cast.get("characters") or [] if (c.get("prompt") or "").strip()]
        if not chars or not cast.get("regions"):
            return None
        return {"args": a, "characters": chars, "regions": cast["regions"], "cache": {}}

    def postprocess_batch(self, p, *args, **kwargs):
        self._cast_stop(p)

    def postprocess(self, p, processed, *args):
        self._cast_stop(p)

    @staticmethod
    def _cast_stop(p=None):
        """Remove the hooks of this image (or of every cast left over by an
        interrupted generation, when p is None)."""
        plan = getattr(p, "_marionette_cast", None) if p is not None else None
        for cast in ([plan["active"]] if plan and plan.get("active") else list(_ACTIVE)):
            cast.remove()
            cast.latent_hw = None
            _ACTIVE.discard(cast)
        if plan:
            plan["active"] = None

    def process_before_every_sampling(self, p, *args, **kwargs):
        plan = getattr(p, "_marionette_cast", None)
        if not plan:
            return
        try:
            self._cast_start(p, plan, kwargs.get("x"))
        except Exception as e:
            import traceback
            traceback.print_exc()
            print(f"[Marionette Cast] disabled for this image: {e}")
            self._cast_stop(p)

    def _cast_start(self, p, plan, x):
        from lib_marionette_cast import host
        from lib_marionette_cast.regional import Cast, Region, masks_from_regions
        from PIL import Image

        self._cast_stop(p)
        a = plan["args"]
        H, W = (x.shape[-2], x.shape[-1]) if x is not None else (p.height // 8, p.width // 8)
        unet = p.sd_model.forge_objects.unet
        cache = plan["cache"]
        if "img" not in cache:
            data = plan["regions"].split(",", 1)[-1]
            cache["img"] = Image.open(io.BytesIO(base64.b64decode(data))).convert("RGB")
        img = cache["img"]
        scale = img.width / max(1, W * 8)
        masks = masks_from_regions(img, [c.get("color") or [255, 255, 255] for c in plan["characters"]], (W, H),
                                   feather=float(a["feather"]) * scale, grow=int(round(float(a["grow"]) * scale)))
        prompt = (getattr(p, "prompts", None) or [p.prompt])[0]
        main, _ = host.split_prompt(prompt)
        modules = host.unet_modules(unet)
        regions = []
        for c, m in zip(plan["characters"], masks):
            if float(m.max()) <= 0:
                print(f"[Marionette Cast] {c.get('name')}: not visible in the shot, skipped")
                continue
            text, loras = host.split_prompt(c["prompt"])
            files = []
            for name, te, un in loras:
                path = host.find_lora(name)
                if path is None:
                    print(f"[Marionette Cast] {c.get('name')}: LoRA '{name}' not found")
                    continue
                files.append((path, te, un))
            full = f"{main.strip().rstrip(',')}, {text.strip()}" if a["common"] and main.strip() else text
            key = ("ctx", full, tuple((f, te) for f, te, _ in files))
            if key not in cache:
                cache[key] = host.encode(p, full, [(f, te) for f, te, _ in files])
            deltas = {}
            for path, te, un in files:
                dk = ("lora", path, un, id(unet.model))
                if dk not in cache:
                    cache[dk] = host.lora_deltas(unet, host.read_lora(path), un, modules)
                for name, d in cache[dk].items():
                    if name in deltas:  # two LoRAs on one layer: add them
                        prev = deltas[name]
                        deltas[name] = _Sum(prev, d)
                    else:
                        deltas[name] = d
            regions.append(Region(c.get("name") or "character", m, cache[key], deltas))
        if not regions:
            return
        cast = Cast(regions, until=float(a["until"]), final_prompt=float(a["final_prompt"]),
                    final_lora=float(a["final_lora"]), progress=host.progress)
        cast.latent_hw = (H, W)
        unet = unet.clone()
        unet.set_model_attn2_patch(cast.attn2_patch)
        unet.set_model_attn2_output_patch(cast.attn2_output_patch)
        p.sd_model.forge_objects.unet = unet
        hooked = cast.install(modules)
        plan["active"] = cast
        _ACTIVE.add(cast)
        print(f"[Marionette Cast] {len(regions)} characters, {hooked} LoRA layers, latent {W}x{H}")

    def process(self, p, auto_tags=False, state="{}", *args):
        self._cast_stop()  # hooks an interrupted generation may have left
        plan = self._cast_plan(p, state, args)
        p._marionette_cast = plan
        if plan:
            a = plan["args"]
            p.extra_generation_params["Marionette Cast"] = (
                f"until {a['until']}, final LoRA {a['final_lora']}, final prompt {a['final_prompt']}, "
                f"feather {a['feather']}, grow {a['grow']}, common {int(bool(a['common']))}"
            )
            p.extra_generation_params["Marionette Cast prompts"] = " | ".join(
                f"{c.get('name')}: {c['prompt'].strip()}" for c in plan["characters"])
        self._process_tags(p, auto_tags, state)

    def _process_tags(self, p, auto_tags=False, state="{}"):
        # Safety net for forks where prompts were expanded before before_process.
        tags = self._tags(state)
        if not auto_tags or not tags or not getattr(p, "all_prompts", None):
            return
        p.all_prompts = [self._append(x, tags) for x in p.all_prompts]
        if getattr(p, "all_hr_prompts", None):
            p.all_hr_prompts = [self._append(x, tags) for x in p.all_hr_prompts]


_ACTIVE = set()  # casts with hooks on the UNet right now


class _Sum:
    """Two LoRAs on the same layer."""

    def __init__(self, a, b):
        self.a, self.b = a, b

    def __call__(self, module, x):
        return self.a(module, x) + self.b(module, x)
