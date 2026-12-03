import { describe, expect, it } from 'vitest';
import { getLevel, HUNTER_RADIUS, LEVEL_M1, vmath } from '../src/sim';

const level = getLevel();

describe('navigation', () => {
  it('every room is reachable from every other for the hunter (0.45 m)', () => {
    const nav = level.nav(HUNTER_RADIUS);
    const roomComp = level.rooms.map((r) => {
      const c = vmath.rectCenter(r.rect);
      const k = nav.snap(c, 6);
      return k >= 0 ? nav.component[k]! : -1;
    });
    expect(roomComp.every((c) => c > 0)).toBe(true);
    expect(new Set(roomComp).size).toBe(1);
    // and actual A* paths between all pairs of rooms
    let fails = 0;
    for (let i = 0; i < level.rooms.length; i++)
      for (let j = i + 1; j < level.rooms.length; j++) {
        const p = nav.findPath(vmath.rectCenter(level.rooms[i]!.rect), vmath.rectCenter(level.rooms[j]!.rect));
        if (!p || p.length === 0) fails++;
      }
    expect(fails).toBe(0);
  });

  it('every doorway is passable for the hunter', () => {
    const nav = level.nav(HUNTER_RADIUS);
    for (const f of level.doorFrames) {
      const mid = { x: (f.a.x + f.b.x) / 2, z: (f.a.z + f.b.z) / 2 };
      const a = { x: mid.x - f.normal.x * 0.6, z: mid.z - f.normal.z * 0.6 }, b = { x: mid.x + f.normal.x * 0.6, z: mid.z + f.normal.z * 0.6 };
      const path = nav.findPath(a, b);
      expect(path, f.doorwayId).not.toBeNull();
      const L = path!.reduce((acc, p, i) => acc + vmath.dist(i ? path![i - 1]! : a, p), 0);
      expect(L, f.doorwayId).toBeLessThan(3); // goes straight through, not around the map
    }
  });

  it('every relay and the lift are reachable for the player', () => {
    const nav = level.nav(0.3);
    const start = LEVEL_M1.playerSpawn.pos;
    for (const r of LEVEL_M1.relays) expect(nav.findPath(start, r.pos), r.id).not.toBeNull();
    expect(nav.findPath(start, LEVEL_M1.lift.panelPos)).not.toBeNull();
    const car = level.rooms.find((r) => r.id === LEVEL_M1.lift.carRoomId)!;
    expect(nav.findPath(start, vmath.rectCenter(car.rect))).not.toBeNull();
  });

  it('paths follow walkable cells', () => {
    const nav = level.nav(HUNTER_RADIUS);
    const p = nav.findPath(LEVEL_M1.hunterSpawns[0]!.pos, LEVEL_M1.playerSpawn.pos)!;
    let prev = LEVEL_M1.hunterSpawns[0]!.pos;
    for (const q of p) { expect(nav.clearLine(prev, q)).toBe(true); prev = q; }
  });
});
