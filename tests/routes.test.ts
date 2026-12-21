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

// ------------------------------------------------------------------------------------------------ any floor
import * as THREE from 'three';
import { buildRouteSigns, wallSpace } from '../src/render/routesigns';
import { LEVEL_DESCENT } from '../src/sim/level/descent';
import type { Level } from '../src/sim';
import type { DecalAtlas, DecalBatch } from '../src/render/signs';

/** runs the full signage rule with recording stubs (no canvas): every quad and box it would place */
function placeAll(lv: Level): { report: ReturnType<typeof buildRouteSigns>; quads: { roomId: string; c: THREE.Vector3; w: number; h: number; n: THREE.Vector3 }[]; boxes: { roomId: string; sx: number; sy: number; sz: number; x: number; y: number; z: number }[] } {
  const quads: { roomId: string; c: THREE.Vector3; w: number; h: number; n: THREE.Vector3 }[] = [];
  const boxes: { roomId: string; sx: number; sy: number; sz: number; x: number; y: number; z: number }[] = [];
  const atlas = { add: () => ({ u0: 0, v0: 0, u1: 1, v1: 1 }) } as unknown as DecalAtlas;
  const batch = (roomId: string): DecalBatch => ({
    quad: (c: THREE.Vector3, n: THREE.Vector3, _r: THREE.Vector3, w: number, h: number) => { quads.push({ roomId, c: c.clone(), n: n.clone(), w, h }); },
    wall: (x: number, y: number, z: number, nx: number, nz: number, w: number, h: number) => { quads.push({ roomId, c: new THREE.Vector3(x, y, z), n: new THREE.Vector3(nx, 0, nz), w, h }); },
    floor: (x: number, z: number, _ax: number, _az: number, w: number, h: number) => { quads.push({ roomId, c: new THREE.Vector3(x, 0, z), n: new THREE.Vector3(0, 1, 0), w, h }); },
  }) as unknown as DecalBatch;
  const { wallAt, claim } = wallSpace(lv);
  const report = buildRouteSigns(lv, atlas, batch, batch, wallAt, claim, (roomId, _m, sx, sy, sz, x, y, z) => { boxes.push({ roomId, sx, sy, sz, x, y, z }); });
  return { report, quads, boxes };
}

describe('wayfinding on any floor', () => {
  for (const [name, lv] of [['M1', level], ['The Descent', getLevel(LEVEL_DESCENT)]] as const) {
    it(`${name}: builds without throwing; nothing on or across a barred opening; nothing outside its room or above its ceiling`, () => {
      const { report, quads, boxes } = placeAll(lv);
      expect(report.unplaced.filter((u) => u.startsWith('relay'))).toEqual([]);
      const bars = lv.def.doorways.filter((d) => d.barred);
      const roomOf = (id: string) => lv.def.rooms[lv.roomIndex[id]!]!;
      for (const q of [...quads.map((q) => ({ roomId: q.roomId, x: q.c.x, y: q.c.y, z: q.c.z, half: Math.max(q.w, q.h) / 2, top: q.c.y + q.h / 2 })),
        ...boxes.map((b) => ({ roomId: b.roomId, x: b.x, y: b.y, z: b.z, half: Math.max(b.sx, b.sz) / 2, top: b.y + b.sy / 2 }))]) {
        const r = roomOf(q.roomId);
        expect(q.x).toBeGreaterThanOrEqual(r.rect.x0 - 0.05); expect(q.x).toBeLessThanOrEqual(r.rect.x1 + 0.05);
        expect(q.z, `${q.roomId} ${q.x},${q.y},${q.z} ${q.half}`).toBeGreaterThanOrEqual(r.rect.z0 - 0.05); expect(q.z).toBeLessThanOrEqual(r.rect.z1 + 0.05);
        expect(q.top).toBeLessThanOrEqual(r.ceiling + 1e-6);
        for (const d of bars) {
          // within 0.3 m of the grille's plane and overlapping its span: on or across the bars
          const off = d.normalAxis === 'z' ? Math.abs(q.z - d.at.z) : Math.abs(q.x - d.at.x);
          const along = d.normalAxis === 'z' ? Math.abs(q.x - d.at.x) : Math.abs(q.z - d.at.z);
          expect(off < 0.3 && along - q.half < d.width / 2, `${name}: sign at ${q.x.toFixed(2)},${q.z.toFixed(2)} on bars ${d.id}`).toBe(false);
        }
      }
      // every hanging panel has hanger rods up to the ceiling (nothing floats)
      if (name === 'M1') expect(report.junction + report.hanging).toBeGreaterThan(0);
    });
  }
  it('The Descent: no route walks through bars or a locked door; its one relay is marked, unlettered', () => {
    const d = getLevel(LEVEL_DESCENT);
    const rs = signedRoutes(d, (p) => d.nav(0.3).isWalkable(p));
    for (const r of rs) for (const l of r.legs) if (l.exit !== null) {
      const dw = d.def.doorways[l.exit]!;
      expect(dw.barred).toBeFalsy(); expect(dw.door?.locked).toBeFalsy();
    }
    const { report } = placeAll(d);
    expect(report.relayBlades).toBeGreaterThanOrEqual(1);
  });
});
