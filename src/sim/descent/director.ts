/**
 * The Descent's director: the beat state machine of the prologue. Pure and deterministic (it lives in the sim, is
 * attached to the world as `world.script` and runs at the end of every step), so the same inputs give the same
 * Descent in the game, in the bots and in the tests.
 *
 * Each beat teaches one rule by making the player live it, and advances only when they have actually done the
 * thing. It never kills permanently: a failed beat sets `fail` (a line key); the game (or the test harness) lets
 * DESCENT_FAIL_TICKS pass behind a fade and re-creates the world from that beat's checkpoint
 * (`createDescentWorld(seed, beat)`). The hunter is a TutorialBrain (never the Auditor), so the Auditor's
 * memory and fairness rules are untouched; it learns nothing here.
 *
 * Text is presentation: the director only names lines (DescentLine / DescentFail); src/ui/descent-lines.ts has the words.
 *
 * Beats (see docs/ARCHITECTURE.md "The Descent"):
 *  1 LIGHT       cage: fire; the flash is all the light; green marks a way out
 *  2 HEARING IT  Grate Walk: it walks the passage behind the bars; turn toward it
 *  3 IT HEARS YOU fire once: it slams to the bars at you; be still until it leaves
 *  4 LETTING IT PASS  Pipe Gallery: against the wall; it passes within reach; a sound = "It heard you."
 *  5 THE SCREAM  Long Walk: shriek, charge; shoot it; go; shut the door (reload if low)
 *  6 THE RELAY   hold E; the arc; three of these power the lift
 *  7 THE LIFT    call it; it comes; get in; the doors close on it
 */
import { DT } from '../constants';
import { DESCENT_MARKS as M, LEVEL_DESCENT } from '../level/descent';
import { dist, forwardOf, rectContains } from '../math';
import { syncDoors } from '../sound';
import { TutorialBrain } from '../hunter/tutorial';
import type { SimEvent, Vec2, World, WorldScript } from '../types';
import { createWorld, teleportHunter, teleportPlayer } from '../world';
import { setDoor } from '../world-actions';

export type DescentLine =
  | 'b1_fire' | 'b1_light' | 'b1_green'
  | 'b2_it' | 'b2_turn'
  | 'b3_fire' | 'b3_tells' | 'b3_still' | 'b3_silent'
  | 'b4_wall'
  | 'b5_scream' | 'b5_go' | 'b5_door' | 'b5_reload'
  | 'b6_hold' | 'b6_loud'
  | 'b7_white' | 'b7_board';
export type DescentFail = 'f_heard' | 'f_cannot' | 'f_shoot' | 'f_door' | 'f_board';

export const DESCENT_BEATS = 7;
/** after a fail: ticks of fade + the fail line before the checkpoint is restored */
export const DESCENT_FAIL_TICKS = 210;
/** after the doors close: ticks of the lift going down before Night 1 */
export const DESCENT_END_TICKS = 270;

const BEAT_NAMES = ['', 'light', 'hearing', 'it-hears-you', 'letting-it-pass', 'the-scream', 'the-relay', 'the-lift'] as const;

export interface DescentStatus {
  beat: number;
  name: string;
  sub: string;
  line: DescentLine | null;
  /** sim time the line went up */
  lineAt: number;
  fail: { line: DescentFail; at: number } | null;
  done: boolean;
}

const room = (w: World, id: string): boolean => w.player.roomId === id;
const inRoomRect = (w: World, id: string, p: Vec2, inset = 0): boolean => {
  const r = w.level.rooms[w.level.roomIndex[id]!]!.rect;
  return rectContains(r, p, inset);
};

export class DescentDirector implements WorldScript {
  readonly kind = 'descent';
  beat: number;
  sub = 'start';
  line: DescentLine | null = null;
  lineAt = 0;
  fail: { line: DescentFail; at: number } | null = null;
  done = false;
  doneAt = -1;
  /** sim time the current beat began (0 at a checkpoint) */
  beatAt = 0;
  /** every line shown so far (keys), for tests and the word count */
  readonly shown: DescentLine[] = [];
  // per-beat scratch
  private mark = 0;
  private mark2 = 0;
  private acc = 0;
  private flag = false;
  private flag2 = false;
  private startPos: Vec2 = { x: 0, z: 0 };
  private lane = 0;
  private passX = 0;
  private arriveBy = 0;

  /**
   * @param attempt 1 the first time a beat is played; 2+ after a fail. Retries are gentler where timing, not a rule,
   *   is what beat the player (beat 5: slower charge, longer stagger, slower pursuit; beat 7: a little more time).
   */
  constructor(beat: number, readonly attempt = 1) { this.beat = Math.max(1, Math.min(DESCENT_BEATS, Math.floor(beat) || 1)); }
  /** beat 5's timing for this attempt */
  private get b5(): { charge: number; stagger: number; pursue: number } {
    return this.attempt >= 2 ? { charge: 3.0, stagger: 3.4, pursue: 1.3 } : { charge: 3.6, stagger: 3.0, pursue: 1.6 };
  }

  status(): DescentStatus {
    return { beat: this.beat, name: BEAT_NAMES[this.beat] ?? '', sub: this.sub, line: this.line, lineAt: this.lineAt, fail: this.fail, done: this.done };
  }

  private brain(w: World): TutorialBrain { return w.brains[0] as TutorialBrain; }
  private say(w: World, l: DescentLine | null): void {
    if (this.line === l) return;
    this.line = l; this.lineAt = w.time;
    if (l) this.shown.push(l);
  }
  private shownFor(w: World, l: DescentLine): number { return this.line === l ? w.time - this.lineAt : -1; }
  private go(w: World, beat: number): void {
    this.beat = beat; this.sub = 'start'; this.beatAt = w.time;
    this.mark = this.mark2 = this.acc = 0; this.flag = this.flag2 = false;
    this.enter(w);
  }
  private failWith(w: World, line: DescentFail): void {
    if (this.fail || this.done) return;
    this.fail = { line, at: w.time };
    this.say(w, null);
  }
  private door(w: World, id: string): { index: number; st: World['doors'][number] } {
    const index = w.level.doorwayIndex[id]!;
    return { index, st: w.doors.find((d) => d.index === index)! };
  }
  private unlock(w: World, id: string, open?: boolean): void {
    const { st } = this.door(w, id);
    st.locked = false;
    if (open !== undefined && st.open !== open) { st.open = open; st.openAmount = open ? 1 : 0; st.lastChange = w.time; w.doorsVersion++; }
    syncDoors(w);
  }

  // ------------------------------------------------------------------ checkpoints

  /** Put a fresh world into the start state of this.beat (a checkpoint). */
  setup(w: World): void {
    const b = this.brain(w);
    const at = (x: number, z: number, yaw: number): void => { teleportPlayer(w, x, z, yaw); };
    const hunterAt = (p: Vec2, facing: number): void => { teleportHunter(w, p.x, p.z); const h = w.hunters[0]!; h.facing = h.prevFacing = facing; h.headYaw = facing; };
    b.command({ kind: 'idle' }, 0);
    if (this.beat >= 5) { this.unlock(w, 'sd_plant_gallery'); this.unlock(w, 'sd_gallery_long', true); }
    if (this.beat >= 6) this.unlock(w, 'sd_long_relay', false);
    if (this.beat >= 7) {
      const r = w.relays[0]!;
      r.thrown = true; r.progress = 1; r.thrownAt = -10;
      w.stats.relays = 1;
      w.lift.phase = 'ready';
      this.unlock(w, 'sd_relay_lobby', false);
    }
    switch (this.beat) {
      case 1: break;
      case 2: at(38.6, 15.5, Math.PI / 2); break;
      case 3: at(33, 15.3, 0); hunterAt(M.returnEast, Math.PI / 2); b.command({ kind: 'hold', posture: 'upright', face: { x: 30, z: 12.5 } }, 0); break;
      case 4: at(22.6, 15.3, Math.PI / 2); hunterAt(M.plantWait, 0); break;
      case 5: at(5.3, 18.2, Math.PI); hunterAt(M.farPost, Math.PI / 2); break;
      case 6: at(8.2, 33, -Math.PI / 2); hunterAt(M.farPost, Math.PI / 2); break;
      case 7: at(10.5, 35.6, Math.PI); hunterAt(M.farPost, Math.PI / 2); break;
    }
    this.beatAt = 0;
    this.enter(w);
  }

  /** what happens as a beat begins (both at a checkpoint and in a continuous run) */
  private enter(w: World): void {
    const b = this.brain(w);
    b.hits = 0; b.committed = false; b.staggerable = true;
    this.startPos = { ...w.player.pos };
    if (this.beat === 3) { this.say(w, 'b3_fire'); this.sub = 'fire'; b.command({ kind: 'hold', posture: 'upright', face: { x: 30, z: 12.5 } }, w.time); }
    if (this.beat === 5) {
      this.sub = 'stalk';
      // it follows them, quietly, to the end of the gallery behind them, and waits there until they are well down the walk
      b.command({ kind: 'walk', to: [{ x: 23.2, z: 15.3 }, M.longPost], speed: 2.2, stepDb: -6, posture: 'low', mode: 'investigate', then: 'hold', face: { x: 5.3, z: 30 } }, w.time);
    }
    if (this.beat === 6) {
      // they may have thrown it already, while it was still at the door (beat 5): there is no second relay to wait for
      if (w.relays[0]!.thrown) this.relayThrown(w); else { this.say(w, 'b6_hold'); this.sub = 'hold'; }
    }
    if (this.beat === 7) { this.say(w, null); this.sub = 'find'; }
  }

  // ------------------------------------------------------------------ the tick

  step(w: World, events: SimEvent[]): void {
    if (this.done) return;
    const died = events.some((e) => e.type === 'player-death');
    if (this.fail) return;
    if (died) { this.failWith(w, this.deathLine(w)); return; }
    switch (this.beat) {
      case 1: this.beat1(w, events); break;
      case 2: this.beat2(w); break;
      case 3: this.beat3(w, events); break;
      case 4: this.beat4(w); break;
      case 5: this.beat5(w, events); break;
      case 6: this.beat6(w, events); break;
      case 7: this.beat7(w, events); break;
    }
  }

  private deathLine(w: World): DescentFail {
    const b = this.brain(w);
    if (this.beat === 5) {
      if (b.hits === 0) return 'f_shoot';
      const d = this.door(w, 'sd_long_relay').st;
      if (room(w, 'sl2_relay') && d.open && b.hits < 3) return 'f_door';
      return 'f_cannot';
    }
    if (this.beat === 7) return this.flag2 ? 'f_heard' : 'f_board';
    return 'f_heard';
  }

  // 1 ---------------------------------------------------------------- LIGHT
  private beat1(w: World, events: SimEvent[]): void {
    const t = w.time, p = w.player;
    const shot = events.some((e) => e.type === 'shot');
    if (!this.flag) {
      if (t - this.beatAt > 1.2) this.say(w, 'b1_fire');
      if (shot) { this.flag = true; this.mark = t; this.startPos = { ...p.pos }; this.say(w, 'b1_light'); }
      return;
    }
    const moved = dist(p.pos, this.startPos);
    if (this.line === 'b1_light' && this.shownFor(w, 'b1_light') > 4.5 && (moved > 1 || this.shownFor(w, 'b1_light') > 8)) this.say(w, 'b1_green');
    if (p.pos.x < 39.6 && t - this.mark > 3) { this.say(w, null); this.go(w, 2); }
  }

  // 2 ---------------------------------------------------------------- HEARING IT
  private beat2(w: World): void {
    const t = w.time, p = w.player, h = w.hunters[0]!, b = this.brain(w);
    if (this.sub === 'start') {
      if (p.pos.x <= 37.4 || t - this.beatAt > 6) {
        this.sub = 'walk'; this.mark = t;
        b.command({ kind: 'walk', to: [M.returnEast], speed: 1.0, stepDb: 0, posture: 'upright', clickEvery: 3.2, then: 'hold' }, t);
      }
      return;
    }
    if (t - this.mark > 1.0 && !this.flag) { this.flag = true; this.say(w, 'b2_it'); }
    // patrol the passage end to end until they have turned to it
    if (b.arrived && b.order.kind === 'walk') {
      const east = h.pos.x > 31;
      b.command({ kind: 'walk', to: [east ? M.returnWest : M.returnEast], speed: 1.0, stepDb: 0, posture: 'upright', clickEvery: 3.2, then: 'hold' }, t);
    }
    const d = dist(p.pos, h.pos);
    const f = forwardOf(p.yaw);
    const cos = d > 0.01 ? ((h.pos.x - p.pos.x) * f.x + (h.pos.z - p.pos.z) * f.z) / d : 1;
    if (d < 18 && cos > Math.cos(0.5) && h.mode !== 'dormant') this.acc += DT;
    if (this.line === 'b2_it' && this.shownFor(w, 'b2_it') > 8 && this.acc < 0.5) this.say(w, 'b2_turn');
    if (this.acc >= 1.4 && (this.shownFor(w, 'b2_it') > 2.5 || this.line === 'b2_turn')) this.go(w, 3);
  }

  // 3 ---------------------------------------------------------------- IT HEARS YOU
  private beat3(w: World, events: SimEvent[]): void {
    const t = w.time, p = w.player, h = w.hunters[0]!, b = this.brain(w);
    const barX = (x: number): number => Math.max(M.barsX0 + 0.45, Math.min(M.barsX1 - 0.45, x));
    const shot = events.some((e) => e.type === 'shot');
    switch (this.sub) {
      case 'fire':
        // they may have emptied the pistol on the way here: nothing else has named the reload key yet
        if (!shot) this.say(w, w.player.weapon.mag > 0 ? 'b3_fire' : 'b5_reload');
        if (shot) {
          this.say(w, 'b3_tells');
          b.click();
          b.command({ kind: 'walk', to: [{ x: barX(p.pos.x), z: M.barsHunterZ }], speed: 4.6, stepDb: 6, posture: 'lunge', mode: 'investigate', then: 'hold', face: p.pos }, t);
          this.sub = 'rush';
        }
        return;
      case 'rush':
        if (b.arrived) { b.command({ kind: 'hold', posture: 'low', face: { ...p.pos }, clickEvery: 2.2, sway: 0.18 }, t); this.sub = 'atbars'; this.mark = t; }
        return;
      case 'atbars':
        if (t - this.mark > 3.5 && this.shownFor(w, 'b3_tells') > 4) {
          this.say(w, 'b3_still');
          b.command({ kind: 'hold', posture: 'listening', face: { ...p.pos } }, t);
          this.sub = 'listen'; this.mark = t; this.mark2 = t;
        }
        return;
      case 'listen': {
        if (this.line === 'b3_still' && t - this.mark > 1.3 && this.shownFor(w, 'b3_still') > 2) this.say(w, 'b3_silent');
        const noise = b.heardSince(t - DT * 1.5).length > 0 || shot;
        if (noise) {
          // it heard that: a click, and it presses along the bars to where the sound came from
          this.mark2 = t;
          if (b.order.kind !== 'walk' || b.arrived) {
            b.click();
            const tx = barX(p.pos.x);
            if (Math.abs(tx - h.pos.x) > 0.6) b.command({ kind: 'walk', to: [{ x: tx, z: M.barsHunterZ }], speed: 2.0, stepDb: 0, posture: 'low', mode: 'investigate', then: 'hold', face: p.pos }, t);
          }
        } else if (b.order.kind === 'walk' && b.arrived) b.command({ kind: 'hold', posture: 'listening', face: { ...p.pos } }, t);
        if (t - this.mark2 >= 6 && this.shownFor(w, 'b3_silent') > 2.5) {
          b.command({ kind: 'walk', to: [M.returnWest, { x: 20, z: 12.5 }, M.plantWait], speed: 1.3, stepDb: -4, posture: 'upright', then: 'idle' }, t);
          this.sub = 'leave'; this.mark = t;
        }
        return;
      }
      case 'leave':
        if (t - this.mark > 2.5 && this.line === 'b3_silent') this.say(w, null);
        if (h.pos.x < 23) { this.say(w, null); this.go(w, 4); }
        return;
    }
  }

  // 4 ---------------------------------------------------------------- LETTING IT PASS
  private beat4(w: World): void {
    const t = w.time, p = w.player, h = w.hunters[0]!, b = this.brain(w);
    const inGallery = room(w, 'sl2_gallery');
    switch (this.sub) {
      case 'start':
        if (inGallery && p.pos.x <= 21.5) { this.say(w, 'b4_wall'); this.sub = 'brace'; this.mark = t; this.mark2 = -1; }
        return;
      case 'brace': {
        const atWall = p.pos.z <= M.galleryZ0 + 0.75 || p.pos.z >= M.galleryZ1 - 0.75;
        const still = p.mode === 'idle';
        if (atWall && still && inGallery) { if (this.mark2 < 0) this.mark2 = t; } else this.mark2 = -1;
        if ((this.mark2 >= 0 && t - this.mark2 >= 1.0) || t - this.mark > 15) {
          this.unlock(w, 'sd_plant_gallery');
          this.lane = p.pos.z < (M.galleryZ0 + M.galleryZ1) / 2 ? 15.95 : 14.7;
          this.passX = p.pos.x;
          const stopX = Math.max(9, Math.min(22.5, p.pos.x + 0.55));
          b.command({ kind: 'walk', to: [M.plantDoorN, { x: 7, z: this.lane }, { x: stopX, z: this.lane }], speed: 1.05, stepDb: -6, posture: 'upright', clickEvery: 4.5, then: 'hold' }, t);
          this.sub = 'approach'; this.mark = t;
        }
        return;
      }
      case 'approach': case 'pause': case 'pass': {
        // any sound they make (a step, a shot, a reload, a door) before it is well past them, or touching it
        const heard = b.heardSince(this.mark + 0.25).length > 0;
        const touched = dist(p.pos, h.pos) < 0.95;
        // (or it has gone by to the end of its walk: a player who backed out of the gallery is never passed)
        const past = this.sub === 'pass' && (h.pos.x >= this.passX + 6 || b.arrived);
        if ((heard || touched) && !past) {
          b.staggerable = false;
          b.command({ kind: 'charge', speed: 3.2, windup: 0.5, strike: false }, t);
          this.failWith(w, 'f_heard');
          return;
        }
        if (this.sub === 'approach' && b.arrived) {
          b.command({ kind: 'hold', posture: 'listening', face: { x: h.pos.x + 3, z: this.lane } }, t);
          this.sub = 'pause'; this.mark2 = t;
        } else if (this.sub === 'pause' && t - this.mark2 >= 3.5) {
          b.command({ kind: 'walk', to: [{ x: 23, z: 15.3 }, M.galleryEastDoor, M.farPost], speed: 1.1, stepDb: -3, posture: 'upright', clickEvery: 5, then: 'idle' }, t);
          this.sub = 'pass';
        } else if (past) {
          this.say(w, null);
          this.unlock(w, 'sd_gallery_long');
          this.sub = 'clear';
        }
        return;
      }
      case 'clear':
        if (room(w, 'sl2_long') && p.pos.z > 17.4) this.go(w, 5);
        return;
    }
  }

  // 5 ---------------------------------------------------------------- THE SCREAM
  private beat5(w: World, events: SimEvent[]): void {
    const t = w.time, p = w.player, h = w.hunters[0]!, b = this.brain(w);
    const relayDoor = this.door(w, 'sd_long_relay').st;
    void events;
    switch (this.sub) {
      case 'stalk': {
        const d = dist(p.pos, h.pos);
        const los = w.level.collision.lineOfSight(h.pos, p.pos);
        // it screams once it waits behind them and they are well down the walk (a fixed, fair distance every time),
        // or if they turn back into it
        if ((b.arrived && p.pos.z >= 26.5) || (los && d < 9)) {
          this.say(w, 'b5_scream');
          b.hits = 0; b.committed = false; b.staggerable = true;
          b.staggerTime = this.b5.stagger;
          b.command({ kind: 'charge', speed: this.b5.charge, windup: 0.9, strike: true }, t);
          this.unlock(w, 'sd_long_relay');
          this.sub = 'charge'; this.mark = t;
        }
        return;
      }
      case 'charge':
        // the lesson is "shoot it": a shot that passes within a body's width of it while it charges counts as a hit
        for (const e of events) if (e.type === 'shot' && !e.shot.hunterId && b.hits === 0 && nearMiss(e.shot, h.pos)) { b.forceHit(e.shot, t, h); events.push({ type: 'hunter-hit', tick: w.tick, hunterId: h.id, point: { x: h.pos.x, y: 1.4, z: h.pos.z } }); }
        if (b.hits >= 1) {
          this.say(w, 'b5_go');
          b.command({ kind: 'pursue', speed: this.b5.pursue, strike: true }, t);
          this.sub = 'pursue';
        }
        return;
      case 'pursue': {
        const inRelay = room(w, 'sl2_relay') && inRoomRect(w, 'sl2_relay', p.pos, 0.35);
        if (inRelay && relayDoor.open && !this.flag) { this.flag = true; this.say(w, 'b5_door'); }
        if (inRelay && !relayDoor.open && relayDoor.openAmount < 0.05 && h.roomId !== 'sl2_relay' && !b.committed) {
          // the door is shut between them: it has lost them. It comes to the door and listens there.
          b.command({ kind: 'walk', to: [M.longRelayDoorOut], speed: 1.8, stepDb: -4, posture: 'low', mode: 'search', then: 'hold', face: { x: 8, z: 33 } }, t);
          this.sub = 'atdoor'; this.mark = t; this.mark2 = -1;
          if (!this.flag) { this.flag = true; this.say(w, 'b5_door'); }
        }
        return;
      }
      case 'atdoor':
        if (relayDoor.open) { b.command({ kind: 'pursue', speed: this.b5.pursue, strike: true }, t); this.sub = 'pursue'; return; }
        if (b.arrived && b.order.kind === 'walk') { b.command({ kind: 'hold', posture: 'listening', face: { x: 8, z: 33 } }, t); this.mark2 = t; }
        if (this.mark2 >= 0 && t - this.mark2 >= 4) {
          b.command({ kind: 'walk', to: [M.longTop, { x: 6, z: 15.3 }, M.farPost], speed: 1.4, stepDb: -4, posture: 'upright', then: 'idle' }, t);
          this.sub = 'gone'; this.mark = t;
        }
        return;
      case 'gone':
        if (t - this.mark < 2.5) return;
        if (p.weapon.mag <= 9 && !p.weapon.reloading && !this.flag2) { this.flag2 = true; this.say(w, 'b5_reload'); this.sub = 'reload'; this.mark = t; return; }
        if (p.weapon.reloading) return;
        this.say(w, null); this.go(w, 6);
        return;
      case 'reload':
        if (p.weapon.reloading) { this.sub = 'reloading'; return; }
        if (t - this.mark > 8) { this.say(w, null); this.go(w, 6); }
        return;
      case 'reloading':
        if (!p.weapon.reloading) { this.say(w, null); this.go(w, 6); }
        return;
    }
  }

  // 6 ---------------------------------------------------------------- THE RELAY
  private beat6(w: World, events: SimEvent[]): void {
    const t = w.time;
    if (this.sub === 'hold') {
      if (events.some((e) => e.type === 'relay' && e.state === 'thrown')) this.relayThrown(w);
      return;
    }
    if (this.sub === 'thrown' && t - this.mark > 6) this.go(w, 7);
  }
  private relayThrown(w: World): void {
    this.say(w, 'b6_loud');
    this.unlock(w, 'sd_relay_lobby');
    this.sub = 'thrown'; this.mark = w.time;
  }

  // 7 ---------------------------------------------------------------- THE LIFT
  private beat7(w: World, events: SimEvent[]): void {
    const t = w.time, p = w.player, h = w.hunters[0]!, b = this.brain(w);
    const def = w.level.def;
    if (this.line === 'b6_loud' && t - this.lineAt > 6) this.say(w, null);
    // read from the lift, not from the event: a quick player calls it while beat 6 is still on the screen
    const called = w.lift.phase === 'moving' || w.lift.phase === 'open';
    const opened = events.some((e) => e.type === 'lift' && e.phase === 'open');
    const fired = events.some((e) => e.type === 'shot');
    switch (this.sub) {
      case 'find':
        if (!called && room(w, def.lift.lobbyRoomId) && this.line !== 'b7_white') this.say(w, 'b7_white');
        if (called) {
          this.say(w, null);
          this.unlock(w, 'sd_long_lobby');
          this.arriveBy = w.lift.calledAt + def.lift.travelTime + (this.attempt >= 2 ? 2.2 : 0.9);
          b.command({ kind: 'walk', to: [{ x: 23, z: 15.3 }, { x: 6, z: 15.3 }, M.longTop, M.longLobbyDoorOut], speed: 3.6, arriveBy: this.arriveBy, stepDb: 0, posture: 'upright', clickEvery: 2.8, then: 'hold', face: M.liftDoorOut }, t);
          this.sub = 'wait';
        }
        return;
      case 'wait':
        if (fired) { this.flag2 = true; b.command({ kind: 'charge', speed: 4.2, windup: 0.9, strike: true }, t); this.sub = 'charged'; }
        else if (t >= this.arriveBy && b.arrived) { b.command({ kind: 'charge', speed: 3.6, windup: 0.6, strike: true }, t); this.sub = 'charged'; }
        break;
    }
    if (opened) this.say(w, 'b7_board');
    if (this.sub === 'wait' || this.sub === 'charged') {
      const car = w.level.rooms[w.level.roomIndex[def.lift.carRoomId]!]!.rect;
      if (w.lift.phase === 'open' && rectContains(car, p.pos, p.radius - 0.05)) {
        this.say(w, null);
        b.staggerable = false;
        b.command({ kind: 'hold', posture: 'windup', face: M.liftDoorOut }, t);
        if (h.mode !== 'dormant') b.shriek();
        this.sub = 'closing'; this.mark = t; this.mark2 = 0;
      }
    }
    if (this.sub === 'closing') {
      const { index, st } = this.door(w, def.lift.doorwayId);
      if (st.open && !inRoomRect(w, def.lift.carRoomId, p.pos)) {
        // they walked out again before the doors shut: the lift does not go down without them, and it is still there
        this.say(w, 'b7_board');
        b.staggerable = true;
        b.command({ kind: 'charge', speed: 3.6, windup: 0.6, strike: true }, t);
        this.sub = 'charged';
        return;
      }
      // standing in the doorway: the doors cannot shut on them, so say what they are waiting for
      if (st.open && t - this.mark > 3) this.say(w, 'b7_board');
      else if (!st.open) this.say(w, null);
      // it comes on to the doors (a puppet now: it never reaches through a closed door, it never strikes)
      if (b.order.kind === 'hold' && dist(h.pos, M.liftDoorOut) > 0.6) b.command({ kind: 'walk', to: [M.liftDoorOut], speed: 3.4, stepDb: 6, posture: 'lunge', mode: 'charge', then: 'hold', face: { x: 1.5, z: 44.5 } }, t);
      // the doors start to shut as it reaches them (or after 1.6 s): the last thing seen is it, in the gap
      const near = dist(h.pos, M.liftDoorOut) < 2.4;
      if (st.open && (near || t - this.mark > 1.6)) setDoor(w, index, false, 'world', false, events, 'lift');
      if (!st.open) { st.locked = true; if (this.mark2 <= 0) this.mark2 = t; }
      if (!st.open && st.openAmount <= 0 && this.mark2 > 0 && t - this.mark2 > 2.0) {
        // the lift goes down: its machinery runs on (presentation reads lift.phase) while the game holds the black.
        // No 'win' event and no stats: the Descent is not a night.
        this.done = true; this.doneAt = t;
        w.lift.phase = 'moving'; w.lift.eta = DESCENT_END_TICKS * DT;
        w.phase = 'won';
      }
    }
  }
}

/** Create the Descent's world at the start of `beat` (1 = from the beginning): the checkpoint mechanism. */
export function createDescentWorld(seed: number, beat = 1, attempt = 1): World {
  const brain = new TutorialBrain();
  const world = createWorld({ seed, level: LEVEL_DESCENT, brain, mode: 'descent' });
  const dir = new DescentDirector(beat, attempt);
  world.script = dir;
  dir.setup(world);
  return world;
}

/** a shot whose line passes within 0.8 m of the hunter's centre, in front of the muzzle (horizontal plane) */
function nearMiss(shot: { origin: { x: number; z: number }; dir: { x: number; z: number } }, hp: Vec2): boolean {
  const L = Math.hypot(shot.dir.x, shot.dir.z) || 1;
  const dx = shot.dir.x / L, dz = shot.dir.z / L;
  const rx = hp.x - shot.origin.x, rz = hp.z - shot.origin.z;
  const along = rx * dx + rz * dz;
  if (along < 0.3) return false;
  return Math.abs(rx * dz - rz * dx) <= 0.8;
}

/** The Descent's director of a world, or null on a night. */
export function descentOf(world: World): DescentDirector | null {
  return world.script && world.script.kind === 'descent' ? (world.script as DescentDirector) : null;
}
