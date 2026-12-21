/**
 * Derives everything (walls, lintels, door frames, floors, ceilings, collision,
 * navigation, sound graph) from one LevelDef.
 */
import { CollisionWorld, type Seg } from '../collision';
import { DOORWAY_HEIGHT } from '../constants';
import { rectContains, rectsOverlap } from '../math';
import { NavGrid } from '../nav';
import { SoundGraph } from '../soundgraph';
import type { CeilingRect, DoorFrame, DoorwayDef, FloorRect, LevelDef, Lintel, RoomDef, Vec2, WallSegment } from '../types';

export interface Level {
  readonly def: LevelDef;
  readonly rooms: readonly RoomDef[];
  readonly roomIndex: Readonly<Record<string, number>>;
  readonly doorwayIndex: Readonly<Record<string, number>>;
  /** every vertical wall face; normals point into the owning room */
  readonly walls: readonly WallSegment[];
  readonly lintels: readonly Lintel[];
  /** one per doorway, same order as def.doorways */
  readonly doorFrames: readonly DoorFrame[];
  readonly floors: readonly FloorRect[];
  readonly ceilings: readonly CeilingRect[];
  readonly collision: CollisionWorld;
  readonly soundGraph: SoundGraph;
  /** navigation grids keyed by agent radius (built lazily) */
  nav(radius: number): NavGrid;
}

type Edge = 'n' | 's' | 'w' | 'e';

/** Which edge of `room` the doorway lies on, or null. */
function doorwayEdge(room: RoomDef, d: DoorwayDef): Edge | null {
  const r = room.rect, eps = 1e-6;
  const half = d.width / 2;
  if (d.normalAxis === 'z') {
    if (d.at.x - half < r.x0 - eps || d.at.x + half > r.x1 + eps) return null;
    if (Math.abs(d.at.z - r.z0) < eps) return 'n';
    if (Math.abs(d.at.z - r.z1) < eps) return 's';
  } else {
    if (d.at.z - half < r.z0 - eps || d.at.z + half > r.z1 + eps) return null;
    if (Math.abs(d.at.x - r.x0) < eps) return 'w';
    if (Math.abs(d.at.x - r.x1) < eps) return 'e';
  }
  return null;
}

/** Returns a list of human-readable problems; empty means valid. */
export function validateLevel(def: LevelDef): string[] {
  const errs: string[] = [];
  const ids = new Set<string>();
  for (const r of def.rooms) {
    if (ids.has(r.id)) errs.push(`duplicate room id ${r.id}`);
    ids.add(r.id);
    if (!(r.rect.x0 < r.rect.x1 && r.rect.z0 < r.rect.z1)) errs.push(`room ${r.id} has degenerate rect`);
    if (r.rect.x0 < def.bounds.x0 || r.rect.x1 > def.bounds.x1 || r.rect.z0 < def.bounds.z0 || r.rect.z1 > def.bounds.z1) errs.push(`room ${r.id} outside bounds`);
  }
  for (let i = 0; i < def.rooms.length; i++)
    for (let j = i + 1; j < def.rooms.length; j++)
      if (rectsOverlap(def.rooms[i]!.rect, def.rooms[j]!.rect)) errs.push(`rooms ${def.rooms[i]!.id} and ${def.rooms[j]!.id} overlap`);
  const byId = new Map(def.rooms.map((r) => [r.id, r] as const));
  const dids = new Set<string>();
  for (const d of def.doorways) {
    if (dids.has(d.id)) errs.push(`duplicate doorway id ${d.id}`);
    dids.add(d.id);
    const a = byId.get(d.a), b = byId.get(d.b);
    if (!a || !b) { errs.push(`doorway ${d.id} references unknown room`); continue; }
    const ea = doorwayEdge(a, d), eb = doorwayEdge(b, d);
    if (!ea || !eb) errs.push(`doorway ${d.id} is not on a shared edge of ${d.a} and ${d.b}`);
    else if (!((ea === 'n' && eb === 's') || (ea === 's' && eb === 'n') || (ea === 'w' && eb === 'e') || (ea === 'e' && eb === 'w'))) errs.push(`doorway ${d.id} edges do not face each other`);
    if (d.width < 1.15) errs.push(`doorway ${d.id} too narrow for the hunter (${d.width})`);
    if (d.barred && d.door) errs.push(`doorway ${d.id} is barred and cannot also have a door`);
  }
  for (const p of def.props) {
    const r = byId.get(p.roomId);
    if (!r) { errs.push(`prop ${p.id} unknown room`); continue; }
    const pr = p.rect;
    if (!(pr.x0 >= r.rect.x0 && pr.x1 <= r.rect.x1 && pr.z0 >= r.rect.z0 && pr.z1 <= r.rect.z1)) errs.push(`prop ${p.id} not inside ${p.roomId}`);
  }
  const inRoom = (id: string, p: Vec2, what: string): void => {
    const r = byId.get(id);
    if (!r) errs.push(`${what} unknown room ${id}`);
    else if (!rectContains(r.rect, p)) errs.push(`${what} not inside room ${id}`);
  };
  def.relays.forEach((r) => inRoom(r.roomId, r.pos, `relay ${r.id}`));
  def.hidingSpots.forEach((h) => inRoom(h.roomId, h.pos, `hiding ${h.id}`));
  def.leds.forEach((l) => inRoom(l.roomId, l.pos, `led ${l.id}`));
  inRoom(def.lift.lobbyRoomId, def.lift.panelPos, 'lift panel');
  if (!def.doorways.find((d) => d.id === def.lift.doorwayId)) errs.push('lift doorway missing');
  if (!def.rooms.find((r) => r.id === def.lift.carRoomId)) errs.push('lift car room missing');
  return errs;
}

export function buildLevel(def: LevelDef): Level {
  const errs = validateLevel(def);
  if (errs.length) throw new Error('Invalid level:\n' + errs.join('\n'));
  const rooms = def.rooms;
  const roomIndex: Record<string, number> = {};
  rooms.forEach((r, i) => (roomIndex[r.id] = i));
  const doorwayIndex: Record<string, number> = {};
  def.doorways.forEach((d, i) => (doorwayIndex[d.id] = i));

  // ---- walls: each room edge minus its doorway openings
  const walls: WallSegment[] = [];
  for (const room of rooms) {
    const r = room.rect;
    const edges: { e: Edge; a: Vec2; b: Vec2; normal: Vec2 }[] = [
      { e: 'n', a: { x: r.x0, z: r.z0 }, b: { x: r.x1, z: r.z0 }, normal: { x: 0, z: 1 } },
      { e: 's', a: { x: r.x0, z: r.z1 }, b: { x: r.x1, z: r.z1 }, normal: { x: 0, z: -1 } },
      { e: 'w', a: { x: r.x0, z: r.z0 }, b: { x: r.x0, z: r.z1 }, normal: { x: 1, z: 0 } },
      { e: 'e', a: { x: r.x1, z: r.z0 }, b: { x: r.x1, z: r.z1 }, normal: { x: -1, z: 0 } },
    ];
    for (const ed of edges) {
      const horiz = ed.e === 'n' || ed.e === 's';
      const lo = horiz ? ed.a.x : ed.a.z, hi = horiz ? ed.b.x : ed.b.z;
      const gaps = def.doorways
        .filter((d) => (d.a === room.id || d.b === room.id) && doorwayEdge(room, d) === ed.e)
        .map((d) => { const c = horiz ? d.at.x : d.at.z; return [c - d.width / 2, c + d.width / 2] as const; })
        .sort((p, q) => p[0] - q[0]);
      let cur = lo;
      const push = (s: number, t: number): void => {
        if (t - s < 1e-6) return;
        const a = horiz ? { x: s, z: ed.a.z } : { x: ed.a.x, z: s };
        const b = horiz ? { x: t, z: ed.a.z } : { x: ed.a.x, z: t };
        walls.push({ id: walls.length, roomId: room.id, a, b, normal: ed.normal, height: room.ceiling });
      };
      for (const [g0, g1] of gaps) { push(cur, g0); cur = g1; }
      push(cur, hi);
    }
  }

  // ---- door frames + lintels
  const doorFrames: DoorFrame[] = [];
  const lintels: Lintel[] = [];
  def.doorways.forEach((d, index) => {
    const half = d.width / 2;
    const ra = rooms[roomIndex[d.a]!]!, rb = rooms[roomIndex[d.b]!]!;
    let a: Vec2, b: Vec2, normal: Vec2;
    if (d.normalAxis === 'x') {
      a = { x: d.at.x, z: d.at.z - half }; b = { x: d.at.x, z: d.at.z + half };
      normal = { x: (rb.rect.x0 + rb.rect.x1) / 2 > d.at.x ? 1 : -1, z: 0 };
    } else {
      a = { x: d.at.x - half, z: d.at.z }; b = { x: d.at.x + half, z: d.at.z };
      normal = { x: 0, z: (rb.rect.z0 + rb.rect.z1) / 2 > d.at.z ? 1 : -1 };
    }
    const height = d.height ?? DOORWAY_HEIGHT;
    doorFrames.push(d.barred ? { doorwayId: d.id, index, a, b, normal, height, hasDoor: false, barred: true } : { doorwayId: d.id, index, a, b, normal, height, hasDoor: !!d.door });
    for (const [room, sign] of [[ra, -1], [rb, 1]] as const) {
      if (room.ceiling > height + 1e-6)
        lintels.push({ doorwayId: d.id, roomId: room.id, a, b, normal: { x: normal.x * sign, z: normal.z * sign }, bottom: height, top: room.ceiling });
    }
  });

  const floors: FloorRect[] = rooms.map((r) => ({ roomId: r.id, rect: r.rect, y: 0, material: r.acoustics.floor }));
  const ceilings: CeilingRect[] = rooms.map((r) => ({ roomId: r.id, rect: r.rect, y: r.ceiling }));

  const collision = new CollisionWorld(
    def.bounds,
    walls.map((w): Seg => ({ a: w.a, b: w.b })),
    def.props.map((p) => ({ rect: p.rect, height: p.height })),
    doorFrames.map((f) => (f.hasDoor ? { a: f.a, b: f.b } : null)),
    doorFrames.filter((f) => f.barred).map((f): Seg => ({ a: f.a, b: f.b })),
  );

  const navCache = new Map<number, NavGrid>();
  const level: Level = {
    def, rooms, roomIndex, doorwayIndex, walls, lintels, doorFrames, floors, ceilings, collision,
    soundGraph: null as unknown as SoundGraph,
    nav(radius: number): NavGrid {
      const key = Math.round(radius * 1000);
      let g = navCache.get(key);
      if (!g) { g = new NavGrid(level, radius); navCache.set(key, g); }
      return g;
    },
  };
  (level as { soundGraph: SoundGraph }).soundGraph = new SoundGraph(level);
  return level;
}

/** Room containing p (edges inclusive; first match wins), or null if p is in solid rock. */
export function roomAt(level: Level, p: Vec2): RoomDef | null {
  for (const r of level.rooms) if (p.x >= r.rect.x0 && p.x <= r.rect.x1 && p.z >= r.rect.z0 && p.z <= r.rect.z1) return r;
  return null;
}
export function roomById(level: Level, id: string): RoomDef {
  const i = level.roomIndex[id];
  if (i === undefined) throw new Error(`unknown room ${id}`);
  return level.rooms[i]!;
}
