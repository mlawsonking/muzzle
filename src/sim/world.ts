/** World creation and the fixed 60 Hz step. */
import { DOOR_SWING_TIME, DT, HUNTER_ACCEL, HUNTER_STRIDE, HUNTER_TURN_RATE, STRIKE_REACH, TICK_RATE, TOUCH_RANGE, TOUCH_RANGE_CROUCH } from './constants';
import { updateGun } from './gun';
import { createHunterState, defaultBrainFactory, type BrainFactory } from './hunter';
import { buildLevel, roomAt, type Level } from './level/level';
import { LEVEL_M1 } from './level/m1';
import { closestOnSegment, dist, norm, rectContains, wrapAngle, yawOf } from './math';
import { createPlayer, updateInteraction, updatePlayerMovement } from './player';
import { mixSeed, nextRandom } from './rng';
import { emitSound, propagate, syncDoors } from './sound';
import type { HunterBrain, HunterContext, HunterMode, HunterState, Input, JsonValue, LevelDef, SimEvent, Vec2, World, WorldMode } from './types';
import { killPlayer, objectiveEvent, resolveBodyContact, setDoor } from './world-actions';

export interface WorldOptions {
  seed: number;
  /** defaults to the M1 level */
  level?: Level | LevelDef;
  /** a brain instance (single hunter) or a factory called once per hunter; defaults to the stub */
  brain?: HunterBrain | BrainFactory;
  /** learned hunter memory previously returned by brain.serialize() */
  memory?: JsonValue | null;
  /** 'night' (default) or 'descent' (the prologue: no automatic win on boarding; its director ends it) */
  mode?: WorldMode;
}

const levelCache = new Map<LevelDef, Level>();
/** Build (and memoise) the runtime Level for a definition. */
export function getLevel(def: LevelDef = LEVEL_M1): Level {
  let l = levelCache.get(def);
  if (!l) { l = buildLevel(def); levelCache.set(def, l); }
  return l;
}

export const NEUTRAL_INPUT: Readonly<Input> = Object.freeze({ moveX: 0, moveZ: 0, yawDelta: 0, pitchDelta: 0, run: false, crouch: false, fire: false, reload: false, interact: false });
export const makeInput = (partial: Partial<Input> = {}): Input => ({ ...NEUTRAL_INPUT, ...partial });

export function createWorld(opts: WorldOptions): World {
  const level = !opts.level ? getLevel() : 'collision' in opts.level ? opts.level : getLevel(opts.level);
  const def = level.def;
  const factory: BrainFactory = !opts.brain ? defaultBrainFactory : typeof opts.brain === 'function' ? opts.brain : (() => opts.brain as HunterBrain);
  const hunters: HunterState[] = def.hunterSpawns.map((s, i) => createHunterState(i === 0 ? 'auditor' : `auditor${i}`, s, roomAt(level, s.pos)?.id ?? null));
  const brains = hunters.map((h) => factory(h.id));
  if (opts.memory !== undefined && opts.memory !== null) for (const b of brains) b.deserialize(opts.memory);
  const world: World = {
    seed: opts.seed,
    mode: opts.mode ?? 'night',
    tick: 0,
    time: 0,
    phase: 'playing',
    level,
    rngState: mixSeed(opts.seed),
    player: createPlayer({ level }),
    hunters,
    brains,
    doors: def.doorways.flatMap((d, index) => d.door ? [{ doorwayId: d.id, index, open: d.door.initiallyOpen, locked: !!d.door.locked, openAmount: d.door.initiallyOpen ? 1 : 0, lastChange: -1 }] : []),
    relays: def.relays.map((r) => ({ id: r.id, thrown: false, progress: 0, thrownAt: -1 })),
    lift: { phase: 'unpowered', eta: 0, calledAt: -1, machineryTimer: 0 },
    nextSoundId: 1,
    pendingSounds: [],
    stats: { shots: 0, hunterHits: 0, relays: 0, deathTime: -1, winTime: -1 },
    doorsVersion: 0,
  };
  syncDoors(world);
  return world;
}

function makeContext(world: World, h: HunterState, events: SimEvent[]): HunterContext {
  const level = world.level;
  return {
    hunter: h, level, time: world.time, dt: DT, world,
    random: () => nextRandom(world),
    touch: () => {
      if (!world.player.alive) return null;
      const d = dist(world.player.pos, h.pos);
      return d <= (world.player.crouching ? TOUCH_RANGE_CROUCH : TOUCH_RANGE) ? d : null;
    },
    findPath: (from, to) => level.nav(h.radius).findPath(from, to),
    lineOfSight: (a, b) => level.collision.lineOfSight(a, b),
    moveToward: (target: Vec2, speed: number) => {
      const dx = target.x - h.pos.x, dz = target.z - h.pos.z;
      const d = Math.hypot(dx, dz);
      if (d < 0.02) { h.desiredVel = { x: 0, z: 0 }; return; }
      const s = Math.max(0, Math.min(speed, d / DT));
      h.desiredVel = { x: (dx / d) * s, z: (dz / d) * s };
    },
    faceToward: (target: Vec2) => { h.faceTarget = { x: target.x, z: target.z }; },
    vocalize: (kind) => {
      const ev = emitSound(world, kind, { x: h.pos.x, y: h.height - 0.2, z: h.pos.z }, 'hunter', h.id);
      events.push({ type: 'sound', tick: world.tick, sound: ev });
    },
    cue: (cue) => { events.push({ type: 'hunter-cue', tick: world.tick, hunterId: h.id, cue }); },
    strike: () => {
      const ev = emitSound(world, 'hunter-strike', { x: h.pos.x, y: 1.4, z: h.pos.z }, 'hunter', h.id);
      events.push({ type: 'sound', tick: world.tick, sound: ev });
      // a strike never reaches through bars (no M1 doorway is barred: nights are unchanged)
      if (world.phase === 'playing' && world.player.alive && dist(world.player.pos, h.pos) <= STRIKE_REACH && !level.collision.crossesBars(h.pos, world.player.pos)) {
        killPlayer(world, h.id, events);
        return true;
      }
      return false;
    },
  };
}

/** Deliver this tick's pending sounds (that a hunter did not make itself) to each hunter brain. */
function deliverSounds(world: World, ctxs: HunterContext[]): void {
  const sounds = world.pendingSounds;
  world.pendingSounds = [];
  for (const ev of sounds) {
    world.hunters.forEach((h, i) => {
      if (ev.sourceId === h.id) return;
      const pr = propagate(world, ev, { x: h.pos.x, y: h.height - 0.2, z: h.pos.z });
      if (pr.audible) world.brains[i]!.onSound({ ...pr, event: ev }, ctxs[i]!);
    });
  }
}

function integrateHunter(world: World, h: HunterState, events: SimEvent[]): void {
  const col = world.level.collision;
  const dv = h.desiredVel;
  // open unlocked closed doors in the way (loud)
  if (dv.x !== 0 || dv.z !== 0) {
    for (const d of world.doors) {
      if (d.open || d.locked) continue; // never batter a locked door (the lift): it just walks into it
      const fr = world.level.doorFrames[d.index]!;
      const c = closestOnSegment(h.pos, fr.a, fr.b);
      const dd = Math.hypot(h.pos.x - c.x, h.pos.z - c.z);
      if (dd < h.radius + 0.4 && (c.x - h.pos.x) * dv.x + (c.z - h.pos.z) * dv.z > 0) setDoor(world, d.index, true, 'hunter', (h.stepDb ?? 0) > -6, events, h.id);
    }
  }
  const ax = dv.x - h.vel.x, az = dv.z - h.vel.z;
  const al = Math.hypot(ax, az), maxA = HUNTER_ACCEL * DT;
  if (al > maxA) { h.vel.x += (ax / al) * maxA; h.vel.z += (az / al) * maxA; } else { h.vel.x = dv.x; h.vel.z = dv.z; }
  // staggered bodies are heavy and slow, unless the brain says it is pushing through the hits (posture 'lunge')
  if (h.mode === 'staggered' && h.posture !== 'lunge') { h.vel.x *= 0.8; h.vel.z *= 0.8; }
  const before = h.pos;
  let after = col.moveCircle(before, { x: h.vel.x * DT, z: h.vel.z * DT }, h.radius);
  after = resolveBodyContact(world, after, before, h.radius, world.player.alive ? [{ p: world.player.pos, r: world.player.radius }] : []);
  // wall sliding can de-penetrate a hair further than requested: never exceed the requested step (speed caps are exact)
  const req = Math.hypot(h.vel.x, h.vel.z) * DT, got = Math.hypot(after.x - before.x, after.z - before.z);
  if (got > req && got > 0) {
    const k = (req / got) * 0.995;
    const again = col.moveCircle(before, { x: h.vel.x * DT * k, z: h.vel.z * DT * k }, h.radius);
    if (Math.hypot(again.x - before.x, again.z - before.z) <= req) after = again;
    else after = { ...before };
    // the re-slide ignores bodies: never let it end inside the player (it can creep along a door jamb into them)
    const pl = world.player;
    if (pl.alive) {
      const R = h.radius + pl.radius;
      const da = Math.hypot(after.x - pl.pos.x, after.z - pl.pos.z);
      if (da < R && da < Math.hypot(before.x - pl.pos.x, before.z - pl.pos.z)) after = { ...before };
    }
  }
  const moved = Math.hypot(after.x - before.x, after.z - before.z);
  h.vel = { x: (after.x - before.x) / DT, z: (after.z - before.z) / DT };
  h.pos = after;
  // facing
  const want = h.faceTarget ? yawOf(norm({ x: h.faceTarget.x - h.pos.x, z: h.faceTarget.z - h.pos.z })) : moved / DT > 0.1 ? yawOf(h.vel) : h.facing;
  const diff = wrapAngle(want - h.facing);
  const maxTurn = HUNTER_TURN_RATE * DT;
  h.facing = wrapAngle(h.facing + Math.max(-maxTurn, Math.min(maxTurn, diff)));
  // gait + footsteps
  h.gaitPhase += (moved / HUNTER_STRIDE) * Math.PI;
  h.strideAccum += moved;
  if (h.strideAccum >= HUNTER_STRIDE) {
    h.strideAccum -= HUNTER_STRIDE;
    const room = roomAt(world.level, h.pos);
    const speed = moved / DT;
    const material = room ? room.acoustics.floor : 'concrete';
    const offset = 10 * Math.log10(Math.max(0.3, speed) / 1.5) + (material === 'water' ? 10 : material === 'grate' ? 5 : 0) + (h.stepDb ?? 0);
    const ev = emitSound(world, 'hunter-step', { x: h.pos.x, y: 0, z: h.pos.z }, 'hunter', h.id, { offsetDb: offset, material });
    events.push({ type: 'sound', tick: world.tick, sound: ev });
  }
  const r = roomAt(world.level, h.pos);
  h.roomId = r ? r.id : h.roomId;
  if (h.moveSpeed !== undefined) h.moveSpeed = Math.hypot(h.vel.x, h.vel.z);
  h.desiredVel = { x: 0, z: 0 };
  h.faceTarget = null;
}

/**
 * Advance the world exactly one tick (1/60 s). Returns the events of this tick.
 * After the game ends (phase !== 'playing') the world is frozen and step returns [].
 */
export function step(world: World, input: Input): SimEvent[] {
  const events: SimEvent[] = [];
  if (world.phase !== 'playing') return events;
  syncDoors(world);
  world.tick++;
  world.time = world.tick / TICK_RATE;

  const p = world.player;
  p.prevPos = { ...p.pos }; p.prevYaw = p.yaw; p.prevPitch = p.pitch; p.prevEyeHeight = p.eyeHeight;
  const modesBefore: HunterMode[] = world.hunters.map((h) => h.mode);
  for (const h of world.hunters) { h.prevPos = { ...h.pos }; h.prevFacing = h.facing; }
  const ctxs = world.hunters.map((h) => makeContext(world, h, events));

  // ---- player
  updatePlayerMovement(world, input, events);
  updateInteraction(world, input, events);
  const shot = updateGun(world, input, events);
  if (shot && shot.hunterId) {
    const i = world.hunters.findIndex((h) => h.id === shot.hunterId);
    if (i >= 0) {
      world.stats.hunterHits++;
      events.push({ type: 'hunter-hit', tick: world.tick, hunterId: shot.hunterId, point: shot.hitPoint! });
      world.brains[i]!.onShotHit(shot, ctxs[i]!);
    }
  }

  // ---- world systems
  for (const d of world.doors) {
    const target = d.open ? 1 : 0;
    const k = DT / DOOR_SWING_TIME;
    d.openAmount = Math.abs(target - d.openAmount) <= k ? target : d.openAmount + Math.sign(target - d.openAmount) * k;
  }
  const lift = world.lift;
  const liftDef = world.level.def.lift;
  if (lift.phase === 'moving') {
    lift.eta = Math.max(0, lift.eta - DT);
    lift.machineryTimer -= DT;
    const car = world.level.rooms[world.level.roomIndex[liftDef.carRoomId]!]!.rect;
    const carPos = { x: (car.x0 + car.x1) / 2, y: 2.0, z: (car.z0 + car.z1) / 2 };
    if (lift.machineryTimer <= 0 && lift.eta > 0) {
      lift.machineryTimer = 2.0;
      const ev = emitSound(world, 'lift-machinery', carPos, 'world', 'lift');
      events.push({ type: 'sound', tick: world.tick, sound: ev });
    }
    if (lift.eta <= 0) {
      lift.phase = 'open';
      const idx = world.level.doorwayIndex[liftDef.doorwayId]!;
      const door = world.doors.find((d) => d.index === idx);
      if (door) { door.locked = false; setDoor(world, idx, true, 'world', false, events, 'lift'); }
      const ev = emitSound(world, 'lift-arrive', carPos, 'world', 'lift');
      events.push({ type: 'sound', tick: world.tick, sound: ev });
      events.push({ type: 'lift', tick: world.tick, phase: 'open' });
      events.push(objectiveEvent(world));
    }
  }

  // ---- hunters
  deliverSounds(world, ctxs);
  world.hunters.forEach((h, i) => {
    if (world.phase === 'playing') world.brains[i]!.step(ctxs[i]!, DT);
    integrateHunter(world, h, events);
  });
  // hunter sounds made this tick are not heard by the brain that made them; other hunters hear them next tick
  const own = world.pendingSounds;
  world.pendingSounds = own.filter((s) => s.source === 'hunter' && world.hunters.length > 1);

  world.hunters.forEach((h, i) => {
    const from = modesBefore[i]!;
    if (h.mode !== from) {
      h.modeTime = 0;
      events.push({ type: 'hunter-mode', tick: world.tick, hunterId: h.id, from, to: h.mode });
      if (h.mode === 'staggered') events.push({ type: 'hunter-stagger', tick: world.tick, hunterId: h.id });
      if (h.mode === 'attack') events.push({ type: 'hunter-attack-windup', tick: world.tick, hunterId: h.id });
    } else h.modeTime += DT;
  });

  // ---- script (the Descent's director): deterministic, after every other system
  if (world.script) world.script.step(world, events);

  // ---- win (the Descent's director ends its own world)
  if (world.phase === 'playing' && lift.phase === 'open' && world.mode !== 'descent') {
    const car = world.level.rooms[world.level.roomIndex[liftDef.carRoomId]!]!.rect;
    if (rectContains(car, p.pos, p.radius - 0.05)) {
      world.phase = 'won';
      world.stats.winTime = world.time;
      events.push({ type: 'win', tick: world.tick, time: world.time });
    }
  }
  return events;
}

/** Hunter memory to persist (first hunter's brain). */
export function serializeMemory(world: World): JsonValue {
  return world.brains[0] ? world.brains[0].serialize() : null;
}

/** Debug/test helper: place the player at (x, z) if a body fits there. Returns false otherwise. */
export function teleportPlayer(world: World, x: number, z: number, yaw?: number): boolean {
  const p = world.player;
  const pos = { x, z };
  syncDoors(world);
  if (!roomAt(world.level, pos) || world.level.collision.circleBlocked(pos, p.radius)) return false;
  p.pos = { ...pos }; p.prevPos = { ...pos }; p.vel = { x: 0, z: 0 };
  if (yaw !== undefined) { p.yaw = yaw; p.prevYaw = yaw; }
  p.roomId = roomAt(world.level, pos)!.id;
  return true;
}

/** Debug/test helper: place a hunter at (x, z) if it fits. */
export function teleportHunter(world: World, x: number, z: number, index = 0): boolean {
  const h = world.hunters[index];
  if (!h) return false;
  const pos = { x, z };
  syncDoors(world);
  if (!roomAt(world.level, pos) || world.level.collision.circleBlocked(pos, h.radius)) return false;
  h.pos = { ...pos }; h.prevPos = { ...pos }; h.vel = { x: 0, z: 0 };
  h.roomId = roomAt(world.level, pos)!.id;
  return true;
}
