/**
 * Procedural animation for the Auditor, driven only by HunterState (+ frame events, camera position).
 *
 * Layers, in order:
 *  1. posture parameters (spring-blended toward the target posture's table row)
 *  2. torso FK (pelvis + spine curl/sway, clavicle shrug)
 *  3. limb contacts: world-locked stance on the floor, arcs in swing, all phased from gaitPhase
 *  4. two-bone IK for arms/legs/fingers with poles (flipped = wrong-jointed during recoil)
 *  5. neck chain aiming the dish (leads turns, snaps to sounds), roll "cocking"
 *  6. overlays: recoil puppet-break, per-flash variation, frozen listening
 */
import * as THREE from 'three';
import type { HunterState, SimEvent } from '../../sim/index';
import type { Rig } from './body';

export type Posture = 'upright' | 'low' | 'listening' | 'listenTall' | 'recoil' | 'lunge' | 'windup' | 'dormant';

interface Params {
  hipH: number; pitchP: number; pitchS: number; curl: number; armPlant: number; raise: number; reach: number;
  shrug: number; footSpread: number; handSpread: number; handFwd: number; headPitch: number; heel: number;
  kneeSplay: number; elbowUp: number; headRoll: number; neckFwd: number;
}
const P = (o: Params): Params => o;
const TABLE: Record<Posture, Params> = {
  upright: P({ hipH: 0.97, pitchP: 0.28, pitchS: 0.5, curl: 0.4, armPlant: 0, raise: 0, reach: 0, shrug: 0.3, footSpread: 0.15, handSpread: 0.45, handFwd: 0.3, headPitch: -0.08, heel: 0.95, kneeSplay: 0.25, elbowUp: 0, headRoll: 0, neckFwd: 0.2 }),
  // default locomotion: forelimb-led, shoulders high over folded hind legs, dish slung low and forward
  low: P({ hipH: 0.6, pitchP: 0.72, pitchS: 0.3, curl: 0.12, armPlant: 1, raise: 0, reach: 0, shrug: 0.7, footSpread: 0.22, handSpread: 0.4, handFwd: 0.46, headPitch: -0.22, heel: 1.1, kneeSplay: 0.75, elbowUp: 1, headRoll: 0, neckFwd: 0.75 }),
  // the occasional full-height stop: rigid, tall, arms hanging to the floor, dish cocked
  listenTall: P({ hipH: 1.06, pitchP: 0.04, pitchS: 0.12, curl: 0.12, armPlant: 0, raise: 0, reach: 0, shrug: 0.65, footSpread: 0.17, handSpread: 0.45, handFwd: 0.3, headPitch: 0.08, heel: 1.2, kneeSplay: 0.2, elbowUp: 0, headRoll: 0.34, neckFwd: 0.05 }),
  listening: P({ hipH: 0.56, pitchP: 0.72, pitchS: 0.3, curl: 0.3, armPlant: 1, raise: 0, reach: 0, shrug: 0.8, footSpread: 0.26, handSpread: 0.44, handFwd: 0.34, headPitch: 0.12, heel: 1.15, kneeSplay: 0.8, elbowUp: 1, headRoll: 0.38, neckFwd: 0.1 }),
  windup: P({ hipH: 1.1, pitchP: -0.06, pitchS: -0.22, curl: -0.15, armPlant: 0, raise: 1, reach: 0, shrug: 0.25, footSpread: 0.22, handSpread: 0.45, handFwd: 0, headPitch: -0.45, heel: 1.25, kneeSplay: 0.3, elbowUp: 0, headRoll: 0, neckFwd: 0.35 }),
  // charging: low and long, the dish thrust forward at the prey (head pitched back up against the body's dive), both
  // forelimbs reaching out ahead: in a single flash frame it is unmistakably coming AT you
  lunge: P({ hipH: 0.66, pitchP: 0.85, pitchS: 0.35, curl: 0.05, armPlant: 0, raise: 0, reach: 1, shrug: 0.55, footSpread: 0.27, handSpread: 0.5, handFwd: 0, headPitch: 0.15, heel: 1.0, kneeSplay: 0.45, elbowUp: 0, headRoll: 0, neckFwd: 0.8 }),
  recoil: P({ hipH: 0.82, pitchP: 0.3, pitchS: 0.3, curl: 0.3, armPlant: 0, raise: 0, reach: 0, shrug: 0.5, footSpread: 0.26, handSpread: 0.45, handFwd: 0.2, headPitch: 0, heel: 0.9, kneeSplay: 0.5, elbowUp: 0, headRoll: 0, neckFwd: 0.2 }),
  dormant: P({ hipH: 0.93, pitchP: 0.3, pitchS: 1.0, curl: 1.0, armPlant: 0, raise: 0, reach: 0, shrug: 0.05, footSpread: 0.13, handSpread: 0.35, handFwd: 0.3, headPitch: -1.15, heel: 0.85, kneeSplay: 0.2, elbowUp: 0, headRoll: 0.2, neckFwd: 0.0 }),
};
const PKEYS = Object.keys(TABLE.upright) as (keyof Params)[];

interface Contact { valid: boolean; stance: boolean; plant: THREE.Vector3; lift: THREE.Vector3; cur: THREE.Vector3; settleT: number; settling: boolean; settleFrom: THREE.Vector3 }
const mkContact = (): Contact => ({ valid: false, stance: true, plant: new THREE.Vector3(), lift: new THREE.Vector3(), cur: new THREE.Vector3(), settleT: 0, settling: false, settleFrom: new THREE.Vector3() });

// scratch
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3(), _v4 = new THREE.Vector3();
const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler();
const UP = new THREE.Vector3(0, 1, 0);

const wrap = (a: number): number => { while (a > Math.PI) a -= Math.PI * 2; while (a < -Math.PI) a += Math.PI * 2; return a; };
const clamp = (x: number, a: number, b: number): number => (x < a ? a : x > b ? b : x);
const frac = (x: number): number => x - Math.floor(x);
const sstep = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/** small deterministic RNG */
class Rand { constructor(public s: number) {} next(): number { this.s = (this.s * 1664525 + 1013904223) >>> 0; return this.s / 4294967296; } sym(): number { return this.next() * 2 - 1; } }

export interface AnimatorDebug { posture: Posture; frozen: boolean; gait: string }

export class Animator {
  readonly rig: Rig;
  readonly bones: THREE.Bone[];
  /** model-space orientation / position per bone (current solve) */
  private Q: THREE.Quaternion[];
  private Pp: THREE.Vector3[];
  private bindInv: THREE.Quaternion[] = [];
  private bindDir: THREE.Vector3[] = [];
  private bindSide: THREE.Vector3[] = [];
  private offs: THREE.Vector3[] = [];
  private lens: number[] = [];
  private params: Params = { ...TABLE.dormant };
  private posture: Posture = 'dormant';
  private postureTime = 0;
  private contacts = { footL: mkContact(), footR: mkContact(), handL: mkContact(), handR: mkContact() };
  private rootPos = new THREE.Vector3();
  private rootYaw = 0;
  private headYaw = 0; private headYawV = 0;
  private headPitch = 0; private headPitchV = 0;
  private scanOffset = 0; private scanTimer = 0;
  private sound: { pos: THREE.Vector3; age: number } | null = null;
  private recoilT = 99; private recoilDir = new THREE.Vector3(1, 0, 0); private recoilSide = 1;
  private flinchT = 99;
  private lastMode = '';
  private vary = { headRoll: 0, twist: 0, shoulder: 0, curlA: 0, curlB: 0, spread: 0, swing: 0, headYaw: 0, lean: 0 };
  private rand = new Rand(12345);
  private frozen = false;
  private time = 0;
  private gaitName = 'biped';
  flutter = 0.3;
  debug: AnimatorDebug = { posture: 'dormant', frozen: false, gait: '' };

  constructor(rig: Rig, bones: THREE.Bone[]) {
    this.rig = rig;
    this.bones = bones;
    const n = rig.bones.length;
    this.Q = Array.from({ length: n }, () => new THREE.Quaternion());
    this.Pp = Array.from({ length: n }, () => new THREE.Vector3());
    rig.bones.forEach((b, i) => {
      const pos = new THREE.Vector3(...b.pos), tip = new THREE.Vector3(...b.tip);
      const dir = tip.clone().sub(pos);
      this.lens[i] = dir.length();
      dir.normalize();
      const side = new THREE.Vector3(...b.side);
      side.addScaledVector(dir, -side.dot(dir)).normalize();
      if (side.lengthSq() < 0.5) side.set(1, 0, 0);
      this.bindDir[i] = dir; this.bindSide[i] = side;
      const z = new THREE.Vector3().crossVectors(dir, side);
      _m.makeBasis(dir, side, z);
      this.bindInv[i] = new THREE.Quaternion().setFromRotationMatrix(_m).invert();
      const parent = b.parent >= 0 ? rig.bones[b.parent]!.pos : [0, 0, 0];
      this.offs[i] = new THREE.Vector3(b.pos[0] - parent[0], b.pos[1] - parent[1], b.pos[2] - parent[2]);
    });
  }

  private bi(name: string): number { return this.rig.byName[name]!; }

  /** Q for a bone so that its bind dir/side map onto dir/side (model space) */
  private aim(i: number, dir: THREE.Vector3, side: THREE.Vector3, out = this.Q[i]!): THREE.Quaternion {
    const d = _v3.copy(dir).normalize();
    const s = _v4.copy(side).addScaledVector(d, -side.dot(d));
    if (s.lengthSq() < 1e-8) s.copy(this.bindSide[i]!).addScaledVector(d, -this.bindSide[i]!.dot(d));
    s.normalize();
    const z = _v2.crossVectors(d, s);
    _m.makeBasis(d, s, z);
    out.setFromRotationMatrix(_m).multiply(this.bindInv[i]!);
    return out;
  }
  /** model-space position of bone i from its parent's solved transform */
  private fk(i: number): THREE.Vector3 {
    const b = this.rig.bones[i]!;
    if (b.parent < 0) return this.Pp[i]!;
    return this.Pp[i]!.copy(this.offs[i]!).applyQuaternion(this.Q[b.parent]!).add(this.Pp[b.parent]!);
  }
  /** two-bone IK; writes Q for a and b; returns middle joint position */
  private ik2(a: number, b: number, root: THREE.Vector3, target: THREE.Vector3, pole: THREE.Vector3): THREE.Vector3 {
    const l1 = this.lens[a]!, l2 = this.lens[b]!;
    const toT = _v.copy(target).sub(root);
    let d = toT.length();
    const dir = toT.clone().normalize();
    d = clamp(d, Math.abs(l1 - l2) + 1e-3, (l1 + l2) * 0.9995);
    const x = (l1 * l1 - l2 * l2 + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, l1 * l1 - x * x));
    const pdir = pole.clone().addScaledVector(dir, -pole.dot(dir));
    if (pdir.lengthSq() < 1e-8) pdir.set(0, 1, 0).addScaledVector(dir, -dir.y);
    pdir.normalize();
    const mid = root.clone().addScaledVector(dir, x).addScaledVector(pdir, h);
    const end = root.clone().addScaledVector(dir, d);
    this.aim(a, mid.clone().sub(root), pdir);
    this.aim(b, end.clone().sub(mid), pdir);
    return mid;
  }

  private stopCount = 0;
  private wasStopped = false;
  private inferPosture(h: HunterState, speed: number): Posture {
    const ext = h as HunterState & { posture?: string };
    const stopped = speed < 0.12 && h.modeTime > 0.25;
    if (stopped && !this.wasStopped) this.stopCount++;
    this.wasStopped = stopped;
    // one stop in three is the tall, full-height listen
    const stopPose: Posture = this.stopCount % 3 === 2 ? 'listenTall' : 'listening';
    if (h.mode === 'dormant') return 'dormant';
    if (ext.posture) {
      switch (ext.posture) {
        case 'upright': return speed < 0.12 ? 'listenTall' : 'low'; // upright is never a walk
        case 'listening': return stopPose;
        case 'low': case 'recoil': case 'lunge': case 'windup': return ext.posture;
      }
    }
    switch (h.mode) {
      case 'staggered': return 'recoil';
      case 'attack': return h.modeTime < 0.6 ? 'windup' : 'lunge';
      case 'charge': return 'low';
      default: return stopped ? stopPose : 'low';
    }
  }

  update(h: HunterState, alpha: number, dt: number, events: SimEvent[], cameraPos: THREE.Vector3, root: THREE.Object3D): void {
    this.time += dt;
    const ext = h as HunterState & { headYaw?: number; staggerDir?: unknown; moveSpeed?: number };
    // --- root
    const px = h.prevPos.x + (h.pos.x - h.prevPos.x) * alpha;
    const pz = h.prevPos.z + (h.pos.z - h.prevPos.z) * alpha;
    const yaw = h.prevFacing + wrap(h.facing - h.prevFacing) * alpha;
    const jumped = this.rootPos.distanceTo(_v.set(px, 0, pz)) > 1.5;
    this.rootPos.set(px, 0, pz);
    this.rootYaw = yaw;
    root.position.copy(this.rootPos);
    root.rotation.set(0, yaw, 0);
    root.updateMatrixWorld(true);
    if (jumped) for (const c of Object.values(this.contacts)) c.valid = false;
    const speed = ext.moveSpeed ?? Math.hypot(h.vel.x, h.vel.z);

    // --- events
    for (const e of events) {
      if (e.type === 'shot') this.onFlash(h);
      if ((e.type === 'hunter-stagger' && e.hunterId === h.id)) this.startRecoil(h, cameraPos, ext.staggerDir);
      if (e.type === 'hunter-hit' && e.hunterId === h.id) this.flinchT = 0;
      if (e.type === 'sound' && e.sound.source === 'player' && e.sound.loudness >= 50) {
        const d = Math.hypot(e.sound.pos.x - px, e.sound.pos.z - pz);
        if (d < 30 && h.mode !== 'dormant') this.sound = { pos: new THREE.Vector3(e.sound.pos.x, e.sound.pos.y, e.sound.pos.z), age: 0 };
      }
    }
    if (h.mode === 'staggered' && this.lastMode !== 'staggered' && this.recoilT > 0.3) this.startRecoil(h, cameraPos, ext.staggerDir);
    this.lastMode = h.mode;
    this.recoilT += dt; this.flinchT += dt;
    if (this.sound) { this.sound.age += dt; if (this.sound.age > 1.8) this.sound = null; }

    // --- posture
    const post = this.inferPosture(h, speed);
    if (post !== this.posture) { this.posture = post; this.postureTime = 0; this.frozen = false; }
    this.postureTime += dt;
    const still = post === 'listening' || post === 'listenTall' || post === 'dormant';
    if (this.frozen) {
      // dead still: nothing moves but the membranes
      this.flutter = post === 'listening' || post === 'listenTall' ? 1 : 0.12;
      this.debug = { posture: post, frozen: true, gait: this.gaitName };
      return;
    }
    const target = TABLE[post];
    const rate = post === 'recoil' ? 16 : post === 'windup' ? 9 : post === 'lunge' ? 12 : post === 'listening' ? 5 : 3.5;
    const k = 1 - Math.exp(-rate * dt);
    let maxDelta = 0;
    for (const key of PKEYS) {
      const dv = (target[key] - this.params[key]) * k;
      this.params[key] += dv;
      maxDelta = Math.max(maxDelta, Math.abs(target[key] - this.params[key]));
    }
    const pr = this.params;
    this.flutter = post === 'listening' || post === 'listenTall' ? 1 : post === 'dormant' ? 0.12 : 0.35;

    // --- gait selection
    let mult = 1, duty = 0.6;
    let offs = { footL: 0, footR: 0.5, handL: 0.5, handR: 0 };
    let lift = { foot: 0.13, hand: 0.16 };
    if (pr.armPlant > 0.5 && (post === 'low' || post === 'listening')) {
      if (speed > 2.5) { this.gaitName = 'gallop'; mult = 1; duty = 0.46; offs = { footL: 0, footR: 0.5, handL: 0.56, handR: 0.06 }; lift = { foot: 0.13, hand: 0.3 }; }
      else { this.gaitName = 'crawl'; mult = 2; duty = 0.7; offs = { footL: 0, footR: 0.5, handL: 0.25, handR: 0.75 }; lift = { foot: 0.1, hand: 0.2 }; }
    } else { this.gaitName = 'biped'; }
    const Lc = 2.6 / mult;
    const exc = Math.min(duty * Lc, 1.25);
    const cyc0 = h.gaitPhase * mult / (Math.PI * 2);
    const moveAmt = clamp(speed / 1.2, 0, 1);
    const theta = cyc0 * Math.PI * 2;

    // --- torso FK
    const V = this.vary;
    const rec = this.recoilAmounts();
    const fl = this.flinchT < 0.35 ? Math.sin(this.flinchT / 0.35 * Math.PI) : 0;
    const pelvis = this.bi('pelvis');
    const totalPitch = pr.pitchP + pr.pitchS;
    let bob = 0, roll = 0, twist = 0, sway = 0, flex = 0;
    if (this.gaitName === 'biped') { bob = -0.03 * Math.cos(2 * theta) * moveAmt; roll = 0.07 * Math.sin(theta) * moveAmt; twist = 0.14 * Math.sin(theta) * moveAmt; sway = 0.035 * Math.sin(theta) * moveAmt; }
    else if (this.gaitName === 'crawl') { bob = -0.02 * Math.cos(2 * theta) * moveAmt; roll = 0.05 * Math.sin(theta); twist = 0.18 * Math.sin(theta) * moveAmt; sway = 0.03 * Math.sin(theta) * moveAmt; }
    else { bob = 0.035 * Math.sin(2 * theta) * moveAmt; flex = 0.05 * Math.cos(2 * theta) * moveAmt; roll = 0.06 * Math.sin(theta); twist = 0.12 * Math.sin(theta) * moveAmt; }
    if (still) { bob = roll = twist = sway = flex = 0; }
    const breathe = still ? 0 : 0.006 * Math.sin(this.time * 1.7);
    const hipZ = 0.32 * Math.sin(clamp(totalPitch, 0, 1.6)) - 0.05;
    const recPush = _v.copy(this.recoilDir).multiplyScalar(0.22 * rec.spine);
    this.Pp[pelvis]!.set(sway + recPush.x, pr.hipH + bob - 0.12 * rec.legs + breathe, hipZ + recPush.z);
    _e.set(-(pr.pitchP + flex * 0.5) + 0.25 * rec.spine, twist * 0.6 + V.twist * 0.3, roll + V.lean * 0.5, 'YXZ');
    this.Q[pelvis]!.setFromEuler(_e);
    const spines = ['spine1', 'spine2', 'spine3'].map((n) => this.bi(n));
    let acc = pr.pitchP + flex * 0.5;
    const spineW = [0.25, 0.35, 0.4];
    spines.forEach((si, k2) => {
      const curlExtra = pr.curl * (k2 === 2 ? 0.6 : 0.2);
      acc += pr.pitchS * spineW[k2]! + curlExtra - flex * 0.4 * spineW[k2]! - rec.spine * 0.55 * spineW[k2]! - fl * 0.15;
      _e.set(-acc, (-twist * 1.3 + V.twist + rec.spine * 0.6 * this.recoilSide) * (k2 + 1) / 3, (-roll * 0.8 + rec.spine * 0.35 * this.recoilSide) * (k2 + 1) / 3 + V.lean * 0.3, 'YXZ');
      this.Q[si]!.setFromEuler(_e);
      this.fk(si);
    });
    this.fk(pelvis);
    const chestQ = this.Q[spines[2]!]!;

    // clavicles: shrugged, hunched shoulders
    for (const s of [-1, 1]) {
      const n = s < 0 ? 'L' : 'R';
      const ci = this.bi('clav' + n);
      const shr = pr.shrug + (s > 0 ? V.shoulder : -V.shoulder) + 0.35 * pr.raise;
      _e.set(0, s * (0.25 * pr.elbowUp + 0.2 * pr.reach), s * shr * 0.6, 'YXZ');
      this.Q[ci]!.copy(chestQ).multiply(_q.setFromEuler(_e));
      this.fk(ci);
      this.fk(this.bi('upper' + n));
      this.fk(this.bi('thigh' + n));
    }

    // --- contacts
    const fwd = _v2.set(-Math.sin(yaw), 0, -Math.cos(yaw));
    const moveDir = speed > 0.08 ? new THREE.Vector3(h.vel.x, 0, h.vel.z).normalize() : null;
    const toWorld = (p: THREE.Vector3): THREE.Vector3 => p.clone().applyMatrix4(root.matrixWorld);
    const toModel = (p: THREE.Vector3): THREE.Vector3 => p.clone().applyMatrix4(_m.copy(root.matrixWorld).invert());
    void fwd;
    const neutral = (limb: 'footL' | 'footR' | 'handL' | 'handR'): THREE.Vector3 => {
      const s = limb.endsWith('L') ? -1 : 1;
      if (limb.startsWith('foot')) {
        const hp = this.Pp[this.bi('thigh' + (s < 0 ? 'L' : 'R'))]!;
        return toWorld(new THREE.Vector3(s * pr.footSpread, 0, hp.z + 0.04 - (post === 'windup' ? 0.0 : 0)));
      }
      const sp = this.Pp[this.bi('upper' + (s < 0 ? 'L' : 'R'))]!;
      return toWorld(new THREE.Vector3(s * pr.handSpread, 0, sp.z - pr.handFwd));
    };
    const limbs: ('footL' | 'footR' | 'handL' | 'handR')[] = ['footL', 'footR', 'handL', 'handR'];
    let settleBudget = still ? 1 : 4;
    for (const limb of limbs) {
      const c = this.contacts[limb];
      const isHand = limb.startsWith('hand');
      if (isHand && pr.armPlant < 0.3) { c.valid = false; continue; }
      const nw = neutral(limb);
      if (!c.valid) { c.plant.copy(nw); c.cur.copy(nw); c.valid = true; c.stance = true; c.settling = false; }
      const lh = isHand ? lift.hand : lift.foot;
      if (moveDir && !still) {
        c.settling = false;
        const cyc = frac(cyc0 + offs[limb]);
        const stance = cyc < duty;
        if (stance) {
          const ideal = nw.clone().addScaledVector(moveDir, exc * (0.5 - cyc / duty));
          if (!c.stance) c.plant.copy(ideal);
          if (c.plant.distanceTo(ideal) > 0.75) c.plant.copy(ideal);
          c.stance = true;
          c.cur.copy(c.plant);
        } else {
          if (c.stance) c.lift.copy(c.cur);
          c.stance = false;
          const t = (cyc - duty) / (1 - duty);
          const tgt = nw.clone().addScaledVector(moveDir, (1 - cyc) * Lc + exc / 2);
          const e2 = t * t * (3 - 2 * t);
          c.cur.copy(c.lift).lerp(tgt, e2);
          c.cur.y = lh * Math.sin(Math.PI * t) * (0.4 + 0.6 * moveAmt);
        }
      } else {
        // standing: settle any limb that is far from its neutral spot, one at a time when listening
        const dev = c.cur.distanceTo(nw);
        const thresh = still ? 0.015 : 0.5;
        if (!c.settling && (!c.stance || dev > thresh) && settleBudget > 0) {
          c.settling = true; c.settleT = 0; c.settleFrom.copy(c.cur); c.settleFrom.y = Math.max(0, c.cur.y);
        }
        if (c.settling) {
          settleBudget--;
          c.settleT += dt / 0.2;
          const t = clamp(c.settleT, 0, 1);
          const e2 = t * t * (3 - 2 * t);
          c.cur.copy(c.settleFrom).lerp(nw, e2);
          c.cur.y = c.settleFrom.y * (1 - e2) + lh * 0.7 * Math.sin(Math.PI * t) * Math.min(1, dev * 4 + 0.3);
          if (t >= 1) { c.settling = false; c.stance = true; c.plant.copy(nw); c.cur.copy(nw); }
        } else if (c.stance) c.cur.copy(c.plant);
      }
    }

    // --- legs
    for (const s of [-1, 1]) {
      const n = s < 0 ? 'L' : 'R';
      const c = this.contacts[s < 0 ? 'footL' : 'footR'];
      const ballM = toModel(c.cur);
      const ti = this.bi('thigh' + n), si = this.bi('shin' + n), fi = this.bi('foot' + n), oi = this.bi('toe' + n);
      const hip = this.Pp[ti]!;
      const fdir = new THREE.Vector3(s * 0.18, 0, -1).normalize();
      const swingLift = clamp(ballM.y / 0.1, 0, 1);
      const heel = pr.heel + 0.4 * swingLift;
      const ankle = ballM.clone().addScaledVector(fdir, -Math.cos(heel) * this.lens[fi]!).addScaledVector(UP, Math.sin(heel) * this.lens[fi]!);
      const wrong = rec.legs > 0.5 && s === -this.recoilSide;
      const pole = new THREE.Vector3(s * pr.kneeSplay, 0.15, -1).normalize();
      if (wrong) pole.multiplyScalar(-1);
      this.ik2(ti, si, hip, ankle, pole);
      this.fk(si); this.fk(fi);
      const realAnkle = this.Pp[fi]!;
      this.aim(fi, ballM.clone().sub(realAnkle), UP);
      this.fk(oi);
      const toeDir = new THREE.Vector3(fdir.x, -0.08 - 0.9 * swingLift, fdir.z);
      this.aim(oi, toeDir, UP);
    }

    // --- arms
    const upLen = this.lens[this.bi('upperL')]!, foLen = this.lens[this.bi('foreL')]!;
    for (const s of [-1, 1]) {
      const n = s < 0 ? 'L' : 'R';
      const ui = this.bi('upper' + n), fo = this.bi('fore' + n), hi = this.bi('hand' + n);
      const sh = this.Pp[ui]!;
      const c = this.contacts[s < 0 ? 'handL' : 'handR'];
      const legPhase = theta + (s < 0 ? Math.PI : 0);
      // dangling target: long arms hanging, swinging against the legs
      const swing = this.gaitName === 'biped' ? Math.sin(legPhase) * 0.32 * moveAmt + V.swing * s : V.swing * s;
      const reachD = (upLen + foLen) * 0.9;
      const dang = sh.clone().add(new THREE.Vector3(s * 0.16, -reachD * Math.cos(swing * 0.8), -Math.sin(swing * 0.8) * reachD - 0.12));
      dang.y = Math.max(dang.y, 0.24);
      let wrist = dang;
      let pole = new THREE.Vector3(s * 0.4, -0.1, 1).normalize(); // elbows back
      let handDir = new THREE.Vector3(s * 0.15, -1, -0.25).normalize();
      let handBack = new THREE.Vector3(s, 0, 0);
      let fingerMode: 'curl' | 'plant' | 'splay' = 'curl';
      let contactM: THREE.Vector3 | null = null;
      if (c.valid && pr.armPlant > 0.01) {
        contactM = toModel(c.cur);
        const towardSh = new THREE.Vector3(sh.x - contactM.x, 0, sh.z - contactM.z).normalize();
        const plantW = contactM.clone().add(new THREE.Vector3(0, 0.23 + contactM.y * 0.3, 0)).addScaledVector(towardSh, 0.07);
        wrist = dang.clone().lerp(plantW, pr.armPlant);
        const plantPole = new THREE.Vector3(s * 0.3, 1, 0.45).normalize();
        pole = pole.lerp(plantPole, pr.armPlant).normalize();
        handDir.lerp(new THREE.Vector3(-towardSh.x * 0.6, -0.8, -towardSh.z * 0.6).normalize(), pr.armPlant).normalize();
        handBack.lerp(new THREE.Vector3(s * 0.5, 1, 0.3).normalize(), pr.armPlant).normalize();
        if (pr.armPlant > 0.5) fingerMode = 'plant';
      }
      if (pr.raise > 0.01) {
        // rearing: elbows hoisted high and wide, forearms hooked forward, hands hanging over the prey
        const up = sh.clone().add(new THREE.Vector3(s * 0.78, 0.22, -0.5));
        wrist = wrist.clone().lerp(up, pr.raise);
        pole.lerp(new THREE.Vector3(s * 0.4, 1, 0.45).normalize(), pr.raise).normalize();
        handDir.lerp(new THREE.Vector3(-s * 0.15, -0.6, -1).normalize(), pr.raise).normalize();
        handBack.lerp(new THREE.Vector3(s * 0.3, 1, 0).normalize(), pr.raise).normalize();
        if (pr.raise > 0.5) fingerMode = 'splay';
      }
      if (pr.reach > 0.01) {
        const fw = sh.clone().add(new THREE.Vector3(s * 0.18 - s * 0.1, -0.15 + (s > 0 ? 0.12 : -0.05), -1.15));
        wrist = wrist.clone().lerp(fw, pr.reach);
        pole.lerp(new THREE.Vector3(s, 0.6, 0.2).normalize(), pr.reach).normalize();
        handDir.lerp(new THREE.Vector3(0, -0.2, -1).normalize(), pr.reach).normalize();
        handBack.lerp(new THREE.Vector3(0, 1, 0), pr.reach).normalize();
        if (pr.reach > 0.5) fingerMode = 'splay';
      }
      // recoil: arms flung, the near one bent the wrong way
      if (rec.arms > 0.01) {
        const flung = sh.clone().add(new THREE.Vector3(s * 0.55, s === this.recoilSide ? 0.55 : -0.35, s === this.recoilSide ? 0.55 : -0.25));
        wrist = wrist.clone().lerp(flung, rec.arms);
        if (rec.arms > 0.5 && s === this.recoilSide) pole.multiplyScalar(-1);
        else pole.lerp(new THREE.Vector3(s, 0.4, 0.6).normalize(), rec.arms).normalize();
        if (rec.arms > 0.5) fingerMode = 'splay';
      }
      this.ik2(ui, fo, sh, wrist, pole);
      this.fk(fo); this.fk(hi);
      this.aim(hi, handDir, handBack);
      // fingers
      const hd = new THREE.Vector3(), hb = new THREE.Vector3();
      hd.copy(this.bindDir[hi]!).applyQuaternion(this.Q[hi]!);
      hb.copy(this.bindSide[hi]!).applyQuaternion(this.Q[hi]!);
      const curlAxis = new THREE.Vector3().crossVectors(hb, hd).normalize();
      for (let j = 0; j < 3; j++) {
        const fa = this.bi(`f${j}a${n}`), fb = this.bi(`f${j}b${n}`);
        this.fk(fa);
        const base = this.Pp[fa]!;
        if (fingerMode === 'plant' && contactM) {
          const fwdH = new THREE.Vector3(hd.x, 0, hd.z);
          if (fwdH.lengthSq() < 1e-4) fwdH.set(0, 0, -1);
          fwdH.normalize();
          const lat = new THREE.Vector3(-fwdH.z, 0, fwdH.x);
          const tip = contactM.clone().addScaledVector(fwdH, 0.16 + (j === 1 ? 0.05 : 0) - Math.abs(j - 1) * 0.03).addScaledVector(lat, (j - 1) * 0.12 * s + V.spread * 0.02);
          tip.y = Math.max(0.005, contactM.y);
          this.ik2(fa, fb, base, tip, new THREE.Vector3(0, 1, 0).addScaledVector(fwdH, -0.3));
        } else {
          const curl = fingerMode === 'splay' ? -0.15 : 0.35 + V.curlA * 0.3 + j * 0.05;
          const spreadA = fingerMode === 'splay' ? (j - 1) * 0.38 : (j - 1) * 0.12 + V.spread * 0.1;
          const d1 = hd.clone().applyAxisAngle(hb, spreadA * s).applyAxisAngle(curlAxis, curl);
          this.aim(fa, d1, hb);
          this.fk(fb);
          const d2 = d1.clone().applyAxisAngle(curlAxis, (fingerMode === 'splay' ? -0.1 : 0.55 + V.curlB * 0.3));
          this.aim(fb, d2, hb);
        }
      }
    }

    // --- head / dish aim (world yaw)
    const n1 = this.bi('neck1'), n2 = this.bi('neck2'), hd2 = this.bi('head');
    this.fk(n1);
    const headW = toWorld(this.Pp[n1]!.clone().add(new THREE.Vector3(0, 0.25, -0.1)));
    let wantYaw: number | null = null;
    let wantPitch = pr.headPitch;
    let tgt: THREE.Vector3 | null = null;
    if (ext.headYaw !== undefined && Number.isFinite(ext.headYaw)) wantYaw = ext.headYaw;
    else if (this.sound && post !== 'dormant') tgt = this.sound.pos;
    else if (h.alert > 0.6 && post !== 'dormant') tgt = cameraPos;
    else if (h.targetPos && post !== 'dormant') tgt = new THREE.Vector3(h.targetPos.x, 1.2, h.targetPos.z);
    if (tgt && wantYaw === null) {
      const dx = tgt.x - headW.x, dz = tgt.z - headW.z;
      wantYaw = Math.atan2(-dx, -dz);
      const horiz = Math.hypot(dx, dz);
      if (horiz > 0.3) wantPitch = clamp(Math.atan2(tgt.y - headW.y, horiz), -0.9, 0.7) * 0.6 + pr.headPitch * 0.6;
    }
    // jerky scanning when idle
    this.scanTimer -= dt;
    if (this.scanTimer <= 0) { this.scanTimer = 0.6 + this.rand.next() * 1.3; this.scanOffset = (this.rand.sym()) * (h.mode === 'search' || h.mode === 'roam' ? 0.9 : 0.35); }
    let relYaw = wantYaw === null ? this.scanOffset + V.headYaw : wrap(wantYaw - yaw);
    if (post === 'dormant') relYaw = 0.15;
    relYaw = clamp(relYaw, -2.3, 2.3);
    if (post === 'listening' || post === 'listenTall') relYaw = clamp(relYaw, -0.9, 0.9);
    // stiff, snappy spring: the dish leads, the body follows
    const w0 = still ? 10 : 16;
    this.headYawV += (-w0 * w0 * (this.headYaw - relYaw) - 2 * w0 * this.headYawV) * dt;
    this.headYaw += this.headYawV * dt;
    this.headPitchV += (-w0 * w0 * (this.headPitch - wantPitch) - 2 * w0 * this.headPitchV) * dt;
    this.headPitch += this.headPitchV * dt;
    if (dt > 0.2 || !Number.isFinite(this.headYaw)) { this.headYaw = relYaw; this.headPitch = wantPitch; this.headYawV = this.headPitchV = 0; }
    const headRoll = pr.headRoll + (still ? 0 : V.headRoll) + rec.head * 1.25 * this.recoilSide;
    _e.set(this.headPitch - rec.head * 0.8 - fl * 0.4, this.headYaw + rec.head * 0.5 * this.recoilSide, headRoll, 'YXZ');
    const headQ = this.Q[hd2]!.setFromEuler(_e);
    // neck: thrust forward in proportion to neckFwd
    _q2.copy(chestQ);
    this.Q[n1]!.copy(_q2).slerp(headQ, 0.35 - pr.neckFwd * 0.25);
    this.fk(n2);
    this.Q[n2]!.copy(_q2).slerp(headQ, 0.72 - pr.neckFwd * 0.2);
    this.fk(hd2);

    // --- write bones
    const bones = this.bones;
    for (let i = 0; i < bones.length; i++) {
      const b = this.rig.bones[i]!;
      if (b.parent < 0) { bones[i]!.position.copy(this.Pp[i]!); bones[i]!.quaternion.copy(this.Q[i]!); }
      else bones[i]!.quaternion.copy(_q.copy(this.Q[b.parent]!).invert().multiply(this.Q[i]!));
    }
    // freeze once the listening pose has fully settled
    if (still && this.postureTime > 0.6 && maxDelta < 0.004 && !Object.values(this.contacts).some((c) => c.settling) && Math.abs(this.headYawV) < 0.01 && Math.abs(this.headPitchV) < 0.01) {
      this.frozen = true;
    }
    this.debug = { posture: post, frozen: this.frozen, gait: this.gaitName };
  }

  /** a muzzle flash: re-roll the small variations so it is never caught the same way twice */
  private onFlash(_h: HunterState): void {
    if (this.posture === 'listening' || this.posture === 'listenTall' || this.posture === 'dormant') return;
    const r = this.rand, V = this.vary;
    V.headRoll = r.sym() * 0.35; V.twist = r.sym() * 0.16; V.shoulder = r.sym() * 0.18; V.curlA = r.sym(); V.curlB = r.sym();
    V.spread = r.sym(); V.swing = r.sym() * 0.25; V.headYaw = r.sym() * 0.3; V.lean = r.sym() * 0.1;
  }

  private startRecoil(h: HunterState, cameraPos: THREE.Vector3, dir: unknown): void {
    this.recoilT = 0;
    this.frozen = false;
    let wx = h.pos.x - cameraPos.x, wz = h.pos.z - cameraPos.z;
    if (typeof dir === 'number') { wx = -Math.sin(dir); wz = -Math.cos(dir); }
    else if (dir && typeof dir === 'object' && 'x' in dir && 'z' in dir) { wx = Number((dir as { x: number }).x); wz = Number((dir as { z: number }).z); }
    const l = Math.hypot(wx, wz) || 1;
    // into model space
    const c = Math.cos(-this.rootYaw), s = Math.sin(-this.rootYaw);
    const mx = (wx / l) * c + (wz / l) * s, mz = -(wx / l) * s + (wz / l) * c;
    this.recoilDir.set(mx, 0, mz);
    this.recoilSide = this.rand.next() < 0.5 ? -1 : 1;
  }

  /** puppet-break envelopes: snap in over 60 ms, each joint group snaps back at its own moment */
  private recoilAmounts(): { spine: number; head: number; arms: number; legs: number } {
    const t = this.recoilT;
    if (t > 2.2) return { spine: 0, head: 0, arms: 0, legs: 0 };
    const inn = sstep(0, 0.06, t) * (1 + 0.18 * Math.sin(t * 40) * Math.exp(-t * 6));
    const back = (at: number): number => 1 - sstep(at, at + 0.09, t);
    return { spine: inn * back(1.35), head: inn * back(1.05), arms: inn * back(0.55), legs: inn * back(0.8) };
  }
}
