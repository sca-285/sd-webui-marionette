// Arms out of the body.
//
// Library poses give arm directions and hand targets, not contacts, and they
// were set on one body: on a fuller chest, a thicker head or wider hips a
// forearm crossed over the chest or a hand behind the head sinks into the
// skin. This finds the deepest point of each arm (upper arm away from the
// armpit, forearm, hand) inside the trunk or head of the posed mesh and moves
// the arm out of it along the skin's outward direction: the hand by IK (the
// elbow keeps its side, the hand its turn), or the upper arm by a small turn
// at the shoulder when the upper arm itself is in.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { clampJoint } from './limits.js';

// The most a pose is changed: a gesture moved out of the body, not another one.
const MAX_ARM = THREE.MathUtils.degToRad(15), MAX_ELBOW = THREE.MathUtils.degToRad(15);
const TRUNK = /^(hips|spine\d*|chest|upperChest|neck|head)$/;
const wpos = (o, v = new THREE.Vector3()) => o.getWorldPosition(v);

function dominant(geo) {
  if (geo.userData.dom) return geo.userData.dom;
  const si = geo.attributes.skinIndex, sw = geo.attributes.skinWeight, n = si.count;
  const dom = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    let best = si.getX(i), w = sw.getX(i);
    if (sw.getY(i) > w) { w = sw.getY(i); best = si.getY(i); }
    if (sw.getZ(i) > w) { w = sw.getZ(i); best = si.getZ(i); }
    if (sw.getW(i) > w) { w = sw.getW(i); best = si.getW(i); }
    dom[i] = best;
  }
  geo.userData.dom = dom;
  return dom;
}

// Rays for counting crossings: three directions far from any axis.
const RAYS = [new THREE.Vector3(0.31, 0.83, 0.47), new THREE.Vector3(-0.72, 0.11, 0.69), new THREE.Vector3(0.05, -0.97, 0.24)].map((v) => v.normalize());

// How deep a point is inside a solid made of some of the body's triangles.
// The trunk cut off at the neck, shoulders and hips is open there, and each
// of the two usual tests goes wrong near those holes in its own way: rays
// leak out through them (and which ones do changes with every turn of the
// body), and the side of the nearest triangle is wrong for a point past the
// rim of one (a hand on the thigh, below the cut at the hip). A point counts
// as inside only when both say so.
function solid(g) {
  g.computeBoundingBox();
  const bvh = new MeshBVH(g), box = g.boundingBox.clone();
  const pos = g.attributes.position, idx = g.index;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  const ray = new THREE.Ray();
  const crossed = (p) => {
    let odd = 0;
    for (let i = 0; i < 3; i++) {
      ray.set(p, RAYS[i]);
      if (bvh.raycast(ray, THREE.DoubleSide).length % 2) odd++;
      if (odd >= 2 || odd + (2 - i) < 2) break;
    }
    return odd >= 2;
  };
  const depth = (p) => {
    if (!box.containsPoint(p)) return 0;
    const hit = bvh.closestPointToPoint(p, {});
    if (!hit) return 0;
    const f = hit.faceIndex * 3;
    a.fromBufferAttribute(pos, idx.getX(f)); b.fromBufferAttribute(pos, idx.getX(f + 1)); c.fromBufferAttribute(pos, idx.getX(f + 2));
    n.subVectors(c, b).cross(a.sub(b));
    if (n.dot(b.sub(p).negate()) >= 0) return 0;
    return crossed(p) ? hit.distance : 0;
  };
  return { bvh, box, depth, dispose: () => g.dispose() };
}


export function clearArms(rig, root, { passes = 8, margin = 0.006, sides = ['left', 'right'], measure = null } = {}) {
  const body = root?.getObjectByName('body');
  if (!body?.isSkinnedMesh) return 0;
  // The whole character, not only the skeleton: the body's own matrix moves
  // with the root (the pose's ground lift), and a stale one measures air.
  root.updateMatrixWorld(true);
  const geo = body.geometry, idx = geo.index;
  if (!idx) return 0;
  const bones = body.skeleton.bones, dom = dominant(geo);
  const keyOf = new Map(Object.entries(rig.map).map(([k, b]) => [b, k]));
  const boneKey = bones.map((b) => keyOf.get(b) || b.userData.twistOf || '');
  const isTrunk = boneKey.map((k) => TRUNK.test(k));
  const v = new THREE.Vector3();
  const posed = (i, out) => body.getVertexPosition(i, out).applyMatrix4(body.matrixWorld);
  rig.root.updateMatrixWorld(true);
  body.skeleton.update();

  // The trunk and head as they stand (arm moves do not change them).
  const used = new Map(), P = [], I = [];
  const vid = (i) => {
    let j = used.get(i);
    if (j === undefined) { j = used.size; used.set(i, j); posed(i, v); P.push(v.x, v.y, v.z); }
    return j;
  };
  for (let t = 0; t < idx.count; t += 3) {
    const a = idx.getX(t), b = idx.getX(t + 1), c = idx.getX(t + 2);
    if (isTrunk[dom[a]] && isTrunk[dom[b]] && isTrunk[dom[c]]) I.push(vid(a), vid(b), vid(c));
  }
  if (!I.length) return 0;
  const tg = new THREE.BufferGeometry();
  tg.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  tg.setIndex(I);
  const trunk = solid(tg), bvh = trunk.bvh;

  const headCentre = () => {
    const h = rig.map.head;
    if (!h) return null;
    return wpos(h).add(new THREE.Vector3(0, 0.09, 0.01).applyQuaternion(h.getWorldQuaternion(new THREE.Quaternion())));
  };
  let moved = 0;
  for (const side of sides) {
    const up = rig.map[side + 'UpperArm'], lo = rig.map[side + 'LowerArm'], hand = rig.map[side + 'Hand'];
    if (!up || !lo || !hand) continue;
    const segOf = (k) => (k === side + 'UpperArm' ? 'up' : k === side + 'LowerArm' ? 'lo' : k.startsWith(side) && /Hand|Thumb|Index|Middle|Ring|Little/.test(k) ? 'hand' : null);
    const samples = [];
    for (let i = 0; i < dom.length; i += 2) {
      const s = segOf(boneKey[dom[i]]);
      if (s) samples.push([i, s]);
    }
    const upLen = wpos(up).distanceTo(wpos(lo));
    // The deepest point of this arm inside the trunk or head.
    const worstNow = () => {
      rig.root.updateMatrixWorld(true);
      body.skeleton.update();
      const sh = wpos(up);
      let worst = null;
      for (const [i, s] of samples) {
        posed(i, v);
        // The upper arm near the shoulder is the armpit: it touches the side.
        if (s === 'up' && v.distanceTo(sh) < upLen * 0.45) continue;
        const d = trunk.depth(v);
        if (!d || (worst && d <= worst.depth)) continue;
        worst = { depth: d, p: v.clone(), q: bvh.closestPointToPoint(v, {}).point.clone(), s };
      }
      return worst;
    };
    const keys = [side + 'Shoulder', side + 'UpperArm', side + 'LowerArm', side + 'Hand'].filter((k) => rig.map[k]);
    const save = () => keys.map((k) => rig.map[k].quaternion.clone());
    const load = (qs) => { keys.forEach((k, i) => rig.map[k].quaternion.copy(qs[i])); rig.root.updateMatrixWorld(true); };
    let worst = worstNow();
    const q0 = rig.map[side + 'UpperArm'].getWorldQuaternion(new THREE.Quaternion()), e0 = rig.map[side + 'LowerArm'].quaternion.clone();
    const tooFar = () => rig.map[side + 'UpperArm'].getWorldQuaternion(new THREE.Quaternion()).angleTo(q0) > MAX_ARM || rig.map[side + 'LowerArm'].quaternion.angleTo(e0) > MAX_ELBOW;
    if (measure) measure[side] = worst ? { depth: +worst.depth.toFixed(3), part: worst.s } : null;
    if (measure && passes === 1) continue;
    // A hand set on the body (the chest, between the legs) stays put: a swing
    // of the whole arm would pull it off, so the baked fit handles that arm.
    const h0 = wpos(hand);
    let touching = trunk.depth(h0) > 0;
    for (let i = 0; i < dom.length && !touching; i += 2) {
      const k = boneKey[dom[i]];
      if ((TRUNK.test(k) || /UpperLeg$/.test(k)) && posed(i, v).distanceTo(h0) < 0.1) touching = true;
    }
    if (touching) continue;
    for (let pass = 0; pass < passes && worst && worst.depth >= 0.004; pass++) {
      // The way out: from the head, away from its centre; from the trunk,
      // away from its line from hips to neck (forwards for crossed arms,
      // outwards for an arm at the side). The nearest skin of a deep point
      // can be on the far side, so it is not used.
      const hc = headCentre();
      const inHead = hc && worst.p.distanceTo(hc) < 0.16;
      let d;
      if (inHead) d = worst.p.clone().sub(hc);
      else {
        const a = wpos(rig.map.hips), b = wpos(rig.map.neck || rig.map.head);
        const ab = b.clone().sub(a), t = THREE.MathUtils.clamp(worst.p.clone().sub(a).dot(ab) / ab.lengthSq(), 0, 1);
        d = worst.p.clone().sub(a.addScaledVector(ab, t));
      }
      const dirs = [d];
      const start = save();
      let best = null;
      for (const d of dirs) {
        if (d.lengthSq() < 1e-10) continue;
        for (const [how, scale] of [['arm', 1], ['arm', 1.4], ['elbow', 1], ['elbow', 1.4]]) {
          // Swing the whole arm at the shoulder (the gesture keeps its shape:
          // crossed arms stay crossed, a hand stays by the head), or only the
          // forearm at the elbow.
          if (how === 'elbow' && worst.s === 'up') continue;
          load(start);
          const push = d.clone().normalize().multiplyScalar((worst.depth + margin) * scale);
          const pivot = how === 'arm' ? wpos(up) : wpos(lo);
          const lever = worst.p.clone().sub(pivot);
          const axis = lever.clone().cross(push);
          if (axis.lengthSq() < 1e-12 || lever.length() < 0.03) continue;
          rig.rotateWorld(how === 'arm' ? up : lo, new THREE.Quaternion().setFromAxisAngle(axis.normalize(), Math.atan2(push.length(), lever.length())));
          if (rig.limitsOn) clampJoint(rig, how === 'arm' ? side + 'UpperArm' : side + 'LowerArm');
          if (tooFar()) continue;
          const w = worstNow();
          const score = w ? w.depth : 0;
          // The smallest change that gets out wins over a bigger one barely better.
          if (!best || score < best.score - (how === 'elbow' ? 0.01 : 0.003)) best = { score, qs: save(), w };
        }
      }
      if (!best || best.score >= worst.depth - 0.002) { load(start); break; }
      load(best.qs);
      worst = best.w;
      moved++;
    }
  }
  tg.dispose();
  return moved;
}

// ---------------------------------------------------------------- fitting
// Offline (tools/poses/bake_arm_fixes.js): for one pose, the smallest turn of
// the upper arm and bend of the elbow that takes the arm out of the trunk,
// head and the other arm, the hand and elbow staying as near as they can to where
// the pose put them. Returns the local rotations to apply on top of the pose
// (see applyArmFix), or null when the arm is clear already.
export function fitArm(rig, root, side, { maxEvals = 260, placed = false, hand0 = null, elbow0 = null } = {}) {
  const body = root?.getObjectByName('body');
  if (!body?.isSkinnedMesh) return null;
  // The whole character, not only the skeleton: the body's own matrix moves
  // with the root (the pose's ground lift), and a stale one measures air.
  root.updateMatrixWorld(true);
  const geo = body.geometry, idx = geo.index, bones = body.skeleton.bones, dom = dominant(geo);
  const keyOf = new Map(Object.entries(rig.map).map(([k, b]) => [b, k]));
  const boneKey = bones.map((b) => keyOf.get(b) || b.userData.twistOf || '');
  const other = side === 'left' ? 'right' : 'left';
  // Two obstacles, each measured on its own (a hand deep in the chest is not
  // shallow because the other forearm's skin happens to be near): the trunk
  // and head, and the other arm.
  const groups = [(k) => TRUNK.test(k), (k) => k === other + 'UpperArm' || k === other + 'LowerArm'];
  const v = new THREE.Vector3();
  const posed = (i, out) => body.getVertexPosition(i, out).applyMatrix4(body.matrixWorld);
  rig.root.updateMatrixWorld(true);
  body.skeleton.update();
  const solids = groups.map((test) => {
    const isObst = boneKey.map(test);
    const used = new Map(), P = [], I = [];
    const vid = (i) => { let j = used.get(i); if (j === undefined) { j = used.size; used.set(i, j); posed(i, v); P.push(v.x, v.y, v.z); } return j; };
    for (let t = 0; t < idx.count; t += 3) {
      const a = idx.getX(t), b = idx.getX(t + 1), c = idx.getX(t + 2);
      if (isObst[dom[a]] && isObst[dom[b]] && isObst[dom[c]]) I.push(vid(a), vid(b), vid(c));
    }
    if (!I.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.setIndex(I);
    return solid(g);
  }).filter(Boolean);
  // How deep p is in whichever obstacle holds it (0 if none).
  const depth = (p) => {
    for (const o of solids) { const d = o.depth(p); if (d) return d; }
    return 0;
  };
  const dispose = () => solids.forEach((o) => o.dispose());
  const up = rig.map[side + 'UpperArm'], lo = rig.map[side + 'LowerArm'], hand = rig.map[side + 'Hand'];
  const samples = [];
  for (let i = 0; i < dom.length; i += 3) {
    const k = boneKey[dom[i]];
    if (k === side + 'UpperArm' || k === side + 'LowerArm' || (k.startsWith(side) && /Hand|Thumb|Index|Middle|Ring|Little/.test(k))) samples.push([i, k === side + 'UpperArm']);
  }
  const upLen = wpos(up).distanceTo(wpos(lo));
  // The face: a ball in front of the head that a fix must not sweep the arm
  // across (a hand in the hair must not end up over the eyes).
  const hd = rig.map.head;
  const face = hd ? wpos(hd).add(new THREE.Vector3(0, 0.09, 0.01).applyQuaternion(hd.getWorldQuaternion(new THREE.Quaternion())))
    .add(new THREE.Vector3(0, 0, 0.08).applyQuaternion(rig.delta('head'))) : null;
  const FACE_R = 0.08;
  const pen = () => {
    rig.root.updateMatrixWorld(true);
    body.skeleton.update();
    const sh = wpos(up);
    let s = 0, worst = 0, f = 0;
    for (const [i, isUp] of samples) {
      posed(i, v);
      if (face) { const d = FACE_R - v.distanceTo(face); if (d > 0) f += d * d; }
      if (isUp && v.distanceTo(sh) < upLen * 0.45) continue;
      const d = depth(v);
      if (!d) continue;
      s += d * d;
      worst = Math.max(worst, d);
    }
    return { s, worst, f };
  };
  const q0 = [up.quaternion.clone(), lo.quaternion.clone()];
  // Where the hand and elbow were before any fit (a second round starts
  // from the first one's result).
  const h0 = hand0 ? hand0.clone() : wpos(hand), e0 = elbow0 ? elbow0.clone() : wpos(lo);
  const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(rig.facing());
  const neck = rig.map.neck || rig.map.head, low = neck ? h0.y < wpos(neck).y - 0.05 : true;
  const mid = wpos(rig.map.hips), rightV = new THREE.Vector3(-1, 0, 0).applyQuaternion(rig.facing());
  const latH = h0.clone().sub(mid).dot(rightV), lat0 = (side === 'left' ? latH > 0.03 : latH < -0.03) ? latH : 0;
  const base = pen();
  if (base.worst < 0.008) { dispose(); return null; }
  const D = THREE.MathUtils.degToRad;
  const X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1);
  const put = (p) => {
    up.quaternion.copy(q0[0]); lo.quaternion.copy(q0[1]);
    rig.root.updateMatrixWorld(true);
    const q = new THREE.Quaternion().setFromAxisAngle(X, D(p[0]))
      .multiply(new THREE.Quaternion().setFromAxisAngle(Y, D(p[1])))
      .multiply(new THREE.Quaternion().setFromAxisAngle(Z, D(p[2])));
    rig.rotateWorld(up, q);
    // Elbow: open or close in its own bend plane.
    const a = wpos(up), m = wpos(lo), c = wpos(hand);
    let n = m.clone().sub(a).cross(c.clone().sub(m));
    if (n.lengthSq() < 1e-10) n = new THREE.Vector3(1, 0, 0).applyQuaternion(lo.getWorldQuaternion(new THREE.Quaternion()));
    rig.rotateWorld(lo, new THREE.Quaternion().setFromAxisAngle(n.normalize(), D(p[3])));
    if (rig.limitsOn) { clampJoint(rig, side + 'UpperArm'); clampJoint(rig, side + 'LowerArm'); }
  };
  const cost = (p) => {
    put(p);
    const { s, worst, f } = pen();
    const h = wpos(hand), dh = h.distanceToSquared(h0), de = wpos(lo).distanceToSquared(e0);
    // A hand pushed behind where it was (round the back of the body) changes
    // the gesture more than one brought forward.
    const back = Math.max(0, -h.sub(h0).dot(fwd));
    // Below the neck it must not go round the side to the back at all
    // (crossed arms ending with one hand behind the back).
    if (low && back > 0.05) return { c: Infinity, worst };
    // A hand across the middle of the body (crossed arms) stays across.
    if (lat0 * h.copy(wpos(hand)).sub(mid).dot(rightV) < 0) return { c: Infinity, worst };
    // A hand the pose puts somewhere (on the hips, the knees, the chest) stays
    // within 5 cm of it: only the arm around it may give way.
    if (placed && dh > 0.0025) return { c: Infinity, worst };
    return { c: s + 3 * f + (placed ? 1.5 : 0.05) * dh + 0.02 * de + 0.3 * back * back + 0.002 * (p[3] * p[3]) / 900, worst };
  };
  let p = [0, 0, 0, 0], best = cost(p), evals = 1;
  for (const step of [12, 6, 3, 1.5]) {
    let improved = true;
    while (improved && evals < maxEvals) {
      improved = false;
      for (let k = 0; k < 4 && evals < maxEvals; k++) {
        for (const sgn of [1, -1]) {
          const t = p.slice(); t[k] += sgn * step;
          const r = cost(t); evals++;
          if (r.c < best.c - 1e-7) { best = r; p = t; improved = true; break; }
        }
      }
    }
  }
  put(p);
  const out = { up: up.quaternion.clone().multiply(q0[0].clone().invert()), lo: lo.quaternion.clone().multiply(q0[1].clone().invert()), before: base.worst, after: best.worst, p };
  dispose();
  return out;
}

// A baked fix: local rotations put in front of the pose's own (the same on
// every body: library poses are worked out in each body's own frames).
export function applyArmFix(rig, fix) {
  for (const side of ['left', 'right']) {
    const f = fix[side];
    if (!f) continue;
    for (const [k, q] of [[side + 'UpperArm', f.up], [side + 'LowerArm', f.lo]]) {
      const b = rig.map[k];
      if (b && q) b.quaternion.premultiply(new THREE.Quaternion(...q));
    }
  }
  rig.root.updateMatrixWorld(true);
}

// ---------------------------------------------------------------- targets
// Hand targets in the library are offsets from a joint, set on one body: on
// a fuller chest or a bigger head the same offset lies under the skin. A probe
// of the trunk and head as they stand moves such a target out, away from the
// head's centre or the trunk's middle line, until the wrist is `gap` clear of
// the skin (a hand's half thickness: the palm then rests on it).
export function trunkProbe(rig, root) {
  const body = root?.getObjectByName('body');
  if (!body?.isSkinnedMesh || !body.geometry.index) return null;
  const geo = body.geometry, idx = geo.index, bones = body.skeleton.bones, dom = dominant(geo);
  const keyOf = new Map(Object.entries(rig.map).map(([k, b]) => [b, k]));
  const isTrunk = bones.map((b) => TRUNK.test(keyOf.get(b) || b.userData.twistOf || ''));
  const v = new THREE.Vector3();
  root.updateMatrixWorld(true);
  body.skeleton.update();
  const used = new Map(), P = [], I = [];
  const vid = (i) => { let j = used.get(i); if (j === undefined) { j = used.size; used.set(i, j); body.getVertexPosition(i, v).applyMatrix4(body.matrixWorld); P.push(v.x, v.y, v.z); } return j; };
  for (let t = 0; t < idx.count; t += 3) {
    const a = idx.getX(t), b = idx.getX(t + 1), c = idx.getX(t + 2);
    if (isTrunk[dom[a]] && isTrunk[dom[b]] && isTrunk[dom[c]]) I.push(vid(a), vid(b), vid(c));
  }
  if (!I.length) return null;
  const tg = new THREE.BufferGeometry();
  tg.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  tg.setIndex(I);
  const trunk = solid(tg), bvh = trunk.bvh, box = trunk.box.clone().expandByScalar(0.05);
  const inside = (p) => trunk.depth(p) > 0;
  const h = rig.map.head;
  const headC = h ? wpos(h).add(new THREE.Vector3(0, 0.09, 0.01).applyQuaternion(h.getWorldQuaternion(new THREE.Quaternion()))) : null;
  const a = wpos(rig.map.hips), b = wpos(rig.map.neck || rig.map.head || rig.map.hips);
  const away = (p) => {
    if (headC && p.distanceTo(headC) < 0.17) return p.clone().sub(headC);
    const ab = b.clone().sub(a), t = THREE.MathUtils.clamp(p.clone().sub(a).dot(ab) / Math.max(1e-9, ab.lengthSq()), 0, 1);
    return p.clone().sub(a.clone().addScaledVector(ab, t));
  };
  return {
    // The target moved out to `gap` from the skin (unchanged when it is clear).
    clear(target, gap = 0.03) {
      if (!box.containsPoint(target)) return target;
      const d = away(target);
      if (d.lengthSq() < 1e-10) return target;
      d.normalize();
      const p = target.clone();
      for (let i = 0; i < 60; i++) {
        if (!inside(p) && bvh.closestPointToPoint(p, {}).distance >= gap) return p;
        p.addScaledVector(d, 0.005);
      }
      return p;
    },
    dispose() { tg.dispose(); },
  };
}
