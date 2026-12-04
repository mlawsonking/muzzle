/**
 * Navigating in the dark (presentation only): egress-marker rules, the afterimage and dark-adaptation curves,
 * and the touch / doorway geometry the audio cues are derived from. The rendered and audible results are
 * verified in headless Chromium (scripts/shots.cjs --only nav, scripts/audio-render.cjs nav-* scenes).
 */
import { describe, expect, it } from 'vitest';
import { nearestContact, nearPortals } from '../src/audio/nav';
import { ADAPT_BUILD, ADAPT_HOLD, adaptStep, MEM_LIFE, memoryCurve } from '../src/render/curves';
import { markerDefs, markerLevel } from '../src/render/markers';
import { createWorld, getLevel, LEVEL_M1 } from '../src/sim';

const level = getLevel(LEVEL_M1);

describe('egress markers', () => {
  const defs = markerDefs(level);
  it('one pip on each face of every doorway, facing into its own room, at lintel height', () => {
    expect(defs.length).toBe(level.def.doorways.length * 2);
    for (const m of defs) {
      const room = level.def.rooms.find((r) => r.id === m.roomId)!;
      // the pip sits a hair inside its own room
      expect(m.x).toBeGreaterThanOrEqual(room.rect.x0 - 1e-9); expect(m.x).toBeLessThanOrEqual(room.rect.x1 + 1e-9);
      expect(m.z).toBeGreaterThanOrEqual(room.rect.z0 - 1e-9); expect(m.z).toBeLessThanOrEqual(room.rect.z1 + 1e-9);
      expect(m.y).toBeGreaterThan(2.2); expect(m.y).toBeLessThan(room.ceiling);
    }
  });
  it('about a fifth dead, a few flicker, never the lift; colours by rule', () => {
    const dead = defs.filter((m) => m.dead).length;
    expect(dead).toBe(Math.round(defs.length / 5));
    expect(defs.filter((m) => m.flicker).length).toBe(4);
    const lift = defs.filter((m) => m.doorwayId === level.def.lift.doorwayId);
    expect(lift.length).toBe(2);
    expect(lift.every((m) => m.color === 'white' && !m.dead && !m.flicker)).toBe(true);
    const relayRooms = new Set(level.def.relays.map((r) => r.roomId));
    for (const m of defs) {
      const d = level.def.doorways.find((x) => x.id === m.doorwayId)!;
      if (m.color === 'amber') expect(relayRooms.has(d.a) || relayRooms.has(d.b)).toBe(true);
    }
    expect(defs.some((m) => m.color === 'amber')).toBe(true);
    // deterministic
    expect(markerDefs(level).map((m) => `${m.doorwayId}${m.dead}${!!m.flicker}`)).toEqual(defs.map((m) => `${m.doorwayId}${m.dead}${!!m.flicker}`));
  });
  it('flicker is slow and soft: never more than one dip per second, no step larger than a smooth ramp allows', () => {
    for (const m of defs.filter((x) => x.flicker)) {
      expect(1 / m.flicker!.period).toBeLessThanOrEqual(1);
      let dips = 0, prev = markerLevel(m, 0), wasLow = false, maxStep = 0;
      for (let t = 1 / 60; t < 20; t += 1 / 60) {
        const v = markerLevel(m, t);
        maxStep = Math.max(maxStep, Math.abs(v - prev)); prev = v;
        const low = v < 0.5;
        if (low && !wasLow) dips++;
        wasLow = low;
      }
      expect(dips / 20).toBeLessThanOrEqual(1);
      expect(maxStep).toBeLessThan(0.15); // per 1/60 s: a ramp over >= ~0.12 s, not a strobe edge
    }
    for (const m of defs.filter((x) => x.dead)) expect(markerLevel(m, 3.3)).toBe(0);
  });
});

describe('afterimage and dark adaptation curves', () => {
  it('memory: monotonic, clear at 2 s, readable at 5 s, ghostly near 10 s, gone at MEM_LIFE', () => {
    for (const reduced of [false, true]) {
      let prev = 1;
      for (let t = 0.01; t < MEM_LIFE + 1; t += 0.01) { const v = memoryCurve(t, reduced); expect(v).toBeLessThanOrEqual(prev + 1e-12); prev = v; }
      expect(memoryCurve(2, reduced)).toBeGreaterThan(0.3);
      expect(memoryCurve(5, reduced)).toBeGreaterThan(0.15);
      expect(memoryCurve(10, reduced)).toBeGreaterThan(0.02);
      expect(memoryCurve(10, reduced)).toBeLessThan(0.1);
      expect(memoryCurve(MEM_LIFE, reduced)).toBe(0);
    }
  });
  it('adaptation: nothing for 12 s, builds over 10 s, a flash resets it to zero, a reduced flash only partly', () => {
    let st = { level: 0, dark: 0 };
    for (let i = 0; i < ADAPT_HOLD * 60 - 1; i++) st = adaptStep(st, 1 / 60, 'none');
    expect(st.level).toBe(0);
    for (let i = 0; i < (ADAPT_BUILD / 2) * 60 + 2; i++) st = adaptStep(st, 1 / 60, 'none');
    expect(st.level).toBeGreaterThan(0.45); expect(st.level).toBeLessThan(0.55);
    for (let i = 0; i < ADAPT_BUILD * 60; i++) st = adaptStep(st, 1 / 60, 'none');
    expect(st.level).toBe(1);
    expect(adaptStep(st, 1 / 60, 'normal').level).toBe(0);
    const r = adaptStep(st, 1 / 60, 'reduced');
    expect(r.level).toBeGreaterThan(0); expect(r.level).toBeLessThan(1);
    // a normal flash: the next 12 s stay at zero
    let n = adaptStep(st, 0, 'normal');
    for (let i = 0; i < 11 * 60; i++) n = adaptStep(n, 1 / 60, 'none');
    expect(n.level).toBe(0);
  });
});

describe('touch and doorway geometry (audio cues)', () => {
  const world = createWorld({ seed: 1 });
  it('touching the Spine north wall, not in the middle of the corridor', () => {
    const c = nearestContact(level, world.doors, 30, 26.3, 1)!;
    expect(c.kind).toBe('wall');
    expect(c.dist).toBeCloseTo(0.3, 5);
    expect(c.nz).toBeCloseTo(1, 5); // normal from the wall toward the body (south)
    expect(nearestContact(level, world.doors, 30, 27.5, 0.4)).toBeNull();
  });
  it('a closed door is a wall to the touch; an open one is not', () => {
    const w = createWorld({ seed: 1 });
    const d = w.doors.find((x) => x.doorwayId === 'd_spine_instr')!;
    d.open = false; d.openAmount = 0;
    expect(nearestContact(level, w.doors, 40, 28.65, 0.4)?.kind).toBe('door');
    d.open = true; d.openAmount = 1;
    const c = nearestContact(level, w.doors, 40, 28.65, 0.4);
    expect(c?.kind === 'door').toBe(false);
  });
  it('open doorways leak, closed ones do not; the room beyond is reported', () => {
    const w = createWorld({ seed: 1 });
    const d = w.doors.find((x) => x.doorwayId === 'd_spine_instr')!;
    d.open = true; d.openAmount = 1;
    const p = nearPortals(level, w.doors, 'spine', 40, 28, 2.4);
    expect(p[0]?.doorwayId).toBe('d_spine_instr');
    expect(p[0]?.beyond).toBe('instrument_store');
    expect(p[0]?.nz).toBeCloseTo(1, 5); // into the store (south)
    d.open = false; d.openAmount = 0;
    expect(nearPortals(level, w.doors, 'spine', 40, 28, 2.4).some((q) => q.doorwayId === 'd_spine_instr')).toBe(false);
    // an open arch (no door) is always a portal
    expect(nearPortals(level, w.doors, 'spine', 50, 28, 2.4).some((q) => q.doorwayId === 'd_spine_pump')).toBe(true);
  });
  it('door states are looked up by doorway index, not array position (world.doors skips doorless doorways)', () => {
    const w = createWorld({ seed: 1 });
    expect(w.doors.length).toBeLessThan(level.def.doorways.length);
    // d_lobby_checkpoint starts open and is not at its doorway index in world.doors
    const idx = level.def.doorways.findIndex((x) => x.id === 'd_lobby_checkpoint');
    expect(w.doors[idx]?.doorwayId).not.toBe('d_lobby_checkpoint');
    expect(nearPortals(level, w.doors, 'lobby', 7, 22.5, 2).some((q) => q.doorwayId === 'd_lobby_checkpoint')).toBe(true);
  });
});
