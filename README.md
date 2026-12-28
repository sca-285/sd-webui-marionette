# Marionette — 3D posing for ControlNet

Inspired by 3D Openpose Editor. Marionette is a 3D pose editor for **Forge**, **reForge** and **Forge Neo**. Pose rigged characters, frame them with a camera, and send OpenPose / Depth / Normal / Canny / Seg maps straight into ControlNet.

![Editor](docs/editor.jpg)

## Features
- **Real rigged models:** GLB, VRM, Mixamo FBX, VRoid, Rigify and UE. Includes a parametric mannequin and two realistic base bodies.
- **Posing:** Maya-style rotate rings, IK with contact pins, anatomical joint limits, mirroring and finger controls.
- **Pose library:** about 360 full-body poses with thumbnails and 53 hand shapes. Categories cover action, midair, ground, weapons, fashion and seated/leaning. An adult category is hidden until you enable it.
- **Props:** about 50 weapons and handheld items that snap into the hand with fingers wrapped around the grip. Seats, walls and stairs that poses rest on without clipping. A small Blender-style modeler is also included.
- **Pose from image:** detection with DWPose/OpenPose, rebuilt in 3D from the camera's point of view.
- **Scenes:** multiple characters and cameras, all in an Outliner. Shot composer, aspect presets (1:1 · 2:3 · 3:4 · 9:16 · 3:2 · 4:3 · 16:9) and lighting.
- **Extras for any model:** horns and animal ears.
- **One-click send** (right under the Outliner): fills the ControlNet units and sets the control type, preprocessor (None) and a matching model.

![Pose library](docs/pose-library.jpg)

## Install
1. In WebUI, open **Extensions → Install from URL**, paste this repo's URL and install. You can also copy the folder into `extensions/` by hand.
2. Restart WebUI fully. *Reload UI* is not enough.

There is no build step and no network access is needed: three.js and its add-ons are vendored in `web/vendor`.

You can add your own models to `extensions/sd-webui-marionette/models/` or `models/RiggedPose/`, or open them with *Open file*.

## Usage
1. Open the **Marionette** tab, or the *Marionette 3D Pose* accordion in txt2img or img2img.
2. Pick a pose from the library (`L`), or detect one from a photo.
3. Adjust bones with the rings, or with IK (`I`).
4. Frame the shot on the **Camera** tab.
5. Click **Capture**, then **Send**.

Press `/` to search for any setting by name. `H` hides the control rings and `Shift+H` the skeleton (also the **Controls** and **Skeleton** buttons).

## Marionette Cast (one prompt and LoRA set per character)
1. In the editor inside txt2img or img2img, select a character and write its **Cast prompt** (Model tab), LoRAs included: `red hair, silver armor <lora:knight:0.8>`.
2. The WebUI prompt is the shared scene: it leads every character's prompt and fills the background.
3. Click **Generate**. The editor sends a region map of the figures as the shot camera sees them; the *Marionette Cast* accordion holds the settings.

<img src="docs/cast.webp" width="640" alt="The Marionette Cast accordion">

How it works, on Forge Neo and reForge (SDXL / SD 1.5 UNets): the character prompts are blended per region in every cross-attention layer (one UNet pass per step), and a character's LoRAs are not merged into the model: each LoRA layer adds its output only inside that character's mask (or only in that character's attention group), its text-encoder part only to that character's prompt. From *Characters apart until* on, the characters fade towards the shared prompt so the last steps make one coherent image.

## Notes
- The realistic base bodies come from Blender Studio's *Human Base Meshes* (CC0) and were auto-rigged for this extension. The stylised bodies in that pack are not included.
- Adult content is opt-in, hidden by default, and only for adult characters.
