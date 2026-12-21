/**
 * The Descent's record in muzzle.meta.v1 (first run, replay, skip) and the night after it (the plan line).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  _resetMetaCache, DESCENT_TAUGHT, descentPending, descentSkippable, loadMeta, recordDescentDone, recordHintSeen, recordNightStarted, sanitizeMeta, type HintId,
} from '../src/game/meta';
import { META_KEY } from '../src/game/persistence';
import { createWorld, makeInput, step, type HunterBrain } from '../src/sim';
import { Coach } from '../src/ui/coach';
import { DESCENT_FAIL_TEXT, DESCENT_TEXT } from '../src/ui/descent-lines';

class MemStorage {
  data = new Map<string, string>();
  getItem(k: string): string | null { return this.data.get(k) ?? null; }
  setItem(k: string, v: string): void { this.data.set(k, String(v)); }
  removeItem(k: string): void { this.data.delete(k); }
  clear(): void { this.data.clear(); }
  key(i: number): string | null { return [...this.data.keys()][i] ?? null; }
  get length(): number { return this.data.size; }
}
const g = globalThis as unknown as { localStorage?: unknown };
let mem: MemStorage;
beforeEach(() => { mem = new MemStorage(); g.localStorage = mem; _resetMetaCache(); });
afterEach(() => { delete g.localStorage; _resetMetaCache(); });

describe('The Descent in the meta record', () => {
  it('first run: pending and not skippable; after one completion: replayable and skippable', () => {
    expect(descentPending()).toBe(true);
    expect(descentSkippable()).toBe(false);
    recordDescentDone();
    expect(descentPending()).toBe(false);
    expect(descentSkippable()).toBe(true);
    expect(loadMeta().descents).toBe(1);
    recordDescentDone();
    expect(JSON.parse(mem.getItem(META_KEY)!).descents).toBe(2);
  });
  it('a veteran who never played it (nights already played) still gets it on Begin', () => {
    mem.setItem(META_KEY, JSON.stringify({ warningsAck: 1, nightsPlayed: 6, deaths: 6, wins: 0, onboarded: true, hints: { brief: true, look: true } }));
    _resetMetaCache();
    expect(descentPending()).toBe(true);
  });
  it('completing it is not a night: nights played, deaths, wins and best time are untouched', () => {
    recordNightStarted();
    const before = loadMeta();
    recordDescentDone();
    const after = loadMeta();
    expect([after.nightsPlayed, after.deaths, after.wins, after.bestTime]).toEqual([before.nightsPlayed, before.deaths, before.wins, before.bestTime]);
  });
  it('marks what it taught in-world, and queues the plan line for the next night (again after each completion)', () => {
    recordHintSeen('plan');
    recordDescentDone();
    const m = loadMeta();
    for (const id of DESCENT_TAUGHT) expect(m.hints[id]).toBe(true);
    expect(m.hints.plan).toBeUndefined();
    expect(m.hints.brief).toBeUndefined();
  });
  it('sanitizes the count and leaves older records without the field', () => {
    expect(sanitizeMeta({ descents: 2.7 }).descents).toBe(2);
    expect(sanitizeMeta({ descents: -1 }).descents).toBeUndefined();
    expect('descents' in sanitizeMeta({})).toBe(false);
  });
});

describe('the first night after The Descent', () => {
  const idle = (): HunterBrain => ({ name: 'idle', step() {}, onSound() {}, onShotHit() {}, serialize: () => null, deserialize() {} });
  it('opens with the floor-plan line, then the relay-door line; the basics are not taught again', () => {
    const seen: HintId[] = [];
    const coach = new Coach(['look', 'move', 'fire', 'hit', 'reload', 'door', 'relay', 'still'], (id) => seen.push(id));
    coach.planMode = true;
    const w = createWorld({ seed: 3, brain: idle });
    coach.begin(w);
    const keys: string[] = [];
    const texts: string[] = [];
    for (let i = 0; i < 30 * 60; i++) {
      const ev = step(w, makeInput({}));
      const t = coach.update(w, ev);
      const k = coach.current;
      if (k && keys[keys.length - 1] !== k) { keys.push(k); texts.push(t); }
    }
    expect(keys).toEqual(['plan', 'brief2']);
    expect(texts[0]).toBe('The plan is on the wall. Fire to read it.\nThree relays, then the lift.');
    expect(seen).toEqual(['plan', 'brief']);
  });
  it('without The Descent, the first night is the old onboarding (no plan line)', () => {
    const coach = new Coach([]);
    const w = createWorld({ seed: 3, brain: idle });
    coach.begin(w);
    const keys: string[] = [];
    for (let i = 0; i < 20 * 60; i++) { const ev = step(w, makeInput({})); coach.update(w, ev); const k = coach.current; if (k && keys[keys.length - 1] !== k) keys.push(k); }
    expect(keys[0]).toBe('brief1');
    expect(keys).not.toContain('plan');
  });
});

describe('the teaching lines', () => {
  it('are never more than two lines, never shouty', () => {
    for (const s of [...Object.values(DESCENT_TEXT), ...Object.values(DESCENT_FAIL_TEXT)]) {
      expect(s.split('\n').length).toBeLessThanOrEqual(2);
      expect(s).not.toMatch(/!|[A-Z]{3,}/);
    }
  });
});
