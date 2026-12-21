/**
 * Audio: pure-DSP checks that run in node (no Web Audio). The full engine graph is verified
 * offline in headless Chromium by `node scripts/audio-render.cjs` (WAVs + report in docs/audio/).
 */
import { describe, expect, it } from 'vitest';
import { hashString, peak, Rand } from '../src/audio/dsp';
import { buildIR, decayTime, roomAcoustics, type RoomShape } from '../src/audio/impulse';
import { HUNTER_PRESENT_DB, hunterOutputDb, occlusionCutoff, occlusionHighpass, outputDb, outputGain, PRESENCE, presenceCutoff, presenceDetail, presenceOutputDb, propagationDelay } from '../src/audio/mapping';
import { newPresenceGate, presenceCue, stepPresence } from '../src/audio/presence';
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

describe('the Auditor\'s mix (presentation only)', () => {
  const at = (db: number, m: number): number => db - 20 * Math.log10(m) - 0.08 * m;
  it('its curve is monotonic, capped well under the gunshot, and night is lower still', () => {
    let prev = -Infinity;
    for (let p = 0; p <= 140; p += 0.5) {
      const o = hunterOutputDb(p);
      expect(o).toBeGreaterThanOrEqual(prev);
      expect(o).toBeLessThanOrEqual(-8);
      expect(hunterOutputDb(p, 'night')).toBeLessThanOrEqual(-17);
      prev = o;
    }
    expect(hunterOutputDb(140)).toBeLessThan(outputDb(SOUND_LOUDNESS['gunshot']) - 4);
  });
  it('night is a compressed copy of full: same ordering, smaller but sensible gaps, gunshot clearly on top', () => {
    // same order everywhere, every step compressed (night slope <= full slope, never negative)
    for (let p = 0; p <= 140; p += 0.5) {
      const dFull = hunterOutputDb(p + 0.5) - hunterOutputDb(p), dNight = hunterOutputDb(p + 0.5, 'night') - hunterOutputDb(p, 'night');
      expect(dNight).toBeGreaterThanOrEqual(0);
      expect(dNight).toBeLessThanOrEqual(dFull + 1e-9);
    }
    const P = (kind: string, db: number, m: number): number => at(db, m) + (HUNTER_PRESENT_DB[kind] ?? 0);
    const gunN = outputDb(SOUND_LOUDNESS['gunshot'], 'night');
    const click10 = hunterOutputDb(P('hunter-click', SOUND_LOUDNESS['hunter-click'], 10), 'night');
    const shriek3 = hunterOutputDb(P('hunter-shriek', SOUND_LOUDNESS['hunter-shriek'], 3), 'night');
    const shriek10 = hunterOutputDb(P('hunter-shriek', SOUND_LOUDNESS['hunter-shriek'], 10), 'night');
    const strike1 = hunterOutputDb(P('hunter-strike', SOUND_LOUDNESS['hunter-strike'], 1.2), 'night');
    // the old night curve (0.6:1 toward -23) put the click 8.7 dB under the gunshot's input level; now 12-17
    expect(gunN - click10).toBeGreaterThanOrEqual(12);
    expect(gunN - click10).toBeLessThanOrEqual(17);
    // the shriek is second: under the gunshot by >= 7 dB going in (the night compressor squeezes this to ~3 out),
    // over a click at the same distance by >= 5 dB
    expect(gunN - shriek3).toBeGreaterThanOrEqual(7);
    expect(shriek10 - click10).toBeGreaterThanOrEqual(5);
    expect(gunN - strike1).toBeGreaterThanOrEqual(8);
    // and night stays narrower than full at the hunter's end too
    const clickFull = hunterOutputDb(P('hunter-click', SOUND_LOUDNESS['hunter-click'], 10));
    expect(gunN - click10).toBeLessThan(outputDb(SOUND_LOUDNESS['gunshot']) - clickFull + 1e-9);
  });
  it('lifts a click at 10 m by > 14 dB over the global curve (the cause of the inaudible hunter)', () => {
    const p = at(SOUND_LOUDNESS['hunter-click'], 10);
    expect(hunterOutputDb(p + (HUNTER_PRESENT_DB['hunter-click'] ?? 0)) - outputDb(p)).toBeGreaterThan(14);
  });
  it('the presence gradient: louder, brighter and more detailed as it closes', () => {
    let prev = -Infinity, prevLp = 0, prevDetail = -1;
    for (let m = 40; m >= 2; m -= 1) {
      const o = presenceOutputDb(at(PRESENCE.db, m));
      expect(o).toBeGreaterThanOrEqual(prev);
      expect(presenceCutoff(m)).toBeGreaterThanOrEqual(prevLp);
      expect(presenceDetail(m)).toBeGreaterThanOrEqual(prevDetail);
      prev = o; prevLp = presenceCutoff(m); prevDetail = presenceDetail(m);
    }
    expect(presenceOutputDb(at(PRESENCE.db, 2))).toBeLessThanOrEqual(PRESENCE.capDb);
    expect(presenceDetail(25)).toBe(0);
  });
  it('the one rule: it sounds while it moves and goes silent when it listens or freezes', () => {
    const g = newPresenceGate();
    const walk = { mode: 'roam', vel: { x: 1.3, z: 0 }, moveSpeed: 1.3, posture: 'upright' };
    expect(stepPresence(g, walk, 1 / 60)).toBe(true);
    expect(stepPresence(g, { ...walk, posture: 'listening' }, 1 / 60)).toBe(false);
    expect(stepPresence(g, walk, 1 / 60)).toBe(true);
    presenceCue(g, 'stalk-freeze');
    expect(g.on).toBe(false);
    // the cue holds it silent while the body decelerates, until it really moves again
    expect(stepPresence(g, { ...walk, mode: 'stalk', moveSpeed: 0.25 }, 1 / 60)).toBe(false);
    expect(stepPresence(g, { ...walk, mode: 'stalk', moveSpeed: 0.8 }, 1 / 60)).toBe(true);
    // standing still (intercept / ambush / search waits) silences it after 0.2 s
    const still = { ...walk, vel: { x: 0, z: 0 }, moveSpeed: 0 };
    let on = true;
    for (let i = 0; i < 6; i++) on = stepPresence(g, still, 1 / 60);
    expect(on).toBe(true);
    for (let i = 0; i < 12; i++) on = stepPresence(g, still, 1 / 60);
    expect(on).toBe(false);
    expect(stepPresence(g, { ...still, mode: 'charge' }, 1 / 60)).toBe(true);
    expect(stepPresence(g, { ...walk, mode: 'dormant' }, 1 / 60)).toBe(false);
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
