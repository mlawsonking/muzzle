/**
 * The Descent, played out of order: a first-time player cannot skip it, so no order of doing the right things may leave
 * it waiting for something that has already happened (src/sim/descent/director.ts).
 */
import { describe, expect, it } from 'vitest';
import { createDescentWorld, descentOf, makeInput, step, teleportPlayer, vmath, type DescentLine, type Input, type World } from '../src/sim';

const SEED = 11;
const run = (w: World, seconds: number, input: Partial<Input> = {}, until: () => boolean = () => false): boolean => {
  for (let i = 0; i < seconds * 60; i++) { if (until()) return true; step(w, makeInput(input)); }
  return until();
};
const press = (w: World): void => { step(w, makeInput({ interact: true })); step(w, makeInput({})); };
const stand = (w: World, x: number, z: number, yaw: number): void => { expect(teleportPlayer(w, x, z, yaw)).toBe(true); };
const EAST = -Math.PI / 2, WEST = Math.PI / 2;
/** stand at the relay panel and hold E until it is thrown */
const throwRelay = (w: World): void => { stand(w, 12.6, 32.6, EAST); expect(run(w, 3, { interact: true }, () => w.relays[0]!.thrown)).toBe(true); step(w, makeInput({})); };
const callLift = (w: World): void => { stand(w, 4, 42.2, WEST); press(w); expect(w.lift.phase).toBe('moving'); };
const board = (w: World): boolean => { stand(w, 4.2, 44.5, WEST); return run(w, 20, { moveZ: 1 }, () => descentOf(w)!.done); };

describe('The Descent has no dead ends', () => {
  it('the relay thrown while it is still at the door (beat 5): beat 6 goes on, the lobby opens, the lift comes', () => {
    const w = createDescentWorld(SEED, 5), d = descentOf(w)!;
    stand(w, 5.3, 29.5, 0);
    expect(run(w, 30, {}, () => d.line === 'b5_scream')).toBe(true);
    const h = w.hunters[0]!;
    w.player.yaw = vmath.yawOf({ x: h.pos.x - w.player.pos.x, z: h.pos.z - w.player.pos.z });
    run(w, 1, {}, () => h.mode === 'charge');
    step(w, makeInput({ fire: true }));
    expect(run(w, 2, {}, () => d.line === 'b5_go')).toBe(true);
    // through the door, shut behind them, and straight to the panel
    throwRelay(w);
    expect(d.beat).toBe(5);
    expect(run(w, 60, {}, () => d.beat === 7)).toBe(true);
    expect(d.shown).toContain('b6_loud');
    expect(w.doors.find((x) => x.doorwayId === 'sd_relay_lobby')!.locked).toBe(false);
    callLift(w);
    expect(run(w, 20, {}, () => w.lift.phase === 'open')).toBe(true);
    expect(board(w)).toBe(true);
  });
  it('the lift called while beat 6 still shows its last line: beat 7 takes the call, and boarding ends it', () => {
    const w = createDescentWorld(SEED, 6), d = descentOf(w)!;
    throwRelay(w);
    run(w, 1);
    callLift(w);
    expect(d.beat).toBe(6);
    expect(run(w, 20, {}, () => w.lift.phase === 'open')).toBe(true);
    expect(d.beat).toBe(7);
    expect(d.sub).not.toBe('find');
    expect(board(w)).toBe(true);
  });
  it('the pistol emptied before "Fire once.": the reload key is named, and the beat goes on after it', () => {
    const w = createDescentWorld(SEED, 3), d = descentOf(w)!;
    const line = (): DescentLine | null => d.line;
    w.player.weapon.mag = 0;
    step(w, makeInput({ fire: true })); step(w, makeInput({}));
    expect(line()).toBe('b5_reload');
    step(w, makeInput({ reload: true }));
    run(w, 2);
    expect(line()).toBe('b3_fire');
    step(w, makeInput({ fire: true }));
    expect(line()).toBe('b3_tells');
  });
  it('"Do not move." obeyed outside the gallery: once it has gone by, the way on opens', () => {
    const w = createDescentWorld(SEED, 4), d = descentOf(w)!;
    expect(run(w, 5, { moveZ: 1 }, () => d.line === 'b4_wall')).toBe(true);
    stand(w, 37, 14.6, WEST);
    expect(run(w, 90, {}, () => d.sub === 'clear')).toBe(true);
    expect(d.fail).toBeNull();
    expect(d.line).toBeNull();
    expect(w.doors.find((x) => x.doorwayId === 'sd_gallery_long')!.locked).toBe(false);
  });
});
