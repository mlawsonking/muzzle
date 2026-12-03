import { describe, expect, it } from 'vitest';
import { createWorld, propagate, SOUND_LOUDNESS, type SoundEvent, type Vec3, type World } from '../src/sim';
import { InertBrain } from './helpers';

const ev = (_world: World, pos: Vec3, kind: SoundEvent['kind'] = 'gunshot'): SoundEvent =>
  ({ id: 1, kind, pos, loudness: SOUND_LOUDNESS[kind], time: 0, source: 'world', sourceId: 'test', roomId: null });

function setDoor(world: World, id: string, open: boolean): void {
  const idx = world.level.doorwayIndex[id]!;
  world.doors.find((d) => d.index === idx)!.open = open;
  world.doorsVersion++;
}

describe('sound propagation', () => {
  it('is monotonic with distance (direct, along the spine)', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    let last = Infinity;
    for (let x = 13; x <= 54; x += 1.5) {
      const p = propagate(world, ev(world, { x, y: 1.5, z: 27.5 }), { x: 12, y: 1.6, z: 27.5 });
      expect(p.direct).toBe(true);
      expect(p.perceivedLoudness).toBeLessThan(last);
      last = p.perceivedLoudness;
    }
  });

  it('is monotonic with distance (indirect, through portals)', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    // listener in the cold store corner, sources deeper and deeper along the spine
    let last = Infinity;
    for (let x = 20; x <= 55; x += 2.5) {
      const p = propagate(world, ev(world, { x, y: 1.5, z: 27.5 }), { x: 32.5, y: 1.6, z: 19.5 });
      expect(p.perceivedLoudness).toBeLessThanOrEqual(last + 1e-9);
      if (x > 30) last = p.perceivedLoudness; // the nearest point to the listener is mid-spine
    }
  });

  it('a closed door is quieter than an open one', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    const src = ev(world, { x: 32.3, y: 1.0, z: 19.6 }); // cold store, far corner
    const lis = { x: 24, y: 1.6, z: 25 }; // galley
    setDoor(world, 'd_galley_cold', true);
    const open = propagate(world, src, lis);
    setDoor(world, 'd_galley_cold', false);
    const closed = propagate(world, src, lis);
    expect(open.direct).toBe(false);
    expect(closed.perceivedLoudness).toBeLessThan(open.perceivedLoudness - 10);
    expect(closed.occlusion).toBeGreaterThan(open.occlusion);
    expect(closed.closedDoors).toBeGreaterThanOrEqual(1);
  });

  it('apparentPos is the last portal when there is no line of sight', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    setDoor(world, 'd_galley_cold', true);
    const p = propagate(world, ev(world, { x: 32.3, y: 1.0, z: 19.6 }), { x: 24, y: 1.6, z: 25 });
    expect(p.direct).toBe(false);
    const d = world.level.def.doorways.find((x) => x.id === 'd_galley_cold')!;
    expect(p.apparentPos.x).toBeCloseTo(d.at.x, 5);
    expect(p.apparentPos.z).toBeCloseTo(d.at.z, 5);
    expect(p.pathLength).toBeGreaterThan(Math.hypot(32.3 - 24, 19.6 - 25));
  });

  it('a gunshot carries across the map; a crouched step does not', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    const far = { x: 68, y: 2, z: 36 };
    const shot = propagate(world, ev(world, { x: 6, y: 1.5, z: 27.5 }, 'gunshot'), far);
    expect(shot.audible).toBe(true);
    const step = propagate(world, { ...ev(world, { x: 6, y: 0, z: 27.5 }, 'footstep-crouch') }, { x: 14, y: 1.6, z: 27.5 });
    expect(step.audible).toBe(false);
  });

  it('the anechoic chamber swallows sound', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    setDoor(world, 'd_ante_anechoic', true);
    const lis = { x: 30, y: 1.6, z: 30.5 };
    const inside = propagate(world, ev(world, { x: 28, y: 1.5, z: 44 }), lis);
    const outside = propagate(world, ev(world, { x: 28, y: 1.5, z: 30 }), { x: 32, y: 1.6, z: 40 });
    expect(inside.perceivedLoudness).toBeLessThan(outside.perceivedLoudness - 5);
  });

  it('is fast: 2000 propagations well under 100 ms', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    propagate(world, ev(world, { x: 6, y: 1, z: 27 }), { x: 60, y: 1, z: 45 });
    const t0 = performance.now();
    for (let i = 0; i < 2000; i++) propagate(world, ev(world, { x: 5 + (i % 60), y: 1, z: 27.5 }), { x: 60, y: 1.6, z: 45 + (i % 8) });
    expect(performance.now() - t0).toBeLessThan(100);
  });
});
