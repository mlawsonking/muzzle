/**
 * The Descent, played by bots.
 *  - DescentBot: follows every instruction correctly (the reference run; times the prologue).
 *  - `mistake` variants make one specific wrong move, to drive each fail state:
 *      'move-on-pass'  (beat 4) walks while it passes            -> 'f_heard'
 *      'no-shoot'      (beat 5) never shoots the charge           -> 'f_shoot'
 *      'turret'        (beat 5) stands and keeps firing            -> 'f_cannot'
 *      'leave-door'    (beat 5) goes through the door, leaves it open -> 'f_door'
 *      'stay-out'      (beat 7) does not get in when the lift opens -> 'f_board'
 *      'fire-in-lift'  (beat 7) fires while waiting for the lift   -> 'f_heard' (it charges)
 *    A mistake bot makes its mistake once (on its first attempt at that beat) and then plays correctly, so the
 *    run also shows the checkpoint and the retry.
 * Fairness: like every bot it sees only a BotObservation (its own state, the level plan, sounds as heard, the line
 * on screen); it never reads the World or the hunter's true position.
 *
 * `runDescent` plays the whole prologue with checkpoints exactly as the game does: on a fail it lets
 * DESCENT_FAIL_TICKS pass (the fade) and re-creates the world at the failed beat.
 */
import {
  createDescentWorld, DESCENT_END_TICKS, DESCENT_FAIL_TICKS, descentOf, DT, makeInput, NEUTRAL_INPUT, step, vmath,
  type DescentFail, type DescentLine, type Input, type SimEvent, type Vec2, type World,
} from '../sim';
import { observe } from './harness';
import type { Bot, BotObservation } from './types';

const { wrapAngle, yawOf } = vmath;

export type DescentMistake = 'move-on-pass' | 'no-shoot' | 'turret' | 'leave-door' | 'stay-out' | 'fire-in-lift';

type Step =
  | { k: 'go'; to: Vec2; run?: boolean }
  | { k: 'face'; yaw: number }
  | { k: 'faceAt'; at: Vec2 }
  | { k: 'fire' }
  | { k: 'use' }
  | { k: 'hold-use' }
  | { k: 'reload' }
  | { k: 'wait'; until: (o: BotObservation, b: DescentBot) => boolean }
  | { k: 'pause'; s: number };

export class DescentBot implements Bot {
  readonly name: string;
  private plan: Step[] = [];
  private planBeat = -1;
  private planAttempt = -1;
  private i = 0;
  private stepAt = 0;
  private prevFire = false;
  private prevUse = false;
  private prevReload = false;
  /** latest hunter sound heard (apparent position) */
  heardAt: Vec2 | null = null;
  heardTime = -1e9;
  shriekTime = -1e9;
  /** completed attempts per beat (the world restarts on a fail) */
  attempts = new Map<number, number>();
  private mistakeDone = false;
  private doing = 'start';

  /**
   * @param mistake one wrong move to make (see the header), or null
   * @param pace 'human' approximates a first-time player who follows the lines: it stops to read each new line
   *   (2 s), walks at 70 % and pauses 1.5 s at each waypoint in the dark. Used only to estimate the length.
   */
  constructor(readonly mistake: DescentMistake | null = null, readonly pace: 'bot' | 'human' = 'bot') { this.name = mistake ? `descent:${mistake}` : 'descent'; }
  private lastLine: string | null = null;
  private readUntil = -1;
  state(): string { return this.doing; }

  /** call when the harness restarts a beat from its checkpoint */
  restarted(beat: number): void {
    this.attempts.set(beat, (this.attempts.get(beat) ?? 0) + 1);
    this.planBeat = -1;
    this.heardAt = null; this.heardTime = -1e9; this.shriekTime = -1e9;
  }

  private mistakeNow(beat: number): DescentMistake | null {
    if (!this.mistake || this.mistakeDone) return null;
    const want: Record<DescentMistake, number> = { 'move-on-pass': 4, 'no-shoot': 5, turret: 5, 'leave-door': 5, 'stay-out': 7, 'fire-in-lift': 7 };
    return want[this.mistake] === beat && (this.attempts.get(beat) ?? 0) === 0 ? this.mistake : null;
  }

  private build(beat: number): Step[] {
    const m = this.mistakeNow(beat);
    if (m) this.mistakeDone = true;
    const lineIs = (l: DescentLine) => (o: BotObservation) => o.tutorial?.line === l;
    switch (beat) {
      case 1: return [
        { k: 'wait', until: lineIs('b1_fire') }, { k: 'pause', s: 0.6 }, { k: 'fire' },
        { k: 'pause', s: 2.5 }, { k: 'go', to: { x: 40.6, z: 16 } }, { k: 'go', to: { x: 38.6, z: 15.5 } },
      ];
      case 2: return [
        { k: 'go', to: { x: 34, z: 15.4 } },
        { k: 'wait', until: (o, b) => { b.track(o); return false; } },
      ];
      case 3: return [
        { k: 'face', yaw: 0 }, { k: 'wait', until: lineIs('b3_fire') }, { k: 'pause', s: 0.5 }, { k: 'fire' },
        { k: 'wait', until: () => false },
      ];
      case 4: return [
        { k: 'go', to: { x: 24.6, z: 15.3 } }, { k: 'go', to: { x: 19, z: 16.15 } }, { k: 'face', yaw: Math.PI / 2 },
        { k: 'wait', until: lineIs('b4_wall') },
        ...(m === 'move-on-pass'
          ? [{ k: 'wait', until: (o: BotObservation) => o.heard.some((h) => h.event.source === 'hunter' && h.direct && h.perceivedLoudness > 36) } as Step,
            { k: 'go', to: { x: 17.5, z: 16.15 } } as Step, { k: 'wait', until: () => false } as Step]
          : [{ k: 'wait', until: (o: BotObservation) => o.tutorial?.line === null } as Step]),
        { k: 'go', to: { x: 6, z: 15.4 } }, { k: 'go', to: { x: 5.3, z: 15.6 } }, { k: 'face', yaw: Math.PI }, { k: 'use' }, { k: 'pause', s: 0.8 },
        { k: 'go', to: { x: 5.3, z: 18.5 } },
      ];
      case 5: {
        const fight: Step[] = m === 'no-shoot'
          ? [{ k: 'wait', until: () => false }]
          : m === 'turret'
            ? [{ k: 'wait', until: (o, b) => b.aimAndFire(o, true) }]
            : [{ k: 'wait', until: (o, b) => { b.aimAndFire(o, false); return o.tutorial?.line === 'b5_go'; } }];
        const escape: Step[] = [
          { k: 'go', to: { x: 5.5, z: 33 }, run: true }, { k: 'face', yaw: -Math.PI / 2 }, { k: 'use' }, { k: 'pause', s: 0.7 },
          { k: 'go', to: { x: 8.4, z: 33 } }, { k: 'face', yaw: Math.PI / 2 },
          ...(m === 'leave-door' ? [{ k: 'wait', until: () => false } as Step] : [{ k: 'use' } as Step]),
          { k: 'wait', until: lineIs('b5_reload') }, { k: 'pause', s: 0.8 }, { k: 'reload' }, { k: 'wait', until: () => false },
        ];
        return [
          { k: 'go', to: { x: 5.3, z: 29.5 } }, { k: 'face', yaw: Math.PI },
          { k: 'wait', until: (o, b) => { b.track(o); return o.tutorial?.line === 'b5_scream'; } },
          ...fight, ...escape,
        ];
      }
      case 6: return [
        { k: 'go', to: { x: 12.5, z: 32.6 } }, { k: 'face', yaw: -Math.PI / 2 }, { k: 'pause', s: 0.4 }, { k: 'hold-use' },
        { k: 'wait', until: () => false },
      ];
      case 7: return [
        { k: 'go', to: { x: 10.5, z: 36.1 } }, { k: 'face', yaw: Math.PI }, { k: 'use' }, { k: 'pause', s: 0.8 },
        { k: 'go', to: { x: 10.5, z: 38.4 } }, { k: 'go', to: { x: 4.3, z: 42.2 } }, { k: 'face', yaw: Math.PI / 2 }, { k: 'pause', s: 0.4 }, { k: 'use' },
        ...(m === 'fire-in-lift' ? [{ k: 'pause', s: 3 } as Step, { k: 'fire' } as Step] : []),
        { k: 'wait', until: (o) => o.objective.lift === 'open' },
        ...(m === 'stay-out' ? [{ k: 'wait', until: () => false } as Step] : [{ k: 'pause', s: 0.7 } as Step, { k: 'go', to: { x: 3.9, z: 44.5 } } as Step, { k: 'go', to: { x: 1.4, z: 44.5 } } as Step]),
        { k: 'wait', until: () => false },
      ];
    }
    return [{ k: 'wait', until: () => false }];
  }

  /** remember where the hunter was last heard */
  track(o: BotObservation): void {
    for (const s of o.heard) {
      if (s.event.source !== 'hunter') continue;
      this.heardAt = { x: s.apparentPos.x, z: s.apparentPos.z };
      this.heardTime = o.time;
      if (s.event.kind === 'hunter-shriek') this.shriekTime = o.time;
    }
  }
  private wantFire = false;
  private turnTo: number | null = null;
  /** aim at the last sound it made and fire when on target; returns true never (it keeps doing it) unless `forever` is false */
  aimAndFire(o: BotObservation, forever: boolean): boolean {
    this.track(o);
    if (!this.heardAt) return false;
    const want = yawOf({ x: this.heardAt.x - o.self.pos.x, z: this.heardAt.z - o.self.pos.z });
    this.turnTo = want;
    const err = Math.abs(wrapAngle(want - o.self.yaw));
    if (err < 0.04 && o.self.canFire && o.time - this.shriekTime > 0.5) this.wantFire = true;
    return !forever && false;
  }

  act(o: BotObservation): Input {
    const tut = o.tutorial;
    if (!tut) return { ...NEUTRAL_INPUT };
    this.track(o);
    const attempt = this.attempts.get(tut.beat) ?? 0;
    if (tut.beat !== this.planBeat || attempt !== this.planAttempt) {
      this.planBeat = tut.beat; this.planAttempt = attempt;
      this.plan = this.build(tut.beat); this.i = 0; this.stepAt = o.time;
    }
    const inp: Input = { ...NEUTRAL_INPUT };
    this.wantFire = false; this.turnTo = null;
    if (this.pace === 'human') {
      if (tut.line !== this.lastLine) { this.lastLine = tut.line; if (tut.line) this.readUntil = o.time + 2; }
      // reading: stand still (unless it is coming: the charge is answered at once)
      if (o.time < this.readUntil && !['b5_scream', 'b5_go', 'b7_board'].includes(tut.line ?? '')) return inp;
    }
    let use = false, reload = false, fire = false;
    for (let guard = 0; guard < 4 && this.i < this.plan.length; guard++) {
      const s = this.plan[this.i]!;
      this.doing = `${tut.beat}:${s.k}`;
      let done = false;
      switch (s.k) {
        case 'go': {
          const dx = s.to.x - o.self.pos.x, dz = s.to.z - o.self.pos.z, d = Math.hypot(dx, dz);
          if (d < 0.25) {
            if (this.pace === 'human' && o.time - this.stepAt < 0.1) break;
            done = true; if (this.pace === 'human' && !s.run) this.readUntil = Math.max(this.readUntil, o.time + 1.5);
            break;
          }
          const want = yawOf({ x: dx, z: dz });
          const e = wrapAngle(want - o.self.yaw);
          inp.yawDelta = Math.max(-0.2, Math.min(0.2, e));
          if (Math.abs(e) < 0.6) { inp.moveZ = Math.min(this.pace === 'human' && !s.run ? 0.7 : 1, d / 0.6 + 0.2); inp.run = !!s.run && d > 1.5; }
          break;
        }
        case 'face': case 'faceAt': {
          const want = s.k === 'face' ? s.yaw : yawOf({ x: s.at.x - o.self.pos.x, z: s.at.z - o.self.pos.z });
          const e = wrapAngle(want - o.self.yaw);
          inp.yawDelta = Math.max(-0.2, Math.min(0.2, e));
          done = Math.abs(e) < 0.02 && Math.hypot(o.self.vel.x, o.self.vel.z) < 0.05;
          break;
        }
        case 'fire': if (o.self.canFire) { fire = true; done = true; } break;
        case 'use': use = true; done = true; break;
        case 'reload': reload = true; done = true; break;
        case 'hold-use': use = true; done = o.tutorial?.line === 'b6_loud'; break;
        case 'pause': done = o.time - this.stepAt >= s.s; break;
        case 'wait': done = s.until(o, this); break;
      }
      if (!done) break;
      this.i++; this.stepAt = o.time;
    }
    if (this.turnTo !== null) inp.yawDelta = Math.max(-0.2, Math.min(0.2, wrapAngle(this.turnTo - o.self.yaw)));
    else if (this.planBeat === 2 && this.heardAt && o.time - this.heardTime < 3 && this.i >= 1) {
      // turn toward the sound it makes (left/right by ear)
      inp.yawDelta = Math.max(-0.08, Math.min(0.08, wrapAngle(yawOf({ x: this.heardAt.x - o.self.pos.x, z: this.heardAt.z - o.self.pos.z }) - o.self.yaw)));
    }
    if (this.wantFire) fire = true;
    // rising edges: release a held button for a tick before pressing again
    inp.fire = fire && !this.prevFire;
    inp.interact = use && (!this.prevUse || this.plan[this.i - 1]?.k === 'hold-use' || this.plan[this.i]?.k === 'hold-use');
    inp.reload = reload && !this.prevReload;
    this.prevFire = inp.fire; this.prevUse = inp.interact; this.prevReload = inp.reload;
    return inp;
  }
}

export interface DescentRun {
  outcome: 'done' | 'timeout';
  /** total sim seconds played, including the time spent in fades after fails (not the final lift ride) */
  time: number;
  fails: { beat: number; line: DescentFail; at: number }[];
  /** seconds at which each beat began (first time) */
  beatStarts: Record<number, number>;
  lines: DescentLine[];
  shots: number;
  /** the world at the end (the last checkpointed world) */
  world: World;
}

/**
 * Play the Descent with checkpoints. `onTick` sees every world tick; `onRestore` every checkpoint restore
 * (the fresh world, the beat). Determinism: same bot + seed => same run.
 */
export function runDescent(bot: DescentBot, opts: { seed: number; fromBeat?: number; maxSeconds?: number; onTick?: (w: World, ev: SimEvent[]) => void; onRestore?: (w: World, beat: number) => void }): DescentRun {
  let world = createDescentWorld(opts.seed, opts.fromBeat ?? 1);
  const maxTicks = Math.round((opts.maxSeconds ?? 900) / DT);
  let total = 0, events: SimEvent[] = [], failTicks = -1, shots = 0;
  const fails: DescentRun['fails'] = [];
  const beatStarts: Record<number, number> = { [opts.fromBeat ?? 1]: 0 };
  const lines: DescentLine[] = [];
  let base = 0;
  const attempts: Record<number, number> = {};
  while (total < maxTicks) {
    const dir = descentOf(world)!;
    if (dir.done) break;
    if (dir.fail || world.phase === 'dead') {
      if (failTicks < 0) { failTicks = 0; fails.push({ beat: dir.beat, line: dir.fail?.line ?? 'f_heard', at: base + world.time }); }
      failTicks++; total++;
      if (failTicks >= DESCENT_FAIL_TICKS) {
        base += world.time + DESCENT_FAIL_TICKS * DT;
        lines.push(...dir.shown);
        const beat = dir.beat;
        attempts[beat] = (attempts[beat] ?? 1) + 1;
        world = createDescentWorld(opts.seed, beat, attempts[beat]);
        bot.restarted(beat);
        opts.onRestore?.(world, beat);
        failTicks = -1; events = [];
        continue;
      }
      // behind the fade the world plays on (the shriek, the lunge) until it is replaced
      if (world.phase === 'playing') { events = step(world, makeInput(NEUTRAL_INPUT)); opts.onTick?.(world, events); }
      continue;
    }
    const beatBefore = dir.beat;
    events = step(world, makeInput(bot.act(observe(world, events))));
    shots += events.filter((e) => e.type === 'shot').length;
    total++;
    if (dir.beat !== beatBefore && beatStarts[dir.beat] === undefined) beatStarts[dir.beat] = base + world.time;
    opts.onTick?.(world, events);
  }
  const dir = descentOf(world)!;
  lines.push(...dir.shown);
  return { outcome: dir.done ? 'done' : 'timeout', time: base + world.time, fails, beatStarts, lines, shots, world };
}
export { DESCENT_END_TICKS };
