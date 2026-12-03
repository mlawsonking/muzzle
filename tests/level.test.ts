import { describe, expect, it } from 'vitest';
import { getLevel, LEVEL_M1, roomAt, validateLevel, vmath } from '../src/sim';

const level = getLevel(LEVEL_M1);
const room = (id: string) => level.rooms.find((r) => r.id === id)!;
const w = (id: string) => room(id).rect.x1 - room(id).rect.x0;
const h = (id: string) => room(id).rect.z1 - room(id).rect.z0;

describe('M1 level data', () => {
  it('validates', () => expect(validateLevel(LEVEL_M1)).toEqual([]));
  it('has 24-30 rooms on a ~70 x 55 m footprint', () => {
    expect(level.rooms.length).toBeGreaterThanOrEqual(24);
    expect(level.rooms.length).toBeLessThanOrEqual(30);
    const xs = level.rooms.flatMap((r) => [r.rect.x0, r.rect.x1]), zs = level.rooms.flatMap((r) => [r.rect.z0, r.rect.z1]);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThanOrEqual(65);
    expect(Math.max(...zs) - Math.min(...zs)).toBeGreaterThanOrEqual(48);
  });
  it('has the required set pieces', () => {
    expect(Math.max(w('spine'), h('spine'))).toBeGreaterThanOrEqual(35);
    expect(w('machine_hall')).toBeCloseTo(18, 0); expect(h('machine_hall')).toBeCloseTo(14, 0);
    expect(room('machine_hall').ceiling).toBe(6);
    expect(level.rooms.some((r) => r.acoustics.floor === 'water')).toBe(true);
    expect(room('anechoic').acoustics.damping).toBe(1);
    for (const k of ['control', 'server', 'lockers', 'dormitory', 'mess', 'lab', 'stairwell', 'lobby', 'lift'] as const)
      expect(level.rooms.some((r) => r.kind === k), k).toBe(true);
  });
  it('is loopy: almost every room has 2+ exits, only a few dead ends', () => {
    const exits = new Map(level.rooms.map((r) => [r.id, 0]));
    for (const d of LEVEL_M1.doorways) { exits.set(d.a, exits.get(d.a)! + 1); exits.set(d.b, exits.get(d.b)! + 1); }
    const deadEnds = [...exits].filter(([, n]) => n < 2).map(([id]) => id);
    expect(deadEnds.length).toBeLessThanOrEqual(4);
    expect(deadEnds).toContain('lift_car');
  });
  it('spreads relays across wings, lift near start, hunter far away', () => {
    const rs = LEVEL_M1.relays;
    expect(new Set(rs.map((r) => r.roomId)).size).toBe(3);
    for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) expect(vmath.dist(rs[i]!.pos, rs[j]!.pos)).toBeGreaterThan(25);
    const spawn = LEVEL_M1.playerSpawn.pos;
    expect(roomAt(level, spawn)!.id).toBe(LEVEL_M1.lift.lobbyRoomId);
    for (const r of rs) expect(vmath.dist(spawn, r.pos)).toBeGreaterThan(25);
    expect(vmath.dist(spawn, LEVEL_M1.hunterSpawns[0]!.pos)).toBeGreaterThan(40);
  });
  it('derives geometry: walls face into their rooms, door frames for every doorway', () => {
    expect(level.doorFrames.length).toBe(LEVEL_M1.doorways.length);
    for (const s of level.walls) {
      const mid = { x: (s.a.x + s.b.x) / 2 + s.normal.x * 0.05, z: (s.a.z + s.b.z) / 2 + s.normal.z * 0.05 };
      expect(vmath.rectContains(room(s.roomId).rect, mid)).toBe(true);
    }
    expect(level.floors.length).toBe(level.rooms.length);
    expect(level.ceilings.length).toBe(level.rooms.length);
  });
});
