/**
 * Throwing a relay must visibly do something, and relay rooms must be findable (presentation only):
 * the arc's intensity curve, the governor it shares with the muzzle flash, the relay-room markers' slow breathing,
 * and the HUD beat. The rendered result is checked in headless Chromium (scripts/shots.cjs --only relay / relaydoor).
 */
import { describe, expect, it } from 'vitest';
import { arcCurve, flashCurve, FlashGovernor } from '../src/render/renderer';
import { markerDefs, markerLevel, relayPulse, RELAY_PULSE_PERIOD } from '../src/render/markers';
import { relayRestoredLine } from '../src/ui/hud';
import { getLevel, LEVEL_M1 } from '../src/sim';

const level = getLevel(LEVEL_M1);

describe('relay arc', () => {
  for (const reduced of [false, true]) {
    it(`is one discharge with a single rise (${reduced ? 'reduced' : 'normal'})`, () => {
      let rises = 0, prev = 0, peak = 0, lastOn = 0;
      for (let t = 0; t < 2; t += 1 / 240) {
        const v = arcCurve(t, reduced);
        if (v > prev + 1e-6 && prev < 0.5 * Math.max(peak, 1e-9) && v > 0.05) rises++;
        peak = Math.max(peak, v); if (v > 0.01) lastOn = t; prev = v;
      }
      expect(rises).toBeLessThanOrEqual(1);
      if (!reduced) { expect(peak).toBeCloseTo(1, 2); expect(lastOn).toBeGreaterThan(0.09); expect(lastOn).toBeLessThan(0.2); }
      else { expect(peak).toBeLessThanOrEqual(0.3 + 1e-9); expect(peak).toBeGreaterThan(0.25); }
      // reduced: no faster attack than the reduced muzzle flash
      if (reduced) expect(arcCurve(1 / 60, true)).toBeLessThanOrEqual(flashCurve(1 / 60, true).core + 1e-9);
    });
  }
  it('shares the governor: never two flashes within 1/3 s', () => {
    const g = new FlashGovernor();
    g.note(0); // a shot
    expect(g.allowed(0.2)).toBe(false);
    expect(g.allowed(0.34)).toBe(true);
    g.note(0.34); // the arc
    expect(g.allowed(0.5)).toBe(false);
  });
});

describe('relay-room markers', () => {
  const defs = markerDefs(level);
  it('every doorway into a relay room carries a relay marker on both faces, never dead, never flickering', () => {
    const relayRooms = new Set(level.def.relays.map((r) => r.roomId));
    for (const d of level.def.doorways) {
      if (d.id === level.def.lift.doorwayId || !(relayRooms.has(d.a) || relayRooms.has(d.b))) continue;
      const ms = defs.filter((m) => m.doorwayId === d.id);
      expect(ms.length).toBe(2);
      for (const m of ms) { expect(m.relayRoom).toBeTruthy(); expect(relayRooms.has(m.relayRoom!)).toBe(true); expect(m.dead).toBe(false); expect(m.flicker).toBeNull(); }
    }
    expect(defs.filter((m) => m.relayRoom === null).every((m) => m.color !== 'amber')).toBe(true);
  });
  it('breathes slowly and smoothly (well under 1 Hz, never below 55 %)', () => {
    expect(1 / RELAY_PULSE_PERIOD).toBeLessThan(0.5);
    let prev = relayPulse(0), maxStep = 0, min = 1;
    for (let t = 1 / 60; t < 10; t += 1 / 60) { const v = relayPulse(t); maxStep = Math.max(maxStep, Math.abs(v - prev)); min = Math.min(min, v); prev = v; }
    expect(min).toBeGreaterThanOrEqual(0.55 - 1e-9);
    expect(maxStep).toBeLessThan(0.02);
    const m = defs.find((x) => x.relayRoom)!;
    expect(markerLevel(m, 1.234)).toBe(1);
  });
});

describe('HUD beat', () => {
  it('names the relay and the count', () => {
    expect(relayRestoredLine('Relay B (Machine Hall)', 2, 3)).toBe('RELAY B RESTORED · 2 OF 3');
    expect(relayRestoredLine('', 1, 3)).toBe('RELAY RESTORED · 1 OF 3');
  });
});
