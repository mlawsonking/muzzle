import { describe, expect, it } from 'vitest';
import { CautiousBot, HiderBot, RandomWalkBot, RunnerBot, runEpisode, TurretBot } from '../src/bot';
import {
  AuditorBrain, CAMP_RADIUS, OPENING_GRACE, CHAIN_STAGGER_MIN, CHARGE_WINDUP, createWorld, describeMemory, DT, makeInput, parseMemory, STAGGER_FLOOR, STAGGER_FRESH, step,
  teleportHunter, teleportPlayer, type HunterContext, type JsonValue, type ShotInfo, type SimEvent, type World,
} from '../src/sim';
import { throwRelay } from '../src/sim/world-actions';
import { runChecked } from './fairness-check';

const run = (w: World, ticks: number, input = makeInput()): SimEvent[] => {
  const all: SimEvent[] = [];
  for (let i = 0; i < ticks && w.phase === 'playing'; i++) all.push(...step(w, input));
  return all;
};

describe('Auditor fairness invariants over seeded bot episodes', () => {
  const bots = [
    ...Array.from({ length: 8 }, (_, i) => ({ name: 'cautious', seed: 100 + i, mk: () => new CautiousBot(100 + i) })),
    ...Array.from({ length: 8 }, (_, i) => ({ name: 'runner', seed: 200 + i, mk: () => new RunnerBot(200 + i) })),
    ...Array.from({ length: 6 }, (_, i) => ({ name: 'hider', seed: 300 + i, mk: () => new HiderBot(300 + i) })),
    ...Array.from({ length: 6 }, (_, i) => ({ name: 'random', seed: 400 + i, mk: () => new RandomWalkBot(400 + i) })),
    ...Array.from({ length: 6 }, (_, i) => ({ name: 'turret', seed: 600 + i, mk: () => new TurretBot(600 + i) })),
  ];
  const results = bots.map((b) => ({ ...b, ...runChecked(b.mk(), b.seed, 600) }));

  it('has no violations: warning before kills, shriek + wind-up before charges, floor stagger, no strike in stagger, speed caps, no overlap, no lift-car, no camping', () => {
    const v = results.flatMap((r) => r.violations.map((x) => `${r.name} ${x}`));
    expect(v).toEqual([]);
  });

  it('the checks are meaningful: there were kills, charges and hits', () => {
    expect(results.filter((r) => r.result.outcome === 'dead').length).toBeGreaterThan(8);
    expect(results.reduce((a, r) => a + r.charges, 0)).toBeGreaterThan(20);
    expect(results.reduce((a, r) => a + r.hits, 0)).toBeGreaterThan(20);
  });

  it('no kill without warning: a hunter sound was audible within 3 s of every kill, and the audible lead was >= 1 s (or a shriek warned)', () => {
    const w = results.flatMap((r) => r.warnings);
    expect(w.length).toBeGreaterThan(0);
    expect(Math.max(...w)).toBeLessThanOrEqual(3);
    expect(results.flatMap((r) => r.leads).length).toBe(w.length);
  });
}, 120_000);

describe('Auditor behaviour', () => {
  // DELIBERATE DESIGN CHANGE (tune/first-night): a LONE shot 7-15 m away no longer charges (it locks on and stalks), and
  // nothing charges a gunshot from range during the opening (OPENING_GRACE). The charge telegraph invariant itself
  // (shriek on the first tick, >= 0.8 s wind-up, 0.6 s strike wind-up) is unchanged: it is checked here on a
  // repeated fix after the opening.
  it('a repeated gunshot in the open gets a telegraphed charge (shriek, >= 0.8 s wind-up), then the kill', () => {
    const world = createWorld({ seed: 5, brain: new AuditorBrain() });
    teleportPlayer(world, 4.5, 15); // silent, out of the way, until the opening is over
    run(world, 60 * (OPENING_GRACE + 1));
    teleportPlayer(world, 30, 27.5, Math.PI);
    teleportHunter(world, 42, 27.5);
    const all = run(world, 1, makeInput({ fire: true }));
    all.push(...run(world, 40));
    // one shot at 12 m: it locks on (a click) and stalks; no charge
    expect(all.some((e) => e.type === 'hunter-mode' && e.to === 'charge')).toBe(false);
    expect(all.some((e) => e.type === 'sound' && e.sound.kind === 'hunter-click')).toBe(true);
    all.push(...run(world, 1, makeInput({ fire: true })));
    all.push(...run(world, 60 * 20));
    expect(world.phase).toBe('dead');
    const charge = all.find((e) => e.type === 'hunter-mode' && e.to === 'charge')!;
    expect(charge).toBeDefined();
    expect(all.some((e) => e.type === 'sound' && e.sound.kind === 'hunter-shriek' && e.tick === charge.tick)).toBe(true);
    const go = all.find((e) => e.type === 'hunter-cue' && e.cue === 'charge-go')!;
    expect((go.tick - charge.tick) * DT).toBeGreaterThanOrEqual(0.8);
    expect(CHARGE_WINDUP).toBeGreaterThanOrEqual(0.8);
    const windup = all.find((e) => e.type === 'hunter-attack-windup')!;
    const death = all.find((e) => e.type === 'player-death')!;
    expect((death.tick - windup.tick) * DT).toBeCloseTo(0.6, 1);
  });

  it('stalk: it stops when the player stops making noise and moves again when they do', () => {
    const world = createWorld({ seed: 9, brain: new AuditorBrain() });
    teleportPlayer(world, 26, 27.5, -Math.PI / 2); // facing east along the Spine
    teleportHunter(world, 37, 27.5);
    const walk = makeInput({ moveZ: -1 }); // walk backwards, away (west)
    const all: SimEvent[] = run(world, 60 * 2, walk);
    expect(world.hunters[0]!.mode).toBe('stalk');
    expect(world.hunters[0]!.stepDb).toBeLessThan(0);
    // go silent
    all.push(...run(world, 60 * 2));
    const speeds: number[] = [];
    for (let i = 0; i < 60 * 3 && world.phase === 'playing'; i++) {
      all.push(...step(world, makeInput()));
      const h = world.hunters[0]!;
      if (h.mode === 'stalk') speeds.push(Math.hypot(h.vel.x, h.vel.z));
    }
    expect(speeds.length).toBeGreaterThan(60);
    expect(Math.max(...speeds)).toBeLessThan(0.2);
    expect(all.some((e) => e.type === 'hunter-cue' && e.cue === 'stalk-freeze')).toBe(true);
    // noise again: it creeps
    const before = { ...world.hunters[0]!.pos };
    all.push(...run(world, 60 * 2, walk));
    const after = world.hunters[0]!.pos;
    expect(Math.hypot(after.x - before.x, after.z - before.z)).toBeGreaterThan(0.5);
    expect(all.some((e) => e.type === 'hunter-cue' && e.cue === 'stalk-creep')).toBe(true);
  });

  // DESIGN CHANGE (round 2, deliberate, from the director): the old rule "a hit always staggers >= floor" is replaced by
  // "a hit after >= 4 s without any hit staggers >= the learned floor (0.9 s min)". Follow-up hits inside the window
  // halve down to ~0.2 s, and from the 3rd hit in a chain it commits: further hits only make it flinch.
  it('isolated hits stagger >= floor; a volley halves, then it commits and only flinches', () => {
    const brain = new AuditorBrain();
    const world = createWorld({ seed: 3, brain });
    const h = world.hunters[0]!;
    const cues: string[] = [];
    const ctx = { hunter: h, time: 10, dt: DT, random: () => 0.5, cue: (c: string) => cues.push(c), vocalize: () => {} } as unknown as HunterContext;
    const shot: ShotInfo = { weaponId: 'pistol', time: 10, origin: { x: 0, y: 1.5, z: 0 }, dir: { x: 1, y: 0, z: 0 }, hitPoint: null, hitKind: 'hunter', normal: null, hunterId: 'auditor' };
    const internals = brain as unknown as { staggerEnd: number; committed: boolean; lastDur: number };
    const durations: number[] = [];
    let t = 10;
    for (let i = 0; i < 3; i++) {
      (ctx as { time: number }).time = t;
      brain.onShotHit(shot, ctx);
      durations.push(internals.lastDur);
      t += 0.45;
    }
    expect(durations[0]).toBeGreaterThanOrEqual(STAGGER_FLOOR - 1e-9);
    expect(durations[1]).toBeCloseTo(durations[0]! / 2, 5);
    expect(durations[2]).toBeGreaterThanOrEqual(CHAIN_STAGGER_MIN - 1e-9);
    expect(internals.committed).toBe(true);
    expect(cues).toContain('commit');
    // committed: further hits are shrugged off (no new stagger)
    const end = internals.staggerEnd;
    (ctx as { time: number }).time = t;
    brain.onShotHit(shot, ctx);
    expect(internals.staggerEnd).toBe(end);
    expect(cues).toContain('flinch');
    // after >= 4 s without a hit, a hit staggers >= the floor again
    (ctx as { time: number }).time = t + 4.5;
    h.mode = 'roam';
    brain.onShotHit({ ...shot }, ctx);
    expect(internals.staggerEnd - (t + 4.5)).toBeGreaterThanOrEqual(STAGGER_FLOOR - 1e-9);
    expect(internals.committed).toBe(false);
  });

  it('standing still and firing steadily at point blank is fatal (TurretBot)', () => {
    let deaths = 0;
    for (let i = 0; i < 6; i++) if (runEpisode(new TurretBot(500 + i), { seed: 500 + i, maxSeconds: 600 }).outcome === 'dead') deaths++;
    expect(deaths).toBe(6);
  });

  it('a relay hum draws it, then it leaves (no camping) while the player stays silent far away', () => {
    const world = createWorld({ seed: 11, brain: new AuditorBrain() });
    teleportPlayer(world, 6, 20); // checkpoint, silent and still
    teleportHunter(world, 60, 20);
    const ev: SimEvent[] = [];
    throwRelay(world, 'relay_east', ev);
    const relay = world.level.def.relays.find((r) => r.id === 'relay_east')!.pos;
    let near = 0, maxNear = 0, cameClose = false;
    for (let i = 0; i < 60 * 120; i++) {
      step(world, makeInput());
      const d = Math.hypot(world.hunters[0]!.pos.x - relay.x, world.hunters[0]!.pos.z - relay.z);
      if (d < 8) { near += DT; cameClose = true; } else near = 0;
      maxNear = Math.max(maxNear, near);
    }
    expect(cameClose).toBe(true);
    expect(maxNear).toBeLessThan(40);
  });

  it('the lift machinery draws it to the lobby, it never touches the locked lift door, and it does not camp the panel', () => {
    const world = createWorld({ seed: 4, brain: new AuditorBrain() });
    for (const r of world.relays) r.thrown = true;
    world.lift.phase = 'ready';
    teleportPlayer(world, 3.95, 25.2, Math.PI / 2); // at the panel, facing it (west)
    const ev = step(world, makeInput({ interact: true }));
    expect(ev.some((e) => e.type === 'lift' && e.phase === 'moving')).toBe(true);
    teleportPlayer(world, 31, 41); // anechoic chamber, silent
    teleportHunter(world, 50, 27.5);
    const panel = world.level.def.lift.panelPos;
    let near = 0, maxNear = 0, minD = Infinity;
    const all: SimEvent[] = [];
    for (let i = 0; i < 60 * 100 && world.phase === 'playing'; i++) {
      all.push(...step(world, makeInput()));
      const h = world.hunters[0]!;
      const d = Math.hypot(h.pos.x - panel.x, h.pos.z - panel.z);
      minD = Math.min(minD, d);
      if (d < 8) near += DT; else near = 0;
      maxNear = Math.max(maxNear, near);
      if ((world.lift.phase as string) === 'moving') expect(h.roomId).not.toBe('lift_car');
    }
    expect(minD).toBeLessThan(8);
    expect(maxNear).toBeLessThan(40);
    expect(all.some((e) => e.type === 'sound' && e.sound.kind === 'door-locked' && e.sound.source === 'hunter')).toBe(false);
  });

  it('bodies block: the hunter cannot walk through the player; contact means attack', () => {
    const world = createWorld({ seed: 8, brain: new AuditorBrain() });
    teleportPlayer(world, 30, 27.5, -Math.PI / 2); // facing east
    teleportHunter(world, 31.2, 27.5);
    let minD = Infinity;
    const all: SimEvent[] = [];
    for (let i = 0; i < 60 * 4 && world.phase === 'playing'; i++) {
      all.push(...step(world, makeInput({ moveZ: 1 }))); // the player walks into it
      minD = Math.min(minD, Math.hypot(world.hunters[0]!.pos.x - world.player.pos.x, world.hunters[0]!.pos.z - world.player.pos.z));
    }
    expect(minD).toBeGreaterThanOrEqual(0.75 - 0.02);
    expect(all.some((e) => e.type === 'hunter-attack-windup')).toBe(true);
  });
});

describe('Auditor never uses the player\'s true position', () => {
  // Two worlds identical except where a silent, motionless player stands: the hunter must behave identically
  // until it comes within touch/body range of either position.
  const cases: [number, [number, number], [number, number]][] = [
    [1, [6, 27.5], [18, 42.5]],
    [2, [24, 7.5], [60, 52.5]],
    [3, [45, 19.5], [5, 35]],
  ];
  for (const [seed, a, b] of cases) {
    it(`seed ${seed}`, () => {
      const wa = createWorld({ seed, brain: new AuditorBrain() });
      const wb = createWorld({ seed, brain: new AuditorBrain() });
      expect(teleportPlayer(wa, a[0], a[1])).toBe(true);
      expect(teleportPlayer(wb, b[0], b[1])).toBe(true);
      let compared = 0;
      for (let i = 0; i < 60 * 240; i++) {
        const ha = wa.hunters[0]!, hb = wb.hunters[0]!;
        const close = Math.min(Math.hypot(ha.pos.x - a[0], ha.pos.z - a[1]), Math.hypot(hb.pos.x - b[0], hb.pos.z - b[1]),
          Math.hypot(ha.pos.x - b[0], ha.pos.z - b[1]), Math.hypot(hb.pos.x - a[0], hb.pos.z - a[1]));
        if (close < 2.5) break;
        step(wa, makeInput()); step(wb, makeInput());
        expect(wb.hunters[0]!.pos).toEqual(wa.hunters[0]!.pos);
        expect(wb.hunters[0]!.mode).toBe(wa.hunters[0]!.mode);
        compared++;
      }
      expect(compared).toBeGreaterThan(60 * 30);
    });
  }
});

describe('Auditor memory', () => {
  it('round-trips through JSON, decays per night, and describes itself', () => {
    const r = runEpisode(new RunnerBot(7), { seed: 7, maxSeconds: 300 });
    const mem = JSON.parse(JSON.stringify(r.memory)) as JsonValue;
    const parsed = parseMemory(mem)!;
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed.rooms).length).toBeGreaterThan(0);
    const b = new AuditorBrain();
    b.deserialize(mem);
    expect(b.memory.nights).toBe(parsed.nights + 1);
    const room = Object.keys(parsed.rooms)[0]!;
    expect(b.memory.rooms[room] ?? 0).toBeLessThan(parsed.rooms[room]!);
    // serialize is pure: twice gives the same
    expect(b.serialize()).toEqual(b.serialize());
    const lines = describeMemory(mem);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.length).toBeLessThanOrEqual(5);
    // a long-running memory stays bounded
    let m: JsonValue = mem;
    for (let i = 0; i < 30; i++) { const x = new AuditorBrain(); x.deserialize(m); m = x.serialize(); }
    expect(JSON.stringify(m).length).toBeLessThan(4000);
  });

  it('ignores corrupt or old blobs safely', () => {
    const blobs: unknown[] = [null, 'garbage', 42, [], { v: 99 }, { v: 1, brain: 'stub' }, { v: 1, brain: 'auditor', rooms: 'x', doors: [1], lost: [{ x: 'a' }], found: {}, cadence: { rapid: NaN, measured: -5, single: 1e9 } }];
    for (const blob of blobs) {
      const b = new AuditorBrain();
      expect(() => b.deserialize(blob as JsonValue)).not.toThrow();
      expect(b.memory.cadence.rapid).toBeGreaterThanOrEqual(0);
      expect(b.memory.cadence.single).toBeLessThanOrEqual(10);
      expect(() => createWorld({ seed: 1, memory: blob as JsonValue })).not.toThrow();
      expect(describeMemory(blob).length).toBeGreaterThanOrEqual(3);
    }
    expect(STAGGER_FRESH).toBeGreaterThan(STAGGER_FLOOR);
  });

  it('a learned hiding place is searched first', () => {
    const brain = new AuditorBrain();
    // DELIBERATE DESIGN CHANGE (tune/first-night): learned places act in proportion to the competence the player has
    // shown (`skill`); this is a competent player's memory. The struggling-player case is tested below.
    brain.deserialize({ v: 1, brain: 'auditor', nights: 3, rooms: {}, doors: {}, lost: [], found: [{ x: 12.1, z: 35, n: 4 }], cadence: { rapid: 0, measured: 0, single: 0 }, skill: 10 });
    const world = createWorld({ seed: 2, brain });
    teleportPlayer(world, 15, 33.5, Math.PI); // locker room, facing south
    teleportHunter(world, 30, 27.5);
    run(world, 1, makeInput({ fire: true })); // one shot: it knows roughly where
    teleportPlayer(world, 4.5, 15); // vanish (test only)
    const internals = brain as unknown as { startSearch(ctx: HunterContext, lost: boolean): void; points: { x: number; z: number }[] };
    // drive one search start through a real context by stepping until it searches
    let searched = false;
    for (let i = 0; i < 60 * 60 && !searched; i++) { step(world, makeInput()); searched = world.hunters[0]!.mode === 'search'; }
    expect(searched).toBe(true);
    const first = internals.points[0] ?? world.hunters[0]!.targetPos!;
    expect(Math.hypot(first.x - 12.1, first.z - 35)).toBeLessThan(2.5);
  });
});

describe('Auditor learned routes (relay order)', () => {
  /** a veteran blob: the player always threw north, then east, then south */
  const veteran = (seq = 2.5): JsonValue => ({
    v: 1, brain: 'auditor', nights: 8, rooms: { north_corridor: 8, machine_hall: 12 }, doors: { d_ncorr_hydro: 4 }, lost: [], found: [],
    cadence: { rapid: 0, measured: 0, single: 0 }, firstRelay: { relay_north: 2.5 },
    relaySeq: { 'start>relay_north': seq, 'relay_north>relay_east': seq, 'relay_east>relay_south': seq },
  });
  const relayPos = (w: World, id: string) => w.level.def.relays.find((r) => r.id === id)!.pos;
  const dH = (w: World, p: { x: number; z: number }) => Math.hypot(w.hunters[0]!.pos.x - p.x, w.hunters[0]!.pos.z - p.z);

  it('learns the order it HEARS the relays thrown in', () => {
    const world = createWorld({ seed: 6, brain: new AuditorBrain() });
    teleportPlayer(world, 6, 20);
    const ev: SimEvent[] = [];
    throwRelay(world, 'relay_north', ev);
    run(world, 30);
    throwRelay(world, 'relay_east', ev);
    run(world, 30);
    const m = parseMemory(world.brains[0]!.serialize())!;
    expect(m.relaySeq['start>relay_north']).toBe(1);
    expect(m.relaySeq['relay_north>relay_east']).toBe(1);
    expect(m.firstRelay.relay_north).toBe(1);
  });

  it('goes ahead (silently) to wait outside the habitual first relay, never camping it; fresh memory does not', () => {
    const vet = createWorld({ seed: 3, memory: veteran() });
    const fresh = createWorld({ seed: 3 });
    for (const w of [vet, fresh]) teleportPlayer(w, 6, 20); // silent, far away
    const north = relayPos(vet, 'relay_north');
    let minVet = Infinity, clicks = 0;
    for (let i = 0; i < 60 * 45; i++) {
      const e = step(vet, makeInput());
      step(fresh, makeInput());
      clicks += e.filter((x) => x.type === 'sound' && x.sound.kind === 'hunter-click').length;
      minVet = Math.min(minVet, dH(vet, north));
    }
    expect(dH(vet, north)).toBeLessThan(16);
    expect(minVet).toBeGreaterThanOrEqual(CAMP_RADIUS);
    expect(vet.hunters[0]!.mode).toBe('roam');
    expect(Math.hypot(vet.hunters[0]!.vel.x, vet.hunters[0]!.vel.z)).toBeLessThan(0.2); // waiting
    expect(clicks).toBe(0);
    expect(dH(fresh, north)).toBeGreaterThan(20);
  });

  it('after the habitual first relay it goes ahead to the next one instead of the hum', () => {
    const world = createWorld({ seed: 3, memory: veteran() });
    teleportPlayer(world, 6, 20);
    run(world, 60 * 5);
    const ev: SimEvent[] = [];
    throwRelay(world, 'relay_north', ev);
    run(world, 60 * 40);
    expect(world.hunters[0]!.mode).toBe('roam');
    const east = relayPos(world, 'relay_east');
    expect(dH(world, east)).toBeLessThan(20);
    expect(dH(world, east)).toBeGreaterThanOrEqual(CAMP_RADIUS);
  });

  it('describeMemory reports the route only when the next night acts on it', () => {
    const lines = describeMemory(veteran());
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(lines).toContain('It waits near the Hydrophone Lab. You always go there first.');
    expect(lines.some((l) => l.includes('the Machine Hall'))).toBe(true);
    // a weak habit (decays below the threshold for the next night): neither described nor acted on
    const weak = veteran(1.2);
    (weak as { firstRelay: Record<string, number> }).firstRelay = {};
    expect(describeMemory(weak).some((l) => l.includes('You always go there first') || l.includes('goes ahead of you'))).toBe(false);
    const w = createWorld({ seed: 3, memory: weak });
    teleportPlayer(w, 6, 20);
    let intercepted = false;
    for (let i = 0; i < 60 * 45; i++) {
      step(w, makeInput());
      if ((w.brains[0] as unknown as { intercept: unknown }).intercept) intercepted = true;
    }
    expect(intercepted).toBe(false);
  });

  it('keeps every fairness invariant with a veteran memory', () => {
    const eps = [
      ...Array.from({ length: 5 }, (_, i) => runChecked(new CautiousBot(700 + i), 700 + i, 600, veteran())),
      ...Array.from({ length: 2 }, (_, i) => runChecked(new RunnerBot(710 + i), 710 + i, 600, veteran())),
      ...Array.from({ length: 2 }, (_, i) => runChecked(new HiderBot(720 + i), 720 + i, 600, veteran())),
    ];
    expect(eps.flatMap((r) => r.violations)).toEqual([]);
    expect(Math.max(...eps.map((r) => r.maxCampSeconds))).toBeLessThan(40);
  }, 120_000);

  it('never uses the player\'s true position with a veteran memory either', () => {
    const a: [number, number] = [6, 27.5], b: [number, number] = [60, 52.5];
    const wa = createWorld({ seed: 4, memory: veteran() });
    const wb = createWorld({ seed: 4, memory: veteran() });
    expect(teleportPlayer(wa, a[0], a[1])).toBe(true);
    expect(teleportPlayer(wb, b[0], b[1])).toBe(true);
    let compared = 0;
    for (let i = 0; i < 60 * 240; i++) {
      const ha = wa.hunters[0]!, hb = wb.hunters[0]!;
      const close = Math.min(Math.hypot(ha.pos.x - a[0], ha.pos.z - a[1]), Math.hypot(hb.pos.x - b[0], hb.pos.z - b[1]),
        Math.hypot(ha.pos.x - b[0], ha.pos.z - b[1]), Math.hypot(hb.pos.x - a[0], hb.pos.z - a[1]));
      if (close < 2.5) break;
      step(wa, makeInput()); step(wb, makeInput());
      expect(wb.hunters[0]!.pos).toEqual(wa.hunters[0]!.pos);
      compared++;
    }
    expect(compared).toBeGreaterThan(60 * 30);
  });
});
