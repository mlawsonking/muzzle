/**
 * Procedural room impulse responses, derived from the level's room geometry and acoustics.
 * Shoebox image sources for early reflections, explicit flutter + end-wall slap for long
 * corridors, a 3-band exponentially decaying stereo tail (Sabine RT60 from size and the
 * authored `reverb`/`damping`), metallic modes in the Machine Hall, a wet bright floor
 * reflection over water. Anechoic rooms get no IR at all.
 */
import { clamp, hashString, lp1, Rand, TAU } from './dsp';

export interface RoomShape {
  id: string;
  kind: string;
  /** plan dimensions and ceiling height (m) */
  w: number; d: number; h: number;
  reverb: number;
  damping: number;
  floor: 'concrete' | 'tile' | 'grate' | 'water';
}

export interface RoomAcousticInfo {
  rt60: number;
  volume: number;
  surface: number;
  /** mean free path (m) */
  mfp: number;
  anechoic: boolean;
}

export function roomAcoustics(s: RoomShape): RoomAcousticInfo {
  const V = s.w * s.d * s.h;
  const S = 2 * (s.w * s.d + s.w * s.h + s.d * s.h);
  const anechoic = s.damping >= 0.95 || s.reverb <= 0.01;
  const alpha = Math.min(0.95, 0.03 + 0.4 * Math.pow(1 - s.reverb, 1.5) + 0.9 * s.damping);
  const rt60 = anechoic ? 0 : clamp(0.161 * V / (S * alpha), 0.12, 3.4);
  return { rt60, volume: V, surface: S, mfp: (4 * V) / S, anechoic };
}

/** Build a stereo IR (energy-normalised to 1). Returns null for an anechoic room. */
export function buildIR(s: RoomShape, sr: number): [Float32Array, Float32Array] | null {
  const ac = roomAcoustics(s);
  if (ac.anechoic) return null;
  const r = new Rand(hashString('ir:' + s.id));
  const rt = ac.rt60;
  const len = Math.ceil(sr * Math.min(4, rt * 1.15 + 0.08));
  const L = new Float32Array(len), R = new Float32Array(len);
  const c = 343;
  const predelay = clamp(ac.mfp / c, 0.002, 0.03);

  // ---- late tail: 3 bands with different decay
  const hfMul = s.floor === 'water' ? 0.7 : s.floor === 'grate' ? 0.5 : s.floor === 'tile' ? 0.6 : 0.5;
  const lfMul = s.kind === 'machine-hall' ? 1.35 : 1.15;
  const hfMulD = hfMul * (1 - 0.5 * s.damping);
  const build = clamp(ac.mfp / c * 2.5, 0.006, 0.08);
  for (const ch of [L, R]) {
    const n = new Float32Array(len);
    for (let i = 0; i < len; i++) n[i] = r.white();
    const low = lp1(n.slice(), 250, sr);
    const highBase = n.slice();
    const lowOfHigh = lp1(n.slice(), 3500, sr);
    for (let i = 0; i < len; i++) {
      const t = i / sr - predelay;
      if (t < 0) { ch[i] = 0; continue; }
      const hi = highBase[i]! - lowOfHigh[i]!;
      const mid = lowOfHigh[i]! - low[i]!;
      const onset = 1 - Math.exp(-t / build);
      const eL = Math.exp(-6.91 * t / (rt * lfMul)), eM = Math.exp(-6.91 * t / rt), eH = Math.exp(-6.91 * t / (rt * hfMulD));
      ch[i] = onset * (low[i]! * 1.1 * eL + mid * eM + hi * 0.85 * eH);
    }
  }

  // ---- early reflections (shoebox image sources, listener slightly off-centre)
  const lx = s.w * r.range(0.4, 0.6), lz = s.d * r.range(0.4, 0.6), ly = Math.min(1.6, s.h * 0.6);
  const refl = s.floor === 'water' ? 0.85 : 0.78 - 0.4 * (1 - s.reverb);
  const addImp = (t: number, aL: number, aR: number): void => {
    const i = Math.floor(t * sr);
    if (i < 0 || i + 2 >= len) return;
    // slightly smeared impulse (HF loss on reflection)
    L[i] = L[i]! + aL * 0.6; L[i + 1] = L[i + 1]! + aL * 0.3; L[i + 2] = L[i + 2]! + aL * 0.1;
    R[i] = R[i]! + aR * 0.6; R[i + 1] = R[i + 1]! + aR * 0.3; R[i + 2] = R[i + 2]! + aR * 0.1;
  };
  const erGain = 6;
  for (let ix = -2; ix <= 2; ix++) for (let iz = -2; iz <= 2; iz++) for (let iy = -1; iy <= 1; iy++) {
    const order = Math.abs(ix) + Math.abs(iz) + Math.abs(iy);
    if (order === 0 || order > 3) continue;
    // image of a source at the listener position (self-generated sound): mirror across walls
    const px = ix % 2 === 0 ? ix * s.w + lx : (ix + 1) * s.w - lx;
    const pz = iz % 2 === 0 ? iz * s.d + lz : (iz + 1) * s.d - lz;
    const py = iy % 2 === 0 ? iy * s.h + ly : (iy + 1) * s.h - ly;
    const dx = px - lx, dz = pz - lz, dy = py - ly;
    const dist = Math.hypot(dx, dy, dz);
    const a = erGain * Math.pow(refl, order) / Math.max(1, dist);
    const pan = dx / Math.max(0.01, dist); // east wall -> right ear (listener facing north)
    addImp(dist / c, a * (1 - 0.5 * pan), a * (1 + 0.5 * pan));
  }

  // ---- corridor flutter (parallel walls) and the far-end slap
  const long = Math.max(s.w, s.d), short = Math.min(s.w, s.d);
  if (long / short >= 4) {
    const period = 2 * short / c;
    let a = 0.5 * s.reverb;
    for (let k = 1; k < 60 && a > 0.003; k++) {
      const pan = k % 2 === 0 ? 0.6 : -0.6;
      addImp(k * period + r.range(-0.0003, 0.0003), a * (1 - pan * 0.5), a * (1 + pan * 0.5));
      a *= 0.86 * (s.reverb * 0.2 + 0.8);
    }
    // slap from the far ends (the listener is somewhere along the corridor)
    const d1 = long * r.range(0.35, 0.5), d2 = long - d1;
    addImp(2 * d1 / c, 0.8 * s.reverb / Math.sqrt(d1), 0.7 * s.reverb / Math.sqrt(d1));
    addImp(2 * d2 / c, 0.6 * s.reverb / Math.sqrt(d2), 0.7 * s.reverb / Math.sqrt(d2));
    addImp(2 * long / c, 0.35 * s.reverb / Math.sqrt(long), 0.35 * s.reverb / Math.sqrt(long));
  }

  // ---- wet slap: bright, strong floor reflection over water, plus glints
  if (s.floor === 'water') {
    addImp(2 * ly / c, 1.2, 1.2);
    for (let k = 0; k < 60; k++) {
      const t = predelay + r.range(0, Math.min(0.4, rt * 0.4));
      const a = 0.25 * Math.exp(-t / 0.15) * r.range(0.3, 1);
      addImp(t, a * r.range(0.3, 1), a * r.range(0.3, 1));
    }
  }

  // ---- machine hall: big steel modes ringing in the tail
  if (s.kind === 'machine-hall' || s.floor === 'grate') {
    const amp = s.kind === 'machine-hall' ? 0.03 : 0.012;
    for (const f of s.kind === 'machine-hall' ? [63, 88, 141, 237, 412] : [520, 830, 1310]) {
      const ff = f * r.range(0.97, 1.03), ph = r.next() * TAU, d = rt * r.range(0.4, 0.7) / 6.91;
      for (let i = 0; i < len; i++) {
        const t = i / sr;
        const v = amp * Math.exp(-t / d) * Math.sin(ph + TAU * ff * t) * (1 - Math.exp(-t / 0.02));
        L[i] = L[i]! + v; R[i] = R[i]! - v * 0.8;
      }
    }
  }

  // ---- energy normalise
  let e = 0;
  for (let i = 0; i < len; i++) e += L[i]! * L[i]! + R[i]! * R[i]!;
  const g = 1 / Math.sqrt(Math.max(e, 1e-12));
  for (let i = 0; i < len; i++) { L[i] = L[i]! * g; R[i] = R[i]! * g; }
  return [L, R];
}

/** Time for the IR's smoothed energy envelope to fall `db` below its maximum. */
export function decayTime(x: Float32Array, sr: number, db = 40): number {
  const win = Math.floor(sr * 0.01);
  let maxE = 0, maxAt = 0;
  const env: number[] = [];
  for (let i = 0; i + win <= x.length; i += win) {
    let s = 0;
    for (let j = 0; j < win; j++) s += x[i + j]! * x[i + j]!;
    env.push(s);
    if (s > maxE) { maxE = s; maxAt = env.length - 1; }
  }
  const lim = maxE * Math.pow(10, -db / 10);
  let last = maxAt;
  for (let k = maxAt; k < env.length; k++) if (env[k]! > lim) last = k;
  return ((last - maxAt) * win) / sr;
}
