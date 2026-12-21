/**
 * The Descent: the scripted prologue (src/sim/descent/director.ts, src/sim/hunter/tutorial.ts, src/sim/level/descent.ts).
 * The bot that follows every instruction completes it deterministically; each wrong move fails its beat with the right
 * line and the checkpoint restores cleanly; the player cannot die permanently; the Auditor's memory is untouched; a night
 * afterwards starts exactly as it would have; barred openings behave as specified.
 */
import { describe, expect, it } from 'vitest';
import { DescentBot, runDescent, type DescentMistake } from '../src/bot';
import {
  AuditorBrain, createDescentWorld, createWorld, DESCENT_BEATS, descentOf, getLevel, hashWorld, hitscan, LEVEL_DESCENT, LEVEL_M1,
  makeInput, propagate, emitSound, serializeMemory, step, TutorialBrain, type JsonValue,
} from '../src/sim';
import { descentWordCount } from '../src/ui/descent-lines';

const SEED = 11;

describe('The Descent: the reference run', () => {
  const a = runDescent(new DescentBot(), { seed: SEED });
  it('the DescentBot completes all seven beats, in order, without a fail', () => {
    expect(a.outcome).toBe('done');
    expect(a.fails).toEqual([]);
    expect(Object.keys(a.beatStarts).map(Number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const starts = Object.values(a.beatStarts);
    for (let i = 1; i < starts.length; i++) expect(starts[i]!).toBeGreaterThan(starts[i - 1]!);
    // every beat's teaching line was shown
    for (const l of ['b1_fire', 'b1_light', 'b2_it', 'b3_fire', 'b3_tells', 'b3_still', 'b3_silent', 'b4_wall', 'b5_scream', 'b5_go', 'b5_door', 'b6_hold', 'b6_loud', 'b7_white', 'b7_board'])
      expect(a.lines).toContain(l);
  });
  it('is deterministic: the same bot and seed give the same run, tick for tick', () => {
    const b = runDescent(new DescentBot(), { seed: SEED });
    expect(b.time).toBe(a.time);
    expect(b.lines).toEqual(a.lines);
    expect(hashWorld(b.world)).toBe(hashWorld(a.world));
  });
  it('takes about two and a half minutes for a bot that follows the lines at once (a human is slower)', () => {
    expect(a.time).toBeGreaterThan(110);
    expect(a.time).toBeLessThan(240);
  });
  it('ends with the doors shut and locked with the player inside the car, and the hunter outside', () => {
    const w = a.world;
    expect(descentOf(w)!.done).toBe(true);
    const car = w.level.rooms[w.level.roomIndex['sl2_car']!]!.rect;
    expect(w.player.pos.x).toBeLessThan(car.x1);
    expect(w.player.alive).toBe(true);
    const d = w.doors.find((x) => x.doorwayId === 'sd_lift')!;
    expect(d.open).toBe(false);
    expect(d.locked).toBe(true);
    expect(w.hunters[0]!.pos.x).toBeGreaterThan(3);
  });
  it('a human-paced player (stops to read each line, walks slower, pauses in the dark) finishes in 3-4 minutes without a fail', () => {
    const h = runDescent(new DescentBot(null, 'human'), { seed: SEED });
    expect(h.outcome).toBe('done');
    expect(h.fails).toEqual([]);
    expect(h.time).toBeGreaterThan(170);
    expect(h.time).toBeLessThan(260);
  });
  it('every checkpoint can be played from: the bot completes the rest from each beat', () => {
    for (let beat = 2; beat <= DESCENT_BEATS; beat++) {
      const r = runDescent(new DescentBot(), { seed: SEED, fromBeat: beat });
      expect(r.outcome, `from beat ${beat}`).toBe('done');
      expect(r.fails, `from beat ${beat}`).toEqual([]);
    }
  });
});

describe('The Descent: wrong moves fail the beat, the checkpoint restores it, nobody dies for good', () => {
  const cases: [DescentMistake, number, string][] = [
    ['move-on-pass', 4, 'f_heard'],
    ['no-shoot', 5, 'f_shoot'],
    ['turret', 5, 'f_cannot'],
    ['leave-door', 5, 'f_door'],
    ['stay-out', 7, 'f_board'],
    ['fire-in-lift', 7, 'f_heard'],
  ];
  for (const [mistake, beat, line] of cases) {
    it(`${mistake}: beat ${beat} fails with ${line}, restarts from its checkpoint, then completes`, () => {
      const restores: { hash: string; beat: number }[] = [];
      const r = runDescent(new DescentBot(mistake), { seed: SEED, fromBeat: beat, onRestore: (world, b) => restores.push({ hash: hashWorld(world), beat: b }) });
      expect(r.fails.map((f) => [f.beat, f.line])).toEqual([[beat, line]]);
      expect(r.outcome).toBe('done');
      // the restored world is exactly the checkpoint: same state as a fresh world created at that beat
      expect(restores).toHaveLength(1);
      expect(restores[0]!.beat).toBe(beat);
      expect(restores[0]!.hash).toBe(hashWorld(createDescentWorld(SEED, beat, 2)));
    });
  }
  it('a strike in the Descent is never permanent: the run goes on to the end', () => {
    let deaths = 0;
    const r = runDescent(new DescentBot('no-shoot'), { seed: SEED, fromBeat: 5, onTick: (w, ev) => { if (ev.some((e) => e.type === 'player-death')) deaths++; void w; } });
    expect(deaths).toBe(1);
    expect(r.outcome).toBe('done');
    expect(r.world.player.alive).toBe(true);
  });
});

describe('The Descent leaves the nights alone', () => {
  it('its hunter is a scripted TutorialBrain that learns nothing', () => {
    const w = createDescentWorld(SEED);
    expect(w.mode).toBe('descent');
    expect(w.brains[0]).toBeInstanceOf(TutorialBrain);
    expect(serializeMemory(w)).toBeNull();
  });
  it('a night after a Descent is identical to a night without one (memory, level caches, door flags)', () => {
    const veteran = (() => {
      const w = createWorld({ seed: 3 });
      for (let i = 0; i < 600; i++) step(w, makeInput({ moveZ: 1, fire: i % 90 === 0 }));
      return serializeMemory(w) as JsonValue;
    })();
    const play = (): string => {
      const w = createWorld({ seed: 5, memory: veteran });
      for (let i = 0; i < 900; i++) step(w, makeInput({ moveZ: i % 200 < 100 ? 1 : 0, yawDelta: 0.004, fire: i % 150 === 0 }));
      return hashWorld(w);
    };
    const before = play();
    runDescent(new DescentBot('turret'), { seed: SEED, fromBeat: 5 });
    runDescent(new DescentBot(), { seed: SEED });
    expect(play()).toBe(before);
    const night = createWorld({ seed: 5, memory: veteran });
    expect(night.mode).toBe('night');
    expect(night.level.def.id).toBe('m1');
    expect(night.brains[0]).toBeInstanceOf(AuditorBrain);
    expect(night.player.pos).toEqual(LEVEL_M1.playerSpawn.pos);
  });
  it('the night win rule is unchanged, the Descent has its own end', () => {
    const w = createDescentWorld(SEED, 7);
    // the lift open with the player in the car does not end a Descent by itself
    w.lift.phase = 'open';
    w.doors.find((d) => d.doorwayId === 'sd_lift')!.open = true;
    w.player.pos = { x: 1.5, z: 44.5 };
    step(w, makeInput({}));
    expect(w.phase).toBe('playing');
  });
});

describe('barred openings', () => {
  const level = getLevel(LEVEL_DESCENT);
  const w = createDescentWorld(SEED, 3);
  it('block bodies, but not sight; navigation never routes through them', () => {
    expect(level.collision.circleBlocked({ x: 32, z: 14.1 }, 0.3)).toBe(true);
    expect(level.collision.lineOfSight({ x: 32, z: 15.5 }, { x: 32, z: 12.5 })).toBe(true);
    const moved = level.collision.moveCircle({ x: 32, z: 15 }, { x: 0, z: -2 }, 0.3);
    expect(moved.z).toBeGreaterThanOrEqual(14.29);
    const path = level.nav(0.45).findPath({ x: 32, z: 15.5 }, { x: 32, z: 12.5 })!;
    expect(path.length).toBeGreaterThan(3); // the long way round
  });
  it('sound passes straight through (direct)', () => {
    const ev = emitSound(w, 'footstep-walk', { x: 32, y: 0, z: 15.2 }, 'player', 'player');
    const pr = propagate(w, ev, { x: 32, y: 2.2, z: 12.8 });
    expect(pr.direct).toBe(true);
    expect(pr.audible).toBe(true);
    w.pendingSounds = [];
  });
  it('bullets pass between the bars; a strike does not reach through them', () => {
    const v = createDescentWorld(SEED, 3);
    v.hunters[0]!.pos = { x: 33, z: 13.5 };
    v.player.pos = { x: 33, z: 14.31 }; v.player.yaw = 0; v.player.pitch = 0;
    const shot = hitscan(v, { x: 33, y: 1.62, z: 14.31 }, 0, 0, 60);
    expect(shot.hitKind).toBe('hunter');
    // a hunter pressed to the bars, within strike reach, cannot kill through them
    const b = v.brains[0] as TutorialBrain;
    b.command({ kind: 'charge', speed: 3, windup: 0, strike: true }, 0);
    for (let i = 0; i < 120; i++) step(v, makeInput({}));
    expect(v.player.alive).toBe(true);
  });
  it('carry no egress marker', async () => {
    const { markerDefs } = await import('../src/render/markers');
    expect(markerDefs(level).some((m) => m.doorwayId === 'sd_bars')).toBe(false);
    expect(markerDefs(level).filter((m) => m.color === 'white').length).toBe(2);
    expect(markerDefs(level).filter((m) => m.color === 'amber').length).toBe(4);
  });
});

describe('The Descent: words', () => {
  it('teaches in fewer than 120 words of instruction (the fail lines are counted apart)', () => {
    const n = descentWordCount();
    expect(n.lines).toBeLessThan(120);
    expect(n.fails).toBeLessThan(30);
  });
});
