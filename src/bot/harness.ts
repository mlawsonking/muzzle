/** Runs bots against the sim and builds their (restricted) observations. */
import {
  createWorld, DT, makeInput, propagate, step, vmath, WEAPONS,
  type HunterBrain, type JsonValue, type SimEvent, type World,
} from '../sim';
import { FLASH_REVEAL_RANGE, NEARBY_DOOR_RANGE, type Bot, type BotObservation } from './types';

export function observe(world: World, events: SimEvent[]): BotObservation {
  const p = world.player;
  const head = { x: p.pos.x, y: p.eyeHeight, z: p.pos.z };
  const heard = [];
  for (const e of events) {
    if (e.type !== 'sound' || e.sound.source === 'player') continue;
    const pr = propagate(world, e.sound, head);
    if (pr.audible) heard.push({ ...pr, event: e.sound });
  }
  let flash: BotObservation['flash'] = null;
  if (events.some((e) => e.type === 'shot')) {
    const f = vmath.forwardOf(p.yaw);
    const hunters = [];
    for (const h of world.hunters) {
      const dx = h.pos.x - p.pos.x, dz = h.pos.z - p.pos.z;
      const d = Math.hypot(dx, dz);
      if (d > FLASH_REVEAL_RANGE) continue;
      if (d > 1 && (dx * f.x + dz * f.z) / d < 0.5) continue;
      if (!world.level.collision.lineOfSight(p.pos, h.pos)) continue;
      hunters.push({ pos: { ...h.pos }, distance: d });
    }
    flash = { hunters };
  }
  const nearbyDoors = world.doors.flatMap((d) => {
    const fr = world.level.doorFrames[d.index]!;
    const mid = { x: (fr.a.x + fr.b.x) / 2, z: (fr.a.z + fr.b.z) / 2 };
    return Math.hypot(mid.x - p.pos.x, mid.z - p.pos.z) <= NEARBY_DOOR_RANGE ? [{ doorwayId: d.doorwayId, index: d.index, open: d.open, locked: d.locked, mid }] : [];
  });
  const w = p.weapon;
  return {
    tick: world.tick, time: world.time, dt: DT, level: world.level,
    self: {
      pos: { ...p.pos }, yaw: p.yaw, pitch: p.pitch, eyeHeight: p.eyeHeight, vel: { ...p.vel }, mode: p.mode,
      stamina: p.stamina, crouching: p.crouching, roomId: p.roomId,
      mag: w.mag, magSize: WEAPONS[w.weaponId].magSize, reloading: w.reloading, canFire: !w.reloading && w.cooldown <= 0 && w.mag > 0,
      interact: { ...p.interact },
    },
    objective: { relaysThrown: world.relays.filter((r) => r.thrown).map((r) => r.id), relaysTotal: world.relays.length, lift: world.lift.phase },
    heard, nearbyDoors, flash,
  };
}

export interface EpisodeResult {
  seed: number;
  outcome: 'won' | 'dead' | 'timeout';
  time: number;
  shots: number;
  hunterHits: number;
  relays: number;
  liftCalled: boolean;
}

export interface EpisodeOptions {
  seed: number;
  /** give up after this many sim seconds (default 25 min) */
  maxSeconds?: number;
  brain?: HunterBrain;
  memory?: JsonValue;
  onTick?: (world: World, events: SimEvent[]) => void;
}

export function runEpisode(bot: Bot, opts: EpisodeOptions): EpisodeResult {
  const world = createWorld({ seed: opts.seed, ...(opts.brain ? { brain: opts.brain } : {}), ...(opts.memory !== undefined ? { memory: opts.memory } : {}) });
  const maxTicks = Math.round((opts.maxSeconds ?? 1500) / DT);
  let events: SimEvent[] = [];
  let liftCalled = false;
  while (world.phase === 'playing' && world.tick < maxTicks) {
    const input = bot.act(observe(world, events));
    events = step(world, makeInput(input));
    if (events.some((e) => e.type === 'lift' && e.phase === 'moving')) liftCalled = true;
    opts.onTick?.(world, events);
  }
  return {
    seed: opts.seed,
    outcome: world.phase === 'won' ? 'won' : world.phase === 'dead' ? 'dead' : 'timeout',
    time: world.time, shots: world.stats.shots, hunterHits: world.stats.hunterHits, relays: world.stats.relays, liftCalled,
  };
}
