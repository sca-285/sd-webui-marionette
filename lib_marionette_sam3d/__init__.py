"""SAM 3D Body as a second engine for "Pose from a photo".

SAM 3D Body (Meta, SAM License) recovers a whole 3D body, hands included, from
one photo, where DWPose only gives 2D points whose depth the editor has to
guess. Marionette does not ship the model or its code: it uses the copy a
WebUI already has. Today that is reForge (modules_forge.sam3d_body_tools, the
weights in models/detection, e.g. Comfy-Org/sam-3d-body). Elsewhere the engine
reports itself unavailable and the editor keeps using DWPose.

The answer for each person is the model's 70 named keypoints (MHR70) in the
camera space of the photo (OpenCV axes: x right, y down, z forward; metres),
plus its focal length in pixels, so the editor can pose the rig directly.
"""
from __future__ import annotations

import math

# MHR70 keypoint order (sam_3d_body/metadata/mhr70.py).
MHR70 = [
    "nose", "left-eye", "right-eye", "left-ear", "right-ear",
    "left-shoulder", "right-shoulder", "left-elbow", "right-elbow",
    "left-hip", "right-hip", "left-knee", "right-knee", "left-ankle", "right-ankle",
    "left-big-toe-tip", "left-small-toe-tip", "left-heel",
    "right-big-toe-tip", "right-small-toe-tip", "right-heel",
]
for _side in ("right", "left"):
    for _f in ("thumb", "index", "middle", "ring", "pinky"):
        MHR70 += [f"{_side}-{_f}-tip", f"{_side}-{_f}-first-joint", f"{_side}-{_f}-second-joint", f"{_side}-{_f}-third-joint"]
    MHR70.append(f"{_side}-wrist")
MHR70 += ["left-olecranon", "right-olecranon", "left-cubital-fossa", "right-cubital-fossa",
          "left-acromion", "right-acromion", "neck"]
assert len(MHR70) == 70

TOOL = "sam3d_body"


def _host():
    """The WebUI's SAM 3D Body code, or raise with the reason it is missing."""
    try:
        from modules_forge import sam3d_body_tools, vision_tools  # reForge
    except Exception as e:
        raise RuntimeError("this WebUI has no SAM 3D Body support (reForge has it; Forge Neo does not yet)") from e
    return sam3d_body_tools, vision_tools


def status():
    """{"available": bool, "models": [names], "reason": str} for the editor."""
    try:
        _, vt = _host()
    except RuntimeError as e:
        return {"available": False, "models": [], "reason": str(e)}
    try:
        models = [name for name, _ in vt.list_tool_models(TOOL)]
    except Exception as e:
        return {"available": False, "models": [], "reason": f"could not list SAM 3D Body models: {e}"}
    if not models:
        return {"available": False, "models": [],
                "reason": "no SAM 3D Body model found: put sam_3d_body_dinov3_*.safetensors in models/detection"}
    return {"available": True, "models": models, "reason": ""}


def boxes_from_openpose(pose, W, H, pad=0.15):
    """Person boxes [x0, y0, x1, y1] from OpenPose JSON people (body and hand
    points), padded, so SAM 3D Body gets one crop per person."""
    boxes = []
    for p in (pose or {}).get("people") or []:
        xs, ys = [], []
        for key in ("pose_keypoints_2d", "hand_left_keypoints_2d", "hand_right_keypoints_2d"):
            a = p.get(key) or []
            for i in range(0, len(a) - 2, 3):
                if a[i + 2] > 0.1 and (a[i] or a[i + 1]):
                    xs.append(a[i]); ys.append(a[i + 1])
        if len(xs) < 4:
            continue
        x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
        # The keypoints stop at the joints: the head top and feet stick out.
        w, h = x1 - x0, y1 - y0
        s = max(w, h) * pad
        boxes.append([max(0.0, x0 - s), max(0.0, y0 - s * 1.6), min(float(W), x1 + s), min(float(H), y1 + s)])
    return boxes


def _np(x):
    import numpy as np
    if hasattr(x, "detach"):
        x = x.detach().float().cpu().numpy()
    return np.asarray(x, dtype=np.float32)


def person_out(p, W, H):
    """One person of the model's output -> plain JSON for the editor."""
    kp = _np(p["pred_keypoints_3d"]).reshape(-1, 3)[:70]
    cam = _np(p["pred_cam_t"]).reshape(3)
    f = float(_np(p["focal_length"]).reshape(-1)[0])
    pts = (kp + cam[None, :]).tolist()
    box = p.get("bbox")
    return {
        "names": MHR70,
        "keypoints3d": [[round(v, 5) for v in q] for q in pts],
        "focal": f,
        "fov": math.degrees(2 * math.atan(H / (2 * f))) if f > 0 else None,
        "bbox": [float(v) for v in _np(box).reshape(-1)[:4]] if box is not None else None,
    }


def detect(img, boxes=None, hands=True, model=None):
    """Run SAM 3D Body on an RGB uint8 array. boxes: person boxes in pixels
    (none: the whole image is one person). Returns {"people": [...], W, H}."""
    import torch

    T, vt = _host()
    from comfy_extras.sam3d_body.utils import cam_int_from_fov, run_batched_frames
    import comfy.model_management as mm

    import contextlib
    scope = getattr(vt, "active_tool_scope", None)
    with (scope() if scope else contextlib.nullcontext()):
        return _detect(T, vt, run_batched_frames, cam_int_from_fov, mm, torch, img, boxes, hands, model)


def _detect(T, vt, run_batched_frames, cam_int_from_fov, mm, torch, img, boxes, hands, model):
    H, W = img.shape[:2]
    resolved = vt.resolve_tool_model(TOOL, model)
    patcher = vt.get_cached_tool_model(TOOL, resolved, T.load_sam3d_body)
    try:
        dyn = __import__("modules_forge.dynamic_vram", fromlist=["after_stage"])
    except Exception:
        dyn = None
    try:
        inner = patcher.model
        if not boxes:
            boxes = [[0.0, 0.0, float(W), float(H)]]
        bt = torch.tensor(boxes, dtype=torch.float32)
        kind = "full" if hands else "body"
        mm.load_models_gpu([patcher], memory_required=inner.memory_used_forward(len(boxes), hands))
        frame = torch.from_numpy(img.copy())
        with torch.no_grad():
            out = run_batched_frames(inner, [frame], [bt], None, inner.image_size, kind,
                                     cam_int=cam_int_from_fov(int(H), int(W), 0.0), pbar=None,
                                     crops_per_chunk=max(1, len(boxes)))
        people = [person_out(p, W, H) for p in (out[0] if out else [])]
    finally:
        if dyn is not None:
            try:
                dyn.after_stage()
            except Exception:
                pass
    return {"people": people, "canvas_width": W, "canvas_height": H, "model": resolved.rsplit("/", 1)[-1]}
