import { describe, expect, it } from 'vitest';
import { createWorld, effectiveFireInterval, makeInput, MAX_SHOTS_PER_SECOND, step, teleportHunter, teleportPlayer, WEAPONS, type SimEvent } from '../src/sim';
import { InertBrain } from './helpers';

describe('gun', () => {
  it('photosensitivity cap is <= 3 shots/s and enforced for every weapon', () => {
    expect(MAX_SHOTS_PER_SECOND).toBeLessThanOrEqual(3);
    for (const w of Object.values(WEAPONS)) expect(effectiveFireInterval(w)).toBeGreaterThanOrEqual(1 / 3);
    expect(effectiveFireInterval({ ...WEAPONS.pistol, fireInterval: 0.01 })).toBeCloseTo(1 / MAX_SHOTS_PER_SECOND);
  });

  it('mashing fire every other tick never exceeds the cap', () => {
    const world = createWorld({ seed: 3, brain: new InertBrain() });
    const shotTimes: number[] = [];
    for (let i = 0; i < 60 * 20; i++) {
      const ev = step(world, makeInput({ fire: i % 2 === 0, reload: world.player.weapon.mag === 0 && i % 2 === 1 }));
      for (const e of ev) if (e.type === 'shot') shotTimes.push(e.shot.time);
    }
    expect(shotTimes.length).toBeGreaterThan(10);
    for (let i = 1; i < shotTimes.length; i++) expect(shotTimes[i]! - shotTimes[i - 1]!).toBeGreaterThanOrEqual(1 / MAX_SHOTS_PER_SECOND - 1e-9);
    for (let i = 0; i < shotTimes.length; i++) {
      const inWindow = shotTimes.filter((t) => t >= shotTimes[i]! && t < shotTimes[i]! + 1).length;
      expect(inWindow).toBeLessThanOrEqual(3);
    }
  });

  it('is semi-automatic: holding fire shoots once', () => {
    const world = createWorld({ seed: 3, brain: new InertBrain() });
    let shots = 0;
    for (let i = 0; i < 120; i++) for (const e of step(world, makeInput({ fire: true }))) if (e.type === 'shot') shots++;
    expect(shots).toBe(1);
  });

  it('12-round magazine, dry fire, staged 1.8 s reload', () => {
    const world = createWorld({ seed: 3, brain: new InertBrain() });
    const all: SimEvent[] = [];
    for (let i = 0; i < 13 * 30; i++) all.push(...step(world, makeInput({ fire: i % 30 === 0 })));
    expect(all.filter((e) => e.type === 'shot').length).toBe(12);
    expect(all.some((e) => e.type === 'sound' && e.sound.kind === 'dry-fire')).toBe(true);
    const t0 = world.time;
    const evs: SimEvent[] = [];
    evs.push(...step(world, makeInput({ reload: true })));
    let n = 0;
    while (world.player.weapon.reloading && n++ < 400) evs.push(...step(world, makeInput()));
    expect(world.time - t0).toBeCloseTo(1.8, 1);
    expect(world.player.weapon.mag).toBe(12);
    const stages = evs.filter((e) => e.type === 'reload').map((e) => (e as { stage: string }).stage);
    expect(stages).toEqual(['start', 'mag-out', 'mag-in', 'slide', 'done']);
    const sounds = evs.filter((e) => e.type === 'sound').map((e) => (e as { sound: { kind: string } }).sound.kind);
    expect(sounds).toEqual(['reload-mag-out', 'reload-mag-in', 'reload-slide']);
  });

  it('shot events carry origin, direction, hit point, kind and normal; hits stagger the stub hunter', () => {
    const world = createWorld({ seed: 3 });
    teleportPlayer(world, 14, 27.5, -Math.PI / 2); // facing east down the spine
    teleportHunter(world, 22, 27.5);
    let shot = null; let hit = false;
    for (let i = 0; i < 3 && !shot; i++) for (const e of step(world, makeInput({ fire: i === 0 }))) { if (e.type === 'shot') shot = e.shot; if (e.type === 'hunter-hit') hit = true; }
    expect(shot).not.toBeNull();
    expect(shot!.hitKind).toBe('hunter');
    expect(hit).toBe(true);
    expect(shot!.hitPoint!.x).toBeGreaterThan(21); expect(shot!.normal!.x).toBeLessThan(0);
    expect(Math.hypot(shot!.dir.x, shot!.dir.y, shot!.dir.z)).toBeCloseTo(1, 6);
    expect(world.player.weapon.flash).toBeCloseTo(0.09, 6);
    let staggered = false;
    for (let i = 0; i < 5; i++) for (const e of step(world, makeInput())) if (e.type === 'hunter-stagger') staggered = true;
    expect(staggered || world.hunters[0]!.mode === 'staggered').toBe(true);
    expect(world.player.weapon.flash).toBeGreaterThan(0); // 5 ticks = 83 ms: still lit
    step(world, makeInput());
    expect(world.player.weapon.flash).toBe(0); // 6 ticks = 100 ms: dark (flash lasts ~90 ms)
  });

  it('a shot at a wall reports a wall hit with a normal facing the shooter', () => {
    const world = createWorld({ seed: 3, brain: new InertBrain() });
    teleportPlayer(world, 6, 27.5, Math.PI); // facing south (+Z) in the lobby
    let shot = null;
    for (const e of step(world, makeInput({ fire: true }))) if (e.type === 'shot') shot = e.shot;
    expect(['wall', 'door', 'prop']).toContain(shot!.hitKind);
    expect(shot!.normal!.z).toBeLessThan(0);
  });
});
