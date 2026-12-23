"""Marionette Cast on the host's real UNet blocks, CPU, toy sizes.

Run: python -I tests/test_cast_host.py /path/to/webui   (Forge Neo or reForge)
Checks, against a LoRA merged into the weights the usual way:
  1. character mask everywhere + same prompt  == merged LoRA (cond and uncond rows)
  2. character mask nowhere                   == no LoRA
  3. a character prompt changes only what its mask covers at cross-attention
"""
import os
import sys

ROOT = os.path.abspath(sys.argv[1])
EXT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NEO = os.path.isdir(os.path.join(ROOT, "backend"))
sys.argv = [sys.argv[0], "--cpu"]
sys.path[:0] = [ROOT, EXT]
os.chdir(ROOT)

import torch  # noqa: E402

torch.set_num_threads(1)
torch.manual_seed(0)

if NEO:
    from backend.nn.unet import IntegratedUNet2DConditionModel as UNet  # noqa: E402
    from backend.patcher.lora import load_lora  # noqa: E402
    extra = {}
else:
    import comfy.options  # noqa: E402
    comfy.options.enable_args_parsing()
    import comfy.ops  # noqa: E402
    from comfy.ldm.modules.diffusionmodules.openaimodel import UNetModel as UNet  # noqa: E402
    from comfy.lora import load_lora  # noqa: E402
    extra = {"operations": comfy.ops.disable_weight_init, "image_size": 32}
print("host:", "Forge Neo" if NEO else "reForge (comfy)")

from lib_marionette_cast import host  # noqa: E402
from lib_marionette_cast.regional import Cast, Region  # noqa: E402

CTX = 64
net = UNet(
    in_channels=4, model_channels=32, out_channels=4, num_res_blocks=1, channel_mult=(1, 2),
    num_head_channels=16, use_spatial_transformer=True, transformer_depth=[0, 1], transformer_depth_output=[0, 0, 1, 1],
    context_dim=CTX, use_linear_in_transformer=True, transformer_depth_middle=1, **extra,
).eval()
for prm in net.parameters():  # zero-initialised output layers would hide everything
    if not NEO or prm.abs().sum() == 0:  # comfy's ops leave weights uninitialised
        prm.data.normal_(0, 0.05)


class Wrap(torch.nn.Module):
    def __init__(self, m):
        super().__init__()
        self.diffusion_model = m


class Patcher:
    def __init__(self, m):
        self.model = Wrap(m)


unet = Patcher(net)
modules = host.unet_modules(unet)
targets = [n for n in modules if n.endswith(("attn2.to_q", "attn2.to_k", "attn2.to_v", "attn2.to_out.0", "attn1.to_q", "proj_in", "ff.net.2"))]
targets += [n for n in modules if n.endswith("in_layers.2")][:2]  # conv layers
print(len(targets), "LoRA layers")
sd = {}
R = 4
for n in targets:
    w = modules[n].weight
    if w.dim() == 4:
        sd[f"{n}.lora_down.weight"] = torch.randn(R, w.shape[1], w.shape[2], w.shape[3]) * 0.2
        sd[f"{n}.lora_up.weight"] = torch.randn(w.shape[0], R, 1, 1) * 0.2
    else:
        sd[f"{n}.lora_down.weight"] = torch.randn(R, w.shape[1]) * 0.2
        sd[f"{n}.lora_up.weight"] = torch.randn(w.shape[0], R) * 0.2
    sd[f"{n}.alpha"] = torch.tensor(2.0)
key_map = {n: n + ".weight" for n in targets}
host._lora_api = lambda: (load_lora, lambda model, km: key_map)
STRENGTH = 0.8
deltas = host.lora_deltas(unet, sd, STRENGTH, modules)
assert len(deltas) == len(targets), (len(deltas), len(targets))

x = torch.randn(2, 4, 12, 10)
t = torch.tensor([500.0, 500.0])
c_main = torch.randn(1, 77, CTX)
c_neg = torch.randn(1, 77, CTX)
c_char = torch.randn(1, 154, CTX)
ctx = torch.cat([c_neg, c_main])  # row 0 uncond, row 1 cond


def run(cast=None, context=ctx):
    to = {"cond_or_uncond": [1, 0]}
    if cast is not None:
        to["patches"] = {"attn2_patch": [cast.attn2_patch], "attn2_output_patch": [cast.attn2_output_patch]}
    with torch.no_grad():
        return net(x, t, context, transformer_options=to)


def make(mask_value, char_ctx, loras=True, mask=None):
    m = mask if mask is not None else torch.full((12, 10), float(mask_value))
    cast = Cast([Region("a", m, char_ctx, deltas if loras else {})], until=1.0)
    cast.latent_hw = (12, 10)
    cast.install(modules)
    return cast


base = run()
# merged LoRA reference
saved = {n: modules[n].weight.data.clone() for n in targets}
for n in targets:
    up, down, alpha = sd[f"{n}.lora_up.weight"], sd[f"{n}.lora_down.weight"], float(sd[f"{n}.alpha"])
    w = modules[n].weight.data
    d = (up.flatten(1) @ down.flatten(1)).reshape(w.shape) * (alpha / R) * STRENGTH
    w += d
merged = run()
for n in targets:
    modules[n].weight.data.copy_(saved[n])
assert (merged - base).abs().max() > 1e-3, "the toy LoRA does nothing"

cast = make(1.0, c_main)
full = run(cast)
cast.remove()
err = (full - merged).abs().max().item()
print("mask everywhere vs merged LoRA:", err)
assert err < 1e-4, err
assert cast.calls > 0

cast = make(0.0, c_main)
none = run(cast)
cast.remove()
err = (none - base).abs().max().item()
print("mask nowhere vs no LoRA:", err)
assert err < 1e-5, err

# token tiling: 154-token character prompt equal to the main prompt twice == same result
cast = make(1.0, c_main.repeat(1, 2, 1), loras=False)
tiled = run(cast)
cast.remove()
err = (tiled - base).abs().max().item()
print("tiled same prompt vs plain:", err)
assert err < 1e-4, err

# a different character prompt on the left half: cond row changes, uncond row does not
mask = torch.zeros(12, 10)
mask[:, :5] = 1
cast = make(None, c_char, loras=False, mask=mask)
half = run(cast)
cast.remove()
du = (half[0] - base[0]).abs().max().item()
dc = (half[1] - base[1]).abs().max().item()
print("character prompt: uncond change", du, "cond change", dc)
assert du < 1e-5 and dc > 1e-5 and dc > 100 * du

# easing: past `until` at the last step with final 0 the characters are gone
cast = Cast([Region("a", torch.ones(12, 10), c_char, deltas)], until=0.5, final_prompt=0.0, final_lora=0.0, progress=lambda: 1.0)
cast.latent_hw = (12, 10)
cast.install(modules)
eased = run(cast)
cast.remove()
err = (eased - base).abs().max().item()
print("eased out vs plain:", err)
assert err < 1e-5, err
print("ALL OK")
