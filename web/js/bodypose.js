// Full-body poses. A pose is written the way an animator thinks about a body,
// from the hips out, and works on any rig (T- or A-pose rest):
//
//   hips:   [pitch, yaw, roll] degrees. pitch + = lean forward, yaw + = turn to
//           the character's left, roll + = tilt to the character's left.
//   spine:  [pitch, yaw, roll] total bend of the back, shared by the spine joints
//           (yaw = twist of the chest against the hips).
//   neck, head: [pitch, yaw, roll] each, relative to the bone below.
//   shoulders: { left: [raise, forward] } degrees (shrug / reach).
//   arms:   directions in the chest frame (+X the character's left, +Y up the
//           spine, +Z out of the chest): leftUpperArm, leftLowerArm.
//   armsIn: 'world' gives the arm directions in the upright frame instead
//           (easier for prone, crawling and upside-down bodies).
//   legs:   directions of leftUpperLeg, leftLowerLeg, leftFoot in the upright
//           frame of the character (+Y straight up, +Z the way it faces), so a
//           lean or a twist of the hips keeps the feet where they are;
//           legsIn: 'hips' gives them in the pelvis frame instead (lying, flips).
//           Unspecified arms hang relaxed, unspecified legs stand straight
//           (unless the hips are lying down), unspecified hands are relaxed.
//   ik:     put a hand or foot on a body part: { leftHand: { at, off, pole } }
//           (skin: true moves a hand target under the skin of the trunk or
//           head out to rest on it, gap metres from wrist to skin)
//           at = a bone ('head', 'neck', 'chest', 'hips', 'leftUpperLeg' (thigh),
//           'leftLowerLeg' (knee), 'rightHand', ...), off = [x, y, z] metres
//           from it in the upright frame, pole = the way the elbow / knee
//           points (upright frame). Solved after the limb directions.
//   forearm: { left: deg } turn of the forearm about itself (+ = palm turns down / in).
//   wrist:  { left: [flex, deviation] } degrees (+ flex = towards the palm).
//   hands:  { left: shape name or shape } (handshapes.js).
//   feet:   'flat' keeps unspecified feet level with the floor (default for
//           standing poses), 'free' lets them follow the shins.
//   ground: 'lowest' (default: the lowest part of the body rests on the floor),
//           a number = hips height in metres, or 'keep'.
//   lift:   metres above the floor after grounding (jumps, flying).
//   support: [category, item, [x, y, z], yaw] a library prop placed in the
//           character's frame (+X left, +Z forward, from the point under the hips).
//           When the hips are over the prop (seat, bed, crate to stand on), the
//           body settles onto it: lowered or raised until it rests on the top
//           without sinking in, whatever the body's proportions (settle: false
//           keeps the given height; rest: 'feet' when standing on it). The prop then
//           slides clear of any side the body sinks into (clear: false keeps it);
//           lean: true brings its top to the trunk (bent over a table). ik targets can use at: 'support' with off
//           in the prop's frame from the centre of its top (hand on a table,
//           foot on a step); they are solved once the body is in place.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { trunkProbe } from './clearance.js';

// Shoulder lift for a raised arm: from this angle off straight down (degrees),
// this much per degree, at most this much.
const ARM_LIFT_FROM = 70, ARM_LIFT_RATE = 0.45, ARM_LIFT_MAX = 40;

// Wrist distance from the middle of the skull for a hand resting on the head.
const HEAD_REST = 0.13;
import { setHandShape, HAND_SHAPES } from './handshapes.js';
import { LIBRARY } from './library.js';

const D = THREE.MathUtils.degToRad;
const wpos = (o, v = new THREE.Vector3()) => o.getWorldPosition(v);
const wquat = (o) => o.getWorldQuaternion(new THREE.Quaternion());
const SIDES = ['left', 'right'];
// Component j of item i (InterleavedBufferAttribute has no getComponent in r160).
const comp = (a, i, j) => (j === 0 ? a.getX(i) : j === 1 ? a.getY(i) : j === 2 ? a.getZ(i) : a.getW(i));
const euler = (a) => new THREE.Quaternion().setFromEuler(new THREE.Euler(D(a[0] || 0), D(a[1] || 0), -D(a[2] || 0), 'YXZ'));

function spineKeys(rig) {
  const out = [];
  for (let i = 0; rig.map['spine' + i]; i++) out.push('spine' + i);
  return out;
}

// Rotate a bone relative to its parent, by q expressed in the character's rest axes.
function setRel(rig, key, parentDelta, q) {
  const b = rig.map[key];
  if (!b) return;
  rig.setWorldQuat(b, parentDelta.clone().multiply(q).multiply(rig.rest[key].wq));
}

// Lowest point of the character: skinned or rigid meshes, vertex-exact.
function lowestY(root) {
  const box = new THREE.Box3();
  root.updateMatrixWorld(true);
  root.traverse((o) => { if (o.isMesh && o.visible && !o.userData.noBounds) box.expandByObject(o, true); });
  return box.isEmpty() ? null : box.min.y;
}

// ---- Support props: where main.js puts them (see supportMatrix there), and a
// BVH of their surface for contact tests.
const supportCache = new Map();
function supportShape(sup) {
  const key = sup[0] + '/' + sup[1];
  if (!supportCache.has(key)) {
    const poly = [LIBRARY[sup[0]]?.[sup[1]]?.()].flat()[0];
    if (!poly) { supportCache.set(key, null); return null; }
    const geo = poly.toIndexedGeometry();
    geo.computeBoundingBox();
    supportCache.set(key, { bvh: new MeshBVH(geo), box: geo.boundingBox.clone(), geo });
  }
  return supportCache.get(key);
}
function supportFrame(rig, sup) {
  const yaw = rig.facing();
  const hp = wpos(rig.map.hips);
  const off = new THREE.Vector3(...(sup[2] || [0, 0, 0])).applyQuaternion(yaw);
  const q = yaw.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), D(sup[3] || 0)));
  return new THREE.Matrix4().compose(new THREE.Vector3(hp.x + off.x, off.y, hp.z + off.z), q, new THREE.Vector3(1, 1, 1));
}
const RAYS = [new THREE.Vector3(0.31, 0.83, 0.47), new THREE.Vector3(-0.72, 0.11, 0.69), new THREE.Vector3(0.05, -0.97, 0.24)].map((v) => v.normalize());
const _ray = new THREE.Ray();
// Depth of a point inside the prop under an upward-facing surface (a seat, a
// mattress, a step): 0 outside, or when the nearest surface is a side (a
// backrest or a wall is a matter of where the prop stands, not of height).
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3();
function insideDepth(shape, p) {
  if (!shape.box.containsPoint(p)) return 0;
  let odd = 0;
  for (let i = 0; i < 3; i++) {
    _ray.set(p, RAYS[i]);
    if (shape.bvh.raycast(_ray, THREE.DoubleSide).length % 2) odd++;
    if (odd >= 2 || odd + (2 - i) < 2) break;
  }
  if (odd < 2) return 0;
  const hit = shape.bvh.closestPointToPoint(p, {});
  const pos = shape.geo.attributes.position, idx = shape.geo.index, f = hit.faceIndex * 3;
  _a.fromBufferAttribute(pos, idx.getX(f)); _b.fromBufferAttribute(pos, idx.getX(f + 1)); _c.fromBufferAttribute(pos, idx.getX(f + 2));
  const n = _c.sub(_b).cross(_a.sub(_b)).normalize();
  return Math.abs(n.y) > 0.7 ? hit.distance : 0;
}
// Character vertices near the prop, in the prop's frame. Only the parts a body
// rests on (hips, back, head, thighs) count: a hand or a shin poking into the
// prop is the pose's business, not a reason to lift the whole body.
function bodySamples(root, rig, inv, box, reach, rest = 'seat') {
  const out = [];
  const v = new THREE.Vector3();
  const near = box.clone().expandByVector(new THREE.Vector3(0.02, reach, 0.02));
  const restKeys = rest === 'feet' ? /^(left|right)(LowerLeg|Foot|Toes)$/ : /^(hips|spine\d+|neck|head|leftUpperLeg|rightUpperLeg)$/;
  const resting = new Set(Object.entries(rig.map).filter(([k]) => restKeys.test(k)).map(([, b]) => b));
  const boneOf = (o) => { for (let p = o; p; p = p.parent) if (p.isBone || resting.has(p)) return p; return null; };
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if (!o.isMesh || !o.visible || o.userData.noBounds) return;
    const pos = o.geometry.attributes.position;
    const si = o.isSkinnedMesh && o.geometry.attributes.skinIndex, sw = si && o.geometry.attributes.skinWeight;
    const bones = o.skeleton?.bones;
    const fixed = si ? null : boneOf(o);
    if (!si && !resting.has(fixed)) return;
    for (let i = 0; i < pos.count; i += 2) {
      let bone = fixed;
      if (si) {
        let best = 0, w = -1;
        for (let j = 0; j < 4; j++) { const x = comp(sw, i, j); if (x > w) { w = x; best = comp(si, i, j); } }
        bone = bones[best];
        if (!resting.has(bone)) continue;
      }
      o.getVertexPosition(i, v);
      o.localToWorld(v).applyMatrix4(inv);
      if (near.containsPoint(v)) { const c = v.clone(); c.bone = bone; out.push(c); }
    }
  });
  return out;
}
// Vertical shift that rests the body on the prop: the lowest one with no part
// sunk in deeper than tol, the feet staying above the floor.
// Lowest point of a hand (palm and fingers), in the support's frame.
const HAND_PART = /(Hand|Thumb|Index|Middle|Ring|Little)\d*$/;
function handLowY(root, rig, side, M) {
  const inv = M.clone().invert(), v = new THREE.Vector3();
  let low = null;
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if (!o.isSkinnedMesh || !o.visible || o.name !== 'body') return;
    const pos = o.geometry.attributes.position, si = o.geometry.attributes.skinIndex, sw = o.geometry.attributes.skinWeight;
    const bones = o.skeleton.bones;
    for (let i = 0; i < pos.count; i++) {
      let best = 0, w = -1;
      for (let j = 0; j < 4; j++) { const x = comp(sw, i, j); if (x > w) { w = x; best = comp(si, i, j); } }
      const n = bones[best].name;
      if (!n.startsWith(side) || !HAND_PART.test(n)) continue;
      o.getVertexPosition(i, v);
      o.localToWorld(v).applyMatrix4(inv);
      if (low === null || v.y < low) low = v.y;
    }
  });
  return low;
}

const THIGH_REST = 0.16, THIGH_EDGE = 0.03;
function settleShift(root, rig, shape, M, low, rest, maxUp = Infinity) {
  const inv = M.clone().invert();
  const top = shape.box.max.y + M.elements[13];
  const lo = -Math.max(0, low), hi = Math.min(maxUp, Math.max(0.05, top - low + 0.05));
  const samples = bodySamples(root, rig, inv, shape.box, hi - lo + 0.05, rest);
  if (!samples.length) return 0;
  const p = new THREE.Vector3();
  // The body rests on its buttocks and the backs of the thighs near the hip.
  // Further out a thigh crosses the seat's front edge, which presses into the
  // flesh there: letting that edge lift the whole body left the buttocks
  // hovering over the seat (a leg hanging down steeply, a crossed knee).
  const hipAt = {};
  for (const s of samples) if (s.bone && /UpperLeg$/.test(s.bone.name) && !hipAt[s.bone.name]) hipAt[s.bone.name] = wpos(s.bone).applyMatrix4(inv);
  const tol = samples.map((s) => (s.bone && hipAt[s.bone.name] && s.distanceTo(hipAt[s.bone.name]) > THIGH_REST ? THIGH_EDGE : 0.004));
  const ok = (dy) => samples.every((s, i) => insideDepth(shape, p.set(s.x, s.y + dy, s.z)) <= tol[i]);
  // The first clear height going up (rising further can run the thighs into a
  // backrest, so the search must not jump to a higher clear band).
  if (ok(lo)) return lo;
  let prev = lo;
  for (let dy = lo + 0.01; dy <= hi + 1e-9; dy += 0.01) {
    if (ok(dy)) {
      let a = prev, b = dy;
      for (let i = 0; i < 6; i++) { const m = (a + b) / 2; if (ok(m)) b = m; else a = m; }
      return b;
    }
    prev = dy;
  }
  return hi;
}

// Side contact: a wall, a backrest or the side of a crate the body sinks into.
// The trunk, head and arms count (legs straddle, cross and tuck under seats on
// purpose; hands and feet are put on props); the prop slides away (along the
// face it is closest to, never up or down) until nothing is inside it. The
// poses were placed for one body; this keeps them right for any other.
const _tw = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
const SIDE_SKIP = /Hand|Thumb|Index|Middle|Ring|Little|Leg|Foot|Toe/;
function sideSamples(root, inv, box) {
  const out = [];
  const v = new THREE.Vector3();
  const near = box.clone().expandByScalar(0.3);
  root.updateMatrixWorld(true);
  root.traverse((o) => {
    if (!o.isSkinnedMesh || !o.visible || o.userData.noBounds) return;
    const pos = o.geometry.attributes.position, si = o.geometry.attributes.skinIndex, sw = o.geometry.attributes.skinWeight;
    const bones = o.skeleton.bones;
    for (let i = 0; i < pos.count; i += 3) {
      let best = 0, w = -1;
      for (let j = 0; j < 4; j++) { const x = comp(sw, i, j); if (x > w) { w = x; best = comp(si, i, j); } }
      if (SIDE_SKIP.test(bones[best].name)) continue;
      o.getVertexPosition(i, v);
      o.localToWorld(v).applyMatrix4(inv);
      if (near.containsPoint(v)) out.push(v.clone());
    }
  });
  return out;
}
// Deepest point inside the prop under a side face: { depth, n } (n = the face's
// outward normal, level, in the prop frame), or null.
function sideDepth(shape, samples, shift, toward) {
  let worst = null;
  const p = new THREE.Vector3();
  for (const s of samples) {
    p.copy(s).sub(shift);
    if (!shape.box.containsPoint(p)) continue;
    let odd = 0;
    for (let i = 0; i < 3; i++) {
      _ray.set(p, RAYS[i]);
      if (shape.bvh.raycast(_ray, THREE.DoubleSide).length % 2) odd++;
      if (odd >= 2 || odd + (2 - i) < 2) break;
    }
    if (odd < 2) continue;
    const hit = shape.bvh.closestPointToPoint(p, {});
    const pos = shape.geo.attributes.position, idx = shape.geo.index, f = hit.faceIndex * 3;
    _a.fromBufferAttribute(pos, idx.getX(f)); _b.fromBufferAttribute(pos, idx.getX(f + 1)); _c.fromBufferAttribute(pos, idx.getX(f + 2));
    const n = _c.sub(_b).cross(_a.sub(_b)).setY(0);
    if (n.lengthSq() < 1e-10 || Math.abs(_c.normalize().y) > 0.7) continue;
    // Out through the face on the body's side (a point deep in a thin wall is
    // nearer its far face, but the body came in from the near one).
    n.normalize();
    if (n.dot(_c.copy(toward).sub(p).setY(0)) < 0) n.negate();
    _ray.set(p, n);
    const exit = shape.bvh.raycastFirst(_ray, THREE.DoubleSide);
    if (!exit) continue;
    // Just under a top (a seat, a step) is the settle's business, not a side's.
    _ray.set(p, _up);
    const top = shape.bvh.raycastFirst(_ray, THREE.DoubleSide);
    if (top && top.distance < exit.distance) continue;
    if (!worst || exit.distance > worst.depth) worst = { depth: exit.distance, n };
  }
  return worst;
}
// Sitting: the seat reaches under the whole seat of the body. Returns how far
// (prop frame) the prop must move backwards for the buttocks not to hang off
// its back edge (bodies differ in how far the buttocks stand out).
function coverSeat(root, rig, shape, M) {
  const inv = M.clone().invert();
  const back = new THREE.Vector3(0, 0, -1).applyQuaternion(rig.facing()).transformDirection(inv).setY(0).normalize();
  const hipsL = wpos(rig.map.hips).applyMatrix4(inv);
  const down = new THREE.Vector3(0, -1, 0), q = new THREE.Vector3();
  _ray.set(q.copy(hipsL), down);
  const seatHit = shape.bvh.raycastFirst(_ray, THREE.DoubleSide);
  if (!seatHit) return null;
  const seatY = seatHit.point.y;
  // How far the seat reaches behind the hips, and where a backrest stands
  // (anything rising from the seat: its opening is no place for the body).
  let reach = 0, backD = Infinity;
  for (let d = 0; d <= 0.6; d += 0.01) {
    q.copy(hipsL).addScaledVector(back, d).setY(seatY + 0.005);
    _ray.set(q, _up);
    const up = shape.bvh.raycastFirst(_ray, THREE.DoubleSide);
    if (up && up.distance < 0.6) { backD = d; break; }
    _ray.set(q.setY(seatY + 0.03), down);
    const h = shape.bvh.raycastFirst(_ray, THREE.DoubleSide);
    if (!h || h.distance > 0.06) break;
    reach = d;
  }
  const trunk = new Set(Object.entries(rig.map).filter(([k]) => /^(hips|spine\d*|chest)$/.test(k)).map(([, b]) => b));
  let seatRear = -Infinity, backRear = -Infinity;
  const v = new THREE.Vector3();
  root.traverse((o) => {
    if (!o.isSkinnedMesh || !o.visible || o.name !== 'body' && !o.userData.bodySkin) return;
    const pos = o.geometry.attributes.position, si = o.geometry.attributes.skinIndex, sw = o.geometry.attributes.skinWeight;
    for (let i = 0; i < pos.count; i += 3) {
      let best = 0, w = -1;
      for (let j = 0; j < 4; j++) { const x = comp(sw, i, j); if (x > w) { w = x; best = comp(si, i, j); } }
      const bone = o.skeleton.bones[best];
      if (!trunk.has(bone)) continue;
      o.getVertexPosition(i, v);
      o.localToWorld(v).applyMatrix4(inv);
      if (v.y < seatY - 0.02 || v.y > seatY + 0.5) continue;
      const r = v.clone().sub(hipsL).dot(back);
      if (bone === rig.map.hips && v.y < seatY + 0.06) seatRear = Math.max(seatRear, r);
      backRear = Math.max(backRear, r);
    }
  });
  let need = -Infinity;
  if (Number.isFinite(seatRear) && backD === Infinity) need = seatRear + 0.01 - reach;
  if (backD < Infinity && Number.isFinite(backRear)) need = Math.max(need, backRear + 0.015 - backD);
  return need > 0.003 ? back.multiplyScalar(need) : null; // the prop moves this far back
}
function clearSides(root, rig, shape, M) {
  const inv = M.clone().invert();
  const samples = sideSamples(root, inv, shape.box);
  const toward = wpos(rig.map.hips).applyMatrix4(inv);
  const shift = new THREE.Vector3();
  for (let i = 0; i < 12; i++) {
    const w = sideDepth(shape, samples, shift, _tw.copy(toward).sub(shift));
    if (!w || w.depth < 0.003) break;
    shift.addScaledVector(w.n, -(w.depth + 0.004));
    if (shift.length() > 0.3) break;
  }
  return shift; // prop frame
}

export function applyBodyPose(rig, p, { root = null } = {}) {
  const yaw = rig.facing();
  const ground = rig.map.hips.getWorldPosition(new THREE.Vector3());
  rig.resetAll({ keepPlacement: true });
  rig.root.updateMatrixWorld(true);
  const restHipsY = rig.map.hips.getWorldPosition(new THREE.Vector3()).y;

  // Hips: the whole body turns with them.
  const hips = rig.map.hips;
  rig.setWorldQuat(hips, yaw.clone().multiply(euler(p.hips || [0, 0, 0])).multiply(rig.rest.hips.wq));

  // Back: the bend is shared out along the spine joints.
  const sk = spineKeys(rig);
  const sp = p.spine || [0, 0, 0];
  const part = sk.length ? sp.map((v) => (v || 0) / sk.length) : sp;
  for (const k of sk) setRel(rig, k, rig.delta(rig.parentOf?.[k] || 'hips'), euler(part));
  if (rig.map.neck) setRel(rig, 'neck', rig.delta(rig.parentOf?.neck || sk[sk.length - 1] || 'hips'), euler(p.neck || [0, 0, 0]));
  if (rig.map.head) setRel(rig, 'head', rig.delta(rig.parentOf?.head || 'neck'), euler(p.head || [0, 0, 0]));

  const chestKey = sk[sk.length - 1] || 'hips';
  const chest = rig.delta(chestKey);
  const hipsD = rig.delta('hips');

  // Shoulders (clavicles): raise about the forward axis, reach about the vertical.
  for (const side of SIDES) {
    const key = side + 'Shoulder', s = p.shoulders?.[side];
    if (!rig.map[key] || !s) continue;
    const sign = side === 'left' ? 1 : -1;
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -D(s[1] || 0) * sign, D(s[0] || 0) * sign, 'YXZ'));
    setRel(rig, key, rig.delta(rig.parentOf?.[key] || chestKey), q);
  }

  // Limbs: aim each bone along its direction in the chest / hips frame.
  const hr = p.hips || [0, 0, 0];
  const upright = Math.abs(hr[0] || 0) < 50 && Math.abs(hr[2] || 0) < 50;
  const ARMS = { leftUpperArm: [0.22, -1, 0.04], leftLowerArm: [0.1, -1, 0.14], rightUpperArm: [-0.22, -1, 0.04], rightLowerArm: [-0.1, -1, 0.14] };
  const LEGS = { leftUpperLeg: [0.07, -1, 0.02], leftLowerLeg: [0, -1, 0], rightUpperLeg: [-0.07, -1, 0.02], rightLowerLeg: [0, -1, 0] };
  const pick = (base, given) => {
    const out = { ...base };
    for (const side of SIDES) {
      // A limb given partly (only the upper bone) keeps the rest of its default.
      const keys = Object.keys(base).filter((k) => k.startsWith(side));
      if (keys.some((k) => given?.[k])) for (const k of keys) if (!given[k]) delete out[k];
    }
    return { ...out, ...(given || {}) };
  };
  const legsInHips = p.legsIn === 'hips' || (!upright && p.legsIn !== 'world');
  const dirs = {
    ...(rig.extraDefaults || {}),
    ...pick(ARMS, p.arms),
    ...(p.legs || upright ? pick(upright && !p.legsIn ? LEGS : {}, p.legs) : {}),
  };
  const aimLimb = (k) => {
    const v = dirs[k];
    if (!v) return;
    const frame = /Arm|Hand|Shoulder/.test(k) ? (p.armsIn === 'world' ? yaw : chest) : /Leg|Foot|Toes/.test(k) ? (legsInHips ? hipsD : yaw) : yaw;
    rig.aim(k, rig.childOf(k), new THREE.Vector3(...v).applyQuaternion(frame));
    if (/LowerArm|LowerLeg/.test(k)) rig.alignHinge(k);
  };
  for (const k of rig.order) aimLimb(k);
  // An arm raised past the horizontal takes the shoulder up with it, as the
  // collarbone and shoulder blade do: the upper arm alone, turned that far,
  // folded the skin of the armpit and chest over itself.
  for (const side of SIDES) {
    const key = side + 'Shoulder', v = dirs[side + 'UpperArm'];
    if (!rig.map[key] || !v || p.armsIn === 'world') continue;
    const e = THREE.MathUtils.radToDeg(new THREE.Vector3(...v).normalize().angleTo(new THREE.Vector3(0, -1, 0)));
    if (e <= ARM_LIFT_FROM) continue;
    const s = p.shoulders?.[side] || [0, 0], sign = side === 'left' ? 1 : -1;
    const raise = (s[0] || 0) + Math.min(ARM_LIFT_MAX, (e - ARM_LIFT_FROM) * ARM_LIFT_RATE);
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -D(s[1] || 0) * sign, D(raise) * sign, 'YXZ'));
    setRel(rig, key, rig.delta(rig.parentOf?.[key] || chestKey), q);
    for (const k of [side + 'UpperArm', side + 'LowerArm', side + 'Hand']) aimLimb(k);
  }

  // Hands and feet placed on the body.
  const anchorKey = (a) => (a === 'chest' ? chestKey : a === 'head' ? 'head' : a);
  const solveIk = (eff, t, target) => {
    let pole = null;
    if (t.pole) {
      const chain = rig.ikChain(eff);
      if (chain) pole = wpos(chain[1]).add(new THREE.Vector3(...t.pole).normalize().multiplyScalar(0.4).applyQuaternion(yaw));
    }
    rig.solveIK(eff, target, 16, pole);
  };
  // A hand put on the trunk rests on its skin, whatever the body: a target
  // under the skin moves out to it (skin: true on the target; the library's
  // own fixes are baked, see armfixes.js).
  const probe = root && Object.values(p.ik || {}).some((t) => t.skin) ? trunkProbe(rig, root) : null;
  for (const [eff, t] of Object.entries(p.ik || {})) {
    if (t.at === 'support') continue;
    const k = anchorKey(t.at || 'chest');
    const b = rig.map[k] || (k === 'headTop' ? rig.markers.headTop : null);
    if (!rig.map[eff] || !b) continue;
    const off = new THREE.Vector3(...(t.off || [0, 0, 0]));
    let target;
    if (k === 'head' && eff.endsWith('Hand') && off.y > 0.03 && off.z > -0.06) {
      // A hand in the hair or on top of the head goes with the head: tipped
      // back, the head would otherwise bring the face under the hand (hands
      // clasped behind the head stay in the body's frame: turned with a
      // tipped head they drop behind the neck, out of the arm's reach). The
      // wrist then rests just off the skull, not inside it.
      const hq = rig.delta('head');
      const c = wpos(b).add(new THREE.Vector3(0, 0.09, 0.01).applyQuaternion(b.getWorldQuaternion(new THREE.Quaternion())));
      target = wpos(b).add(off.applyQuaternion(hq));
      const r = target.clone().sub(c);
      // Only a hand over the crown is pushed out: one at the side of the face
      // (a salute) would be pushed down onto the jaw.
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(b.getWorldQuaternion(new THREE.Quaternion()));
      if (r.length() < HEAD_REST && r.dot(up) > 0) target = c.add(r.setLength(HEAD_REST));
    } else target = wpos(b).add(off.applyQuaternion(yaw));
    if (probe && t.skin) target = probe.clear(target, t.gap ?? 0.03);
    solveIk(eff, t, target);
  }
  probe?.dispose();

  // Forearm turn and wrist.
  for (const side of SIDES) {
    const lower = rig.map[side + 'LowerArm'], hand = rig.map[side + 'Hand'];
    if (lower && hand && p.forearm?.[side]) {
      const keep = rig.childOf(side + 'LowerArm');
      const axis = wpos(hand).sub(wpos(lower)).normalize();
      if (keep) rig.rotateWorld(lower, new THREE.Quaternion().setFromAxisAngle(axis, D(p.forearm[side]) * (side === 'left' ? -1 : 1)));
    }
    const w = p.wrist?.[side];
    if (hand && w) {
      const n = rig.palmN[side];
      const mid = rig.curlAxes[side].Middle || rig.curlAxes[side].Index;
      if (mid) {
        const q = new THREE.Quaternion().setFromAxisAngle(mid, D(w[0] || 0)).multiply(new THREE.Quaternion().setFromAxisAngle(n, D(w[1] || 0) * (side === 'left' ? 1 : -1)));
        const parentD = rig.delta(side + 'LowerArm');
        // The wrist keeps the hand's rest relation to the forearm, then bends.
        rig.setWorldQuat(hand, parentD.clone().multiply(q).multiply(rig.rest[side + 'Hand'].wq));
      }
    }
    const h = p.hands?.[side] ?? 'Relaxed';
    if (h) setHandShape(rig, side, typeof h === 'string' ? HAND_SHAPES[h] : h);
  }

  // Feet level with the floor unless the pose says otherwise.
  const feetMode = p.feet || (upright ? 'flat' : 'free');
  const feetFlat = (key) => feetMode === 'flat' && !dirs[key];
  for (const side of SIDES) {
    const key = side + 'Foot';
    if (!rig.map[key] || dirs[key] || feetMode !== 'flat') continue;
    rig.setWorldQuat(rig.map[key], yaw.clone().multiply(rig.rest[key].wq));
  }

  // Placement: back where the character stood, resting on the floor.
  rig.root.updateMatrixWorld(true);
  const hp = wpos(hips);
  const setHipsY = (y) => {
    const w = wpos(hips);
    w.set(ground.x + (p.shift ? new THREE.Vector3(...p.shift).applyQuaternion(yaw).x : 0), y,
      ground.z + (p.shift ? new THREE.Vector3(...p.shift).applyQuaternion(yaw).z : 0));
    hips.parent.updateWorldMatrix(true, false);
    hips.position.copy(hips.parent.worldToLocal(w));
    rig.root.updateMatrixWorld(true);
  };
  if (typeof p.ground === 'number') setHipsY(p.ground);
  else if (p.ground === 'keep') setHipsY(restHipsY);
  else {
    setHipsY(hp.y);
    const low = root ? lowestY(root) : null;
    setHipsY(hp.y - (low ?? 0));
  }
  if (p.lift) setHipsY(wpos(hips).y + p.lift);

  // Resting on a support prop, and limbs placed on it.
  const sup = p.support;
  let placed = sup || null;
  const shape = sup && root ? supportShape(sup) : null;
  if (shape) {
    let M = supportFrame(rig, sup);
    const hpL = wpos(hips).applyMatrix4(M.clone().invert());
    const over = hpL.x > shape.box.min.x && hpL.x < shape.box.max.x && hpL.z > shape.box.min.z && hpL.z < shape.box.max.z;
    if (p.settle ?? over) {
      // Rest on the prop, put feet meant for the floor back on it (plant: false
      // keeps them), and rest again: a few rounds settle thighs and soles together.
      for (let round = 0; round < 3; round++) {
        const low = lowestY(root) ?? 0;
        // A seat is never above standing hip height (that would be a backrest top).
        const maxUp = p.rest === 'feet' ? Infinity : Math.max(0, restHipsY + 0.03 - wpos(hips).y);
        const dy = settleShift(root, rig, shape, M, low, p.rest, maxUp);
        if (Math.abs(dy) > 1e-4) setHipsY(wpos(hips).y + dy);
        if (p.plant === false || p.rest === 'feet' || round === 2) break;
        let moved = false;
        for (const side of SIDES) {
          const fk = side + 'Foot', foot = rig.map[fk];
          if (!foot || rig.restY?.[fk] === undefined || !rig.ikChain(fk)) continue;
          const fp = wpos(foot);
          const above = fp.y - rig.restY[fk];
          if (Math.abs(above) < 0.005 || above > 0.2) continue;
          const knee = wpos(rig.map[side + 'LowerLeg']);
          const pole = knee.clone().add(new THREE.Vector3(0, 0, 0.4).applyQuaternion(yaw));
          rig.solveIK(fk, fp.setY(rig.restY[fk]), 16, pole);
          if (feetFlat(fk)) rig.setWorldQuat(foot, yaw.clone().multiply(rig.rest[fk].wq));
          moved = true;
        }
        if (!moved) break;
      }
    }
    // Slide the prop clear of whatever sinks into its sides (a backrest, a wall).
    // Then rest again: thighs that leaned on a backrest come down onto the seat.
    for (let round = 0; p.clear !== false && round < 2; round++) {
      M = supportFrame(rig, placed);
      const shift = clearSides(root, rig, shape, M);
      if ((p.settle ?? over) && p.rest !== 'feet') {
        const c = coverSeat(root, rig, shape, M);
        if (c) shift.add(c);
      }
      if (shift.lengthSq() < 1e-8) break;
      // Back into the character's frame, where the support offset lives.
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), D(sup[3] || 0));
      const d = shift.applyQuaternion(q);
      const o = placed[2] || [0, 0, 0];
      placed = [sup[0], sup[1], [+(o[0] + d.x).toFixed(4), o[1] || 0, +(o[2] + d.z).toFixed(4)], sup[3] || 0];
      if (!(p.settle ?? over)) break;
      const maxUp = p.rest === 'feet' ? Infinity : Math.max(0, restHipsY + 0.03 - wpos(hips).y);
      const dy = settleShift(root, rig, shape, supportFrame(rig, placed), lowestY(root) ?? 0, p.rest, maxUp);
      if (Math.abs(dy) > 1e-4) setHipsY(wpos(hips).y + dy);
    }
    // Leaning over it (a table bent over): the top comes up or down to the trunk.
    if (p.lean) {
      M = supportFrame(rig, placed);
      const inv = M.clone().invert(), b = shape.box;
      const trunk = bodySamples(root, rig, inv, b, 0.6).filter((v) => v.x > b.min.x && v.x < b.max.x && v.z > b.min.z && v.z < b.max.z);
      if (trunk.length) {
        const low = Math.min(...trunk.map((v) => v.y));
        const dy = THREE.MathUtils.clamp(low - b.max.y, -0.25, 0.15);
        const o = placed[2] || [0, 0, 0];
        placed = [placed[0], placed[1], [o[0] || 0, +((o[1] || 0) + dy).toFixed(4), o[2] || 0], placed[3] || 0];
      }
    }
    const tops = Object.entries(p.ik || {}).filter(([, t]) => t.at === 'support');
    if (tops.length) {
      M = supportFrame(rig, placed);
      const b = shape.box;
      const topC = new THREE.Vector3((b.min.x + b.max.x) / 2, b.max.y, (b.min.z + b.max.z) / 2);
      for (const [eff, t] of tops) {
        if (!rig.map[eff]) continue;
        const local = topC.clone().add(new THREE.Vector3(...(t.off || [0, 0, 0])));
        solveIk(eff, t, local.clone().applyMatrix4(M));
        // A hand put on a prop lies palm down on it (palm: false keeps its turn).
        const side = eff.startsWith('left') ? 'left' : 'right';
        if (/Hand$/.test(eff) && t.palm !== false && rig.palmN?.[side]) {
          const n = rig.palmN[side].clone().applyQuaternion(rig.delta(eff)).normalize();
          rig.rotateWorld(rig.map[eff], new THREE.Quaternion().setFromUnitVectors(n, new THREE.Vector3(0, -1, 0)));
        }
        // A foot put on a step stays level.
        if (/Foot$/.test(eff) && (p.feet || 'flat') === 'flat') rig.setWorldQuat(rig.map[eff], yaw.clone().multiply(rig.rest[eff].wq));
        // The palm and fingers rest on the top, not in it: how deep they go
        // depends on the hand's size and shape, so measure and lift.
        if (/Hand$/.test(eff) && root) {
          for (let k = 0; k < 3; k++) {
            const low = handLowY(root, rig, side, M);
            if (low === null) break;
            const dy = b.max.y + 0.003 - low;
            if (Math.abs(dy) < 0.002) break;
            const q = wquat(rig.map[eff]);
            local.y += dy;
            solveIk(eff, t, local.clone().applyMatrix4(M));
            rig.setWorldQuat(rig.map[eff], q);
          }
        }
      }
    }
  }
  return { yaw, ground, support: placed };
}

export { HAND_SHAPES };
