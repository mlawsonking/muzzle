/** Headless bot players. They drive the sim only through Input, from a BotObservation. */
import { NEUTRAL_INPUT, Rng, vmath, type Input, type Vec2 } from '../sim';
import type { Bot, BotObservation } from './types';

const { dist, wrapAngle, yawOf, forwardOf } = vmath;
const BOT_NAV_RADIUS = 0.34;
const MAX_TURN = 0.25; // rad per tick

/** Wanders randomly, fires, reloads and pokes interact. Used for robustness tests. */
export class RandomWalkBot implements Bot {
  readonly name = 'random';
  private rng: Rng;
  private cur: Input = { ...NEUTRAL_INPUT };
  private hold = 0;
  constructor(seed = 1) { this.rng = new Rng(seed ^ 0x5bd1e995); }
  act(_obs: BotObservation): Input {
    if (--this.hold <= 0) {
      const r = this.rng;
      this.hold = 10 + r.int(90);
      this.cur = {
        moveX: r.next() < 0.3 ? r.range(-1, 1) : 0,
        moveZ: r.next() < 0.8 ? r.range(-0.3, 1) : 0,
        yawDelta: r.range(-0.06, 0.06),
        pitchDelta: r.range(-0.01, 0.01),
        run: r.next() < 0.35,
        crouch: r.next() < 0.15,
        fire: false, reload: false, interact: false,
      };
    }
    const r = this.rng;
    return { ...this.cur, fire: r.next() < 0.03, reload: r.next() < 0.005, interact: r.next() < 0.05 };
  }
}

type Goal = { kind: 'relay'; id: string; stand: Vec2; face: Vec2 } | { kind: 'panel'; stand: Vec2; face: Vec2 } | { kind: 'wait'; stand: Vec2 } | { kind: 'board'; stand: Vec2 };

/**
 * Throws the relays (nearest first), calls the lift, waits, boards. Walks (runs when the
 * hunter has not been heard recently), opens doors in its way, and shoots at the hunter when
 * it hears it directly within 8 m or saw it in its last muzzle flash.
 */
export class ObjectiveBot implements Bot {
  readonly name = 'objective';
  private rng: Rng;
  private path: Vec2[] | null = null;
  private pathGoal: Vec2 | null = null;
  private lastHunterHeard = -999;
  private threat: { pos: Vec2; time: number; seen: boolean } | null = null;
  private lastShot = -999;
  private fleeUntil = -999;
  private interactToggle = false;
  private stuckPos: Vec2 = { x: 0, z: 0 };
  private stuckTime = 0;
  private jiggle = 0;
  private jiggleDir = 1;
  private relayOrder: string[] | null = null;
  constructor(seed = 1, private readonly opts: { allowRun?: boolean } = {}) { this.rng = new Rng(seed ^ 0x27d4eb2d); }

  private goal(o: BotObservation): Goal {
    const def = o.level.def;
    if (!this.relayOrder) {
      // greedy nearest-neighbour tour from the spawn
      const left = def.relays.map((r) => r.id);
      const order: string[] = [];
      let at = o.self.pos;
      while (left.length) {
        left.sort((a, b) => dist(at, def.relays.find((r) => r.id === a)!.pos) - dist(at, def.relays.find((r) => r.id === b)!.pos));
        const id = left.shift()!;
        order.push(id);
        at = def.relays.find((r) => r.id === id)!.pos;
      }
      this.relayOrder = order;
    }
    for (const id of this.relayOrder) {
      if (o.objective.relaysThrown.includes(id)) continue;
      const r = def.relays.find((x) => x.id === id)!;
      const f = forwardOf(r.facingYaw);
      return { kind: 'relay', id, stand: { x: r.pos.x + f.x * 0.8, z: r.pos.z + f.z * 0.8 }, face: r.pos };
    }
    const lobby = o.level.rooms.find((r) => r.id === def.lift.lobbyRoomId)!.rect;
    const car = o.level.rooms.find((r) => r.id === def.lift.carRoomId)!.rect;
    const carC = { x: (car.x0 + car.x1) / 2, z: (car.z0 + car.z1) / 2 };
    if (o.objective.lift === 'ready') {
      const pp = def.lift.panelPos;
      const inward = { x: Math.sign((lobby.x0 + lobby.x1) / 2 - pp.x) * 0.8, z: 0 };
      return { kind: 'panel', stand: { x: pp.x + inward.x, z: pp.z }, face: pp };
    }
    if (o.objective.lift === 'moving') return { kind: 'wait', stand: { x: lobby.x1 - 1.2, z: lobby.z1 - 1.2 } };
    return { kind: 'board', stand: carC };
  }

  act(o: BotObservation): Input {
    const input: Input = { ...NEUTRAL_INPUT };
    const me = o.self;
    // ---- perception
    for (const s of o.heard) {
      if (s.event.source !== 'hunter') continue;
      this.lastHunterHeard = o.time;
      if (s.direct && s.pathLength < 8) this.threat = { pos: { x: s.apparentPos.x, z: s.apparentPos.z }, time: o.time, seen: false };
    }
    if (o.flash) {
      // the flash showed where it is; having fired, break contact instead of trading shots
      const h = o.flash.hunters.sort((a, b) => a.distance - b.distance)[0];
      this.threat = null;
      if (h) { this.fleeUntil = o.time + 6; }
    }
    if (this.threat && o.time - this.threat.time > 0.6) this.threat = null;

    // ---- combat
    if (this.threat && o.time > this.fleeUntil - 4.5) {
      const want = yawOf({ x: this.threat.pos.x - me.pos.x, z: this.threat.pos.z - me.pos.z });
      const err = wrapAngle(want - me.yaw);
      input.yawDelta = Math.max(-0.5, Math.min(0.5, err));
      const d = dist(this.threat.pos, me.pos);
      input.pitchDelta = Math.atan2(1.3 - me.eyeHeight, d) - me.pitch;
      if (Math.abs(err) < 0.06 && me.canFire && o.time - this.lastShot > 0.45) {
        input.fire = true;
        this.lastShot = o.time;
      }
      if (me.mag === 0 && !me.reloading) input.reload = true;
      return input;
    }
    if (!me.reloading && (me.mag === 0 || (me.mag < 6 && o.time - this.lastHunterHeard > 4))) input.reload = true;
    input.pitchDelta = -me.pitch * 0.2;

    // ---- objective navigation
    const g = this.goal(o);
    const target = g.stand;
    const dGoal = dist(me.pos, target);
    if ((g.kind === 'relay' || g.kind === 'panel') && dGoal < 0.45) {
      const want = yawOf({ x: g.face.x - me.pos.x, z: g.face.z - me.pos.z });
      const err = wrapAngle(want - me.yaw);
      input.yawDelta = Math.max(-MAX_TURN, Math.min(MAX_TURN, err));
      if (Math.abs(err) < 0.2) {
        if (g.kind === 'relay') {
          // need a rising edge first, then hold
          if (me.interact.kind === 'relay' && me.interact.progress > 0) input.interact = true;
          else { this.interactToggle = !this.interactToggle; input.interact = this.interactToggle; }
        } else { this.interactToggle = !this.interactToggle; input.interact = this.interactToggle; }
      }
      return input;
    }
    if (g.kind === 'wait' && dGoal < 0.6) {
      input.crouch = true;
      return input;
    }

    // stuck handling
    if (dist(me.pos, this.stuckPos) > 0.4) { this.stuckPos = { ...me.pos }; this.stuckTime = o.time; }
    if (o.time - this.stuckTime > 2.5) { this.path = null; this.jiggle = 30; this.jiggleDir = this.rng.next() < 0.5 ? -1 : 1; this.stuckTime = o.time; }

    if (!this.path || !this.pathGoal || dist(this.pathGoal, target) > 0.3) {
      this.path = o.level.nav(BOT_NAV_RADIUS).findPath(me.pos, target) ?? [target];
      this.pathGoal = { ...target };
    }
    while (this.path.length > 1 && dist(me.pos, this.path[0]!) < 0.3) this.path.shift();
    const wp = this.path[0] ?? target;

    // doors: open a closed door that is in the way
    const dir = vmath.norm({ x: wp.x - me.pos.x, z: wp.z - me.pos.z });
    for (const d of o.nearbyDoors) {
      if (d.open || d.locked) continue;
      const to = { x: d.mid.x - me.pos.x, z: d.mid.z - me.pos.z };
      const dd = Math.hypot(to.x, to.z);
      if (dd < 1.4 && (to.x * dir.x + to.z * dir.z) / Math.max(dd, 1e-6) > 0.2) {
        const want = yawOf(to);
        const err = wrapAngle(want - me.yaw);
        input.yawDelta = Math.max(-MAX_TURN, Math.min(MAX_TURN, err));
        if (Math.abs(err) < 0.5) { this.interactToggle = !this.interactToggle; input.interact = this.interactToggle; }
        return input;
      }
    }

    const want = yawOf(dir);
    const err = wrapAngle(want - me.yaw);
    input.yawDelta = Math.max(-MAX_TURN, Math.min(MAX_TURN, err));
    input.moveZ = Math.abs(err) < 0.7 ? 1 : 0.2;
    if (this.jiggle > 0) { this.jiggle--; input.moveX = this.jiggleDir; }
    const allowRun = this.opts.allowRun ?? true;
    input.run = allowRun && (o.time < this.fleeUntil || o.time - this.lastHunterHeard > 10) && me.stamina > 0.25 && g.kind !== 'wait';
    return input;
  }
}

export function makeBot(name: string, seed: number): Bot {
  if (name === 'random') return new RandomWalkBot(seed);
  if (name === 'objective') return new ObjectiveBot(seed);
  if (name === 'objective-walk') return new ObjectiveBot(seed, { allowRun: false });
  throw new Error(`unknown bot ${name} (random | objective | objective-walk)`);
}
