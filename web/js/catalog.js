// Every built-in pose of the library, by category. Entries are either a body
// pose (bodypose.js), optionally with props (poseapply.js), or one of the
// older direction presets (rig.js POSE_PRESETS).
import { POSE_PRESETS } from './rig.js';
import { STANDING } from './poses/standing.js';
import { ACTION } from './poses/action.js';
import { AIR } from './poses/air.js';
import { GROUND } from './poses/ground.js';
import { WEAPONS } from './poses/weapons.js';
import { PROPS } from './poses/props.js';
import { FASHION } from './poses/fashion.js';
import { SUPPORT } from './poses/support.js';
import { ADULT } from './poses/adult.js';

export const CATEGORIES = [
  ['basics', 'Basics'], ['standing', 'Standing & everyday'], ['action', 'Action & fighting'],
  ['air', 'Midair, jumps & flying'], ['ground', 'Ground: crawl, lie, kneel'], ['weapons', 'Weapons'],
  ['props', 'Everyday props'], ['fashion', 'Fashion & studio'], ['support', 'Seats, walls & steps'],
];

const tag = (cat, list, extra = {}) => list.map((e) => ({ ...extra, ...e, cat, id: `${cat}:${e.name}` }));

// Basics: the quick poses of the Pose tab. The old direction presets only set
// the limbs, so the body floated (kneeling, squat) or sat on nothing; they now
// go through bodypose.js (grounded, feet flat) and the seated ones reuse a
// full library pose that has a floor or a chair under it.
const SAME_AS = {
  Sitting: SUPPORT.find((e) => e.name === 'Sitting on a chair'),
  Kneeling: GROUND.find((e) => e.name === 'Kneeling on one knee'),
  Squat: GROUND.find((e) => e.name === 'Deep squat'),
  'Cross-legged': GROUND.find((e) => e.name === 'Sitting cross-legged'),
};
const pick = (dirs, re) => Object.fromEntries(Object.entries(dirs).filter(([k]) => re.test(k)));
const BASIC_EXTRA = { 'Jump (star)': { lift: 0.3, feet: 'free' }, Running: { feet: 'free' } };
export const BASICS = Object.entries(POSE_PRESETS).map(([name, dirs]) => {
  const same = SAME_AS[name];
  if (same) return { ...same, name, tags: [...(same.tags || []), 'basic'] };
  return { name, tags: ['basic'], body: { arms: pick(dirs, /Arm$/), legs: pick(dirs, /Leg$/), ...BASIC_EXTRA[name] } };
});

export const CATALOG = [
  ...tag('basics', BASICS),
  ...tag('standing', STANDING),
  ...tag('action', ACTION),
  ...tag('air', AIR),
  ...tag('ground', GROUND),
  ...tag('weapons', WEAPONS),
  ...tag('props', PROPS),
  ...tag('fashion', FASHION),
  ...tag('support', SUPPORT),
  ...tag('adult', ADULT, { adult: true }),
];
