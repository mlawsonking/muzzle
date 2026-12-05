/**
 * Procedural sound recipes. Every sound in MUZZLE is synthesised here: no samples.
 * Each recipe renders ONE variant from a seeded Rand; the bank renders 4-8 variants per
 * one-shot so nothing repeats identically. All outputs are mono Float32Array normalised to
 * peak ~0.95 unless noted; levels are set at playback from the propagated loudness.
 */
import {
  addModes, addTone, alloc, brownNoise, clamp, drive, envAD, envFn, fades, filt, hp1, impulseTrain,
  lp1, makeLoop, mixAt, normalize, pinkNoise, type Rand, resonate, smoothstep, sweep, TAU, trimTail, whiteNoise,
} from './dsp';

export type Recipe = (sr: number, r: Rand) => Float32Array;
export interface RecipeDef { variants: number; make: Recipe; loop?: boolean }

type Mat = 'concrete' | 'tile' | 'grate' | 'water';
export const MATERIALS: readonly Mat[] = ['concrete', 'tile', 'grate', 'water'];

// ------------------------------------------------------------------ building blocks

/** short broadband transient: a few-sample spike plus a burst of decaying noise */
function tick(sr: number, r: Rand, dur: number, decay: number, hp = 0): Float32Array {
  const x = whiteNoise(r, Math.ceil(dur * sr));
  envAD(x, sr, 0.0002, decay);
  if (hp > 0) filt(x, sr, 'highpass', hp, 0.7);
  x[0] = (x[0] ?? 0) + 0.9; x[1] = (x[1] ?? 0) - 0.5;
  return x;
}

/** decaying low thump with a pitch drop (f0 -> f1) */
function thump(out: Float32Array, sr: number, t0: number, f0: number, f1: number, drop: number, decay: number, amp: number): void {
  addTone(out, sr, t0, decay * 7, (t) => f1 + (f0 - f1) * Math.exp(-t / drop), (t) => amp * Math.min(1, t / 0.0015) * Math.exp(-t / decay));
}

/** noise burst filtered to a band, enveloped, mixed into out */
function burst(out: Float32Array, sr: number, r: Rand, t0: number, dur: number, type: 'lowpass' | 'highpass' | 'bandpass', f: number, q: number, a: number, d: number, amp: number): void {
  const x = whiteNoise(r, Math.ceil(dur * sr));
  filt(x, sr, type, f, q);
  envAD(x, sr, a, d);
  mixAt(out, x, sr, t0, amp);
}

/** friction / scrape: grainy band-limited noise */
function scrape(out: Float32Array, sr: number, r: Rand, t0: number, dur: number, f0: number, f1: number, q: number, amp: number): void {
  const x = whiteNoise(r, Math.ceil(dur * sr));
  // granular amplitude (stick-slip)
  let g = 0;
  for (let i = 0; i < x.length; i++) { if (i % 64 === 0) g = 0.35 + r.next() * 0.65; x[i] = x[i]! * g; }
  sweep(x, sr, 'bandpass', (t) => f0 + (f1 - f0) * (t / dur), q);
  envFn(x, sr, (t) => Math.sin(Math.PI * clamp(t / dur, 0, 1)) ** 0.7);
  mixAt(out, x, sr, t0, amp);
}

/** metallic clack: transient + modal ring */
function clack(out: Float32Array, sr: number, r: Rand, t0: number, base: number, amp: number, decay: number, partials = [1, 1.62, 2.41, 3.37, 4.9]): void {
  const modes = partials.map((p, i) => [base * p * r.range(0.97, 1.03), decay * r.range(0.6, 1.2) / (1 + i * 0.35), amp * r.range(0.4, 1) / (1 + i * 0.5)] as const);
  addModes(out, sr, t0, modes, r);
  mixAt(out, tick(sr, r, 0.01, 0.0012, 1500), sr, t0, amp * 0.8);
}

/** brass casing / small metal: high partials */
const casingModes = (r: Rand, amp: number, decay: number): Array<readonly [number, number, number]> => {
  const b = r.range(3900, 4500);
  return [1, 1.68, 2.36, 3.02].map((p, i) => [b * p * r.range(0.985, 1.015), decay * r.range(0.7, 1.2) / (1 + i * 0.4), amp / (1 + i * 0.6)] as const);
};

// ------------------------------------------------------------------ the pistol

/** layer 1: the crack (supersonic snap + muzzle blast transient) */
const gunCrack: Recipe = (sr, r) => {
  const x = alloc(sr, 0.14);
  // N-wave pressure spike
  const nw = Math.floor(sr * r.range(0.00035, 0.0005));
  for (let i = 0; i < nw; i++) x[i] = 1 - (2 * i) / nw;
  // blast noise, very fast decay, bright
  const n = whiteNoise(r, x.length);
  filt(n, sr, 'highpass', r.range(900, 1400), 0.6);
  envAD(n, sr, 0.0001, r.range(0.006, 0.009));
  mixAt(x, n, sr, 0, 1.1);
  // ragged secondary blast (gas)
  const g = whiteNoise(r, x.length);
  filt(g, sr, 'bandpass', r.range(2200, 3200), 0.8);
  envAD(g, sr, 0.001, r.range(0.012, 0.02));
  mixAt(x, g, sr, 0.0008, 0.6);
  drive(x, 2.2);
  return fades(normalize(x), sr, 0, 0.02);
};

/** layer 2: body thump with sub (the chest punch) */
const gunBody: Recipe = (sr, r) => {
  const x = alloc(sr, 0.5);
  thump(x, sr, 0, r.range(120, 150), r.range(38, 46), 0.028, r.range(0.075, 0.1), 1.0);
  thump(x, sr, 0.001, r.range(230, 280), 90, 0.012, 0.03, 0.45);
  const n = whiteNoise(r, x.length);
  sweep(n, sr, 'lowpass', (t) => 200 + 1600 * Math.exp(-t / 0.02), 0.9);
  envAD(n, sr, 0.0008, r.range(0.04, 0.06));
  mixAt(x, n, sr, 0, 1.3);
  drive(x, 1.8);
  return fades(normalize(x), sr, 0.0003, 0.08);
};

/** layer 3: mechanical slide cycle (slide back, ejection, slide home) */
const gunMech: Recipe = (sr, r) => {
  const x = alloc(sr, 0.2);
  clack(x, sr, r, 0.003, r.range(2100, 2500), 0.6, 0.006);
  addModes(x, sr, r.range(0.022, 0.03), casingModes(r, 0.25, 0.02), r); // casing leaving the port
  clack(x, sr, r, r.range(0.042, 0.052), r.range(1500, 1800), 1.0, 0.012);
  thump(x, sr, 0.047, 420, 260, 0.01, 0.012, 0.4);
  return fades(normalize(x), sr, 0, 0.03);
};

/** spent casing hitting the floor, by material */
function casing(mat: Mat): Recipe {
  return (sr, r) => {
    const x = alloc(sr, 0.9);
    if (mat === 'water') {
      // a single plip, maybe a second tiny one
      addTone(x, sr, 0, 0.03, (t) => 900 + 2400 * (t / 0.03), (t) => Math.exp(-t / 0.008));
      burst(x, sr, r, 0, 0.05, 'highpass', 3000, 0.7, 0.0005, 0.006, 0.3);
      if (r.next() < 0.6) addTone(x, sr, r.range(0.05, 0.09), 0.02, (t) => 1500 + 3000 * (t / 0.02), (t) => 0.4 * Math.exp(-t / 0.005));
      return trimTail(fades(normalize(x), sr), sr);
    }
    const bounces = r.int(3, 5);
    let t = 0, a = 1, gap = r.range(0.12, 0.17);
    for (let b = 0; b < bounces; b++) {
      const ring = mat === 'tile' ? 0.035 : mat === 'grate' ? 0.06 : 0.05;
      addModes(x, sr, t, casingModes(r, a, ring), r);
      mixAt(x, tick(sr, r, 0.004, 0.0005, 2500), sr, t, a * (mat === 'tile' ? 0.9 : 0.5));
      if (mat === 'grate') {
        // the grate rings too, and the last bounce drops through
        addModes(x, sr, t, [[r.range(700, 900), 0.05, a * 0.25], [r.range(1500, 1800), 0.03, a * 0.18]], r);
      }
      t += gap; gap *= r.range(0.45, 0.65); a *= r.range(0.4, 0.6);
    }
    if (mat === 'grate' && r.next() < 0.5) {
      // fell through the grate: a muffled tink below a moment later
      const d = alloc(sr, 0.1);
      addModes(d, sr, 0, casingModes(r, 0.2, 0.03), r);
      lp1(d, 2000, sr);
      mixAt(x, d, sr, t + r.range(0.25, 0.35));
    }
    return trimTail(fades(normalize(x, 0.9), sr), sr);
  };
}

const dryFire: Recipe = (sr, r) => {
  const x = alloc(sr, 0.15);
  clack(x, sr, r, 0.001, r.range(2900, 3300), 1, 0.004, [1, 1.7, 2.6]);
  addModes(x, sr, 0.001, [[r.range(850, 1000), 0.006, 0.5]], r);
  clack(x, sr, r, r.range(0.018, 0.026), r.range(4200, 4800), 0.2, 0.003, [1, 1.5]);
  return fades(normalize(x), sr);
};

const magOut: Recipe = (sr, r) => {
  const x = alloc(sr, 0.5);
  clack(x, sr, r, 0.002, r.range(3600, 4200), 0.5, 0.004, [1, 1.6, 2.3]); // release button
  scrape(x, sr, r, 0.03, r.range(0.16, 0.2), 1800, 2600, 1.4, 0.55); // mag sliding out
  clack(x, sr, r, 0.2, r.range(1000, 1300), 0.25, 0.01); // mag free of the well
  thump(x, sr, r.range(0.24, 0.27), 220, 140, 0.01, 0.03, 0.35); // into the palm
  burst(x, sr, r, 0.24, 0.1, 'lowpass', 800, 0.7, 0.003, 0.02, 0.3);
  return fades(normalize(x), sr);
};

const magIn: Recipe = (sr, r) => {
  const x = alloc(sr, 0.45);
  scrape(x, sr, r, 0, r.range(0.1, 0.13), 1500, 2100, 1.2, 0.4);
  const seat = r.range(0.13, 0.15);
  clack(x, sr, r, seat, r.range(1300, 1550), 1, 0.02, [1, 1.9, 2.95, 4.4]);
  thump(x, sr, seat, 200, 120, 0.012, 0.03, 0.9); // body of the gun
  thump(x, sr, seat + 0.003, 110, 70, 0.01, 0.04, 0.6); // palm slap
  burst(x, sr, r, seat, 0.08, 'lowpass', 1200, 0.7, 0.001, 0.015, 0.5);
  return fades(normalize(x), sr);
};

const slideRack: Recipe = (sr, r) => {
  const x = alloc(sr, 0.55);
  scrape(x, sr, r, 0, r.range(0.08, 0.1), 1500, 3200, 2.0, 0.45); // pull back against the spring
  addTone(x, sr, 0.0, 0.09, (t) => 2700 + 600 * t / 0.09, (t) => 0.06 * Math.sin(Math.PI * t / 0.09)); // spring whine
  clack(x, sr, r, r.range(0.09, 0.1), r.range(2300, 2700), 0.35, 0.006); // full rear
  const home = r.range(0.15, 0.18);
  clack(x, sr, r, home, r.range(850, 1000), 1, 0.035, [1, 2.33, 3.71, 6.0, 8.4]); // slams home
  thump(x, sr, home, 160, 95, 0.012, 0.04, 0.9);
  burst(x, sr, r, home, 0.06, 'highpass', 2500, 0.7, 0.0003, 0.008, 0.6);
  return fades(normalize(x), sr);
};

// ------------------------------------------------------------------ player body

/** footsteps: material x mode. intensity and heel-toe timing come from the mode. */
function footstep(mat: Mat, mode: 'crouch' | 'walk' | 'run'): Recipe {
  const inten = mode === 'crouch' ? 0.45 : mode === 'walk' ? 0.75 : 1;
  return (sr, r) => {
    const x = alloc(sr, 0.6);
    const toeAt = mode === 'run' ? r.range(0.014, 0.026) : mode === 'walk' ? r.range(0.03, 0.05) : r.range(0.07, 0.11);
    const soft = mode === 'crouch';
    switch (mat) {
      case 'concrete': {
        burst(x, sr, r, 0, 0.12, 'lowpass', 500 + 500 * inten, 0.8, soft ? 0.006 : 0.001, 0.018, 1);
        thump(x, sr, 0, 140, 90, 0.01, 0.018, 0.5 * inten);
        burst(x, sr, r, 0.002, 0.04, 'highpass', 3000, 0.7, 0.0005, 0.006, 0.25 * inten); // grit
        burst(x, sr, r, toeAt, 0.1, 'lowpass', 900, 0.8, 0.002, 0.012, 0.5);
        scrape(x, sr, r, toeAt, mode === 'run' ? 0.08 : 0.05, 2500, 4000, 0.9, soft ? 0.08 : 0.15);
        break;
      }
      case 'tile': {
        burst(x, sr, r, 0, 0.05, 'bandpass', r.range(1900, 2500), 1.8, 0.0005, 0.006, 0.9);
        burst(x, sr, r, 0, 0.08, 'lowpass', 700, 0.8, soft ? 0.004 : 0.0007, 0.012, 0.8);
        addModes(x, sr, 0, [[r.range(1050, 1250), 0.012, 0.35 * inten], [r.range(2400, 2700), 0.008, 0.25 * inten]], r);
        burst(x, sr, r, toeAt, 0.04, 'bandpass', r.range(2800, 3400), 2, 0.0005, 0.005, 0.5);
        break;
      }
      case 'grate': {
        const modes = [420, 610, 1130, 1580, 2470, 3300].map((f, i) => [f * r.range(0.95, 1.05), r.range(0.04, 0.12) / (1 + i * 0.2), r.range(0.3, 1) * inten / (1 + i * 0.3)] as const);
        addModes(x, sr, 0, modes, r);
        burst(x, sr, r, 0, 0.08, 'lowpass', 600, 0.8, soft ? 0.004 : 0.001, 0.015, 0.8);
        const rattles = mode === 'run' ? r.int(3, 5) : mode === 'walk' ? r.int(1, 3) : r.int(0, 1);
        for (let k = 0; k < rattles; k++) {
          const t = r.range(0.008, 0.045);
          addModes(x, sr, t, [[r.range(900, 2200), 0.015, 0.25 * inten], [r.range(2500, 4000), 0.01, 0.15 * inten]], r);
        }
        addModes(x, sr, toeAt, modes.map(([f, d, a]) => [f * 1.04, d * 0.7, a * 0.4] as const), r);
        break;
      }
      case 'water': {
        // slosh: soft-attack splash + drag + droplets
        const sp = whiteNoise(r, Math.ceil(0.4 * sr));
        sweep(sp, sr, 'lowpass', (t) => 1800 - 1200 * Math.min(1, t / 0.2), 0.9);
        envAD(sp, sr, soft ? 0.04 : r.range(0.012, 0.025), soft ? 0.12 : r.range(0.06, 0.1));
        mixAt(x, sp, sr, 0, 1);
        scrape(x, sr, r, soft ? 0.0 : 0.03, soft ? 0.4 : 0.25, 500, 350, 0.8, 0.5);
        thump(x, sr, 0.005, 110, 70, 0.02, 0.03, 0.3 * inten);
        const drops = Math.floor(r.range(3, 7) * (0.5 + inten));
        for (let k = 0; k < drops; k++) {
          const t = r.range(0.03, 0.38), f = r.range(500, 1600), d = r.range(0.006, 0.02);
          addTone(x, sr, t, d * 4, (tt) => f * (1 + 0.6 * tt / (d * 4)), (tt) => r.range(0.08, 0.25) * Math.exp(-tt / d));
        }
        break;
      }
    }
    return trimTail(fades(normalize(x, 0.9), sr, 0.0005, 0.03), sr);
  };
}

const rustle: Recipe = (sr, r) => {
  const dur = r.range(0.25, 0.4);
  const x = whiteNoise(r, Math.ceil(dur * sr));
  // crinkle: sparse spikes
  for (let i = 0; i < x.length; i++) if (r.next() < 0.0025) x[i] = x[i]! + r.white() * 6;
  sweep(x, sr, 'bandpass', (t) => 1800 + 1500 * Math.sin(Math.PI * t / dur), 0.7);
  envFn(x, sr, (t) => Math.sin(Math.PI * clamp(t / dur, 0, 1)) ** 1.5);
  return fades(normalize(x, 0.9), sr);
};

function breath(kind: 'in' | 'out' | 'in-hard' | 'out-hard' | 'out-shaky'): Recipe {
  return (sr, r) => {
    const hard = kind.endsWith('hard');
    const dur = hard ? r.range(0.35, 0.5) : kind === 'out-shaky' ? r.range(1.1, 1.5) : r.range(0.8, 1.2);
    const n = Math.ceil(dur * sr);
    const src = whiteNoise(r, n);
    let x: Float32Array;
    if (kind.startsWith('in')) {
      // inhale: airy, sibilant-ish, rising
      x = resonate(src, sr, [[r.range(1800, 2400), 1.4, 0.8], [r.range(3800, 4800), 2, 0.5], [r.range(900, 1100), 2, 0.3]]);
      sweep(x, sr, 'highpass', (t) => 400 + 600 * t / dur, 0.7);
    } else {
      // exhale: lower, vowel-ish "hhh"
      x = resonate(src, sr, [[r.range(500, 650), 3, 0.9], [r.range(1300, 1700), 3, 0.6], [r.range(2400, 2800), 3, 0.3]]);
      x = lp1(x, hard ? 3500 : 2000, sr);
    }
    const a = hard ? 0.08 : 0.3 * dur;
    envFn(x, sr, (t) => {
      const u = t / dur;
      const e = u < a / dur ? (u / (a / dur)) : Math.max(0, 1 - (u - a / dur) / (1 - a / dur)) ** 1.6;
      const shake = kind === 'out-shaky' ? 0.55 + 0.45 * Math.sin(TAU * 7.5 * t + Math.sin(TAU * 1.3 * t) * 2) : 1;
      return e * shake;
    });
    if (hard) { // rough, voiced edge
      addTone(x, sr, 0, dur, () => r.range(118, 126), (t) => 0.04 * Math.sin(Math.PI * t / dur));
    }
    return fades(normalize(x, 0.9), sr, 0.005, 0.05);
  };
}

const heartLub: Recipe = (sr, r) => {
  const x = alloc(sr, 0.25);
  thump(x, sr, 0, r.range(62, 70), 38, 0.03, 0.045, 1);
  burst(x, sr, r, 0, 0.1, 'lowpass', 160, 0.8, 0.008, 0.03, 0.5);
  return fades(normalize(x), sr);
};
const heartDub: Recipe = (sr, r) => {
  const x = alloc(sr, 0.2);
  thump(x, sr, 0, r.range(75, 85), 48, 0.02, 0.03, 1);
  burst(x, sr, r, 0, 0.08, 'lowpass', 220, 0.8, 0.005, 0.02, 0.4);
  return fades(normalize(x), sr);
};

const bodyFall: Recipe = (sr, r) => {
  const x = alloc(sr, 1.2);
  scrape(x, sr, r, 0, 0.25, 900, 500, 0.7, 0.4); // cloth
  thump(x, sr, 0.22, 90, 45, 0.03, 0.09, 1); // body
  burst(x, sr, r, 0.22, 0.2, 'lowpass', 500, 0.8, 0.002, 0.05, 0.9);
  clack(x, sr, r, r.range(0.42, 0.5), r.range(1300, 1600), 0.45, 0.02); // the gun hits the floor
  clack(x, sr, r, r.range(0.58, 0.66), r.range(1500, 1800), 0.18, 0.015);
  return fades(normalize(x), sr);
};

// ------------------------------------------------------------------ the Auditor

/**
 * Echolocation click: a dry double "t-tok" from the dish. Broadband transient (localises
 * crisply), a downward micro-chirp, and a palatal ring. The room supplies the echo.
 */
const hunterClick: Recipe = (sr, r) => {
  const x = alloc(sr, 0.09);
  const pitch = r.range(0.94, 1.07);
  const count = r.next() < 0.75 ? 2 : 3;
  let t = 0;
  for (let k = 0; k < count; k++) {
    const a = k === 0 ? 1 : r.range(0.55, 0.85);
    mixAt(x, tick(sr, r, 0.006, 0.0004, 600), sr, t, a);
    addTone(x, sr, t, 0.004, (tt) => (9000 - 6500 * tt / 0.004) * pitch, (tt) => a * 0.7 * (1 - tt / 0.004));
    addModes(x, sr, t, [[2900 * pitch, 0.0035, a * 0.6], [4700 * pitch, 0.0025, a * 0.4], [780 * pitch, 0.006, a * 0.45]], r);
    t += r.range(0.011, 0.017);
  }
  return trimTail(fades(normalize(x), sr, 0, 0.005), sr);
};

/** pipe tock: an ambient sound that is almost, but not quite, its click */
const pipeTock: Recipe = (sr, r) => {
  const x = alloc(sr, 0.25);
  mixAt(x, tick(sr, r, 0.006, 0.0006, 300), sr, 0, 0.8);
  addModes(x, sr, 0, [[r.range(1800, 2300), 0.02, 0.6], [r.range(600, 700), 0.03, 0.5], [r.range(3300, 3700), 0.008, 0.3]], r);
  if (r.next() < 0.5) {
    const t2 = r.range(0.015, 0.03);
    mixAt(x, tick(sr, r, 0.006, 0.0005, 300), sr, t2, 0.4);
    addModes(x, sr, t2, [[r.range(1800, 2300), 0.015, 0.3]], r);
  }
  return trimTail(fades(normalize(x), sr), sr);
};

/** wet, peeling skin release after a footfall */
function peel(out: Float32Array, sr: number, r: Rand, t0: number, len: number, amp: number): void {
  const n = r.int(4, 9);
  for (let k = 0; k < n; k++) {
    const t = t0 + len * Math.pow(r.next(), 0.7);
    const p = tick(sr, r, 0.004, 0.0004, 1500);
    filt(p, sr, 'bandpass', r.range(1800, 4200), 2);
    mixAt(out, p, sr, t, amp * r.range(0.3, 1));
  }
  burst(out, sr, r, t0, len, 'bandpass', r.range(1000, 1500), 1.2, len * 0.2, len * 0.3, amp * 0.25);
}

/** heavy wet footfall; gait: creep (slow, rolling, long peel) / walk / pound (charge) */
function hunterStep(mat: Mat, gait: 'creep' | 'walk' | 'pound'): Recipe {
  const inten = gait === 'creep' ? 0.5 : gait === 'walk' ? 0.8 : 1;
  return (sr, r) => {
    const x = alloc(sr, 0.9);
    const roll = gait === 'creep' ? r.range(0.02, 0.04) : gait === 'walk' ? 0.006 : 0.001;
    thump(x, sr, roll * 0.5, r.range(70, 85), r.range(36, 44), 0.035, gait === 'pound' ? 0.11 : 0.08, 1.0 * inten + 0.2);
    burst(x, sr, r, 0, 0.2, 'lowpass', 260, 0.9, roll + 0.002, 0.04, 0.9 * inten);
    // the slap of wet skin
    burst(x, sr, r, roll, 0.12, 'bandpass', r.range(800, 1300), 1.0, 0.001, gait === 'pound' ? 0.02 : 0.014, 0.8);
    peel(x, sr, r, roll + 0.02, gait === 'creep' ? r.range(0.15, 0.25) : gait === 'walk' ? 0.1 : 0.05, gait === 'creep' ? 0.4 : 0.3);
    if (gait === 'pound') { // a second contact: claws/knuckles
      burst(x, sr, r, r.range(0.03, 0.05), 0.08, 'bandpass', 1800, 1.2, 0.001, 0.01, 0.4);
      drive(x, 1.6);
    }
    if (mat === 'grate') {
      addModes(x, sr, roll, [300, 455, 790, 1210, 1830].map((f, i) => [f * r.range(0.95, 1.05), r.range(0.08, 0.2) / (1 + i * 0.3), 0.5 * inten / (1 + i * 0.4)] as const), r);
    } else if (mat === 'water') {
      const sp = whiteNoise(r, Math.ceil(0.6 * sr));
      sweep(sp, sr, 'lowpass', (t) => 1400 - 900 * Math.min(1, t / 0.3), 0.8);
      envAD(sp, sr, gait === 'pound' ? 0.008 : 0.03, gait === 'pound' ? 0.12 : 0.18);
      mixAt(x, sp, sr, roll, 1.0);
      for (let k = 0; k < 8; k++) {
        const t = r.range(0.04, 0.5), f = r.range(350, 1100), d = r.range(0.008, 0.025);
        addTone(x, sr, t, d * 4, (tt) => f * (1 + 0.5 * tt / (d * 4)), (tt) => r.range(0.05, 0.2) * Math.exp(-tt / d));
      }
    } else if (mat === 'tile') {
      burst(x, sr, r, roll, 0.04, 'bandpass', 2400, 1.5, 0.0005, 0.006, 0.4);
    }
    return trimTail(fades(normalize(x, 0.92), sr, 0.0005, 0.04), sr);
  };
}

/** glottal source: irregular pulse train (vocal fry) */
function fry(sr: number, r: Rand, dur: number, f: (t: number) => number, jitter = 0.08): Float32Array {
  const x = impulseTrain(sr, dur, f, () => r.range(0.6, 1), jitter, r);
  return lp1(x, 1800, sr);
}

/** the throat: a wet, low, rattling draw and release, with the dish faintly singing */
const hunterBreath: Recipe = (sr, r) => {
  const dur = r.range(1.4, 2.0);
  const split = dur * r.range(0.4, 0.5);
  const air = whiteNoise(r, Math.ceil(dur * sr));
  const g = fry(sr, r, dur, (t) => (t < split ? 32 + 10 * t : 46 - 8 * (t - split)), 0.15);
  for (let i = 0; i < air.length; i++) air[i] = air[i]! * 0.35 + g[i]! * 3;
  const formants: Array<[number, number, number]> = [[r.range(160, 200), 4, 1], [r.range(380, 450), 5, 0.7], [r.range(850, 1050), 6, 0.35], [r.range(2200, 2600), 5, 0.12]];
  const x = resonate(air, sr, formants);
  // wet gurgle pops
  for (let k = 0; k < r.int(5, 12); k++) {
    const t = r.range(0.05, dur - 0.1), f = r.range(180, 520), d = r.range(0.006, 0.018);
    addTone(x, sr, t, d * 4, (tt) => f * (1 + 0.8 * tt / (d * 4)), (tt) => r.range(0.1, 0.3) * Math.exp(-tt / d));
  }
  envFn(x, sr, (t) => (t < split ? smoothstep(0, split, t) * 0.7 : (1 - smoothstep(split, dur, t)) * (t - split < 0.08 ? (t - split) / 0.08 : 1)));
  // dish resonance: two close inharmonic partials beating, following the airflow
  const d1 = r.range(1850, 1950), d2 = d1 * r.range(1.37, 1.41);
  addTone(x, sr, 0, dur, (t) => d1 + 6 * Math.sin(TAU * 0.7 * t), (t) => 0.035 * Math.sin(Math.PI * t / dur) ** 2);
  addTone(x, sr, 0, dur, () => d2, (t) => 0.02 * Math.sin(Math.PI * t / dur) ** 3);
  return fades(normalize(x, 0.9), sr, 0.01, 0.08);
};

/**
 * The constant presence (signature loop, body layer): a low wet throat drawing slow, irregular breaths through the
 * dish. Two to four breaths in ~12 s with uneven gaps, so its rhythm is never a metronome. Dark at the bottom (throat
 * resonance ~120-450 Hz) with enough air in the 1.5-3 kHz band to localise once the distance filter opens. Seamless.
 */
const hunterPresenceLoop: Recipe = (sr, r) => {
  const dur = 12.5;
  const x = alloc(sr, dur + 0.8);
  let t = r.range(0.1, 0.4);
  while (t < dur) {
    const len = r.range(1.7, 2.9);
    const split = len * r.range(0.38, 0.5);
    const air = whiteNoise(r, Math.ceil(len * sr));
    const f0 = r.range(24, 34);
    const g = fry(sr, r, len, (tt) => (tt < split ? f0 + 8 * tt : f0 + 12 - 7 * (tt - split)), 0.22);
    for (let i = 0; i < air.length; i++) air[i] = air[i]! * 0.42 + g[i]! * 3.2;
    const y = resonate(air, sr, [[r.range(110, 135), 4, 1.2], [r.range(290, 340), 5, 0.9], [r.range(600, 700), 5, 0.45], [r.range(1500, 1800), 4, 0.22], [r.range(2500, 2900), 4, 0.14]]);
    // wet: the throat catches and bubbles
    for (let k = 0; k < r.int(4, 10); k++) {
      const tt = r.range(0.05, len - 0.1), f = r.range(160, 480), d = r.range(0.008, 0.02);
      addTone(y, sr, tt, d * 4, (u) => f * (1 + 0.9 * u / (d * 4)), (u) => r.range(0.12, 0.3) * Math.exp(-u / d));
    }
    envFn(y, sr, (tt) => (tt < split ? 0.2 + 0.55 * smoothstep(0, split, tt) : 0.2 + 0.8 * (1 - smoothstep(split, len, tt)) * Math.min(1, (tt - split) / 0.1 + 0.4)));
    mixAt(x, y, sr, t, r.range(0.7, 1));
    t += len + (r.next() < 0.25 ? r.range(0.6, 1.0) : r.range(0.1, 0.45));
  }
  // a continuous wet rattle and air under it all (the throat never quite closes): the presence never drops out on its
  // own, so a silence always means it stopped to listen
  const bed = fry(sr, r, dur + 0.8, (tt) => 19 + 3 * Math.sin(TAU * 0.13 * tt), 0.3);
  const bedAir = whiteNoise(r, bed.length);
  for (let i = 0; i < bed.length; i++) bed[i] = bed[i]! * 2.5 + bedAir[i]! * 0.25;
  const bedY = resonate(bed, sr, [[r.range(110, 130), 5, 1], [r.range(300, 340), 6, 0.6], [r.range(1300, 1600), 3, 0.25], [r.range(2400, 2800), 3, 0.12]]);
  envFn(bedY, sr, (tt) => 0.75 + 0.25 * Math.sin(TAU * 0.11 * tt + 1.3));
  mixAt(x, bedY, sr, 0, 1.1);
  return normalize(makeLoop(x, sr, 0.6), 0.9);
};

/**
 * The presence's near layer: the detail you only hear close: saliva and lip ticks, the skin of the dish shifting,
 * small cracks in the joints, the dish faintly singing with the airflow. Irregular clusters, seamless (~9 s).
 */
const hunterPresenceDetail: Recipe = (sr, r) => {
  const dur = 9.3;
  const x = alloc(sr, dur + 0.5);
  let t = 0.05;
  while (t < dur) {
    const n = r.int(2, 6);
    for (let k = 0; k < n; k++) {
      const tt = t + r.range(0, 0.35), kind = r.next();
      if (kind < 0.45) { // wet tick (saliva / lip)
        const p = tick(sr, r, 0.006, 0.0006, 1200);
        filt(p, sr, 'bandpass', r.range(1800, 4200), 2.5);
        mixAt(x, p, sr, tt, r.range(0.3, 0.8));
      } else if (kind < 0.75) { // skin peel
        peel(x, sr, r, tt, r.range(0.08, 0.2), r.range(0.25, 0.5));
      } else { // a joint cracks quietly
        addModes(x, sr, tt, [[r.range(1500, 3000), 0.003, r.range(0.3, 0.7)], [r.range(260, 420), 0.012, 0.35]], r);
        mixAt(x, tick(sr, r, 0.004, 0.0004, 900), sr, tt, 0.3);
      }
    }
    t += r.range(0.35, 1.3);
  }
  // the dish singing faintly with the airflow (two close partials beating)
  const d1 = r.range(1850, 1950);
  addTone(x, sr, 0, dur + 0.5, (tt) => d1 + 7 * Math.sin(TAU * 0.6 * tt), (tt) => 0.05 * (0.5 + 0.5 * Math.sin(TAU * 0.21 * tt)) ** 2);
  addTone(x, sr, 0, dur + 0.5, () => d1 * 1.39, (tt) => 0.03 * (0.5 + 0.5 * Math.sin(TAU * 0.17 * tt + 1)) ** 3);
  return normalize(makeLoop(x, sr, 0.4), 0.85);
};

/**
 * The charge shriek (telegraph): nothing else in the game sounds like it. Two parts, ~1.2 s, hard stop:
 *  A (0.0-0.5 s) a torn, rising call: a rough voiced source climbing 170 -> 520 Hz with period-doubling (the tear),
 *    formants at 0.9/1.9/2.9/3.7 kHz and granular noise in 2-4 kHz;
 *  B (0.55 s-end) after a catch in the throat, a higher screech (600 -> 780 Hz, vibrato, 40 Hz roughness) with strong
 *    1.5-4 kHz energy for localisation, a growl an octave and a half under it for body, and the dish whistling.
 */
const hunterShriek: Recipe = (sr, r) => {
  const dur = r.range(1.15, 1.3);
  const x = alloc(sr, dur + 0.05);
  // intake through the dish
  const intake = whiteNoise(r, Math.ceil(0.12 * sr));
  sweep(intake, sr, 'bandpass', (t) => 900 + 2800 * (t / 0.12), 2.5);
  envFn(intake, sr, (t) => smoothstep(0, 0.11, t));
  mixAt(x, intake, sr, 0, 0.45);
  const voice = (t0: number, len: number, f: (t: number) => number, formants: Array<[number, number, number]>, tearHz: number, gain: number, env: (t: number) => number): void => {
    let k = 0;
    const src = impulseTrain(sr, len, f, () => ((k++ & 1) ? r.range(0.35, 0.6) : 1), 0.035, r); // period doubling = the tear
    const y = resonate(src, sr, formants);
    const n = whiteNoise(r, y.length);
    filt(n, sr, 'bandpass', 2800, 0.9);
    let gr = 1;
    for (let i = 0; i < y.length; i++) {
      if (i % 37 === 0) gr = r.next() < 0.55 ? r.range(0.5, 1) : r.range(0, 0.2);
      const tt = i / sr;
      y[i] = (y[i]! * (1 + 0.45 * Math.sin(TAU * tearHz * tt)) + n[i]! * gr * 0.3) * env(tt);
    }
    drive(y, 2.6);
    mixAt(x, y, sr, t0, gain);
  };
  // A: rising, torn
  const la = 0.5;
  voice(0.08, la, (t) => 170 + 350 * Math.pow(t / la, 0.8), [[r.range(850, 950), 6, 0.8], [r.range(1800, 2000), 7, 1], [r.range(2800, 3000), 8, 0.8], [r.range(3600, 3900), 8, 0.6], [260, 3, 0.2]], 31,
    0.85, (t) => smoothstep(0, 0.12, t) * (t > la - 0.05 ? Math.max(0, (la - t) / 0.05) : 1));
  // B: the screech
  const tb = 0.58, lb = dur - tb;
  voice(tb, lb, (t) => (600 + 180 * smoothstep(0, lb, t)) * (1 + 0.03 * Math.sin(TAU * 6.5 * t)), [[r.range(1450, 1600), 7, 1.1], [r.range(2300, 2500), 8, 1.2], [r.range(3200, 3400), 9, 1], [r.range(4100, 4300), 9, 0.4], [r.range(700, 800), 5, 0.3]], 41,
    1, (t) => smoothstep(0, 0.05, t));
  // body: the growl under B, and a sub push
  addTone(x, sr, tb, lb, (t) => 230 + 40 * smoothstep(0, lb, t) + 6 * Math.sin(TAU * 13 * t), (t) => 0.09 * smoothstep(0, 0.08, t) * (1 + 0.5 * Math.sin(TAU * 41 * t)));
  addTone(x, sr, 0.1, dur - 0.1, (t) => 62 + 12 * smoothstep(0, dur, t), (t) => 0.08 * smoothstep(0, 0.3, t));
  // the dish whistle rising underneath: thin, wrong
  addTone(x, sr, 0.3, dur - 0.3, (t) => 2900 + 600 * (t / (dur - 0.3)) + 60 * Math.sin(TAU * 7 * t), (t) => 0.08 * smoothstep(0, 0.3, t));
  // crescendo, then a hard stop
  envFn(x, sr, (t) => (0.55 + 0.45 * smoothstep(0.1, dur - 0.1, t)) * (t > dur - 0.02 ? Math.max(0, (dur - t) / 0.02) : 1));
  return normalize(x, 0.95);
};

/** stagger: the clicks stumble and slow, a gargled descending moan, the dish warbles like a struck bowl */
const hunterStagger: Recipe = (sr, r) => {
  const dur = r.range(1.3, 1.6);
  const x = alloc(sr, dur + 0.6);
  burst(x, sr, r, 0, 0.15, 'lowpass', 1600, 0.8, 0.001, 0.03, 0.8); // squelch
  const stumble = impulseTrain(sr, dur * 0.7, (t) => 45 * Math.exp(-t / 0.25) + 3, () => r.range(0.3, 1), 0.35, r);
  mixAt(x, resonate(stumble, sr, [[2600, 5, 1], [4200, 6, 0.5], [700, 4, 0.6]]), sr, 0.02, 1.2);
  const g = fry(sr, r, dur, (t) => 85 * Math.exp(-t / 0.7) + 28, 0.2);
  const moan = resonate(g, sr, [[r.range(500, 600), 4, 1], [r.range(900, 1100), 5, 0.7], [r.range(2100, 2400), 6, 0.3]]);
  // wet amplitude flutter
  envFn(moan, sr, (t) => smoothstep(0, 0.1, t) * (1 - smoothstep(dur * 0.5, dur, t)) * (0.6 + 0.4 * Math.sin(TAU * 23 * t + Math.sin(TAU * 3 * t) * 3)));
  mixAt(x, moan, sr, 0.08, 2.5);
  const b = r.range(1250, 1350);
  addModes(x, sr, 0.03, [[b, 0.5, 0.25], [b * 1.047, 0.45, 0.25], [b * 2.71, 0.2, 0.1]], r);
  return trimTail(fades(normalize(x, 0.92), sr, 0.001, 0.1), sr);
};

/**
 * Attack wind-up tell (0.6-1.0 s before the strike): a wet, rattling intake through the throat, then the joints of the
 * arm cracking as it draws back (two or three heavy cracks with body), then held breath. No tonal sweep.
 */
const hunterWindup: Recipe = (sr, r) => {
  const x = alloc(sr, 0.75);
  const len = r.range(0.32, 0.38);
  const air = whiteNoise(r, Math.ceil(len * sr));
  sweep(air, sr, 'bandpass', (t) => 700 + 2200 * t / len, 1.4);
  const g = fry(sr, r, len, (t) => 32 + 30 * t / len, 0.25);
  for (let i = 0; i < air.length; i++) air[i] = air[i]! * 1.2 + g[i]! * 2.5;
  const intake = resonate(air, sr, [[r.range(220, 280), 4, 0.8], [r.range(560, 660), 5, 0.8], [r.range(1100, 1300), 5, 0.7], [r.range(2300, 2700), 5, 0.6]]);
  for (let k = 0; k < r.int(5, 9); k++) { // wet catches
    const t = r.range(0.03, len - 0.04), f = r.range(200, 600), d = r.range(0.006, 0.015);
    addTone(intake, sr, t, d * 4, (u) => f * (1 + 0.8 * u / (d * 4)), (u) => r.range(0.15, 0.35) * Math.exp(-u / d));
  }
  envFn(intake, sr, (t) => smoothstep(0, len * 0.8, t) * (t > len - 0.03 ? Math.max(0, (len - t) / 0.03) : 1));
  mixAt(x, intake, sr, 0, 1);
  let t = len - 0.02;
  for (let k = 0; k < r.int(2, 3); k++) { // the joints: heavy cracks with body
    const a = r.range(0.75, 1);
    mixAt(x, tick(sr, r, 0.008, 0.0008, 500), sr, t, 0.9 * a);
    addModes(x, sr, t, [[r.range(170, 240), 0.03, 0.7 * a], [r.range(520, 760), 0.014, 0.7 * a], [r.range(1700, 2600), 0.006, 0.9 * a], [r.range(3200, 4200), 0.003, 0.5 * a]], r);
    thump(x, sr, t, 120, 70, 0.01, 0.03, 0.5 * a);
    t += r.range(0.06, 0.11);
  }
  drive(x, 1.4);
  return trimTail(fades(normalize(x, 0.9), sr, 0.002, 0.02), sr);
};

/**
 * The strike. It lands IMMEDIATELY (the death cut follows 0.14 s after this sound starts, so everything that matters is
 * in the first 0.13 s): a sub-heavy body blow, bone giving way (irregular grains, not a regular buzz), a wet splat.
 */
const hunterStrike: Recipe = (sr, r) => {
  const x = alloc(sr, 0.7);
  const hit = 0.004;
  thump(x, sr, hit, 70, 32, 0.03, 0.12, 0.8); // sub
  thump(x, sr, hit, 170, 75, 0.012, 0.05, 0.8); // body
  const crunch = whiteNoise(r, Math.ceil(0.12 * sr));
  let g = 0, next = 0;
  for (let i = 0; i < crunch.length; i++) {
    if (i >= next) { g = r.next() < 0.55 ? r.range(0.4, 1) : 0.05; next = i + r.int(30, 260); }
    crunch[i] = crunch[i]! * g;
  }
  filt(crunch, sr, 'bandpass', 2000, 0.6);
  envAD(crunch, sr, 0.001, 0.045);
  mixAt(x, crunch, sr, hit + 0.006, 2.2);
  burst(x, sr, r, hit, 0.25, 'lowpass', 2200, 0.8, 0.001, 0.06, 1.4); // wet splat
  burst(x, sr, r, hit + 0.002, 0.15, 'bandpass', 900, 0.9, 0.0005, 0.03, 1.2); // flesh slap
  burst(x, sr, r, hit + r.range(0.03, 0.06), 0.12, 'bandpass', 700, 1.2, 0.001, 0.03, 0.5); // a second, wetter slap
  drive(x, 1.7);
  return fades(normalize(x), sr, 0.0005, 0.05);
};

/** a bullet hitting the creature */
const fleshHit: Recipe = (sr, r) => {
  const x = alloc(sr, 0.5);
  thump(x, sr, 0, 120, 55, 0.012, 0.04, 1);
  burst(x, sr, r, 0, 0.15, 'lowpass', 2200, 0.8, 0.0005, 0.03, 1);
  for (let k = 0; k < r.int(4, 9); k++) { // spatter
    const t = r.range(0.05, 0.35);
    burst(x, sr, r, t, 0.03, 'bandpass', r.range(1500, 3500), 1.5, 0.0005, 0.005, r.range(0.1, 0.3));
  }
  // the dish rings when hit
  addModes(x, sr, 0.002, [[r.range(1700, 1900), 0.25, 0.25], [r.range(2550, 2700), 0.18, 0.15]], r);
  return trimTail(fades(normalize(x), sr), sr);
};

/** bullet impact on a hard surface */
const ricochet: Recipe = (sr, r) => {
  const x = alloc(sr, 0.5);
  mixAt(x, tick(sr, r, 0.02, 0.003, 800), sr, 0, 1);
  burst(x, sr, r, 0, 0.12, 'bandpass', r.range(1500, 3000), 0.9, 0.0003, 0.02, 0.6); // spall
  if (r.next() < 0.45) { // whine
    const f0 = r.range(2500, 4200);
    addTone(x, sr, 0.005, 0.3, (t) => f0 * (1 - 0.35 * t / 0.3), (t) => 0.25 * Math.exp(-t / 0.09));
  }
  return trimTail(fades(normalize(x, 0.85), sr), sr);
};

const hunterJoint: Recipe = (sr, r) => {
  const x = alloc(sr, 0.2);
  for (let k = 0; k < r.int(2, 5); k++) {
    const t = r.range(0, 0.07);
    addModes(x, sr, t, [[r.range(1400, 3200), 0.0025, r.range(0.4, 1)], [r.range(250, 450), 0.008, 0.4]], r);
    mixAt(x, tick(sr, r, 0.003, 0.0003, 1000), sr, t, 0.5);
  }
  return trimTail(fades(normalize(x, 0.9), sr), sr);
};
const hunterSkin: Recipe = (sr, r) => {
  const dur = r.range(0.25, 0.45);
  const x = whiteNoise(r, Math.ceil(dur * sr));
  let g = 0;
  for (let i = 0; i < x.length; i++) { if (i % 140 === 0) g = r.next() < 0.5 ? r.range(0.2, 1) : 0.05; x[i] = x[i]! * g; }
  filt(x, sr, 'lowpass', 1500, 0.8);
  envFn(x, sr, (t) => Math.sin(Math.PI * t / dur));
  peel(x, sr, r, 0.02, dur * 0.8, 0.5);
  return fades(normalize(x, 0.85), sr);
};

// ------------------------------------------------------------------ doors and machines

/** stick-slip hinge creak through a door-body resonator */
function creak(sr: number, r: Rand, dur: number, rate0: number, rate1: number, body: number): Float32Array {
  let rt = rate0;
  const tr = impulseTrain(sr, dur, (t) => { rt += (r.next() - 0.5) * 12; rt = clamp(rt, Math.min(rate0, rate1) * 0.6, Math.max(rate0, rate1) * 1.3); return rt + (rate1 - rate0) * t / dur; }, () => r.range(0.5, 1), 0.04, r);
  const y = resonate(tr, sr, [[body, 8, 1], [body * 1.83, 9, 0.6], [body * 3.1, 10, 0.35], [body * 5.4, 10, 0.2]]);
  envFn(y, sr, (t) => Math.sin(Math.PI * clamp(t / dur, 0, 1)) ** 0.6);
  return y;
}

const doorOpen: Recipe = (sr, r) => {
  const x = alloc(sr, 1.3);
  clack(x, sr, r, 0.005, r.range(1100, 1300), 0.8, 0.018, [1, 2.2, 3.6]);
  mixAt(x, creak(sr, r, r.range(0.6, 0.85), r.range(70, 110), r.range(140, 200), r.range(380, 520)), sr, 0.1, 0.5);
  burst(x, sr, r, 0.1, 0.8, 'lowpass', 400, 0.7, 0.3, 0.3, 0.12); // air moving
  return trimTail(fades(normalize(x, 0.9), sr, 0.001, 0.05), sr);
};
const doorClose: Recipe = (sr, r) => {
  const x = alloc(sr, 1.2);
  mixAt(x, creak(sr, r, r.range(0.25, 0.4), r.range(150, 200), r.range(80, 110), r.range(380, 520)), sr, 0, 0.35);
  const hit = r.range(0.38, 0.45);
  thump(x, sr, hit, 120, 70, 0.015, 0.06, 0.9);
  clack(x, sr, r, hit + 0.008, r.range(1200, 1400), 0.7, 0.02);
  addModes(x, sr, hit, [[r.range(170, 190), 0.18, 0.3], [r.range(290, 320), 0.14, 0.25], [r.range(610, 660), 0.1, 0.15]], r);
  return trimTail(fades(normalize(x, 0.9), sr, 0.001, 0.05), sr);
};
function doorImpact(sr: number, r: Rand, x: Float32Array, t: number, amp: number): void {
  thump(x, sr, t, 110, 48, 0.02, 0.1, 1.2 * amp);
  burst(x, sr, r, t, 0.2, 'lowpass', 1500, 0.7, 0.0005, 0.03, 0.9 * amp);
  const panel = [110, 167, 289, 433, 712, 1170, 1730].map((f, i) => [f * r.range(0.96, 1.04), r.range(0.3, 0.8) / (1 + i * 0.25), amp * 0.45 / (1 + i * 0.35)] as const);
  addModes(x, sr, t, panel, r);
}
const doorSlam: Recipe = (sr, r) => {
  const x = alloc(sr, 1.8);
  doorImpact(sr, r, x, 0.01, 1);
  for (let k = 0; k < 3; k++) clack(x, sr, r, 0.06 + k * r.range(0.04, 0.07), r.range(1500, 2200), 0.3 / (k + 1), 0.01); // latch rattle
  drive(x, 1.5);
  return trimTail(fades(normalize(x), sr, 0.0005, 0.1), sr);
};
const doorBash: Recipe = (sr, r) => {
  const x = alloc(sr, 2.0);
  doorImpact(sr, r, x, 0.01, 1);
  doorImpact(sr, r, x, r.range(0.09, 0.14), 0.8); // the door hits the wall
  const crunch = whiteNoise(r, Math.ceil(0.25 * sr));
  let g = 0;
  for (let i = 0; i < crunch.length; i++) { if (i % 120 === 0) g = r.next() < 0.5 ? r.range(0.3, 1) : 0; crunch[i] = crunch[i]! * g; }
  filt(crunch, sr, 'bandpass', 2000, 0.7);
  envAD(crunch, sr, 0.001, 0.06);
  mixAt(x, crunch, sr, 0.012, 0.7);
  addTone(x, sr, 0.02, 0.9, (t) => 70 - 20 * t, (t) => 0.3 * Math.exp(-t / 0.3)); // metal stress groan
  drive(x, 1.8);
  return trimTail(fades(normalize(x), sr, 0.0005, 0.1), sr);
};
const doorLocked: Recipe = (sr, r) => {
  const x = alloc(sr, 0.75);
  const n = r.int(3, 4);
  let t = 0.005;
  for (let k = 0; k < n; k++) {
    clack(x, sr, r, t, r.range(1700, 2100), r.range(0.5, 1), 0.012, [1, 1.75, 2.8]);
    thump(x, sr, t, 160, 110, 0.01, 0.02, 0.3);
    t += r.range(0.1, 0.16);
  }
  return trimTail(fades(normalize(x, 0.9), sr), sr);
};

/**
 * A relay thrown: a heavy contactor slams in, the contacts arc and crackle for about a second (dense, then sparser,
 * with a sizzle at the mains rate), and the transformer thrum swells in under it (the hum loop takes over at +0.3 s).
 */
const relayClunk: Recipe = (sr, r) => {
  const x = alloc(sr, 2.0);
  // armature slam: heavy
  thump(x, sr, 0.0, 95, 45, 0.025, 0.12, 1.4);
  addModes(x, sr, 0.0, [180, 240, 520, 880, 1460, 2300, 3400].map((f, i) => [f * r.range(0.96, 1.04), r.range(0.15, 0.5) / (1 + i * 0.3), 0.55 / (1 + i * 0.3)] as const), r);
  burst(x, sr, r, 0.0, 0.1, 'highpass', 2500, 0.7, 0.0003, 0.008, 0.8);
  clack(x, sr, r, r.range(0.025, 0.04), r.range(900, 1100), 0.4, 0.02); // contact bounce
  // the arc: snaps dense at first, then sparser, ~1.1 s
  const arcLen = r.range(1.0, 1.2);
  let t = 0.01;
  while (t < arcLen) {
    const u = t / arcLen;
    const n = Math.ceil(r.range(0.0008, 0.004) * sr);
    const snap = whiteNoise(r, n);
    envAD(snap, sr, 0.0001, n / sr / 3);
    filt(snap, sr, 'highpass', r.range(1500, 3500), 0.7);
    mixAt(x, snap, sr, t, r.range(0.25, 1) * (1 - 0.6 * u) * (r.next() < 0.08 ? 1.8 : 1));
    t += r.range(0.002, 0.012) + u * u * r.range(0.01, 0.07);
  }
  const sizzle = whiteNoise(r, Math.ceil(arcLen * sr));
  filt(sizzle, sr, 'bandpass', 4200, 0.8);
  envFn(sizzle, sr, (tt) => (0.5 + 0.5 * Math.abs(Math.sin(TAU * 50 * tt))) * Math.exp(-tt / 0.45) * smoothstep(0, 0.01, tt));
  mixAt(x, sizzle, sr, 0.01, 0.35);
  // transformer thrum swelling in (100 Hz magnetostriction)
  addTone(x, sr, 0.05, 1.9, () => 100, (tt) => 0.24 * smoothstep(0, 0.5, tt) * (1 - smoothstep(1.3, 1.9, tt)));
  addTone(x, sr, 0.05, 1.9, () => 200, (tt) => 0.09 * smoothstep(0, 0.5, tt) * (1 - smoothstep(1.3, 1.9, tt)));
  drive(x, 1.3);
  return fades(normalize(x), sr, 0.0005, 0.1);
};

/** relay hum loop: 50 Hz mains through a transformer: 100 Hz dominant, harmonics, a faint buzz. exactly 2 s (seamless) */
const relayHumLoop: Recipe = (sr, r) => {
  const n = Math.round(sr * 2);
  const x = new Float32Array(n);
  const harm: Array<[number, number]> = [[50, 0.25], [100, 1], [150, 0.18], [200, 0.45], [300, 0.22], [400, 0.12], [500, 0.06], [600, 0.05], [800, 0.025], [1000, 0.015]];
  for (const [f, a] of harm) {
    const ph = r.next() * TAU;
    const am = r.range(0.05, 0.15);
    for (let i = 0; i < n; i++) { const t = i / sr; x[i] = x[i]! + a * (1 + am * Math.sin(TAU * 0.5 * t + ph)) * Math.sin(TAU * f * t + ph); }
  }
  // buzz: noise gated at 100 Hz, made periodic by building 0.5 s of noise and tiling
  const base = whiteNoise(r, Math.round(sr * 0.5));
  filt(base, sr, 'bandpass', 3200, 0.8);
  for (let i = 0; i < n; i++) { const t = i / sr; x[i] = x[i]! + 0.25 * base[i % base.length]! * Math.abs(Math.sin(TAU * 50 * t)) ** 12; }
  return normalize(x, 0.9);
};

/**
 * Wayfinding beacon of an unthrown relay: a slow electrical arc. A dry snap, a short 100 Hz-gated buzz (the arc),
 * and two or three crackles after it. Mid-band (300 Hz..5 kHz) so it survives the occlusion low-pass as a dull tick.
 */
const relayBeacon: Recipe = (sr, r) => {
  const x = alloc(sr, 0.42);
  mixAt(x, tick(sr, r, 0.012, 0.0015, 1800), sr, 0, 0.7);
  const len = r.range(0.07, 0.1);
  const arc = whiteNoise(r, Math.ceil(len * sr));
  filt(arc, sr, 'bandpass', r.range(2300, 2900), 1.1);
  const ph = r.next();
  for (let i = 0; i < arc.length; i++) {
    const t = i / sr;
    arc[i] = arc[i]! * Math.abs(Math.sin(TAU * (100 * t + ph))) ** 6 * Math.min(1, t / 0.004) * Math.exp(-t / (len * 0.6));
  }
  mixAt(x, arc, sr, 0.004, 1.0);
  addTone(x, sr, 0.004, len, (t) => 100 + 2 * t, (t) => 0.22 * Math.min(1, t / 0.005) * Math.exp(-t / (len * 0.5)));
  addTone(x, sr, 0.004, len, () => 200, (t) => 0.12 * Math.exp(-t / (len * 0.4)));
  let t = len + r.range(0.03, 0.06);
  for (let k = 0; k < r.int(2, 3); k++) { mixAt(x, tick(sr, r, 0.006, 0.0008, 2500), sr, t, r.range(0.15, 0.3)); t += r.range(0.025, 0.07); }
  hp1(x, 180, sr);
  return trimTail(fades(normalize(x, 0.9), sr), sr);
};

/** the powered lift panel: a soft, slightly sour two-tone tick (quieter and duller than the call chime) */
const liftChime: Recipe = (sr, r) => {
  const x = alloc(sr, 1.6);
  const sour = r.range(0.988, 0.996);
  clack(x, sr, r, 0, 3100, 0.12, 0.003, [1, 1.6]);
  bell(x, sr, 0.004, 1046 * sour, 0.55, 0.22);
  bell(x, sr, 0.004, 1568 * sour, 0.18, 0.12);
  lp1(x, 3800, sr);
  return trimTail(fades(normalize(x, 0.8), sr), sr);
};

const panelDenied: Recipe = (sr, r) => {
  const x = alloc(sr, 0.5);
  const f0 = r.range(172, 188), len = r.range(0.11, 0.13);
  for (let k = 0; k < 2; k++) {
    const t0 = k * (len + r.range(0.05, 0.07));
    for (const [h, a] of [[1, 1], [3, 0.33], [5, 0.2], [7, 0.14]] as const) addTone(x, sr, t0, len, () => f0 * h * (1 + 0.003 * k), (t) => a * Math.min(1, t / 0.005) * (t > len - 0.01 ? (len - t) / 0.01 : 1));
  }
  lp1(x, 2500, sr);
  return fades(normalize(x, 0.8), sr);
};

function bell(x: Float32Array, sr: number, t0: number, fc: number, amp: number, decay: number): void {
  const ratio = 3.5, idx0 = 4;
  addTone(x, sr, t0, decay * 5, (t) => fc + fc * ratio * idx0 * Math.exp(-t / (decay * 0.3)) * Math.cos(TAU * fc * ratio * t) * 0.02, (t) => amp * Math.min(1, t / 0.002) * Math.exp(-t / decay));
  addTone(x, sr, t0, decay * 3, () => fc * 2.76, (t) => amp * 0.25 * Math.exp(-t / (decay * 0.4)));
  addTone(x, sr, t0, decay * 2, () => fc * 5.4, (t) => amp * 0.1 * Math.exp(-t / (decay * 0.2)));
}
const liftCall: Recipe = (sr, r) => {
  const x = alloc(sr, 2.6);
  clack(x, sr, r, 0, 2400, 0.3, 0.004, [1, 1.6]); // the button
  const sour = r.range(0.985, 0.995);
  bell(x, sr, 0.15, 784 * sour, 0.8, 0.5);
  bell(x, sr, 0.62, 622 * sour, 0.8, 0.7);
  return trimTail(fades(normalize(x, 0.85), sr), sr);
};

/** lift machinery loop: motor, gear whine, cable rumble, sheave ticks. 4 s seamless */
const liftLoop: Recipe = (sr, r) => {
  const dur = 4.5;
  const n = Math.ceil(dur * sr);
  const x = new Float32Array(n);
  for (let h = 1; h <= 8; h++) addTone(x, sr, 0, dur, (t) => 46 * h * (1 + 0.004 * Math.sin(TAU * 0.5 * t)), () => 0.5 / h);
  addTone(x, sr, 0, dur, (t) => 380 + 6 * Math.sin(TAU * 0.25 * t), () => 0.05);
  addTone(x, sr, 0, dur, (t) => 760 + 12 * Math.sin(TAU * 0.25 * t), () => 0.02);
  const rumble = brownNoise(r, n);
  lp1(rumble, 180, sr);
  mixAt(x, rumble, sr, 0, 0.9);
  for (let t = 0; t < dur; t += 1 / 4 + r.range(-0.01, 0.01)) addModes(x, sr, t, [[r.range(600, 900), 0.02, 0.06], [r.range(1500, 2000), 0.01, 0.03]], r);
  for (let k = 0; k < 3; k++) mixAt(x, creak(sr, r, r.range(0.3, 0.6), 40, 70, r.range(250, 400)), sr, r.range(0.2, 3.5), 0.15);
  lp1(x, 4000, sr);
  return normalize(makeLoop(x, sr, 0.5), 0.9);
};
const liftAccent: Recipe = (sr, r) => {
  const x = alloc(sr, 1.0);
  clack(x, sr, r, 0, r.range(300, 400), 0.8, 0.12, [1, 1.9, 3.2, 4.7]);
  mixAt(x, creak(sr, r, 0.5, 50, 80, r.range(280, 360)), sr, 0.05, 0.4);
  return trimTail(fades(normalize(x, 0.9), sr), sr);
};
const liftArrive: Recipe = (sr, r) => {
  const x = alloc(sr, 3.0);
  // brake squeal
  const f0 = r.range(1600, 1900);
  addTone(x, sr, 0, 0.7, (t) => f0 * (1 + 0.01 * Math.sin(TAU * 31 * t)) * (1 - 0.05 * t), (t) => 0.3 * smoothstep(0, 0.05, t) * (1 - smoothstep(0.4, 0.7, t)));
  scrape(x, sr, r, 0, 0.7, 2500, 1800, 2.0, 0.3);
  // clang
  const hit = 0.62;
  thump(x, sr, hit, 80, 38, 0.03, 0.18, 1.3);
  addModes(x, sr, hit, [82, 131, 197, 289, 461, 733, 1180].map((f, i) => [f * r.range(0.97, 1.03), r.range(0.6, 1.4) / (1 + i * 0.2), 0.5 / (1 + i * 0.25)] as const), r);
  burst(x, sr, r, hit, 0.2, 'lowpass', 2000, 0.7, 0.0005, 0.04, 0.8);
  for (let k = 0; k < 6; k++) clack(x, sr, r, hit + 0.1 + k * r.range(0.05, 0.09), r.range(900, 1600), 0.15 / (1 + k * 0.3), 0.015); // chain rattle
  drive(x, 1.4);
  return trimTail(fades(normalize(x), sr, 0.001, 0.2), sr);
};

const genericImpact: Recipe = (sr, r) => {
  const x = alloc(sr, 0.4);
  burst(x, sr, r, 0, 0.3, 'lowpass', 1200, 0.7, 0.001, 0.04, 1);
  thump(x, sr, 0, 120, 70, 0.02, 0.04, 0.5);
  return trimTail(fades(normalize(x, 0.9), sr), sr);
};

// ------------------------------------------------------------------ ambience

const drip: Recipe = (sr, r) => {
  const x = alloc(sr, 0.25);
  const f = r.range(900, 2200), d = r.range(0.012, 0.03);
  addTone(x, sr, 0.001, d * 5, (t) => f * (1 + 1.2 * Math.min(1, t / (d * 2))), (t) => Math.exp(-t / d));
  mixAt(x, tick(sr, r, 0.003, 0.0003, 3000), sr, 0, 0.25);
  return trimTail(fades(normalize(x, 0.9), sr), sr);
};
const pipeTick: Recipe = (sr, r) => {
  const x = alloc(sr, 0.9);
  let t = 0;
  for (let k = 0; k < r.int(2, 5); k++) {
    addModes(x, sr, t, [[r.range(2200, 4800), 0.006, r.range(0.4, 1)], [r.range(900, 1300), 0.01, 0.3]], r);
    t += r.range(0.05, 0.25);
  }
  return trimTail(fades(normalize(x, 0.9), sr), sr);
};
/** distant structural groan: slowly gliding low resonances excited by soft noise, stick-slip creak in the middle */
const groan: Recipe = (sr, r) => {
  const dur = r.range(3.5, 5.5);
  const n = Math.ceil(dur * sr);
  const ex = brownNoise(r, n);
  const x = new Float32Array(n);
  const res: Array<[number, number]> = [[r.range(40, 55), -0.2], [r.range(95, 125), -0.15], [r.range(210, 260), 0.1], [r.range(420, 520), -0.05]];
  for (const [f, glide] of res) {
    const y = ex.slice();
    sweep(y, sr, 'bandpass', (t) => f * (1 + glide * t / dur), 18);
    for (let i = 0; i < n; i++) x[i] = x[i]! + y[i]!;
  }
  mixAt(x, creak(sr, r, dur * 0.4, 18, 32, r.range(300, 450)), sr, dur * r.range(0.2, 0.4), 0.15);
  envFn(x, sr, (t) => Math.sin(Math.PI * t / dur) ** 1.5);
  return fades(normalize(x, 0.9), sr, 0.05, 0.2);
};
/** a distant wet slap: ambiguous, could be it */
const distantSlap: Recipe = (sr, r) => {
  const x = alloc(sr, 0.5);
  burst(x, sr, r, 0, 0.1, 'bandpass', r.range(700, 1100), 1.0, 0.002, 0.018, 1);
  thump(x, sr, 0, 80, 45, 0.03, 0.05, 0.5);
  peel(x, sr, r, 0.02, 0.12, 0.25);
  lp1(x, 2500, sr);
  return trimTail(fades(normalize(x, 0.9), sr), sr);
};

/** seamless noise loops for room tone / scoring beds */
const airLoop: Recipe = (sr, r) => normalize(makeLoop(pinkNoise(r, Math.ceil(8.5 * sr)), sr, 0.5), 0.9);
const rumbleLoop: Recipe = (sr, r) => {
  const x = brownNoise(r, Math.ceil(8.5 * sr));
  hp1(x, 18, sr);
  return normalize(makeLoop(x, sr, 0.5), 0.9);
};
/** server fan whine + hiss loop (2 s, tones at integer multiples of 0.5 Hz so it loops) */
const fanLoop: Recipe = (sr, r) => {
  const n = Math.round(sr * 2);
  const x = new Float32Array(n);
  for (const [f, a] of [[120, 0.3], [240, 0.2], [361.5, 0.12], [1440, 0.03], [2880, 0.012]] as const) {
    const ph = r.next() * TAU;
    for (let i = 0; i < n; i++) x[i] = x[i]! + a * Math.sin(TAU * f * i / sr + ph);
  }
  const hiss = whiteNoise(r, n + Math.round(0.25 * sr));
  filt(hiss, sr, 'bandpass', 2000, 0.5);
  const h = makeLoop(hiss, sr, 0.25);
  for (let i = 0; i < n; i++) x[i] = x[i]! + 0.25 * h[i % h.length]!;
  return normalize(x, 0.9);
};

// ------------------------------------------------------------------ touch (navigation cues, presentation only)

/** a sleeve / palm sliding along painted concrete: grainy band-limited friction with stick-slip, seamless 4 s loop */
const wallScuffLoop: Recipe = (sr, r) => {
  const n = Math.ceil(4.4 * sr);
  const x = pinkNoise(r, n);
  let g = 0.6, target = 0.6;
  for (let i = 0; i < n; i++) { if (i % 90 === 0) target = 0.2 + r.next() * 0.8; g += (target - g) * 0.03; x[i] = x[i]! * g; }
  for (let i = 0; i < n; i++) if (r.next() < 0.0015) x[i] = x[i]! + r.white() * 2.5; // fibres catching
  filt(x, sr, 'bandpass', 1400, 0.55);
  filt(x, sr, 'highshelf', 3500, 0.7, -6);
  envFn(x, sr, (t) => 0.78 + 0.22 * Math.sin(TAU * 1.1 * t + 0.7) * Math.sin(TAU * 0.37 * t));
  return normalize(makeLoop(x, sr, 0.4), 0.9);
};
/** walking into a wall or a prop: a small dull body thud plus the soft slap of a hand / shoulder */
const wallBump: Recipe = (sr, r) => {
  const x = alloc(sr, 0.4);
  thump(x, sr, 0, r.range(120, 150), r.range(62, 75), 0.018, 0.045, 1.0);
  burst(x, sr, r, 0.002, 0.1, 'lowpass', r.range(900, 1400), 0.7, 0.0015, 0.025, 0.45);
  burst(x, sr, r, 0.0, 0.05, 'bandpass', r.range(1800, 2600), 1.2, 0.0008, 0.01, 0.12);
  return trimTail(fades(normalize(x, 0.9), sr, 0.0003, 0.05), sr);
};

// ------------------------------------------------------------------ stings

const stingDeath: Recipe = (sr, r) => {
  const x = alloc(sr, 6);
  thump(x, sr, 0, 55, 26, 0.12, 0.6, 1.2);
  addTone(x, sr, 0.02, 5.5, (t) => 4650 + 30 * Math.sin(TAU * 0.3 * t), (t) => 0.05 * Math.exp(-t / 2.2));
  const air = brownNoise(r, Math.ceil(5 * sr));
  lp1(air, 250, sr);
  envFn(air, sr, (t) => smoothstep(0, 1.5, t) * (1 - smoothstep(2.5, 5, t)));
  mixAt(x, air, sr, 0.3, 0.35);
  return fades(normalize(x, 0.9), sr, 0.0005, 0.5);
};
const stingWin: Recipe = (sr, r) => {
  const dur = 8;
  const x = alloc(sr, dur);
  const notes = [55, 82.41, 110, 138.59, 164.81, 220];
  for (const f of notes) {
    const d = r.range(-0.15, 0.15);
    addTone(x, sr, 0, dur, (t) => f + d + 0.2 * Math.sin(TAU * 0.11 * t), (t) => (0.3 / Math.sqrt(f / 55)) * smoothstep(0, 3, t) * (1 - smoothstep(5, dur, t)));
  }
  const air = pinkNoise(r, x.length);
  lp1(air, 900, sr);
  envFn(air, sr, (t) => 0.2 * smoothstep(0, 2, t) * (1 - smoothstep(4, dur, t)));
  for (let i = 0; i < x.length; i++) x[i] = x[i]! + air[i]!;
  return fades(normalize(x, 0.8), sr, 0.01, 0.5);
};

// ------------------------------------------------------------------ registry

const R: Record<string, RecipeDef> = {
  'gun-crack': { variants: 6, make: gunCrack },
  'gun-body': { variants: 6, make: gunBody },
  'gun-mech': { variants: 6, make: gunMech },
  'dry-fire': { variants: 4, make: dryFire },
  'reload-mag-out': { variants: 4, make: magOut },
  'reload-mag-in': { variants: 4, make: magIn },
  'reload-slide': { variants: 4, make: slideRack },
  'rustle': { variants: 8, make: rustle },
  'breath-in': { variants: 6, make: breath('in') },
  'breath-out': { variants: 6, make: breath('out') },
  'breath-in-hard': { variants: 6, make: breath('in-hard') },
  'breath-out-hard': { variants: 6, make: breath('out-hard') },
  'breath-out-shaky': { variants: 4, make: breath('out-shaky') },
  'heart-lub': { variants: 4, make: heartLub },
  'heart-dub': { variants: 4, make: heartDub },
  'body-fall': { variants: 4, make: bodyFall },
  'hunter-click': { variants: 8, make: hunterClick },
  'hunter-breath': { variants: 6, make: hunterBreath },
  'hunter-presence': { variants: 1, make: hunterPresenceLoop, loop: true },
  'hunter-presence-detail': { variants: 1, make: hunterPresenceDetail, loop: true },
  'hunter-shriek': { variants: 4, make: hunterShriek },
  'hunter-stagger': { variants: 4, make: hunterStagger },
  'hunter-windup': { variants: 4, make: hunterWindup },
  'hunter-strike': { variants: 4, make: hunterStrike },
  'hunter-joint': { variants: 6, make: hunterJoint },
  'hunter-skin': { variants: 6, make: hunterSkin },
  'flesh-hit': { variants: 5, make: fleshHit },
  'ricochet': { variants: 6, make: ricochet },
  'door-open': { variants: 5, make: doorOpen },
  'door-close': { variants: 5, make: doorClose },
  'door-slam': { variants: 4, make: doorSlam },
  'door-bash': { variants: 4, make: doorBash },
  'door-locked': { variants: 4, make: doorLocked },
  'relay-clunk': { variants: 3, make: relayClunk },
  'relay-hum': { variants: 1, make: relayHumLoop, loop: true },
  'panel-denied': { variants: 2, make: panelDenied },
  'relay-beacon': { variants: 4, make: relayBeacon },
  'lift-chime': { variants: 2, make: liftChime },
  'lift-call': { variants: 2, make: liftCall },
  'lift-loop': { variants: 1, make: liftLoop, loop: true },
  'lift-accent': { variants: 5, make: liftAccent },
  'lift-arrive': { variants: 2, make: liftArrive },
  'generic': { variants: 4, make: genericImpact },
  'amb-drip': { variants: 8, make: drip },
  'amb-tick': { variants: 6, make: pipeTick },
  'amb-groan': { variants: 5, make: groan },
  'amb-tock': { variants: 5, make: pipeTock },
  'amb-slap': { variants: 4, make: distantSlap },
  'air-loop': { variants: 1, make: airLoop, loop: true },
  'rumble-loop': { variants: 1, make: rumbleLoop, loop: true },
  'fan-loop': { variants: 1, make: fanLoop, loop: true },
  'wall-scuff': { variants: 1, make: wallScuffLoop, loop: true },
  'wall-bump': { variants: 5, make: wallBump },
  'sting-death': { variants: 1, make: stingDeath },
  'sting-win': { variants: 1, make: stingWin },
};
for (const m of MATERIALS) {
  R[`casing-${m}`] = { variants: 5, make: casing(m) };
  for (const mode of ['crouch', 'walk', 'run'] as const) R[`step-${mode}-${m}`] = { variants: 6, make: footstep(m, mode) };
  for (const g of ['creep', 'walk', 'pound'] as const) R[`hstep-${g}-${m}`] = { variants: 5, make: hunterStep(m, g) };
}

export const RECIPES: Readonly<Record<string, RecipeDef>> = R;

/** Volume trims (dB) applied at playback so peak-normalised buffers sit right relative to each other. */
export const TRIM_DB: Readonly<Record<string, number>> = {
  'gun-crack': 0, 'gun-body': -1, 'gun-mech': -15,
  'rustle': -14, 'breath-in': -6, 'breath-out': -6, 'breath-in-hard': -3, 'breath-out-hard': -3, 'breath-out-shaky': -5,
  'heart-lub': 0, 'heart-dub': -4,
  'amb-drip': -2, 'amb-tick': -4, 'amb-groan': 0,
  'relay-beacon': 4, 'lift-chime': -3,
};

