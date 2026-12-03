import { describe, expect, it } from 'vitest';
import { createWorld, makeInput, step, StubBrain, teleportHunter, teleportPlayer, type SimEvent } from '../src/sim';

describe('stub hunter', () => {
  it('hears a gunshot, comes, winds up and kills', () => {
    const world = createWorld({ seed: 5, brain: new StubBrain() });
    teleportPlayer(world, 30, 27.5, Math.PI); // facing south wall in the spine
    teleportHunter(world, 45, 27.5);
    const all: SimEvent[] = [];
    all.push(...step(world, makeInput({ fire: true })));
    for (let i = 0; i < 60 * 30 && world.phase === 'playing'; i++) all.push(...step(world, makeInput()));
    expect(world.phase).toBe('dead');
    const windup = all.find((e) => e.type === 'hunter-attack-windup');
    const death = all.find((e) => e.type === 'player-death');
    expect(windup).toBeDefined(); expect(death).toBeDefined();
    expect((death!.tick - windup!.tick) / 60).toBeCloseTo(0.6, 1);
    expect(all.some((e) => e.type === 'sound' && e.sound.kind === 'hunter-step')).toBe(true);
  });

  it('a standing, silent player is not found by a sound-only hunter (short horizon)', () => {
    const world = createWorld({ seed: 5, brain: new StubBrain() });
    teleportPlayer(world, 4.5, 23.5);
    for (let i = 0; i < 60 * 60; i++) step(world, makeInput());
    // the stub roams randomly, so this is probabilistic; with this seed it does not stumble onto us
    expect(world.phase).toBe('playing');
  });

  it('brains are injectable and memory round-trips', () => {
    const brain = new StubBrain();
    const world = createWorld({ seed: 1, brain, memory: { v: 1 } });
    expect(world.brains[0]).toBe(brain);
    expect(world.brains[0]!.serialize()).toEqual({ v: 1, brain: 'stub' });
  });

  it('opens closed doors in its way, loudly', () => {
    const world = createWorld({ seed: 2, brain: new StubBrain() });
    teleportPlayer(world, 15, 35, 0); // locker room (behind the closed spine->lockers door)
    teleportHunter(world, 15, 27.2);
    const all: SimEvent[] = [];
    all.push(...step(world, makeInput({ fire: true })));
    for (let i = 0; i < 60 * 10 && world.phase === 'playing'; i++) all.push(...step(world, makeInput()));
    expect(all.some((e) => e.type === 'door' && e.by === 'hunter')).toBe(true);
    expect(all.some((e) => e.type === 'sound' && e.sound.kind === 'door-bash')).toBe(true);
  });
});
