/** Sim side of the gun: semi-auto trigger, fire-rate cap, reload stages, hitscan. */
import { DT } from './constants';
import { rayBox } from './collision';
import { roomAt } from './level/level';
import { nextRandom } from './rng';
import { emitSound } from './sound';
import type { HitKind, HunterState, Input, ShotInfo, SimEvent, Vec3, World } from './types';
import { effectiveFireInterval, WEAPONS } from './weapons';

/**
 * Advance the weapon one tick. Returns the shot fired this tick (if any) so the world can
 * dispatch hits to hunter brains.
 */
export function updateGun(world: World, input: Input, events: SimEvent[]): ShotInfo | null {
  const p = world.player;
  const w = p.weapon;
  const stats = WEAPONS[w.weaponId];
  w.cooldown = Math.max(0, w.cooldown - DT);
  w.flash = Math.max(0, w.flash - DT);
  const firePressed = input.fire && !p.prevFire;
  const reloadPressed = input.reload && !p.prevReload;
  p.prevFire = input.fire;
  p.prevReload = input.reload;
  const eye = { x: p.pos.x, y: p.eyeHeight, z: p.pos.z };

  if (w.reloading) {
    w.reloadTimer += DT;
    while (w.reloadStage < stats.reloadStages.length && w.reloadTimer >= stats.reloadStages[w.reloadStage]!.at) {
      const st = stats.reloadStages[w.reloadStage]!;
      const ev = emitSound(world, st.kind, { x: eye.x, y: eye.y - 0.4, z: eye.z }, 'player', 'player');
      events.push({ type: 'sound', tick: world.tick, sound: ev });
      events.push({ type: 'reload', tick: world.tick, stage: st.kind === 'reload-mag-out' ? 'mag-out' : st.kind === 'reload-mag-in' ? 'mag-in' : 'slide' });
      if (st.kind === 'reload-mag-in') w.mag = stats.magSize;
      w.reloadStage++;
    }
    if (w.reloadTimer >= stats.reloadTime) {
      w.reloading = false;
      w.mag = stats.magSize;
      events.push({ type: 'reload', tick: world.tick, stage: 'done' });
    }
    return null;
  }

  if (reloadPressed && w.mag < stats.magSize) {
    w.reloading = true; w.reloadTimer = 0; w.reloadStage = 0;
    events.push({ type: 'reload', tick: world.tick, stage: 'start' });
    return null;
  }

  if (!firePressed || w.cooldown > 0) return null;
  w.cooldown = effectiveFireInterval(stats);
  if (w.mag <= 0) {
    const ev = emitSound(world, 'dry-fire', { x: eye.x, y: eye.y - 0.2, z: eye.z }, 'player', 'player');
    events.push({ type: 'sound', tick: world.tick, sound: ev });
    return null;
  }
  w.mag--;
  w.shotsFired++;
  w.lastShotTime = world.time;
  w.flash = stats.flashDuration;
  world.stats.shots++;

  const yaw = p.yaw + (nextRandom(world) * 2 - 1) * stats.spread;
  const pitch = p.pitch + (nextRandom(world) * 2 - 1) * stats.spread;
  const origin: Vec3 = { x: p.pos.x, y: p.eyeHeight - 0.08, z: p.pos.z };
  const shot = hitscan(world, origin, yaw, pitch, stats.range);
  const ev = emitSound(world, 'gunshot', origin, 'player', 'player');
  events.push({ type: 'sound', tick: world.tick, sound: ev });
  events.push({ type: 'shot', tick: world.tick, shot });
  return shot;
}

/** 3D hitscan against walls/doors (vertical, floor to ceiling), props (boxes), hunters (capsules), floor and ceiling. */
export function hitscan(world: World, origin: Vec3, yaw: number, pitch: number, range: number): ShotInfo {
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const dir: Vec3 = { x: -Math.sin(yaw) * cp, y: sp, z: -Math.cos(yaw) * cp };
  const h = Math.max(1e-6, cp);
  const d2 = { x: -Math.sin(yaw), z: -Math.cos(yaw) };
  const o2 = { x: origin.x, z: origin.z };
  const maxS = range * h;
  const slope = sp / h; // dy per horizontal metre
  const yAt = (s: number): number => origin.y + slope * s;

  let bestS = maxS;
  let kind: HitKind = 'none';
  let normal: Vec3 | null = null;
  let hunterId: string | null = null;

  const col = world.level.collision;
  const wall = col.raycast(o2, d2, maxS, { props: false, doors: true });
  if (wall) { bestS = wall.t; kind = wall.kind === 'door' ? 'door' : 'wall'; normal = { x: wall.normal.x, y: 0, z: wall.normal.z }; }

  for (let i = 0; i < col.props.length; i++) {
    const hb = rayBox(o2, d2, col.props[i]!);
    if (!hb || hb.t >= bestS) continue;
    const y = yAt(hb.t);
    if (y < 0 || y > col.propHeights[i]!) continue;
    bestS = hb.t; kind = 'prop'; normal = { x: hb.n.x, y: 0, z: hb.n.z };
  }

  for (const hu of world.hunters) {
    const t = rayCircle(o2, d2, hu);
    if (t === null || t >= bestS) continue;
    const y = yAt(t);
    if (y < 0 || y > hu.height) continue;
    bestS = t; kind = 'hunter'; hunterId = hu.id;
    const px = o2.x + d2.x * t, pz = o2.z + d2.z * t;
    const nl = Math.hypot(px - hu.pos.x, pz - hu.pos.z) || 1;
    normal = { x: (px - hu.pos.x) / nl, y: 0, z: (pz - hu.pos.z) / nl };
  }

  // floor / ceiling (ceiling of the room the ray is in at the candidate point; approximation)
  if (slope < 0) {
    const s = origin.y / -slope;
    if (s < bestS) { bestS = s; kind = 'floor'; normal = { x: 0, y: 1, z: 0 }; hunterId = null; }
  } else if (slope > 0) {
    const room = roomAt(world.level, o2);
    const ceil = room ? room.ceiling : 3;
    const s = (ceil - origin.y) / slope;
    if (s < bestS) { bestS = s; kind = 'ceiling'; normal = { x: 0, y: -1, z: 0 }; hunterId = null; }
  }

  const hit = kind === 'none' ? null : { x: o2.x + d2.x * bestS, y: yAt(bestS), z: o2.z + d2.z * bestS };
  return { weaponId: 'pistol', time: world.time, origin, dir, hitPoint: hit, hitKind: kind, normal: kind === 'none' ? null : normal, hunterId };
}

function rayCircle(o: { x: number; z: number }, d: { x: number; z: number }, h: HunterState): number | null {
  const fx = o.x - h.pos.x, fz = o.z - h.pos.z;
  const b = fx * d.x + fz * d.z;
  const c = fx * fx + fz * fz - h.radius * h.radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  if (t >= 0) return t;
  return c <= 0 ? 0 : null;
}
