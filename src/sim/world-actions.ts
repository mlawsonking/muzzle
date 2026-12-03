/** Mutations shared by player, hunters and world systems. Each emits its events/sounds. */
import { closestOnSegment } from './math';
import { emitSound } from './sound';
import type { SimEvent, Vec2, World } from './types';

export function objectiveEvent(world: World): SimEvent {
  return { type: 'objective', tick: world.tick, relaysDone: world.relays.filter((r) => r.thrown).length, relaysTotal: world.relays.length, lift: world.lift.phase };
}

/** True if any living body overlaps the door line (doors will not close on bodies). */
function doorObstructed(world: World, index: number): boolean {
  const fr = world.level.doorFrames[index]!;
  const bodies = [{ p: world.player.pos, r: world.player.radius }, ...world.hunters.map((h) => ({ p: h.pos, r: h.radius }))];
  return bodies.some(({ p, r }) => {
    const c = closestOnSegment(p, fr.a, fr.b);
    return Math.hypot(p.x - c.x, p.z - c.z) < r + 0.02;
  });
}

/**
 * Open/close the door of doorway `index`. Locked doors only rattle (except `by: 'world'`).
 * Returns true if the state changed.
 */
export function setDoor(world: World, index: number, open: boolean, by: 'player' | 'hunter' | 'world', slam: boolean, events: SimEvent[], sourceId?: string): boolean {
  const d = world.doors.find((s) => s.index === index);
  if (!d) return false;
  const fr = world.level.doorFrames[index]!;
  const mid = { x: (fr.a.x + fr.b.x) / 2, y: 1.2, z: (fr.a.z + fr.b.z) / 2 };
  const src = by === 'world' ? 'world' : by;
  const sid = sourceId ?? (by === 'player' ? 'player' : by === 'hunter' ? 'hunter' : d.doorwayId);
  if (d.locked && by !== 'world') {
    const ev = emitSound(world, 'door-locked', mid, src, sid);
    events.push({ type: 'sound', tick: world.tick, sound: ev });
    return false;
  }
  if (d.open === open) return false;
  if (!open && doorObstructed(world, index)) return false;
  d.open = open;
  d.lastChange = world.time;
  world.doorsVersion++;
  world.level.collision.doorClosed[index] = open ? 0 : 1;
  // the hunter bashes doors open, unless it is moving softly (it then eases them open like anyone else)
  const kind = by === 'hunter' && slam ? 'door-bash' : slam ? 'door-slam' : open ? 'door-open' : 'door-close';
  const ev = emitSound(world, kind, mid, src, sid);
  events.push({ type: 'sound', tick: world.tick, sound: ev });
  events.push({ type: 'door', tick: world.tick, doorwayId: d.doorwayId, open, by, slam });
  return true;
}

export function throwRelay(world: World, relayId: string, events: SimEvent[]): void {
  const st = world.relays.find((r) => r.id === relayId);
  const def = world.level.def.relays.find((r) => r.id === relayId);
  if (!st || !def || st.thrown) return;
  st.thrown = true;
  st.progress = 1;
  st.thrownAt = world.time;
  world.stats.relays++;
  const ev = emitSound(world, 'relay-clunk', { x: def.pos.x, y: 1.4, z: def.pos.z }, 'world', relayId);
  events.push({ type: 'sound', tick: world.tick, sound: ev });
  events.push({ type: 'relay', tick: world.tick, relayId, state: 'thrown' });
  if (world.relays.every((r) => r.thrown) && world.lift.phase === 'unpowered') {
    world.lift.phase = 'ready';
    events.push({ type: 'lift', tick: world.tick, phase: 'ready' });
  }
  events.push(objectiveEvent(world));
}

export function liftCall(world: World, events: SimEvent[]): void {
  const panel = world.level.def.lift.panelPos;
  const at = { x: panel.x, y: 1.4, z: panel.z };
  if (world.lift.phase !== 'ready') {
    const ev = emitSound(world, 'panel-denied', at, 'world', 'lift-panel');
    events.push({ type: 'sound', tick: world.tick, sound: ev });
    if (world.lift.phase === 'unpowered') events.push({ type: 'lift', tick: world.tick, phase: 'denied' });
    return;
  }
  world.lift.phase = 'moving';
  world.lift.eta = world.level.def.lift.travelTime;
  world.lift.calledAt = world.time;
  world.lift.machineryTimer = 0.5;
  const ev = emitSound(world, 'lift-call', at, 'world', 'lift-panel');
  events.push({ type: 'sound', tick: world.tick, sound: ev });
  events.push({ type: 'lift', tick: world.tick, phase: 'moving' });
  events.push(objectiveEvent(world));
}

export function killPlayer(world: World, by: string, events: SimEvent[]): void {
  if (world.phase !== 'playing') return;
  world.player.alive = false;
  world.phase = 'dead';
  world.stats.deathTime = world.time;
  const p = world.player.pos;
  const ev = emitSound(world, 'body-fall', { x: p.x, y: 0.2, z: p.z }, 'player', 'player');
  events.push({ type: 'sound', tick: world.tick, sound: ev });
  events.push({ type: 'player-death', tick: world.tick, by });
}

/**
 * Bodies block each other: the player and the hunter cannot overlap (contact = the hunter's touch sense).
 * Push `after` out of every other body along the separation normal; if that lands in a wall, keep `before`.
 */
export function resolveBodyContact(world: World, after: Vec2, before: Vec2, radius: number, others: { p: Vec2; r: number }[]): Vec2 {
  let out = after;
  for (const o of others) {
    const R = radius + o.r;
    const dx = out.x - o.p.x, dz = out.z - o.p.z;
    const d = Math.hypot(dx, dz);
    if (d >= R) continue;
    let nx = dx, nz = dz, nl = d;
    if (nl < 1e-6) { nx = before.x - o.p.x; nz = before.z - o.p.z; nl = Math.hypot(nx, nz); }
    if (nl < 1e-6) return before;
    const pushed = { x: o.p.x + (nx / nl) * R, z: o.p.z + (nz / nl) * R };
    if (!world.level.collision.circleBlocked(pushed, radius)) out = pushed;
    else {
      const bd = Math.hypot(before.x - o.p.x, before.z - o.p.z);
      out = bd >= d ? before : out;
    }
  }
  // contact never moves a body further than it meant to go this tick (no speed from being shoved sideways)
  const want = Math.hypot(after.x - before.x, after.z - before.z);
  if (Math.hypot(out.x - before.x, out.z - before.z) > want + 1e-9) {
    const clear = others.every((o) => Math.hypot(before.x - o.p.x, before.z - o.p.z) >= radius + o.r);
    if (clear) return before;
  }
  return out;
}

