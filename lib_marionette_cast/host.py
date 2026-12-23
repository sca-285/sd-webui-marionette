"""WebUI side of Marionette Cast: LoRA files and keys, prompt encoding, progress.
Works on Forge Neo (backend.*) and reForge (comfy.* or ldm_patched.*)."""
from __future__ import annotations

import logging
import sys

import torch

from .regional import layer_delta

log = logging.getLogger("marionette_cast")

UNET_PREFIXES = ("lora_unet_", "unet.", "diffusion_model.", "transformer.", "lycoris_")


def _lora_api():
    """(load_lora, model_lora_keys_unet) of this host."""
    for mod in ("backend.patcher.lora", "comfy.lora", "ldm_patched.modules.lora"):
        try:
            m = __import__(mod, fromlist=["load_lora"])
            return m.load_lora, m.model_lora_keys_unet
        except Exception:
            continue
    raise RuntimeError("Marionette Cast: this WebUI has no known LoRA loader (Forge Neo or reForge needed)")


def _networks():
    m = sys.modules.get("networks")
    if m is None:
        try:
            import networks as m  # the built-in Lora extension
        except Exception:
            return None
    return m


def find_lora(name):
    """File path of a LoRA by its name or alias, as in <lora:name:...>."""
    nets = _networks()
    if nets is None:
        return None
    for attempt in range(2):
        for table in ("available_networks", "available_network_aliases"):
            d = getattr(nets, table, None) or {}
            n = d.get(name)
            if n is not None:
                return getattr(n, "filename", None)
        if attempt == 0 and hasattr(nets, "list_available_networks"):
            try:
                nets.list_available_networks()
            except Exception:
                break
    return None


_file_cache = {}


def read_lora(path):
    import os
    key = (path, os.path.getmtime(path))
    sd = _file_cache.get(key)
    if sd is None:
        if path.endswith(".safetensors"):
            from safetensors.torch import load_file
            sd = load_file(path, device="cpu")
        else:
            sd = torch.load(path, map_location="cpu", weights_only=True)
        _file_cache.clear()  # keep only the last few files' tensors around
        _file_cache[key] = sd
    return sd


def lora_params(params):
    """(name, te, unet) from an <lora:...> ExtraNetworkParams."""
    pos = list(getattr(params, "positional", None) or getattr(params, "items", []) or [])
    named = getattr(params, "named", None) or {}
    name = pos[0]
    te = float(named.get("te", pos[1] if len(pos) > 1 else 1.0))
    unet = float(named.get("unet", pos[2] if len(pos) > 2 else te))
    return name, te, unet


def split_prompt(text):
    """Prompt without extra networks, and the <lora:...> entries in it."""
    try:
        from modules import extra_networks
        clean, nets = extra_networks.parse_prompt(text or "")
    except Exception:
        return text or "", []
    loras = [lora_params(x) for k, v in nets.items() if k in ("lora", "lyco") for x in v]
    return clean, loras


def unet_modules(unet):
    return dict(unet.model.named_modules())


def lora_deltas(unet, sd, strength, modules):
    """{module name: LayerDelta} for the UNet part of a LoRA state dict."""
    load_lora, keys_unet = _lora_api()
    key_map = keys_unet(unet.model, {})
    r = load_lora(sd, key_map)
    patches = r[0] if isinstance(r, tuple) else r
    out = {}
    for key, adapter in patches.items():
        if not isinstance(key, str) or not key.endswith(".weight"):
            continue  # offset / bias patches are rare: skipped
        name = key[: -len(".weight")]
        mod = modules.get(name)
        w = getattr(mod, "weight", None)
        if w is None:
            continue
        try:
            d = layer_delta(adapter, tuple(w.shape), strength)
        except Exception as e:  # unusual adapter types
            log.warning("Marionette Cast: %s skipped (%s)", name, e)
            d = None
        if d is not None:
            out[name] = d
    return out


@torch.no_grad()
def encode(p, text, loras):
    """Cross-attention context (1, T, C) for `text`, through a text encoder that
    has the character's LoRAs (their te strength) applied."""
    from modules import prompt_parser
    sd_model = p.sd_model
    fo = sd_model.forge_objects
    old = fo.clip
    clip = old
    nets = _networks()
    for path, te in loras:
        if te == 0 or nets is None:
            continue
        # Text encoder keys only: Forge Neo drops a LoRA whose keys mostly do not
        # match, and with no UNet given every UNet key counts as unmatched.
        sd = {k: v for k, v in read_lora(path).items() if not k.startswith(UNET_PREFIXES)}
        if not sd:
            continue
        try:
            _, clip = nets.load_lora_for_models(None, clip, sd, 0, te, path)
        except TypeError:
            _, clip = nets.load_lora_for_models(None, clip, sd, 0, te)
        except Exception as e:
            log.warning("Marionette Cast: text encoder part of %s not applied (%s)", path, e)
    prompts = prompt_parser.SdConditioning([text], width=p.width, height=p.height)
    try:
        fo.clip = clip
        c = sd_model.get_learned_conditioning(prompts)
    finally:
        fo.clip = old
    if clip is not old:
        _reload(old)
    if isinstance(c, dict):
        c = c["crossattn"]
    return c[:1].detach().cpu()


def _reload(clip):
    """Put the plain text encoder weights back after a LoRA-patched encode."""
    patcher = getattr(clip, "patcher", None)
    if patcher is None:
        return
    for mod, fn in (("backend.memory_management", "load_model_gpu"), ("comfy.model_management", "load_model_gpu"), ("ldm_patched.modules.model_management", "load_model_gpu")):
        try:
            m = __import__(mod, fromlist=[fn])
            getattr(m, fn)(patcher)
            return
        except Exception:
            continue


def progress():
    from modules import shared
    st = shared.state
    n = max(1, int(getattr(st, "sampling_steps", 0) or 0))
    return min(1.0, max(0.0, (getattr(st, "sampling_step", 0) or 0) / n))
