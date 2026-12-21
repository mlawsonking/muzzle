/**
 * Wayfinding rules (src/render/routes.ts): routes exist, stay clear of props, and every room's signs lead to every
 * target without ever sending the reader back the way they came.
 */
import { describe, expect, it } from 'vitest';
import { arrowFor, doorPoint, signDoor, signedRoutes, wayTargets } from '../src/render/routes';
import { getLevel } from '../src/sim';

const level = getLevel();
const nav = level.nav(0.3);
const walk = (p: { x: number; z: number }): boolean => nav.isWalkable(p);
const routes = signedRoutes(level, walk);
const targets = wayTargets(level);

describe('wayfinding routes', () => {
  it('has a lobby route to each relay and routes between relays and back to the lift', () => {
    expect(targets.map((t) => t.key).sort()).toEqual(['A', 'B', 'C', 'LIFT']);
    expect(routes.length).toBe(3 + 6 + 3);
    for (const r of routes) {
      expect(r.legs.length).toBeGreaterThan(1);
      const t = targets.find((x) => x.key === r.to)!;
      expect(r.legs[r.legs.length - 1]!.roomId).toBe(t.roomId);
    }
  });
  it('floor-line routes from the lobby are orthogonal and clear of props and walls', () => {
    for (const r of routes.filter((x) => x.from === 'START')) for (const l of r.legs) {
      for (let i = 1; i < l.pts.length; i++) {
        const a = l.pts[i - 1]!, b = l.pts[i]!;
        expect(Math.min(Math.abs(a.x - b.x), Math.abs(a.z - b.z))).toBeLessThan(1e-6);
        const n = Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 0.25);
        for (let k = 1; k < n; k++) expect(walk({ x: a.x + ((b.x - a.x) * k) / n, z: a.z + ((b.z - a.z) * k) / n })).toBe(true);
      }
    }
  });
  it('following the signs from any room reaches every target, never revisiting a room', () => {
    for (const rm of level.def.rooms) {
      if (rm.kind === 'lift') continue;
      for (const t of targets) {
        let cur = rm.id;
        const seen = new Set<string>([cur]);
        for (let hop = 0; hop < 40 && cur !== t.roomId; hop++) {
          const d = signDoor(level, routes, cur, t);
          expect(d, `${rm.id} -> ${t.key} stuck in ${cur}`).not.toBeNull();
          const dw = level.def.doorways[d!]!;
          cur = dw.a === cur ? dw.b : dw.a;
          expect(seen.has(cur), `${rm.id} -> ${t.key} loops back into ${cur}`).toBe(false);
          seen.add(cur);
        }
        expect(cur).toBe(t.roomId);
      }
    }
  });
  it('arrows: beside = turn, further on = ahead, passed = back', () => {
    const p = { x: 0, z: 0 }, east = { x: 1, z: 0 };
    expect(arrowFor(p, east, { x: 2, z: -1.5 })).toBe('left'); // north of an east-facing reader
    expect(arrowFor(p, east, { x: 2, z: 1.5 })).toBe('right');
    expect(arrowFor(p, east, { x: 20, z: -1.5 })).toBe('ahead');
    expect(arrowFor(p, east, { x: -2, z: 1.5 })).toBe('back');
    expect(arrowFor(p, east, { x: -16, z: 1.5 })).toBe('back');
    // the Spine's branch to relay C (Pump Control, south) reads as a right turn walking east from the lobby
    const c = targets.find((t) => t.key === 'C')!;
    const d = signDoor(level, routes, 'spine', c)!;
    expect(level.def.doorways[d]!.id).toBe('d_spine_pump');
    expect(arrowFor({ x: 48, z: 27.5 }, east, doorPoint(level.def.doorways[d]!))).toBe('right');
  });
});
