/**
 * Shared bot skills, all built only from a BotObservation (fairness rule: no World access).
 *  - HunterEar: what a player with headphones knows about the hunter (direction/apparent position,
 *    a loudness-based distance guess, "it shrieked", "it is breathing on me").
 *  - Walker: path following with door handling and stuck recovery.
 *  - objectiveGoal: the relay -> lift sequence.
 */
import { NEARBY_DOOR_RANGE, type BotObservation } from './types';
import { NEUTRAL_INPUT, Rng, SOUND_LOUDNESS, vmath, type Input, type Vec2 } from '../sim';

const { dist, wrapAngle, yawOf, forwardOf } = vmath;
export const BOT_NAV_RADIUS = 0.34;
export const MAX_TURN = 0.25;
/** fastest aiming turn per tick (a hard mouse flick, ~690 deg/s) */
export const FLICK = 0.2;

export interface HunterFix { pos: Vec2; time: number; dEst: number; direct: boolean; kind: string }

/** The player's model of the hunter, from sound only. */
/** Per-bot aiming-by-ear error: a new random offset (gaussian-ish, sigma ~ `sigma` rad) each time the target changes. */
export class EarAim {
  private err = 0;
  private until = -1;
  private engagedSince = -1e9;
  private lastCall = -1e9;
  constructor(private readonly rng: Rng, private readonly sigma = 0.1, private readonly reaction = 0.35) {}
  /** Human reaction: a new engagement (no aiming for 1 s) cannot fire for `reaction` seconds. */
  ready(now: number): boolean {
    if (now - this.lastCall > 1) this.engagedSince = now;
    this.lastCall = now;
    return now - this.engagedSince >= this.reaction;
  }
  error(now: number): number {
    if (now > this.until) {
      this.err = (this.rng.next() + this.rng.next() + this.rng.next() - 1.5) * 2 * this.sigma;
      this.until = now + 0.45;
    }
    return this.err;
  }
}

export class HunterEar {
  last: HunterFix | null = null;
  /** nearest-sounding recent fix (decays) */
  lastShriek = -1e9;
  shriekPos: Vec2 | null = null;
  lastBreath = -1e9;
  breathPos: Vec2 | null = null;
  lastHeard = -1e9;
  lastSteps = -1e9;
  hits = 0;
  update(o: BotObservation): void {
    for (const s of o.heard) {
      if (s.event.source !== 'hunter') continue;
      const kind = s.event.kind;
      const base = kind === 'hunter-step' ? SOUND_LOUDNESS['hunter-step'] : SOUND_LOUDNESS[kind];
      const dEst = Math.pow(10, (base - s.perceivedLoudness) / 20);
      const pos = { x: s.apparentPos.x, z: s.apparentPos.z };
      this.lastHeard = o.time;
      if (kind === 'hunter-step') this.lastSteps = o.time;
      if (kind === 'hunter-shriek') { this.lastShriek = o.time; this.shriekPos = pos; }
      if (kind === 'hunter-breath' && dEst < 3) { this.lastBreath = o.time; this.breathPos = pos; }
      if (!this.last || o.time - this.last.time > 1.5 || dEst <= this.last.dEst + 2 || kind === 'hunter-step') this.last = { pos, time: o.time, dEst, direct: s.direct, kind };
    }
  }
  /** estimated distance now, inflated as the information ages (it may have moved toward us) */
  distance(now: number): number {
    if (!this.last) return Infinity;
    const age = now - this.last.time;
    return age > 25 ? Infinity : this.last.dEst;
  }
  charged(now: number): boolean { return now - this.lastShriek < 4; }
}

export type Goal =
  | { kind: 'relay'; id: string; stand: Vec2; face: Vec2 }
  | { kind: 'panel'; stand: Vec2; face: Vec2 }
  | { kind: 'wait'; stand: Vec2 }
  | { kind: 'board'; stand: Vec2 };

export function relayTour(o: BotObservation): string[] {
  const def = o.level.def;
  const left = def.relays.map((r) => r.id);
  const order: string[] = [];
  let at = o.self.pos;
  while (left.length) {
    left.sort((a, b) => dist(at, def.relays.find((r) => r.id === a)!.pos) - dist(at, def.relays.find((r) => r.id === b)!.pos));
    const id = left.shift()!;
    order.push(id);
    at = def.relays.find((r) => r.id === id)!.pos;
  }
  return order;
}

export function objectiveGoal(o: BotObservation, order: string[], waitSpot?: Vec2): Goal {
  const def = o.level.def;
  for (const id of order) {
    if (o.objective.relaysThrown.includes(id)) continue;
    const r = def.relays.find((x) => x.id === id)!;
    const f = forwardOf(r.facingYaw);
    return { kind: 'relay', id, stand: { x: r.pos.x + f.x * 0.8, z: r.pos.z + f.z * 0.8 }, face: r.pos };
  }
  const lobby = o.level.rooms.find((r) => r.id === def.lift.lobbyRoomId)!.rect;
  const car = o.level.rooms.find((r) => r.id === def.lift.carRoomId)!.rect;
  if (o.objective.lift === 'ready' || o.objective.lift === 'unpowered') {
    const pp = def.lift.panelPos;
    const inward = { x: Math.sign((lobby.x0 + lobby.x1) / 2 - pp.x) * 0.8, z: 0 };
    return { kind: 'panel', stand: { x: pp.x + inward.x, z: pp.z }, face: pp };
  }
  if (o.objective.lift === 'moving') return { kind: 'wait', stand: waitSpot ?? { x: lobby.x1 - 1.2, z: lobby.z1 - 1.2 } };
  return { kind: 'board', stand: { x: (car.x0 + car.x1) / 2, z: (car.z0 + car.z1) / 2 } };
}

/** Path following + doors + stuck recovery. */
export class Walker {
  private path: Vec2[] | null = null;
  private pathGoal: Vec2 | null = null;
  private stuckPos: Vec2 = { x: 0, z: 0 };
  private stuckTime = 0;
  private jiggle = 0;
  private jiggleDir = 1;
  private toggle = false;
  constructor(private readonly rng: Rng) {}

  reset(): void { this.path = null; }

  /** Press interact on alternate ticks (rising edges). */
  tap(): boolean { this.toggle = !this.toggle; return this.toggle; }

  /** Fill `input` to walk toward `target`. Returns distance to target. Opens closed doors in the way (closes nothing). */
  steer(o: BotObservation, target: Vec2, input: Input): number {
    const me = o.self;
    const dGoal = dist(me.pos, target);
    if (dist(me.pos, this.stuckPos) > 0.4) { this.stuckPos = { ...me.pos }; this.stuckTime = o.time; }
    if (o.time - this.stuckTime > 2.5) { this.path = null; this.jiggle = 30; this.jiggleDir = this.rng.next() < 0.5 ? -1 : 1; this.stuckTime = o.time; }
    if (!this.path || !this.pathGoal || dist(this.pathGoal, target) > 0.3) {
      this.path = o.level.nav(BOT_NAV_RADIUS).findPath(me.pos, target) ?? [target];
      this.pathGoal = { ...target };
    }
    while (this.path.length > 1 && dist(me.pos, this.path[0]!) < 0.3) this.path.shift();
    const wp = this.path[0] ?? target;
    const dir = vmath.norm({ x: wp.x - me.pos.x, z: wp.z - me.pos.z });
    for (const d of o.nearbyDoors) {
      if (d.open || d.locked) continue;
      const to = { x: d.mid.x - me.pos.x, z: d.mid.z - me.pos.z };
      const dd = Math.hypot(to.x, to.z);
      if (dd < 1.4 && (to.x * dir.x + to.z * dir.z) / Math.max(dd, 1e-6) > 0.2) {
        const err = wrapAngle(yawOf(to) - me.yaw);
        input.yawDelta = Math.max(-MAX_TURN, Math.min(MAX_TURN, err));
        if (Math.abs(err) < 0.5) input.interact = this.tap();
        return dGoal;
      }
    }
    const err = wrapAngle(yawOf(dir) - me.yaw);
    input.yawDelta = Math.max(-MAX_TURN, Math.min(MAX_TURN, err));
    input.moveZ = Math.abs(err) < 0.7 ? 1 : 0.2;
    if (this.jiggle > 0) { this.jiggle--; input.moveX = this.jiggleDir; }
    return dGoal;
  }

  /** World-space unit direction toward the next waypoint (for strafing while aiming elsewhere). */
  direction(o: BotObservation, target: Vec2): Vec2 {
    const me = o.self;
    if (!this.path || !this.pathGoal || dist(this.pathGoal, target) > 0.3) {
      this.path = o.level.nav(BOT_NAV_RADIUS).findPath(me.pos, target) ?? [target];
      this.pathGoal = { ...target };
    }
    while (this.path.length > 1 && dist(me.pos, this.path[0]!) < 0.3) this.path.shift();
    const wp = this.path[0] ?? target;
    return vmath.norm({ x: wp.x - me.pos.x, z: wp.z - me.pos.z });
  }

  /** At the goal: face it and work the relay / panel. */
  operate(o: BotObservation, g: Goal, input: Input): void {
    if (g.kind !== 'relay' && g.kind !== 'panel') return;
    const me = o.self;
    const err = wrapAngle(yawOf({ x: g.face.x - me.pos.x, z: g.face.z - me.pos.z }) - me.yaw);
    input.yawDelta = Math.max(-MAX_TURN, Math.min(MAX_TURN, err));
    if (Math.abs(err) < 0.2) {
      if (g.kind === 'relay' && me.interact.kind === 'relay' && me.interact.progress > 0) input.interact = true;
      else input.interact = this.tap();
    }
  }
}

/**
 * Turn toward p and fire when aligned. Returns true if it pressed fire.
 * `aimError` (radians, fixed per call site) models aiming by ear in the dark: a human places a sound to a few degrees.
 */
export function aimAndFire(o: BotObservation, p: Vec2, input: Input, canShoot: boolean, tolerance = 0.07, aimError = 0): boolean {
  const me = o.self;
  const err = wrapAngle(yawOf({ x: p.x - me.pos.x, z: p.z - me.pos.z }) + aimError - me.yaw);
  input.yawDelta = Math.max(-FLICK, Math.min(FLICK, err));
  input.pitchDelta = Math.atan2(1.3 - me.eyeHeight, Math.max(1, dist(p, me.pos))) - me.pitch;
  if (canShoot && Math.abs(err) < tolerance && me.canFire) { input.fire = true; return true; }
  return false;
}

/** Closed door within reach that we just passed through (to shut behind us). */
export function doorBehind(o: BotObservation, awayFrom: Vec2): { mid: Vec2 } | null {
  const me = o.self;
  for (const d of o.nearbyDoors) {
    if (!d.open || d.locked) continue;
    const dd = dist(d.mid, me.pos);
    if (dd > NEARBY_DOOR_RANGE - 0.6 || dd < 0.75) continue;
    // the door lies between us and the threat
    const toDoor = vmath.norm({ x: d.mid.x - me.pos.x, z: d.mid.z - me.pos.z });
    const toThreat = vmath.norm({ x: awayFrom.x - me.pos.x, z: awayFrom.z - me.pos.z });
    if (toDoor.x * toThreat.x + toDoor.z * toThreat.z > 0.5) return { mid: d.mid };
  }
  return null;
}

export const neutral = (): Input => ({ ...NEUTRAL_INPUT });
