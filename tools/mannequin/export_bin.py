# Pack the retopo mannequin (mannequin_retopo.glb) into a compact binary for
# web/models/mannequin_body.bin: positions, triangles, 4 skin weights per vertex
# (mannequin bone names), shape-key deltas (int16) and joint positions/offsets.
import bpy, json, numpy as np, sys, struct
SRC, OUT = sys.argv[1], sys.argv[2]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SRC)
body = next(o for o in bpy.data.objects if o.type == 'MESH')
arm = next(o for o in bpy.data.objects if o.type == 'ARMATURE')
print('body mw', [list(r) for r in body.matrix_world], 'arm mw', [list(r) for r in arm.matrix_world])
me = body.data
conv = lambda a: np.stack([a[..., 0], a[..., 2], -a[..., 1]], -1)   # Blender -> three (Y up, +Z front)
co = np.array([v.co[:] for v in me.vertices])
P = conv(co)
print('verts', len(P), 'y range', P[:, 1].min(), P[:, 1].max(), 'x', P[:, 0].min(), P[:, 0].max())
tris = []
me.calc_loop_triangles()
for t in me.loop_triangles: tris.append(list(t.vertices))
tris = np.array(tris, dtype=np.int64)
# Mixamo -> mannequin bones. Spine1 is shared half/half by spine and chest.
SIDE = {'Left': 'left', 'Right': 'right'}
M = {'Hips': 'hips', 'Spine': 'spine', 'Spine2': 'chest', 'Neck': 'neck', 'Head': 'head', 'HeadTop_End': 'headTop'}
for S, s in SIDE.items():
    M.update({S + 'Shoulder': s + 'Shoulder', S + 'Arm': s + 'UpperArm', S + 'ForeArm': s + 'LowerArm', S + 'Hand': s + 'Hand',
              S + 'UpLeg': s + 'UpperLeg', S + 'Leg': s + 'LowerLeg', S + 'Foot': s + 'Foot', S + 'ToeBase': s + 'Toes', S + 'Toe_End': s + 'ToesTip'})
    for F, f in [('Thumb', 'Thumb'), ('Index', 'Index'), ('Middle', 'Middle'), ('Ring', 'Ring'), ('Pinky', 'Little')]:
        for i, j in [(1, 0), (2, 1), (3, 2), (4, 'Tip')]: M[f'{S}Hand{F}{i}'] = f'{s}{f}{j}'
bones = {b.name: b for b in arm.data.bones}
def target(name):   # nearest mapped ancestor
    b = bones.get(name)
    while b is not None and b.name not in M: b = b.parent
    return M[b.name] if b is not None else 'hips'
OUTB = sorted(set(M.values()), key=list(M.values()).index)
bi = {n: i for i, n in enumerate(OUTB)}
N = len(P); W = np.zeros((N, len(OUTB)))
gnames = [g.name for g in body.vertex_groups]
for v in me.vertices:
    for g in v.groups:
        n = gnames[g.group]
        if n == 'Spine1':
            W[v.index, bi['spine']] += 0.5 * g.weight; W[v.index, bi['chest']] += 0.5 * g.weight
        else: W[v.index, bi[target(n)]] += g.weight
top = np.argsort(-W, 1)[:, :4]
tw = np.take_along_axis(W, top, 1); tw = tw / np.maximum(tw.sum(1, keepdims=True), 1e-9)
twq = np.round(tw * 255).astype(np.int64)
twq[:, 0] += 255 - twq.sum(1)            # exact sum 255
twq = np.where(twq < 0, 0, twq)
J = {M[n]: conv(np.array((arm.matrix_world @ b.head_local)[:])).tolist() for n, b in bones.items() if n in M}
jx = json.loads(body.get('marionetteJoints', '{}'))
keys = [k.name for k in me.shape_keys.key_blocks[1:]]
kd = {}
for k in me.shape_keys.key_blocks[1:]:
    c = np.array([d.co[:] for d in k.data]); kd[k.name] = conv(c - co)
jk = {}
for k, d in jx.items():
    agg = {}
    for n, v in d.items():
        if n in M: agg[M[n]] = conv(np.array(v)).round(5).tolist()
    jk[k] = agg
blobs, meta = [], []
def add(name, arr):
    blobs.append(arr.tobytes()); meta.append([name, str(arr.dtype), arr.size])
add('position', P.astype(np.float32).ravel())
add('index', tris.astype(np.uint16 if N < 65536 else np.uint32).ravel())
add('skinIndex', top.astype(np.uint8).ravel())
add('skinWeight', twq.astype(np.uint8).ravel())
scales = {}
for k in keys:
    d = kd[k]; s = float(np.abs(d).max()) / 32767 or 1e-9; scales[k] = s
    add('key:' + k, np.round(d / s).astype(np.int16).ravel())
hdr = json.dumps({'version': 1, 'vertices': N, 'bones': OUTB, 'keys': keys, 'keyScale': scales, 'joints': J, 'jointKeys': jk, 'arrays': meta}).encode()
hdr += b' ' * (-(len(hdr) + 4) % 4)
with open(OUT, 'wb') as f:
    f.write(struct.pack('<I', len(hdr))); f.write(hdr)
    for b_ in blobs:
        f.write(b_); f.write(b'\0' * (-len(b_) % 4))
print('keys', keys, {k: round(np.abs(kd[k]).max(), 3) for k in keys})
print('unmapped groups', sorted({n for n in gnames if n not in M}))
print('joints', {k: [round(x, 3) for x in v] for k, v in J.items() if k in ('hips', 'head', 'leftUpperArm', 'leftHand', 'leftFoot')})
