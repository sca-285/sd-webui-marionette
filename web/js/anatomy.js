// Last pass over a posed body: joints a person cannot turn that far.
//
// Library poses are written as limb directions, IK targets and grips; each
// step is sound alone, but together they can leave a wrist rolled half a turn,
// a free hand bent back past what a wrist allows, a lifted foot pointing
// through the shin. This keeps what the pose shows (where the hands and feet
// are, what they hold) and hands each joint's excess to where a body really
// takes it, or clamps it where nothing depends on it.
import * as THREE from 'three';
import { clampJoint, twistAngle } from './limits.js';
import { clearArms } from './clearance.js';

const SIDES = ['left', 'right'];
const _q = new THREE.Quaternion();

// Twist of `key` against its parent, about its rest axis (radians), and the range.
function twistOf(rig, key) {
  const L = rig.jointLimits?.[key];
  if (!L) return null;
  const R = rig.delta(L.parent).invert().multiply(rig.delta(key));
  return { ang: twistAngle(R, L.d0), lo: L.twist[0], hi: L.twist[1] };
}

// A wrist barely rolls: the forearm turns instead (pronation, supination).
// The hand keeps its place and its turn in the world, so a grip stays a grip.
function wristToForearm(rig, side) {
  const hk = side + 'Hand', fk = side + 'LowerArm';
  const hand = rig.map[hk], fore = rig.map[fk];
  if (!hand || !fore) return;
  rig.root.updateMatrixWorld(true);
  const h = twistOf(rig, hk), f = twistOf(rig, fk);
  if (!h || !f) return;
  const over = h.ang > h.hi ? h.ang - h.hi : h.ang < h.lo ? h.ang - h.lo : 0;
  if (Math.abs(over) < 0.03) return;
  // As much as the forearm still has room for, in the same sense.
  const room = over > 0 ? Math.max(0, f.hi - f.ang) : Math.min(0, f.lo - f.ang);
  const turn = over > 0 ? Math.min(over, room) : Math.max(over, room);
  if (Math.abs(turn) < 0.01) return;
  const keep = hand.getWorldQuaternion(new THREE.Quaternion());
  // The forearm's rest axis, in the world.
  const L = rig.jointLimits[fk];
  const axis = L.d0.clone().applyQuaternion(rig.delta(fk)).normalize();
  rig.rotateWorld(fore, _q.setFromAxisAngle(axis, turn));
  rig.setWorldQuat(hand, keep);
  rig.root.updateMatrixWorld(true);
}

// How far a joint is past its limits (radians): what clampJoint would move.
function excess(rig, key) {
  const o = rig.map[key];
  if (!o || !rig.jointLimits?.[key]) return 0;
  const save = o.quaternion.clone();
  const kids = o.children.map((c) => [c, c.quaternion.clone()]);
  if (!clampJoint(rig, key)) return 0;
  const a = save.angleTo(o.quaternion);
  o.quaternion.copy(save);
  for (const [c, q] of kids) c.quaternion.copy(q);
  o.updateMatrixWorld(true);
  return a;
}
const armCost = (rig, side) => {
  wristToForearm(rig, side);
  return excess(rig, side + 'UpperArm') + excess(rig, side + 'LowerArm') + 1.5 * excess(rig, side + 'Hand');
};

// A hand that holds something stays exactly where and how it is, but the
// elbow may swing round the shoulder-to-wrist line: of those arms, keep the
// one whose shoulder, elbow and wrist are least past their range.
const SWING = [0, 15, -15, 30, -30, 45, -45, 60, -60].map((d) => (d * Math.PI) / 180);
function swingElbow(rig, side) {
  const up = rig.map[side + 'UpperArm'], lo = rig.map[side + 'LowerArm'], hand = rig.map[side + 'Hand'];
  if (!up || !lo || !hand) return;
  rig.root.updateMatrixWorld(true);
  const save = [up.quaternion.clone(), lo.quaternion.clone(), hand.quaternion.clone()];
  const load = (st) => { up.quaternion.copy(st[0]); lo.quaternion.copy(st[1]); hand.quaternion.copy(st[2]); rig.root.updateMatrixWorld(true); };
  const keep = hand.getWorldQuaternion(new THREE.Quaternion());
  const S = up.getWorldPosition(new THREE.Vector3()), W = hand.getWorldPosition(new THREE.Vector3());
  const axis = W.sub(S).normalize();
  let best = null;
  for (const a of SWING) {
    load(save);
    if (a) { rig.rotateWorld(up, _q.setFromAxisAngle(axis, a)); rig.setWorldQuat(hand, keep); rig.root.updateMatrixWorld(true); }
    // Small swings first: a turn is only worth it if it clearly helps.
    const c = armCost(rig, side) + 0.08 * Math.abs(a);
    if (!best || c < best.c - 1e-4) best = { c, st: [up.quaternion.clone(), lo.quaternion.clone(), hand.quaternion.clone()] };
  }
  load(best.st);
}

// A foot flat on the floor but turned far from its knee (set level in the
// body's facing while the leg turned another way): flat, pointing where the
// shin does.
function footAlongShin(rig, side) {
  const shin = rig.map[side + 'LowerLeg'], foot = rig.map[side + 'Foot'];
  const restShin = rig.rest[side + 'LowerLeg']?.wq, restFoot = rig.rest[side + 'Foot']?.wq;
  if (!shin || !foot || !restShin || !restFoot) return;
  // The knee's forward (rest +Z carried by the shin's turn), level.
  const d = new THREE.Quaternion().copy(shin.getWorldQuaternion(new THREE.Quaternion())).multiply(restShin.clone().invert());
  const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(d).setY(0);
  if (fwd.lengthSq() < 1e-6) return;
  const yaw = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), fwd.normalize());
  rig.setWorldQuat(foot, yaw.multiply(restFoot));
  rig.root.updateMatrixWorld(true);
}

// busy: sides whose hand holds, reaches for or is placed on something (only
// its roll is moved, never where it is); planted: feet carrying weight or put
// on a prop; swing: busy sides whose elbow may swing (a held prop, not a hand
// placed on the body, where the elbow's way is part of the pose).
export function settleJoints(rig, { root = null, busy = new Set(), planted = new Set(), swing = new Set() } = {}) {
  if (!rig?.jointLimits) return;
  // An arm that ends up deeper in the trunk than it was keeps its old turn:
  // the arms were already cleared of the body, and that matters more.
  const armKeys = (sd) => ['UpperArm', 'LowerArm', 'Hand'].map((k) => rig.map[sd + k]).filter(Boolean);
  const saved = Object.fromEntries(SIDES.map((sd) => [sd, armKeys(sd).map((o) => o.quaternion.clone())]));
  const before = {};
  if (root) clearArms(rig, root, { passes: 1, measure: before });
  for (const side of SIDES) {
    if (busy.has(side) && swing.has(side)) swingElbow(rig, side);
    wristToForearm(rig, side);
    if (!busy.has(side)) {
      // A free arm: clamp what is left, from the shoulder out.
      for (const k of ['UpperArm', 'LowerArm', 'Hand']) clampJoint(rig, side + k);
    }
  }
  if (root) {
    const after = {};
    clearArms(rig, root, { passes: 1, measure: after });
    for (const sd of SIDES) {
      if ((after[sd]?.depth || 0) > (before[sd]?.depth || 0) + 0.008) armKeys(sd).forEach((o, i) => o.quaternion.copy(saved[sd][i]));
    }
    rig.root.updateMatrixWorld(true);
  }
  for (const side of SIDES) {
    const fk = side + 'Foot';
    if (rig.map[fk] && !planted.has(fk)) clampJoint(rig, fk);
    else if (rig.map[fk] && excess(rig, fk) > 0.6) footAlongShin(rig, side);
  }
  rig.root.updateMatrixWorld(true);
}

// Feet that stand on the floor (within a few centimetres of their rest height).
export function plantedFeet(rig, extra = []) {
  const out = new Set(extra);
  for (const fk of ['leftFoot', 'rightFoot']) {
    const f = rig.map[fk];
    if (!f || rig.restY?.[fk] === undefined) continue;
    if (f.getWorldPosition(new THREE.Vector3()).y < rig.restY[fk] + 0.04) out.add(fk);
  }
  return out;
}
