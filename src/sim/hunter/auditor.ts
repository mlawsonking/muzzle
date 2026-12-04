/**
 * The Auditor: an eyeless hunter that perceives ONLY through sound (onSound), being shot (onShotHit) and touch.
 *
 * It never reads the player's position from ctx.world. It reads level geometry, door states (to avoid the
 * locked lift door) and its own state. It keeps a BELIEF about where the player is (position + uncertainty
 * radius + age), built from imperfect localisation of what it hears:
 *  - a sound heard in line of sight is localised at its apparent position with an error that grows with
 *    distance and shrinks with loudness; a gunshot in line of sight is an exact fix;
 *  - an occluded sound only gives the last doorway it came through (apparentPos), so the belief is projected
 *    a little beyond that doorway with an uncertainty that grows with the hidden path length and occlusion.
 *
 * Modes (HunterMode): roam · investigate (also used for hum/lift attraction and the post-stagger flank) ·
 * stalk · charge (0.9 s shriek wind-up, then 5.6 m/s) · attack (0.6 s wind-up, then strike) · staggered ·
 * search. See docs/ARCHITECTURE.md "Hunter" for the behaviour contract and the fairness invariants.
 */
import { roomAt } from '../level/level';
import { dist, norm, wrapAngle, yawOf } from '../math';
import type { HunterBrain, HunterContext, HunterCue, HunterPosture, HunterState, JsonValue, PerceivedSound, ShotInfo, SoundKind, Vec2 } from '../types';
import {
  addSpot, ambushDoors, bump, classifyCadence, FIRST_RELAY_CAP, decayForNewNight, DOOR_CAP, effectiveMemory, emptyMemory, learnCadence, learnWeight, nightScore, parseMemory,
  predictNextRelay, RELAY_SEQ_CAP, ROOM_CAP, share, SKILL_CAP, STAGGER_FLOOR, staggerFor, toJson, type CadenceClass, type MemoryData,
} from './memory';

/** Declared speed caps (m/s). Tests assert the hunter never exceeds AUDITOR_MAX_SPEED. */
export const AUDITOR_SPEED = {
  roam: 1.3, investigate: 1.8, hunt: 3.0, sweep: 1.5, stalk: 0.9, charge: 5.6, search: 1.4,
  retreat: 2.4, flank: 2.2, leave: 1.6, recoil: 2.0, push: 2.2, lunge: 4.5, sway: 1.2,
  /** heading (silently) to wait on the route to the relay it has learned the player takes next */
  intercept: 2.6,
} as const;
/** how long it waits on a learned route (s); always outside CAMP_RADIUS of any relay / the lift panel */
export const INTERCEPT_WAIT = [40, 70] as const;
/** waits per learned target per night */
export const INTERCEPT_TRIES = 2;
/** it abandons an intercept it cannot reach in this long (s) */
export const INTERCEPT_TRAVEL_LIMIT = 70;
/** lying in wait on a learned route it lets quiet footsteps come within this range (m) before it moves ... */
export const AMBUSH_SPRING = 6;
/** ... for at most this long after it first hears them (s) */
export const AMBUSH_HOLD = 15;
export const AUDITOR_MAX_SPEED = 5.6;
/** charge telegraph: shriek, then at least this long before it accelerates */
export const CHARGE_WINDUP = 0.9;
/** a gunshot heard in line of sight closer than this can trigger a charge; further away it flanks */
export const CHARGE_GUNSHOT_RANGE = 15;
/**
 * ... but a LONE shot only charges this close; between this and CHARGE_GUNSHOT_RANGE it needs a repeated fix
 * (another gunshot within CHARGE_REPEAT_WINDOW s, heard within CHARGE_GUNSHOT_RANGE + 5 m). A single shot that finds it 7-15 m away gets a lock-on (a click, then the stalk) instead.
 */
export const CHARGE_LONE_RANGE = 7;
export const CHARGE_REPEAT_WINDOW = 10;
/**
 * Distance-scaled response: a gunshot heard over a longer path than this is "distant". It orients (stops, turns,
 * clicks: ORIENT_TIME), then walks toward it at investigate pace (roam pace in the opening), stopping to listen every
 * DISTANT_STOP_EVERY s, clicking faster as it closes (DISTANT_CLICK), and never at hunting pace on distant evidence.
 */
export const FAR_SHOT_PATH = 28;
export const ORIENT_TIME = [1.6, 2.6] as const;
export const DISTANT_STOP_EVERY = [8, 12] as const;
export const DISTANT_STOP_TIME = [2, 3.5] as const;
/** click interval while closing on distant evidence: from DISTANT_CLICK[1] s (belief >= 40 m away) to [0] s (close) */
export const DISTANT_CLICK = [2, 7] as const;
/** first contact: the first time it comes within this range of a belief built from distant evidence, it stops and listens */
export const FIRST_CONTACT_RANGE = 16;
export const FIRST_CONTACT_TIME = [3, 5] as const;
/** ... at most once per this long */
export const FIRST_CONTACT_EVERY = 45;
/**
 * The opening: for this long after a night starts (or until it hears a long sprint) it is waking
 * in the far wing. It hears everything and turns to it, but it comes at roam pace on any distant evidence
 * (gunshots, running, slams), never at hunting pace, never charges a gunshot from range, and once the player has
 * fired it circles at OPENING_HOLD instead of closing in.
 */
export const OPENING_GRACE = 140;
/** in the opening, after the player has fired, it stalks no closer than this to its belief (it circles, listening) */
export const OPENING_HOLD = 8;
/** ... while it has heard the player fire within this long (a gun it does not know yet makes it wary) */
export const OPENING_WARY = 15;
/** in the opening, running charges only once it has heard the player run this long without a break */
export const OPENING_RUN = 2.5;
/** the opening ends early when it hears the player sprint this long without a break */
export const OPENING_WAKE_RUN = 5;
/**
 * Pass-by: walking somewhere with no belief near the player, it only notices a body it actually brushes
 * (touch <= INCIDENTAL_TOUCH, bodies block at 0.75); then it stops dead for BRUSH_TIME (a click, the dish turns:
 * cue 'brush') before deciding: still in touch -> the (quiet, 1.0 s) attack wind-up; else it searches right there.
 * Hunting (charge, stalk, search, or a fresh belief within HUNTING_BELIEF_RANGE) any touch is an attack, as before.
 */
export const INCIDENTAL_TOUCH = 0.82;
export const BRUSH_TIME = 0.8;
export const HUNTING_BELIEF_RANGE = 5;
/** walking (not hunting) it keeps this far from walls where it can (corridor centre): paths are re-centred */
export const WALL_CLEARANCE = 1.35;
export const ATTACK_WINDUP = 0.6;
/** footstep dB offsets */
export const STEP_DB = { stalk: -12, silent: -10, quiet: -6, charge: 10 } as const;
/** no-camping guard: within CAMP_RADIUS of a relay or the lift panel for CAMP_LIMIT s without hearing the player => leave */
export const CAMP_RADIUS = 8;
export const CAMP_LIMIT = 24;
/** after being hit it stays wary this long: no long open-line charges (WARY_CHARGE_RANGE) */
export const WARY_TIME = 20;
export const WARY_CHARGE_RANGE = 6;
/** after giving up it avoids the area where it lost the player for this long (s) */
export const GIVE_UP_LEAVE = 90;
/** belief uncertainty grows this fast (m/s) while nothing new is heard */
const BELIEF_GROWTH = 0.6;
/** hits within this window diminish the next stagger */
const STAGGER_WINDOW = 5;
const STAGGER_DIMINISH = 0.5;
/** a hit after at least this long without a hit is "isolated" and staggers >= the learned floor */
export const ISOLATION_WINDOW = 4;
/** follow-up hits halve the stagger down to this */
export const CHAIN_STAGGER_MIN = 0.2;
/** hits in one chain after which it commits (flinches only) */
export const COMMIT_HITS = 3;
/** wind-up when it reaches the player out of silence (a longer audible tell) */
export const ATTACK_WINDUP_QUIET = 1.0;
/** stagger multiplier for a hit taken mid-charge (it has momentum) */
export const CHARGE_MOMENTUM = 0.4;

interface Belief { pos: Vec2; r: number; t: number; strong: boolean }
interface Evidence { kind: SoundKind; direct: boolean; dist: number; perceived: number; player: boolean; pos: Vec2; r: number; sourceId: string; path: number }
type Sub =
  | 'walk' | 'listen' | 'ambush' | 'leave' | 'intercept' // roam
  | 'direct' | 'sweep' | 'hum' | 'retreat' | 'regroup' | 'approach' // investigate
  | 'orient' | 'distant' | 'contact' // investigate: distant evidence (orient, approach with listening stops, first-contact listen)
  | 'none';

const agedR = (b: Belief, now: number): number => Math.min(30, b.r + BELIEF_GROWTH * Math.max(0, now - b.t));

export class AuditorBrain implements HunterBrain {
  readonly name = 'auditor';
  /** what it has learned on previous nights, decayed (persisted, plus tonight's lessons, by serialize) */
  private mem: MemoryData = emptyMemory();
  /** what it acts on: previous nights scaled by the competence the player has shown (effectiveMemory), plus tonight */
  private act: MemoryData = emptyMemory();
  /** tonight's lessons about places and cadence, in order (folded into the memory at serialize, by night length) */
  private tonight: ({ k: 'room'; id: string } | { k: 'door'; id: string } | { k: 'found'; p: Vec2 } | { k: 'lost'; p: Vec2 } | { k: 'cadence'; c: CadenceClass })[] = [];
  /** sim time of the last step (how long tonight has lasted) */
  private lastTime = 0;
  /** it heard the lift called / running tonight */
  private liftHeard = false;

  private belief: Belief | null = null;
  private evidence: Evidence | null = null;
  private lastPlayerHeard = -1e9;
  private lastGunshot = -1e9;
  private hits: number[] = [];
  private pointBlank = false;
  /** hits in the current chain (each inside ISOLATION_WINDOW of the previous) */
  private chain = 0;
  private lastDur = 0;
  /** hit COMMIT_HITS times in a chain: it pushes through every further hit until it strikes or loses the player */
  private committed = false;
  private attackWindup = ATTACK_WINDUP;
  private lastHit = -1e9;

  private sub: Sub = 'none';
  private subUntil = 0;
  private modeStart = 0;
  private goal: Vec2 | null = null;
  private points: Vec2[] = [];
  private pauseUntil = 0;
  private searchEnd = 0;

  // stagger / flank
  private staggerStart = 0;
  private staggerEnd = 0;
  private staggerDir: Vec2 | null = null;
  private pushThrough = false;
  private shooter: Vec2 | null = null;
  private hitPos: Vec2 | null = null;

  // stalk
  private frozenSince = -1;
  private freezeLimit = 10;
  private chargeGo = false;
  private swaySide = 1;
  /** estimated player velocity from successive sharp fixes */
  private beliefVel: Vec2 = { x: 0, z: 0 };
  private lastSharp: { pos: Vec2; t: number } | null = null;
  /** investigate at hunting pace (loud evidence: gunshot, running, slam, the lift) */
  private hunt = false;
  /** end of tonight's opening (OPENING_GRACE, or earlier if a long sprint woke it) */
  private openingEnd = OPENING_GRACE;
  /** current run of running footsteps it heard (gaps < 1.2 s) */
  private runSince = -1e9;
  private runLast = -1e9;
  /** last player gunshot it heard */
  private lastPlayerShot = -1e9;
  private prevPlayerShot = -1e9;
  /** last gunshot heard within CHARGE_GUNSHOT_RANGE + 5 m (for the repeated-fix charge rule) */
  private lastNearShot = -1e9;
  /** distant approach: next listening stop, last first-contact listen */
  private nextStopAt = 0;
  private lastContact = -1e9;

  // roam rhythm
  private vocalPhase = true;
  private phaseUntil = 0;
  private clickAt = 2;
  private listenAt = 15;
  private visited: Record<string, number> = {};
  private leaveFrom: Vec2 | null = null;
  private leaveUntil = 0;
  /** room counts learned on previous nights (fixed for tonight) */
  private priorRooms: Record<string, number> = {};
  /** found spots learned on previous nights */
  private priorFound: { x: number; z: number; n: number }[] = [];
  private checkingSpot: Vec2 | null = null;
  private learnedLeft = 0;
  /** heard a relay thrown tonight */
  private relayHeard = false;
  /** relays it heard thrown tonight, in order */
  private relaysHeard: string[] = [];
  /** memory as it was at the start of tonight (predictions use only previous nights) */
  private prior: MemoryData = emptyMemory();
  /** current learned-route interception: wait beside the doorway into the relay it expects next */
  private intercept: { target: string; prev: string; point: Vec2; since: number } | null = null;
  /** interceptions already spent tonight, per target relay */
  private interceptDone: Record<string, number> = {};
  /** first player sound heard while lying in wait on the learned route (-1 = none yet) */
  private holdSince = -1;
  /** doorway-wait point chosen by pickAmbush (so arriving there actually starts the wait) */
  private ambushPoint: Vec2 | null = null;

  // attraction / pacing
  private ignoreWorldUntil = 0;
  private humVisited: Record<string, number> = {};
  private humId: string | null = null;
  private campTimer = 0;
  private campPoint: Vec2 | null = null;

  // learning bookkeeping
  private lastRoomBump: Record<string, number> = {};
  private lastHeardRoom: string | null = null;
  private lastHeardRoomT = -1e9;

  // head
  private head = 0;
  private headInit = false;
  private lookAt: Vec2 | null = null;
  private lookSince = 0;
  private lookUntil = 0;

  // path following
  private path: Vec2[] | null = null;
  private pathGoal: Vec2 | null = null;
  private repathAt = 0;
  private progPos: Vec2 = { x: 0, z: 0 };
  private progT = 0;
  private stuck = 0;

  private posture: HunterPosture = 'upright';
  /** brushed something it was not hunting: stopped dead until then */
  private brushUntil = 0;
  private stepDb = 0;

  // ------------------------------------------------------------------ senses
  onSound(p: PerceivedSound, ctx: HunterContext): void {
    const h = ctx.hunter;
    const ev = p.event;
    if (ev.source === 'hunter') return;
    const now = ctx.time;
    const player = ev.source === 'player' || ev.kind === 'lift-call' || ev.kind === 'panel-denied';
    if (ev.kind === 'gunshot') { this.lastGunshot = now; if (ev.source === 'player') { this.prevPlayerShot = this.lastPlayerShot; this.lastPlayerShot = now; } }
    if (ev.kind === 'lift-call' || ev.kind === 'lift-machinery') this.liftHeard = true;
    if (ev.kind === 'relay-clunk' && !this.relaysHeard.includes(ev.sourceId)) {
      // the order it hears the relays thrown in (it knows the station: the clunk names the relay)
      const prev = this.relaysHeard[this.relaysHeard.length - 1] ?? 'start';
      for (const m of [this.mem, this.act]) {
        if (!this.relayHeard) bump(m.firstRelay, ev.sourceId, 1, FIRST_RELAY_CAP);
        bump(m.relaySeq, `${prev}>${ev.sourceId}`, 1, RELAY_SEQ_CAP);
      }
      this.relaysHeard.push(ev.sourceId);
      this.relayHeard = true;
    }
    if (ev.source === 'player') { this.lastPlayerHeard = now; this.campTimer = 0; }
    const ap = { x: p.apparentPos.x, z: p.apparentPos.z };
    // the dish turns toward anything it hears
    if (p.perceivedLoudness > 30 || player) { this.lookAt = ap; this.lookSince = now; this.lookUntil = now + 2.2; }
    const loc = this.localise(p, ctx);
    const e: Evidence = { kind: ev.kind, direct: p.direct, dist: dist(h.pos, ap), perceived: p.perceivedLoudness, player, pos: loc.pos, r: loc.r, sourceId: ev.sourceId, path: p.pathLength };
    if (player) {
      if (p.direct && loc.r < 1.5) {
        const ls = this.lastSharp;
        if (ls && now - ls.t > 0.15 && now - ls.t < 1.5) {
          const v = { x: (loc.pos.x - ls.pos.x) / (now - ls.t), z: (loc.pos.z - ls.pos.z) / (now - ls.t) };
          const sp = Math.hypot(v.x, v.z);
          const k = sp > 5 ? 5 / sp : 1;
          this.beliefVel = { x: this.beliefVel.x * 0.4 + v.x * k * 0.6, z: this.beliefVel.z * 0.4 + v.z * k * 0.6 };
        } else if (!ls || now - ls.t >= 1.5) this.beliefVel = { x: 0, z: 0 };
        if (!ls || now - ls.t > 0.15) this.lastSharp = { pos: loc.pos, t: now };
      }
      this.updateBelief(loc.pos, loc.r, now, ev.kind === 'gunshot' || (p.direct && loc.r < 2));
      this.learnRoute(ctx, loc.pos, now);
    }
    // keep the most important evidence of this tick
    if (!this.evidence || this.rank(e) >= this.rank(this.evidence)) this.evidence = e;
  }

  private rank(e: Evidence): number {
    return (e.player ? 100 : 0) + (e.kind === 'gunshot' ? 50 : 0) + (e.direct ? 20 : 0) + e.perceived * 0.1;
  }

  /** Imperfect localisation from what propagate() gives: apparent position, loudness, occlusion, path length. */
  private localise(p: PerceivedSound, ctx: HunterContext): { pos: Vec2; r: number } {
    const h = ctx.hunter;
    const ap = { x: p.apparentPos.x, z: p.apparentPos.z };
    const d = dist(h.pos, ap);
    const loud = p.perceivedLoudness;
    let pos: Vec2, r: number;
    if (p.direct) {
      if (p.event.kind === 'gunshot') return { pos: ap, r: 0.4 }; // muzzle report in line of sight: exact
      const errFrac = Math.min(0.3, Math.max(0.03, 0.03 + (60 - loud) * 0.006));
      const err = d * errFrac;
      r = 0.5 + err;
      pos = this.offset(ap, err * 0.8, ctx);
    } else {
      const remaining = Math.max(0, p.pathLength - d);
      const dir = norm({ x: ap.x - h.pos.x, z: ap.z - h.pos.z });
      const proj = { x: ap.x + dir.x * Math.min(remaining * 0.5, 3), z: ap.z + dir.z * Math.min(remaining * 0.5, 3) };
      r = 1.5 + remaining * 0.45 + p.occlusion * 10 + Math.max(0, 50 - loud) * 0.08;
      if (p.event.kind === 'gunshot' || p.event.kind === 'relay-clunk') r *= 0.6;
      r = Math.min(r, 25);
      pos = this.offset(proj, Math.min(r * 0.2, 2), ctx);
    }
    return { pos: this.snap(ctx, pos), r };
  }

  private offset(p: Vec2, mag: number, ctx: HunterContext): Vec2 {
    const a = ctx.random() * Math.PI * 2, m = mag * Math.sqrt(ctx.random());
    return { x: p.x + Math.cos(a) * m, z: p.z + Math.sin(a) * m };
  }
  private snap(ctx: HunterContext, p: Vec2): Vec2 {
    const nav = ctx.level.nav(ctx.hunter.radius);
    if (nav.isWalkable(p)) return p;
    const k = nav.snap(p, 3);
    return k >= 0 ? nav.center(k) : p;
  }

  private updateBelief(pos: Vec2, r: number, now: number, strong: boolean): void {
    const b = this.belief;
    if (!b) { this.belief = { pos, r, t: now, strong }; return; }
    const ar = agedR(b, now);
    const d = dist(pos, b.pos);
    if (d > ar + r) { this.belief = { pos, r, t: now, strong }; return; } // contradicts: the newest wins
    // consistent evidence: fuse (inverse-variance), so repeated sounds sharpen the fix
    const w1 = 1 / (ar * ar), w2 = 1 / (r * r);
    const fused = { x: (b.pos.x * w1 + pos.x * w2) / (w1 + w2), z: (b.pos.z * w1 + pos.z * w2) / (w1 + w2) };
    this.belief = { pos: fused, r: Math.max(0.4, 1 / Math.sqrt(w1 + w2)), t: now, strong: strong || b.strong };
  }

  private learnRoute(ctx: HunterContext, pos: Vec2, now: number): void {
    const room = roomAt(ctx.level, pos)?.id;
    if (!room) return;
    if (now - (this.lastRoomBump[room] ?? -1e9) >= 3) { this.lastRoomBump[room] = now; bump(this.act.rooms, room, 1, ROOM_CAP); this.tonight.push({ k: 'room', id: room }); }
    if (this.lastHeardRoom && this.lastHeardRoom !== room && now - this.lastHeardRoomT < 25) {
      const from = this.lastHeardRoom;
      let best: string | null = null, bd = Infinity;
      for (const d of ctx.level.def.doorways) {
        if (!((d.a === from && d.b === room) || (d.b === from && d.a === room))) continue;
        const dd = dist(d.at, pos);
        if (dd < bd) { bd = dd; best = d.id; }
      }
      if (best) { bump(this.act.doors, best, 1, DOOR_CAP); this.tonight.push({ k: 'door', id: best }); }
    }
    this.lastHeardRoom = room; this.lastHeardRoomT = now;
  }

  onShotHit(shot: ShotInfo, ctx: HunterContext): void {
    const h = ctx.hunter;
    const now = ctx.time;
    // cadence: time since the previous gunshot it heard (this hit's own report arrives after this call)
    const cls = classifyCadence(now - this.lastGunshot);
    const base = staggerFor(this.act, cls);
    learnCadence(this.act, cls);
    this.tonight.push({ k: 'cadence', c: cls });
    this.brushUntil = 0;
    const isolated = now - this.lastHit >= ISOLATION_WINDOW;
    if (isolated) this.committed = false; // a fresh engagement: the floor applies again
    const d = norm({ x: shot.dir.x, z: shot.dir.z });
    this.staggerDir = d;
    this.hits = this.hits.filter((t) => now - t < STAGGER_WINDOW);
    this.hits.push(now);
    let dur: number;
    if (isolated) {
      // an isolated hit always staggers at least the learned floor (>= 0.9 s); momentum shortens it mid-charge, never below the floor
      this.chain = 1;
      const momentum = h.mode === 'charge' && this.chargeGo ? CHARGE_MOMENTUM : 1;
      dur = Math.max(STAGGER_FLOOR, base * momentum);
    } else {
      // follow-up hits inside the window halve, with no floor but ~0.2 s
      this.chain++;
      dur = Math.max(CHAIN_STAGGER_MIN, this.lastDur * STAGGER_DIMINISH);
    }
    this.lastDur = dur;
    this.lastHit = now;
    if (this.committed) {
      // committed: it flinches and keeps coming
      this.cue(ctx, 'flinch');
      return;
    }
    if (this.chain >= COMMIT_HITS) { this.committed = true; ctx.vocalize('hunter-shriek'); this.cue(ctx, 'commit'); }
    const wasStaggered = h.mode === 'staggered';
    // an isolated point-blank hit (mid-strike, or the shooter right there): it waits the player out afterwards
    this.pointBlank = isolated && (h.mode === 'attack' || (this.belief !== null && now - this.belief.t < 1 && dist(this.belief.pos, h.pos) < 2.5));
    this.staggerEnd = wasStaggered ? Math.max(this.staggerEnd, now + dur) : now + dur;
    this.staggerStart = now;
    this.pushThrough = this.chain >= 2;
    this.hitPos = { ...h.pos };
    // the bullet came from behind the knock-back: a strong directional hint (the report gives the exact fix)
    this.shooter = { x: h.pos.x - d.x * 6, z: h.pos.z - d.z * 6 };
    h.mode = 'staggered';
    this.path = null;
  }

  // ------------------------------------------------------------------ step
  step(ctx: HunterContext, dt: number): void {
    const h = ctx.hunter;
    const now = ctx.time;
    if (!this.headInit) { this.head = h.facing; this.headInit = true; this.phaseUntil = now + 20; }
    this.lastTime = now;
    if (h.mode === 'dormant') this.startRoam(ctx);
    this.posture = 'upright';
    this.stepDb = 0;

    // touch: contact always means attack (never while staggered)
    // (disengaging after an isolated hit it shoulders past instead: it is getting out of the line of fire)
    const disengaging = h.mode === 'investigate' && this.sub === 'retreat';
    let brushed = false;
    if (this.brushUntil > 0) {
      if (now < this.brushUntil) { this.stepBrush(ctx); return; }
      this.endBrush(ctx);
      brushed = true;
    }
    const touch = h.mode !== 'staggered' && h.mode !== 'attack' && !disengaging && !brushed ? ctx.touch() : null;
    if (touch !== null) {
      if (this.huntingNear(ctx)) this.startAttack(ctx, true, h.mode === 'charge');
      else if (touch <= INCIDENTAL_TOUCH) { this.startBrush(ctx); return; }
    }

    this.react(ctx);
    this.campGuard(ctx, dt);

    switch (h.mode) {
      case 'attack': this.stepAttack(ctx); break;
      case 'staggered': this.stepStagger(ctx); break;
      case 'charge': this.stepCharge(ctx); break;
      case 'stalk': this.stepStalk(ctx); break;
      case 'investigate': this.stepInvestigate(ctx); break;
      case 'search': this.stepSearch(ctx); break;
      default: this.stepRoam(ctx); break;
    }

    h.alert = h.mode === 'charge' || h.mode === 'attack' ? 1 : h.mode === 'stalk' ? Math.max(h.alert, 0.8)
      : h.mode === 'staggered' ? h.alert : h.mode === 'investigate' || h.mode === 'search' ? Math.max(0.4, h.alert - 0.02 * dt) : Math.max(0, h.alert - 0.05 * dt);
    h.targetPos = this.goal ? { ...this.goal } : null;
    this.updateHead(ctx, dt);
    h.posture = this.posture;
    h.stepDb = this.stepDb;
    h.staggerDir = h.mode === 'staggered' && this.staggerDir ? { ...this.staggerDir } : null;
  }

  private cue(ctx: HunterContext, c: HunterCue): void { ctx.cue?.(c); }

  /** it is after the player right here: charging, stalking, searching, or a fresh belief close by */
  private huntingNear(ctx: HunterContext): boolean {
    const h = ctx.hunter;
    if (h.mode === 'charge' || h.mode === 'stalk' || h.mode === 'search' || this.committed) return true;
    const b = this.belief;
    return b !== null && ctx.time - b.t < 10 && dist(b.pos, h.pos) < HUNTING_BELIEF_RANGE;
  }

  private startBrush(ctx: HunterContext): void {
    const h = ctx.hunter;
    this.brushUntil = ctx.time + BRUSH_TIME;
    this.path = null;
    ctx.vocalize('hunter-click');
    this.cue(ctx, 'brush');
    this.lookAt = { x: h.pos.x - Math.sin(h.facing), z: h.pos.z - Math.cos(h.facing) }; this.lookSince = ctx.time; this.lookUntil = ctx.time + BRUSH_TIME;
    this.posture = 'listening';
    h.posture = 'listening'; h.stepDb = 0;
  }

  private endBrush(ctx: HunterContext): void {
    const h = ctx.hunter;
    const now = ctx.time;
    const since = this.brushUntil - BRUSH_TIME;
    this.brushUntil = 0;
    if (ctx.touch() !== null) this.startAttack(ctx, true, false);
    else if (this.belief && this.belief.t >= since) { /* it heard the player move during the beat: react() decides */ }
    else {
      this.belief = { pos: { ...h.pos }, r: 2.5, t: now, strong: true };
      this.startSearch(ctx, false);
    }
  }

  /** stopped dead after brushing something: then attack what is still there, or search right here */
  private stepBrush(ctx: HunterContext): void {
    const h = ctx.hunter;
    this.posture = 'listening';
    this.stepDb = 0;
    h.alert = Math.max(h.alert, 0.6);
    h.targetPos = this.goal ? { ...this.goal } : null;
    this.updateHead(ctx, ctx.dt);
    h.posture = this.posture;
    h.stepDb = this.stepDb;
    h.staggerDir = null;
  }
  private setMode(ctx: HunterContext, m: HunterState['mode'], sub: Sub = 'none'): void {
    ctx.hunter.mode = m; this.sub = sub; this.modeStart = ctx.time; this.path = null; this.stuck = 0; this.pauseUntil = 0;
  }

  /** Decide what new evidence means. */
  private react(ctx: HunterContext): void {
    const e = this.evidence;
    this.evidence = null;
    if (!e) return;
    const h = ctx.hunter;
    const now = ctx.time;
    if (h.mode === 'staggered' || h.mode === 'attack') return;
    if (e.player) {
      // a gunshot charges when close, or when the fix is repeated (or it was already on the player); a lone one at 7-15 m locks on instead
      const prevNearShot = this.lastNearShot;
      if (e.kind === 'gunshot' && e.path <= CHARGE_GUNSHOT_RANGE + 5) this.lastNearShot = now;
      const opening = now < this.openingEnd;
      const shotFix = e.kind === 'gunshot' && e.direct && e.dist <= CHARGE_GUNSHOT_RANGE
        && (e.dist <= CHARGE_LONE_RANGE || (!opening && now - prevNearShot < CHARGE_REPEAT_WINDOW));
      // in the opening it does not charge a gunshot from range (only something right on top of it); a sustained run it does
      if (e.kind === 'footstep-run') { if (now - this.runLast > 1.2) this.runSince = now; this.runLast = now; }
      const sprinting = e.kind === 'footstep-run' && now - this.runSince >= OPENING_RUN;
      // a long sprint wakes it: the opening is over
      if (e.kind === 'footstep-run' && now - this.runSince >= OPENING_WAKE_RUN) this.openingEnd = Math.min(this.openingEnd, now);
      const chargeable = (!opening && shotFix)
        || (e.kind === 'footstep-run' && e.direct && e.dist <= 18 && (!opening || sprinting))
        || (e.kind === 'door-slam' && e.direct && e.dist <= 10 && !opening)
        || (e.direct && e.dist <= 3.5 && e.perceived >= 35);
      if (h.mode === 'charge') return; // belief already updated; keeps charging at the fresh fix
      const loud = e.kind === 'gunshot' || e.kind === 'footstep-run' || e.kind === 'door-slam' || e.kind === 'lift-call';
      const flanking = h.mode === 'investigate' && (this.sub === 'retreat' || this.sub === 'regroup' || this.sub === 'approach');
      // it has been shot recently: it will not charge an alert gunman down an open line from afar; it goes round
      const wary = e.kind === 'gunshot' && now - this.lastHit < WARY_TIME && e.dist > WARY_CHARGE_RANGE;
      if (chargeable && wary && !flanking) { this.hunt = true; this.startFlankApproach(ctx); return; }
      if (chargeable && !wary) { this.startCharge(ctx); return; }
      // lying in wait on a learned route: faint, distant footsteps do not draw it out; it lets the player come to it
      if (this.lyingInWait(ctx) && !loud && e.kind !== 'lift-call' && e.kind !== 'panel-denied') {
        if (this.holdSince < 0) this.holdSince = now;
        if (now - this.holdSince < AMBUSH_HOLD && dist(h.pos, this.belief!.pos) > AMBUSH_SPRING) return;
      }
      // distant evidence (and, in the opening, any far loud sound): orient, then come at a walk with listening stops
      // a lone shot (none other in CHARGE_REPEAT_WINDOW s) out of charge range is treated like a distant one: it orients and comes at a walk
      const lone = e.kind === 'gunshot' && now - this.prevPlayerShot >= CHARGE_REPEAT_WINDOW && !(e.direct && e.dist <= 14);
      const far = (e.path > FAR_SHOT_PATH && (e.kind === 'gunshot' || (opening && loud && e.kind !== 'lift-call'))) || lone;
      if (far && !flanking && h.mode !== 'stalk') { this.startDistant(ctx); return; }
      // flanking: belief updated, keep going round; but while it lies in wait any sound springs it
      if (flanking && this.sub !== 'regroup' && !(loud && now - this.modeStart > 1.5)) return;
      const b = this.belief!;
      if (h.mode === 'stalk') return;
      if (b.r <= 4 && dist(h.pos, b.pos) <= 14 && e.kind !== 'lift-call' && e.kind !== 'panel-denied') {
        // a lone shot close by: it locks on audibly (a click toward the shooter), then stalks
        if (e.kind === 'gunshot') { ctx.vocalize('hunter-click'); this.clickAt = now + 2; }
        this.startStalk(ctx); return;
      }
      // in the opening it does not hunt: near evidence is investigated at a walk
      if (opening && (loud || e.kind === 'gunshot')) { this.hunt = false; this.startInvestigate(ctx, 'direct'); return; }
      // a gunshot further off: it does not run down the line of fire; it goes round, quietly and fast
      if (e.kind === 'gunshot' && !flanking) { this.hunt = true; this.startFlankApproach(ctx); return; }
      if (loud) { this.hunt = true; this.startInvestigate(ctx, 'direct'); return; }
      if (h.mode !== 'investigate' || dist(this.goal ?? h.pos, b.pos) > 2) { this.hunt = false; this.startInvestigate(ctx, b.r <= 2.5 ? 'direct' : 'sweep'); }
      return;
    }
    // world sounds: relay hum (clunk) and lift machinery draw it in-fiction (pacing), unless it is busy or just left
    if (now < this.ignoreWorldUntil) return;
    const lift = e.kind === 'lift-machinery' || e.kind === 'lift-arrive';
    const freshPlayer = now - this.lastPlayerHeard < 6;
    const free = h.mode === 'roam' || (h.mode === 'search' && !(this.belief?.strong ?? false));
    // the lift is the loudest thing on the floor: it pulls the Auditor off anything but a live chase
    const liftPull = lift && (h.mode === 'search' || (h.mode === 'investigate' && this.sub !== 'hum')) && !freshPlayer;
    if (!free && !liftPull) return;
    if (e.kind === 'relay-clunk') {
      // it was listening to the player close by and the relay right there clunks: that is where they are
      const relay0 = ctx.level.def.relays.find((r) => r.id === e.sourceId);
      if (relay0 && freshPlayer && h.mode === 'roam' && dist(relay0.pos, h.pos) < 20) {
        this.hunt = false;
        this.belief = { pos: this.snap(ctx, relay0.pos), r: 2.5, t: now, strong: false };
        this.startInvestigate(ctx, 'direct');
        return;
      }
      // learned route: it does not go to the hum; it goes ahead to where the player always goes next
      if (h.mode === 'roam' && this.sub === 'intercept') { this.startRoam(ctx); return; }
      if (this.interceptPlan(ctx)) { this.startRoam(ctx); return; }
      if (this.humVisited[e.sourceId] !== undefined) return;
      this.humId = e.sourceId;
      this.hunt = false;
      // it knows the station: a relay's clunk and hum come from that relay's panel
      const relay = ctx.level.def.relays.find((r) => r.id === e.sourceId);
      const at = relay ? this.snap(ctx, relay.pos) : e.pos;
      this.belief = { pos: at, r: 3, t: now, strong: false };
      this.cue(ctx, 'hum-drawn');
      this.startInvestigate(ctx, 'hum');
    } else if (e.kind === 'lift-machinery' || e.kind === 'lift-arrive') {
      if (h.mode === 'investigate' && this.sub === 'hum' && this.humId === 'lift') return; // already on its way
      // it has swept the lobby once for this ride; only the arrival (a new sound) calls it back
      if (e.kind === 'lift-machinery' && this.humVisited.lift !== undefined && now - this.humVisited.lift < 60) return;
      this.humId = 'lift';
      this.hunt = true;
      // the lift machinery is unmistakable: it heads for the lobby (sanitize keeps it off the locked car door)
      const lobby = ctx.level.def.rooms.find((r) => r.id === ctx.level.def.lift.lobbyRoomId)!.rect;
      this.belief = { pos: this.snap(ctx, { x: (lobby.x0 + lobby.x1) / 2, z: (lobby.z0 + lobby.z1) / 2 }), r: 5, t: now, strong: false };
      this.cue(ctx, 'hum-drawn');
      this.startInvestigate(ctx, 'hum');
    }
  }

  // ------------------------------------------------------------------ roam
  private startRoam(ctx: HunterContext): void {
    this.setMode(ctx, 'roam', 'walk');
    this.committed = false;
    const plan = this.interceptPlan(ctx);
    if (plan) { this.sub = 'intercept'; this.goal = plan.point; plan.since = ctx.time; }
    else this.goal = this.pickRoamGoal(ctx);
    this.listenAt = ctx.time + 10 + ctx.random() * 14;
  }

  private stepRoam(ctx: HunterContext): void {
    const h = ctx.hunter;
    const now = ctx.time;
    if (now >= this.phaseUntil) {
      this.vocalPhase = !this.vocalPhase;
      this.phaseUntil = now + (this.vocalPhase ? 8 + ctx.random() * 8 : 90 + ctx.random() * 60);
    }
    if (this.sub === 'listen' || this.sub === 'ambush') {
      this.posture = 'listening';
      if (now >= this.subUntil) {
        // out-waited on the learned route: it does not try that one again tonight
        if (this.intercept && dist(this.intercept.point, h.pos) < 2) { this.interceptDone[this.intercept.target] = (this.interceptDone[this.intercept.target] ?? 0) + 1; this.intercept = null; }
        this.cue(ctx, 'listening-resume');
        this.sub = 'walk';
        this.goal = this.pickRoamGoal(ctx);
        this.listenAt = now + 8 + ctx.random() * 10;
      }
      return;
    }
    if (this.sub === 'intercept') {
      // on its way to wait on the learned route: brisk and silent, no clicks, no listening stops
      this.stepDb = STEP_DB.silent;
      const plan = this.interceptPlan(ctx);
      if (!plan || now - plan.since > INTERCEPT_TRAVEL_LIMIT) {
        if (plan) this.interceptDone[plan.target] = INTERCEPT_TRIES;
        this.intercept = null; this.sub = 'walk'; this.goal = this.pickRoamGoal(ctx);
        return;
      }
      this.goal = plan.point;
      const r = this.goTo(ctx, plan.point, AUDITOR_SPEED.intercept);
      if (r === 'fail') { this.interceptDone[plan.target] = INTERCEPT_TRIES; this.intercept = null; this.sub = 'walk'; this.goal = this.pickRoamGoal(ctx); return; }
      if (r === 'arrived') { this.holdSince = -1; this.sub = 'ambush'; this.subUntil = now + INTERCEPT_WAIT[0] + ctx.random() * (INTERCEPT_WAIT[1] - INTERCEPT_WAIT[0]); this.cue(ctx, 'listening-stop'); }
      return;
    }
    // roaming it pads softly; in its silent phases softer still, and it does not click at all
    this.stepDb = !this.vocalPhase || this.sub === 'leave' ? STEP_DB.silent : STEP_DB.quiet;
    if (this.vocalPhase && this.sub !== 'leave') this.maybeClick(ctx, 6, 12);
    if (this.sub === 'walk' && now >= this.listenAt) {
      this.sub = 'listen';
      this.subUntil = now + 3 + ctx.random() * 4;
      this.cue(ctx, 'listening-stop');
      return;
    }
    const speed = this.sub === 'leave' ? AUDITOR_SPEED.leave : AUDITOR_SPEED.roam;
    const r = this.goal ? this.goTo(ctx, this.goal, speed) : 'arrived';
    if (r !== 'moving') {
      if (h.roomId) this.visited[h.roomId] = now;
      // interception: it waits on the way to the relay the player always takes next
      const plan = this.sub !== 'leave' ? this.interceptPlan(ctx) : null;
      if (plan) { this.sub = 'intercept'; this.goal = plan.point; plan.since = now; return; }
      // it checks the places it has found the player before (learned hiding): it stands over them and listens
      if (this.checkingSpot && dist(this.checkingSpot, h.pos) < 1.5) {
        this.checkingSpot = null;
        this.sub = 'listen';
        this.subUntil = now + 4 + ctx.random() * 5;
        this.cue(ctx, 'listening-stop');
        return;
      }
      const learned = this.sub !== 'leave' ? this.pickLearnedSpot(ctx) : null;
      if (learned) { this.checkingSpot = learned; this.sub = 'walk'; this.goal = learned; return; }
      // arrived at the doorway it chose to wait beside: wait there
      if (this.ambushPoint && dist(this.ambushPoint, h.pos) < 1.2) {
        this.ambushPoint = null;
        this.sub = 'ambush';
        this.subUntil = now + 8 + ctx.random() * 8;
        this.cue(ctx, 'listening-stop');
        return;
      }
      const amb = this.sub !== 'leave' ? this.pickAmbush(ctx) : null;
      this.ambushPoint = amb;
      this.sub = 'walk';
      this.goal = amb ?? this.pickRoamGoal(ctx);
    }
  }

  /** Echolocation accelerates only when it is closing on a sharp, fresh belief; otherwise rare. */
  private confidenceClick(ctx: HunterContext): void {
    const b = this.belief;
    const now = ctx.time;
    if (!b || now < this.clickAt) return;
    const d = dist(ctx.hunter.pos, b.pos);
    const sharp = agedR(b, now) < 5 && now - b.t < 8;
    if (sharp && d < 16) { ctx.vocalize('hunter-click'); this.clickAt = now + 2 + (d / 16) * 4 + ctx.random(); }
    else this.clickAt = now + 1; // re-check soon, silently
  }

  private maybeClick(ctx: HunterContext, lo: number, hi: number): void {
    if (ctx.time >= this.clickAt) {
      ctx.vocalize('hunter-click');
      this.clickAt = ctx.time + lo + ctx.random() * (hi - lo);
    }
  }

  /** Roam destination: a room weighted by where it has learned the player goes; prefers rooms it has not visited lately. */
  private pickRoamGoal(ctx: HunterContext): Vec2 {
    const h = ctx.hunter;
    const now = ctx.time;
    const rooms = ctx.level.def.rooms;
    const avoid = this.avoidPoints(ctx);
    const weights: number[] = [];
    let sum = 0;
    for (const r of rooms) {
      const c = { x: (r.rect.x0 + r.rect.x1) / 2, z: (r.rect.z0 + r.rect.z1) / 2 };
      // learned routes (from previous nights, plus a little of tonight) bias the patrol
      let w = 1 + 4 * share(this.priorRooms, r.id) + share(this.act.rooms, r.id);
      // having just given up somewhere, it drifts away from there for a while (pacing: a breather)
      if (this.leaveFrom && now < this.leaveUntil && dist(c, this.leaveFrom) < 22) w *= 0.08;
      if (this.isolated(ctx, r.id)) w = 0;
      if (r.id === h.roomId) w *= 0.1;
      const d = dist(c, h.pos);
      // it ranges the far wings: near rooms are rarely chosen
      if (d < 10) w *= 0.2; else if (d > 25) w *= 1.6;
      if (now - (this.visited[r.id] ?? -1e9) < 60) w *= 0.3;
      for (const a of avoid) if (dist(a, c) < CAMP_RADIUS + 4) w *= 0.15;
      weights.push(w); sum += w;
    }
    let x = ctx.random() * sum;
    let pick = rooms[0]!;
    for (let i = 0; i < rooms.length; i++) { x -= weights[i]!; if (x <= 0) { pick = rooms[i]!; break; } }
    const R = pick.rect;
    const p = { x: R.x0 + 1 + ctx.random() * Math.max(0.1, R.x1 - R.x0 - 2), z: R.z0 + 1 + ctx.random() * Math.max(0.1, R.z1 - R.z0 - 2) };
    return this.snap(ctx, p);
  }

  /** A learned hiding/kill spot to patrol to (more likely the more often it found the player there). */
  private pickLearnedSpot(ctx: HunterContext): Vec2 | null {
    const spots = [...this.priorFound, ...this.act.found.filter((s) => s.n >= 1)];
    if (!spots.length) return null;
    let total = 0;
    for (const s of spots) total += s.n;
    if (ctx.random() > Math.min(0.75, 0.2 * total)) return null;
    let x = ctx.random() * total;
    for (const s of spots) { x -= s.n; if (x <= 0) {
      const p = this.snap(ctx, { x: s.x, z: s.z });
      if (dist(p, ctx.hunter.pos) < 3) return null;
      for (const a of this.avoidPoints(ctx)) if (dist(a, p) < CAMP_RADIUS) return null;
      return p;
    } }
    return null;
  }

  /** The level hiding spot nearest p within `radius`, else p. */
  private hideSpotNear(ctx: HunterContext, p: Vec2, radius: number): Vec2 {
    let best: Vec2 = p, bd = radius;
    for (const s of ctx.level.def.hidingSpots) { const d = dist(s.pos, p); if (d < bd) { bd = d; best = { ...s.pos }; } }
    return best;
  }

  /**
   * Learned route: the relay it expects the player to throw next (from the order it heard them on previous nights)
   * and a waiting point just outside the doorway the player takes into that relay's room, well clear of the relay.
   */
  private interceptPlan(ctx: HunterContext): { target: string; prev: string; point: Vec2; since: number } | null {
    const prev = this.relaysHeard[this.relaysHeard.length - 1] ?? 'start';
    const target = predictNextRelay(this.prior, prev, this.relaysHeard);
    if (!target || (this.interceptDone[target] ?? 0) >= INTERCEPT_TRIES) return null;
    if (this.intercept && this.intercept.target === target && this.intercept.prev === prev) return this.intercept;
    const point = this.interceptPoint(ctx, target, prev);
    if (!point) { this.interceptDone[target] = INTERCEPT_TRIES; return null; }
    this.intercept = { target, prev, point, since: ctx.time };
    return this.intercept;
  }

  private lyingInWait(ctx: HunterContext): boolean {
    return ctx.hunter.mode === 'roam' && this.sub === 'ambush' && this.intercept !== null && dist(this.intercept.point, ctx.hunter.pos) < 2;
  }

  private interceptPoint(ctx: HunterContext, target: string, prev: string): Vec2 | null {
    const def = ctx.level.def;
    const relay = def.relays.find((r) => r.id === target);
    if (!relay) return null;
    const lobby = def.rooms.find((r) => r.id === def.lift.lobbyRoomId)!.rect;
    const from = def.relays.find((r) => r.id === prev)?.pos ?? { x: (lobby.x0 + lobby.x1) / 2, z: (lobby.z0 + lobby.z1) / 2 };
    // the doorway into the relay's room on the player's way there (shortest route from where they were, or the one it heard them use)
    let best: { i: number; cost: number } | null = null;
    def.doorways.forEach((d, i) => {
      if ((d.a !== relay.roomId && d.b !== relay.roomId) || d.door?.locked) return;
      const path = ctx.findPath(from, d.at);
      if (!path) return;
      const cost = pathLen(from, path) + dist(d.at, relay.pos) - 3 * Math.min(5, this.prior.doors[d.id] ?? 0);
      if (!best || cost < best.cost) best = { i, cost };
    });
    if (!best) return null;
    const bi = (best as { i: number }).i;
    const d = def.doorways[bi]!;
    const n = ctx.level.doorFrames[bi]!.normal; // a -> b
    const out = d.b === relay.roomId ? { x: -n.x, z: -n.z } : { x: n.x, z: n.z };
    const side = ctx.random() < 0.5 ? -1 : 1;
    const lat = { x: -out.z * side, z: out.x * side };
    const avoid = this.objectivePoints(ctx);
    // beside the doorway on the outside, stepping further out until it is well clear of every relay and the lift panel
    for (let k = 1.6; k <= 8; k += 0.8) {
      const p = this.snap(ctx, { x: d.at.x + out.x * k + lat.x * 1.3, z: d.at.z + out.z * k + lat.z * 1.3 });
      if (avoid.every((a) => dist(a, p) >= CAMP_RADIUS + 1.5) && roomAt(ctx.level, p)?.id !== relay.roomId) return p;
    }
    return null;
  }

  /** Interception: sometimes wait beside a doorway it has learned the player favours. */
  private pickAmbush(ctx: HunterContext): Vec2 | null {
    const ids = ambushDoors(this.act).slice(0, 3);
    if (!ids.length) return null;
    const strength = this.act.doors[ids[0]!]!;
    if (ctx.random() > Math.min(0.6, 0.12 * strength)) return null;
    const d = ctx.level.def.doorways.find((x) => x.id === ids[Math.floor(ctx.random() * ids.length)]);
    if (!d || d.door?.locked) return null;
    const side = ctx.random() < 0.5 ? -1 : 1;
    const off = d.normalAxis === 'x' ? { x: side * 1.4, z: 0 } : { x: 0, z: side * 1.4 };
    const p = this.snap(ctx, { x: d.at.x + off.x, z: d.at.z + off.z });
    for (const a of this.avoidPoints(ctx)) if (dist(a, p) < CAMP_RADIUS) return null;
    return p;
  }

  // ------------------------------------------------------------------ investigate (incl. hum + flank)
  private startInvestigate(ctx: HunterContext, sub: Sub): void {
    const h = ctx.hunter;
    const b = this.belief;
    if (!b) { this.startRoam(ctx); return; }
    if (h.mode !== 'investigate' || this.sub !== sub) this.setMode(ctx, 'investigate', sub);
    this.sub = sub;
    this.path = null;
    this.points = [];
    if (sub === 'sweep') {
      const r = Math.min(agedR(b, ctx.time), 10);
      this.points = [b.pos];
      for (let i = 0; i < 2; i++) this.points.push(this.snap(ctx, this.offset(b.pos, r * 0.7, ctx)));
    }
    this.goal = sub === 'sweep' ? this.points[0]! : b.pos;
  }

  /** Distant evidence: orient (stop, turn, click), then approach at a walk with listening stops. */
  private startDistant(ctx: HunterContext): void {
    const h = ctx.hunter;
    const now = ctx.time;
    this.hunt = false;
    if (!this.belief) { this.startRoam(ctx); return; }
    const already = h.mode === 'investigate' && (this.sub === 'orient' || this.sub === 'distant' || this.sub === 'contact');
    if (already) { this.goal = this.belief.pos; return; } // it keeps coming; the new fix just steers it
    this.setMode(ctx, 'investigate', 'orient');
    this.subUntil = now + ORIENT_TIME[0] + ctx.random() * (ORIENT_TIME[1] - ORIENT_TIME[0]);
    this.goal = this.belief.pos;
    ctx.vocalize('hunter-click');
    this.clickAt = now + DISTANT_CLICK[1];
    this.cue(ctx, 'listening-stop');
  }

  /** while closing on distant evidence it clicks, faster the closer its belief */
  private distantClick(ctx: HunterContext, d: number): void {
    const now = ctx.time;
    if (now < this.clickAt) return;
    ctx.vocalize('hunter-click');
    const f = Math.min(1, d / 40);
    this.clickAt = now + DISTANT_CLICK[0] + f * (DISTANT_CLICK[1] - DISTANT_CLICK[0]) + ctx.random() * 0.8;
  }

  private stepDistant(ctx: HunterContext, b: Belief): void {
    const h = ctx.hunter;
    const now = ctx.time;
    const d = dist(h.pos, b.pos);
    this.goal = b.pos;
    if (this.sub === 'orient' || this.sub === 'contact') {
      this.posture = 'listening';
      this.lookAt = b.pos; this.lookUntil = now + 0.5;
      this.distantClick(ctx, d);
      if (now < this.subUntil) return;
      this.cue(ctx, 'listening-resume');
      if (this.sub === 'contact') {
        // it listened; now it closes in softly (stalk on a sharp, fresh fix, else it sweeps toward the belief)
        if (agedR(b, now) < 4 && now - b.t < 6 && d < 14) this.startStalk(ctx);
        else this.startInvestigate(ctx, 'direct');
        return;
      }
      this.sub = 'distant';
      this.nextStopAt = now + DISTANT_STOP_EVERY[0] + ctx.random() * (DISTANT_STOP_EVERY[1] - DISTANT_STOP_EVERY[0]);
      return;
    }
    // distant: walking toward it, audibly; listening stops on the way
    this.distantClick(ctx, d);
    if (d < FIRST_CONTACT_RANGE && now - this.lastContact > FIRST_CONTACT_EVERY) {
      this.lastContact = now;
      this.sub = 'contact';
      this.subUntil = now + FIRST_CONTACT_TIME[0] + ctx.random() * (FIRST_CONTACT_TIME[1] - FIRST_CONTACT_TIME[0]);
      this.cue(ctx, 'listening-stop');
      return;
    }
    if (now >= this.nextStopAt) {
      this.sub = 'orient';
      this.subUntil = now + DISTANT_STOP_TIME[0] + ctx.random() * (DISTANT_STOP_TIME[1] - DISTANT_STOP_TIME[0]);
      this.cue(ctx, 'listening-stop');
      return;
    }
    const speed = now < this.openingEnd ? AUDITOR_SPEED.roam : AUDITOR_SPEED.investigate;
    if (d < 12) { this.posture = 'low'; this.stepDb = STEP_DB.quiet; }
    if (this.goTo(ctx, b.pos, speed) !== 'moving') this.startSearch(ctx, false);
  }

  private stepInvestigate(ctx: HunterContext): void {
    const now = ctx.time;
    const b = this.belief;
    if (this.sub === 'retreat' || this.sub === 'regroup' || this.sub === 'approach') { this.stepFlank(ctx); return; }
    if (!b) { this.startRoam(ctx); return; }
    if (this.sub === 'orient' || this.sub === 'distant' || this.sub === 'contact') { this.stepDistant(ctx, b); return; }
    this.confidenceClick(ctx);
    if (!this.hunt) this.stepDb = this.sub === 'hum' ? STEP_DB.silent : STEP_DB.quiet;
    if (this.sub === 'hum') {
      if (now < this.pauseUntil) { this.posture = 'listening'; return; }
      if (this.pauseUntil > 0 && now >= this.pauseUntil) {
        // listened at the hum long enough: leave (no camping)
        this.pauseUntil = 0;
        if (this.humId) this.humVisited[this.humId] = now;
        this.ignoreWorldUntil = now + 20;
        this.startRoam(ctx);
        return;
      }
      const r = this.goTo(ctx, b.pos, this.hunt ? AUDITOR_SPEED.hunt : AUDITOR_SPEED.investigate);
      if (r !== 'moving') {
        if (this.humId === 'lift') { this.humVisited.lift = now; this.startAreaSearch(ctx, ctx.level.def.lift.lobbyRoomId); return; }
        this.pauseUntil = now + 5 + ctx.random() * 5;
      }
      return;
    }
    if (this.sub === 'direct') {
      this.goal = b.pos;
      let speed: number = this.hunt || (b.strong && now - b.t < 6) ? AUDITOR_SPEED.hunt : AUDITOR_SPEED.investigate;
      if (!this.hunt && dist(ctx.hunter.pos, b.pos) < 12) { speed = AUDITOR_SPEED.sweep; this.stepDb = STEP_DB.quiet; this.posture = 'low'; }
      // intercept a running player: aim ahead along its heard track
      let target = b.pos;
      const vs = Math.hypot(this.beliefVel.x, this.beliefVel.z);
      if (this.hunt && now - b.t < 1.5 && vs > 2) {
        const lead = Math.min(3, dist(ctx.hunter.pos, b.pos) / AUDITOR_SPEED.hunt);
        target = this.snap(ctx, { x: b.pos.x + this.beliefVel.x * lead, z: b.pos.z + this.beliefVel.z * lead });
      }
      if (this.goTo(ctx, target, speed) !== 'moving') this.startSearch(ctx, false);
      return;
    }
    // sweep
    const g = this.points[0];
    if (!g) { this.startSearch(ctx, false); return; }
    this.goal = g;
    this.stepDb = STEP_DB.silent; this.posture = 'low';
    if (this.goTo(ctx, g, AUDITOR_SPEED.sweep) !== 'moving') this.points.shift();
  }

  /** After a stagger: back off out of the line of fire, wait, then come back by a different route. */
  private startFlank(ctx: HunterContext): void {
    const h = ctx.hunter;
    const shooter = this.belief && ctx.time - this.belief.t < 8 ? this.belief.pos : this.shooter ?? h.pos;
    this.shooter = shooter;
    let best: Vec2 | null = null, bestS = -Infinity;
    const nav = ctx.level.nav(h.radius);
    const a0 = ctx.random() * Math.PI * 2;
    for (let i = 0; i < 14; i++) {
      const a = a0 + (i / 14) * Math.PI * 2;
      const rr = 3 + ctx.random() * 5;
      const c = { x: h.pos.x + Math.cos(a) * rr, z: h.pos.z + Math.sin(a) * rr };
      const k = nav.snap(c, 1);
      if (k < 0) continue;
      const q = nav.center(k);
      if (this.isolated(ctx, roomAt(ctx.level, q)?.id ?? '')) continue;
      const path = ctx.findPath(h.pos, q);
      if (!path) continue;
      const pl = pathLen(h.pos, path);
      if (pl > 16) continue;
      const hidden = !ctx.lineOfSight(q, shooter);
      // out of the line of fire, but not far: it means to come back
      const s = (hidden ? 20 : 0) + Math.min(dist(q, shooter), 12) - 0.8 * pl + ctx.random() * 2;
      if (s > bestS) { bestS = s; best = q; }
    }
    this.setMode(ctx, 'investigate', 'retreat');
    this.hunt = false;
    this.goal = best ?? h.pos;
    this.cue(ctx, 'flank-begin');
  }

  /** Hunt a distant shooter: approach from a different side than the line of fire, at pace, quietly. */
  private startFlankApproach(ctx: HunterContext): void {
    this.hitPos = { ...ctx.hunter.pos };
    this.shooter = this.belief ? { ...this.belief.pos } : null;
    this.setMode(ctx, 'investigate', 'approach');
    this.goal = this.pickApproach(ctx);
    this.cue(ctx, 'flank-begin');
  }

  private stepFlank(ctx: HunterContext): void {
    const h = ctx.hunter;
    const now = ctx.time;
    this.posture = 'low';
    this.stepDb = STEP_DB.quiet;
    if (this.sub === 'retreat') {
      if (!this.goal || this.goTo(ctx, this.goal, AUDITOR_SPEED.retreat) !== 'moving') {
        this.sub = 'regroup';
        // after being shot point blank it lies in wait, silent, out of the line of fire: the player has to move first
        this.subUntil = now + (this.pointBlank ? 15 + ctx.random() * 20 : 0.8 + ctx.random() * 1.5);
      }
      return;
    }
    if (this.sub === 'regroup') {
      this.posture = 'listening';
      if (now < this.subUntil) return;
      // it lay in wait after a point-blank hit and the player out-waited it in silence: it gives up and leaves the area
      if (this.pointBlank && now - this.lastPlayerHeard > now - this.modeStart) { this.pointBlank = false; this.giveUp(ctx); return; }
      this.goal = this.pickApproach(ctx);
      this.sub = 'approach';
      if (!this.goal) { this.startSearch(ctx, false); return; }
      return;
    }
    // approach via the alternative doorway, then investigate the belief from there
    if (!this.goal || this.goTo(ctx, this.goal, this.hunt ? AUDITOR_SPEED.hunt : AUDITOR_SPEED.flank) !== 'moving' || now - this.modeStart > 25) {
      const b = this.belief;
      if (b && agedR(b, now) < 6 && dist(h.pos, b.pos) < 14) this.startStalk(ctx);
      else this.startSearch(ctx, false);
    }
  }

  /** A doorway near the shooter's estimated position that approaches from a different direction than the hit came from. */
  private pickApproach(ctx: HunterContext): Vec2 | null {
    const h = ctx.hunter;
    const S = this.belief?.pos ?? this.shooter;
    if (!S) return null;
    const from = this.hitPos ?? h.pos;
    const base = Math.atan2(from.z - S.z, from.x - S.x);
    let best: Vec2 | null = null, bestS = -Infinity;
    for (const d of ctx.level.def.doorways) {
      if (d.door?.locked) continue;
      const dd = dist(d.at, S);
      if (dd < 3 || dd > 16) continue;
      const ang = Math.abs(wrapAngle(Math.atan2(d.at.z - S.z, d.at.x - S.x) - base));
      if (ang < 0.9) continue;
      const s = ang * 3 - Math.abs(dd - 7) * 0.4 + ctx.random();
      if (s > bestS) { bestS = s; best = { ...d.at }; }
    }
    return best ? this.snap(ctx, best) : S;
  }

  // ------------------------------------------------------------------ stalk
  private startStalk(ctx: HunterContext): void {
    this.setMode(ctx, 'stalk');
    this.frozenSince = -1;
    this.cue(ctx, 'stalk-begin');
  }

  private stepStalk(ctx: HunterContext): void {
    const now = ctx.time;
    const b = this.belief;
    if (!b) { this.startSearch(ctx, false); return; }
    this.posture = 'low';
    this.stepDb = STEP_DB.stalk;
    this.goal = b.pos;
    if (dist(ctx.hunter.pos, b.pos) > 16) { this.hunt = false; this.startInvestigate(ctx, 'direct'); return; }
    const quiet = now - this.lastPlayerHeard;
    // the opening: it circles at a distance, listening and clicking; it does not close in yet
    if (now < this.openingEnd && now - this.lastPlayerShot < OPENING_WARY && dist(ctx.hunter.pos, b.pos) < OPENING_HOLD) {
      this.posture = 'listening';
      if (now >= this.clickAt) { ctx.vocalize('hunter-click'); this.clickAt = now + 7 + ctx.random() * 5; }
      if (quiet > 14) { b.strong = true; this.startSearch(ctx, true); return; }
      // the player comes toward it: it gives ground, softly, keeping its distance
      const h = ctx.hunter;
      const d = dist(h.pos, b.pos);
      if (d < OPENING_HOLD - 2) {
        const away = norm({ x: h.pos.x - b.pos.x, z: h.pos.z - b.pos.z });
        const to = this.snap(ctx, { x: h.pos.x + away.x * 3, z: h.pos.z + away.z * 3 });
        this.posture = 'low';
        this.stepDb = STEP_DB.stalk;
        this.goTo(ctx, to, AUDITOR_SPEED.sway);
      }
      return;
    }
    if (quiet < 1.2) {
      if (this.frozenSince >= 0) { this.cue(ctx, 'stalk-creep'); this.frozenSince = -1; }
      // creeping on someone it can hear: a click now and then, faster the closer it gets (you can know it is there)
      const dd = dist(ctx.hunter.pos, b.pos);
      if (now >= this.clickAt && dd < 12) { ctx.vocalize('hunter-click'); this.clickAt = now + 2.5 + (dd / 12) * 4 + ctx.random(); }
      if (this.goTo(ctx, b.pos, AUDITOR_SPEED.stalk) !== 'moving') { this.belief!.strong = true; this.startSearch(ctx, true); }
      return;
    }
    // the player went silent: so does it
    this.posture = 'listening';
    if (this.frozenSince < 0) { this.frozenSince = now; this.freezeLimit = 6 + ctx.random() * 8; this.cue(ctx, 'stalk-freeze'); }
    if (now - this.frozenSince > this.freezeLimit) { b.strong = true; this.startSearch(ctx, true); }
  }

  // ------------------------------------------------------------------ charge
  private startCharge(ctx: HunterContext): void {
    this.setMode(ctx, 'charge');
    this.swaySide = ctx.random() < 0.5 ? -1 : 1;
    this.chargeGo = false;
    ctx.vocalize('hunter-shriek');
    this.cue(ctx, 'charge-windup');
  }

  private stepCharge(ctx: HunterContext): void {
    const now = ctx.time;
    const b = this.belief;
    if (!b) { this.startSearch(ctx, false); return; }
    this.goal = b.pos;
    const t = now - this.modeStart;
    if (t < CHARGE_WINDUP) {
      // wind-up: it rears and sways (never faster than a walk, never toward the player)
      this.posture = 'windup';
      ctx.faceToward(b.pos);
      const h = ctx.hunter;
      const d = norm({ x: b.pos.x - h.pos.x, z: b.pos.z - h.pos.z });
      const side = this.swaySide * (t < CHARGE_WINDUP * 0.5 ? 1 : -1);
      ctx.moveToward({ x: h.pos.x - d.z * side - d.x * 0.3, z: h.pos.z + d.x * side - d.z * 0.3 }, AUDITOR_SPEED.sway);
      return;
    }
    if (!this.chargeGo) { this.chargeGo = true; this.cue(ctx, 'charge-go'); }
    this.posture = 'lunge';
    this.stepDb = STEP_DB.charge;
    // close on a fresh, sharp fix: go straight into the strike wind-up (it lunges during it)
    if (now - b.t < 0.4 && b.r < 1.5 && dist(ctx.hunter.pos, b.pos) < 1.6) { this.startAttack(ctx, false, true); return; }
    // lead a moving target (from its own successive fixes)
    const lead = Math.min(1.2, dist(ctx.hunter.pos, b.pos) / AUDITOR_SPEED.charge);
    const aim = now - b.t < 1 ? this.snap(ctx, { x: b.pos.x + this.beliefVel.x * lead, z: b.pos.z + this.beliefVel.z * lead }) : b.pos;
    const r = this.goTo(ctx, aim, AUDITOR_SPEED.charge, 0.4);
    if (r !== 'moving' || agedR(b, now) > 6 || t > 10) { b.strong = true; this.startSearch(ctx, true); }
  }

  // ------------------------------------------------------------------ attack
  private startAttack(ctx: HunterContext, touched = true, fast = false): void {
    const h = ctx.hunter;
    // from a charge (shrieked) or committed it strikes fast; arriving out of silence it gives a longer tell
    this.attackWindup = fast || this.committed ? ATTACK_WINDUP : ATTACK_WINDUP_QUIET;
    this.setMode(ctx, 'attack');
    ctx.vocalize('hunter-breath');
    this.cue(ctx, 'found-player');
    // it infers the hiding place: where it touched someone next to a hiding spot, it remembers the spot itself
    if (touched) { const spot = this.hideSpotNear(ctx, h.pos, 2.5); addSpot(this.act.found, spot, 1); this.tonight.push({ k: 'found', p: spot }); }
  }

  private stepAttack(ctx: HunterContext): void {
    const h = ctx.hunter;
    this.posture = 'windup';
    // it tracks what it hears during the wind-up (a lunge), so a player cannot just step aside
    const b = this.belief;
    if (b && ctx.time - b.t < 0.5 && b.r < 2) { ctx.moveToward(b.pos, AUDITOR_SPEED.lunge); ctx.faceToward(b.pos); }
    if (ctx.time - this.modeStart >= this.attackWindup) {
      const killed = ctx.strike();
      this.committed = false;
      if (!killed) {
        const f = { x: -Math.sin(h.facing), z: -Math.cos(h.facing) };
        this.belief = { pos: this.snap(ctx, { x: h.pos.x + f.x, z: h.pos.z + f.z }), r: 2.5, t: ctx.time, strong: true };
        this.startSearch(ctx, false);
      }
    }
  }

  // ------------------------------------------------------------------ stagger
  private stepStagger(ctx: HunterContext): void {
    const h = ctx.hunter;
    const now = ctx.time;
    this.posture = 'recoil';
    const t = now - this.staggerStart;
    const d = this.staggerDir;
    if (d && t < 0.35 && !this.pushThrough) ctx.moveToward({ x: h.pos.x + d.x * 2, z: h.pos.z + d.z * 2 }, AUDITOR_SPEED.recoil);
    else if (this.pushThrough && this.belief) { this.posture = 'lunge'; this.goTo(ctx, this.belief.pos, AUDITOR_SPEED.push); }
    if (this.belief) ctx.faceToward(this.belief.pos);
    if (now >= this.staggerEnd) {
      const b = this.belief;
      if (this.committed) {
        // committed: straight back in. Right there: strike; in earshot: a (shrieked) charge; else it has lost them
        if (b && now - b.t < 2 && dist(h.pos, b.pos) < 3.5) this.startAttack(ctx, false, true);
        else if (b && now - b.t < 4 && dist(h.pos, b.pos) < 20) this.startCharge(ctx);
        else { this.committed = false; this.startFlank(ctx); }
      } else if (this.pushThrough && b && now - b.t < 1 && dist(h.pos, b.pos) < 3) this.startAttack(ctx, false, true);
      else this.startFlank(ctx);
    }
  }

  // ------------------------------------------------------------------ search
  private startSearch(ctx: HunterContext, lost: boolean): void {
    const h = ctx.hunter;
    const now = ctx.time;
    const b = this.belief;
    const center = b ? b.pos : h.pos;
    const r = b ? Math.min(agedR(b, now), 12) : 6;
    if (lost && b) {
      this.cue(ctx, 'lost-player');
      const spot = this.hideSpotNear(ctx, center, 5);
      addSpot(this.act.lost, spot, 1);
      this.tonight.push({ k: 'lost', p: spot });
    }
    this.committed = false;
    this.setMode(ctx, 'search');
    const pts: Vec2[] = [];
    // learned places first: weighted by how often, discounted by distance from where it lost them
    const learned = [...this.act.found.map((s) => ({ p: { x: s.x, z: s.z }, n: s.n * 1.5 })), ...this.act.lost.map((s) => ({ p: { x: s.x, z: s.z }, n: s.n }))]
      .filter((s) => dist(s.p, center) < 40 && s.n >= 0.6)
      .sort((a, b2) => b2.n / (1 + dist(b2.p, center) / 12) - a.n / (1 + dist(a.p, center) / 12));
    for (const s of learned) {
      if (pts.length >= 3) break;
      if (pts.some((q) => dist(q, s.p) < 2)) continue;
      pts.push(this.snap(ctx, s.p));
    }
    const spots = ctx.level.def.hidingSpots.filter((s) => dist(s.pos, center) < Math.max(10, r + 5) && !this.isolated(ctx, s.roomId))
      .sort((a, c) => dist(a.pos, center) - dist(c.pos, center));
    let added = 0;
    for (const s of spots) {
      if (added >= 2) break;
      if (ctx.random() < 0.35) continue;
      if (pts.some((q) => dist(q, s.pos) < 2)) continue;
      pts.push(this.snap(ctx, s.pos)); added++;
    }
    // sweep: the centre, then a ring close around it (passes within touch of anyone crouched there), then wider
    const rest: Vec2[] = [center];
    const a0 = ctx.random() * Math.PI * 2;
    const ring = Math.min(2.2, Math.max(1.2, r * 0.4));
    for (let i = 0; i < 3; i++) rest.push(this.snap(ctx, { x: center.x + Math.cos(a0 + i * 2.1) * ring, z: center.z + Math.sin(a0 + i * 2.1) * ring }));
    rest.push(this.snap(ctx, this.offset(center, r * 0.8, ctx)));
    const nl = Math.min(3, learned.length, pts.length);
    const ordered = [...pts.slice(0, nl), ...orderNearest(h.pos, [...pts.slice(nl), ...rest])];
    this.points = ordered.slice(0, 7);
    this.learnedLeft = nl;
    this.searchEnd = now + 30 + ctx.random() * 15;
    this.pauseUntil = 0;
    this.goal = this.points[0] ?? null;
  }

  /** Patience pays: it gives up on the player, goes quiet and drifts well away from where it lost them for a while. */
  private giveUp(ctx: HunterContext): void {
    const now = ctx.time;
    this.cue(ctx, 'give-up');
    this.leaveFrom = this.belief ? { ...this.belief.pos } : { ...ctx.hunter.pos };
    this.leaveUntil = now + GIVE_UP_LEAVE;
    this.belief = null;
    this.vocalPhase = false; this.phaseUntil = now + 25 + ctx.random() * 25;
    this.startRoam(ctx);
  }

  /** Sweep a whole room (the lift lobby during the finale): a grid of points, nearest first. */
  private startAreaSearch(ctx: HunterContext, roomId: string): void {
    const room = ctx.level.def.rooms.find((r) => r.id === roomId);
    if (!room) { this.startSearch(ctx, false); return; }
    this.setMode(ctx, 'search');
    const R = room.rect;
    const pts: Vec2[] = [];
    const nx = Math.max(1, Math.round((R.x1 - R.x0) / 3.5)), nz = Math.max(1, Math.round((R.z1 - R.z0) / 3.5));
    for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++) {
      const p = { x: R.x0 + ((i + 0.5) / nx) * (R.x1 - R.x0) + (ctx.random() - 0.5), z: R.z0 + ((j + 0.5) / nz) * (R.z1 - R.z0) + (ctx.random() - 0.5) };
      pts.push(this.snap(ctx, p));
    }
    this.points = orderNearest(ctx.hunter.pos, pts);
    this.searchEnd = ctx.time + 30;
    this.goal = this.points[0] ?? null;
  }

  private stepSearch(ctx: HunterContext): void {
    const now = ctx.time;
    if (now >= this.searchEnd || !this.points.length) {
      this.giveUp(ctx);
      return;
    }
    if (now < this.pauseUntil) {
      this.posture = 'listening';
      return;
    }
    if (this.pauseUntil > 0) { this.pauseUntil = 0; this.points.shift(); this.learnedLeft = Math.max(0, this.learnedLeft - 1); if (!this.points.length) return; }
    this.confidenceClick(ctx);
    this.stepDb = STEP_DB.silent; // searching, it pads silently from spot to spot
    const g = this.points[0]!;
    this.goal = g;
    // a place it has found the player before: it goes straight there, quickly
    const speed = this.learnedLeft > 0 ? AUDITOR_SPEED.investigate : AUDITOR_SPEED.search;
    if (this.goTo(ctx, g, speed) !== 'moving') this.pauseUntil = now + 1.2 + ctx.random() * 1.5;
  }

  // ------------------------------------------------------------------ no camping
  /** Points it must not camp: relays the player has thrown (hums) and the lift panel. */
  private objectivePoints(ctx: HunterContext): Vec2[] {
    return [...ctx.level.def.relays.map((r) => r.pos), ctx.level.def.lift.panelPos];
  }
  private avoidPoints(ctx: HunterContext): Vec2[] {
    const now = ctx.time;
    const out: Vec2[] = [];
    if (this.campPoint && now < this.ignoreWorldUntil) out.push(this.campPoint);
    for (const r of ctx.level.def.relays) if (this.humVisited[r.id] !== undefined && now - this.humVisited[r.id]! < 90) out.push(r.pos);
    return out;
  }

  private campGuard(ctx: HunterContext, dt: number): void {
    const h = ctx.hunter;
    let near: Vec2 | null = null;
    for (const p of this.objectivePoints(ctx)) if (dist(p, h.pos) < CAMP_RADIUS) near = p;
    if (!near || ctx.time - this.lastPlayerHeard < 0.05) { this.campTimer = 0; return; }
    this.campTimer += dt;
    if (this.campTimer > CAMP_LIMIT && (h.mode !== 'roam' || this.sub !== 'leave') && h.mode !== 'staggered' && h.mode !== 'attack' && h.mode !== 'charge') {
      this.campPoint = near;
      this.ignoreWorldUntil = ctx.time + 30;
      this.setMode(ctx, 'roam', 'leave');
      // leave: a destination well away from it
      let g = this.pickRoamGoal(ctx);
      for (let i = 0; i < 6 && dist(g, near) < CAMP_RADIUS + 10; i++) g = this.pickRoamGoal(ctx);
      this.goal = g;
      this.cue(ctx, 'give-up');
    }
  }

  // ------------------------------------------------------------------ head + movement helpers
  private updateHead(ctx: HunterContext, dt: number): void {
    const h = ctx.hunter;
    const now = ctx.time;
    let want = h.facing;
    if (this.lookAt && now < this.lookUntil) {
      want = yawOf({ x: this.lookAt.x - h.pos.x, z: this.lookAt.z - h.pos.z });
      // the body follows the dish after a beat when it is not walking somewhere
      const still = Math.hypot(h.vel.x, h.vel.z) < 0.3;
      if (still && now - this.lookSince > 0.4 && h.mode !== 'attack' && h.mode !== 'staggered' && h.mode !== 'charge') ctx.faceToward(this.lookAt);
    } else if (this.posture === 'listening') {
      want = h.facing + Math.sin(now * 0.9) * 0.9;
    }
    const rel = Math.max(-1.9, Math.min(1.9, wrapAngle(want - h.facing)));
    const target = h.facing + rel;
    const diff = wrapAngle(target - this.head);
    const maxTurn = 9 * dt;
    this.head = wrapAngle(this.head + Math.max(-maxTurn, Math.min(maxTurn, diff)));
    h.headYaw = this.head;
  }

  /** Rooms only reachable through locked doors (the lift car before it arrives). */
  private isolated(ctx: HunterContext, roomId: string): boolean {
    if (!roomId) return false;
    const def = ctx.level.def;
    let any = false;
    for (const d of def.doorways) {
      if (d.a !== roomId && d.b !== roomId) continue;
      any = true;
      const st = ctx.world.doors.find((s) => s.doorwayId === d.id);
      if (!st || !st.locked) return false;
    }
    return any;
  }

  /** Never path into a room behind a locked door, never lean on a locked door. */
  private sanitize(ctx: HunterContext, g: Vec2): Vec2 {
    for (const st of ctx.world.doors) {
      if (!st.locked) continue;
      const fr = ctx.level.doorFrames[st.index]!;
      const dw = ctx.level.def.doorways[st.index]!;
      const mid = { x: (fr.a.x + fr.b.x) / 2, z: (fr.a.z + fr.b.z) / 2 };
      const room = roomAt(ctx.level, g)?.id ?? '';
      const inside = room === dw.a ? this.isolated(ctx, dw.a) : room === dw.b ? this.isolated(ctx, dw.b) : false;
      if (inside || dist(g, mid) < 1.6) {
        const toward = this.isolated(ctx, dw.b) ? -1 : 1; // normal points a -> b
        return this.snap(ctx, { x: mid.x - fr.normal.x * 1.8 * toward, z: mid.z - fr.normal.z * 1.8 * toward });
      }
    }
    return g;
  }

  private goTo(ctx: HunterContext, goal: Vec2, speed: number, repathEvery = 2): 'moving' | 'arrived' | 'fail' {
    const h = ctx.hunter;
    const now = ctx.time;
    const g = this.sanitize(ctx, goal);
    if (dist(h.pos, g) < 0.6) { this.path = null; return 'arrived'; }
    if (!this.path || !this.pathGoal || dist(this.pathGoal, g) > 0.75 || now >= this.repathAt) {
      this.path = ctx.findPath(h.pos, g);
      this.pathGoal = { ...g };
      this.repathAt = now + repathEvery;
      if (!this.path) return 'fail';
      if (this.walkingCentred(ctx)) this.path = this.centrePath(ctx, h.pos, this.path);
    }
    while (this.path.length && dist(h.pos, this.path[0]!) < 0.4) this.path.shift();
    if (!this.path.length) return 'arrived';
    if (dist(h.pos, this.progPos) > 0.3) { this.progPos = { ...h.pos }; this.progT = now; this.stuck = 0; }
    if (now - this.progT > 2.5) {
      this.progT = now; this.path = null;
      if (++this.stuck >= 2) { this.stuck = 0; return 'fail'; }
      return 'moving';
    }
    ctx.moveToward(this.path[0]!, speed);
    return 'moving';
  }

  /** walking somewhere, not closing on a belief of the player: it keeps to the middle of corridors and rooms */
  private walkingCentred(ctx: HunterContext): boolean {
    const h = ctx.hunter;
    if (h.mode === 'roam') return true;
    if (h.mode !== 'investigate') return false;
    const b = this.belief;
    return !b || dist(h.pos, b.pos) > 8 || this.sub === 'hum';
  }

  /**
   * Re-centre a path: resample it every 0.5 m and pull each point to where it has WALL_CLEARANCE from walls
   * (a nav grid of that radius) when that is within 1.2 m and the line from the previous point stays clear.
   * Doorways narrower than that keep their points (it goes through them as before).
   */
  private centrePath(ctx: HunterContext, from: Vec2, path: Vec2[]): Vec2[] {
    const wide = ctx.level.nav(WALL_CLEARANCE);
    const nav = ctx.level.nav(ctx.hunter.radius);
    const out: Vec2[] = [];
    let prev = from;
    let a = from;
    for (let i = 0; i < path.length; i++) {
      const b = path[i]!;
      const L = dist(a, b);
      const n = Math.max(1, Math.ceil(L / 0.5));
      for (let k = 1; k <= n; k++) {
        const p = { x: a.x + ((b.x - a.x) * k) / n, z: a.z + ((b.z - a.z) * k) / n };
        let q = p;
        if (k < n || i < path.length - 1) {
          if (!wide.isWalkable(p)) {
            const c = wide.snap(p, 1.2);
            if (c >= 0) { const cc = wide.center(c); if (dist(cc, p) <= 1.2 && nav.clearLine(prev, cc)) q = cc; }
          }
        }
        if (!nav.clearLine(prev, q)) q = p;
        out.push(q);
        prev = q;
      }
      a = b;
    }
    return out;
  }

  // ------------------------------------------------------------------ memory
  /** the memory with tonight's competence evidence added (pure: tonight's score is not stored in `mem` itself) */
  serialize(): JsonValue {
    const m = JSON.parse(JSON.stringify(this.mem)) as MemoryData;
    // tonight's lessons about places and cadence, kept in proportion to how long the night lasted
    const w = learnWeight(this.lastTime);
    if (w > 0) for (const l of this.tonight) {
      if (l.k === 'cadence') learnCadence(m, l.c, w);
      else if (l.k === 'room') bump(m.rooms, l.id, w, ROOM_CAP);
      else if (l.k === 'door') bump(m.doors, l.id, w, DOOR_CAP);
      else addSpot(l.k === 'found' ? m.found : m.lost, l.p, w);
    }
    m.skill = Math.min(SKILL_CAP, m.skill + nightScore(this.relaysHeard.length, this.liftHeard, this.lastTime));
    return toJson(m);
  }
  deserialize(data: JsonValue): void {
    const m = parseMemory(data);
    this.mem = m ? decayForNewNight(m) : emptyMemory();
    this.act = effectiveMemory(this.mem);
    this.prior = JSON.parse(JSON.stringify(this.act)) as MemoryData;
    this.priorRooms = { ...this.act.rooms };
    this.priorFound = this.act.found.map((s) => ({ ...s }));
  }
  /** read-only view for tests / debug */
  get memory(): Readonly<MemoryData> { return this.mem; }
  get beliefState(): Readonly<Belief> | null { return this.belief; }
}

function pathLen(from: Vec2, path: Vec2[]): number {
  let L = 0, a = from;
  for (const p of path) { L += dist(a, p); a = p; }
  return L;
}

function orderNearest(from: Vec2, pts: Vec2[]): Vec2[] {
  const left = [...pts];
  const out: Vec2[] = [];
  let at = from;
  while (left.length) {
    let bi = 0;
    for (let i = 1; i < left.length; i++) if (dist(at, left[i]!) < dist(at, left[bi]!)) bi = i;
    at = left.splice(bi, 1)[0]!;
    out.push(at);
  }
  return out;
}
