/**
 * TutorialBrain: the scripted hunter of the Descent (src/sim/descent/director.ts drives it).
 *
 * It is NOT the Auditor and none of the Auditor's rules, memory or fairness invariants apply to it: it is a puppet
 * that carries out one order at a time from the director, deterministically, with the same body, the same sounds
 * and the same presentation hints (posture, headYaw, stepDb) the Auditor writes, so the renderer and the audio
 * engine (the constant presence, which falls silent when it stands still or listens) treat it exactly the same.
 * Being scripted, it may read the player's position (charge / pursue). It learns nothing: serialize() is null.
 *
 * It records what it hears (`heard`) and what hit it (`hits`), so the director can react to the player.
 */
import { DT } from '../constants';
import { dist, norm, wrapAngle, yawOf } from '../math';
import type { HunterBrain, HunterContext, HunterMode, HunterPosture, HunterState, JsonValue, PerceivedSound, ShotInfo, Vec2 } from '../types';

export type TutorialOrder =
  /** asleep: dormant, still, silent (presence never sounds) */
  | { kind: 'idle' }
  /** standing still (the presence falls silent): face a point, in a posture; optional clicks */
  | { kind: 'hold'; face?: Vec2 | null; posture: HunterPosture; clickEvery?: number; /** shifts its weight: a slow sway of this many metres along x, so the presence keeps sounding */ sway?: number }
  /** walk a path (waypoints, each joined by the nav grid); `arriveBy` (sim time) paces it to arrive then */
  | { kind: 'walk'; to: Vec2[]; speed: number; stepDb: number; posture: HunterPosture; mode?: HunterMode; clickEvery?: number; arriveBy?: number; then?: 'hold' | 'idle'; face?: Vec2 | null }
  /** shriek, wind up (still, swaying), then run at the player; attack on touch */
  | { kind: 'charge'; speed: number; windup: number; strike: boolean }
  /** walk/trot at the player (it has them); attack on touch */
  | { kind: 'pursue'; speed: number; strike: boolean };

export interface HeardEvent { time: number; kind: string; pos: Vec2; perceived: number; direct: boolean }

/** stagger lengths by hit within a chain (s): the third hit makes it commit (no stagger) */
export const TUTORIAL_STAGGER = [2.4, 1.0] as const;

export class TutorialBrain implements HunterBrain {
  readonly name = 'tutorial';
  order: TutorialOrder = { kind: 'idle' };
  /** sim time the current order started */
  orderAt = 0;
  /** true once a walk reached its last waypoint */
  arrived = false;
  /** player sounds heard (most recent last; capped) */
  heard: HeardEvent[] = [];
  hits = 0;
  lastHitAt = -1e9;
  staggerUntil = -1e9;
  /** committed: further hits do not stop it */
  committed = false;
  /** sim time of the last strike (attack wind-up completed) */
  struckAt = -1e9;
  /** whether hits stagger it at all under the current order (the director sets it) */
  staggerable = true;
  /** length of the first stagger (s); the second is TUTORIAL_STAGGER[1] */
  staggerTime: number = TUTORIAL_STAGGER[0];
  private path: Vec2[] = [];
  private pathFor: TutorialOrder | null = null;
  private nextClick = 0;
  private windupUntil = -1;
  private attackUntil = -1;
  private pendingShriek = false;
  private pendingClick = false;
  private head = 0;
  private now = 0;
  private replanAt = 0;
  private anchor: Vec2 | null = null;

  /** give a new order (takes effect on the hunter's next step) */
  command(o: TutorialOrder, now: number): void {
    this.order = o;
    this.orderAt = now;
    this.arrived = false;
    this.path = [];
    this.pathFor = null;
    this.windupUntil = -1;
    this.attackUntil = -1;
    this.replanAt = 0;
    this.anchor = null;
    this.nextClick = now + (('clickEvery' in o && o.clickEvery) ? Math.min(1.2, o.clickEvery) : 1e9);
    if (o.kind === 'charge') this.pendingShriek = true;
  }
  shriek(): void { this.pendingShriek = true; }
  click(): void { this.pendingClick = true; }
  /** the player sounds it has heard since `t` */
  heardSince(t: number): HeardEvent[] { return this.heard.filter((h) => h.time > t); }

  onSound(p: PerceivedSound, ctx: HunterContext): void {
    if (p.event.source !== 'player') return;
    this.heard.push({ time: ctx.time, kind: p.event.kind, pos: { x: p.apparentPos.x, z: p.apparentPos.z }, perceived: p.perceivedLoudness, direct: p.direct });
    if (this.heard.length > 64) this.heard.splice(0, this.heard.length - 64);
  }

  onShotHit(shot: ShotInfo, ctx: HunterContext): void {
    const h = ctx.hunter;
    const now = ctx.time;
    this.hits++;
    this.lastHitAt = now;
    if (!this.staggerable || this.committed) { ctx.cue?.('flinch'); return; }
    // standing and firing: the third hit (the director resets the count per beat) makes it commit and push through
    if (this.hits >= 3) {
      this.committed = true;
      this.pendingShriek = true;
      this.staggerUntil = -1e9;
      ctx.cue?.('commit');
      return;
    }
    this.staggerUntil = now + (this.hits === 1 ? this.staggerTime : TUTORIAL_STAGGER[this.hits - 1]!);
    this.attackUntil = -1;
    h.staggerDir = norm({ x: shot.dir.x, z: shot.dir.z });
  }

  /** the director counts a near miss as a hit (beat 5's lesson is "shoot it"); same effect as being hit */
  forceHit(shot: ShotInfo, now: number, h: HunterState): void {
    const ctxLike = { hunter: h, time: now } as unknown as HunterContext;
    this.onShotHit(shot, ctxLike);
  }

  step(ctx: HunterContext, dt: number): void {
    const h = ctx.hunter;
    const now = (this.now = ctx.time);
    const o = this.order;
    let posture: HunterPosture = 'upright';
    let stepDb = 0;
    let mode: HunterMode = h.mode;
    let face: Vec2 | null = null;

    if (this.pendingShriek) { this.pendingShriek = false; ctx.vocalize('hunter-shriek'); ctx.cue?.('charge-windup'); if (o.kind === 'charge' && this.windupUntil < 0) this.windupUntil = now + o.windup; }
    if (this.pendingClick) { this.pendingClick = false; ctx.vocalize('hunter-click'); }

    if (now < this.staggerUntil) {
      // recoiling from a hit: heavy, slow, pushed along the bullet's path
      mode = 'staggered';
      posture = 'recoil';
      const sd = h.staggerDir ?? { x: 0, z: 0 };
      ctx.moveToward({ x: h.pos.x + sd.x, z: h.pos.z + sd.z }, 0.8);
      this.finish(ctx, mode, posture, 0, null);
      return;
    }
    h.staggerDir = null;

    // attack wind-up in progress (touch while charging / pursuing)
    if (this.attackUntil > 0) {
      mode = 'attack';
      posture = 'windup';
      face = ctx.world.player.pos;
      if (now >= this.attackUntil) {
        this.attackUntil = -1;
        this.struckAt = now;
        ctx.strike();
      }
      this.finish(ctx, mode, posture, 0, face);
      return;
    }

    switch (o.kind) {
      case 'idle':
        mode = 'dormant'; posture = 'listening';
        break;
      case 'hold':
        mode = o.posture === 'listening' ? 'search' : 'roam';
        posture = o.posture;
        face = o.face ?? null;
        if (!this.anchor || this.pathFor !== o) { this.anchor = { ...h.pos }; this.pathFor = o; }
        if (o.sway) ctx.moveToward({ x: this.anchor.x + o.sway * Math.sin((now - this.orderAt) * 1.3), z: this.anchor.z }, 0.35);
        this.clicks(ctx, o.clickEvery);
        break;
      case 'walk': {
        mode = o.mode ?? 'roam';
        posture = o.posture;
        stepDb = o.stepDb;
        if (this.pathFor !== o) this.plan(ctx, o.to);
        const left = this.pathLength(h.pos);
        let speed = o.speed;
        if (o.arriveBy !== undefined) speed = Math.max(0.6, Math.min(o.speed, left / Math.max(0.25, o.arriveBy - now)));
        if (!this.follow(ctx, speed)) {
          this.arrived = true;
          if (o.then === 'idle') mode = 'dormant';
          posture = o.then === 'idle' ? 'listening' : posture === 'lunge' ? 'upright' : posture;
          face = o.face ?? null;
        } else this.clicks(ctx, o.clickEvery);
        break;
      }
      case 'charge': {
        face = ctx.world.player.pos;
        if (this.windupUntil < 0) this.windupUntil = now + o.windup;
        if (now < this.windupUntil) { mode = 'charge'; posture = 'windup'; break; }
        mode = 'charge'; posture = 'lunge'; stepDb = 10;
        const target = ctx.world.player.pos;
        if (ctx.lineOfSight(h.pos, target)) ctx.moveToward(target, o.speed);
        else {
          if (!this.pathFor || now >= this.replanAt) { this.plan(ctx, [target]); this.replanAt = now + 0.25; }
          this.follow(ctx, o.speed);
        }
        if (o.strike && ctx.touch() !== null) this.beginAttack(now);
        break;
      }
      case 'pursue': {
        mode = 'investigate'; posture = 'low'; stepDb = -2;
        if (this.committed) { mode = 'charge'; posture = 'lunge'; stepDb = 10; }
        const target = ctx.world.player.pos;
        if (!this.pathFor || now >= this.replanAt) { this.plan(ctx, [target]); this.replanAt = now + 0.25; }
        this.follow(ctx, this.committed ? 5.0 : o.speed);
        face = null;
        if (o.strike && ctx.touch() !== null) this.beginAttack(now);
        break;
      }
    }
    void dt;
    this.finish(ctx, mode, posture, stepDb, face);
  }

  private beginAttack(now: number): void {
    if (this.attackUntil > 0) return;
    this.attackUntil = now + 0.6;
  }

  private clicks(ctx: HunterContext, every: number | undefined): void {
    if (!every) return;
    if (this.now >= this.nextClick) { ctx.vocalize('hunter-click'); this.nextClick = this.now + every; }
  }

  private plan(ctx: HunterContext, to: Vec2[]): void {
    const pts: Vec2[] = [];
    let from = ctx.hunter.pos;
    for (const t of to) {
      const p = ctx.findPath(from, t);
      if (p && p.length) pts.push(...p);
      else pts.push({ ...t });
      from = t;
    }
    this.path = pts;
    this.pathFor = this.order;
  }

  private pathLength(from: Vec2): number {
    let L = 0, p = from;
    for (const q of this.path) { L += dist(p, q); p = q; }
    return L;
  }

  /** step along the path; false when there is nothing left to walk */
  private follow(ctx: HunterContext, speed: number): boolean {
    const h = ctx.hunter;
    while (this.path.length && dist(h.pos, this.path[0]!) < Math.max(0.12, speed * DT * 1.5)) this.path.shift();
    const next = this.path[0];
    if (!next) return false;
    ctx.moveToward(next, speed);
    return true;
  }

  private finish(ctx: HunterContext, mode: HunterMode, posture: HunterPosture, stepDb: number, face: Vec2 | null): void {
    const h = ctx.hunter;
    if (face) ctx.faceToward(face);
    h.mode = mode;
    h.posture = posture;
    h.stepDb = stepDb;
    // the dish leads: toward what it faces, else along its body, with a slow sweep while it listens
    const target = face ? yawOf(norm({ x: face.x - h.pos.x, z: face.z - h.pos.z })) : h.facing;
    const sweep = posture === 'listening' ? 0.5 * Math.sin(this.now * 0.9) : 0;
    this.head = wrapAngle(this.head + wrapAngle(target + sweep - this.head) * 0.15);
    h.headYaw = this.head;
  }

  serialize(): JsonValue { return null; }
  deserialize(): void { /* it learns nothing: the Descent never touches the Auditor's memory */ }
}
