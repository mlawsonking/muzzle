/** Runs bots against the sim and builds their (restricted) observations. */
import {
  createWorld, descentOf, DT, makeInput, propagate, step, vmath, WEAPONS,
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
    ...(descentOf(world) ? { tutorial: ((st) => ({ beat: st.beat, line: st.line, fail: st.fail?.line ?? null }))(descentOf(world)!.status()) } : {}),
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
  /** hunter-stagger events */
  staggers: number;
  /** charges started (mode -> charge) */
  charges: number;
  /** on death: the hunter mode just before the attack wind-up (how it got there) */
  killMode: string | null;
  /** on death: seconds of continuous audible hunter presence before the kill (gaps < 4 s), 0 = none */
  warning: number;
  /** on death: seconds between the last hunter sound the player could hear and the strike (Infinity = never heard) */
  lastHeardBeforeDeath: number;
  /** on death: bot.state() if the bot provides it */
  botState: string | null;
  /** seconds of silence between "the player can hear it" episodes (episodes = audible sounds < 5 s apart) */
  silences: number[];
  /** same with episodes = audible sounds < 10 s apart (a click every few seconds is one episode) */
  silences10: number[];
  /** fraction of the episode during which the player could hear the hunter (5 s windows) */
  audibleShare: number;
  /** referee: first time the hunter came within 10 m of the player (-1 = never) */
  firstContact: number;
  /** first time any hunter sound was audible to the player (-1 = never) */
  firstHeard: number;
  /** first time the hunter started a charge (-1 = never) */
  firstCharge: number;
  /** on death: seconds from the start of the final audible stretch (gaps < 3 s) to the strike */
  lead: number;
  /** on death: a hunter shriek was audible to the player in the 10 s before the kill */
  shrieked: boolean;
  /** stretches >= 5 s with nothing audible while the hunter was within 15 m (it is listening / stalking close) */
  silentNear: number;
  /** bot.state() at each moment the hunter touched the player (`found-player` cue) */
  foundStates: string[];
  /** memory after the episode (brain.serialize()) */
  memory: JsonValue;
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
  let staggers = 0, charges = 0;
  let killMode: string | null = null, botState: string | null = null;
  let modeBeforeAttack: string | null = null;
  const audible: number[] = [];
  const foundStates: string[] = [];
  let firstContact = -1, firstHeard = -1, firstCharge = -1, lastShriek = -Infinity, silentNear = 0, nearSilentSince = -1, lastAud = -Infinity;
  while (world.phase === 'playing' && world.tick < maxTicks) {
    const input = bot.act(observe(world, events));
    events = step(world, makeInput(input));
    const p = world.player;
    const head = { x: p.pos.x, y: p.eyeHeight, z: p.pos.z };
    for (const e of events) {
      if (e.type === 'lift' && e.phase === 'moving') liftCalled = true;
      else if (e.type === 'hunter-stagger') staggers++;
      else if (e.type === 'hunter-mode') {
        if (e.to === 'charge') { charges++; if (firstCharge < 0) firstCharge = world.time; }
        if (e.to === 'attack') modeBeforeAttack = e.from;
      } else if (e.type === 'sound' && e.sound.source === 'hunter') {
        if (e.sound.kind !== 'hunter-strike' && propagate(world, e.sound, head).audible) {
          if (audible[audible.length - 1] !== world.time) audible.push(world.time);
          if (firstHeard < 0) firstHeard = world.time;
          if (e.sound.kind === 'hunter-shriek') lastShriek = world.time;
          lastAud = world.time;
        }
      } else if (e.type === 'hunter-cue' && e.cue === 'found-player') {
        foundStates.push(bot.state ? bot.state() : '-');
      } else if (e.type === 'player-death') {
        killMode = modeBeforeAttack;
        botState = bot.state ? bot.state() : null;
      }
    }
    const h0 = world.hunters[0];
    if (h0) {
      const dh = Math.hypot(h0.pos.x - p.pos.x, h0.pos.z - p.pos.z);
      if (firstContact < 0 && dh < 10) firstContact = world.time;
      const quietNear = dh < 15 && world.time - lastAud > 0.5;
      if (quietNear) { if (nearSilentSince < 0) nearSilentSince = world.time; }
      else { if (nearSilentSince >= 0 && world.time - nearSilentSince >= 5) silentNear++; nearSilentSince = -1; }
    }
    opts.onTick?.(world, events);
  }
  const end = world.time;
  let warning = 0, lastHeard = Infinity, lead = 0;
  if (world.phase === 'dead') {
    const before = audible.filter((t) => t < end - 1e-9); // the strike itself does not count as warning
    if (before.length) {
      lastHeard = end - before[before.length - 1]!;
      let k = before.length - 1;
      if (lastHeard < 3) { while (k > 0 && before[k]! - before[k - 1]! < 3) k--; lead = end - before[k]!; }
      if (lastHeard < 4) {
        let i = before.length - 1;
        while (i > 0 && before[i]! - before[i - 1]! < 4) i--;
        warning = end - before[i]!;
      }
    }
  }
  const silences: number[] = [], silences10: number[] = [];
  let covered = 0;
  for (let i = 0; i < audible.length; i++) {
    const gap = i === 0 ? audible[0]! : audible[i]! - audible[i - 1]!;
    if (gap >= 5) silences.push(gap);
    if (gap >= 10) silences10.push(gap);
    covered += Math.min(gap, 5);
  }
  return {
    seed: opts.seed,
    outcome: world.phase === 'won' ? 'won' : world.phase === 'dead' ? 'dead' : 'timeout',
    time: world.time, shots: world.stats.shots, hunterHits: world.stats.hunterHits, relays: world.stats.relays, liftCalled,
    staggers, charges, killMode, warning, lastHeardBeforeDeath: lastHeard, botState, silences, silences10,
    audibleShare: end > 0 ? Math.min(1, covered / end) : 0,
    foundStates, firstContact, firstHeard, firstCharge, lead, shrieked: end - lastShriek < 10, silentNear,
    memory: world.brains[0] ? world.brains[0].serialize() : null,
  };
}

/** Play `nights` consecutive episodes, carrying the hunter memory from each into the next (fresh brain each night). */
export function runNights(makeBotFor: (night: number) => Bot, opts: EpisodeOptions & { nights: number; seedStride?: number }): EpisodeResult[] {
  const out: EpisodeResult[] = [];
  let memory: JsonValue | undefined = opts.memory;
  for (let n = 0; n < opts.nights; n++) {
    const seed = opts.seed + n * (opts.seedStride ?? 1000);
    const r = runEpisode(makeBotFor(n), { seed, ...(opts.maxSeconds !== undefined ? { maxSeconds: opts.maxSeconds } : {}), ...(memory !== undefined ? { memory } : {}) });
    out.push(r);
    memory = r.memory;
  }
  return out;
}
