/**
 * Route rules for the wayfinding (pure: no three, no DOM; tested in tests/routes.test.ts).
 *
 * The station's signage is placed BY RULE from Level data, so it stays correct if the floor changes:
 *  - targets: each relay room (A, B, C, by the relay's label) and the lift;
 *  - a route = the shortest walk through the doorway graph (Manhattan metres inside a room, +1 m per doorway;
 *    locked doors are walls), drawn as an orthogonal polyline the way plants paint floor lines:
 *    along the entry direction, one turn (or a jog through the room's middle lane), along the exit direction;
 *  - every sign arrow comes from `nextDoor` (the first doorway of that shortest walk from where the reader stands)
 *    and `arrowFor` (that doorway relative to the reader's facing), so floor lines, wall signs, hanging signs and
 *    blade signs can never disagree.
 */
import type { DoorwayDef, Level, RoomDef } from '../sim';

export type TargetKey = 'A' | 'B' | 'C' | 'LIFT';
export interface P { x: number; z: number }
export interface WayTarget { key: TargetKey; roomId: string; stand: P; approach: P }
export interface Leg { roomId: string; pts: P[]; entry: number | null; exit: number | null }
export type Arrow = 'left' | 'right' | 'ahead' | 'back';

const relayKey = (label: string): TargetKey => ((/Relay\s+([A-Z])/i.exec(label)?.[1] ?? 'A').toUpperCase() as TargetKey);

export function wayTargets(level: Level): WayTarget[] {
  const def = level.def;
  const out: WayTarget[] = def.relays.map((r) => {
    const f = { x: -Math.sin(r.facingYaw), z: -Math.cos(r.facingYaw) }; // the way the panel faces (into the room)
    return { key: relayKey(r.label), roomId: r.roomId, stand: { x: r.pos.x + f.x * 0.95, z: r.pos.z + f.z * 0.95 }, approach: { x: -f.x, z: -f.z } };
  });
  // the lift: stand at the call panel (on the lobby's wall next to the car door)
  const lp = def.lift.panelPos, lobby = room(level, def.lift.lobbyRoomId);
  const inX = Math.sign((lobby.rect.x0 + lobby.rect.x1) / 2 - lp.x) || 1;
  out.push({ key: 'LIFT', roomId: def.lift.lobbyRoomId, stand: { x: lp.x + inX * 0.85, z: lp.z }, approach: { x: -inX, z: 0 } });
  return out;
}

export const room = (level: Level, id: string): RoomDef => level.def.rooms[level.roomIndex[id]!]!;
const centre = (r: RoomDef): P => ({ x: (r.rect.x0 + r.rect.x1) / 2, z: (r.rect.z0 + r.rect.z1) / 2 });
/** unit direction through doorway d INTO room `roomId` */
export function intoRoom(level: Level, d: DoorwayDef, roomId: string): P {
  const c = centre(room(level, roomId));
  return d.normalAxis === 'x' ? { x: Math.sign(c.x - d.at.x) || 1, z: 0 } : { x: 0, z: Math.sign(c.z - d.at.z) || 1 };
}
export const doorPoint = (d: DoorwayDef): P => ({ x: d.at.x, z: d.at.z });
const man = (a: P, b: P): number => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);
/** locked doors and barred openings (bodies cannot pass bars) are walls to a route */
const passable = (d: DoorwayDef): boolean => !d.door?.locked && !d.barred;

/** Shortest doorway sequence from (fromRoom, from) to (toRoom, to); [] when already in the room; null if unreachable. */
export function doorPath(level: Level, fromRoom: string, from: P, toRoom: string, to: P): number[] | null {
  if (fromRoom === toRoom) return [];
  const ds = level.def.doorways;
  const n = ds.length;
  const dist = new Float64Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1), done = new Uint8Array(n);
  for (let i = 0; i < n; i++) { const d = ds[i]!; if (passable(d) && (d.a === fromRoom || d.b === fromRoom)) dist[i] = man(from, doorPoint(d)) + 1; }
  let best = Infinity, bestEnd = -1;
  for (;;) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!done[i] && dist[i]! < Infinity && (u < 0 || dist[i]! < dist[u]!)) u = i;
    if (u < 0 || dist[u]! >= best) break;
    done[u] = 1;
    const du = ds[u]!;
    for (const r of [du.a, du.b]) {
      if (r === toRoom) { const c = dist[u]! + man(doorPoint(du), to); if (c < best) { best = c; bestEnd = u; } }
      for (let v = 0; v < n; v++) {
        const dv = ds[v]!;
        if (v === u || done[v] || !passable(dv) || (dv.a !== r && dv.b !== r)) continue;
        const c = dist[u]! + man(doorPoint(du), doorPoint(dv)) + 1;
        if (c < dist[v]!) { dist[v] = c; prev[v] = u; }
      }
    }
  }
  if (bestEnd < 0) return null;
  const out: number[] = [];
  for (let k = bestEnd; k >= 0; k = prev[k]!) out.unshift(k);
  return out;
}

/** The first doorway on the shortest walk from p (in roomId) to target t, or null when already in its room. */
export function nextDoor(level: Level, roomId: string, p: P, t: WayTarget): number | null {
  const path = doorPath(level, roomId, p, t.roomId, t.stand);
  return path && path.length ? path[0]! : null;
}

/**
 * Where doorway/point q lies for a reader at p facing f: a turn arrow when it is beside the reader, `ahead` when it
 * is clearly further on, `back` when behind.
 */
export function arrowFor(p: P, f: P, q: P): Arrow {
  const vx = q.x - p.x, vz = q.z - p.z;
  const fwd = vx * f.x + vz * f.z, lat = vx * -f.z + vz * f.x; // right = (-f.z, f.x)
  if (fwd > Math.max(4, 2 * Math.abs(lat))) return 'ahead';
  if (fwd < -1 && fwd < -0.5 * Math.abs(lat)) return 'back'; // already passed it: never a turn arrow
  if (Math.abs(lat) > 0.8) return lat < 0 ? 'left' : 'right';
  return fwd >= 0 ? 'ahead' : 'back';
}

/** Orthogonal polyline across one room from a (with travel direction da, or null) to b (arriving along db). */
export function roomPolyline(a: P, da: P | null, b: P, db: P): P[] {
  const pts: P[] = [a];
  const ax = (d: P): 'x' | 'z' => (Math.abs(d.x) > 0.5 ? 'x' : 'z');
  const dA = da ?? (ax(db) === 'x' ? { x: 0, z: 1 } : { x: 1, z: 0 }); // no entry direction: one turn, then along db
  if (ax(dA) !== ax(db)) {
    pts.push(ax(dA) === 'x' ? { x: b.x, z: a.z } : { x: a.x, z: b.z });
  } else if (ax(db) === 'z' ? Math.abs(a.x - b.x) > 0.25 : Math.abs(a.z - b.z) > 0.25) {
    // same axis, offset: jog through the middle lane between them (or 1.5 m in, if they share a wall)
    const opposite = dA.x * db.x + dA.z * db.z < 0;
    if (ax(db) === 'z') { const m = opposite ? a.z + dA.z * 1.5 : (a.z + b.z) / 2; pts.push({ x: a.x, z: m }, { x: b.x, z: m }); }
    else { const m = opposite ? a.x + dA.x * 1.5 : (a.x + b.x) / 2; pts.push({ x: m, z: a.z }, { x: m, z: b.z }); }
  }
  pts.push(b);
  return pts.filter((q, i) => i === 0 || man(q, pts[i - 1]!) > 1e-6);
}

/**
 * The same, but clear of props: when the plain polyline crosses something solid (`walk` false), the shortest
 * orthogonal alternative with one jog lane through the room (sampled every 0.5 m) that still leaves along the entry
 * direction and arrives along the exit direction.
 */
export function clearPolyline(r: RoomDef, a: P, da: P | null, b: P, db: P, walk: (p: P) => boolean): P[] {
  const base = roomPolyline(a, da, b, db);
  const ok = (pts: P[]): boolean => {
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1]!, p1 = pts[i]!, n = Math.ceil(man(p0, p1) / 0.25);
      for (let k = 1; k < n; k++) if (!walk({ x: p0.x + ((p1.x - p0.x) * k) / n, z: p0.z + ((p1.z - p0.z) * k) / n })) return false;
    }
    return true;
  };
  if (ok(base)) return base;
  const len = (pts: P[]): number => pts.reduce((s, q, i) => (i ? s + man(q, pts[i - 1]!) : 0), 0);
  const axis = (p0: P, p1: P): 'x' | 'z' => (Math.abs(p1.x - p0.x) > Math.abs(p1.z - p0.z) ? 'x' : 'z');
  const dax = da ? (Math.abs(da.x) > 0.5 ? 'x' : 'z') : null, dbx = Math.abs(db.x) > 0.5 ? 'x' : 'z';
  let best: P[] | null = null, bestS = Infinity;
  const consider = (raw: P[]): void => {
    const pts = raw.filter((q, i) => i === 0 || man(q, raw[i - 1]!) > 1e-6);
    if (pts.length < 2) return;
    if (dax && axis(pts[0]!, pts[1]!) !== dax) return;
    if (axis(pts[pts.length - 2]!, pts[pts.length - 1]!) !== dbx) return;
    const s = len(pts) + 0.5 * pts.length;
    if (s < bestS && ok(pts)) { best = pts; bestS = s; }
  };
  for (let m = r.rect.z0 + 0.5; m <= r.rect.z1 - 0.5 + 1e-6; m += 0.5) consider([a, { x: a.x, z: m }, { x: b.x, z: m }, b]);
  for (let m = r.rect.x0 + 0.5; m <= r.rect.x1 - 0.5 + 1e-6; m += 0.5) consider([a, { x: m, z: a.z }, { x: m, z: b.z }, b]);
  if (!best) {
    // two jogs (e.g. in along z, around a tank, out along x)
    for (let m1 = r.rect.z0 + 0.5; m1 <= r.rect.z1 - 0.5 + 1e-6; m1 += 1) for (let m2 = r.rect.x0 + 0.5; m2 <= r.rect.x1 - 0.5 + 1e-6; m2 += 1) {
      consider([a, { x: a.x, z: m1 }, { x: m2, z: m1 }, { x: m2, z: b.z }, b]);
      consider([a, { x: m2, z: a.z }, { x: m2, z: m1 }, { x: b.x, z: m1 }, b]);
    }
  }
  return best ?? base;
}

/** The route from (startRoom, start) to target t as per-room polylines (`walk`: kept clear of props when given). */
export function routeLegs(level: Level, startRoom: string, start: P, t: WayTarget, walk?: (p: P) => boolean): Leg[] {
  const path = doorPath(level, startRoom, start, t.roomId, t.stand);
  if (!path) return [];
  const ds = level.def.doorways;
  const legs: Leg[] = [];
  const poly = (rid: string, a: P, da: P | null, b: P, db: P): P[] => (walk ? clearPolyline(room(level, rid), a, da, b, db, walk) : roomPolyline(a, da, b, db));
  let cur = startRoom, p = start, dir: P | null = null, entry: number | null = null;
  for (const di of path) {
    const d = ds[di]!;
    const next = d.a === cur ? d.b : d.a;
    const into = intoRoom(level, d, next);
    legs.push({ roomId: cur, pts: poly(cur, p, dir, doorPoint(d), into), entry, exit: di });
    cur = next; p = doorPoint(d); dir = into; entry = di;
  }
  legs.push({ roomId: cur, pts: poly(cur, p, dir, t.stand, t.approach), entry, exit: null });
  return legs;
}

/** The routes the signage serves: lobby -> each relay, relay -> relay (both ways), each relay -> the lift. */
export function signedRoutes(level: Level, walk?: (p: P) => boolean): { from: TargetKey | 'START'; to: TargetKey; legs: Leg[] }[] {
  const T = wayTargets(level);
  const spawn = level.def.playerSpawn.pos;
  const spawnRoom = level.def.rooms.find((r) => spawn.x >= r.rect.x0 && spawn.x <= r.rect.x1 && spawn.z >= r.rect.z0 && spawn.z <= r.rect.z1)?.id;
  const relays = T.filter((t) => t.key !== 'LIFT'), lift = T.find((t) => t.key === 'LIFT')!;
  const out: { from: TargetKey | 'START'; to: TargetKey; legs: Leg[] }[] = [];
  // a route that cannot be walked when the floor is built (locked doors, bars) has no legs and gets no signs
  for (const r of relays) out.push({ from: 'START', to: r.key, legs: spawnRoom ? routeLegs(level, spawnRoom, spawn, r, walk) : [] });
  for (const a of relays) for (const b of relays) if (a !== b) out.push({ from: a.key, to: b.key, legs: routeLegs(level, a.roomId, a.stand, b, walk) });
  for (const a of relays) out.push({ from: a.key, to: 'LIFT', legs: routeLegs(level, a.roomId, a.stand, lift, walk) });
  return out;
}

/**
 * The doorway every sign in a room points to for target t, so that no two signs in one room disagree (shortest
 * walks from different spots in a room can tie and flip): the floor line's exit when the room is on the lobby's
 * route to t, else the first doorway of the shortest walk from the room's centre. null: t is in this room.
 */
export function signDoor(level: Level, routes: ReturnType<typeof signedRoutes>, roomId: string, t: WayTarget): number | null {
  if (t.roomId === roomId) return null;
  const leg = routes.find((r) => r.from === 'START' && r.to === t.key)?.legs.find((l) => l.roomId === roomId);
  if (leg) return leg.exit;
  return nextDoor(level, roomId, centre(room(level, roomId)), t);
}
