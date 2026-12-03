/**
 * Audio: pure-DSP checks that run in node (no Web Audio). The full engine graph is verified
 * offline in headless Chromium by `node scripts/audio-render.cjs` (WAVs + report in docs/audio/).
 */
import { describe, expect, it } from 'vitest';
import { hashString, peak, Rand } from '../src/audio/dsp';
import { buildIR, decayTime, roomAcoustics, type RoomShape } from '../src/audio/impulse';
import { occlusionCutoff, occlusionHighpass, outputDb, outputGain, propagationDelay } from '../src/audio/mapping';
import { RECIPES } from '../src/audio/synth';
import { FOOTSTEP_LOUDNESS, LEVEL_M1, SOUND_LOUDNESS } from '../src/sim';

const SR = 44100;
const shape = (id: string): RoomShape => {
  const r = LEVEL_M1.rooms.find((x) => x.id === id)!;
  return { id: r.id, kind: r.kind, w: r.rect.x1 - r.rect.x0, d: r.rect.z1 - r.rect.z0, h: r.ceiling, reverb: r.acoustics.reverb, damping: r.acoustics.damping, floor: r.acoustics.floor };
};

describe('audio mapping', () => {
  it('is monotonic and never above -1 dBFS', () => {
    let prev = -Infinity;
    for (let p = 0; p <= 140; p += 0.5) {
      const o = outputDb(p);
      expect(o).toBeGreaterThanOrEqual(prev);
      expect(o).toBeLessThanOrEqual(-1);
      prev = o;
    }
  });
  it('own gunshot vs own walking footstep spans a sane range; night compresses it', () => {
    const gun = SOUND_LOUDNESS['gunshot'];
    const step = FOOTSTEP_LOUDNESS.walk.concrete - 20 * Math.log10(1.62); // feet to ears
    const full = outputDb(gun) - outputDb(step), night = outputDb(gun, 'night') - outputDb(step, 'night');
    expect(full).toBeGreaterThan(30);
    expect(full).toBeLessThan(42);
    expect(night).toBeLessThan(full - 6);
    expect(outputDb(gun, 'night')).toBeLessThan(outputDb(gun) - 6);
  });
  it('fades out below the hearing threshold instead of cutting, and is silent for -Infinity', () => {
    expect(outputGain(25)).toBeGreaterThan(outputGain(20));
    expect(outputGain(20)).toBeGreaterThan(0);
    expect(outputGain(10)).toBe(0);
    expect(outputGain(-Infinity)).toBe(0);
    expect(outputGain(NaN)).toBe(0);
  });
  it('occlusion muffles (closed doors more) and thins; delay follows the path', () => {
    expect(occlusionCutoff(0, 2, 0)).toBeGreaterThan(15000);
    expect(occlusionCutoff(0.5, 10, 1)).toBeLessThan(occlusionCutoff(0.5, 10, 0));
    expect(occlusionCutoff(1, 10, 1)).toBeLessThan(400);
    expect(occlusionHighpass(0.6, 0)).toBeGreaterThan(occlusionHighpass(0, 0));
    expect(propagationDelay(34.3)).toBeCloseTo(0.1, 5);
  });
});

describe('audio synthesis', () => {
  const names = Object.keys(RECIPES);
  it('every recipe renders finite, non-silent, non-clipping audio, and variants differ', () => {
    for (const name of names) {
      const def = RECIPES[name]!;
      const a = def.make(SR, new Rand(hashString(`${name}#0`)));
      expect(a.length, name).toBeGreaterThan(100);
      let finite = true;
      for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i]!)) { finite = false; break; }
      expect(finite, name).toBe(true);
      const p = peak(a);
      expect(p, name).toBeLessThanOrEqual(1);
      expect(p, name).toBeGreaterThan(0.05);
      if (def.variants > 1) {
        const b = def.make(SR, new Rand(hashString(`${name}#1`)));
        let diff = a.length !== b.length;
        for (let i = 0; !diff && i < a.length; i++) if (a[i] !== b[i]) diff = true;
        expect(diff, `${name} variants identical`).toBe(true);
        expect(def.variants, name).toBeGreaterThanOrEqual(2);
      }
    }
  });
  it('one-shots that recur constantly have 4-8 variants', () => {
    for (const n of ['gun-crack', 'gun-body', 'hunter-click', 'hstep-walk-concrete', 'step-walk-tile', 'door-open', 'amb-drip']) {
      expect(RECIPES[n]!.variants).toBeGreaterThanOrEqual(4);
      expect(RECIPES[n]!.variants).toBeLessThanOrEqual(8);
    }
  });
  it('loops are seamless (no step at the wrap point)', () => {
    for (const [name, def] of Object.entries(RECIPES)) {
      if (!def.loop) continue;
      const x = def.make(SR, new Rand(hashString(`${name}#0`)));
      const jump = Math.abs(x[0]! - x[x.length - 1]!);
      let typical = 0;
      for (let i = 1; i < 2000; i++) typical = Math.max(typical, Math.abs(x[i]! - x[i - 1]!));
      expect(jump, name).toBeLessThanOrEqual(typical * 1.5 + 1e-3);
    }
  });
});

describe('room impulse responses', () => {
  it('the anechoic chamber has no reverb at all', () => {
    expect(buildIR(shape('anechoic'), SR)).toBeNull();
    expect(roomAcoustics(shape('anechoic')).anechoic).toBe(true);
  });
  it('tail length orders small tiled < spine < flooded/machine hall, and IRs are energy-normalised', () => {
    const t = (id: string): number => { const ir = buildIR(shape(id), SR)!; return decayTime(ir[0], SR, 40); };
    const records = t('records'), spine = t('spine'), flooded = t('flooded_hall'), hall = t('machine_hall');
    expect(records).toBeLessThan(spine);
    expect(spine).toBeLessThan(flooded);
    expect(spine).toBeLessThan(hall);
    expect(hall).toBeGreaterThan(1.5);
    const ir = buildIR(shape('spine'), SR)!;
    let e = 0; for (let i = 0; i < ir[0].length; i++) e += ir[0][i]! ** 2 + ir[1][i]! ** 2;
    expect(e).toBeCloseTo(1, 3);
  });
});
