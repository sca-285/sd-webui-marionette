# Female->male correspondence through the shared UV layout; saves male positions on female verts + joint deltas.
import bpy, numpy as np
import os
HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, '..', '..', 'web', 'models', '')
WORK = os.environ.get('MANNEQUIN_WORK', '/tmp/mannequin_build/')
os.makedirs(WORK, exist_ok=True)
from mathutils.kdtree import KDTree
def load(f):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=f)
    o = [x for x in bpy.data.objects if x.type == 'MESH' and x.name == 'Body'][0]
    arm = [x for x in bpy.data.objects if x.type == 'ARMATURE'][0]
    me = o.data; me.calc_loop_triangles()
    uvl = me.uv_layers.active.data
    co = np.array([o.matrix_world @ v.co for v in me.vertices])
    vuv = np.zeros((len(me.vertices), 2))
    for l in me.loops: vuv[l.vertex_index] = uvl[l.index].uv
    tris = np.array([t.vertices[:] for t in me.loop_triangles])
    tuv = np.array([[uvl[li].uv[:] for li in t.loops] for t in me.loop_triangles])
    joints = {b.name: (np.array(arm.matrix_world @ b.head_local), np.array(arm.matrix_world @ b.tail_local)) for b in arm.data.bones}
    return co, vuv, tris, tuv, joints
cf, uf, tf, tuvf, jf = load(MODELS + 'hbm_female.glb')
cm, um, tm, tuvm, jm = load(MODELS + 'hbm_male.glb')
cen = tuvm.mean(axis=1)
kd = KDTree(len(cen))
for i, c in enumerate(cen): kd.insert((c[0], c[1], 0), i)
kd.balance()
out = np.zeros_like(cf); bad = 0
for i, u in enumerate(uf):
    best = None; best3 = None
    for (_, ti, _) in kd.find_n((u[0], u[1], 0), 24):
        a, b, c = tuvm[ti]
        v0, v1, v2 = b - a, c - a, u - a
        den = v0[0]*v1[1] - v1[0]*v0[1]
        if abs(den) < 1e-14: continue
        l1 = (v2[0]*v1[1] - v1[0]*v2[1]) / den; l2 = (v0[0]*v2[1] - v2[0]*v0[1]) / den; l0 = 1 - l1 - l2
        m = min(l0, l1, l2)
        if best is None or m > best[0]: best = (m, ti, l0, l1, l2)
        # Mirrored UV islands overlap (both face halves): among the triangles that
        # contain the point, take the one on the same side of the body.
        if m > -0.02:
            d3 = np.linalg.norm(cm[tm[ti]].mean(0) - cf[i])
            if best3 is None or d3 < best3[0]: best3 = (d3, ti, l0, l1, l2)
    if best3 is not None: best = (0.0,) + best3[1:]
    m, ti, l0, l1, l2 = best
    if m < -0.05: bad += 1
    if m < 0:  # clamp to triangle
        l = np.clip([l0, l1, l2], 0, None); l0, l1, l2 = l / l.sum()
    t = tm[ti]
    out[i] = l0*cm[t[0]] + l1*cm[t[1]] + l2*cm[t[2]]
d = np.linalg.norm(out - cf, axis=1)
print('verts', len(cf), 'outside-tri', bad, 'delta mean', d.mean(), 'max', d.max())
jd = {k: [ (jm[k][0]-jf[k][0]).tolist(), (jm[k][1]-jf[k][1]).tolist() ] for k in jf if k in jm}
np.save(WORK + 'male_on_female.npy', out); np.save(WORK + 'female_co.npy', cf)
import json; json.dump(jd, open(WORK + 'joint_delta_male.json', 'w'))
print('joints', len(jd), 'hips delta', jd.get('Hips'), 'head', jd.get('Head'))
