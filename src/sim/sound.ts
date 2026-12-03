/**
 * Sound model: loudness tables and propagation through the room/portal graph.
 *
 * perceived dB = loudness - 20*log10(max(1, pathLength)) - AIR_LOSS_DB_PER_M * pathLength
 *              - (indirect only) sum of portal losses - DAMPING_LOSS_DB * damping(source room)
 * audible = perceived >= threshold (HEARING_THRESHOLD_DB by default)
 */
import { AIR_LOSS_DB_PER_M, DAMPING_LOSS_DB, HEARING_THRESHOLD_DB } from './constants';
import { roomAt } from './level/level';
import type { PortalMatrices } from './soundgraph';
import type { FloorMaterial, MoveMode, Propagation, SoundEvent, SoundKind, Vec2, Vec3, World } from './types';

/** Base loudness in dB at 1 m (game scale). Footsteps use FOOTSTEP_LOUDNESS instead. */
export const SOUND_LOUDNESS: Record<SoundKind, number> = {
  'gunshot': 125,
  'dry-fire': 50,
  'reload-mag-out': 52,
  'reload-mag-in': 56,
  'reload-slide': 60,
  'footstep-walk': 52,
  'footstep-run': 66,
  'footstep-crouch': 38,
  'land': 60,
  'door-open': 56,
  'door-close': 58,
  'door-slam': 88,
  'door-locked': 54,
  'door-bash': 92,
  'relay-clunk': 112,
  'panel-denied': 50,
  'lift-call': 72,
  'lift-machinery': 118, // heard (muffled) from almost anywhere on the floor: the finale draws the Auditor
  'lift-arrive': 104,
  'hunter-step': 54, // a soft-footed thing; brains add stepDb (charge +10, stalk -14)
  'hunter-click': 74,
  'hunter-breath': 44,
  'hunter-shriek': 108,
  'hunter-strike': 90,
  'body-fall': 78,
};

/** Footstep loudness (dB at 1 m) by movement mode and floor material. Water is loud. */
export const FOOTSTEP_LOUDNESS: Record<Exclude<MoveMode, 'idle'>, Record<FloorMaterial, number>> = {
  crouch: { concrete: 38, tile: 40, grate: 46, water: 56 },
  walk: { concrete: 52, tile: 54, grate: 60, water: 68 },
  run: { concrete: 66, tile: 68, grate: 74, water: 82 },
};

interface SoundCache { version: number; m: PortalMatrices }
const caches = new WeakMap<World, SoundCache>();

/** Copy this world's door states into the (shared) level collision structure. */
export function syncDoors(world: World): void {
  const dc = world.level.collision.doorClosed;
  for (const d of world.doors) dc[d.index] = d.open ? 0 : 1;
}

function matrices(world: World): PortalMatrices {
  let c = caches.get(world);
  if (!c || c.version !== world.doorsVersion) {
    syncDoors(world);
    c = { version: world.doorsVersion, m: world.level.soundGraph.compute(world.level.collision.doorClosed) };
    caches.set(world, c);
  }
  return c.m;
}

const toV3 = (p: Vec2 | Vec3, y: number): Vec3 => ('y' in p ? { x: p.x, y: p.y, z: p.z } : { x: p.x, y, z: p.z });

/**
 * How `event` sounds at `listener` (a Vec3 head position, or Vec2 => head at 1.6 m).
 * Deterministic and cheap (one LOS raycast + portal-pair scan).
 */
export function propagate(world: World, event: SoundEvent, listener: Vec2 | Vec3, threshold = HEARING_THRESHOLD_DB): Propagation {
  const level = world.level;
  const L = toV3(listener, 1.6);
  const lis = { x: L.x, z: L.z };
  const src = { x: event.pos.x, z: event.pos.z };
  const srcRoom = event.roomId !== null ? level.rooms[level.roomIndex[event.roomId]!] ?? null : roomAt(level, src);
  const lisRoom = roomAt(level, lis);
  syncDoors(world);
  const d3 = Math.hypot(L.x - event.pos.x, L.y - event.pos.y, L.z - event.pos.z);
  let direct = srcRoom === null || lisRoom === null || srcRoom === lisRoom || level.collision.lineOfSight(src, lis);
  let pathLength = d3, dbLoss = 0, portals = 0, closedDoors = 0;
  let apparentPos: Vec3 = { x: event.pos.x, y: event.pos.y, z: event.pos.z };
  if (!direct) {
    const g = level.soundGraph;
    const m = matrices(world);
    const sp = g.roomPortals[level.roomIndex[srcRoom!.id]!]!, lp = g.roomPortals[level.roomIndex[lisRoom!.id]!]!;
    let best = Infinity, bi = -1, bj = -1;
    for (const i of sp) {
      const pi = g.portalPos[i]!;
      const ds = Math.hypot(pi.x - src.x, pi.z - src.z);
      for (const j of lp) {
        const c = m.cost[i * g.n + j]!;
        if (c === Infinity) continue;
        const pj = g.portalPos[j]!;
        const total = ds + c + Math.hypot(pj.x - lis.x, pj.z - lis.z);
        if (total < best) { best = total; bi = i; bj = j; }
      }
    }
    if (bi < 0) {
      // disconnected (should not happen in a valid level): treat as inaudible
      return { audible: false, perceivedLoudness: -Infinity, apparentPos, pathLength: Infinity, occlusion: 1, direct: false, reverbRoomId: srcRoom?.id ?? null, listenerRoomId: lisRoom?.id ?? null, portals: 0, closedDoors: 0 };
    }
    const k = bi * g.n + bj;
    const pi = g.portalPos[bi]!, pj = g.portalPos[bj]!;
    pathLength = Math.hypot(pi.x - src.x, pi.z - src.z) + m.len[k]! + Math.hypot(pj.x - lis.x, pj.z - lis.z);
    dbLoss = m.db[k]! + DAMPING_LOSS_DB * srcRoom!.acoustics.damping;
    portals = m.portals[k]!;
    closedDoors = m.closed[k]!;
    apparentPos = { x: pj.x, y: Math.min(Math.max(event.pos.y, 0.5), 2.0), z: pj.z };
  }
  pathLength = Math.max(pathLength, 0.05);
  const perceived = event.loudness - 20 * Math.log10(Math.max(1, pathLength)) - AIR_LOSS_DB_PER_M * pathLength - dbLoss;
  return {
    audible: perceived >= threshold,
    perceivedLoudness: perceived,
    apparentPos,
    pathLength,
    occlusion: direct ? 0 : Math.min(1, dbLoss / 40),
    direct,
    reverbRoomId: srcRoom?.id ?? null,
    listenerRoomId: lisRoom?.id ?? null,
    portals,
    closedDoors,
  };
}

/** Create a SoundEvent with the table loudness (plus `offsetDb`) and queue it on the world. */
export function emitSound(
  world: World, kind: SoundKind, pos: Vec3, source: SoundEvent['source'], sourceId: string,
  opts: { loudness?: number; offsetDb?: number; material?: FloorMaterial } = {},
): SoundEvent {
  const room = roomAt(world.level, { x: pos.x, z: pos.z });
  const ev: SoundEvent = {
    id: world.nextSoundId++,
    kind,
    pos: { x: pos.x, y: pos.y, z: pos.z },
    loudness: (opts.loudness ?? SOUND_LOUDNESS[kind]) + (opts.offsetDb ?? 0),
    time: world.time,
    source,
    sourceId,
    roomId: room ? room.id : null,
  };
  if (opts.material) ev.material = opts.material;
  world.pendingSounds.push(ev);
  return ev;
}
