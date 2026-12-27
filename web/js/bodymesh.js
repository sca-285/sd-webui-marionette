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
  placeElbows(h.bones, joints, pos, arr.skinIndex, arr.skinWeight);
  const index = fillHoles(pos, arr.index);
  const trimmed = trimArmWeights(h.bones, joints, pos, arr.skinIndex, arr.skinWeight);
  const skin = smoothShoulders(h.bones, pos, index, arr.skinIndex, trimmed);
  for (const side of ['left', 'right']) {
    hingeBlend(h.bones, joints, pos, skin.index, skin.weight, side + 'UpperArm', side + 'LowerArm', side + 'Hand', 0.045);
    hingeBlend(h.bones, joints, pos, skin.index, skin.weight, side + 'UpperLeg', side + 'LowerLeg', side + 'Foot', 0.05);
  }
  fattenFingers(h.bones, joints, pos, skin.index, skin.weight);
  return { bones: h.bones, position: pos, index, skinIndex: skin.index, skinWeight: skin.weight, keys, joints, jointKeys, vertices: h.vertices };
}

// Shoulder skin weights, smoothed. As exported, the weights change from chest
// to upper arm within a ring or two of vertices, and split vertices along the
// seams carry different weights: with the arms raised the armpit tore open
// and the chest and belly folded in hard ridges. The weights round the
// shoulders (and a band of trunk below) are spread over the welded surface a
// few times, then cut back to four influences.
// Smoothed: the shoulders and upper arms, and the trunk (its spine, chest and
// hips weights met in a jagged line that a twisted waist showed as a shelf).
const SHOULDER_BONE = /(Shoulder|UpperArm|UpperLeg)$|^(hips|spine\d*|chest)$/;
// The source's automatic weights let the upper arm pull on the ribs and the
// side of the chest below the armpit (they sat next to the arm in the rest
// pose): an arm brought across the chest then dragged a shelf of rib skin
// with it. Skin further from the arm's axis than the arm is thick loses its
// arm weight, gradually, to the trunk bones it already had (or the chest).
function trimArmWeights(bones, joints, pos, skinIndex, skinWeight, { r0 = 0.08, r1 = 0.11 } = {}) {
  const out = new Uint8Array(skinWeight);
  const chest = bones.indexOf('chest');
  const a = new THREE.Vector3(), b = new THREE.Vector3(), p = new THREE.Vector3(), q = new THREE.Vector3();
  for (const side of ['left', 'right']) {
    if (!joints[side + 'UpperArm'] || !joints[side + 'LowerArm']) continue;
    const arm = new Set(bones.map((n, i) => (n.startsWith(side) && /UpperArm|LowerArm|Hand|Thumb|Index|Middle|Ring|Little/.test(n) ? i : -1)).filter((i) => i >= 0));
    a.copy(joints[side + 'UpperArm']);
    b.copy(joints[side + 'LowerArm']);
    const ab = b.clone().sub(a), L2 = ab.lengthSq();
    for (let v = 0; v < pos.length / 3; v++) {
      let w = 0;
      for (let j = 0; j < 4; j++) if (arm.has(skinIndex[v * 4 + j])) w += out[v * 4 + j];
      if (!w) continue;
      p.set(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
      const t = p.clone().sub(a).dot(ab) / L2;
      // Only the trunk beside the upper arm (not the shoulder cap above it,
      // nor the forearm and hand).
      if (t < 0.25 || t > 1) continue;
      const d = p.distanceTo(q.copy(a).addScaledVector(ab, t));
      const k = Math.min(1, Math.max(0, (d - r0) / (r1 - r0)));
      if (!k) continue;
      let take = 0;
      for (let j = 0; j < 4; j++) if (arm.has(skinIndex[v * 4 + j])) { const c = Math.round(out[v * 4 + j] * k); out[v * 4 + j] -= c; take += c; }
      let rest = 0;
      for (let j = 0; j < 4; j++) if (!arm.has(skinIndex[v * 4 + j])) rest += out[v * 4 + j];
      if (rest > 0) {
        let given = 0, big = -1;
        for (let j = 0; j < 4; j++) {
          if (arm.has(skinIndex[v * 4 + j]) || !out[v * 4 + j]) continue;
          const g = Math.floor((take * out[v * 4 + j]) / rest);
          out[v * 4 + j] += g; given += g;
          if (big < 0 || out[v * 4 + j] > out[v * 4 + big]) big = j;
        }
        out[v * 4 + big] += take - given;
      } else {
        // Arm-only vertex: hand its weight to the chest, in the arm slot that lost most.
        let j0 = 0;
        for (let j = 1; j < 4; j++) if (out[v * 4 + j] < out[v * 4 + j0]) j0 = j;
        if (chest >= 0) { skinIndex[v * 4 + j0] = chest; out[v * 4 + j0] += take; }
      }
    }
  }
  return out;
}

// The exported elbow joint sits 3 cm too far down the arm and on the front
// skin of it (the forearm hinged about a point in front of the elbow, so a
// bent arm sheared and the forearm came out stubby next to a long upper
// arm). It moves up to where the elbow's bony knobs widen the arm (90% of
// the way from the shoulder, as measured on the mesh) and into the middle
// of the arm there.
function placeElbows(bones, joints, pos, skinIndex, skinWeight) {
  for (const side of ['left', 'right']) {
    const S = joints[side + 'UpperArm'], E = joints[side + 'LowerArm'], W = joints[side + 'Hand'];
    if (!S || !E || !W) continue;
    const ids = new Set([side + 'UpperArm', side + 'LowerArm'].map((n) => bones.indexOf(n)));
    const u = W.clone().sub(S).normalize();
    const t = E.clone().sub(S).dot(u) * 0.9;
    const c = new THREE.Vector3(), p = new THREE.Vector3();
    let n = 0;
    for (let v = 0; v < pos.length / 3; v++) {
      let bi = skinIndex[v * 4], w = skinWeight[v * 4];
      for (let j = 1; j < 4; j++) if (skinWeight[v * 4 + j] > w) { w = skinWeight[v * 4 + j]; bi = skinIndex[v * 4 + j]; }
      if (!ids.has(bi)) continue;
      p.set(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
      if (Math.abs(p.clone().sub(S).dot(u) - t) > 0.008) continue;
      c.add(p); n++;
    }
    if (n < 8) continue;
    c.divideScalar(n);
    // On the arm's axis at t, moved to the middle of the ring there.
    const onAxis = S.clone().addScaledVector(u, t);
    const off = c.sub(onAxis);
    off.addScaledVector(u, -off.dot(u));
    E.copy(onAxis.add(off));
  }
}

// The shoulder and hip smoothing above spreads the upper arm's and thigh's
// weights well past the elbow and knee (they lie inside its region): bent,
// the arm and leg curved like hoses with no joint in them. The blend from
// the upper to the lower bone is laid again round the joint itself, over
// +-band along the limb.
function hingeBlend(bones, joints, pos, skinIndex, skinWeight, upper, lower, end, band) {
  const S = joints[upper], E = joints[lower], W = joints[end];
  const U = bones.indexOf(upper), L = bones.indexOf(lower);
  if (!S || !E || !W || U < 0 || L < 0) return;
  const u = W.clone().sub(E).normalize(), p = new THREE.Vector3();
  band *= SCALE;
  for (let v = 0; v < pos.length / 3; v++) {
    let jU = -1, jL = -1, free = -1;
    for (let j = 0; j < 4; j++) {
      const b = skinIndex[v * 4 + j], w = skinWeight[v * 4 + j];
      if (b === U && w) jU = j; else if (b === L && w) jL = j;
      else if (!w) free = j;
    }
    if (jU < 0 && jL < 0) continue;
    // Along the lower bone from the joint (the upper side measured the same
    // way, along the lower bone's line, which is right for a straight limb).
    p.set(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
    const x = p.sub(E).dot(u) / band;
    const tot = (jU >= 0 ? skinWeight[v * 4 + jU] : 0) + (jL >= 0 ? skinWeight[v * 4 + jL] : 0);
    if (x < -1 || x > 1) {
      // Outside the band: all upper above it, all lower below it.
      if (x < -1 && jL >= 0 && jU >= 0) { skinWeight[v * 4 + jU] = tot; skinWeight[v * 4 + jL] = 0; }
      if (x > 1 && jL >= 0 && jU >= 0) { skinWeight[v * 4 + jL] = tot; skinWeight[v * 4 + jU] = 0; }
      continue;
    }
    const k = 0.5 + 0.5 * Math.sin((x * Math.PI) / 2);
    if (jU < 0) { if (free < 0) continue; jU = free; skinIndex[v * 4 + jU] = U; free = -1; }
    if (jL < 0) { if (free < 0) { if (jU === free) continue; continue; } jL = free; skinIndex[v * 4 + jL] = L; }
    const wl = Math.round(tot * k);
    skinWeight[v * 4 + jL] = wl;
    skinWeight[v * 4 + jU] = tot - wl;
  }
}

// The retopo's fingers are thin, the last two segments most of all (a
// distal index segment 5 mm round, the little finger's 3 mm): a closed hand
// showed bony hooks rather than fingers. The middle and distal segments are
// pushed out from their bone axis to a plain adult width, by each vertex's
// weight on that bone, so the knuckle creases blend into the unscaled palm.
// Radii in metres at the source scale: [middle segment, distal segment].
const FINGER_K = globalThis.__fingerK ?? 1.15;
// [base, middle, distal] segment radii. The base segments were thin too:
// a closed fist showed a row of separate hooks with gaps between them.
const FINGER_R = { Thumb: [0.0095, 0.0085, 0.0078], Index: [0.0085, 0.0074, 0.0066], Middle: [0.0088, 0.0078, 0.0068], Ring: [0.0083, 0.0074, 0.0064], Little: [0.0074, 0.0066, 0.0057] };
function fattenFingers(bones, joints, pos, skinIndex, skinWeight) {
  const segs = new Map();
  for (const side of ['left', 'right']) {
    for (const [f, rs] of Object.entries(FINGER_R)) {
      for (let k = 0; k <= 2; k++) {
        const b = bones.indexOf(side + f + k), a = joints[side + f + k];
        const c = joints[side + f + (k < 2 ? k + 1 : 'Tip')];
        if (b < 0 || !a || !c) continue;
        const u = c.clone().sub(a), L = u.length();
        segs.set(b, { a: a.clone(), u: u.divideScalar(L), L, want: rs[k] * SCALE * FINGER_K, tip: k === 2, base: k === 0, mid: new THREE.Vector3(), n: 0, r: [], end: 0 });
      }
    }
  }
  const p = new THREE.Vector3(), q = new THREE.Vector3();
  const nv = pos.length / 3, dom = new Int32Array(nv).fill(-1);
  let t = 0;
  const radial = (s, v) => {
    p.set(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]).sub(s.a);
    t = p.dot(s.u);
    return p.addScaledVector(s.u, -Math.min(Math.max(t, 0), s.L));
  };
  for (let v = 0; v < nv; v++) {
    let best = 0;
    for (let j = 0; j < 4; j++) {
      const b = skinIndex[v * 4 + j], w = skinWeight[v * 4 + j];
      if (w > best && segs.has(b)) { best = w; dom[v] = b; }
    }
  }
  // The bones run off-centre in the flesh (nearer the nail): measure and
  // push out from the middle of each segment's cross-section instead.
  for (let v = 0; v < nv; v++) {
    if (dom[v] < 0) continue;
    const s = segs.get(dom[v]);
    q.copy(radial(s, v));
    if (t > 0 && t < s.L * 0.8) { s.mid.add(q); s.n++; }
  }
  for (const s of segs.values()) if (s.n) s.a.addScaledVector(s.mid, 1 / s.n);
  for (let v = 0; v < nv; v++) {
    if (dom[v] < 0) continue;
    const s = segs.get(dom[v]);
    s.r.push(radial(s, v).length());
    s.end = Math.max(s.end, t);
  }
  for (const s of segs.values()) {
    if (!s.r.length) { s.k = 1; continue; }
    s.r.sort((x, y) => x - y);
    s.k = Math.min(1.8, Math.max(1, s.want / s.r[s.r.length >> 1]));
  }
  for (let v = 0; v < nv; v++) {
    if (dom[v] < 0) continue;
    let k = 0, sum = 0;
    for (let j = 0; j < 4; j++) {
      const w = skinWeight[v * 4 + j];
      sum += w;
      k += w * (segs.get(skinIndex[v * 4 + j])?.k ?? 1);
    }
    k = sum ? k / sum : 1;
    const s = segs.get(dom[v]);
    q.copy(radial(s, v));
    const r = q.length();
    if (r < 1e-6) continue;
    // The base segment grows out of the palm: keep the knuckle web as it is
    // and thicken only beyond it.
    if (s.base) k = 1 + (k - 1) * Math.min(1, Math.max(0, (t / s.L - 0.15) / 0.3));
    let want = r * k;
    // The exported tips taper to a point (a claw on a closed hand): the
    // last few millimetres are filled out to a round pad.
    if (s.tip) {
      const t0 = s.end - s.want;
      if (t > t0) want = Math.max(want, s.want * Math.sqrt(Math.max(0, 1 - ((t - t0) / s.want) ** 2)));
    }
    q.multiplyScalar(want / r - 1);
    pos[v * 3] += q.x; pos[v * 3 + 1] += q.y; pos[v * 3 + 2] += q.z;
  }
}

// The retopo left a few small holes (one in the right armpit, one behind the
// right ear, missing triangles at finger and toe tips). They show as tears
// once the skin stretches. Close every simple boundary loop with triangles
// over its own vertices, so the shape keys and skin weights stay as they are.
function fillHoles(pos, index, maxLoop = 32) {
  const next = new Map(), use = new Map();
  for (let t = 0; t < index.length; t += 3) for (let k = 0; k < 3; k++) {
    const u = index[t + k], v = index[t + (k + 1) % 3], key = u < v ? u + ',' + v : v + ',' + u;
    use.set(key, (use.get(key) || 0) + 1);
  }
  let simple = true;
  const outDeg = new Map();
  for (let t = 0; t < index.length; t += 3) for (let k = 0; k < 3; k++) {
    const u = index[t + k], v = index[t + (k + 1) % 3], key = u < v ? u + ',' + v : v + ',' + u;
    if (use.get(key) !== 1) continue;
    // The hole runs the other way round from its bordering triangles.
    outDeg.set(v, (outDeg.get(v) || 0) + 1);
    next.set(v, u);
  }
  const added = [], seen = new Set();
  const d = (a, b) => Math.hypot(pos[a * 3] - pos[b * 3], pos[a * 3 + 1] - pos[b * 3 + 1], pos[a * 3 + 2] - pos[b * 3 + 2]);
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop = [];
    let u = start;
    simple = true;
    while (!seen.has(u)) {
      seen.add(u);
      loop.push(u);
      if (outDeg.get(u) !== 1) simple = false;
      u = next.get(u);
      if (u === undefined) { simple = false; break; }
    }
    if (!simple || u !== start || loop.length < 3 || loop.length > maxLoop) continue;
    // Clip the corner whose neighbours are closest, until a triangle is left.
    while (loop.length > 3) {
      let best = 0, bd = Infinity;
      for (let i = 0; i < loop.length; i++) {
        const l = d(loop[(i + loop.length - 1) % loop.length], loop[(i + 1) % loop.length]);
        if (l < bd) { bd = l; best = i; }
      }
      const n = loop.length;
      added.push(loop[(best + n - 1) % n], loop[best], loop[(best + 1) % n]);
      loop.splice(best, 1);
    }
    added.push(...loop);
  }
  if (!added.length) return index;
  const out = new index.constructor(index.length + added.length);
  out.set(index);
  out.set(added, index.length);
  return out;
}

function smoothShoulders(bones, pos, index, skinIndex, skinWeight, { rings = 4, passes = 30, rate = 0.5 } = {}) {
  const nv = pos.length / 3;
  // Weld: one id for vertices at the same place.
  const weld = new Int32Array(nv), seen = new Map();
  for (let v = 0; v < nv; v++) {
    const k = `${Math.round(pos[v * 3] * 1e5)},${Math.round(pos[v * 3 + 1] * 1e5)},${Math.round(pos[v * 3 + 2] * 1e5)}`;
    let w = seen.get(k);
    if (w === undefined) { w = seen.size; seen.set(k, w); }
    weld[v] = w;
  }
  const nw = seen.size;
  const nb = new Array(nw);
  for (let i = 0; i < nw; i++) nb[i] = new Set();
  for (let t = 0; t < index.length; t += 3) {
    const a = weld[index[t]], b = weld[index[t + 1]], c = weld[index[t + 2]];
    nb[a].add(b).add(c); nb[b].add(a).add(c); nb[c].add(a).add(b);
  }
  // Weights per welded vertex (averaged over its copies), as maps bone -> w.
  const W = Array.from({ length: nw }, () => new Map()), cnt = new Uint16Array(nw);
  for (let v = 0; v < nv; v++) {
    const m = W[weld[v]];
    cnt[weld[v]]++;
    for (let j = 0; j < 4; j++) {
      const w = skinWeight[v * 4 + j];
      if (w) m.set(skinIndex[v * 4 + j], (m.get(skinIndex[v * 4 + j]) || 0) + w);
    }
  }
  for (let i = 0; i < nw; i++) for (const [b, w] of W[i]) W[i].set(b, w / cnt[i]);
  // The region: anything the shoulder or upper arm moves, grown a few rings.
  const shoulderIdx = new Set(bones.map((b, i) => (SHOULDER_BONE.test(b) ? i : -1)).filter((i) => i >= 0));
  let region = new Set();
  for (let i = 0; i < nw; i++) for (const b of W[i].keys()) if (shoulderIdx.has(b)) { region.add(i); break; }
  for (let r = 0; r < rings; r++) {
    const grow = new Set(region);
    for (const i of region) for (const j of nb[i]) grow.add(j);
    region = grow;
  }
  const list = [...region];
  for (let p = 0; p < passes; p++) {
    const next = list.map((i) => {
      const acc = new Map();
      for (const j of nb[i]) for (const [b, w] of W[j]) acc.set(b, (acc.get(b) || 0) + w / nb[i].size);
      const out = new Map();
      for (const b of new Set([...W[i].keys(), ...acc.keys()])) out.set(b, (1 - rate) * (W[i].get(b) || 0) + rate * (acc.get(b) || 0));
      return out;
    });
    list.forEach((i, k) => { W[i] = next[k]; });
  }
  const outI = new Uint16Array(skinIndex), outW = new Uint8Array(skinWeight);
  for (let v = 0; v < nv; v++) {
    if (!region.has(weld[v])) continue;
    const top = [...W[weld[v]]].sort((a, b) => b[1] - a[1]).slice(0, 4);
    const sum = top.reduce((s, [, w]) => s + w, 0) || 1;
    // Whole steps of 1/255 that add up to 255, the rest of the rounding on
    // the biggest.
    const q = top.map(([, w]) => Math.floor((w / sum) * 255));
    q[0] += 255 - q.reduce((a, b) => a + b, 0);
    for (let j = 0; j < 4; j++) {
      outI[v * 4 + j] = top[j] ? top[j][0] : 0;
      outW[v * 4 + j] = top[j] ? q[j] : 0;
    }
  }
  return { index: outI, weight: outW };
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

// Normals that follow the posed skin. The GPU skins a normal with the same
// blend of bone matrices as its vertex, and where the weights of two bones
// that are turned far apart change from one vertex to the next (the shoulder
// of a raised arm) neighbouring normals point every which way: the skin is
// smooth but the light breaks into a jagged band. Before a frame with a new
// pose this works out the true normals of the posed surface on the CPU and
// stores each one back in rest space (through the inverse of its vertex's
// blended matrix), so that the GPU's own skinning turns it into the right one.
export function fitPosedNormals(mesh) {
  const geo = mesh.geometry, pos = geo.attributes.position, idx = geo.index.array;
  const si = geo.attributes.skinIndex.array, sw = geo.attributes.skinWeight.array;
  const nor = geo.attributes.normal, n = pos.count;
  const P = new Float32Array(n * 3), N = new Float32Array(n * 3), M = new Float32Array(n * 9);
  const bone = [], key = new Float32Array(mesh.skeleton.bones.length * 16);
  const bm = new THREE.Matrix4(), tmp = new THREE.Matrix4();
  let lastKey = null;
  // Vertex neighbours (CSR), for smoothing the normals.
  const SMOOTH_PASSES = 2, S = new Float32Array(n * 3);
  const nb = Array.from({ length: n }, () => new Set());
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    nb[a].add(b).add(c); nb[b].add(a).add(c); nb[c].add(a).add(b);
  }
  const adj0 = new Uint32Array(n + 1);
  for (let v = 0; v < n; v++) adj0[v + 1] = adj0[v] + nb[v].size;
  const adj = new Uint32Array(adj0[n]);
  for (let v = 0, k = 0; v < n; v++) for (const u of nb[v]) adj[k++] = u;
  const update = () => {
    const sk = mesh.skeleton;
    // Bone matrices in the mesh's bind space, like the shader's.
    for (let b = 0; b < sk.bones.length; b++) {
      tmp.multiplyMatrices(sk.bones[b].matrixWorld, sk.boneInverses[b]);
      bm.multiplyMatrices(mesh.bindMatrixInverse, tmp).multiply(mesh.bindMatrix);
      bone[b] = bm.elements.slice();
      key.set(bone[b], b * 16);
    }
    if (lastKey && lastKey.every((x, i) => Math.abs(x - key[i]) < 1e-6)) return;
    lastKey = key.slice();
    const pa = pos.array, m = new Float32Array(12);
    for (let v = 0; v < n; v++) {
      m.fill(0);
      for (let j = 0; j < 4; j++) {
        const w = sw[v * 4 + j];
        if (!w) continue;
        const e = bone[si[v * 4 + j]];
        m[0] += w * e[0]; m[1] += w * e[1]; m[2] += w * e[2];
        m[3] += w * e[4]; m[4] += w * e[5]; m[5] += w * e[6];
        m[6] += w * e[8]; m[7] += w * e[9]; m[8] += w * e[10];
        m[9] += w * e[12]; m[10] += w * e[13]; m[11] += w * e[14];
      }
      const x = pa[v * 3], y = pa[v * 3 + 1], z = pa[v * 3 + 2];
      P[v * 3] = m[0] * x + m[3] * y + m[6] * z + m[9];
      P[v * 3 + 1] = m[1] * x + m[4] * y + m[7] * z + m[10];
      P[v * 3 + 2] = m[2] * x + m[5] * y + m[8] * z + m[11];
      M.set(m.subarray(0, 9), v * 9);
    }
    N.fill(0);
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
      const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const k of [a, b, c]) { N[k] += nx; N[k + 1] += ny; N[k + 2] += nz; }
    }
    // A couple of neighbour-averaging passes: the true posed normals also
    // show every little shelf where two bones' weights meet (a twisted waist,
    // a raised thigh), which the eye reads as a scar. Smoothed, the large
    // shape stays and the shelves go.
    for (let pass = 0; pass < SMOOTH_PASSES; pass++) {
      for (let v = 0; v < n; v++) {
        const l = Math.hypot(N[v * 3], N[v * 3 + 1], N[v * 3 + 2]) || 1;
        S[v * 3] = N[v * 3] / l; S[v * 3 + 1] = N[v * 3 + 1] / l; S[v * 3 + 2] = N[v * 3 + 2] / l;
      }
      for (let v = 0; v < n; v++) {
        let x = S[v * 3], y = S[v * 3 + 1], z = S[v * 3 + 2];
        for (let k = adj0[v]; k < adj0[v + 1]; k++) { const u = adj[k] * 3; x += S[u]; y += S[u + 1]; z += S[u + 2]; }
        N[v * 3] = x; N[v * 3 + 1] = y; N[v * 3 + 2] = z;
      }
    }
    const out = nor.array;
    for (let v = 0; v < n; v++) {
      // Column-major 3x3 blend: solve m * r = posed normal for r.
      const m = M.subarray(v * 9, v * 9 + 9);
      const a = m[0], b = m[3], c = m[6], d = m[1], e = m[4], f = m[7], g = m[2], h = m[5], i = m[8];
      const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
      const det = a * A + b * B + c * C;
      const nx = N[v * 3], ny = N[v * 3 + 1], nz = N[v * 3 + 2];
      if (Math.abs(det) < 1e-9) continue;
      let rx = (A * nx + -(b * i - c * h) * ny + (b * f - c * e) * nz) / det;
      let ry = (B * nx + (a * i - c * g) * ny + -(a * f - c * d) * nz) / det;
      let rz = (C * nx + -(a * h - b * g) * ny + (a * e - b * d) * nz) / det;
      const l = Math.hypot(rx, ry, rz) || 1;
      out[v * 3] = rx / l; out[v * 3 + 1] = ry / l; out[v * 3 + 2] = rz / l;
    }
    nor.needsUpdate = true;
  };
  mesh.onBeforeRender = update;
  return update;
}

// Twist helpers for the arms. A forearm turns along its length (the radius
// rolls round the ulna) and an upper arm turns in its socket, but a skin bound
// to one bone per segment turns all at once at the joint above, and the
// elbow or shoulder wrings like a towel. Each upper and lower arm gets helper
// bones that undo part of the segment's own twist: none at its far end, all
// of it at the joint, so the skin turns gradually along the limb. The rig
// never sees them (no name, not in rig.map): they follow their bone.
const TWIST_NODES = [0, 1 / 3, 2 / 3];
export function addTwistHelpers(body, boneOf, sides = ['left', 'right']) {
  const geo = body.geometry, si = geo.attributes.skinIndex, sw = geo.attributes.skinWeight, pos = geo.attributes.position;
  const bones = [...body.skeleton.bones];
  const inv = new THREE.Matrix4().copy(body.matrixWorld).invert();
  const segs = [];
  for (const side of sides) {
    for (const [key, next] of [['LowerArm', 'Hand']]) {
      const B = boneOf(side + key), C = boneOf(side + next);
      const bi = bones.indexOf(B);
      if (!B || !C || bi < 0 || C.parent !== B) continue;
      const axis = C.position.clone().normalize(), rest = B.quaternion.clone();
      const nodes = TWIST_NODES.map((f) => {
        const h = new THREE.Bone();
        h.userData.twistOf = side + key;
        const q = new THREE.Quaternion(), d = new THREE.Quaternion(), t = new THREE.Quaternion(), id = new THREE.Quaternion();
        h.updateMatrixWorld = function (force) {
          // The segment's own turn about its length, since the rest pose.
          d.copy(rest).invert().multiply(B.quaternion);
          const along = axis.x * d.x + axis.y * d.y + axis.z * d.z;
          t.set(axis.x * along, axis.y * along, axis.z * along, d.w);
          if (t.lengthSq() < 1e-12) t.identity(); else t.normalize();
          q.copy(id).slerp(t.invert(), 1 - f);
          this.quaternion.copy(q);
          THREE.Bone.prototype.updateMatrixWorld.call(this, force);
        };
        B.add(h);
        h.updateMatrixWorld(true);
        bones.push(h);
        return { f, i: bones.length - 1 };
      });
      const a = B.getWorldPosition(new THREE.Vector3()).applyMatrix4(inv), b = C.getWorldPosition(new THREE.Vector3()).applyMatrix4(inv);
      segs.push({ bi, a, ab: b.clone().sub(a), nodes: [...nodes, { f: 1, i: bi }] });
    }
  }
  if (!segs.length) return;
  const p = new THREE.Vector3();
  for (let v = 0; v < pos.count; v++) {
    const m = new Map();
    for (let j = 0; j < 4; j++) { const w = sw.getComponent(v, j); if (w > 0) m.set(si.getComponent(v, j), (m.get(si.getComponent(v, j)) || 0) + w); }
    let changed = false;
    for (const s of segs) {
      const w = m.get(s.bi);
      if (!w) continue;
      p.fromBufferAttribute(pos, v);
      const t = Math.min(1, Math.max(0, p.sub(s.a).dot(s.ab) / s.ab.lengthSq()));
      let k = 0;
      while (k < s.nodes.length - 2 && t > s.nodes[k + 1].f) k++;
      const n0 = s.nodes[k], n1 = s.nodes[k + 1], u = (t - n0.f) / (n1.f - n0.f);
      m.delete(s.bi);
      m.set(n0.i, (m.get(n0.i) || 0) + w * (1 - u));
      m.set(n1.i, (m.get(n1.i) || 0) + w * u);
      changed = true;
    }
    if (!changed) continue;
    const top = [...m.entries()].sort((x, y) => y[1] - x[1]).slice(0, 4);
    const sum = top.reduce((s, x) => s + x[1], 0) || 1;
    for (let j = 0; j < 4; j++) {
      si.setComponent(v, j, top[j] ? top[j][0] : 0);
      sw.setComponent(v, j, top[j] ? top[j][1] / sum : 0);
    }
  }
  si.needsUpdate = sw.needsUpdate = true;
  body.updateMatrixWorld(true);
  body.bind(new THREE.Skeleton(bones), body.matrixWorld);
}
