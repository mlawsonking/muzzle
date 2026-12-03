import { describe, expect, it } from 'vitest';
import type { HintId } from '../src/game/meta';
import { createWorld, makeInput, step, type HunterBrain, type Input, type SimEvent, type World } from '../src/sim';
import { Coach, HINTS, objectiveItems, objectiveLine } from '../src/ui/coach';

const idle = (): HunterBrain => ({ name: 'idle', step() {}, onSound() {}, onShotHit() {}, serialize: () => null, deserialize() {} });
const ALL: HintId[] = ['brief', 'look', 'move', 'fire', 'hit', 'reload', 'door', 'relay', 'still'];

/** run the coach at 60 Hz; returns the on-screen timeline as [key, start, end] */
function run(coach: Coach, world: World, seconds: number, input: (w: World) => Partial<Input> = () => ({}), extra?: (w: World) => SimEvent[]): Array<[string, number, number]> {
  const out: Array<[string, number, number]> = [];
  let cur: string | null = null, start = 0;
  coach.begin(world);
  for (let i = 0; i < seconds * 60; i++) {
    const ev = step(world, makeInput(input(world)));
    if (extra) ev.push(...extra(world));
    coach.update(world, ev);
    const k = coach.current;
    if (k !== cur) { if (cur) out.push([cur, start, world.time]); cur = k; start = world.time; }
  }
  if (cur) out.push([cur, start, world.time]);
  return out;
}

describe('onboarding coach', () => {
  it('never stalls: a player who never touches anything still gets every basic line, each within its maximum', () => {
    const seen: HintId[] = [];
    const coach = new Coach([], (id) => seen.push(id));
    const w = createWorld({ seed: 3, brain: idle });
    const tl = run(coach, w, 75);
    const keys = tl.map((x) => x[0]);
    expect(keys.slice(0, 5)).toEqual(['brief1', 'brief2', 'look', 'move', 'fire']);
    for (const [k, a, b] of tl) {
      const def = HINTS.find((h) => h.key === k)!;
      expect(b - a, k).toBeLessThanOrEqual(def.max + 1 / 60 + 1e-9);
    }
    // the line after "click to fire" (the old stall) still teaches that every shot is heard
    const fire = tl.find((x) => x[0] === 'fire')!;
    expect(fire[2]).toBeLessThan(45);
    expect(seen).toEqual(expect.arrayContaining(['brief', 'look', 'move', 'fire']));
  });

  it('fire line explains the flash and that every shot is heard, in either wording', () => {
    const f = Coach.freshFacts();
    const def = HINTS.find((h) => h.key === 'fire')!;
    expect(def.text(f)).toMatch(/Click to fire.*every shot tells it where you are/);
    f.fired = true;
    expect(def.text(f)).toMatch(/Every shot tells it where you are/);
  });

  it('veterans are not re-taught', () => {
    const coach = new Coach(ALL);
    const w = createWorld({ seed: 3, brain: idle });
    expect(run(coach, w, 30, () => ({ moveZ: 1, yawDelta: 0.01 }))).toEqual([]);
  });

  it('teaches reload the first time the magazine runs low, once, and dismisses it when the player reloads', () => {
    const coach = new Coach(ALL.filter((x) => x !== 'reload'));
    const w = createWorld({ seed: 3, brain: idle });
    let reloadAt = -1;
    const tl = run(coach, w, 12, (ww) => {
      if (ww.time > 1 && ww.time < 1.05) ww.player.weapon.mag = 2;
      if (coach.current === 'reload' && reloadAt < 0 && ww.time > 4) { reloadAt = ww.time; return { reload: true }; }
      return {};
    });
    expect(tl.map((x) => x[0])).toEqual(['reload']);
    expect(tl[0]![1]).toBeLessThan(1.2);
    expect(tl[0]![2]).toBeLessThan(reloadAt + 0.2);
    expect(coach.isSeen('reload')).toBe(true);
  });

  it('"Stand still" when the hunter is heard nearby, cutting a calm line short', () => {
    const coach = new Coach(ALL.filter((x) => x !== 'still' && x !== 'look'));
    const w = createWorld({ seed: 3, brain: idle });
    let sid = 1;
    const tl = run(coach, w, 14, () => ({}), (ww) => {
      if (Math.abs(ww.time - 4) > 1e-6) return [];
      const p = ww.player.pos;
      return [{ type: 'sound', tick: ww.tick, sound: { id: sid++, kind: 'hunter-click', pos: { x: p.x + 4, y: 2.2, z: p.z }, loudness: 74, time: ww.time, source: 'hunter', sourceId: 'auditor', roomId: ww.player.roomId } } as SimEvent];
    });
    const keys = tl.map((x) => x[0]);
    expect(keys).toContain('still');
    const still = tl.find((x) => x[0] === 'still')!;
    expect(still[1]).toBeLessThan(5.2);
    expect(coach.isSeen('still')).toBe(true);
  });

  it('a far hunter sound does not trigger "Stand still"', () => {
    const coach = new Coach(ALL.filter((x) => x !== 'still'));
    const w = createWorld({ seed: 3, brain: idle });
    const tl = run(coach, w, 6, () => ({}), (ww) => (Math.abs(ww.time - 2) > 1e-6 ? [] : [{ type: 'sound', tick: ww.tick, sound: { id: 9, kind: 'hunter-click', pos: { x: 60, y: 2.2, z: 40 }, loudness: 74, time: ww.time, source: 'hunter', sourceId: 'auditor', roomId: null } } as SimEvent]));
    expect(tl).toEqual([]);
  });

  it('door and relay lines appear only near one, then never again', () => {
    const coach = new Coach(ALL.filter((x) => x !== 'door' && x !== 'relay'));
    const w = createWorld({ seed: 3, brain: idle });
    const rd = w.level.def.relays[0]!;
    const tl = run(coach, w, 16, (ww) => {
      if (Math.abs(ww.time - 2) < 1e-6) { ww.player.pos = { x: rd.pos.x - Math.sin(rd.facingYaw) * 0.8, z: rd.pos.z - Math.cos(rd.facingYaw) * 0.8 }; ww.player.prevPos = { ...ww.player.pos }; ww.player.yaw = rd.facingYaw + Math.PI; ww.player.roomId = rd.roomId; }
      return {};
    });
    expect(tl.map((x) => x[0])).toEqual(['relay']);
    expect(tl[0]![2] - tl[0]![1]).toBeLessThanOrEqual(7.02);
  });
});

describe('objective text', () => {
  it('follows relays and the lift', () => {
    const w = createWorld({ seed: 3, brain: idle });
    expect(objectiveLine(w)).toBe('Relays 0 of 3. Then the lift');
    const items = objectiveItems(w);
    expect(items).toHaveLength(5);
    expect(items[0]!.text).toMatch(/Relay A · Hydrophone Lab/);
    for (const r of w.relays) r.thrown = true;
    expect(objectiveLine(w)).toMatch(/Call the lift/);
    expect(objectiveItems(w).slice(0, 3).every((x) => x.done)).toBe(true);
    w.lift.phase = 'moving'; w.lift.eta = 31.2;
    expect(objectiveLine(w)).toBe('The lift is coming. 32');
    w.lift.phase = 'open';
    expect(objectiveLine(w)).toMatch(/Board/);
  });
});
