# Built-in mannequin body

How `web/models/mannequin_body.bin` is made from the CC0 Human Base Meshes
(`web/models/hbm_female.glb`, `hbm_male.glb`). Headless Blender: `pip install bpy`
(and `pynanoinstantmeshes` for the retopology) in a Python matching that bpy.
Run each step with `python -I` from outside this folder.

1. `build_corr.py`: finds where every vertex of the female body lies on the
   male one (the two share a UV layout) and the male joint offsets.
2. `build_retopo.py OUT.glb 9000 150`: remeshes the female body into one
   closed, evenly quadded skin (voxel remesh, then Instant Meshes with about
   9000 target vertices), carries the skin weights over, adds the shape keys
   (male, breasts, pecs, waist, hips, butt, thighs, belly, shoulders, muscle)
   and smooths the face into a calm mannequin face (150 passes).
3. `export_bin.py OUT.glb ../../web/models/mannequin_body.bin`: packs the mesh,
   weights (renamed to the mannequin's bones), shape keys and joint offsets.

Intermediate files go to `$MANNEQUIN_WORK` (default `/tmp/mannequin_build/`).
