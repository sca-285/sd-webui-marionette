# Build the new mannequin asset: female Human Base Mesh + shape keys (male, body sliders, soft face)
# + per-key joint offsets in the object's extras. Blender headless (bpy).
import bpy, json, numpy as np, sys
import os
HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, '..', '..', 'web', 'models', '')
WORK = os.environ.get('MANNEQUIN_WORK', '/tmp/mannequin_build/')
os.makedirs(WORK, exist_ok=True)
OUT = sys.argv[1]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=MODELS + 'hbm_female.glb')
for o in list(bpy.data.objects):
    if o.type not in ('MESH', 'ARMATURE') or (o.type == 'MESH' and o.name != 'Body'): bpy.data.objects.remove(o)
body = bpy.data.objects['Body']; arm = bpy.data.objects['Armature']
me = body.data
co = np.array([v.co[:] for v in me.vertices]); N = len(co)
me.calc_normals_split() if hasattr(me, 'calc_normals_split') else None
nrm = np.array([v.normal[:] for v in me.vertices])
names = [g.name for g in body.vertex_groups]
W = np.zeros((N, len(names)))
for v in me.vertices:
    for g in v.groups: W[v.index, g.group] = g.weight
def w(*bones):
    return sum(W[:, names.index(b)] for b in bones if b in names)
J = {b.name: np.array(b.head_local) for b in arm.data.bones}
# Vertices split at UV seams share a position: weld them for anything that must stay closed.
_, weld = np.unique(np.round(co, 6), axis=0, return_inverse=True); weld = weld.ravel()
def welded(d):
    acc = np.zeros((weld.max() + 1, 3)); cnt = np.bincount(weld, minlength=weld.max() + 1)[:, None]
    np.add.at(acc, weld, d); return (acc / cnt)[weld]
X, Yf, Z = co[:, 0], co[:, 1], co[:, 2]   # Blender: +X left, -Y front, +Z up
gauss = lambda x, c, s: np.exp(-((x - c) / s) ** 2)
front = np.clip(-nrm[:, 1], 0, 1); back = np.clip(nrm[:, 1], 0, 1)
torso = w('Hips', 'Spine', 'Spine1', 'Spine2')
keys = {'male': None}
# male: from the UV correspondence
male = np.load(WORK + 'male_on_female.npy'); male_d = welded(male - co)
# breasts: forward bulge around each breast
for s in (1, -1):
    pass
zb = J['Spine2'][2] + 0.0
bx = 0.09
breast = np.zeros(N)
for s in (1, -1):
    d2 = ((X - s * bx) / 0.075) ** 2 + ((Z - (zb - 0.03)) / 0.07) ** 2
    breast = np.maximum(breast, np.exp(-d2))
breast *= front * (Yf < -0.05)
keys['breasts'] = (np.array([0, -1, 0.35]) * 0.045) * breast[:, None] + nrm * (0.012 * breast)[:, None]
# pecs: flatter upper chest
pec = np.zeros(N)
for s in (1, -1):
    pec = np.maximum(pec, np.exp(-(((X - s * 0.08) / 0.08) ** 2 + ((Z - (zb + 0.02)) / 0.05) ** 2)))
pec *= front
keys['pecs'] = nrm * (0.018 * pec)[:, None]
# waist: radial around the spine axis at the narrowest point
zw = (J['Spine'][2] + J['Spine1'][2]) / 2
rad = np.stack([X, Yf - J['Spine'][1], np.zeros(N)], 1)
mw = gauss(Z, zw, 0.08) * np.clip(torso + w('Spine') , 0, 1)
keys['waist'] = rad * (0.22 * mw)[:, None]
# hips: wider pelvis (mostly sideways)
mh = gauss(Z, J['LeftUpLeg'][2] - 0.02, 0.09) * np.clip(w('Hips', 'LeftUpLeg', 'RightUpLeg') , 0, 1) * (np.abs(X) > 0.04)
keys['hips'] = np.stack([X * 0.22, (Yf - J['Hips'][1]) * 0.05, np.zeros(N)], 1) * mh[:, None]
# butt: backward bulge of the glutes
mb = np.zeros(N)
for sgn in (1, -1):
    mb = np.maximum(mb, np.exp(-(((X - sgn * 0.075) / 0.085) ** 2 + ((Z - (J['Hips'][2] - 0.07)) / 0.085) ** 2)))
mb *= back
keys['butt'] = (np.array([0, 1, 0.1]) * 0.04) * mb[:, None] + nrm * (0.01 * mb)[:, None]
# thighs: radial around each thigh bone
th = np.zeros((N, 3))
for side in ('Left', 'Right'):
    a, b = J[side + 'UpLeg'], J[side + 'Leg']
    ax = (b - a) / np.linalg.norm(b - a)
    rel = co - a; t = np.clip(rel @ ax, 0, None)
    r = rel - np.outer(t, ax)
    m = w(side + 'UpLeg') * gauss(t, 0.15, 0.2)
    th += r * (0.25 * m)[:, None]
keys['thighs'] = th
# belly: lower abdomen forward
mbe = gauss(Z, zw - 0.04, 0.07) * gauss(X, 0, 0.1) * front
keys['belly'] = (np.array([0, -1, 0]) * 0.05) * mbe[:, None]
# shoulders: broader shoulder girdle (joints follow)
ms = gauss(Z, J['LeftArm'][2], 0.12) * np.clip(np.abs(X) / 0.2, 0, 1)
ms = np.where(np.abs(X) > 0.06, ms, ms * (np.abs(X) / 0.06))
sh = np.stack([np.sign(X) * 0.04, np.zeros(N), np.zeros(N)], 1) * ms[:, None]
armw = np.clip(w(*[n for n in names if 'Arm' in n or 'Hand' in n]), 0, 1)
sh += np.stack([np.sign(X) * 0.04, np.zeros(N), np.zeros(N)], 1) * armw[:, None] * (1 - ms[:, None])
keys['shoulders'] = sh
# muscle: fuller limbs and shoulders
limbs = np.clip(w(*[n for n in names if n.endswith(('Arm', 'ForeArm', 'UpLeg', 'Leg', 'Shoulder'))]), 0, 1)
keys['muscle'] = nrm * (0.012 * limbs)[:, None]
# soft face: smoothed head front (features fade, shape stays)
head = np.clip(w('Head', 'HeadTop_End'), 0, 1) * gauss(Z, J['Head'][2] + 0.08, 0.1) * (Yf < J['Head'][1] + 0.02)
# Taubin smoothing on the welded mesh (keeps the volume, removes the features).
nW = weld.max() + 1
E = set()
for p in me.polygons:
    vs = [weld[i] for i in p.vertices]
    for a, b in zip(vs, vs[1:] + vs[:1]):
        if a != b: E.add((min(a, b), max(a, b)))
E = np.array(sorted(E))
deg = np.bincount(E.ravel(), minlength=nW).astype(float)
wpos = np.zeros((nW, 3)); wpos[weld] = co
def lap(p):
    acc = np.zeros_like(p); np.add.at(acc, E[:, 0], p[E[:, 1]]); np.add.at(acc, E[:, 1], p[E[:, 0]])
    return acc / np.maximum(deg, 1)[:, None] - p
hm = np.zeros(nW); np.maximum.at(hm, weld, np.clip(head * 2, 0, 1))
# Soft face: close the mesh with a voxel remesh, smooth that heavily around the
# face, then put the face vertices on its surface (eyes, lips and nostrils melt
# into one smooth shape; the mouth and eye openings close).
from mathutils.bvhtree import BVHTree
bpy.ops.object.select_all(action='DESELECT')
tmp = bpy.data.objects.new('tmp', me.copy()); bpy.context.collection.objects.link(tmp)
if tmp.data.shape_keys: tmp.shape_key_clear()
bpy.context.view_layer.objects.active = tmp
tmp.data.remesh_voxel_size = 0.004
bpy.ops.object.voxel_remesh()
tv = np.array([v.co[:] for v in tmp.data.vertices])
# smooth the remeshed head (vertex mask by height / front)
import bmesh
tb = bmesh.new(); tb.from_mesh(tmp.data); tb.verts.ensure_lookup_table()
TE = np.array([[e.verts[0].index, e.verts[1].index] for e in tb.edges]); tdeg = np.bincount(TE.ravel(), minlength=len(tv))
tmask = np.clip(gauss(tv[:, 2], J['Head'][2] + 0.08, 0.1) * 2 * (tv[:, 2] > J['Neck'][2] + 0.03), 0, 1)
def tlap(p):
    acc = np.zeros_like(p); np.add.at(acc, TE[:, 0], p[TE[:, 1]]); np.add.at(acc, TE[:, 1], p[TE[:, 0]])
    return acc / np.maximum(tdeg, 1)[:, None] - p
tp = tv.copy()
for it in range(60):
    tp += (0.5 * tmask)[:, None] * tlap(tp)
    tp += (-0.52 * tmask)[:, None] * tlap(tp)
tris = [[l[0].vert.index, l[1].vert.index, l[2].vert.index] for l in tb.calc_loop_triangles()]
bvh = BVHTree.FromPolygons(tp.tolist(), tris)
raw = BVHTree.FromPolygons(tv.tolist(), tris)
# Vertices inside the closed skin (mouth cavity, eyelid undersides, eyeballs)
# go a little under the smooth surface so they never show through it.
pos = wpos.copy()
for i in np.where(hm > 0.01)[0]:
    c0, n0, _, _ = raw.find_nearest(pos[i].tolist())
    inside = c0 is not None and np.dot(pos[i] - np.array(c0), np.array(n0)) < -0.001
    hit, hn, _, _ = bvh.find_nearest(pos[i].tolist())
    if hit is None: continue
    tgt = np.array(hit) - (np.array(hn) * 0.004 if inside else 0)
    pos[i] = pos[i] * (1 - hm[i]) + tgt * hm[i]
bpy.data.objects.remove(tmp)
pos = pos[weld]
# Male: a few vertices mapped to the wrong UV island (face, mouth); pull every delta
# that disagrees with its neighbours back to their average.
md = np.zeros((nW, 3)); md[weld] = male_d
for it in range(60):
    avg = md + lap(md)
    off = np.linalg.norm(md - avg, axis=1)
    bad = off > 0.004
    if not bad.any(): break
    md[bad] = avg[bad]
print('male outliers fixed, last round', int(bad.sum()))
for it in range(3): md += 0.5 * lap(md)
# In the face the male delta becomes a smooth (harmonic) fill from the face's
# border: the head and jaw change, eyes and lips stay those of the soft face.
fm = np.clip(hm * 3, 0, 1)
for it in range(400): md += (0.9 * fm)[:, None] * lap(md)
keys['male'] = md[weld]
keys['softFace'] = pos - co

# ---------------------------------------------------------------- retopology
# The skin is rebuilt as one closed quad mesh: the voxel remesh above closes the
# eye and mouth openings and fuses everything into one surface; Instant Meshes
# lays even quads over it. Skin weights and every shape key come across from the
# base mesh by barycentric interpolation at the nearest surface point.
import pynanoinstantmeshes as PIM
NV, NF = PIM.remesh(tv.astype(np.float32), np.array(tris, dtype=np.uint32), int(sys.argv[2]) if len(sys.argv) > 2 else 30000,
                    rosy=4, posy=4, smooth_iter=2, deterministic=True)
NV = np.array(NV, dtype=float); NF = np.array(NF)
print('retopo', NV.shape, NF.shape)
me.calc_loop_triangles()
otris = np.array([t.vertices[:] for t in me.loop_triangles])
obvh = BVHTree.FromPolygons(co.tolist(), otris.tolist())
bary = np.zeros((len(NV), 3)); tri_of = np.zeros(len(NV), dtype=int)
for i, p in enumerate(NV):
    hit, _, fi, _ = obvh.find_nearest(p.tolist())
    t = otris[fi]; A, B, C = co[t]
    v0, v1, v2 = B - A, C - A, np.array(hit) - A
    d00, d01, d11, d20, d21 = v0 @ v0, v0 @ v1, v1 @ v1, v2 @ v0, v2 @ v1
    den = d00 * d11 - d01 * d01 or 1e-12
    l1 = (d11 * d20 - d01 * d21) / den; l2 = (d00 * d21 - d01 * d20) / den
    l = np.clip([1 - l1 - l2, l1, l2], 0, 1); bary[i] = l / l.sum(); tri_of[i] = fi
interp = lambda A_: (A_[otris[tri_of]] * bary[:, :, None]).sum(1)
NW = interp(W)
nkeys = {k: interp(d) for k, d in keys.items() if k != 'softFace'}
# soft face on the new skin: onto the smoothed voxel surface
nhead = (head[otris[tri_of]] * bary).sum(1); nhm = np.clip(nhead * 2, 0, 1)
sf = np.zeros_like(NV)
for i in np.where(nhm > 0.01)[0]:
    hit, _, _, _ = bvh.find_nearest(NV[i].tolist())
    if hit is not None: sf[i] = (np.array(hit) - NV[i]) * nhm[i]
nkeys['softFace'] = sf
# Clean the new skin: a light smoothing everywhere (remesh noise) and a strong
# one on the face, which becomes a calm mannequin face (brow, nose and chin stay
# as soft shapes; eyes and lips melt away).
faces = [list(dict.fromkeys(f.tolist())) for f in NF]
faces = [f for f in faces if len(f) >= 3]
NE = set()
for f in faces:
    for a_, b_ in zip(f, f[1:] + f[:1]): NE.add((min(a_, b_), max(a_, b_)))
NE = np.array(sorted(NE)); ndeg = np.bincount(NE.ravel(), minlength=len(NV)).astype(float)
def nlap(p):
    acc = np.zeros_like(p); np.add.at(acc, NE[:, 0], p[NE[:, 1]]); np.add.at(acc, NE[:, 1], p[NE[:, 0]])
    return acc / np.maximum(ndeg, 1)[:, None] - p
facem = np.clip(nhead * 2.5, 0, 1)
for it in range(8):
    NV += 0.5 * nlap(NV); NV -= 0.53 * nlap(NV)
for it in range(int(sys.argv[3]) if len(sys.argv) > 3 else 120):
    NV += (0.5 * facem)[:, None] * nlap(NV); NV -= (0.53 * facem)[:, None] * nlap(NV)
nkeys.pop('softFace', None)
for k in nkeys:   # deltas: same light smoothing so they stay as clean as the skin
    for it in range(4): nkeys[k] += 0.5 * nlap(nkeys[k])
nme = bpy.data.meshes.new('Body'); nme.from_pydata(NV.tolist(), [], faces); nme.update()
for p in nme.polygons: p.use_smooth = True
nob = bpy.data.objects.new('BodyNew', nme); bpy.context.collection.objects.link(nob)
nob.parent = arm; mod = nob.modifiers.new('Armature', 'ARMATURE'); mod.object = arm
for gi, gname in enumerate(names):
    g = nob.vertex_groups.new(name=gname)
# top-4 normalised weights
top = np.argsort(-NW, axis=1)[:, :4]
for i in range(len(NV)):
    ws = NW[i, top[i]]; ws = np.where(ws > 0.01, ws, 0)
    if ws.sum() == 0: continue
    ws = ws / ws.sum()
    for gi, wv in zip(top[i], ws):
        if wv > 0: nob.vertex_groups[int(gi)].add([i], float(wv), 'REPLACE')
bpy.data.objects.remove(body)
nob.name = 'Body'; body = nob
keys_orig, co_orig = keys, co
keys, co = nkeys, NV
W_new = NW
# shape keys + joint offsets (weighted mean of each bone's vertices' offset; male: real joints)
body.shape_key_add(name='Basis')
jd = {}
male_j = json.load(open(WORK + 'joint_delta_male.json'))
for k, d in keys.items():
    sk = body.shape_key_add(name=k); sk.data.foreach_set('co', (co + d).astype(np.float32).ravel())
    if k == 'male':
        jd[k] = {b: v[0] for b, v in male_j.items()}
    else:
        jd[k] = {}
        for b in J:
            if b in names:
                ww = W_new[:, names.index(b)]
                if ww.sum() > 1e-6:
                    m = (d * ww[:, None]).sum(0) / ww.sum()
                    if np.linalg.norm(m) > 1e-4: jd[k][b] = [round(float(x), 5) for x in m]
body['marionetteJoints'] = json.dumps(jd)
print({k: round(float(np.linalg.norm(d, axis=1).max()), 3) for k, d in keys.items()})
bpy.ops.object.select_all(action='SELECT')
bpy.ops.export_scene.gltf(filepath=OUT, export_format='GLB', export_extras=True, export_morph=True, export_morph_normal=False,
    export_skins=True, export_animations=False, export_apply=False, use_selection=True, export_draco_mesh_compression_enable=False)
