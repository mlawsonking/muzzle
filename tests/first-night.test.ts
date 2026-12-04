/**
 * tune/first-night: room for a first-time player to learn, without gutting the expert game.
 *  - pass-by: a silent, motionless player against a corridor wall survives a hunter walking past (no belief);
 *    a brush gets a short audible beat before any wind-up
 *  - distance-scaled gunshot response and the opening
 *  - learning does not pile onto a struggling player (competence, short nights teach no places)
 *  - the novice bots keep every fairness invariant
 */
import { describe, expect, it } from 'vitest';
import { NoviceBot } from '../src/bot';
import {
  BRUSH_TIME, competence, createWorld, DT, effectiveMemory, makeInput, parseMemory, step, teleportHunter, teleportPlayer,
  type JsonValue, type SimEvent, type Vec2, type World,
} from '../src/sim';
import { runChecked } from './fairness-check';

type Internals = { sub: string; goal: Vec2 | null; listenAt: number; intercept: unknown; path: unknown; belief: unknown; hunt: boolean };

/** force the hunter to walk from `from` to `to` (roam, or investigate a belief there), player still at `p` */
function passBy(seed: number, p: Vec2, from: Vec2, to: Vec2, mode: 'roam' | 'investigate', crouch = false): { dead: boolean; minD: number; events: SimEvent[] } {
  const w = createWorld({ seed });
  const brain = w.brains[0] as unknown as Internals;
  const h = w.hunters[0]!;
  expect(teleportPlayer(w, p.x, p.z, 0)).toBe(true);
  const input = makeInput({ crouch });
  for (let i = 0; i < 30; i++) step(w, input);
  expect(teleportHunter(w, from.x, from.z)).toBe(true);
  if (mode === 'roam') { h.mode = 'roam'; brain.sub = 'walk'; brain.goal = to; brain.listenAt = 1e9; brain.intercept = null; }
  else { h.mode = 'investigate'; brain.sub = 'direct'; brain.hunt = false; brain.belief = { pos: to, r: 1, t: w.time, strong: false }; brain.goal = to; }
  brain.path = null;
  let minD = Infinity;
  const events: SimEvent[] = [];
  for (let i = 0; i < 60 * 45 && w.phase === 'playing'; i++) {
    events.push(...step(w, input));
    minD = Math.min(minD, Math.hypot(h.pos.x - w.player.pos.x, h.pos.z - w.player.pos.z));
    if (Math.hypot(h.pos.x - to.x, h.pos.z - to.z) < 1.5) break;
  }
  return { dead: w.phase === 'dead', minD, events };
}

describe('pass-by: a still, silent player against a corridor wall', () => {
  // door-to-door walks along the Spine (mess 17 / observation 47.5 / machine hall 54, all on the north side) and the
  // North Corridor (records 15 south / control 44.5 south), the player pressed against the wall on the doors' side
  const cases: { p: Vec2; from: Vec2; to: Vec2 }[] = [];
  for (const x of [22, 28, 34, 40, 44]) {
    cases.push({ p: { x, z: 26.31 }, from: { x: 17, z: 24 }, to: { x: 54, z: 24 } });
    cases.push({ p: { x, z: 28.69 }, from: { x: 17, z: 24 }, to: { x: 54, z: 24 } });
  }
  for (const x of [20, 27, 33, 39]) {
    cases.push({ p: { x, z: 11.69 }, from: { x: 15, z: 14 }, to: { x: 44.5, z: 14 } });
    cases.push({ p: { x, z: 9.31 }, from: { x: 15, z: 14 }, to: { x: 44.5, z: 14 } });
  }
  for (const mode of ['roam', 'investigate'] as const) {
    it(`${mode}: it walks past within arm's reach and the player survives (>= 80 %)`, () => {
      let alive = 0, close = 0;
      cases.forEach((c, i) => {
        for (const dir of [0, 1]) {
          const r = dir ? passBy(40 + i, c.p, c.to, c.from, mode) : passBy(40 + i, c.p, c.from, c.to, mode);
          if (!r.dead) alive++;
          if (r.minD < 2) close++;
        }
      });
      const n = cases.length * 2;
      expect(alive / n).toBeGreaterThanOrEqual(0.8);
      expect(close / n).toBeGreaterThanOrEqual(0.5); // it really does pass close
    });
  }

  it('a brush gets an audible beat (stop, click) of >= BRUSH_TIME before the wind-up; still in contact, then it strikes', () => {
    // the player stands in the middle of the Spine: the hunter, walking through, must brush it
    const r = passBy(7, { x: 34, z: 27.5 }, { x: 17, z: 24 }, { x: 54, z: 24 }, 'roam');
    const brush = r.events.find((e) => e.type === 'hunter-cue' && e.cue === 'brush');
    const windup = r.events.find((e) => e.type === 'hunter-attack-windup');
    expect(brush).toBeDefined();
    expect(r.events.some((e) => e.type === 'sound' && e.sound.kind === 'hunter-click' && e.tick === brush!.tick)).toBe(true);
    expect(windup).toBeDefined();
    expect((windup!.tick - brush!.tick) * DT).toBeGreaterThanOrEqual(BRUSH_TIME - 1e-9);
    expect(r.dead).toBe(true);
  });
});

describe('distance-scaled gunshot response and the opening', () => {
  it('a lone shot at the spawn early on: it turns and listens (click), comes at a walk, and does not charge', () => {
    const w: World = createWorld({ seed: 11 });
    const all: SimEvent[] = [];
    for (let i = 0; i < 60 * 60 && w.phase === 'playing'; i++) all.push(...step(w, makeInput({ fire: i === 300 })));
    const shot = all.find((e) => e.type === 'shot')!;
    // it orients: a click and a listening stop the same tick it hears the shot
    expect(all.some((e) => e.type === 'hunter-cue' && e.cue === 'listening-stop' && e.tick >= shot.tick && e.tick <= shot.tick + 2)).toBe(true);
    expect(all.some((e) => e.type === 'sound' && e.sound.kind === 'hunter-click' && e.tick >= shot.tick && e.tick <= shot.tick + 2)).toBe(true);
    expect(all.some((e) => e.type === 'hunter-mode' && e.to === 'charge')).toBe(false);
    expect(w.phase).toBe('playing');
  });
});

describe('learning does not pile onto a struggling player', () => {
  it('a death in the first minute teaches it nothing about places', () => {
    // the player fires from the spawn (it hears it in rooms) and is not reached for a while; the night ends at 50 s
    const w = createWorld({ seed: 4 });
    for (let i = 0; i < 60 * 50; i++) step(w, makeInput({ fire: i % 240 === 0 }));
    const m = parseMemory(w.brains[0]!.serialize())!;
    expect(Object.keys(m.rooms).length).toBe(0);
    expect(Object.keys(m.doors).length).toBe(0);
    expect(m.found.length + m.lost.length).toBe(0);
  });

  it('learned places act in proportion to competence; a struggling player meets none of them', () => {
    const base = { v: 1, brain: 'auditor', nights: 5, rooms: { spine: 30 }, doors: { d_lobby_spine: 10 }, lost: [], found: [{ x: 6, z: 27.5, n: 5 }], cadence: { rapid: 5, measured: 0, single: 0 } };
    const weak = parseMemory({ ...base, skill: 0.5 } as JsonValue)!;
    const strong = parseMemory({ ...base, skill: 9 } as JsonValue)!;
    expect(competence(weak)).toBe(0);
    expect(competence(strong)).toBe(1);
    const ew = effectiveMemory(weak), es = effectiveMemory(strong);
    expect(ew.found.length + Object.keys(ew.doors).length + Object.keys(ew.rooms).length).toBe(0);
    expect(ew.cadence.rapid).toBe(0);
    expect(es.found[0]!.n).toBe(5);
    expect(es.doors.d_lobby_spine).toBe(10);
  });
});

describe('novice bots keep every fairness invariant', () => {
  const eps = [
    ...[1, 2, 3].map((s) => ({ name: 'novice', r: runChecked(new NoviceBot(500 + s), 500 + s, 400) })),
    ...[1, 2, 3].map((s) => ({ name: 'novice-quiet', r: runChecked(new NoviceBot(510 + s, { quiet: true }), 510 + s, 400) })),
  ];
  it('no violations, and every kill was warned', () => {
    expect(eps.flatMap((e) => e.r.violations.map((v) => `${e.name} ${v}`))).toEqual([]);
    for (const e of eps) for (const w of e.r.warnings) expect(w).toBeLessThanOrEqual(3);
  });
}, 120_000);
