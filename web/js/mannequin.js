// Built-in parametric mannequin.
//
// The body is a smooth union of SDF primitives (ellipsoids, round cones) meshed
// with Surface Nets and skinned to the skeleton by primitive ownership, so the
// torso, breasts, hips and limbs deform as one surface. Hands, genitals, hair,
// wings and tail are rigid parts on their own bones.
// Faces +Z, character's left is +X, ~1.72 units tall, rest pose is a T-pose.
import * as THREE from 'three';
import { loadBodyAsset, bodyAsset, shapeBody, bodyGeometry, meshSurface, frontDepth, fitPosedNormals, addTwistHelpers } from './bodymesh.js';
import { ell, cone, carve, primDist, fieldFromPrims, fieldFromFn, meshField, surfacePoint, sdEllipsoid, sdBox, smin, fastSDF, refineToSurface } from './sdf.js';

export const BODY_SLIDERS = [
  ['male', 'Masculine'], ['shoulders', 'Shoulders'], ['pecs', 'Chest muscle'], ['breasts', 'Breasts'], ['waist', 'Waist'],
  ['hips', 'Hips'], ['butt', 'Butt'], ['thighs', 'Thighs'], ['muscle', 'Muscle'], ['belly', 'Belly'],
];

export const BODY_PRESETS = {
  Female: { male: 0, shoulders: 0.25, pecs: 0, breasts: 0.5, waist: 0.2, hips: 0.75, butt: 0.6, thighs: 0.6, muscle: 0.15, belly: 0.15 },
  Male: { male: 1, shoulders: 0.8, pecs: 0.5, breasts: 0, waist: 0.55, hips: 0.25, butt: 0.35, thighs: 0.45, muscle: 0.55, belly: 0.2 },
  Neutral: { male: 0.5, shoulders: 0.5, pecs: 0.15, breasts: 0, waist: 0.45, hips: 0.45, butt: 0.4, thighs: 0.45, muscle: 0.3, belly: 0.2 },
};

// [value, label] grouped for the UI. Every style works on any body.
export const HAIR_GROUPS = [
  ['', [['none', 'No hair']]],
  ['Short', [['buzz', 'Buzz cut'], ['crew', 'Crew cut'], ['short', 'Short'], ['sidepart', 'Side part'], ['slicked', 'Slicked back'],
    ['quiff', 'Quiff'], ['pompadour', 'Pompadour'], ['undercut', 'Undercut'], ['spiky', 'Spiky'], ['mohawk', 'Mohawk']]],
  ['Medium / long', [['afro', 'Afro'], ['mullet', 'Mullet'], ['bob', 'Bob'], ['long', 'Long']]],
  ['Tied', [['manbun', 'Man bun'], ['bun', 'Bun'], ['ponytail', 'Ponytail'], ['twintails', 'Twintails']]],
];
export const HAIR_STYLES = HAIR_GROUPS.flatMap(([, list]) => list.map(([v]) => v));
export const BEARD_STYLES = [['none', 'None'], ['mustache', 'Mustache'], ['goatee', 'Goatee'], ['short', 'Short beard'], ['full', 'Full beard']];

// simple: rigid segments (artist's wooden mannequin), fastest
// standard: smooth skinned body (default)
// high: denser mesh projected onto the exact surface, extra anatomy, finer hands and hair
export const DETAIL_LEVELS = ['simple', 'standard', 'high'];

export const DEFAULT_BODY = {
  ...BODY_PRESETS.Neutral,
  detail: 'standard',
  genitals: 'none', erect: false, gSize: 0.5, pubic: false, nipples: true,
  hair: 'none', bangs: false, beard: 'none', arms: 2, wings: 'none', tail: false,
};

const FINGERS = [['Index', 0.03, 1.0], ['Middle', 0.01, 1.08], ['Ring', -0.01, 1.0], ['Little', -0.03, 0.8]];
const V3 = (a) => (a.isVector3 ? a.clone() : new THREE.Vector3(...a));
const Y = new THREE.Vector3(0, 1, 0);

function taperedCapsule(r1, r2, len, seg = 14, rings = 6) {
  const pts = [];
  for (let i = 0; i <= rings; i++) {
    const a = -Math.PI / 2 + (i / rings) * (Math.PI / 2);
    pts.push(new THREE.Vector2(Math.max(1e-4, r1 * Math.cos(a)), -len / 2 + r1 * Math.sin(a)));
  }
  for (let i = 0; i <= rings; i++) {
    const a = (i / rings) * (Math.PI / 2);
    pts.push(new THREE.Vector2(Math.max(1e-4, r2 * Math.cos(a)), len / 2 + r2 * Math.sin(a)));
  }
  return new THREE.LatheGeometry(pts, seg);
}

export { loadBodyAsset };

// Body options with defaults. Bodies saved before the Masculine slider get the
// sex of the preset their sliders are closest to.
export function bodyOptions(opts = {}) {
  const o = { ...DEFAULT_BODY, ...opts };
  if (opts.male === undefined && Object.keys(opts).some((k) => k in BODY_PRESETS.Neutral)) {
    let best = Infinity;
    for (const p of Object.values(BODY_PRESETS)) {
      const d = BODY_SLIDERS.reduce((a, [k]) => (k === 'male' ? a : a + (o[k] - p[k]) ** 2), 0);
      if (d < best) { best = d; o.male = p.male; }
    }
  }
  return o;
}

// The sculpted body needs its asset loaded (loadBodyAsset); without it the
// smooth SDF body is built instead.
export function buildMannequin(opts = {}) {
  const o = bodyOptions(opts);
  const detail = DETAIL_LEVELS.includes(o.detail) ? o.detail : 'standard';
  const LO = detail === 'simple';
  const asset = LO ? null : bodyAsset();
  const MESH = !!asset;
  const HI = detail === 'high' && !MESH;
  const Q = detail === 'high' ? { lathe: 28, rings: 10, sph: [36, 24], hair: 0.005 } : { lathe: 14, rings: 6, sph: [20, 14], hair: 0.0075 };
  const root = new THREE.Group();
  root.name = 'Mannequin';
  const b = {};
  const mk = (name, parent, x, y, z) => {
    const bone = new THREE.Bone();
    bone.name = name;
    bone.position.set(x, y, z);
    (parent ? b[parent] : root).add(bone);
    b[name] = bone;
    return bone;
  };
  const W = (n) => b[n].getWorldPosition(new THREE.Vector3());
  const update = () => root.updateMatrixWorld(true);

  const sw = 0.13 + 0.04 * o.shoulders;
  const xl = 0.072 + 0.04 * o.hips;
  const pairs = Math.max(1, Math.min(3, Math.round((o.arms || 2) / 2)));

  // ---------------------------------------------------------------- skeleton
  mk('hips', null, 0, 0.95, 0);
  mk('spine', 'hips', 0, 0.1, 0);
  mk('chest', 'spine', 0, 0.15, 0);
  mk('neck', 'chest', 0, 0.22, 0);
  mk('head', 'neck', 0, 0.1, 0);
  mk('headTop', 'head', 0, 0.2, 0);

  const armName = (side, part, n) => side + part + (n === 1 ? '' : n);
  const fingerName = (side, f, i, n) => side + f + i + (n === 1 ? '' : '_' + n);
  const buildArm = (side, s, n) => {
    const k = n === 1 ? 1 : 0.94;
    mk(armName(side, 'Shoulder', n), 'chest', s * 0.03, 0.18 - 0.115 * (n - 1), n === 1 ? 0 : -0.008);
    mk(armName(side, 'UpperArm', n), armName(side, 'Shoulder', n), s * (n === 1 ? sw : sw * 0.88), 0, 0);
    mk(armName(side, 'LowerArm', n), armName(side, 'UpperArm', n), s * 0.27 * k, 0, 0);
    const hand = armName(side, 'Hand', n);
    mk(hand, armName(side, 'LowerArm', n), s * 0.25 * k, 0, 0);
    mk(fingerName(side, 'Thumb', 0, n), hand, 0.02 * s, -0.01, 0.03);
    mk(fingerName(side, 'Thumb', 1, n), fingerName(side, 'Thumb', 0, n), 0.03 * s, 0, 0.03);
    mk(fingerName(side, 'Thumb', 2, n), fingerName(side, 'Thumb', 1, n), 0.025 * s, 0, 0.022);
    mk(fingerName(side, 'Thumb', 'Tip', n), fingerName(side, 'Thumb', 2, n), 0.02 * s, 0, 0.018);
    for (const [f, z, len] of FINGERS) {
      mk(fingerName(side, f, 0, n), hand, 0.085 * s, 0, z);
      mk(fingerName(side, f, 1, n), fingerName(side, f, 0, n), 0.04 * len * s, 0, 0);
      mk(fingerName(side, f, 2, n), fingerName(side, f, 1, n), 0.026 * len * s, 0, 0);
      mk(fingerName(side, f, 'Tip', n), fingerName(side, f, 2, n), 0.022 * len * s, 0, 0);
    }
  };

  for (const [side, s] of [['left', 1], ['right', -1]]) {
    for (let n = 1; n <= pairs; n++) buildArm(side, s, n);
    mk(side + 'UpperLeg', 'hips', xl * s, -0.05, 0);
    mk(side + 'LowerLeg', side + 'UpperLeg', 0, -0.42, 0);
    mk(side + 'Foot', side + 'LowerLeg', 0, -0.4, 0);
    mk(side + 'Toes', side + 'Foot', 0, -0.06, 0.12);
    mk(side + 'ToesTip', side + 'Toes', 0, 0, 0.06);
    if (o.wings !== 'none') {
      mk(side + 'Wing0', 'chest', s * 0.07, 0.11, -0.1);
      mk(side + 'Wing1', side + 'Wing0', s * 0.2, 0.11, -0.09);
      mk(side + 'Wing2', side + 'Wing1', s * 0.28, 0.05, -0.03);
      mk(side + 'WingTip', side + 'Wing2', s * 0.3, -0.03, 0.02);
    }
    if (o.hair === 'twintails') {
      mk(side + 'Twintail0', 'head', s * 0.085, 0.135, -0.03);
      mk(side + 'Twintail1', side + 'Twintail0', s * 0.04, -0.1, -0.02);
      mk(side + 'Twintail2', side + 'Twintail1', s * 0.01, -0.13, 0);
      mk(side + 'TwintailTip', side + 'Twintail2', 0, -0.13, 0.01);
    }
  }
  if (o.tail) {
    const offs = [[0, -0.03, -0.1], [0, -0.05, -0.12], [0, -0.07, -0.11], [0, -0.08, -0.09], [0, -0.09, -0.06], [0, -0.08, -0.03]];
    offs.forEach((p, i) => mk(i < 5 ? 'tail' + i : 'tailTip', i ? (i - 1 < 5 ? 'tail' + (i - 1) : null) : 'hips', ...p));
  }
  if (o.hair === 'ponytail') {
    mk('ponytail0', 'head', 0, 0.14, -0.095);
    mk('ponytail1', 'ponytail0', 0, -0.1, -0.06);
    mk('ponytail2', 'ponytail1', 0, -0.12, -0.02);
    mk('ponytailTip', 'ponytail2', 0, -0.12, 0.01);
  }
  update();

  // Sculpted body: joints move to where the shaped mesh has them; extra arms
  // are copies of the first pair, lower down the ribcage. Bones the mesh has no
  // joint for (wings, tail, hair) keep their place relative to their parent.
  let shape = null;
  const extraOffset = (n) => new THREE.Vector3(0, -0.115 * (n - 1), -0.012);
  const extraName = (name, n) => (/(Shoulder|UpperArm|LowerArm|Hand)$/.test(name) ? name + n : name + '_' + n);
  if (MESH) {
    shape = shapeBody(o, BODY_PRESETS);
    const target = {};
    for (const [k, p] of Object.entries(shape.joints)) {
      target[k] = p;
      if (/^(left|right)/.test(k) && !/Leg|Foot|Toes/.test(k)) for (let n = 2; n <= pairs; n++) target[extraName(k, n)] = p.clone().add(extraOffset(n));
    }
    root.traverse((bone) => {
      if (!bone.isBone || !target[bone.name]) return;
      bone.parent.updateMatrixWorld(true);
      bone.position.copy(bone.parent.worldToLocal(target[bone.name].clone()));
      bone.updateMatrixWorld(true);
    });
    update();
  }

  // ---------------------------------------------------------------- materials
  const skinMat = new THREE.MeshStandardMaterial({ color: 0xc9c3b8, roughness: 0.6 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0xa8968b, roughness: 0.6 });
  const hairMat = new THREE.MeshStandardMaterial({ color: 0x4a3d35, roughness: 0.8 });
  const featherMat = new THREE.MeshStandardMaterial({ color: 0xe9e6e0, roughness: 0.85 });
  const membraneMat = new THREE.MeshStandardMaterial({ color: 0x5b4b57, roughness: 0.7, side: THREE.DoubleSide });

  const attach = (bone, mesh, worldPos) => {
    mesh.position.copy(V3(worldPos)).sub(W(bone));
    b[bone].add(mesh);
    return mesh;
  };
  const seg = (bone, a, c, r1, mat, r2 = r1) => {
    const A = V3(a), B = V3(c);
    const dir = B.clone().sub(A);
    const m = new THREE.Mesh(taperedCapsule(r1, r2, Math.max(1e-3, dir.length()), Q.lathe, Q.rings), mat);
    m.quaternion.setFromUnitVectors(Y, dir.normalize());
    return attach(bone, m, A.add(B).multiplyScalar(0.5));
  };
  const blob = (bone, c, r, mat) => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(1, Q.sph[0], Q.sph[1]), mat);
    m.scale.set(...r);
    return attach(bone, m, c);
  };
  // One smooth skinned tube through a bone chain (tail, hair tails, wing arms,
  // penis): it bends at the joints instead of showing separate capsules.
  // pts: world points (default: the chain's joints); radii per point.
  const tube = (chain, radii, mat, { pts = null, startCap = true } = {}) => {
    const P = pts || chain.map((n) => W(n));
    const geo = tubeGeometry(P, radii, { startCap });
    const bones = chain.slice(0, -1).map((n) => b[n]);
    const mesh = new THREE.SkinnedMesh(geo, mat);
    mesh.frustumCulled = false;
    root.add(mesh);
    update();
    mesh.bind(new THREE.Skeleton(bones));
    return mesh;
  };

  // ---------------------------------------------------------------- body SDF
  const { shoulders: sh, pecs: pc, breasts: br, waist: wa, hips: hp, butt: bt, thighs: th, muscle: mu, belly: be } = o;
  const prims = [];
  const subs = [];
  const P = (...a) => prims.push(...a);

  P(ell('hips', [0, 0.93, -0.005], [0.115 + 0.055 * hp, 0.105, 0.092 + 0.012 * bt], 0.05));
  for (const s of [1, -1]) {
    P(ell('hips', [s * (0.05 + 0.02 * hp), 0.885, -0.045 - 0.02 * bt], [0.065 + 0.025 * bt + 0.01 * hp, 0.075 + 0.02 * bt, 0.055 + 0.03 * bt], 0.04));
  }
  if (o.genitals === 'female') P(ell('hips', [0, 0.877, 0.062], [0.042, 0.03, 0.024], 0.04));
  P(ell('spine', [0, 1.06, 0.005 + 0.012 * be], [0.1 + 0.045 * wa, 0.12, 0.08 + 0.035 * be], 0.07));
  P(ell('chest', [0, 1.255, -0.005], [0.12 + 0.04 * sh + 0.01 * mu, 0.135, 0.092], 0.06));
  P(ell('chest', [0, 1.335, -0.012], [0.13 + 0.045 * sh, 0.065, 0.078], 0.05));
  // Breasts, pecs and nipples sit out towards the sides of the ribcage
  // (nipples ~18-20 cm apart on a 1.72 m adult), scaled with chest width.
  const chestHalf = 0.12 + 0.04 * sh + 0.01 * mu;
  const breastC = (s) => [s * (chestHalf * 0.64 + 0.01 * br), 1.275 - 0.015 * br, 0.062 + 0.02 * br];
  const nippleX = (s) => s * (br > 0.02 ? Math.abs(breastC(1)[0]) + 0.003 : chestHalf * 0.62 + 0.004 * pc);
  for (const s of [1, -1]) {
    if (pc > 0.02) P(ell('chest', [s * chestHalf * 0.48, 1.298, 0.055 + 0.012 * pc], [0.068, 0.048 + 0.01 * pc, 0.025 + 0.025 * pc], 0.04));
    if (br > 0.02) P(ell('chest', breastC(s), [0.05 + 0.035 * br, 0.048 + 0.032 * br, 0.035 + 0.05 * br], 0.035));
  }
  P(cone('neck', [0, 1.39, -0.012], [0, 1.555, 0], 0.05 + 0.012 * mu, 0.043, 0.05));
  P(ell('head', [0, 1.625, 0.008], [0.078, 0.103, 0.094], 0.03));
  P(ell('head', [0, 1.565, 0.035], [0.056 + 0.008 * mu, 0.05, 0.062], 0.045));
  if (!HI) P(cone('head', [0, 1.615, 0.087], [0, 1.58, 0.105], 0.009, 0.012, 0.012));
  for (const s of [1, -1]) P(ell('head', [s * 0.079, 1.61, -0.005], [0.011, 0.027, 0.017], 0.01));
  if (HI) {
    // Facial structure. Order matters: sockets are carved before the lids go on.
    P(ell('head', [0, 1.533, 0.068], [0.022, 0.018, 0.02], 0.025));
    P(cone('head', [0, 1.634, 0.093], [0, 1.594, 0.106], 0.0055, 0.0075, 0.012));
    P(ell('head', [0, 1.589, 0.104], [0.0095, 0.0085, 0.0085], 0.008));
    for (const s of [1, -1]) {
      P(cone('head', [s * 0.01, 1.645, 0.097], [s * 0.052, 1.641, 0.082], 0.0075, 0.0055, 0.03)); // brow
      P(ell('head', [s * 0.046, 1.597, 0.064], [0.024, 0.016, 0.022], 0.035)); // cheekbone
      P(ell('head', [s * 0.048, 1.55, 0.025], [0.02, 0.025, 0.035], 0.03)); // jaw angle
      P(ell('head', [s * 0.0095, 1.586, 0.097], [0.0068, 0.0058, 0.0068], 0.006)); // nostril wing
    }
    for (const s of [1, -1]) P(carve(ell('head', [s * 0.033, 1.618, 0.103], [0.0155, 0.0125, 0.016], 0.006))); // socket
    for (const s of [1, -1]) {
      P(ell('head', [s * 0.033, 1.6255, 0.0905], [0.0148, 0.0052, 0.0085], 0.004)); // upper lid
      P(ell('head', [s * 0.033, 1.6102, 0.0895], [0.0135, 0.0035, 0.0072], 0.004)); // lower lid
    }
    P(ell('head', [0, 1.5675, 0.0935], [0.018, 0.0062, 0.0085], 0.008)); // upper lip
    P(ell('head', [0, 1.5565, 0.0915], [0.0165, 0.0065, 0.0085], 0.008)); // lower lip
  }

  for (const [side, s] of [['left', 1], ['right', -1]]) {
    for (let n = 1; n <= pairs; n++) {
      const U = W(armName(side, 'UpperArm', n)), L = W(armName(side, 'LowerArm', n)), H = W(armName(side, 'Hand', n));
      const sc = n === 1 ? 1 : 0.88;
      P(ell(armName(side, 'Shoulder', n), [s * (0.03 + sw * 0.55), U.y - 0.015, -0.01], [0.075 * sc, (0.055 + 0.01 * mu) * sc, 0.065 * sc], 0.05));
      P(ell(armName(side, 'UpperArm', n), [U.x + s * 0.015, U.y + 0.003, U.z - 0.003], [(0.062 + 0.012 * mu) * sc, (0.05 + 0.012 * mu) * sc, (0.052 + 0.01 * mu) * sc], 0.04));
      P(cone(armName(side, 'UpperArm', n), U.toArray(), L.toArray(), (0.043 + 0.012 * mu) * sc, (0.033 + 0.005 * mu) * sc, 0.03));
      if (mu > 0.3) P(ell(armName(side, 'UpperArm', n), [(U.x + L.x) / 2, U.y, U.z + 0.012], [0.075, 0.032 + 0.015 * mu, 0.03 + 0.015 * mu], 0.03));
      P(cone(armName(side, 'LowerArm', n), L.toArray(), [H.x - s * 0.01, H.y, H.z], (0.035 + 0.008 * mu) * sc, 0.024 * sc, 0.02));
      if (HI) P(ell(armName(side, 'LowerArm', n), [L.x + s * 0.06, L.y + 0.005, L.z + 0.005], [0.07 * sc, (0.032 + 0.01 * mu) * sc, 0.034 * sc], 0.03));
    }
    const x = s * xl;
    P(cone(side + 'UpperLeg', [x, 0.88, 0], [x, 0.5, 0.005], 0.074 + 0.03 * th + 0.01 * hp, 0.048 + 0.006 * mu, 0.045));
    P(ell(side + 'LowerLeg', [x, 0.48, 0.01], [0.048, 0.05, 0.05], 0.02));
    P(cone(side + 'LowerLeg', [x, 0.46, -0.005], [x, 0.1, -0.01], 0.048 + 0.006 * mu, 0.03, 0.02));
    P(ell(side + 'LowerLeg', [x, 0.35, -0.022], [0.045 + 0.008 * mu, 0.085, 0.042 + 0.008 * mu], 0.03));
    P(cone(side + 'Foot', [x, 0.075, -0.025], [x, 0.04, 0.1], 0.042, 0.036, 0.03));
    P(cone(side + 'Toes', [x, 0.035, 0.115], [x, 0.028, 0.17], 0.034, 0.026, 0.02));
    if (HI) {
      P(ell(side + 'LowerLeg', [x, 0.485, 0.048], [0.03, 0.035, 0.018], 0.02)); // kneecap
      P(ell(side + 'Foot', [x, 0.045, -0.045], [0.03, 0.035, 0.032], 0.02)); // heel
      P(ell(side + 'Foot', [x + s * 0.028, 0.085, -0.012], [0.012, 0.014, 0.012], 0.01)); // ankle bones
      P(ell(side + 'Foot', [x - s * 0.026, 0.09, -0.012], [0.012, 0.014, 0.012], 0.01));
      P(cone('chest', [s * 0.012, 1.405, 0.06], [s * (0.03 + sw * 0.75), 1.425, 0.005], 0.011, 0.009, 0.015)); // clavicle
      P(ell('chest', [s * 0.075, 1.43, -0.04], [0.07, 0.03, 0.045], 0.04)); // trapezius
      P(ell('chest', [s * 0.075, 1.29, -0.072], [0.055, 0.075, 0.02], 0.04)); // shoulder blade
      P(cone('neck', [s * 0.045, 1.575, -0.01], [s * 0.014, 1.415, 0.05], 0.014, 0.011, 0.02)); // neck muscle
    }
  }
  subs.push({ c: [0, 1.0, 0.085 + 0.047 * be], r: 0.008 });

  const bodySDF = fastSDF(prims, subs);
  let meshGeo = null;
  if (LO) {
    // Rigid segments, one per primitive, like a wooden artist's mannequin.
    for (const p of prims) {
      if (p.sub) continue;
      if (p.t === 'ell') blob(p.bone, p.c, p.r, skinMat);
      else seg(p.bone, p.a, p.b, p.ra, skinMat, p.rb);
    }
  } else if (MESH) {
    const extraArms = [];
    for (let n = 2; n <= pairs; n++) extraArms.push({ offset: extraOffset(n), rename: (name) => extraName(name, n) });
    const { geo, bones } = bodyGeometry(shape.pos, extraArms);
    meshGeo = geo;
    const body = new THREE.SkinnedMesh(geo, skinMat);
    body.name = 'body';
    root.add(body);
    update();
    body.bind(new THREE.Skeleton(bones.map((n) => b[n])));
    addTwistHelpers(body, (n) => b[n]);
    fitPosedNormals(body);
  } else {
    const bodyGeo = meshField(fieldFromPrims(prims, subs, HI ? 0.0062 : 0.0105));
    if (HI) refineToSurface(bodyGeo, bodySDF);
    const body = new THREE.SkinnedMesh(bodyGeo, skinMat);
    body.name = 'body';
    const skinBones = skinByPrims(bodyGeo, prims.filter((p) => !p.sub), b, HI ? 5 : 3);
    root.add(body);
    update();
    body.bind(new THREE.Skeleton(skinBones));
  }
  if (HI) {
    for (const s of [1, -1]) blob('head', [s * 0.033, 1.618, 0.0815], [0.0118, 0.0118, 0.0118], darkMat); // eyes
  }

  // Points on the skin (rest pose) and landmarks for nipples and genitals.
  const meshSurf = MESH ? meshSurface(meshGeo) : null;
  const surfAt = (p, d) => (MESH ? meshSurf(p, d).point : surfacePoint(bodySDF, p, d));
  let crotch = 0;
  if (MESH) {
    crotch = meshSurf([0, 0.6, 0], [0, -1, 0]).point.y;
  }
  // Paint on the skin: a thin skinned shell cut from the body's own surface
  // (subdivided, a hair's breadth above it) and coloured from the skin's tone
  // to `color` by cover(p) in 0..1, so areolae and pubic hair follow every
  // curve and bend with the body instead of sitting on it as lumps.
  // centre/reach bound the area; lift(w) raises covered parts (hair has body).
  const skinPatch = (centre, reach, cover, color, { lift = () => 0, rough = 0.6, div = 4 } = {}) => {
    const pos = meshGeo.attributes.position, nor = meshGeo.attributes.normal, idx = meshGeo.index;
    const si = meshGeo.attributes.skinIndex, sw = meshGeo.attributes.skinWeight;
    const C = V3(centre), base = skinMat.color, tint = new THREE.Color(color);
    const out = { p: [], n: [], c: [], i: [], w: [] };
    const A = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const Nn = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const p = new THREE.Vector3(), n = new THREE.Vector3(), col = new THREE.Color();
    for (let t = 0; t < idx.count; t += 3) {
      const v = [idx.getX(t), idx.getX(t + 1), idx.getX(t + 2)];
      for (let k = 0; k < 3; k++) { A[k].fromBufferAttribute(pos, v[k]); Nn[k].fromBufferAttribute(nor, v[k]); }
      if (A[0].distanceTo(C) > reach && A[1].distanceTo(C) > reach && A[2].distanceTo(C) > reach) continue;
      const verts = [];
      for (let i = 0; i <= div; i++) for (let j = 0; j <= div - i; j++) {
        const u = i / div, w = j / div, x = 1 - u - w;
        p.set(0, 0, 0).addScaledVector(A[0], x).addScaledVector(A[1], u).addScaledVector(A[2], w);
        n.set(0, 0, 0).addScaledVector(Nn[0], x).addScaledVector(Nn[1], u).addScaledVector(Nn[2], w).normalize();
        const c = Math.max(0, Math.min(1, cover(p)));
        verts.push({ p: p.clone().addScaledVector(n, 0.0007 + lift(c)), n: n.clone(), c, src: v[x >= u && x >= w ? 0 : u >= w ? 1 : 2] });
      }
      const at = (i, j) => verts[i * (div + 1) - (i * (i - 1)) / 2 + j];
      const tri = (a, b2, c2) => {
        if (a.c <= 0 && b2.c <= 0 && c2.c <= 0) return;
        for (const q of [a, b2, c2]) {
          out.p.push(q.p.x, q.p.y, q.p.z); out.n.push(q.n.x, q.n.y, q.n.z);
          col.copy(base).lerp(tint, q.c); out.c.push(col.r, col.g, col.b);
          for (let k = 0; k < 4; k++) { out.i.push([si.getX, si.getY, si.getZ, si.getW][k].call(si, q.src)); out.w.push([sw.getX, sw.getY, sw.getZ, sw.getW][k].call(sw, q.src)); }
        }
      };
      for (let i = 0; i < div; i++) for (let j = 0; j < div - i; j++) {
        tri(at(i, j), at(i + 1, j), at(i, j + 1));
        if (j < div - i - 1) tri(at(i + 1, j), at(i + 1, j + 1), at(i, j + 1));
      }
    }
    if (!out.p.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(out.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(out.n, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(out.c, 3));
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(out.i, 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(out.w, 4));
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: rough, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
    const body = root.getObjectByName('body');
    const m = new THREE.SkinnedMesh(g, mat);
    m.frustumCulled = false;
    m.userData.noBounds = true;
    m.userData.shadedOnly = true; // paint: depth, normals and masks see the skin under it
    root.add(m);
    m.bind(body.skeleton, body.bindMatrix);
    return m;
  };

  // Heights tuned on the SDF body, moved onto the sculpted one by its crotch.
  const gy = (y) => (MESH ? y - 0.842 + crotch : y);

  // ---------------------------------------------------------------- hands
  for (const [side, s] of [['left', 1], ['right', -1]]) {
    for (let n = 1; n <= pairs && !MESH; n++) {
      const hand = armName(side, 'Hand', n);
      if (HI) {
        // Sculpted palm: heel, centre and thumb mound blended, refined to the surface.
        const Hp = W(hand);
        const at = (dx, dy, dz) => [Hp.x + s * dx, Hp.y + dy, Hp.z + dz];
        const pp = [
          ell(hand, at(0.048, 0, 0), [0.046, 0.0145, 0.043], 0.02),
          ell(hand, at(0.014, -0.001, 0), [0.024, 0.014, 0.032], 0.02),
          ell(hand, at(0.03, -0.007, 0.026), [0.026, 0.013, 0.017], 0.015),
          ell(hand, at(0.08, 0.001, 0), [0.012, 0.012, 0.042], 0.015),
        ];
        const g = meshField(fieldFromPrims(pp, [], 0.0028, 0.01));
        refineToSurface(g, fastSDF(pp, []));
        g.translate(-Hp.x, -Hp.y, -Hp.z);
        b[hand].add(new THREE.Mesh(g, skinMat));
      } else {
        const palm = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.028, 0.085), skinMat);
        attach(hand, palm, W(hand).add(new THREE.Vector3(0.045 * s, 0, 0)));
      }
      for (const f of ['Thumb', 'Index', 'Middle', 'Ring', 'Little']) {
        const r = f === 'Thumb' ? 0.0115 : 0.009;
        const j = [0, 1, 2, 'Tip'].map((i) => fingerName(side, f, i, n));
        for (let i = 0; i < 3; i++) seg(j[i], W(j[i]), W(j[i + 1]), r * (1 - 0.04 * i), skinMat, r * (0.96 - 0.04 * i));
        if (HI) for (let i = 1; i < 3; i++) blob(j[i], W(j[i]), [r * 1.04, r * 1.04, r * 1.04], skinMat); // knuckles
      }
    }
  }

  // ---------------------------------------------------------------- chest details
  if (o.nipples && MESH) {
    // The areola is painted on the skin, the nipple sits on it. Its place: the
    // furthest point of the chest towards front, a little out and down (where
    // a breast or a pec points), which puts nipples ~20 cm apart.
    const P = shape.pos, cy = shape.joints.chest.y;
    const D = new THREE.Vector3(0.35, -0.12, 1).normalize();
    for (const s of [1, -1]) {
      let best = -1, bv = -1e9;
      for (let i = 0; i < P.length / 3; i++) {
        const x = P[i * 3] * s, y = P[i * 3 + 1], z = P[i * 3 + 2];
        if (x < 0.04 || x > 0.15 || y < cy - 0.12 || y > cy + 0.03 || z < 0) continue;
        const v = x * D.x + (y - cy) * D.y + z * D.z;
        if (v > bv) { bv = v; best = i; }
      }
      const hit = meshSurf([P[best * 3], P[best * 3 + 1] - 0.003 * br, P[best * 3 + 2] - 0.05], [s * 0.3, -0.1, 1]);
      const c = hit.point, n = hit.normal;
      const ar = 0.012 + 0.009 * br, nr = 0.0034 + 0.0014 * br;
      skinPatch(c, ar * 1.6, (q) => { const d = q.distanceTo(c) / ar; return d < 0.8 ? 1 : d > 1.15 ? 0 : 1 - (d - 0.8) / 0.35; }, darkMat.color);
      // The nipple: a rounded bud standing on the areola.
      const prof = [[0.001, -0.002], [1.05, -0.0015], [1.0, 0.25], [0.85, 0.6], [0.5, 0.9], [0.001, 1]]
        .map(([x, y]) => new THREE.Vector2(x * nr, y * nr * 1.1 + (y < 0 ? y : 0)));
      const nip = new THREE.Mesh(new THREE.LatheGeometry(prof, 18), darkMat);
      nip.quaternion.setFromUnitVectors(Y, n);
      attach('chest', nip, c.clone().addScaledVector(n, -0.0006));
    }
  } else if (o.nipples) {
    for (const s of [1, -1]) {
      const c = br > 0.02 ? breastC(s) : [0, 1.265, 0];
      c[0] = nippleX(s);
      if (br > 0.02) c[1] -= 0.004;
      const p = surfacePoint(bodySDF, [c[0], c[1], 0], [0, 0, 1]);
      // Face along the skin's normal: away from the midline they point outward.
      const e = 0.002;
      const n = new THREE.Vector3(
        bodySDF(p.x + e, p.y, p.z) - bodySDF(p.x - e, p.y, p.z),
        bodySDF(p.x, p.y + e, p.z) - bodySDF(p.x, p.y - e, p.z),
        bodySDF(p.x, p.y, p.z + e) - bodySDF(p.x, p.y, p.z - e)).normalize();
      const ar = 0.012 + 0.01 * br;
      const nr = 0.0042 + 0.002 * br;
      const areola = blob('chest', p.clone().addScaledVector(n, -0.0025), [ar, ar, 0.004], darkMat);
      const nip = blob('chest', p.clone().addScaledVector(n, 0.0015), [nr, nr, nr], darkMat);
      for (const m of [areola, nip]) m.quaternion.premultiply(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n));
    }
  }

  // ---------------------------------------------------------------- genitals
  // A flat patch of hair on the skin of the mound (lying along it on the sculpted body).
  const pubic = (y, r) => {
    if (!MESH) return blob('hips', surfAt([0, y, 0], [0, 0, 1]).add(new THREE.Vector3(0, 0, -0.005)), r, hairMat);
    // A soft inverted triangle on the mound: the top edge dips at the sides,
    // the sides curve in, every edge thins out over 1.5-2 cm.
    const top = y + r[1] * 0.9, bot = y - r[1] * 1.7, w0 = r[0] * 1.05;
    const sm = (t) => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };
    const cover = (q) => {
      if (q.z < 0.02) return 0;
      const xr = Math.abs(q.x) / w0;
      const topY = top - 0.35 * r[1] * xr * xr;
      const v = (topY - q.y) / (topY - bot);
      if (v < -0.6 || v > 1.3) return 0;
      const half = w0 * (1 - 0.82 * Math.pow(Math.max(0, v), 1.25)) + 0.003;
      const side = sm((half - Math.abs(q.x)) / 0.016 + 0.5);
      const upper = sm(v / 0.3 + 0.35);
      const lower = sm((1.1 - v) / 0.35);
      return 0.85 * side * upper * lower;
    };
    return skinPatch([0, y - r[1] * 0.3, meshSurf([0, y, 0], [0, 0, 1]).point.z], r[0] * 2.4, cover, hairMat.color,
      { lift: (c) => 0.0012 * c, rough: 0.95 });
  };
  const extraKeys = [];
  if (o.genitals === 'male') {
    const g = o.gSize;
    const hipsW = W('hips');
    const base = surfAt([0, gy(0.885), 0], [0, 0, 1]);
    base.z -= 0.006;
    const erect = !!o.erect;
    const L = erect ? 0.12 + 0.07 * g : 0.07 + 0.035 * g;
    const r = erect ? 0.015 + 0.006 * g : 0.0135 + 0.004 * g;
    // Flaccid: out of the mound a little forward, then hanging in front of the scrotum.
    const d1 = new THREE.Vector3(0, erect ? 0.32 : -0.9, erect ? 1 : 0.46).normalize();
    const d2 = new THREE.Vector3(0, erect ? 0.45 : -1, erect ? 1 : 0.13).normalize();
    mk('penis0', 'hips', ...base.clone().sub(hipsW).toArray());
    mk('penis1', 'penis0', ...d1.clone().multiplyScalar(L * (erect ? 0.5 : 0.35)).toArray());
    mk('penisTip', 'penis1', ...d2.clone().multiplyScalar(L * (erect ? 0.5 : 0.65)).toArray());
    update();
    const gl = r * (erect ? 2.3 : 1.9);
    const glansBase = W('penisTip').addScaledVector(d2, -gl);
    if (MESH) {
      // One shaft from inside the body (no seam at the root) to under the glans.
      tube(['penis0', 'penis0', 'penis1', 'penisTip'], [r * 0.7, r * 1.12, r * 1.02, r * 0.96], skinMat,
        { pts: [W('penis0').add(new THREE.Vector3(0, 0.012, -0.045)), W('penis0').add(new THREE.Vector3(0, 0.002, -0.008)), W('penis1'), glansBase.clone().addScaledVector(d2, r * 0.5)] });
    } else {
      seg('penis0', W('penis0').addScaledVector(d1, -0.01), W('penis1'), r * 1.08, skinMat, r);
      seg('penis1', W('penis1'), glansBase.clone().addScaledVector(d2, r * 0.4), r, skinMat, r * 0.97);
    }
    const k = erect ? 1 : 0.93;
    const prof = [[0.92, 0], [1.08, 0.12], [1.1, 0.25], [1.0, 0.45], [0.8, 0.7], [0.45, 0.92], [0.001, 1]]
      .map(([x, y]) => new THREE.Vector2(x * r * k, y * gl));
    const glans = new THREE.Mesh(new THREE.LatheGeometry(prof, HI || MESH ? 40 : 20), darkMat);
    glans.quaternion.setFromUnitVectors(Y, d2);
    attach('penis1', glans, glansBase);
    const ss = 0.85 + 0.35 * g;
    if (MESH) {
      // Scrotum: one soft pear, its neck inside the body, behind the shaft.
      const h = (0.07 + (erect ? 0 : 0.008)) * ss;
      const prof2 = [[0.001, 0], [0.45, 0.012], [0.78, 0.07], [0.96, 0.18], [1.0, 0.3], [0.93, 0.47], [0.76, 0.66], [0.56, 0.84], [0.4, 1]]
        .map(([x, y]) => new THREE.Vector2(x * 0.028 * ss, y * h));
      const sg = new THREE.LatheGeometry(prof2, 40);
      sg.scale(1.15, 1, 0.92);
      // A shallow seam down the middle, so it reads as two sides of one sac.
      const pa = sg.attributes.position;
      for (let i = 0; i < pa.count; i++) {
        const x = pa.getX(i), y = pa.getY(i), z = pa.getZ(i);
        const ax = Math.abs(x) / (0.028 * ss * 1.15);
        if (y < h * 0.8) pa.setXYZ(i, x, y, z * (1 - 0.1 * Math.exp(-ax * ax * 40) * (z > 0 ? 1 : 0.4)));
      }
      sg.computeVertexNormals();
      const sc = new THREE.Mesh(sg, skinMat);
      sc.rotation.x = -0.18;
      attach('hips', sc, base.clone().add(new THREE.Vector3(0, -h - 0.004, -0.028)));
    } else {
      const sc = base.clone().add(new THREE.Vector3(0, -0.038 - (erect ? 0 : 0.008) - 0.01 * g, -0.016));
      blob('hips', sc.clone().add(new THREE.Vector3(0, 0.008, 0)), [0.034 * ss, 0.03 * ss, 0.024 * ss], skinMat);
      for (const s of [1, -1]) blob('hips', sc.clone().add(new THREE.Vector3(s * 0.016 * ss, 0, 0)), [0.02 * ss, 0.026 * ss, 0.021 * ss], skinMat);
    }
    if (o.pubic) pubic(base.y + 0.03, [0.05, 0.03, 0.009]);
    extraKeys.push(['penis0', 'penis1'], ['penis1', 'penisTip']);
  } else if (o.genitals === 'female') {
    const g = o.gSize;
    const top = surfAt([0, gy(0.868), 0], [0, 0, 1]);
    const bot = surfAt([0, gy(0.84), -0.01], [0, 0, 1]);
    const lr = 0.0085 * (0.8 + 0.4 * g);
    if (MESH) {
      // The sculpted body has the mound; the cleft is painted along the skin
      // from the mound round under the crotch.
      const ctr = new THREE.Vector3(0, top.y - 0.035, top.z - 0.07);
      const arc = (x) => {
        const pts = [];
        for (let i = 0; i <= 5; i++) {
          const a = THREE.MathUtils.degToRad(-4 + i * 12);
          const d = new THREE.Vector3(0, -Math.sin(a), Math.cos(a));
          pts.push(meshSurf([x, ctr.y, ctr.z], d.toArray()).point.addScaledVector(d, -0.004));
        }
        return pts;
      };
      const cleft = arc(0).map((q) => q.addScaledVector(new THREE.Vector3(0, 0, 1), 0.004));
      skinPatch(cleft[3], 0.06, (q) => {
        let d = 1e9;
        for (let i = 0; i < cleft.length - 1; i++) d = Math.min(d, new THREE.Line3(cleft[i], cleft[i + 1]).closestPointToPoint(q, true, new THREE.Vector3()).distanceTo(q));
        return 0.85 * Math.max(0, Math.min(1, (0.0035 - d) / 0.003)) * (q.y < cleft[0].y + 0.002 ? 1 : 0);
      }, darkMat.color);
    } else {
      for (const s of [1, -1]) {
        seg('hips', top.clone().add(new THREE.Vector3(s * 0.0075, 0, -0.005)), bot.clone().add(new THREE.Vector3(s * 0.0075, 0.004, -0.007)), lr, skinMat);
      }
      blob('hips', top.clone().add(new THREE.Vector3(0, 0.006, -0.002)), [0.006, 0.009, 0.005], skinMat);
    }
    if (o.pubic) pubic(top.y + 0.025, [0.045, 0.028, 0.009]);
  }

  // ---------------------------------------------------------------- hair
  // Hair and beards are shaped for the SDF head: on the sculpted head every
  // point keeps its height above the skin, measured along rays from the skull's
  // centre (old skull radius -> new skull radius per direction).
  const fitHead = MESH ? headFit(prims.filter((p) => p.bone === 'head' && !p.sub), shape, W('head')) : null;
  if (fitHead) {
    for (const n of ['ponytail0', 'leftTwintail0', 'rightTwintail0']) if (b[n]) b[n].position.copy(fitHead.point(b[n].position));
    update();
  }
  if (o.hair !== 'none') {
    const hairFn = hairSDF(o.hair, o.bangs);
    const hairGeo = meshField(fieldFromFn(hairFn, [-0.17, -0.48, -0.19], [0.17, 0.3, 0.17], Q.hair));
    if (HI) refineToSurface(hairGeo, hairFn);
    fitHead?.geometry(hairGeo);
    b.head.add(new THREE.Mesh(hairGeo, hairMat));
    if (o.hair === 'ponytail') {
      const j = ['ponytail0', 'ponytail1', 'ponytail2', 'ponytailTip'];
      blob('ponytail0', W('ponytail0'), [0.022, 0.022, 0.016], darkMat);
      tube(j, [0.022, 0.034, 0.024, 0.004], hairMat);
      extraKeys.push(['ponytail0', 'ponytail1'], ['ponytail1', 'ponytail2'], ['ponytail2', 'ponytailTip']);
    }
    if (o.hair === 'twintails') {
      for (const side of ['left', 'right']) {
        const j = [0, 1, 2, 'Tip'].map((i) => side + 'Twintail' + i);
        blob(j[0], W(j[0]), [0.018, 0.018, 0.018], darkMat);
        tube(j, [0.019, 0.028, 0.019, 0.003], hairMat);
        for (let i = 0; i < 3; i++) extraKeys.push([j[i], j[i + 1]]);
      }
    }
  }

  if (o.beard && o.beard !== 'none') {
    const beardFn = beardSDF(o.beard);
    const beardGeo = meshField(fieldFromFn(beardFn, [-0.1, -0.04, -0.03], [0.1, 0.12, 0.13], Q.hair * (MESH ? 0.45 : 0.6)));
    if (HI) refineToSurface(beardGeo, beardFn);
    if (MESH) fitBeard(beardGeo, prims.filter((p) => p.bone === 'head' && !p.sub), shape, W('head'));
    b.head.add(new THREE.Mesh(beardGeo, hairMat));
  }

  // ---------------------------------------------------------------- wings
  if (o.wings !== 'none') {
    for (const [side, s] of [['left', 1], ['right', -1]]) {
      const j = [0, 1, 2, 'Tip'].map((i) => side + 'Wing' + i);
      // Root on the shoulder blade, sunk a little into the back.
      if (MESH) {
        const c = W('chest');
        const hit = meshSurf([s * 0.075, c.y + 0.1, 0], [0, 0, -1]).point;
        b[j[0]].position.copy(b.chest.worldToLocal(hit.add(new THREE.Vector3(0, 0, 0.012))));
        update();
      }
      const mat = o.wings === 'bat' ? membraneMat : featherMat;
      const W0 = W(j[0]);
      tube(j, [0.026, 0.02, 0.014, 0.006], mat, { pts: [W0.clone().add(new THREE.Vector3(-s * 0.02, 0, 0.02)), W(j[1]), W(j[2]), W(j[3])] });
      if (o.wings === 'feathered') buildFeathers(side, s, j, W, attach, featherMat);
      else buildMembrane(side, s, j, b, W, tube, root, membraneMat, MESH ? meshSurf : null);
      for (let i = 0; i < 3; i++) extraKeys.push([j[i], j[i + 1]]);
    }
  }

  // ---------------------------------------------------------------- tail
  if (o.tail) {
    const j = ['tail0', 'tail1', 'tail2', 'tail3', 'tail4', 'tailTip'];
    if (MESH) { // from the sacrum, just under the skin
      const hit = meshSurf([0, W('hips').y - 0.03, 0], [0, 0, -1]).point;
      b.tail0.position.copy(b.hips.worldToLocal(hit.add(new THREE.Vector3(0, 0, 0.012))));
      update();
    }
    const P = j.map((n) => W(n));
    P[0] = P[0].clone().add(new THREE.Vector3(0, 0.01, 0.025)); // start inside the body
    tube(j, [0.034, 0.03, 0.024, 0.018, 0.012, 0.005], skinMat, { pts: P });
    for (let i = 0; i < 5; i++) extraKeys.push([j[i], j[i + 1]]);
  }

  // ---------------------------------------------------------------- mapping
  const bones = { hips: b.hips, spine0: b.spine, spine1: b.chest, neck: b.neck, head: b.head };
  const fingers = { left: {}, right: {} };
  const tips = { left: {}, right: {} };
  const extras = [];
  const extraDefaults = {};
  for (const side of ['left', 'right']) {
    const s = side === 'left' ? 1 : -1;
    for (const k of ['Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot', 'Toes']) bones[side + k] = b[side + k];
    for (const f of ['Thumb', 'Index', 'Middle', 'Ring', 'Little']) {
      fingers[side][f] = [0, 1, 2].map((i) => b[side + f + i]);
      tips[side][f] = b[side + f + 'Tip'];
    }
    for (let n = 2; n <= pairs; n++) {
      const U = armName(side, 'UpperArm', n), L = armName(side, 'LowerArm', n), H = armName(side, 'Hand', n);
      extras.push({ key: U, bone: b[U], child: b[L] }, { key: L, bone: b[L], child: b[H] }, { key: H, bone: b[H], child: b[fingerName(side, 'Middle', 0, n)] });
      extraDefaults[U] = [s * (0.4 + 0.12 * n), -0.85, 0.1 + 0.08 * n];
      extraDefaults[L] = [s * 0.2, -0.75, 0.55];
    }
  }
  for (const [k, c] of extraKeys) extras.push({ key: k, bone: b[k], child: b[c] });
  return { root, mapping: { bones, fingers, tips, extras, extraDefaults } };
}

// A beard keeps its height in front of the skin: placed by the head fit, then
// moved along z so its gap to the new face (front depth) is what it had on the old.
function fitBeard(geo, headPrims, shape, headPos) {
  const a = geo.attributes.position;
  const raw = a.array.slice();
  const fit = headFit(headPrims, shape, headPos, 0.06);
  fit.geometry(geo);
  const newZ = frontDepth(shape, headPos);
  // Line the nose up: the new face's nose tip (frontmost point of the middle
  // column) against where the fit put the old one, fading out to the chin.
  let noseY = 0.07, best = -1;
  for (let y = 0.03; y <= 0.12; y += 0.002) { const z = newZ(0, y); if (z > best) { best = z; noseY = y; } }
  const nose = fit.point(new THREE.Vector3(0, 0.069, 0.117)), chin = fit.point(new THREE.Vector3(0, -0.005, 0.08));
  for (let i = 0; i < a.count; i++) {
    const t = THREE.MathUtils.clamp((a.getY(i) - chin.y) / (nose.y - chin.y), 0, 1.5);
    a.setY(i, a.getY(i) + (noseY - nose.y) * t);
  }
  geo.computeVertexNormals();
  const sdf = fastSDF(headPrims, []);
  const OLD_HEAD = 1.52;
  const oldZ = (x, y) => {
    let z = 0.2;
    for (; z > -0.05; z -= 0.002) if (sdf(x, y + OLD_HEAD, z) < 0) break;
    return z > -0.05 ? z : NaN;
  };
  // Only surfaces facing forward follow the face's depth; sides keep the head fit.
  const nrm = geo.attributes.normal;
  const z = new Float32Array(a.count);
  for (let i = 0; i < a.count; i++) {
    z[i] = a.getZ(i);
    const zo = oldZ(raw[i * 3], raw[i * 3 + 1]);
    const zn = newZ(a.getX(i), a.getY(i));
    if (Number.isNaN(zo) || Number.isNaN(zn)) continue;
    const want = zn + Math.max(0.001, raw[i * 3 + 2] - zo);
    const k = THREE.MathUtils.smoothstep(nrm.getZ(i), 0.35, 0.8);
    z[i] += k * THREE.MathUtils.clamp(want - z[i], -0.025, 0.025);
  }
  for (let i = 0; i < a.count; i++) a.setZ(i, z[i]);
  a.needsUpdate = true;
  geo.computeVertexNormals();
}

// Maps points made around the SDF head (head-local, head bone at y 1.52) onto
// the sculpted head: a point at radius r in direction u from the old skull
// centre goes to radius r + (newRadius(u) - oldRadius(u)) from the new centre.
function headFit(headPrims, shape, headPos, low = 0) {
  const NT = 48, NP = 96;
  const OLD_HEAD = 1.52;
  const sdf = fastSDF(headPrims, []);
  const oc = new THREE.Vector3(0, 1.62 - low, 0.012);
  const { asset, pos } = shape;
  const hi = asset.bones.indexOf('head');
  const pts = [];
  const box = new THREE.Box3();
  for (let i = 0; i < asset.vertices; i++) {
    let w = 0;
    for (let j = 0; j < 4; j++) if (asset.skinIndex[i * 4 + j] === hi) w += asset.skinWeight[i * 4 + j];
    if (w < 128) continue;
    const v = new THREE.Vector3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
    pts.push(v);
    box.expandByPoint(v);
  }
  // Centre of the cranium: middle of the head box, a little above its middle.
  const nc = box.getCenter(new THREE.Vector3());
  nc.y += 0.18 * (box.max.y - box.min.y) * 0.5 - low;
  const bin = (d) => {
    const t = Math.min(NT - 1, Math.floor((Math.acos(THREE.MathUtils.clamp(d.y, -1, 1)) / Math.PI) * NT));
    const p = Math.floor(((Math.atan2(d.z, d.x) + Math.PI) / (2 * Math.PI)) * NP) % NP;
    return t * NP + p;
  };
  const rNew = new Float32Array(NT * NP).fill(-1);
  const d = new THREE.Vector3();
  for (const v of pts) {
    d.subVectors(v, nc);
    const r = d.length();
    const k = bin(d.divideScalar(r));
    if (r > rNew[k]) rNew[k] = r;
  }
  const rOld = new Float32Array(NT * NP);
  const q = new THREE.Vector3();
  for (let t = 0; t < NT; t++) {
    for (let p = 0; p < NP; p++) {
      const th = ((t + 0.5) / NT) * Math.PI, ph = ((p + 0.5) / NP) * 2 * Math.PI - Math.PI;
      d.set(Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph));
      let a = 0, c = 0.3;
      for (let s = 0.004; s < 0.3; s += 0.004) {
        q.copy(oc).addScaledVector(d, s);
        if (sdf(q.x, q.y, q.z) > 0) { c = s; break; }
        a = s;
      }
      for (let i = 0; i < 12; i++) {
        const m = (a + c) / 2;
        q.copy(oc).addScaledVector(d, m);
        if (sdf(q.x, q.y, q.z) > 0) c = m; else a = m;
      }
      rOld[t * NP + p] = (a + c) / 2;
    }
  }
  // Fill directions with no head vertex from their neighbours, then smooth.
  let delta = new Float32Array(NT * NP).fill(NaN);
  for (let k = 0; k < delta.length; k++) if (rNew[k] > 0) delta[k] = rNew[k] - rOld[k];
  const nb = (k) => {
    const t = Math.floor(k / NP), p = k % NP;
    return [[t, p - 1], [t, p + 1], [t - 1, p], [t + 1, p]].filter(([a]) => a >= 0 && a < NT).map(([a, b]) => a * NP + ((b + NP) % NP));
  };
  for (let pass = 0; pass < 200 && delta.some(Number.isNaN); pass++) {
    const next = delta.slice();
    for (let k = 0; k < delta.length; k++) {
      if (!Number.isNaN(delta[k])) continue;
      const v = nb(k).map((j) => delta[j]).filter((x) => !Number.isNaN(x));
      if (v.length) next[k] = v.reduce((x, y) => x + y) / v.length;
    }
    delta = next;
  }
  for (let pass = 0; pass < 4; pass++) {
    const next = delta.slice();
    for (let k = 0; k < delta.length; k++) next[k] = (2 * delta[k] + nb(k).reduce((x, j) => x + delta[j], 0)) / (2 + nb(k).length);
    delta = next;
  }
  const point = (local) => {
    q.set(local.x, local.y + OLD_HEAD, local.z);
    d.subVectors(q, oc);
    const r = d.length() || 1e-6;
    d.divideScalar(r);
    // Hair hugging the old skull gets a few mm more so the new one never shows through.
    const k = bin(d), lift = 0.006 * THREE.MathUtils.clamp(1 - (r - rOld[k]) / 0.03, 0, 1);
    return nc.clone().addScaledVector(d, r + delta[k] + lift).sub(headPos);
  };
  const geometry = (geo) => {
    const a = geo.attributes.position, v = new THREE.Vector3();
    for (let i = 0; i < a.count; i++) {
      const m = point(v.fromBufferAttribute(a, i));
      a.setXYZ(i, m.x, m.y, m.z);
    }
    a.needsUpdate = true;
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
  };
  return { point, geometry };
}

// Weight each vertex to the bone owning its nearest primitive, blended with
// primitives of that bone's parent/children only (so thighs never pull each other).
// Skin weights. Each vertex is seeded with the bone of the nearest primitive
// (which limb / body part it belongs to); the blend with the parent and child
// bones then follows planes placed at the real joints, each with its own
// falloff (wide at hips and shoulders, tight at wrists and toes), and a few
// smoothing passes over the mesh remove seams between seeds.
const SKIN_JOINTS = {
  spine: { w: 0.06 }, chest: { w: 0.06 }, neck: { w: 0.035, off: 0.01 }, head: { w: 0.03, n: [0, 1, 0.6] },
  Shoulder: { w: 0.05, off: 0.06 }, UpperArm: { w: 0.045, off: -0.02 }, LowerArm: { w: 0.035 }, Hand: { w: 0.02, off: -0.012 },
  UpperLeg: { w: 0.07, n: [0.55, -0.81, 0.18], off: 0.02 }, LowerLeg: { w: 0.045 }, Foot: { w: 0.03, n: [0, -1, 0] }, Toes: { w: 0.02, n: [0, 0, 1] },
};
const jointPart = (name) => name.replace(/^(left|right)/, '').replace(/\d+$/, '');

function skinByPrims(geo, prims, b, smoothPasses = 3) {
  const names = [...new Set(prims.map((p) => p.bone))];
  // Hands have no body primitives, but the wrist should follow them.
  for (const n of [...names]) {
    const m = n.match(/^(left|right)LowerArm(\d*)$/);
    const hand = m && m[1] + 'Hand' + m[2];
    if (hand && b[hand] && !names.includes(hand)) names.push(hand);
  }
  const index = Object.fromEntries(names.map((n, i) => [n, i]));
  const nb = names.length;
  const V = (o) => o.getWorldPosition(new THREE.Vector3());
  const info = names.map((n) => {
    const bone = b[n];
    const kids = bone.children.filter((c) => c.isBone);
    const main = kids.find((c) => /^(spine|neck|chest|head)$/.test(c.name)) ||
      kids.find((c) => c.name === n.replace('LowerArm', 'Hand') || /(LowerArm|LowerLeg|Foot|Toes|ToesTip|headTop|UpperArm)\d*$/.test(c.name)) ||
      kids.find((c) => /Middle0/.test(c.name)) || kids[0];
    const J = V(bone);
    const dir = main ? V(main).sub(J).normalize() : new THREE.Vector3(0, 1, 0);
    return { bone, J, dir, parent: bone.parent && index[bone.parent.name] !== undefined ? index[bone.parent.name] : -1 };
  });
  const children = names.map(() => []);
  info.forEach((it, i) => { if (it.parent >= 0) children[it.parent].push(i); });
  // Joint plane of each bone against its parent.
  for (const [i, it] of info.entries()) {
    const cfg = SKIN_JOINTS[jointPart(names[i])] || { w: 0.04 };
    const side = names[i].startsWith('right') ? -1 : 1;
    let n;
    if (cfg.n) n = new THREE.Vector3(cfg.n[0] * side, cfg.n[1], cfg.n[2]);
    else if (it.parent >= 0 && children[it.parent].length === 1) n = info[it.parent].dir.clone().add(it.dir);
    else n = it.dir.clone();
    if (n.lengthSq() < 1e-8) n = it.dir.clone();
    n.normalize();
    it.n = n;
    it.w = cfg.w;
    it.o = it.J.clone().addScaledVector(it.dir, cfg.off || 0);
  }
  const sigma = (i, x, y, z) => {
    const it = info[i];
    const s = (x - it.o.x) * it.n.x + (y - it.o.y) * it.n.y + (z - it.o.z) * it.n.z;
    const t = Math.min(1, Math.max(0, (s + it.w) / (2 * it.w)));
    return t * t * (3 - 2 * t);
  };
  const primBone = prims.map((p) => index[p.bone]);
  const pos = geo.attributes.position;
  const N = pos.count;
  const Wt = new Float32Array(N * nb);
  const near = new Float32Array(nb);
  const PROX = 0.05;
  for (let v = 0; v < N; v++) {
    const x = pos.getX(v), y = pos.getY(v), z = pos.getZ(v);
    near.fill(Infinity);
    let dmin = Infinity, k = 0;
    for (let p = 0; p < prims.length; p++) {
      const d = primDist(prims[p], x, y, z);
      const bi = primBone[p];
      if (d < near[bi]) near[bi] = d;
      if (d < dmin) { dmin = d; k = bi; }
    }
    const row = v * nb;
    let rest = 1;
    for (const c of children[k]) {
      const prox = Number.isFinite(near[c]) ? Math.min(1, Math.max(0, 1 - (near[c] - dmin) / PROX)) : 1;
      const a = sigma(c, x, y, z) * prox;
      if (a <= 0) continue;
      Wt[row + c] += a * rest;
      rest *= 1 - a;
    }
    const p = info[k].parent;
    const own = p >= 0 ? sigma(k, x, y, z) : 1;
    Wt[row + k] += rest * own;
    if (p >= 0) Wt[row + p] += rest * (1 - own);
  }
  // Smooth over the mesh (vertex neighbours from the triangles).
  if (geo.index && smoothPasses > 0) {
    const idx = geo.index.array;
    const deg = new Uint32Array(N + 1);
    for (let t = 0; t < idx.length; t += 3) for (let e = 0; e < 3; e++) { deg[idx[t + e]] += 2; }
    const start = new Uint32Array(N + 1);
    for (let v = 0; v < N; v++) start[v + 1] = start[v] + deg[v];
    const nbr = new Uint32Array(start[N]);
    const fill = start.slice(0, N);
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], c = idx[t + 1], d = idx[t + 2];
      nbr[fill[a]++] = c; nbr[fill[a]++] = d;
      nbr[fill[c]++] = a; nbr[fill[c]++] = d;
      nbr[fill[d]++] = a; nbr[fill[d]++] = c;
    }
    let src = Wt, dst = new Float32Array(N * nb);
    for (let pass = 0; pass < smoothPasses; pass++) {
      for (let v = 0; v < N; v++) {
        const s0 = start[v], s1 = start[v + 1], row = v * nb;
        const cnt = s1 - s0;
        for (let j = 0; j < nb; j++) {
          let acc = 0;
          for (let q = s0; q < s1; q++) acc += src[nbr[q] * nb + j];
          dst[row + j] = cnt ? 0.5 * src[row + j] + 0.5 * acc / cnt : src[row + j];
        }
      }
      [src, dst] = [dst, src];
    }
    if (src !== Wt) Wt.set(src);
  }
  const si = new Uint16Array(N * 4), sw = new Float32Array(N * 4);
  const top = [0, 0, 0, 0], tw = [0, 0, 0, 0];
  for (let v = 0; v < N; v++) {
    const row = v * nb;
    top.fill(0); tw.fill(0);
    for (let j = 0; j < nb; j++) {
      const w = Wt[row + j];
      if (w <= tw[3]) continue;
      let q = 3;
      while (q > 0 && w > tw[q - 1]) { tw[q] = tw[q - 1]; top[q] = top[q - 1]; q--; }
      tw[q] = w; top[q] = j;
    }
    const sum = tw[0] + tw[1] + tw[2] + tw[3] || 1;
    for (let q = 0; q < 4; q++) { si[v * 4 + q] = top[q]; sw[v * 4 + q] = tw[q] / sum; }
  }
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  return names.map((n) => b[n]);
}

// Hair volumes in head-bone space (head bone origin at the base of the skull).
function hairSDF(style, bangs) {
  const hc = [0, 0.105, 0.008];
  // Hairline: the face is cut out below a line that recedes at the temples.
  const hairline = (x) => hc[1] + 0.035 + 3 * x * x;
  const face = (x, y, z) => Math.max(sdBox(x, y, z, [0, hc[1] - 0.08, hc[2] + 0.09], [0.072, 0.115, 0.09]), y - hairline(x));
  const below = (y, z, y0, slope) => y0 + slope * (z - hc[2]) - y; // > 0 below the cut line
  const cap = (x, y, z, s) => sdEllipsoid(x, y, z, [0, hc[1] + 0.01, hc[2] - 0.006], [0.088 * s, 0.114 * s, 0.104 * s]);
  // Close-cropped layer t metres over the scalp, thinning out towards the
  // forehead hairline instead of ending in a step.
  const shell = (x, y, z, t) => {
    if (t > 0.005 && z > 0.02) t *= Math.min(1, Math.max(0.5, (y - hairline(x)) / 0.025));
    return sdEllipsoid(x, y, z, [0, hc[1] + 0.002, hc[2] - 0.003], [0.079 + t, 0.104 + t, 0.095 + t]);
  };
  const ears = (x, y, z) => Math.min(...[1, -1].map((s) => sdEllipsoid(x, y, z, [s * 0.082, 0.09, -0.004], [0.02, 0.03, 0.025])));
  const spikes = style === 'spiky' ? spikeCones(hc) : null;
  return (x, y, z) => {
    let d;
    switch (style) {
      case 'bob': case 'long':
        d = smin(cap(x, y, z, 1.06), sdEllipsoid(x, y, z, [0, hc[1] - 0.04, hc[2] - 0.012], [0.1, 0.12, 0.11]), 0.03);
        if (style === 'long') {
          d = smin(d, sdEllipsoid(x, y, z, [0, hc[1] - 0.27, -0.085], [0.11, 0.26, 0.045]), 0.04);
          for (const s of [1, -1]) d = smin(d, sdEllipsoid(x, y, z, [s * 0.085, hc[1] - 0.13, -0.005], [0.03, 0.13, 0.045]), 0.03);
          d = Math.max(d, below(y, z, hc[1] - 0.53, 0));
        } else d = Math.max(d, below(y, z, hc[1] - 0.115, 0.15));
        break;
      case 'buzz':
        d = Math.max(shell(x, y, z, 0.004), below(y, z, hc[1] - 0.035, 0.45), -ears(x, y, z));
        break;
      case 'crew':
        d = smin(shell(x, y, z, 0.005), sdEllipsoid(x, y, z, [0, hc[1] + 0.058, hc[2] + 0.012], [0.068, 0.05, 0.088]), 0.012);
        d = Math.max(d, below(y, z, hc[1] - 0.035, 0.45), -ears(x, y, z));
        break;
      case 'sidepart':
        d = smin(shell(x, y, z, 0.011), sdEllipsoid(x, y, z, [-0.012, hc[1] + 0.068, hc[2] + 0.052], [0.074, 0.042, 0.052]), 0.02);
        d = Math.max(d, below(y, z, hc[1] - 0.042, 0.4), -ears(x, y, z));
        d = Math.max(d, -sdBox(x, y, z, [0.032, hc[1] + 0.115, hc[2] + 0.005], [0.0025, 0.03, 0.085])); // the parting
        break;
      case 'slicked':
        d = smin(shell(x, y, z, 0.009), sdEllipsoid(x, y, z, [0, hc[1] - 0.045, hc[2] - 0.06], [0.07, 0.06, 0.05]), 0.02);
        d = Math.max(d, below(y, z, hc[1] - 0.075, 0.6), -ears(x, y, z));
        break;
      case 'quiff': case 'pompadour': {
        const big = style === 'pompadour';
        d = smin(shell(x, y, z, 0.006), sdEllipsoid(x, y, z, [0, hc[1] + 0.07, hc[2] - (big ? 0.02 : 0)], [0.068, 0.048, big ? 0.095 : 0.085]), 0.015);
        d = smin(d, sdEllipsoid(x, y, z, [0, hc[1] + (big ? 0.108 : 0.095), hc[2] + 0.05], big ? [0.066, 0.058, 0.068] : [0.058, 0.045, 0.058]), 0.025);
        d = Math.max(d, below(y, z, hc[1] - 0.035, 0.45), -ears(x, y, z));
        break;
      }
      case 'undercut': {
        const top = Math.max(sdEllipsoid(x, y, z, [0, hc[1] + 0.03, hc[2] - 0.004], [0.084, 0.098, 0.104]), hc[1] + 0.035 - y);
        d = smin(shell(x, y, z, 0.003), top, 0.004);
        d = smin(d, sdEllipsoid(x, y, z, [0.018, hc[1] + 0.078, hc[2] + 0.055], [0.062, 0.03, 0.04]), 0.02); // swept fringe
        d = Math.max(d, below(y, z, hc[1] - 0.035, 0.45), -ears(x, y, z));
        break;
      }
      case 'spiky':
        d = shell(x, y, z, 0.008);
        for (const c of spikes) d = smin(d, primDist(c, x, y, z), 0.01);
        d = Math.max(d, below(y, z, hc[1] - 0.035, 0.45), -ears(x, y, z));
        break;
      case 'mohawk': {
        const crest = Math.max(sdEllipsoid(x, y, z, [0, hc[1] + 0.04, hc[2] - 0.012], [0.11, 0.155, 0.13]), Math.abs(x) - 0.02);
        d = smin(shell(x, y, z, 0.0015), crest, 0.012);
        d = Math.max(d, below(y, z, hc[1] - 0.03, 0.6), -ears(x, y, z));
        break;
      }
      case 'afro':
        d = smin(sdEllipsoid(x, y, z, [0, hc[1] + 0.035, hc[2] - 0.014], [0.132, 0.135, 0.135]), cap(x, y, z, 1.02), 0.02);
        d = Math.max(d, below(y, z, hc[1] - 0.075, 0.55));
        // A rounded opening for the face rather than the square cut below.
        d = Math.max(d, -sdEllipsoid(x, y, z, [0, hc[1] - 0.045, hc[2] + 0.125], [0.08, 0.105, 0.115]));
        break;
      case 'mullet':
        d = smin(cap(x, y, z, 1.0), sdEllipsoid(x, y, z, [0, hc[1] - 0.125, -0.07], [0.08, 0.125, 0.042]), 0.035);
        d = Math.max(d, below(y, z, hc[1] - 0.045, 0.4) - Math.max(0, -z - 0.02) * 6, below(y, z, hc[1] - 0.25, 0), -ears(x, y, z));
        break;
      case 'manbun':
        d = smin(shell(x, y, z, 0.007), sdEllipsoid(x, y, z, [0, hc[1] + 0.07, hc[2] - 0.098], [0.034, 0.032, 0.03]), 0.016);
        d = Math.max(d, below(y, z, hc[1] - 0.045, 0.45), -ears(x, y, z));
        break;
      default: // short, ponytail, bun, twintails
        d = cap(x, y, z, 1);
        d = Math.max(d, below(y, z, hc[1] - 0.045, style === 'ponytail' ? 0.6 : 0.4));
        if (style === 'bun') d = smin(d, sdEllipsoid(x, y, z, [0, hc[1] + 0.04, -0.105], [0.05, 0.045, 0.045]), 0.02);
    }
    if (style !== 'afro') d = Math.max(d, -face(x, y, z));
    if (bangs) {
      const bg = Math.max(sdEllipsoid(x, y, z, [0, hc[1] + 0.045, hc[2] + 0.083], [0.08, 0.04, 0.022]), below(y, z, hc[1] + 0.008, 0));
      d = smin(d, bg, 0.01);
    }
    return d;
  };
}

// Spikes radiating from the crown, as tapered cones.
function spikeCones(hc) {
  const out = [];
  const rings = [[0, 1], [20, 5], [38, 8], [56, 10], [74, 9]];
  for (const [deg, n] of rings) {
    for (let i = 0; i < n; i++) {
      const th = THREE.MathUtils.degToRad(deg), ph = (i / n) * Math.PI * 2 + deg * 0.05;
      const dir = new THREE.Vector3(Math.sin(th) * Math.sin(ph), Math.cos(th), Math.sin(th) * Math.cos(ph));
      if (dir.z > 0.55 && dir.y < 0.7) continue; // keep the forehead clear
      const base = new THREE.Vector3(hc[0] + dir.x * 0.076, hc[1] + dir.y * 0.1, hc[2] + dir.z * 0.09);
      const tip = base.clone().add(dir.clone().add(new THREE.Vector3(0, 0.3, -0.3)).normalize().multiplyScalar(0.06 - 0.015 * (deg / 74)));
      out.push(cone('head', base.toArray(), tip.toArray(), 0.016, 0.0035, 0));
    }
  }
  return out;
}

// Facial hair in head-bone space.
function beardSDF(style) {
  const mouth = (x, y, z) => sdEllipsoid(x, y, z, [0, 0.042, 0.1], [0.021, 0.0075, 0.03]);
  const mustache = (x, y, z) => Math.min(
    sdEllipsoid(x, y, z, [0, 0.0535, 0.103], [0.027, 0.0078, 0.012]),
    ...[1, -1].map((s) => sdEllipsoid(x, y, z, [s * 0.023, 0.046, 0.098], [0.0072, 0.0115, 0.01])));
  return (x, y, z) => {
    if (style === 'mustache') return mustache(x, y, z);
    if (style === 'goatee') return Math.max(smin(mustache(x, y, z), sdEllipsoid(x, y, z, [0, 0.022, 0.087], [0.021, 0.024, 0.017]), 0.008), -mouth(x, y, z));
    const full = style === 'full';
    let d = sdEllipsoid(x, y, z, [0, 0.04, 0.032], full ? [0.072, 0.067, 0.079] : [0.067, 0.061, 0.076]);
    d = smin(d, full ? sdEllipsoid(x, y, z, [0, 0.01, 0.083], [0.042, 0.032, 0.032]) : sdEllipsoid(x, y, z, [0, 0.014, 0.08], [0.03, 0.022, 0.022]), 0.015);
    d = Math.max(d, y - (0.068 + 0.4 * Math.max(0, 0.03 - z))); // cheek line, up to the sideburns
    d = Math.max(d, -0.012 - z); // front of the ears
    d = Math.max(d, -0.03 + 0.4 * (0.06 - z) - y); // under the chin
    d = smin(d, mustache(x, y, z), 0.006);
    return Math.max(d, -mouth(x, y, z));
  };
}

function buildFeathers(side, s, j, W, attach, mat) {
  const geo = new THREE.SphereGeometry(1, 10, 6);
  // [bone index, feather count, length start, length end]
  const rows = [[0, 7, 0.16, 0.24], [1, 11, 0.26, 0.34], [2, 13, 0.38, 0.5]];
  for (const [bi, count, l0, l1] of rows) {
    const A = W(j[bi]), B = W(j[bi + 1]);
    const u = B.clone().sub(A).normalize();
    for (let i = 0; i < count; i++) {
      const t = (i + 0.5) / count;
      const base = A.clone().lerp(B, t);
      // Trailing direction: the bone direction rotated toward -Y, fanning out at the tip.
      const fan = bi === 2 ? THREE.MathUtils.lerp(90, 15, t ** 1.4) : 90 - 6 * t;
      const dir = u.clone().applyAxisAngle(new THREE.Vector3(0, 0, 1), -s * THREE.MathUtils.degToRad(fan));
      dir.z -= 0.15;
      dir.normalize();
      const len = THREE.MathUtils.lerp(l0, l1, t);
      for (const [layer, scale, w] of [[0, 1, 0.042], [1, 0.62, 0.046], [2, 0.32, 0.05]]) {
        const m = new THREE.Mesh(geo, mat);
        m.scale.set(w, (len * scale) / 2, 0.006);
        m.quaternion.setFromUnitVectors(Y, dir);
        attach(j[bi], m, base.clone().addScaledVector(dir, (len * scale) / 2).add(new THREE.Vector3(0, 0, layer * 0.007 - 0.002 * (i % 2))));
      }
    }
  }
}

// Bat wing membrane: three panels (body to fifth finger, between the fingers),
// each a fine grid with a scalloped trailing edge and a little billow, skinned
// with weights blended across the panel so it stretches smoothly when posed.
function buildMembrane(side, s, j, b, W, tube, root, mat, surf) {
  const w2 = W(j[2]);
  const F = [[0.3, -0.03, 0.02], [0.22, -0.3, 0], [0.05, -0.42, -0.01]].map(([x, y, z]) => w2.clone().add(new THREE.Vector3(s * x, y, z)));
  // finger struts
  for (const f of F.slice(1)) {
    const g = tubeGeometry([w2, w2.clone().lerp(f, 0.5), f], [0.008, 0.006, 0.003]);
    const m = new THREE.Mesh(g, mat);
    b[j[2]].attach(m);
  }
  const W0 = W(j[0]), W1 = W(j[1]);
  const C = W('chest'), Sp = W('spine');
  let B1 = new THREE.Vector3(s * 0.09, C.y + 0.08, -0.09), B2 = new THREE.Vector3(s * 0.085, Sp.y - 0.02, -0.075);
  if (surf) {
    B1 = surf([s * 0.09, B1.y, 0], [0, 0, -1]).point.add(new THREE.Vector3(0, 0, 0.006));
    B2 = surf([s * 0.1, B2.y, 0], [0, 0, -1]).point.add(new THREE.Vector3(0, 0, 0.006));
  }
  const bones = ['chest', 'spine', j[0], j[1], j[2]];
  const one = (n) => bones.map((x) => (x === n ? 1 : 0));
  const mix = (a, c, t) => a.map((v, k) => v + (c[k] - v) * t);
  // A curve: points with bone weights, sampled by arc parameter.
  const curve = (pts) => (t) => {
    const n = pts.length - 1, f = Math.min(n - 1e-6, t * n), i = Math.floor(f), u = f - i;
    return [pts[i][0].clone().lerp(pts[i + 1][0], u), mix(pts[i][1], pts[i + 1][1], u)];
  };
  const panels = [
    [curve([[W0, one(j[0])], [B1, one('chest')], [B2, one('spine')]]), curve([[W0, one(j[0])], [W1, one(j[1])], [w2, one(j[2])], [F[2], one(j[2])]])],
    [curve([[w2, one(j[2])], [F[2], one(j[2])]]), curve([[w2, one(j[2])], [F[1], one(j[2])]])],
    [curve([[w2, one(j[2])], [F[1], one(j[2])]]), curve([[w2, one(j[2])], [F[0], one(j[2])]])],
  ];
  const NS = 14, NT = 16;
  const pos = [], sk = [], sw = [], idx = [];
  const back = new THREE.Vector3(0, 0, -1);
  for (const [c1, c2] of panels) {
    const base = pos.length / 3;
    for (let a = 0; a <= NT; a++) {
      const t = a / NT;
      const [p1, w1] = c1(t), [p2, wb] = c2(t);
      for (let k = 0; k <= NS; k++) {
        const u = k / NS;
        const p = p1.clone().lerp(p2, u);
        // scallop: the trailing edge (t near 1) curves in towards the wrist / body
        const sc = Math.sin(Math.PI * u) * t ** 3 * 0.28;
        p.lerp(p1.clone().lerp(p2, 0.5).lerp(w2, 0.35), sc);
        p.addScaledVector(back, Math.sin(Math.PI * u) * Math.sin(Math.PI * t) * 0.018); // billow
        pos.push(p.x, p.y, p.z);
        const wt = mix(w1, wb, u);
        const order = wt.map((v, i) => [v, i]).sort((x, y) => y[0] - x[0]).slice(0, 4);
        const sum = order.reduce((z, o) => z + o[0], 0) || 1;
        sk.push(...order.map((o) => o[1]));
        sw.push(...order.map((o) => o[0] / sum));
      }
    }
    for (let a = 0; a < NT; a++) {
      for (let k = 0; k < NS; k++) {
        const i0 = base + a * (NS + 1) + k, i1 = i0 + 1, i2 = i0 + NS + 1, i3 = i2 + 1;
        idx.push(i0, i2, i1, i1, i2, i3);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(sk, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const mesh = new THREE.SkinnedMesh(geo, mat);
  mesh.frustumCulled = false;
  root.add(mesh);
  root.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton(bones.map((n) => b[n])));
}

// Smooth tube through points (Catmull-Rom), radius per point, rounded tip and
// (optionally) start. skinIndex k = the segment's bone (point k to k+1), blended
// across each joint; skinWeight sums to 1.
export function tubeGeometry(P, radii, { startCap = true, radial = 20, perSeg = 10 } = {}) {
  const n = P.length;
  const curve = new THREE.CatmullRomCurve3(P, false, 'centripetal');
  const steps = (n - 1) * perSeg;
  const frames = curve.computeFrenetFrames(steps, false);
  const rad = (u) => { // u in [0, n-1], smooth between point radii
    const i = Math.min(n - 2, Math.floor(u)), f = u - i, t = f * f * (3 - 2 * f);
    return radii[i] + (radii[i + 1] - radii[i]) * t;
  };
  const pos = [], sk = [], sw = [], idx = [];
  const ring = (c, N, B, r, u) => {
    for (let k = 0; k < radial; k++) {
      const a = (k / radial) * Math.PI * 2;
      const v = N.clone().multiplyScalar(Math.cos(a) * r).addScaledVector(B, Math.sin(a) * r).add(c);
      pos.push(v.x, v.y, v.z);
      // bone weights
      let b0 = Math.min(n - 2, Math.floor(u)), w0 = 1, b1 = b0, w1 = 0;
      const kj = Math.round(u);
      if (kj >= 1 && kj <= n - 2 && Math.abs(u - kj) < 0.35) {
        const t = (u - kj) / 0.35, h = 0.5 + 0.5 * t * (1.5 - 0.5 * t * t);
        b0 = kj - 1; b1 = kj; w0 = 1 - h; w1 = h;
      }
      sk.push(b0, b1, 0, 0);
      sw.push(w0, w1, 0, 0);
    }
  };
  const rings = [];
  // start cap rings
  const T0 = frames.tangents[0], N0 = frames.normals[0], B0 = frames.binormals[0];
  if (startCap) {
    for (let c = 4; c >= 1; c--) {
      const a = (c / 5) * Math.PI / 2;
      ring(P[0].clone().addScaledVector(T0, -Math.sin(a) * radii[0]), N0, B0, Math.max(1e-4, Math.cos(a) * radii[0]), 0);
      rings.push(1);
    }
  }
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, u = t * (n - 1);
    ring(curve.getPointAt(t), frames.normals[i], frames.binormals[i], Math.max(1e-4, rad(u)), u);
    rings.push(1);
  }
  const Te = frames.tangents[steps], Ne = frames.normals[steps], Be = frames.binormals[steps];
  for (let c = 1; c <= 4; c++) {
    const a = (c / 5) * Math.PI / 2;
    ring(P[n - 1].clone().addScaledVector(Te, Math.sin(a) * radii[n - 1]), Ne, Be, Math.max(1e-4, Math.cos(a) * radii[n - 1]), n - 1);
    rings.push(1);
  }
  const R = rings.length;
  for (let r = 0; r < R - 1; r++) {
    for (let k = 0; k < radial; k++) {
      const a = r * radial + k, c = r * radial + ((k + 1) % radial), d = a + radial, e = c + radial;
      idx.push(a, d, c, c, d, e);
    }
  }
  // close both ends with a fan to the end points
  const tip = pos.length / 3;
  const te = P[n - 1].clone().addScaledVector(Te, radii[n - 1]);
  pos.push(te.x, te.y, te.z); sk.push(n - 2, 0, 0, 0); sw.push(1, 0, 0, 0);
  for (let k = 0; k < radial; k++) idx.push((R - 1) * radial + k, tip, (R - 1) * radial + ((k + 1) % radial));
  if (startCap) {
    const st = pos.length / 3;
    const ts = P[0].clone().addScaledVector(T0, -radii[0]);
    pos.push(ts.x, ts.y, ts.z); sk.push(0, 0, 0, 0); sw.push(1, 0, 0, 0);
    for (let k = 0; k < radial; k++) idx.push(k, (k + 1) % radial, st);
  }
  // Rings run N -> B (counter-clockwise about the tangent): flip every
  // triangle so the faces look outwards.
  for (let t = 0; t < idx.length; t += 3) { const x = idx[t + 1]; idx[t + 1] = idx[t + 2]; idx[t + 2] = x; }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(sk, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}
