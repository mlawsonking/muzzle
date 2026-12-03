import { describe, expect, it } from 'vitest';
import { createWorld, findInteractTarget, makeInput, step, teleportPlayer, vmath, type SimEvent, type World } from '../src/sim';
import { InertBrain } from './helpers';

function holdInteract(world: World, seconds: number): SimEvent[] {
  const out: SimEvent[] = [];
  out.push(...step(world, makeInput({ interact: false })));
  for (let i = 0; i < seconds * 60; i++) out.push(...step(world, makeInput({ interact: true })));
  out.push(...step(world, makeInput({ interact: false })));
  return out;
}

function standAt(world: World, target: { x: number; z: number }, facingYaw: number, back = 0.8): void {
  const f = vmath.forwardOf(facingYaw);
  const ok = teleportPlayer(world, target.x + f.x * back, target.z + f.z * back, vmath.wrapAngle(facingYaw + Math.PI));
  expect(ok).toBe(true);
}

describe('objective flow', () => {
  it('lift panel is denied before the relays are thrown', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    standAt(world, world.level.def.lift.panelPos, -Math.PI / 2);
    expect(findInteractTarget(world)?.kind).toBe('lift-panel');
    const ev = holdInteract(world, 0.1);
    expect(ev.some((e) => e.type === 'lift' && e.phase === 'denied')).toBe(true);
    expect(world.lift.phase).toBe('unpowered');
  });

  it('relays need a ~2 s hold; releasing early aborts', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    const r = world.level.def.relays[0]!;
    standAt(world, r.pos, r.facingYaw);
    const ev = holdInteract(world, 1.0);
    expect(ev.some((e) => e.type === 'relay' && e.state === 'aborted')).toBe(true);
    expect(world.relays[0]!.thrown).toBe(false);
    const ev2 = holdInteract(world, 2.1);
    expect(ev2.some((e) => e.type === 'relay' && e.state === 'thrown')).toBe(true);
    const clunk = ev2.find((e) => e.type === 'sound' && e.sound.kind === 'relay-clunk');
    expect(clunk && clunk.type === 'sound' && clunk.sound.loudness).toBeGreaterThan(100);
  });

  it('3 relays -> call lift -> 45 s of machinery -> doors open -> board = win', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    for (const r of world.level.def.relays) { standAt(world, r.pos, r.facingYaw); holdInteract(world, 2.1); }
    expect(world.relays.every((r) => r.thrown)).toBe(true);
    expect(world.lift.phase).toBe('ready');
    standAt(world, world.level.def.lift.panelPos, -Math.PI / 2);
    const call = holdInteract(world, 0.05);
    expect(call.some((e) => e.type === 'lift' && e.phase === 'moving')).toBe(true);
    const all: SimEvent[] = [];
    const t0 = world.time;
    while (world.lift.phase === 'moving') all.push(...step(world, makeInput()));
    expect(world.time - t0).toBeGreaterThan(44); expect(world.time - t0).toBeLessThan(46.5);
    expect(all.filter((e) => e.type === 'sound' && e.sound.kind === 'lift-machinery').length).toBeGreaterThan(15);
    expect(all.some((e) => e.type === 'door' && e.doorwayId === 'd_lift' && e.open)).toBe(true);
    expect(world.phase).toBe('playing');
    // walk west into the car
    teleportPlayer(world, 4.2, 27.5, Math.PI / 2);
    let won = false;
    for (let i = 0; i < 300 && !won; i++) for (const e of step(world, makeInput({ moveZ: 1 }))) if (e.type === 'win') won = true;
    expect(won).toBe(true);
    expect(world.phase).toBe('won');
    expect(step(world, makeInput({ moveZ: 1 }))).toEqual([]); // frozen after the end
  });

  it('doors toggle on interact; locked lift door only rattles', () => {
    const world = createWorld({ seed: 1, brain: new InertBrain() });
    teleportPlayer(world, 9.8, 31, -Math.PI / 2); // facing the lobby->lockers door (east)
    const ev = holdInteract(world, 0.05);
    expect(ev.some((e) => e.type === 'door' && e.doorwayId === 'd_lobby_lockers' && e.open)).toBe(true);
    teleportPlayer(world, 4.2, 27.5, Math.PI / 2);
    const ev2 = holdInteract(world, 0.05);
    expect(ev2.some((e) => e.type === 'sound' && e.sound.kind === 'door-locked')).toBe(true);
    expect(ev2.some((e) => e.type === 'door')).toBe(false);
  });
});
