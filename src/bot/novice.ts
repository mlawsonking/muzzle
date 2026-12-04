/**
 * First-time-player bots, driven only by BotObservation (fairness rule: no World access).
 *
 * They model a human on their first few nights, not a skilled one:
 *  - they do not know the map: they explore room by room, choosing a doorway of the room they are in
 *    (preferring rooms they have not been in yet, sometimes going back), with no path knowledge beyond the
 *    room they stand in; they drift and bump along walls; they stop now and then, unsure;
 *  - a relay is found when they stumble near it (its red light in the same room / in line of sight within
 *    12 m, its tick within ~15 m); once the power is on they head back to the lift lobby where they started;
 *  - they walk, never crouch, never hide.
 *
 * NoviceBot ('novice'): fires a shot every 3-6 s to see (sometimes two in quick succession), turns to every
 *   hunter sound and fires at it, panics (runs 2-4 s in a random direction, firing) when the hunter sounds
 *   within 10 m, reloads when empty.
 * NoviceBot quiet ('novice-quiet'): has understood "be quiet": fires only every 12-20 s, stops and stands
 *   still while it hears the hunter within 15 m, fires once if it hears the shriek, then walks away through
 *   the nearest doorway.
 */
import { Rng, vmath, type DoorwayDef, type Input, type Vec2 } from '../sim';
import { aimAndFire, EarAim, HunterEar, MAX_TURN, neutral, objectiveGoal, Walker } from './common';
import type { Bot, BotObservation } from './types';

const { dist, wrapAngle } = vmath;

export interface NoviceOptions { quiet?: boolean }
interface DoorTarget { door: DoorwayDef; to: string; through: Vec2; stage: 0 | 1 }

/** a relay is noticed (red LED in line of sight, or its tick) within this range */
export const NOVICE_NOTICE_RANGE = 12;

export class NoviceBot implements Bot {
  readonly name: string;
  private rng: Rng;
  private ear = new HunterEar();
  private walker: Walker;
  private aim: EarAim;
  private readonly quiet: boolean;
  private status = 'explore';

  // exploration
  private room: string | null = null;
  private prevRoom: string | null = null;
  private visited = new Set<string>();
  private target: DoorTarget | null = null;
  private pauseUntil = -1;
  private nextPauseAt = 0;
  private wobblePhase = 0;
  private targetSince = 0;

  // shooting
  private nextSeeShot = 0;
  private doubleAt = -1;
  private lastShot = -1e9;
  private lastReactSound = -1e9;
  private reactTo: { pos: Vec2; until: number } | null = null;

  // panic / freeze
  private panic: { yaw: number; until: number } | null = null;
  private panicCooldown = 0;
  private freezeSince = -1;
  private leaveAway: DoorTarget | null = null;
  private shriekAnswered = -1e9;

  constructor(seed = 1, opts: NoviceOptions = {}) {
    this.quiet = !!opts.quiet;
    this.name = this.quiet ? 'novice-quiet' : 'novice';
    this.rng = new Rng(seed ^ (this.quiet ? 0x3a8f05c5 : 0x51ed270b));
    this.walker = new Walker(this.rng);
    this.aim = new EarAim(this.rng, 0.18, 0.4);
    this.wobblePhase = this.rng.next() * Math.PI * 2;
  }
  state(): string { return this.status; }

  act(o: BotObservation): Input {
    const input = neutral();
    const me = o.self;
    const now = o.time;
    this.ear.update(o);
    if (this.nextSeeShot === 0) this.nextSeeShot = now + this.gap();
    if (me.roomId && me.roomId !== this.room) { this.prevRoom = this.room; this.room = me.roomId; this.visited.add(me.roomId); }
    if (me.mag === 0 && !me.reloading) input.reload = true;
    input.pitchDelta = -me.pitch * 0.2;

    return this.quiet ? this.actQuiet(o, input) : this.actLoud(o, input);
  }

  // ------------------------------------------------------------------ novice
  private actLoud(o: BotObservation, input: Input): Input {
    const me = o.self;
    const now = o.time;
    const f = this.ear.last;
    const fresh = f && now - f.time < 0.3;
    // panic: it sounds close
    if (!this.panic && now > this.panicCooldown && fresh && this.ear.distance(now) < 10) {
      this.panic = { yaw: this.rng.next() * Math.PI * 2 - Math.PI, until: now + 2 + this.rng.next() * 2 };
      this.walker.reset();
    }
    if (this.panic) {
      if (now > this.panic.until) { this.panic = null; this.panicCooldown = now + 3; this.target = null; }
      else {
        this.status = 'panic';
        // run, firing back over the shoulder now and then at whatever it heard, else ahead into the dark
        const err = wrapAngle(this.panic.yaw - me.yaw);
        input.yawDelta = Math.max(-MAX_TURN, Math.min(MAX_TURN, err));
        input.moveZ = 1;
        input.run = me.stamina > 0.05;
        if (me.canFire && now - this.lastShot > 0.7 && Math.abs(err) < 0.3) { input.fire = true; this.lastShot = now; }
        return input;
      }
    }
    // a hunter sound: turn toward it and shoot at it
    if (fresh && f!.time > this.lastReactSound && f!.dEst < 30) {
      this.lastReactSound = f!.time;
      this.reactTo = { pos: f!.pos, until: now + 1.5 };
    }
    if (this.reactTo && now < this.reactTo.until && me.mag > 0) {
      this.status = 'react-fire';
      if (aimAndFire(o, this.reactTo.pos, input, this.aim.ready(now) && now - this.lastShot > 0.7, 0.12, this.aim.error(now))) {
        this.lastShot = now; this.reactTo = null; this.nextSeeShot = now + this.gap();
      }
      return input;
    }
    // shots to see
    if (this.seeShot(o, input)) return input;
    return this.explore(o, input);
  }

  // ------------------------------------------------------------------ novice-quiet
  private actQuiet(o: BotObservation, input: Input): Input {
    const me = o.self;
    const now = o.time;
    // the shriek: one shot toward it, then walk away through the nearest doorway
    if (now - this.ear.lastShriek < 3 && this.ear.lastShriek > this.shriekAnswered) {
      const p = this.ear.shriekPos!;
      this.status = 'shriek-fire';
      if (me.mag > 0 && aimAndFire(o, p, input, this.aim.ready(now) && now - this.ear.lastShriek > 0.4, 0.15, this.aim.error(now))) {
        this.lastShot = now; this.shriekAnswered = this.ear.lastShriek;
        this.leaveAway = this.nearestDoor(o, p);
        this.freezeSince = -1;
        this.walker.reset();
      }
      if (me.mag === 0) { this.shriekAnswered = this.ear.lastShriek; this.leaveAway = this.nearestDoor(o, p); }
      return input;
    }
    if (this.leaveAway) {
      this.status = 'walk-away';
      if (this.followDoor(o, this.leaveAway, input)) this.leaveAway = null;
      return input;
    }
    // it sounds within 15 m: stand still until it has been quiet a while
    const recent = now - this.ear.lastHeard;
    if (this.ear.distance(now) < 15 && recent < 6) {
      if (this.freezeSince < 0) this.freezeSince = now;
      // it does not fire the moment it moves again: the next shot to see is a full gap after this scare
      this.nextSeeShot = Math.max(this.nextSeeShot, now + 12);
      this.status = 'stand-still';
      return input;
    }
    this.freezeSince = -1;
    if (this.seeShot(o, input)) return input;
    return this.explore(o, input);
  }

  // ------------------------------------------------------------------ shared
  private gap(): number { return this.quiet ? 12 + this.rng.next() * 8 : 3 + this.rng.next() * 3; }

  /** a shot ahead into the dark, to see */
  private seeShot(o: BotObservation, input: Input): boolean {
    const me = o.self;
    const now = o.time;
    if (this.doubleAt > 0 && now >= this.doubleAt) {
      if (me.canFire) { input.fire = true; this.lastShot = now; this.doubleAt = -1; this.status = 'see-shot'; return true; }
      if (me.mag === 0) this.doubleAt = -1;
    }
    if (now >= this.nextSeeShot && me.canFire) {
      input.fire = true;
      this.lastShot = now;
      this.status = 'see-shot';
      this.nextSeeShot = now + this.gap();
      if (!this.quiet && this.rng.next() < 0.3) this.doubleAt = now + 0.5 + this.rng.next() * 0.4;
      return true;
    }
    return false;
  }

  private explore(o: BotObservation, input: Input): Input {
    const me = o.self;
    const now = o.time;
    // power on: back to the lift where it started (it remembers that much)
    if (o.objective.relaysThrown.length >= o.objective.relaysTotal) return this.toLift(o, input);
    // a relay it has noticed: go and throw it
    const relay = this.noticedRelay(o);
    if (relay) {
      const g = objectiveGoal(o, [relay]);
      if (g.kind === 'relay') {
        const d = dist(me.pos, g.stand);
        this.status = 'relay';
        if (d < 0.45) { this.walker.operate(o, g, input); return input; }
        this.walker.steer(o, g.stand, input);
        return input;
      }
    }
    // unsure: it stops now and then to look and listen
    if (this.nextPauseAt === 0) this.nextPauseAt = now + 8 + this.rng.next() * 12;
    if (now >= this.nextPauseAt) { this.pauseUntil = now + 1 + this.rng.next() * 2.5; this.nextPauseAt = now + 10 + this.rng.next() * 15; }
    if (now < this.pauseUntil) { this.status = 'pause'; input.yawDelta = Math.sin(now * 2) * 0.03; return input; }
    this.status = 'explore';
    if (!this.target || now - this.targetSince > 40) { this.target = this.pickDoor(o); this.targetSince = now; this.walker.reset(); }
    if (!this.target) { input.moveZ = 1; input.yawDelta = 0.05; return input; }
    if (this.followDoor(o, this.target, input)) this.target = null;
    // it does not walk straight lines in the dark: it drifts and slides along walls
    input.moveX += Math.sin(now * 0.9 + this.wobblePhase) * 0.45;
    return input;
  }

  /** walk to a doorway, then a little way through it. true when through. */
  private followDoor(o: BotObservation, t: DoorTarget, input: Input): boolean {
    const me = o.self;
    const goal = t.stage === 0 ? t.door.at : t.through;
    const d = this.walker.steer(o, goal, input);
    if (t.stage === 0) { if (d < 0.7) { t.stage = 1; this.walker.reset(); } return false; }
    return d < 0.6 || (me.roomId === t.to && dist(me.pos, t.door.at) > 1.2);
  }

  private doorwaysOf(o: BotObservation, room: string | null): DoorwayDef[] {
    if (!room) return [];
    return o.level.def.doorways.filter((d) => (d.a === room || d.b === room) && !d.door?.locked);
  }

  private throughPoint(o: BotObservation, d: DoorwayDef, from: string): Vec2 {
    const other = d.a === from ? d.b : d.a;
    const r = o.level.def.rooms.find((x) => x.id === other)!.rect;
    const c = { x: (r.x0 + r.x1) / 2, z: (r.z0 + r.z1) / 2 };
    const n = d.normalAxis === 'x' ? { x: Math.sign(c.x - d.at.x) || 1, z: 0 } : { x: 0, z: Math.sign(c.z - d.at.z) || 1 };
    const p = { x: d.at.x + n.x * 1.6, z: d.at.z + n.z * 1.6 };
    const nav = o.level.nav(0.34);
    const k = nav.snap(p, 1.5);
    return k >= 0 ? nav.center(k) : p;
  }

  /** a doorway of this room: new rooms preferred, going back possible */
  private pickDoor(o: BotObservation): DoorTarget | null {
    const room = this.room;
    const ds = this.doorwaysOf(o, room);
    if (!ds.length || !room) return null;
    const w = ds.map((d) => {
      const other = d.a === room ? d.b : d.a;
      let x = this.visited.has(other) ? 1 : 3;
      if (other === this.prevRoom) x = 0.35;
      return x;
    });
    let s = w.reduce((a, b) => a + b, 0) * this.rng.next();
    let pick = ds[0]!;
    for (let i = 0; i < ds.length; i++) { s -= w[i]!; if (s <= 0) { pick = ds[i]!; break; } }
    return { door: pick, to: pick.a === room ? pick.b : pick.a, through: this.throughPoint(o, pick, room), stage: 0 };
  }

  /** the doorway of this room nearest to it, preferring one not toward `away` */
  private nearestDoor(o: BotObservation, away: Vec2): DoorTarget | null {
    const room = this.room;
    const ds = this.doorwaysOf(o, room);
    if (!ds.length || !room) return null;
    const me = o.self.pos;
    const toT = vmath.norm({ x: away.x - me.x, z: away.z - me.z });
    let best: DoorwayDef | null = null, bs = Infinity;
    for (const d of ds) {
      const to = vmath.norm({ x: d.at.x - me.x, z: d.at.z - me.z });
      const s = dist(d.at, me) + 8 * Math.max(0, to.x * toT.x + to.z * toT.z);
      if (s < bs) { bs = s; best = d; }
    }
    return best ? { door: best, to: best.a === room ? best.b : best.a, through: this.throughPoint(o, best, room), stage: 0 } : null;
  }

  private noticedRelay(o: BotObservation): string | null {
    const me = o.self;
    let best: string | null = null, bd = Infinity;
    for (const r of o.level.def.relays) {
      if (o.objective.relaysThrown.includes(r.id)) continue;
      const d = dist(r.pos, me.pos);
      const seen = r.roomId === me.roomId || (d < NOVICE_NOTICE_RANGE && o.level.collision.lineOfSight(me.pos, r.pos));
      if (seen && d < bd) { bd = d; best = r.id; }
    }
    return best;
  }

  private toLift(o: BotObservation, input: Input): Input {
    const me = o.self;
    const g = objectiveGoal(o, []);
    const d = dist(me.pos, g.stand);
    this.status = g.kind === 'wait' ? 'wait-lift' : 'lift';
    if ((g.kind === 'panel') && d < 0.45) { this.walker.operate(o, g, input); return input; }
    if (g.kind === 'wait') {
      // it waits by the panel, standing
      const lobbyWait = o.level.def.lift.panelPos;
      if (dist(me.pos, lobbyWait) < 2.5) return input;
      this.walker.steer(o, lobbyWait, input);
      return input;
    }
    this.walker.steer(o, g.stand, input);
    return input;
  }
}

