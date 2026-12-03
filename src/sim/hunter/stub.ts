/**
 * PROVISIONAL stub brain for the Auditor. Deliberately dumb; the hunter-AI engineer replaces it.
 *  - goes to the position of the last loud sound it heard (>= LOUD_DB perceived)
 *  - staggers for 2 s when shot
 *  - when it touches the player (TOUCH_RANGE) it winds up for 0.6 s, then strikes
 *  - otherwise wanders between random rooms
 * Memory: none (serialize returns a version stub).
 */
import { dist } from '../math';
import type { HunterBrain, HunterContext, JsonValue, PerceivedSound, ShotInfo, Vec2 } from '../types';

const LOUD_DB = 30;
const ROAM_SPEED = 1.1;
const INVESTIGATE_SPEED = 2.0;
const CHARGE_SPEED = 3.2;
const STAGGER_TIME = 2.0;
const WINDUP_TIME = 0.6;
const SEARCH_TIME = 4.0;

export class StubBrain implements HunterBrain {
  readonly name = 'stub';
  private target: Vec2 | null = null;
  private targetLoudness = 0;
  private targetFresh = false;
  private path: Vec2[] | null = null;
  private pathFor: Vec2 | null = null;
  private repath = 0;
  private timer = 0;
  private vocalTimer = 3;

  onSound(p: PerceivedSound, ctx: HunterContext): void {
    if (p.perceivedLoudness < LOUD_DB) return;
    const mode = ctx.hunter.mode;
    if (mode === 'staggered' || mode === 'attack') return;
    // prefer louder or newer-and-not-much-quieter sounds
    if (!this.target || p.perceivedLoudness >= this.targetLoudness - 6 || mode === 'roam' || mode === 'search') {
      this.target = { x: p.event.pos.x, z: p.event.pos.z };
      this.targetLoudness = p.perceivedLoudness;
      this.targetFresh = true;
    }
  }

  onShotHit(_shot: ShotInfo, ctx: HunterContext): void {
    ctx.hunter.mode = 'staggered';
    this.timer = STAGGER_TIME;
  }

  step(ctx: HunterContext, dt: number): void {
    const h = ctx.hunter;
    this.targetLoudness = Math.max(0, this.targetLoudness - 4 * dt);
    if (h.mode === 'dormant') h.mode = 'roam';

    if (h.mode === 'staggered') {
      this.timer -= dt;
      if (this.timer <= 0) { h.mode = this.target ? 'investigate' : 'search'; this.timer = SEARCH_TIME; }
      return;
    }
    if (h.mode === 'attack') {
      this.timer -= dt;
      if (this.timer <= 0) {
        ctx.strike();
        h.mode = 'search';
        this.timer = SEARCH_TIME;
      }
      return;
    }
    if (ctx.touch() !== null) {
      h.mode = 'attack';
      this.timer = WINDUP_TIME;
      h.alert = 1;
      return;
    }

    this.vocalTimer -= dt;
    if (this.vocalTimer <= 0) {
      this.vocalTimer = 3 + ctx.random() * 4;
      ctx.vocalize(h.mode === 'roam' ? 'hunter-breath' : 'hunter-click');
    }

    if (this.target && this.targetFresh) {
      this.targetFresh = false;
      const d = dist(h.pos, this.target);
      h.mode = this.targetLoudness > 60 && d < 10 ? 'charge' : 'investigate';
      h.alert = Math.min(1, h.alert + 0.3);
      h.targetPos = { ...this.target };
    }

    if ((h.mode === 'investigate' || h.mode === 'charge') && this.target) {
      if (this.follow(ctx, this.target, h.mode === 'charge' ? CHARGE_SPEED : INVESTIGATE_SPEED, dt)) {
        h.mode = 'search'; this.timer = SEARCH_TIME; this.target = null;
      }
      return;
    }
    if (h.mode === 'search') {
      this.timer -= dt;
      h.alert = Math.max(0, h.alert - 0.05 * dt);
      if (this.timer <= 0) { h.mode = 'roam'; h.targetPos = null; }
      return;
    }
    // roam
    h.alert = Math.max(0, h.alert - 0.02 * dt);
    if (!h.targetPos || this.follow(ctx, h.targetPos, ROAM_SPEED, dt)) {
      const rooms = ctx.level.rooms;
      const r = rooms[Math.floor(ctx.random() * rooms.length)]!;
      h.targetPos = { x: (r.rect.x0 + r.rect.x1) / 2, z: (r.rect.z0 + r.rect.z1) / 2 };
      this.path = null;
    }
  }

  /** Follow a path to `goal`; returns true when arrived (or unreachable). */
  private follow(ctx: HunterContext, goal: Vec2, speed: number, dt: number): boolean {
    const h = ctx.hunter;
    this.repath -= dt;
    if (!this.path || !this.pathFor || dist(this.pathFor, goal) > 0.5 || this.repath <= 0) {
      this.path = ctx.findPath(h.pos, goal);
      this.pathFor = { ...goal };
      this.repath = 2;
      if (!this.path) return true;
    }
    while (this.path.length && dist(h.pos, this.path[0]!) < 0.35) this.path.shift();
    if (!this.path.length) return true;
    ctx.moveToward(this.path[0]!, speed);
    return false;
  }

  serialize(): JsonValue { return { v: 1, brain: 'stub' }; }
  deserialize(_data: JsonValue): void { /* stub has no memory */ }
}
