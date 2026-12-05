/**
 * The Auditor's body: bind-pose rig, signed-distance anatomy, and the skinned geometry built from it.
 * Model space: metres, Y up, the creature faces -Z, its right hand is +X. Feet on y = 0.
 * Every bone has an IDENTITY bind rotation (only translations), which keeps the procedural rig simple:
 * the animator computes a model-space orientation per bone and converts to local.
 */
import * as THREE from 'three';
import {
  add, clamp, ellipsoid, fbm, frame, len, meshField, mul, norm, roundCone, smoothstep, sphere, sub, vnoise,
  type Field, type Prim, type V3, dot, cross, evalField, accelerate,
} from './sdf';

export type Quality = 'low' | 'medium' | 'high';

export interface BoneDef {
  name: string;
  parent: number;
  pos: V3;
  tip: V3;
  /** secondary axis in bind (elbow/knee point, back of hand...) used by aim solves */
  side: V3;
}

export interface Rig {
  bones: BoneDef[];
  byName: Record<string, number>;
  /** dish geometry in bind space */
  dish: { center: V3; axis: V3; radius: number; aperture: V3 };
}

const SIDES = [-1, 1] as const;
const DISH_SQUASH = 1.2; // -1 = left (-X), +1 = right (+X)
export const sideName = (s: number): string => (s < 0 ? 'L' : 'R');

/** bind skeleton */
export function buildRig(): Rig {
  const bones: BoneDef[] = [];
  const byName: Record<string, number> = {};
  const addB = (name: string, parent: string | null, pos: V3, tip: V3, side: V3 = [0, 0, 1]): number => {
    const i = bones.length;
    bones.push({ name, parent: parent === null ? -1 : byName[parent]!, pos, tip, side });
    byName[name] = i;
    return i;
  };
  addB('pelvis', null, [0, 1.1, 0.02], [0, 1.22, 0.03]);
  addB('spine1', 'pelvis', [0, 1.22, 0.03], [0, 1.42, 0.04]);
  addB('spine2', 'spine1', [0, 1.42, 0.04], [0, 1.62, 0.03]);
  addB('spine3', 'spine2', [0, 1.62, 0.03], [0, 1.93, 0.0]);
  addB('neck1', 'spine3', [0, 1.93, 0.0], [0, 2.05, -0.03]);
  addB('neck2', 'neck1', [0, 2.05, -0.03], [0, 2.14, -0.06]);
  addB('head', 'neck2', [0, 2.14, -0.06], [0, 2.24, -0.14]);
  for (const s of SIDES) {
    const n = sideName(s);
    const clav: V3 = [s * 0.04, 1.89, 0.0];
    const shoulder: V3 = [s * 0.275, 1.89, 0.045];
    const elbow = add(shoulder, mul(norm([s * 0.3, -1, 0.1]), 0.56));
    const wrist = add(elbow, mul(norm([s * 0.22, -1, -0.12]), 0.74));
    const handDir = norm([s * 0.2, -1, -0.25]);
    const knuckle = add(wrist, mul(handDir, 0.13));
    addB('clav' + n, 'spine3', clav, shoulder, [0, 1, 0]);
    addB('upper' + n, 'clav' + n, shoulder, elbow, [0, 0, 1]);
    addB('fore' + n, 'upper' + n, elbow, wrist, [0, 0, 1]);
    addB('hand' + n, 'fore' + n, wrist, knuckle, [s, 0, 0]);
    const fingers: { off: number; spread: number; l1: number; l2: number }[] = [
      { off: -0.03, spread: -0.2, l1: 0.16, l2: 0.15 },
      { off: 0.0, spread: 0.0, l1: 0.19, l2: 0.17 },
      { off: 0.028, spread: 0.17, l1: 0.14, l2: 0.13 },
    ];
    fingers.forEach((f, j) => {
      const base = add(knuckle, [0, 0, f.off]);
      const d1 = norm(add(handDir, [s * 0.05, 0, f.spread]));
      const mid = add(base, mul(d1, f.l1));
      const d2 = norm(add(d1, [-s * 0.12, 0, 0]));
      const tip = add(mid, mul(d2, f.l2));
      addB(`f${j}a${n}`, 'hand' + n, base, mid, [s, 0, 0]);
      addB(`f${j}b${n}`, `f${j}a${n}`, mid, tip, [s, 0, 0]);
    });
    const hip: V3 = [s * 0.1, 1.1, 0.02];
    const knee = add(hip, mul(norm([s * 0.03, -1, -0.05]), 0.5));
    const ankle = add(knee, mul(norm([0, -1, 0.07]), 0.44));
    const ball = add(ankle, mul(norm([s * 0.03, -0.75, -1]), 0.19));
    const toe = add(ball, mul(norm([s * 0.02, -0.25, -1]), 0.1));
    addB('thigh' + n, 'pelvis', hip, knee, [0, 0, -1]);
    addB('shin' + n, 'thigh' + n, knee, ankle, [0, 0, -1]);
    addB('foot' + n, 'shin' + n, ankle, ball, [0, 1, 0]);
    addB('toe' + n, 'foot' + n, ball, toe, [0, 1, 0]);
  }
  const dishCenter: V3 = [0, 2.235, -0.35];
  return { bones, byName, dish: { center: dishCenter, axis: [0, 0, -1], radius: 0.32, aperture: [0, 2.235, -0.035] } };
}

// ------------------------------------------------------------------ anatomy (SDF)
interface Anatomy { field: Field; rig: Rig }

export function buildAnatomy(rig: Rig, minRadius: number): Anatomy {
  const B = rig.byName;
  const bp = (n: string): V3 => rig.bones[B[n]!]!.pos;
  const bt = (n: string): V3 => rig.bones[B[n]!]!.tip;
  const prims: Prim[] = [];
  const R = (r: number): number => Math.max(r, minRadius);
  const push = (d: (p: V3) => number, c: V3, r: number, k: number, bones: string[], tag?: string, neg = false): void => {
    prims.push({ d, c, r, k, bones: bones.map((n) => B[n]!), tag, neg });
  };
  const cone = (a: V3, b: V3, r1: number, r2: number, k: number, bones: string[], tag?: string): void => {
    r1 = R(r1); r2 = R(r2);
    push(roundCone(a, b, r1, r2), mul(add(a, b), 0.5), len(sub(b, a)) / 2 + Math.max(r1, r2), k, bones, tag);
  };
  const ball = (c: V3, r: number, k: number, bones: string[], tag?: string): void => { r = R(r); push(sphere(c, r), c, r, k, bones, tag); };
  const ell = (c: V3, r: V3, k: number, bones: string[], yAxis: V3 = [0, 1, 0], zHint: V3 = [0, 0, 1], tag?: string): void => {
    const [ax, ay, az] = frame(yAxis, zHint);
    push(ellipsoid(c, [R(r[0]), R(r[1]), R(r[2])], ax, ay, az), c, Math.max(r[0], r[1], r[2]), k, bones, tag);
  };

  // ---- torso
  ell([0, 1.09, 0.03], [0.125, 0.075, 0.08], 0.05, ['pelvis', 'spine1', 'thighL', 'thighR'], [0, 1, 0.2]);
  for (const s of SIDES) {
    // iliac blades: sharp hip points that catch light
    ell([s * 0.115, 1.155, -0.005], [0.03, 0.055, 0.075], 0.035, ['pelvis'], [s * 0.4, 1, -0.3]);
  }
  ell([0, 1.27, 0.045], [0.1, 0.15, 0.085], 0.07, ['pelvis', 'spine1', 'spine2']); // starved abdomen (fuller than bone: it must read as a body, not a skeleton)
  ell([0, 1.645, 0.02], [0.225, 0.27, 0.172], 0.08, ['spine1', 'spine2', 'spine3', 'clavL', 'clavR'], [0, 1, -0.08], [0, 0, 1], 'ribcage');
  ell([0, 1.6, -0.1], [0.022, 0.18, 0.03], 0.035, ['spine2', 'spine3'], [0, 1, 0.12]); // keel sternum
  // costal margin: the lower rib edge flares out over the hollow belly
  for (const s of SIDES) ell([s * 0.1, 1.45, -0.04], [0.06, 0.03, 0.08], 0.04, ['spine2'], [s * 0.6, 1, 0.4]);
  // dorsal hump: a ridge of long spinous processes over the shoulders (breaks any human outline)
  for (let k = 0; k < 7; k++) {
    const y = 1.6 + k * 0.055;
    const t = k / 6;
    const l = 0.05 + 0.075 * Math.sin(t * Math.PI) ** 0.7 + (k === 4 ? 0.025 : 0);
    const a: V3 = [0.004 * Math.sin(k * 2.1), y, 0.15 - 0.03 * t];
    const b = add(a, mul(norm([0.05 * Math.sin(k * 1.7), 0.55 - 0.15 * t, 1]), l));
    cone(a, b, 0.024, 0.005, 0.02, y < 1.75 ? ['spine2', 'spine3'] : ['spine3', 'neck1']);
  }
  // vertebral ridge, a serrated line down the back
  for (let y = 1.13; y < 1.95; y += 0.042) {
    const t = (y - 1.13) / 0.82;
    const zb = 0.1 + 0.045 * Math.sin(t * Math.PI) - 0.02 * t + 0.012;
    const bone = y < 1.3 ? ['pelvis', 'spine1'] : y < 1.5 ? ['spine1', 'spine2'] : y < 1.75 ? ['spine2', 'spine3'] : ['spine3', 'neck1'];
    const r = (0.017 + 0.006 * Math.sin(t * 9.1) ** 2) * (t > 0.55 ? 1.35 : 1);
    ell([0, y, zb], [r * 0.8, r, r * 1.35], 0.022, bone, [0, 1, 0.5]);
  }
  // scapulae with a bony spur at each top corner (asymmetric)
  for (const s of SIDES) {
    const spur = s < 0 ? 0.13 : 0.095;
    ell([s * 0.11, 1.77, 0.115], [0.07, 0.11, 0.02], 0.03, ['spine3', 'clav' + sideName(s)], [-s * 0.35, 1, 0.3], [0, 0, 1]);
    const a: V3 = [s * 0.14, 1.85, 0.125];
    const b = add(a, mul(norm([s * 0.25, 1, 0.55]), spur));
    cone(a, b, 0.028, 0.006, 0.025, ['spine3', 'clav' + sideName(s)]);
    // clavicle: a hard bar under the skin
    cone([s * 0.025, 1.89, -0.06], [s * 0.21, 1.915, 0.0], 0.017, 0.02, 0.025, ['clav' + sideName(s), 'spine3']);
  }
  // trapezius: a hunched yoke of muscle from the neck root out to each shoulder
  for (const s of SIDES) {
    const a: V3 = [s * 0.02, 1.97, 0.06], b: V3 = [s * 0.26, 1.9, 0.055];
    ell(mul(add(a, b), 0.5), [0.072, 0.16, 0.085], 0.06, ['spine3', 'clav' + sideName(s), 'neck1'], sub(b, a), [0, 0.3, 1]);
  }
  // ---- neck: thin column with two tendon cords
  cone([0, 1.86, 0.03], [0, 2.0, -0.005], 0.05, 0.038, 0.04, ['spine3', 'neck1', 'neck2']);
  cone([0, 2.0, -0.005], [0, 2.13, -0.055], 0.038, 0.034, 0.03, ['neck1', 'neck2', 'head']);
  for (const s of SIDES) cone([s * 0.05, 1.88, -0.07], [s * 0.018, 2.11, -0.07], 0.012, 0.01, 0.02, ['spine3', 'neck1', 'neck2']);
  // ---- head: a skull bulb behind a parabolic dish
  ell([0, 2.18, -0.015], [0.055, 0.08, 0.06], 0.05, ['head', 'neck2']);
  const D = rig.dish;
  const r = D.radius, hcut = -0.18, thick = Math.max(0.016, minRadius * 1.9);
  const w = Math.sqrt(r * r - hcut * hcut);
  const dishFn = (p: V3): number => {
    // local frame: y axis = dish opening direction (-Z model)
    // oval: taller than wide, like a funnel of cartilage
    const qx = (p[0] - D.center[0]) * DISH_SQUASH, qy = -(p[2] - D.center[2]), qz = p[1] - D.center[1];
    // torn, uneven rim: modulate the cut height with the rim angle
    const ang = Math.atan2(qz, qx);
    const tear = 0.012 * Math.sin(ang * 3 + 1.3) + 0.008 * Math.sin(ang * 7 + 0.4) + (ang > 0.4 && ang < 0.75 ? -0.03 * Math.sin((ang - 0.4) / 0.35 * Math.PI) : 0);
    const hh = hcut + tear;
    const ww = Math.sqrt(r * r - hh * hh);
    const qr = Math.hypot(qx, qz);
    const q2y = qy;
    const dd = hh * qr < ww * q2y ? Math.hypot(qr - ww, q2y - hh) : Math.abs(Math.hypot(qr, q2y) - r);
    // radial struts on the back of the dish
    const back = q2y < hh ? 1 : 0;
    const strut = back * 0.014 * Math.max(0, Math.cos(ang * 5 + 0.5)) ** 6 * smoothstep(0.04, 0.2, qr) * (1 - smoothstep(0.2, 0.27, qr));
    return (dd - thick - strut) / DISH_SQUASH;
  };
  push(dishFn, [D.center[0], D.center[1], D.center[2] + 0.2], w + 0.05, 0.045, ['head'], 'dish');
  prims[prims.length - 1]!.rigid = true;
  // a few cartilage spines break the rim's circle (asymmetric)
  for (const [a, l] of [[1.95, 0.16], [1.25, 0.075], [-2.55, 0.08], [2.75, 0.11], [-0.35, 0.06]] as const) {
    const rimP: V3 = [D.center[0] + Math.cos(a) * w / DISH_SQUASH * 0.97, D.center[1] + Math.sin(a) * w * 0.97, D.center[2] - hcut - 0.005];
    const tipP = add(rimP, mul(norm([Math.cos(a) / DISH_SQUASH, Math.sin(a), -0.45]), l));
    push(roundCone(rimP, tipP, 0.014, 0.0025), mul(add(rimP, tipP), 0.5), l / 2 + 0.015, 0.012, ['head'], 'dish');
    prims[prims.length - 1]!.rigid = true;
  }
  // aperture pit at the focus of the dish
  push(sphere(D.aperture, 0.024), D.aperture, 0.03, 0.012, ['head'], 'aperture', true);
  push(roundCone(add(D.aperture, [0, 0, 0.01]), add(D.aperture, [0, -0.02, 0.07]), 0.016, 0.008), add(D.aperture, [0, 0, 0.04]), 0.06, 0.01, ['head'], 'aperture', true);

  // ---- arms
  for (const s of SIDES) {
    const n = sideName(s);
    const sh = bp('upper' + n), el = bp('fore' + n), wr = bp('hand' + n), kn = bt('hand' + n);
    const thick = s > 0 ? 1.08 : 1.0; // right arm a touch heavier
    ball(add(sh, [s * 0.012, 0.012, 0.0]), 0.068, 0.05, ['upper' + n, 'clav' + n]);
    cone(sh, el, 0.062 * thick, 0.044 * thick, 0.04, ['clav' + n, 'upper' + n, 'fore' + n]);
    // wiry muscle belly high on the upper arm
    ell(add(sh, mul(sub(el, sh), 0.33)), [0.052 * thick, 0.14, 0.046], 0.045, ['upper' + n, 'clav' + n], sub(el, sh), [0, 0, 1]);
    // elbow: knob plus a backward olecranon spike
    const back = norm(cross(cross(sub(el, sh), [0, 0, 1]), sub(el, sh))); // roughly +Z
    ball(add(el, mul(back, 0.012)), 0.036, 0.025, ['upper' + n, 'fore' + n], 'joint');
    cone(add(el, mul(back, 0.02)), add(add(el, mul(back, 0.085)), mul(norm(sub(sh, el)), 0.03)), 0.022, 0.004, 0.02, ['upper' + n, 'fore' + n], 'joint');
    // forearm: two bones (radius/ulna) twisting around each other
    const fd = norm(sub(wr, el));
    const fx = norm(cross(fd, [0, 0, 1]));
    cone(add(el, mul(fx, 0.026)), add(wr, mul(fx, -0.006)), 0.036 * thick, 0.023, 0.026, ['upper' + n, 'fore' + n, 'hand' + n]);
    // interosseous web: the forearm is a flat bony blade
    ell(add(el, mul(fd, 0.33)), [0.046, 0.3, 0.022], 0.025, ['fore' + n, 'upper' + n, 'hand' + n], fd, [0, 0, 1]);
    ell(add(el, mul(fd, 0.16)), [0.044 * thick, 0.14, 0.04], 0.04, ['fore' + n, 'upper' + n], fd, [0, 0, 1]);
    cone(add(el, mul(fx, -0.026)), add(wr, mul(fx, 0.008)), 0.03 * thick, 0.025, 0.026, ['upper' + n, 'fore' + n, 'hand' + n]);
    ball(wr, 0.026, 0.02, ['fore' + n, 'hand' + n], 'joint');
    // hand: metacarpal ridges to each finger
    for (let j = 0; j < 3; j++) {
      const fa = 'f' + j + 'a' + n, fb = 'f' + j + 'b' + n;
      const b0 = bp(fa), b1 = bp(fb), b2 = bt(fb);
      cone(add(wr, mul(sub(b0, wr), 0.1)), b0, 0.017, 0.013, 0.018, ['hand' + n, fa]);
      ball(b0, 0.016, 0.012, ['hand' + n, fa], 'joint');
      cone(b0, b1, 0.014, 0.011, 0.01, ['hand' + n, fa, fb]);
      ball(b1, 0.014, 0.008, [fa, fb], 'joint');
      cone(b1, b2, 0.012, 0.0035, 0.008, [fa, fb]);
    }
    void kn;
  }
  // ---- legs
  for (const s of SIDES) {
    const n = sideName(s);
    const hip = bp('thigh' + n), knee = bp('shin' + n), ank = bp('foot' + n), bl = bp('toe' + n), tt = bt('toe' + n);
    cone(add(hip, [-s * 0.02, 0.02, 0]), knee, 0.08, 0.046, 0.05, ['pelvis', 'thigh' + n, 'shin' + n]);
    // hamstring cord behind the thigh
    cone(add(hip, [0, -0.08, 0.05]), add(knee, [0, 0.03, 0.035]), 0.02, 0.012, 0.03, ['thigh' + n, 'shin' + n]);
    ball(add(knee, [0, 0.01, -0.03]), 0.037, 0.025, ['thigh' + n, 'shin' + n], 'joint');
    cone(knee, ank, 0.044, 0.028, 0.03, ['thigh' + n, 'shin' + n, 'foot' + n]);
    cone(add(knee, [0, -0.03, -0.03]), add(ank, [0, 0.06, -0.02]), 0.012, 0.008, 0.015, ['shin' + n, 'thigh' + n]); // tibia crest
    ell(add(knee, [0, -0.11, 0.035]), [0.025, 0.07, 0.025], 0.03, ['shin' + n]); // wasted calf
    ball(ank, 0.03, 0.02, ['shin' + n, 'foot' + n], 'joint');
    // heel spur
    cone(add(ank, [0, -0.01, 0.01]), add(ank, [s * 0.005, -0.03, 0.085]), 0.022, 0.006, 0.02, ['foot' + n, 'shin' + n], 'joint');
    cone(ank, bl, 0.024, 0.019, 0.02, ['shin' + n, 'foot' + n, 'toe' + n]);
    for (let j = -1; j <= 1; j++) {
      const td = norm(add(sub(tt, bl), [s * 0.0 + j * 0.035, 0, 0]));
      const ln = j === 0 ? 1.15 : 0.9;
      cone(add(bl, [j * 0.018, 0, 0]), add(add(bl, [j * 0.022, 0, 0]), mul(td, 0.11 * ln)), 0.013, 0.004, 0.012, ['foot' + n, 'toe' + n]);
    }
  }

  // ---- detail: ribs + tympanic slits + skin noise
  const ribC: V3 = [0, 1.645, 0.015], ribR: V3 = [0.16, 0.245, 0.125];
  const detail = (p: V3, d: number): number => {
    const onDish = p[1] > 1.98 && p[2] < -0.02 ? 0.3 : 1;
    let dd = d + onDish * (0.0032 * vnoise(p[0] * 26, p[1] * 26, p[2] * 26, 3) + 0.0045 * vnoise(p[0] * 8, p[1] * 8, p[2] * 8, 11));
    const qx = (p[0] - ribC[0]) / ribR[0], qy = (p[1] - ribC[1]) / ribR[1], qz = (p[2] - ribC[2]) / ribR[2];
    const e = Math.hypot(qx, qy, qz);
    if (e > 0.75 && e < 1.35 && qy > -0.95 && qy < 0.7) {
      const m = smoothstep(-0.95, -0.7, qy) * (1 - smoothstep(0.45, 0.7, qy)) * (1 - smoothstep(0.35, 0.8, qz) * (1 - smoothstep(0.2, 0.45, Math.abs(qx))));
      const g = ribGroove(p);
      const slit = slitMask(qx, qy, qz);
      dd += m * (0.0035 * g + slit * 0.008 * g); // shallow: deep grooves lit by the flash read as bare ribs
    }
    return dd;
  };
  return { field: { prims, detail }, rig };
}

/** 0..1, 1 = centre of an intercostal groove */
export function ribGroove(p: V3): number {
  const u = p[1] - 0.3 * p[2] + 0.05 * Math.abs(p[0]);
  const ph = u / 0.05;
  const fr = ph - Math.floor(ph);
  return Math.exp(-(((fr - 0.5) / 0.14) ** 2));
}
/** region of the flanks that carries tympanic slits */
export function slitMask(qx: number, qy: number, qz: number): number {
  return smoothstep(0.45, 0.75, Math.abs(qx)) * smoothstep(-0.85, -0.6, qy) * (1 - smoothstep(0.1, 0.35, qy)) * (1 - smoothstep(0.3, 0.7, qz));
}

// ------------------------------------------------------------------ geometry
export interface CreatureGeometry {
  geometry: THREE.BufferGeometry;
  rig: Rig;
  triangles: number;
}

const QUALITY_H: Record<Quality, number> = { low: 0.03, medium: 0.02, high: 0.0152 };
const cache = new Map<Quality, CreatureGeometry>();

export function buildCreatureGeometry(quality: Quality): CreatureGeometry {
  const hit = cache.get(quality);
  if (hit) return hit;
  const rig = buildRig();
  const h = QUALITY_H[quality];
  const { field } = buildAnatomy(rig, h * 0.55);
  // bind-pose bounds
  const min: V3 = [-1.0, -0.03, -0.62], max: V3 = [1.0, 2.52, 0.4];
  accelerate(field, min, max, 0.07, 0.1);
  const mesh = meshField(field, min, max, h);
  const n = mesh.vertexCount;
  const skinIndex = new Uint16Array(n * 4);
  const skinWeight = new Float32Array(n * 4);
  const color = new Float32Array(n * 3);
  const membrane = new Float32Array(n);
  const retro = new Float32Array(n);
  const bones = rig.bones;
  const segA = bones.map((b) => b.pos), segB = bones.map((b) => b.tip);
  const segDist = (bi: number, p: V3): number => {
    const a = segA[bi]!, b = segB[bi]!;
    const ab = sub(b, a);
    const t = clamp(dot(sub(p, a), ab) / Math.max(1e-9, dot(ab, ab)), 0, 1);
    return len(sub(p, add(a, mul(ab, t))));
  };
  const ribC: V3 = [0, 1.645, 0.015], ribR: V3 = [0.16, 0.245, 0.125];
  const joints: { c: V3; r: number; s: number }[] = [];
  for (const b of bones) {
    if (/^(fore|shin|foot|hand)/.test(b.name)) joints.push({ c: b.pos, r: 0.045, s: 0.35 });
    if (/^f\d[ab]/.test(b.name)) joints.push({ c: b.pos, r: 0.02, s: 0.3 });
    if (/^shin/.test(b.name)) joints.push({ c: add(b.pos, [0, 0.01, -0.035]), r: 0.04, s: 0.45 });
  }
  const p: V3 = [0, 0, 0];
  const w = new Float64Array(bones.length);
  const D = rig.dish;
  for (let i = 0; i < n; i++) {
    p[0] = mesh.positions[i * 3]!; p[1] = mesh.positions[i * 3 + 1]!; p[2] = mesh.positions[i * 3 + 2]!;
    const nrm: V3 = [mesh.normals[i * 3]!, mesh.normals[i * 3 + 1]!, mesh.normals[i * 3 + 2]!];
    // --- skin weights: candidates from the nearest primitives, weighted by bone-segment distance
    let dmin = Infinity;
    const dvals: number[] = [];
    for (const pr of field.prims) {
      if (pr.neg) { dvals.push(Infinity); continue; }
      const dc = len(sub(p, pr.c)) - pr.r;
      const dv = dc > 0.12 ? dc : pr.d(p);
      dvals.push(dv);
      if (dv < dmin) dmin = dv;
    }
    w.fill(0);
    const cand = new Set<number>();
    const nearest = field.prims[dvals.indexOf(dmin)]!;
    if (nearest.rigid) for (const b of nearest.bones) cand.add(b);
    else field.prims.forEach((pr, k) => { if (dvals[k]! < dmin + 0.012 && !pr.rigid) for (const b of pr.bones) cand.add(b); });
    let sum = 0;
    for (const b of cand) {
      const sd = segDist(b, p);
      const v = 1 / (Math.pow(sd + 0.004, 4) + 1e-12);
      w[b] = v; sum += v;
    }
    // top 4
    const order = [...cand].sort((a, b) => w[b]! - w[a]!).slice(0, 4);
    let tsum = 0;
    for (const b of order) tsum += w[b]!;
    for (let k = 0; k < 4; k++) {
      const b = order[k];
      skinIndex[i * 4 + k] = b ?? 0;
      skinWeight[i * 4 + k] = b === undefined ? 0 : w[b]! / tsum;
    }
    void sum;
    // --- colour: oil-black skin, pale where it stretches over bone, pale tympanic dish interior
    let pale = 0;
    for (const j of joints) {
      const dj = len(sub(p, j.c));
      pale = Math.max(pale, j.s * Math.exp(-((dj / j.r) ** 2)));
    }
    const qx = (p[0] - ribC[0]) / ribR[0], qy = (p[1] - ribC[1]) / ribR[1], qz = (p[2] - ribC[2]) / ribR[2];
    const e = Math.hypot(qx, qy, qz);
    let slit = 0;
    if (e > 0.75 && e < 1.35) {
      const g = ribGroove(p);
      pale = Math.max(pale, 0.08 * (1 - g) * smoothstep(-0.9, -0.5, qy) * (1 - smoothstep(0.3, 0.6, qy)) * (1 - smoothstep(0.2, 0.6, qz)));
      slit = slitMask(qx, qy, qz) * smoothstep(0.25, 0.85, g);
    }
    membrane[i] = slit;
    // dish interior
    const toC = sub(D.center, p);
    const dc = len(toC);
    let dishIn = 0;
    if (Math.abs(dc - D.radius) < 0.03 && p[2] < D.center[2] + 0.3 && dot(nrm, norm(toC)) > 0.3) dishIn = smoothstep(0.03, 0.08, len(sub(p, D.aperture)));
    const tun = sub(p, D.aperture);
    const tunT = clamp(tun[2] / 0.09, 0, 1);
    const apertureDark = 1 - smoothstep(0.02, 0.05, len(sub(tun, [0, -0.02 * tunT, 0.09 * tunT])));
    // dark veins branching through the pale membrane
    const vein = 1 - smoothstep(0.0, 0.07, Math.abs(fbm(p[0] * 14, p[1] * 14, p[2] * 14, 3, 5)));
    // ambient occlusion from the field
    let ao = 0;
    for (let k = 1; k <= 4; k++) {
      const dist = k * 0.018;
      const q: V3 = add(p, mul(nrm, dist));
      ao += (dist - evalField(field, q)) / Math.pow(2, k);
    }
    ao = clamp(1 - ao * 9, 0.15, 1);
    const blot = 0.5 + 0.5 * fbm(p[0] * 9, p[1] * 9, p[2] * 9, 3, 77);
    // linear albedo: oil-black (~0.5 %), stretched pale skin over bone (~4 %)
    const base = 0.004 + 0.004 * blot; // ~0.6 %: black, but a black that takes a sheen
    let rr = base + (0.03 - base) * pale, gg = base + (0.026 - base) * pale, bb = base * 1.15 + (0.026 - base) * pale;
    // dish membrane: a dim, bruised grey that reads as an empty pale face in a flash
    const dv = dishIn * (1 - 0.4 * vein); // the dish reads as ONE pale concave face first, tissue second
    rr = rr + (0.075 - rr) * dv; gg = gg + (0.068 - gg) * dv; bb = bb + (0.066 - bb) * dv;
    const dark = Math.max(apertureDark, slit * 0.85);
    rr *= ao * (1 - dark); gg *= ao * (1 - dark); bb *= ao * (1 - dark);
    color[i * 3] = rr; color[i * 3 + 1] = gg; color[i * 3 + 2] = bb;
    retro[i] = dishIn * (1 - 0.2 * vein) * (1 - apertureDark);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndex, 4));
  geometry.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));
  geometry.setAttribute('aMembrane', new THREE.BufferAttribute(membrane, 1));
  geometry.setAttribute('aRetro', new THREE.BufferAttribute(retro, 1));
  geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
  geometry.computeBoundingSphere();
  const out = { geometry, rig, triangles: mesh.indices.length / 3 };
  cache.set(quality, out);
  return out;
}
