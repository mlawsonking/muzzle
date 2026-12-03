/** Player kinematics, footsteps and interaction. */
import {
  CROUCH_SPEED, DT, EYE_HEIGHT_CROUCH, EYE_HEIGHT_STAND, INTERACT_COS, INTERACT_RANGE, PITCH_LIMIT, PLAYER_ACCEL, PLAYER_RADIUS,
  RELAY_HOLD_TIME, RUN_SPEED, STAMINA_DRAIN, STAMINA_MIN_TO_RUN, STAMINA_REGEN, STRIDE_CROUCH, STRIDE_RUN, STRIDE_WALK, WALK_SPEED,
} from './constants';
import { roomAt } from './level/level';
import { clamp, closestOnSegment, forwardOf, rightOf, wrapAngle } from './math';
import { emitSound, FOOTSTEP_LOUDNESS } from './sound';
import type { Input, InteractKind, PlayerState, SimEvent, Vec2, World } from './types';
import { WEAPONS } from './weapons';
import { liftCall, resolveBodyContact, setDoor, throwRelay } from './world-actions';

export function createPlayer(world: Pick<World, 'level'>): PlayerState {
  const sp = world.level.def.playerSpawn;
  const room = roomAt(world.level, sp.pos);
  return {
    pos: { ...sp.pos }, prevPos: { ...sp.pos }, vel: { x: 0, z: 0 },
    yaw: sp.yaw, pitch: 0, prevYaw: sp.yaw, prevPitch: 0,
    eyeHeight: EYE_HEIGHT_STAND, prevEyeHeight: EYE_HEIGHT_STAND,
    radius: PLAYER_RADIUS, mode: 'idle', crouching: false, stamina: 1, bobPhase: 0, noise: 0, strideAccum: 0,
    roomId: room ? room.id : null, alive: true,
    interact: { kind: null, targetId: null, progress: 0 },
    weapon: { weaponId: 'pistol', mag: WEAPONS.pistol.magSize, reloading: false, reloadTimer: 0, reloadStage: 0, cooldown: 0, flash: 0, shotsFired: 0, lastShotTime: -1 },
    prevFire: false, prevReload: false, prevInteract: false,
  };
}

export function updatePlayerMovement(world: World, input: Input, events: SimEvent[]): void {
  const p = world.player;
  const col = world.level.collision;
  p.yaw = wrapAngle(p.yaw + (Number.isFinite(input.yawDelta) ? input.yawDelta : 0));
  p.pitch = clamp(p.pitch + (Number.isFinite(input.pitchDelta) ? input.pitchDelta : 0), -PITCH_LIMIT, PITCH_LIMIT);
  p.crouching = !!input.crouch;

  const mx = clamp(Number.isFinite(input.moveX) ? input.moveX : 0, -1, 1);
  const mz = clamp(Number.isFinite(input.moveZ) ? input.moveZ : 0, -1, 1);
  const f = forwardOf(p.yaw), r = rightOf(p.yaw);
  let dx = r.x * mx + f.x * mz, dz = r.z * mx + f.z * mz;
  const dl = Math.hypot(dx, dz);
  if (dl > 1) { dx /= dl; dz /= dl; }
  const moving = dl > 0.05;

  const wasRunning = p.mode === 'run';
  let running = !!input.run && !p.crouching && moving && (wasRunning ? p.stamina > 0 : p.stamina >= STAMINA_MIN_TO_RUN);
  const speed = p.crouching ? CROUCH_SPEED : running ? RUN_SPEED : WALK_SPEED;
  const tvx = dx * speed, tvz = dz * speed;
  const ax = tvx - p.vel.x, az = tvz - p.vel.z;
  const al = Math.hypot(ax, az), maxA = PLAYER_ACCEL * DT;
  if (al > maxA) { p.vel.x += (ax / al) * maxA; p.vel.z += (az / al) * maxA; } else { p.vel.x = tvx; p.vel.z = tvz; }

  const before = p.pos;
  let after = col.moveCircle(before, { x: p.vel.x * DT, z: p.vel.z * DT }, p.radius);
  after = resolveBodyContact(world, after, before, p.radius, world.hunters.map((h) => ({ p: h.pos, r: h.radius })));
  const moved = Math.hypot(after.x - before.x, after.z - before.z);
  p.vel = { x: (after.x - before.x) / DT, z: (after.z - before.z) / DT };
  p.pos = after;

  if (running) p.stamina = Math.max(0, p.stamina - STAMINA_DRAIN * DT);
  else p.stamina = Math.min(1, p.stamina + STAMINA_REGEN * DT);
  if (p.stamina <= 0) running = false;

  const actualSpeed = moved / DT;
  p.mode = actualSpeed < 0.1 ? 'idle' : p.crouching ? 'crouch' : running ? 'run' : 'walk';
  const room = roomAt(world.level, p.pos);
  p.roomId = room ? room.id : p.roomId;

  if (p.mode !== 'idle') {
    const stride = p.mode === 'run' ? STRIDE_RUN : p.mode === 'crouch' ? STRIDE_CROUCH : STRIDE_WALK;
    p.strideAccum += moved;
    p.bobPhase += (moved / stride) * Math.PI;
    if (p.strideAccum >= stride) {
      p.strideAccum -= stride;
      const material = room ? room.acoustics.floor : 'concrete';
      const loud = FOOTSTEP_LOUDNESS[p.mode][material];
      const kind = p.mode === 'run' ? 'footstep-run' : p.mode === 'crouch' ? 'footstep-crouch' : 'footstep-walk';
      const ev = emitSound(world, kind, { x: p.pos.x, y: 0, z: p.pos.z }, 'player', 'player', { loudness: loud, material });
      events.push({ type: 'sound', tick: world.tick, sound: ev });
      p.noise = Math.max(p.noise, clamp((loud - 30) / 55, 0, 1));
    }
  } else {
    p.strideAccum = Math.min(p.strideAccum, STRIDE_WALK * 0.5);
  }
  p.noise *= Math.exp(-DT * 2.5);

  const targetEye = p.crouching ? EYE_HEIGHT_CROUCH : EYE_HEIGHT_STAND;
  const de = targetEye - p.eyeHeight, maxE = 3 * DT;
  p.eyeHeight += Math.abs(de) < maxE ? de : Math.sign(de) * maxE;

  // running into a closed (unlocked) door bursts it open with a slam
  if (running) {
    for (const d of world.doors) {
      if (d.open || d.locked) continue;
      const fr = world.level.doorFrames[d.index]!;
      const c = closestOnSegment(p.pos, fr.a, fr.b);
      const dd = Math.hypot(p.pos.x - c.x, p.pos.z - c.z);
      if (dd < p.radius + 0.12 && (c.x - p.pos.x) * dx + (c.z - p.pos.z) * dz > 0) {
        setDoor(world, d.index, true, 'player', true, events);
      }
    }
  }
}

interface Candidate { kind: InteractKind; id: string; pos: Vec2 }

function interactCandidates(world: World): Candidate[] {
  const out: Candidate[] = [];
  for (const d of world.doors) {
    const fr = world.level.doorFrames[d.index]!;
    out.push({ kind: 'door', id: d.doorwayId, pos: { x: (fr.a.x + fr.b.x) / 2, z: (fr.a.z + fr.b.z) / 2 } });
  }
  for (const r of world.level.def.relays) {
    const st = world.relays.find((s) => s.id === r.id)!;
    if (!st.thrown) out.push({ kind: 'relay', id: r.id, pos: r.pos });
  }
  out.push({ kind: 'lift-panel', id: 'lift-panel', pos: world.level.def.lift.panelPos });
  return out;
}

/** The interactable the player is aiming at (nearest within range and roughly in front), or null. */
export function findInteractTarget(world: World): Candidate | null {
  const p = world.player;
  const f = forwardOf(p.yaw);
  let best: Candidate | null = null, bestD = Infinity;
  for (const c of interactCandidates(world)) {
    const dx = c.pos.x - p.pos.x, dz = c.pos.z - p.pos.z;
    const d = Math.hypot(dx, dz);
    if (d > INTERACT_RANGE) continue;
    if (d > 0.6 && (dx * f.x + dz * f.z) / d < INTERACT_COS) continue;
    if (d < bestD) { bestD = d; best = c; }
  }
  return best;
}

export function updateInteraction(world: World, input: Input, events: SimEvent[]): void {
  const p = world.player;
  const pressed = input.interact && !p.prevInteract;
  const holdingRelay = p.interact.kind === 'relay' && input.interact && p.interact.progress > 0;
  let target: Candidate | null = findInteractTarget(world);
  if (holdingRelay) {
    const relay = world.level.def.relays.find((r) => r.id === p.interact.targetId)!;
    const d = Math.hypot(relay.pos.x - p.pos.x, relay.pos.z - p.pos.z);
    target = d <= INTERACT_RANGE + 0.3 ? { kind: 'relay', id: relay.id, pos: relay.pos } : null;
  }
  // relay hold progress
  if (target && target.kind === 'relay' && input.interact && (pressed || (p.interact.kind === 'relay' && p.interact.targetId === target.id))) {
    if (p.interact.progress === 0) events.push({ type: 'relay', tick: world.tick, relayId: target.id, state: 'started' });
    p.interact = { kind: 'relay', targetId: target.id, progress: p.interact.targetId === target.id ? p.interact.progress : 0 };
    p.interact.progress = Math.min(1, p.interact.progress + DT / RELAY_HOLD_TIME);
    if (p.interact.progress >= 1) {
      throwRelay(world, target.id, events);
      p.interact = { kind: null, targetId: null, progress: 0 };
    }
  } else {
    if (p.interact.kind === 'relay' && p.interact.progress > 0 && p.interact.targetId)
      events.push({ type: 'relay', tick: world.tick, relayId: p.interact.targetId, state: 'aborted' });
    p.interact = target ? { kind: target.kind, targetId: target.id, progress: 0 } : { kind: null, targetId: null, progress: 0 };
    if (pressed && target) {
      if (target.kind === 'door') {
        const idx = world.level.doorwayIndex[target.id]!;
        const d = world.doors.find((s) => s.index === idx)!;
        setDoor(world, idx, !d.open, 'player', p.mode === 'run', events);
      } else if (target.kind === 'lift-panel') {
        liftCall(world, events);
      }
    }
  }
  p.prevInteract = input.interact;
}
