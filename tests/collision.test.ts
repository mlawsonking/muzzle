import { describe, expect, it } from 'vitest';
import { RandomWalkBot, observe } from '../src/bot';
import { createWorld, getLevel, makeInput, roomAt, step, Rng, type SimEvent } from '../src/sim';
import { InertBrain } from './helpers';

describe('collision', () => {
  it('player never leaves the level over 100k random-input steps', () => {
    const level = getLevel();
    let violations = 0;
    for (let s = 0; s < 4; s++) {
      const world = createWorld({ seed: 100 + s, brain: new InertBrain() });
      const bot = new RandomWalkBot(100 + s);
      const rng = new Rng(s);
      let events: SimEvent[] = [];
      for (let i = 0; i < 25_000; i++) {
        // occasionally spin hard into walls at full run to stress sliding/corners
        const input = makeInput(bot.act(observe(world, events)));
        if (i % 500 < 50) { input.moveZ = 1; input.run = true; input.yawDelta = rng.range(-0.3, 0.3); }
        const prev = { ...world.player.pos };
        events = step(world, input);
        const p = world.player.pos;
        if (!roomAt(level, p)) violations++;
        if (level.collision.circleBlocked(p, world.player.radius - 0.02, true, true)) violations++;
        if (level.collision.crossesBarrier(prev, p)) violations++;
      }
      expect(world.phase).toBe('playing');
    }
    expect(violations).toBe(0);
  });

  it('closed doors block, open doors do not', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    const level = world.level;
    const di = level.doorwayIndex['d_lobby_lockers']!;
    const fr = level.doorFrames[di]!;
    const a = { x: fr.a.x - 1, z: (fr.a.z + fr.b.z) / 2 }, b = { x: fr.a.x + 1, z: a.z };
    expect(level.collision.lineOfSight(a, b)).toBe(false);
    world.doors.find((d) => d.index === di)!.open = true; world.doorsVersion++;
    step(world, makeInput());
    expect(level.collision.lineOfSight(a, b)).toBe(true);
  });

  it('raycast down the spine reaches far (sightline > 35 m)', () => {
    const level = getLevel();
    const hit = level.collision.raycast({ x: 12, z: 27.5 }, { x: 1, z: 0 }, 100, { props: true, doors: false });
    expect(hit).not.toBeNull();
    expect(hit!.t).toBeGreaterThan(35);
  });
});
