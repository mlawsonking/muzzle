/**
 * Skilled-player bots, driven only by BotObservation.
 *
 * CautiousBot: walks, crouch-walks when the hunter is anywhere near, FREEZES (crouched, silent) when it hears
 *   it close, shoots only when charged (after the shriek, at the approaching steps) or at point blank on the
 *   attack tell, and after a hit breaks line of sight through a doorway (shutting the door if there is one).
 *   Waits for the lift out of the lobby and boards when it arrives.
 * HiderBot: same navigation, but whenever the hunter comes near it goes to a hiding spot and stays there
 *   (by default the nearest; with `spot` always the same one) and never fights back except point blank.
 */
import { Rng, vmath, type Input, type Vec2 } from '../sim';
import { aimAndFire, BOT_NAV_RADIUS, doorBehind, EarAim, HunterEar, neutral, objectiveGoal, relayTour, Walker, type Goal } from './common';
import type { Bot, BotObservation } from './types';

const { dist } = vmath;
/** human reaction time to the attack tell before a shot can go off (s) */
export const REACTION = 0.35;

export interface CautiousOptions {
  /** freeze when the hunter sounds closer than this (m) */
  freezeDist?: number;
  /** crouch-walk when the hunter sounds closer than this (m) */
  sneakDist?: number;
  /** vary habits: random relay order and a random detour through a doorway on the way to each relay */
  varied?: boolean;
  /** a human-paced player: never runs, pauses 2-4 s at each doorway to listen, waits out every nearby hunter sound */
  slow?: boolean;
}

export class CautiousBot implements Bot {
  readonly name: string = 'cautious';
  protected rng: Rng;
  protected ear = new HunterEar();
  protected walker: Walker;
  protected aim: EarAim;
  protected order: string[] | null = null;
  protected lastShot = -1e9;
  protected escape: { to: Vec2; from: Vec2; until: number; door: boolean } | null = null;
  protected frozenSince = -1;
  private listenUntil = -1;
  private listenLen = 4;
  protected status = 'objective';
  protected readonly freezeDist: number;
  protected readonly sneakDist: number;
  /** where to wait for the lift (Security Checkpoint, off the lobby) */
  protected waitSpot: Vec2 = { x: 4.4, z: 20.6 };

  constructor(seed = 1, opts: CautiousOptions = {}) {
    this.rng = new Rng(seed ^ 0x2c1b3c6d);
    this.walker = new Walker(this.rng);
    this.aim = new EarAim(this.rng);
    this.freezeDist = opts.freezeDist ?? 10;
    this.sneakDist = opts.sneakDist ?? 30;
    this.varied = !!opts.varied;
    this.slow = !!opts.slow;
  }
  protected readonly varied: boolean;
  protected readonly slow: boolean;
  /** seconds between deliberate shots (slow: one aimed shot, then move; never a volley) */
  protected get shotGap(): number { return this.slow ? 4.5 : 0.7; }
  private via: { goal: string; p: Vec2 | null } | null = null;
  private doorPause: { until: number; door: string } | null = null;
  private lastDoorPaused: Record<string, number> = {};
  private thrownSeen = 0;
  private clearUntil = -1;

  state(): string { return this.status; }

  act(o: BotObservation): Input {
    const input = neutral();
    const me = o.self;
    const now = o.time;
    this.ear.update(o);
    if (!this.order) {
      this.order = relayTour(o);
      if (this.varied) for (let i = this.order.length - 1; i > 0; i--) { const j = Math.floor(this.rng.next() * (i + 1)); [this.order[i], this.order[j]] = [this.order[j]!, this.order[i]!]; }
    }
    if (me.mag === 0 && !me.reloading) input.reload = true;

    // flash showed it: whether or not we hit, get out of its line
    if (o.flash && o.flash.hunters.length) this.beginEscape(o, o.flash.hunters[0]!.pos);

    // 1. it is breathing on us (attack wind-up): shoot point blank, it interrupts the strike
    if (now - this.ear.lastBreath < 0.6 && this.ear.breathPos && me.mag > 0) {
      this.status = 'point-blank';
      if (aimAndFire(o, this.ear.breathPos, input, this.aim.ready(now) && now - this.ear.lastBreath >= REACTION, 0.3, this.aim.error(now))) { this.lastShot = now; this.beginEscape(o, this.ear.breathPos); }
      return input;
    }
    // 2. charged: shoot the approaching steps if we can hear them in the open, else break line
    if (this.ear.charged(now)) {
      const f = this.ear.last;
      const threat = f && now - f.time < 0.8 ? f.pos : this.ear.shriekPos!;
      if (f && f.direct && now - f.time < 0.8 && f.dEst < 16 && now - this.ear.lastShriek > 0.5) {
        this.status = 'fight';
        if (aimAndFire(o, threat, input, this.aim.ready(now) && now - this.lastShot > this.shotGap, 0.07, this.aim.error(now))) this.lastShot = now;
        return input;
      }
      if (!this.escape) this.beginEscape(o, threat);
    }
    // 3. breaking line of sight
    if (this.escape) {
      if (now > this.escape.until) this.escape = null;
      else {
        this.status = 'escape';
        const door = doorBehind(o, this.escape.from);
        if (door && dist(me.pos, this.escape.to) < 3) {
          // shut the door between us and it
          const err = vmath.wrapAngle(vmath.yawOf({ x: door.mid.x - me.pos.x, z: door.mid.z - me.pos.z }) - me.yaw);
          input.yawDelta = Math.max(-0.3, Math.min(0.3, err));
          if (Math.abs(err) < 0.4) input.interact = this.walker.tap();
          return input;
        }
        const d = this.walker.steer(o, this.escape.to, input);
        input.run = !this.slow && this.ear.charged(now) && me.stamina > 0.2;
        input.crouch = !input.run;
        if (d < 0.6) { input.moveZ = 0; input.crouch = true; }
        return input;
      }
    }

    const dH = this.ear.distance(now);
    const recent = now - this.ear.lastHeard;
    // 4. close: freeze, silent; shoot only if it is about to walk into us
    if (dH < this.freezeDist && recent < 4) {
      this.status = 'freeze';
      if (this.frozenSince < 0) this.frozenSince = now;
      input.crouch = true;
      const f = this.ear.last!;
      if (f.direct && f.dEst < 2.6 && now - this.ear.lastSteps < 0.5) {
        if (aimAndFire(o, f.pos, input, this.aim.ready(now) && now - this.lastShot > this.shotGap, 0.07, this.aim.error(now))) { this.lastShot = now; this.beginEscape(o, f.pos); }
      }
      return input;
    }
    if (this.frozenSince >= 0 && recent < 8 && dH < this.freezeDist + 4) { input.crouch = true; this.status = 'freeze'; return input; }
    this.frozenSince = -1;
    // slow: wait out every nearby hunter sound (crouched, still) until 10 s of quiet
    // (but not right after throwing a relay: the clunk will bring it, so get clear first)
    const thrown = o.objective.relaysThrown.length;
    if (thrown !== this.thrownSeen) { this.thrownSeen = thrown; this.clearUntil = now + 25; }
    if (this.slow && dH < 25 && recent < 10 && (now > this.clearUntil || dH < 8)) { this.status = 'wait-out'; input.crouch = true; return input; }

    // 5. objective, quietly; like a person in the dark it stops now and then to listen
    const g = this.goal(o);
    if (this.listenUntil < 0 || now > this.listenUntil + 30) this.listenUntil = now + 14 + this.rng.next() * 14;
    if (now > this.listenUntil && now < this.listenUntil + this.listenLen && g.kind !== 'board') {
      this.status = 'listen';
      input.crouch = true;
      return input;
    }
    if (now >= this.listenUntil + this.listenLen) { this.listenUntil = now + 12 + this.rng.next() * 12; this.listenLen = 4 + this.rng.next() * 5; }
    // slow: stop 2-4 s at each doorway to listen, as a person would
    if (this.slow && g.kind !== 'board') {
      if (this.doorPause && now < this.doorPause.until) { this.status = 'listen'; input.crouch = true; return input; }
      for (const d of o.level.def.doorways) {
        if (dist(d.at, me.pos) > 1.0 || now - (this.lastDoorPaused[d.id] ?? -1e9) < 20) continue;
        this.lastDoorPaused[d.id] = now;
        this.doorPause = { until: now + 2 + this.rng.next() * 2, door: d.id };
        this.status = 'listen'; input.crouch = true;
        return input;
      }
    }
    const sneak = (dH < this.sneakDist && recent < 20) || (g.kind === 'wait');
    input.crouch = sneak;
    this.status = sneak ? 'sneak' : 'objective';
    // varied: a random detour through a doorway on the way to each relay
    if (this.varied && g.kind === 'relay') {
      if (!this.via || this.via.goal !== g.id) {
        const direct = dist(me.pos, g.stand);
        const cands = o.level.def.doorways.filter((d) => !d.door?.locked && dist(me.pos, d.at) + dist(d.at, g.stand) < direct * 1.15 + 4 && dist(me.pos, d.at) > 4);
        this.via = { goal: g.id, p: cands.length ? { ...cands[Math.floor(this.rng.next() * cands.length)]!.at } : null };
        this.walker.reset();
      }
      if (this.via.p) {
        if (dist(me.pos, this.via.p) < 1.2) { this.via.p = null; this.walker.reset(); }
        else { this.walker.steer(o, this.via.p, input); return input; }
      }
    }
    const out = this.doGoal(o, g, input);
    if (this.slow) out.run = false;
    return out;
  }

  protected goal(o: BotObservation): Goal { return objectiveGoal(o, this.order!, this.waitSpot); }

  protected doGoal(o: BotObservation, g: Goal, input: Input): Input {
    const me = o.self;
    const d = dist(me.pos, g.stand);
    if ((g.kind === 'relay' || g.kind === 'panel') && d < 0.45) { input.crouch = false; this.walker.operate(o, g, input); return input; }
    if (g.kind === 'wait' && d < 0.6) { input.crouch = true; return input; }
    this.walker.steer(o, g.stand, input);
    if (g.kind === 'board') { const near = this.ear.distance(o.time) < 20 && o.time - this.ear.lastHeard < 10; input.crouch = near; input.run = !near && me.stamina > 0.2 && o.time - this.ear.lastHeard > 20; }
    return input;
  }

  /** Pick a spot ~6-10 m away from the threat, preferably out of its line of sight, through a doorway. */
  protected beginEscape(o: BotObservation, from: Vec2): void {
    const me = o.self;
    const nav = o.level.nav(BOT_NAV_RADIUS);
    let best: Vec2 | null = null, bestS = -Infinity;
    const a0 = this.rng.next() * Math.PI * 2;
    for (let i = 0; i < 12; i++) {
      const a = a0 + (i / 12) * Math.PI * 2;
      const r = 5 + this.rng.next() * 5;
      const k = nav.snap({ x: me.pos.x + Math.cos(a) * r, z: me.pos.z + Math.sin(a) * r }, 1);
      if (k < 0) continue;
      const q = nav.center(k);
      const path = nav.findPath(me.pos, q);
      if (!path) continue;
      let L = 0, at = me.pos;
      for (const p of path) { L += dist(at, p); at = p; }
      if (L > 14) continue;
      const hidden = !o.level.collision.lineOfSight(q, from);
      // do not run past it
      const toQ = vmath.norm({ x: q.x - me.pos.x, z: q.z - me.pos.z }), toT = vmath.norm({ x: from.x - me.pos.x, z: from.z - me.pos.z });
      const s = (hidden ? 15 : 0) + dist(q, from) - 8 * Math.max(0, toQ.x * toT.x + toQ.z * toT.z) - 0.2 * L;
      if (s > bestS) { bestS = s; best = q; }
    }
    if (best) { this.escape = { to: best, from: { ...from }, until: o.time + 9, door: false }; this.walker.reset(); }
  }
}

export interface HiderOptions { spot?: string; hideFor?: number; /** hide in a random one of the three nearest spots each time instead of the nearest */ rotate?: boolean }

export class HiderBot extends CautiousBot {
  override readonly name: string = 'hider';
  private hideUntil = -1;
  private spot: Vec2 | null = null;
  constructor(seed = 1, private readonly hopts: HiderOptions = {}) { super(seed); }

  override act(o: BotObservation): Input {
    const input = neutral();
    const me = o.self;
    const now = o.time;
    this.ear.update(o);
    if (!this.order) this.order = relayTour(o);
    if (me.mag === 0 && !me.reloading) input.reload = true;
    if (now - this.ear.lastBreath < 0.6 && this.ear.breathPos && me.mag > 0) {
      this.status = 'point-blank';
      if (aimAndFire(o, this.ear.breathPos, input, this.aim.ready(now) && now - this.ear.lastBreath >= REACTION, 0.3, this.aim.error(now))) this.lastShot = now;
      this.hideUntil = -1; this.spot = null;
      return input;
    }
    const dH = this.ear.distance(now);
    if (dH < 16 && now - this.ear.lastHeard < 3) {
      if (!this.spot) this.spot = this.pickSpot(o);
      this.hideUntil = now + (this.hopts.hideFor ?? 25);
    }
    if (this.spot && now < this.hideUntil) {
      const d = dist(me.pos, this.spot);
      // its spot is too far to reach: it freezes where it is instead
      if (d > 45) { this.status = 'freeze'; input.crouch = true; return input; }
      this.status = d < 0.5 ? 'hiding' : 'to-hide';
      if (d < 0.5) { input.crouch = true; return input; }
      this.walker.steer(o, this.spot, input);
      input.crouch = dH < 6;
      return input;
    }
    this.spot = null;
    const g = this.goal(o);
    this.status = 'objective';
    return this.doGoal(o, g, input);
  }

  private pickSpot(o: BotObservation): Vec2 {
    const spots = o.level.def.hidingSpots;
    const nav = o.level.nav(BOT_NAV_RADIUS);
    const near = [...spots].sort((a, b) => dist(a.pos, o.self.pos) - dist(b.pos, o.self.pos));
    // rotate: a random one of the three nearest each time; default: always the nearest (the same places every night)
    const pick = this.hopts.spot ? spots.find((s) => s.id === this.hopts.spot) : this.hopts.rotate ? near[Math.floor(this.rng.next() * Math.min(3, near.length))] : near[0];
    const p = pick ? pick.pos : o.self.pos;
    const k = nav.snap(p, 1.5);
    return k >= 0 ? nav.center(k) : p;
  }
}
