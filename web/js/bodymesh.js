// Sculpted body for the built-in mannequin: one continuous retopologised mesh
// (from the CC0 Human Base Meshes, see models/README.txt) with shape keys for
// sex and every body slider, skinned to the mannequin's own bone names.
// models/mannequin_body.bin: [u32 header length][JSON header][arrays, 4-byte aligned].
import * as THREE from 'three';

const URL_ = 'models/mannequin_body.bin';
// The asset is a 1.64 m woman; scaled so the mannequin keeps about its old height.
const SCALE = 1.04;

let asset = null, loading = null;

export function bodyAsset() { return asset; }

export function loadBodyAsset() {
  if (asset) return Promise.resolve(asset);
  if (!loading) {
    loading = fetch(URL_).then((r) => {
      if (!r.ok) throw new Error('mannequin body: HTTP ' + r.status);
      return r.arrayBuffer();
    }).then(parse).then((a) => (asset = a)).catch((e) => {
      console.warn(e);
      loading = null;
      return null;
    });
  }
  return loading;
}

function parse(buf) {
  const n = new DataView(buf).getUint32(0, true);
  const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
  const T = { float32: Float32Array, uint16: Uint16Array, uint32: Uint32Array, uint8: Uint8Array, int16: Int16Array };
  const arr = {};
  let off = 4 + n;
  for (const [name, type, size] of h.arrays) {
    const C = T[type];
    arr[name] = new C(buf, off, size);
    off += size * C.BYTES_PER_ELEMENT;
    off += -off & 3;
  }
  // Centre the hips over the origin (the source sits a few cm forward).
  const shift = [-h.joints.hips[0], 0, -h.joints.hips[2]];
  const pos = new Float32Array(arr.position.length);
  for (let i = 0; i < pos.length; i++) pos[i] = (arr.position[i] + shift[i % 3]) * SCALE;
  const keys = {};
  for (const k of h.keys) {
    const q = arr['key:' + k], s = h.keyScale[k] * SCALE, d = new Float32Array(q.length);
    for (let i = 0; i < q.length; i++) d[i] = q[i] * s;
    keys[k] = d;
  }
  const joints = {};
  for (const [b, p] of Object.entries(h.joints)) joints[b] = new THREE.Vector3(p[0] + shift[0], p[1], p[2] + shift[2]).multiplyScalar(SCALE);
  const jointKeys = {};
  for (const [k, m] of Object.entries(h.jointKeys)) {
    jointKeys[k] = {};
    for (const [b, d] of Object.entries(m)) jointKeys[k][b] = new THREE.Vector3(...d).multiplyScalar(SCALE);
  }
  return { bones: h.bones, position: pos, index: arr.index, skinIndex: arr.skinIndex, skinWeight: arr.skinWeight, keys, joints, jointKeys, vertices: h.vertices };
}

// Shape-key weights for a set of body options. Each preset (Female, Neutral,
// Male) is the plain sculpted body at its sex blend; a slider moves the body
// away from what that blend has by default.
export function keyWeights(o, presets) {
  const m = THREE.MathUtils.clamp(o.male ?? 0.5, 0, 1);
  const w = { male: m };
  for (const k of Object.keys(presets.Female)) {
    if (k === 'male' || !(k in asset.keys)) continue;
    const [A, B, t] = m < 0.5 ? [presets.Female, presets.Neutral, m * 2] : [presets.Neutral, presets.Male, m * 2 - 1];
    const base = A[k] + (B[k] - A[k]) * t;
    w[k] = THREE.MathUtils.clamp((o[k] ?? base) - base, -1, 1) * 1.6;
    // Shapes only grow well: taken away they dent the skin, so the minus side is short.
    if (k === 'breasts' || k === 'butt' || k === 'belly') w[k] = Math.max(w[k], -0.45);
  }
  return w;
}

// Rest-pose geometry and joint positions for those weights.
export function shapeBody(o, presets) {
  const w = keyWeights(o, presets);
  const pos = asset.position.slice();
  for (const [k, v] of Object.entries(w)) {
    if (!v) continue;
    const d = asset.keys[k];
    for (let i = 0; i < pos.length; i++) pos[i] += d[i] * v;
  }
  const joints = {};
  for (const [b, p] of Object.entries(asset.joints)) {
    const q = p.clone();
    for (const [k, v] of Object.entries(w)) { const d = asset.jointKeys[k]?.[b]; if (d && v) q.addScaledVector(d, v); }
    joints[b] = q;
  }
  return { pos, joints, asset };
}

// Skinned body geometry. extraArms: [{ offset: Vector3, rename: (bone) => name }]
// duplicates the arm (shoulder to fingertips) for 4- and 6-armed bodies.
export function bodyGeometry(pos, extraArms = []) {
  const bones = [...asset.bones];
  const bi = (n) => { let i = bones.indexOf(n); if (i < 0) { i = bones.length; bones.push(n); } return i; };
  const nv = asset.vertices;
  let P = Array.from(pos), SI = Array.from(asset.skinIndex), SW = Array.from(asset.skinWeight), I = Array.from(asset.index);
  // Rest normals, to tuck the roots of extra arms under the skin.
  let N = null;
  if (extraArms.length) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(Array.from(asset.index));
    g.computeVertexNormals();
    N = g.attributes.normal.array;
  }
  for (const ex of extraArms) {
    for (const side of ['left', 'right']) {
      const chain = (n) => n.startsWith(side) && !/Shoulder|Leg|Foot|Toes/.test(n);
      const map = new Map();
      for (let v = 0; v < nv; v++) {
        let a = 0;
        for (let j = 0; j < 4; j++) if (chain(asset.bones[asset.skinIndex[v * 4 + j]])) a += asset.skinWeight[v * 4 + j];
        if (a < 40) continue;
        // The copy grows out of the torso: where the arm's weight fades the
        // offset fades too and the skin sinks a little under the body's own,
        // so there is no cut edge, only a shoulder rising from the side.
        const t = Math.min(1, (a - 40) / 140), k = t * t * (3 - 2 * t), sink = (1 - k) * 0.012;
        map.set(v, P.length / 3);
        P.push(pos[v * 3] + ex.offset.x * k - N[v * 3] * sink, pos[v * 3 + 1] + ex.offset.y * k - N[v * 3 + 1] * sink, pos[v * 3 + 2] + ex.offset.z * k - N[v * 3 + 2] * sink);
        for (let j = 0; j < 4; j++) {
          const name = asset.bones[asset.skinIndex[v * 4 + j]];
          SI.push(bi(name.startsWith(side) ? ex.rename(name) : name));
          SW.push(asset.skinWeight[v * 4 + j]);
        }
      }
      for (let t = 0; t < asset.index.length; t += 3) {
        const a = map.get(asset.index[t]), b = map.get(asset.index[t + 1]), c = map.get(asset.index[t + 2]);
        if (a !== undefined && b !== undefined && c !== undefined) I.push(a, b, c);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(SI, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(SW.map((x) => x / 255), 4));
  geo.setIndex(P.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(I, 1) : new THREE.Uint16BufferAttribute(I, 1));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return { geo, bones };
}

// The skin of the rest-pose body seen from outside along dir: the outermost
// point on the line through origin, on the dir side (like surfacePoint).
export function meshSurface(geo) {
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  mesh.updateMatrixWorld(true);
  const ray = new THREE.Raycaster();
  return (origin, dir) => {
    const d = new THREE.Vector3(...dir).normalize();
    const o = new THREE.Vector3(...origin).addScaledVector(d, 1);
    ray.set(o, d.clone().negate());
    const hit = ray.intersectObject(mesh, false)[0];
    if (!hit) return { point: new THREE.Vector3(...origin), normal: d };
    const n = hit.face.normal.clone();
    return { point: hit.point, normal: n.dot(d) < 0 ? n.negate() : n };
  };
}

// Depth of the face seen from the front: z of the frontmost skin at (x, y),
// head-local, from the head's triangles rasterised on a fine grid.
export function frontDepth(shape, headPos, cell = 0.002) {
  const { asset, pos } = shape;
  const hi = asset.bones.indexOf('head');
  const x0 = -0.12, y0 = -0.12, NX = Math.ceil(0.24 / cell), NY = Math.ceil(0.4 / cell);
  const z = new Float32Array(NX * NY).fill(-Infinity);
  const isHead = (v) => {
    let w = 0;
    for (let j = 0; j < 4; j++) if (asset.skinIndex[v * 4 + j] === hi) w += asset.skinWeight[v * 4 + j];
    return w > 64;
  };
  const P = (v) => [pos[v * 3] - headPos.x, pos[v * 3 + 1] - headPos.y, pos[v * 3 + 2] - headPos.z];
  const idx = asset.index;
  for (let t = 0; t < idx.length; t += 3) {
    if (!isHead(idx[t]) && !isHead(idx[t + 1]) && !isHead(idx[t + 2])) continue;
    const a = P(idx[t]), b = P(idx[t + 1]), c = P(idx[t + 2]);
    const gx = (x) => (x - x0) / cell, gy = (y) => (y - y0) / cell;
    const minX = Math.max(0, Math.floor(Math.min(gx(a[0]), gx(b[0]), gx(c[0])))), maxX = Math.min(NX - 1, Math.ceil(Math.max(gx(a[0]), gx(b[0]), gx(c[0]))));
    const minY = Math.max(0, Math.floor(Math.min(gy(a[1]), gy(b[1]), gy(c[1])))), maxY = Math.min(NY - 1, Math.ceil(Math.max(gy(a[1]), gy(b[1]), gy(c[1]))));
    const d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    if (Math.abs(d) < 1e-12) continue;
    for (let j = minY; j <= maxY; j++) {
      for (let i = minX; i <= maxX; i++) {
        const px = x0 + i * cell, py = y0 + j * cell;
        const l1 = ((b[1] - c[1]) * (px - c[0]) + (c[0] - b[0]) * (py - c[1])) / d;
        const l2 = ((c[1] - a[1]) * (px - c[0]) + (a[0] - c[0]) * (py - c[1])) / d;
        const l3 = 1 - l1 - l2;
        if (l1 < -1e-6 || l2 < -1e-6 || l3 < -1e-6) continue;
        const zz = l1 * a[2] + l2 * b[2] + l3 * c[2];
        if (zz > z[j * NX + i]) z[j * NX + i] = zz;
      }
    }
  }
  return (x, y) => {
    const i = Math.round((x - x0) / cell), j = Math.round((y - y0) / cell);
    if (i < 0 || j < 0 || i >= NX || j >= NY) return NaN;
    const v = z[j * NX + i];
    return v === -Infinity ? NaN : v;
  };
}
