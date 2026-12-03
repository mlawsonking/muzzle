/**
 * Tiny offline DSP toolkit used to pre-render every sound in the game procedurally.
 * Pure TypeScript (no Web Audio), so it runs in the browser at load and in node tests.
 * All functions work on Float32Array sample buffers at a given sample rate.
 */

/** Seeded PRNG (mulberry32). Audio is presentation, so this is only for reproducible variation. */
export class Rand {
  private s: number;
  constructor(seed: number) { this.s = (seed >>> 0) || 0x9e3779b9; }
  next(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a: number, b: number): number { return a + (b - a) * this.next(); }
  int(a: number, b: number): number { return Math.floor(this.range(a, b + 1)); }
  /** +-1 white sample */
  white(): number { return this.next() * 2 - 1; }
  pick<T>(arr: readonly T[]): T { return arr[Math.floor(this.next() * arr.length)]!; }
  /** approx gaussian, sd 1 */
  gauss(): number { return (this.next() + this.next() + this.next() + this.next() - 2) * 1.7320508; }
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export const TAU = Math.PI * 2;

export function alloc(sr: number, seconds: number): Float32Array { return new Float32Array(Math.max(1, Math.ceil(sr * seconds))); }

export function whiteNoise(r: Rand, n: number): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = r.white();
  return x;
}
/** brown-ish (integrated, leaky) noise, normalised to ~unit peak */
export function brownNoise(r: Rand, n: number): Float32Array {
  const x = new Float32Array(n);
  let v = 0;
  for (let i = 0; i < n; i++) { v = v * 0.996 + r.white() * 0.06; x[i] = v; }
  return normalize(x, 1);
}
/** pink-ish noise (Paul Kellet economy filter) */
export function pinkNoise(r: Rand, n: number): Float32Array {
  const x = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < n; i++) {
    const w = r.white();
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    x[i] = (b0 + b1 + b2 + w * 0.1848) * 0.2;
  }
  return x;
}

/** one-pole low-pass, in place */
export function lp1(x: Float32Array, fc: number, sr: number): Float32Array {
  const a = Math.exp(-TAU * fc / sr);
  let y = 0;
  for (let i = 0; i < x.length; i++) { y = (1 - a) * x[i]! + a * y; x[i] = y; }
  return x;
}
/** one-pole high-pass, in place */
export function hp1(x: Float32Array, fc: number, sr: number): Float32Array {
  const a = Math.exp(-TAU * fc / sr);
  let y = 0, px = 0;
  for (let i = 0; i < x.length; i++) { const v = x[i]!; y = a * (y + v - px); px = v; x[i] = y; }
  return x;
}

export type BiquadType = 'lowpass' | 'highpass' | 'bandpass' | 'peak' | 'lowshelf' | 'highshelf' | 'notch';

/** RBJ cookbook biquad. `set` may be called between blocks for sweeps. */
export class Biquad {
  b0 = 1; b1 = 0; b2 = 0; a1 = 0; a2 = 0;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  constructor(private readonly type: BiquadType, private readonly sr: number, f: number, q = 0.707, gainDb = 0) { this.set(f, q, gainDb); }
  set(f: number, q = 0.707, gainDb = 0): void {
    const w = TAU * Math.min(Math.max(f, 5), this.sr * 0.49) / this.sr;
    const cw = Math.cos(w), sw = Math.sin(w), alpha = sw / (2 * Math.max(q, 0.05));
    const A = Math.pow(10, gainDb / 40);
    let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
    switch (this.type) {
      case 'lowpass': b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'highpass': b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'bandpass': b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'notch': b0 = 1; b1 = -2 * cw; b2 = 1; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'peak': b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; break;
      case 'lowshelf': {
        const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) - (A - 1) * cw + s); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - s);
        a0 = (A + 1) + (A - 1) * cw + s; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - s; break;
      }
      case 'highshelf': {
        const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) + (A - 1) * cw + s); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - s);
        a0 = (A + 1) - (A - 1) * cw + s; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - s; break;
      }
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
  }
  tick(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
  run(x: Float32Array, from = 0, to = x.length): Float32Array {
    for (let i = from; i < to; i++) x[i] = this.tick(x[i]!);
    return x;
  }
}

/** apply a biquad whose parameters follow f(t) (updated every 32 samples) */
export function sweep(x: Float32Array, sr: number, type: BiquadType, f: (t: number) => number, q: number | ((t: number) => number) = 0.707, gainDb = 0): Float32Array {
  const bq = new Biquad(type, sr, f(0), typeof q === 'number' ? q : q(0), gainDb);
  for (let i = 0; i < x.length; i += 32) {
    const t = i / sr;
    bq.set(f(t), typeof q === 'number' ? q : q(t), gainDb);
    bq.run(x, i, Math.min(x.length, i + 32));
  }
  return x;
}

export function filt(x: Float32Array, sr: number, type: BiquadType, f: number, q = 0.707, gainDb = 0): Float32Array {
  return new Biquad(type, sr, f, q, gainDb).run(x);
}

/** multiply by an envelope: linear attack `a` s, then exponential decay with time constant `d` s, starting at `t0` */
export function envAD(x: Float32Array, sr: number, a: number, d: number, t0 = 0): Float32Array {
  for (let i = 0; i < x.length; i++) {
    const t = i / sr - t0;
    let e: number;
    if (t < 0) e = 0;
    else if (t < a) e = t / a;
    else e = Math.exp(-(t - a) / d);
    x[i] = x[i]! * e;
  }
  return x;
}
/** multiply by an arbitrary envelope function of time */
export function envFn(x: Float32Array, sr: number, f: (t: number) => number): Float32Array {
  for (let i = 0; i < x.length; i++) x[i] = x[i]! * f(i / sr);
  return x;
}

/** add decaying sinusoidal modes (frequency Hz, decay time-constant s, amplitude) starting at t0 */
export function addModes(out: Float32Array, sr: number, t0: number, modes: ReadonlyArray<readonly [number, number, number]>, r?: Rand): Float32Array {
  const i0 = Math.max(0, Math.floor(t0 * sr));
  for (const [f, d, a] of modes) {
    if (f >= sr * 0.48) continue;
    const ph0 = r ? r.next() * TAU : 0;
    const w = TAU * f / sr;
    const k = Math.exp(-1 / (d * sr));
    const n = Math.min(out.length - i0, Math.ceil(d * sr * 9));
    let amp = a;
    for (let i = 0; i < n; i++) { out[i0 + i] = out[i0 + i]! + amp * Math.sin(ph0 + w * i); amp *= k; }
  }
  return out;
}

/** add a sine whose frequency and amplitude follow functions of local time, from t0 for dur seconds */
export function addTone(out: Float32Array, sr: number, t0: number, dur: number, freq: (t: number) => number, amp: (t: number) => number, phase = 0): Float32Array {
  const i0 = Math.max(0, Math.floor(t0 * sr));
  const n = Math.min(out.length - i0, Math.ceil(dur * sr));
  let ph = phase;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    ph += TAU * freq(t) / sr;
    out[i0 + i] = out[i0 + i]! + amp(t) * Math.sin(ph);
  }
  return out;
}

/** mix src into dst at time t0 with gain */
export function mixAt(dst: Float32Array, src: Float32Array, sr: number, t0: number, gain = 1): Float32Array {
  const i0 = Math.floor(t0 * sr);
  for (let i = 0; i < src.length; i++) {
    const j = i0 + i;
    if (j < 0) continue;
    if (j >= dst.length) break;
    dst[j] = dst[j]! + src[i]! * gain;
  }
  return dst;
}

export function scale(x: Float32Array, g: number): Float32Array { for (let i = 0; i < x.length; i++) x[i] = x[i]! * g; return x; }

export function peak(x: Float32Array): number { let m = 0; for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]!); if (v > m) m = v; } return m; }

export function rms(x: Float32Array, from = 0, to = x.length): number {
  let s = 0; for (let i = from; i < to; i++) s += x[i]! * x[i]!; return Math.sqrt(s / Math.max(1, to - from));
}

export function normalize(x: Float32Array, target = 0.95): Float32Array {
  const p = peak(x);
  if (p > 1e-9) scale(x, target / p);
  return x;
}

/** soft saturation */
export function drive(x: Float32Array, amount: number): Float32Array {
  const k = Math.tanh(amount);
  for (let i = 0; i < x.length; i++) x[i] = Math.tanh(x[i]! * amount) / k;
  return x;
}

/** short linear fades at both ends (avoid clicks) */
export function fades(x: Float32Array, sr: number, fin = 0.001, fout = 0.01): Float32Array {
  const ni = Math.floor(fin * sr), no = Math.floor(fout * sr);
  for (let i = 0; i < ni && i < x.length; i++) x[i] = x[i]! * (i / ni);
  for (let i = 0; i < no && i < x.length; i++) { const j = x.length - 1 - i; x[j] = x[j]! * (i / no); }
  return x;
}

/** trim trailing near-silence (keeps a short pad) */
export function trimTail(x: Float32Array, sr: number, thresh = 1e-4): Float32Array {
  let end = x.length;
  while (end > 1 && Math.abs(x[end - 1]!) < thresh) end--;
  end = Math.min(x.length, end + Math.floor(0.005 * sr));
  return end < x.length ? x.slice(0, end) : x;
}

/** Make a buffer loop seamlessly by crossfading its tail into its head; returns length - fade samples */
export function makeLoop(x: Float32Array, sr: number, fadeSec: number): Float32Array {
  const nf = Math.floor(fadeSec * sr);
  const n = x.length - nf;
  const out = x.slice(0, n);
  for (let i = 0; i < nf; i++) {
    const g = i / nf; // equal-power-ish
    const a = Math.sin(g * Math.PI / 2), b = Math.cos(g * Math.PI / 2);
    out[i] = x[i]! * a + x[n + i]! * b;
  }
  return out;
}

/** impulse train with time-varying rate (Hz) and per-impulse amplitude; each impulse is a 1-sample spike (filter afterwards) */
export function impulseTrain(sr: number, dur: number, rate: (t: number) => number, amp: (t: number) => number, jitter = 0, r?: Rand): Float32Array {
  const x = alloc(sr, dur);
  let t = 0;
  while (t < dur) {
    const i = Math.floor(t * sr);
    if (i < x.length) x[i] = x[i]! + amp(t);
    const rt = Math.max(0.5, rate(t));
    t += (1 / rt) * (1 + (r ? r.gauss() * jitter : 0));
  }
  return x;
}

/** resonator bank: sum of bandpass biquads (f, q, gain) applied to x (returns a new buffer) */
export function resonate(x: Float32Array, sr: number, bank: ReadonlyArray<readonly [number, number, number]>): Float32Array {
  const out = new Float32Array(x.length);
  for (const [f, q, g] of bank) {
    if (f >= sr * 0.48) continue;
    const y = filt(x.slice(), sr, 'bandpass', f, q);
    for (let i = 0; i < out.length; i++) out[i] = out[i]! + y[i]! * g;
  }
  return out;
}

export const dbToLin = (db: number): number => Math.pow(10, db / 20);
export const linToDb = (g: number): number => 20 * Math.log10(Math.max(1e-12, g));
export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
