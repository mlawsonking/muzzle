/**
 * Glue: owns the World, runs the fixed-step loop with render interpolation, routes input,
 * drives renderer/audio/UI, persists settings, hunter memory and the meta record, and owns the
 * screen flow (title -> playing <-> paused -> dead/won -> playing | title).
 *
 * Every window/document listener is registered once, in the constructor, on one AbortController:
 * restarting a night only replaces the World, so nothing leaks or double-registers across restarts.
 */
import { createAudio } from '../audio';
import { createRenderer } from '../render';
import { createDescentWorld, createWorld, DESCENT_END_TICKS, DESCENT_FAIL_TICKS, descentOf, DT, getLevel, makeInput, serializeMemory, step, type Input, type JsonValue, type SimEvent, type World } from '../sim';
import { DESCENT_FAIL_TEXT } from '../ui/descent-lines';
import { createUI } from '../ui';
import { createDebugOverlay, type DebugOverlay } from '../ui/debug-overlay';
import type { AudioEngine, Renderer, Screen, UI } from './contracts';
import { InputController, type LockResult } from './input';
import { descentSkippable, recordDeath, recordDescentDone, recordNightStarted, recordWin } from './meta';
import { loadJson, MEMORY_KEY, removeKey, saveJson } from './persistence';
import { loadSettings, saveSettings, type Settings } from './settings';

const MAX_STEPS_PER_FRAME = 8;

export interface GameOptions {
  seed: number;
  /** skip the title and pointer-lock requirement (automation) */
  autostart: boolean;
  debug: boolean;
  /** ?debug=1 only: builds a per-night input driver (a bot) that replaces the keyboard/mouse. See main.ts. */
  botDriver?: () => (world: World, lastEvents: SimEvent[]) => Input;
  /** ?debug=1 only: builds the input driver for The Descent (the DescentBot); told when a beat restarts */
  descentDriver?: () => { act(world: World, lastEvents: SimEvent[]): Input; restarted(beat: number): void };
  /** ?debug=1&mode=descent: autostart begins The Descent (at `beat`) instead of a night */
  startMode?: 'night' | 'descent';
  beat?: number;
}

/** A start-up failure with a player-facing explanation. main.ts shows it instead of a black page. */
export class FatalError extends Error {
  override readonly cause?: unknown;
  constructor(readonly title: string, readonly detail: string, cause?: unknown) { super(`${title}: ${detail}`); this.cause = cause; }
}

export function hasWebGL2(): boolean {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch { return false; }
}

const errText = (e: unknown): string => (e instanceof Error ? e.message || e.name : String(e));

export class Game {
  world!: World;
  settings: Settings;
  screen: Screen = 'title';
  readonly input: InputController;
  readonly renderer: Renderer;
  readonly audio: AudioEngine;
  readonly ui: UI;
  /** when true the sim does not advance on its own (debug); use stepTicks() */
  stepPaused = false;
  /** sequential count of nights begun in this page load (debug / tests) */
  nightsThisSession = 0;
  /** 'descent' while The Descent (the prologue) is being played, else 'night' */
  mode: 'night' | 'descent' = 'night';
  /** The Descent: the beat its world (re)starts at */
  private descentBeat = 1;
  /** The Descent: ticks since a fail (fade + line, then the checkpoint) or since the lift doors closed (then Night 1) */
  private descentWait = -1;
  /** The Descent: attempts per beat in this run (a retry is gentler where timing beat the player) */
  private descentAttempts: Record<number, number> = {};
  /** completed Descents in this page load (debug / tests) */
  descentsThisSession = 0;
  private descentDriver: { act(world: World, lastEvents: SimEvent[]): Input; restarted(beat: number): void } | null = null;
  private acc = 0;
  private last = -1;
  private frameEvents: SimEvent[] = [];
  private raf = 0;
  private readonly seed: number;
  private readonly ac = new AbortController();
  private lockToken = 0;
  private lockRetry = 0;
  /** a mouse capture is being asked for (or retried): a second press of the same button must not begin a second night */
  private lockPending = false;
  /** the browser took the WebGL context away and has not given it back (three restores its own state when it does) */
  private glLost = false;
  /** the world the menu on screen was filled from */
  private shownWorld: World | null = null;
  /** the hunter's memory when it could not be stored (no storage, or a full one that still holds an older memory) */
  private memoryFallback: JsonValue | null = null;
  /** ?debug=1 only */
  readonly overlay: DebugOverlay | null = null;
  private dprQuery: MediaQueryList | null = null;
  private dead = false;
  /** debug bot driver for the current world (null = human) */
  private driver: ((world: World, lastEvents: SimEvent[]) => Input) | null = null;
  private lastTickEvents: SimEvent[] = [];

  constructor(canvas: HTMLCanvasElement, uiRoot: HTMLElement, readonly opts: GameOptions) {
    this.seed = opts.seed;
    this.settings = loadSettings();
    const level = getLevel();
    if (!hasWebGL2()) {
      throw new FatalError('WebGL 2 is not available',
        'MUZZLE draws its darkness with WebGL 2, which this browser or GPU driver has not made available. ' +
        'Try a current Chrome, Edge or Firefox, and check that hardware acceleration is turned on in the browser settings.');
    }
    try { this.renderer = createRenderer(canvas, level); } catch (e) {
      throw new FatalError('The renderer could not start', errText(e), e);
    }
    try { this.audio = createAudio(); } catch (e) {
      try { this.renderer.dispose(); } catch { /* ignore */ }
      throw new FatalError('Audio could not start', `${errText(e)}. MUZZLE is played by ear and needs Web Audio.`, e);
    }
    this.input = new InputController(canvas, this.settings);
    this.ui = createUI(uiRoot, this.settings, {
      onStart: () => this.start(),
      onResume: () => this.resume(),
      onRestart: () => this.restart(),
      onSettings: (s) => this.applySettings(s),
      onQuit: () => this.quit(),
      onForgetMemory: () => this.forgetMemory(),
      onToggleFullscreen: () => this.toggleFullscreen(),
      onTestSound: (kind) => this.testSound(kind),
      onStartDescent: () => this.startDescent(),
      onSkipDescent: () => this.skipDescent(),
    });
    if (opts.debug) this.overlay = createDebugOverlay(this);
    this.applySettings(this.settings);
    this.newWorld();

    const o = { signal: this.ac.signal };
    window.addEventListener('resize', () => this.resize(), o);
    document.addEventListener('fullscreenchange', () => this.onFullscreenChange(), o);
    document.addEventListener('pointerlockchange', () => {
      if (this.dead) { this.input.exitLock(); return; }
      if (!this.input.locked && this.screen === 'playing' && !this.noLock) this.pause();
      // a lock we asked for arrived after we had given up on it (very slow frame): take it
      else if (this.input.locked && this.screen === 'paused' && !this.noLock) { this.cancelLock(); this.captured(); }
      // ... or after they had quit to the title: a menu needs the cursor back
      else if (this.input.locked && this.screen !== 'playing' && !this.lockPending) this.input.exitLock();
    }, o);
    canvas.addEventListener('webglcontextlost', () => { this.glLost = true; this.pause(); }, o);
    canvas.addEventListener('webglcontextrestored', () => { this.glLost = false; }, o);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden') return;
      this.pause();
      void this.audio.suspend?.().catch(() => {});
    }, o);
    window.addEventListener('keydown', (e) => {
      if (e.code === 'KeyF' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !isTextField(e.target)) { this.toggleFullscreen(); return; }
      if (e.code === 'Escape' && this.noLock) {
        if (this.screen === 'playing') this.pause();
        else if (this.screen === 'paused' && !e.defaultPrevented) this.resume();
      }
    }, o);
    this.watchPixelRatio();
    this.resize();
    this.ui.show('title');
    if (opts.autostart) { if (opts.startMode === 'descent') this.startDescent(opts.beat ?? 1); else this.start(); }
    this.raf = requestAnimationFrame(this.frame);
  }

  /** automation mode: no pointer lock, Esc toggles pause */
  get noLock(): boolean { return this.opts.autostart; }

  private newWorld(): void {
    if (this.mode === 'descent') {
      // The Descent never loads or touches the hunter's memory (its hunter is a scripted TutorialBrain)
      this.world = createDescentWorld(this.seed, this.descentBeat, this.descentAttempts[this.descentBeat] ?? 1);
      this.descentWait = -1;
      if (this.opts.debug && this.opts.descentDriver && !this.descentDriver) this.descentDriver = this.opts.descentDriver();
    } else {
      const memory = this.memoryFallback ?? loadJson<JsonValue>(MEMORY_KEY);
      this.world = createWorld({ seed: this.seed, memory });
    }
    this.acc = 0;
    this.frameEvents = [];
    this.input.reset();
    this.lastTickEvents = [];
    this.driver = this.opts.debug && this.opts.botDriver && this.mode === 'night' ? this.opts.botDriver() : null;
  }

  applySettings(s: Settings): void {
    this.settings = { ...s };
    saveSettings(this.settings);
    for (const target of [this.renderer, this.audio, this.input, this.ui]) {
      try { target.setSettings(this.settings); } catch (e) { console.warn('[muzzle] setSettings failed', e); }
    }
  }

  // ------------------------------------------------------------------ flow

  /** Title -> a new night. */
  start(): void {
    if (this.screen !== 'title' || this.lockPending) return;
    if (this.mode !== 'night') { this.mode = 'night'; this.newWorld(); }
    this.beginNight();
  }

  /** Title -> The Descent (the prologue), from `beat` (1 = the start; others: debug). Not a night: no stats, no memory. */
  startDescent(beat = 1): void {
    if (this.screen !== 'title' || this.lockPending) return;
    this.mode = 'descent';
    this.descentBeat = beat;
    this.descentAttempts = {};
    this.descentDriver = null;
    this.newWorld();
    this.ui.notify?.({ kind: 'curtain', on: false });
    void this.audio.resume().catch(() => {});
    if (this.settings.fullscreenOnStart && !document.fullscreenElement && !this.noLock) this.requestFullscreen();
    void this.acquire();
  }

  /** Pause -> skip the rest of The Descent (only once it was completed once): straight to the night. */
  skipDescent(): void {
    if (this.mode !== 'descent' || !descentSkippable()) return;
    this.toNight();
    this.resume();
  }

  /** The Descent is over (the lift went down) or skipped: the first night begins in the M1 Lift Lobby, without the title. */
  private toNight(): void {
    this.mode = 'night';
    this.descentDriver = null;
    this.newWorld();
    recordNightStarted();
    this.nightsThisSession++;
    this.ui.notify?.({ kind: 'curtain', on: false });
  }

  /** The Descent's flow after each tick: a failed beat fades out and restarts at its checkpoint; the end goes to Night 1. */
  private descentTick(): void {
    const dir = descentOf(this.world);
    if (!dir) return;
    if (dir.done) {
      if (this.descentWait < 0) {
        this.descentWait = 0;
        // on record now, not when Night 1 begins: a reload or a quit while the lift goes down must not owe it all again
        recordDescentDone();
        this.descentsThisSession++;
        this.ui.notify?.({ kind: 'curtain', on: true, text: '' });
      }
      if (++this.descentWait >= DESCENT_END_TICKS) this.toNight();
      return;
    }
    if (dir.fail || this.world.phase === 'dead') {
      if (this.descentWait < 0) {
        this.descentWait = 0;
        this.ui.notify?.({ kind: 'curtain', on: true, text: DESCENT_FAIL_TEXT[dir.fail?.line ?? 'f_heard'] });
      }
      if (++this.descentWait >= DESCENT_FAIL_TICKS) {
        this.descentBeat = dir.beat;
        this.descentAttempts[dir.beat] = (this.descentAttempts[dir.beat] ?? 1) + 1;
        this.newWorld();
        this.descentDriver?.restarted(dir.beat);
        this.ui.notify?.({ kind: 'curtain', on: false });
      }
    }
  }
  pause(): void {
    if (this.screen !== 'playing' || this.dead) return;
    this.input.clear();
    this.input.capturing = false;
    // a pause screen must own the cursor (tab hidden / blur may pause while still locked)
    this.input.exitLock();
    this.audio.setPaused?.(true);
    this.setScreen('paused');
  }
  resume(): void {
    if (this.screen !== 'paused' || this.dead) return;
    void this.audio.resume().catch(() => {});
    void this.acquire();
  }
  /** Restart the night (pause menu) or try again (death/win). The hunter keeps what it learned. */
  restart(): void {
    if (this.screen === 'title') return;
    if (this.mode === 'descent') return; // the Descent restarts its own beats
    if (this.lockPending && this.world.tick === 0) return; // pressed twice: this night is already the new one
    if (this.world.phase === 'playing' && this.world.tick > 0) this.persistMemory();
    this.input.exitLock();
    this.newWorld();
    this.beginNight();
  }
  /** Back to the title (pause menu, death, win). */
  quit(): void {
    if (this.mode === 'night' && this.world.phase === 'playing' && this.world.tick > 0) this.persistMemory();
    this.mode = 'night';
    this.descentDriver = null;
    this.ui.notify?.({ kind: 'curtain', on: false });
    this.cancelLock();
    this.input.exitLock();
    this.input.capturing = false;
    this.audio.setPaused?.(true);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    this.newWorld();
    this.setScreen('title');
  }
  /** "Make it forget": clear hunter memory. Offered on the death/win screens and the title. */
  forgetMemory(): void {
    removeKey(MEMORY_KEY);
    this.memoryFallback = null;
    // the title's waiting world was built with the old memory; the death/win world is finished and replaced on retry
    if (this.screen === 'title') this.newWorld();
  }

  private beginNight(): void {
    recordNightStarted();
    this.nightsThisSession++;
    void this.audio.resume().catch(() => {});
    if (this.settings.fullscreenOnStart && !document.fullscreenElement && !this.noLock) this.requestFullscreen();
    void this.acquire();
  }

  /** Get pointer lock (unless automation) and enter play; on failure land on the pause screen with an explanation. */
  private async acquire(): Promise<void> {
    if (this.glLost) {
      this.crash('The picture is gone', 'The browser took the graphics away from this page and has not given them back. Reload to go on.');
      return;
    }
    if (this.noLock) { this.enterPlaying(); return; }
    const token = ++this.lockToken;
    clearTimeout(this.lockRetry);
    this.lockPending = true;
    this.ui.notify?.({ kind: 'lock-pending' });
    let r: LockResult = await this.input.requestLock();
    if (token !== this.lockToken) return;
    if (r === 'cooldown') {
      // Esc was pressed under a second ago. The click's user activation outlives the cooldown, so retry once by ourselves.
      this.toPausedWithNotice('cooldown');
      await new Promise<void>((res) => { this.lockRetry = window.setTimeout(res, this.input.cooldownLeft() + 60); });
      if (token !== this.lockToken) return;
      r = await this.input.requestLock();
      if (token !== this.lockToken) return;
    }
    this.lockPending = false;
    if (r === 'locked') this.captured();
    else this.toPausedWithNotice(r);
  }
  private cancelLock(): void { this.lockToken++; this.lockPending = false; clearTimeout(this.lockRetry); }
  private toPausedWithNotice(reason: 'unsupported' | 'denied' | 'cooldown'): void {
    this.input.capturing = false;
    this.audio.setPaused?.(true);
    // (again if the world behind the menu was replaced: a restart, or The Descent skipped)
    if (this.screen !== 'paused' || this.shownWorld !== this.world) this.setScreen('paused');
    this.ui.notify?.({ kind: 'lock-failed', reason });
  }
  /** the mouse is ours: play, unless the picture or the page went away while it was being asked for */
  private captured(): void {
    if (!this.glLost && document.visibilityState !== 'hidden') { this.enterPlaying(); return; }
    this.input.exitLock();
    this.input.capturing = false;
    this.audio.setPaused?.(true);
    this.setScreen('paused');
  }
  private enterPlaying(): void {
    this.last = -1;
    this.input.capturing = true;
    this.audio.setPaused?.(false);
    this.setScreen('playing');
  }

  private setScreen(s: Screen): void {
    this.screen = s;
    this.shownWorld = this.world;
    this.ui.show(s, this.world);
  }
  private persistMemory(): void {
    if (this.world.mode === 'descent') return; // the Descent's scripted hunter learns nothing and must not overwrite it
    const m = serializeMemory(this.world);
    this.memoryFallback = saveJson(MEMORY_KEY, m) ? null : m;
  }

  // ------------------------------------------------------------------ display

  toggleFullscreen(): void {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else this.requestFullscreen();
  }
  private requestFullscreen(): void {
    try {
      const p = document.documentElement.requestFullscreen?.({ navigationUI: 'hide' });
      if (p) void p.catch(() => {});
    } catch { /* not allowed here (iframe without allowfullscreen) */ }
  }
  private onFullscreenChange(): void {
    // Keyboard Lock (Chromium, fullscreen only) keeps Ctrl+W (crouch + forward) from closing the tab.
    const kb = (navigator as Navigator & { keyboard?: { lock?(codes?: string[]): Promise<void>; unlock?(): void } }).keyboard;
    try {
      if (document.fullscreenElement) void kb?.lock?.(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyC', 'KeyR', 'KeyE', 'KeyF'])?.catch(() => {});
      else kb?.unlock?.();
    } catch { /* ignore */ }
    this.resize();
  }
  private watchPixelRatio(): void {
    if (typeof matchMedia !== 'function') return;
    const dpr = window.devicePixelRatio || 1;
    this.renderer.setPixelRatio?.(dpr);
    this.dprQuery = matchMedia(`(resolution: ${dpr}dppx)`);
    this.dprQuery.addEventListener('change', () => { if (this.ac.signal.aborted) return; this.watchPixelRatio(); this.resize(); }, { once: true, signal: this.ac.signal });
  }
  resize(): void {
    this.renderer.resize(Math.max(1, window.innerWidth), Math.max(1, window.innerHeight));
  }

  private testSound(kind: 'gunshot' | 'hunter' = 'gunshot'): boolean {
    if (!this.audio.playTestSound) return false;
    void this.audio.resume().then(() => this.audio.playTestSound?.(kind)).catch(() => {});
    return true;
  }

  // ------------------------------------------------------------------ loop

  /** Advance exactly n ticks now (debug / automation), regardless of pause. */
  stepTicks(n: number): SimEvent[] {
    const out: SimEvent[] = [];
    for (let i = 0; i < n; i++) out.push(...this.tick(i === 0));
    this.frameEvents.push(...out);
    return out;
  }

  private tick(first: boolean): SimEvent[] {
    const sampled = this.input.sample(first);
    if (this.mode === 'descent') {
      const drive = this.descentDriver && this.world.phase === 'playing' && !descentOf(this.world)?.fail;
      let inp = sampled;
      if (drive) {
        inp = makeInput(this.descentDriver!.act(this.world, this.lastTickEvents));
        // debug captures may add a shot on top of the bot's input (__muzzle.pulse('fire'))
        if (sampled.fire) inp.fire = true;
      }
      const ev = step(this.world, inp);
      this.lastTickEvents = ev;
      this.descentTick();
      return ev;
    }
    const ev = step(this.world, this.driver ? makeInput(this.driver(this.world, this.lastTickEvents)) : sampled);
    this.lastTickEvents = ev;
    if (this.world.phase !== 'playing' && (this.screen === 'playing' || this.screen === 'paused')) {
      this.persistMemory();
      if (this.world.phase === 'dead') recordDeath(); else recordWin(this.world.stats.winTime || this.world.time);
      this.cancelLock();
      this.input.exitLock();
      this.input.capturing = false;
      this.setScreen(this.world.phase === 'dead' ? 'dead' : 'won');
    }
    return ev;
  }

  private readonly frame = (now: number): void => {
    if (this.dead) return;
    this.raf = requestAnimationFrame(this.frame);
    try {
      const dt = this.last < 0 ? 0 : Math.min(0.25, (now - this.last) / 1000);
      this.last = now;
      if (this.screen === 'playing' && !this.stepPaused) {
        this.acc += dt;
        let n = 0;
        while (this.acc >= DT && n < MAX_STEPS_PER_FRAME) {
          this.frameEvents.push(...this.tick(n === 0));
          this.acc -= DT;
          n++;
          if (this.screen !== 'playing') break;
        }
        if (n === MAX_STEPS_PER_FRAME) this.acc = Math.min(this.acc, DT);
      }
      const alpha = this.stepPaused || this.screen !== 'playing' ? 1 : this.acc / DT;
      const events = this.frameEvents;
      this.frameEvents = [];
      // the title is opaque: skip the GPU work behind it
      if (this.screen !== 'title') this.renderer.render(this.world, alpha, events);
      this.audio.update(this.world, events);
      this.ui.update(this.world, events);
      this.overlay?.update(this.world, events, now);
    } catch (e) {
      console.error('[muzzle] frame failed', e);
      this.crash('Something broke', errText(e));
    }
  };

  /** one clear message instead of an error every frame behind a frozen picture; only a reload leads on from it */
  private crash(title: string, detail: string): void {
    this.dead = true;
    cancelAnimationFrame(this.raf);
    this.cancelLock();
    this.input.capturing = false;
    this.input.exitLock();
    try { this.audio.dispose(); } catch { /* ignore */ } // for good: a suspended engine wakes on the next click
    this.ui.notify?.({ kind: 'fatal', title, detail });
  }

  dispose(): void {
    this.dead = true;
    cancelAnimationFrame(this.raf);
    this.cancelLock();
    this.ac.abort();
    this.input.dispose();
    this.overlay?.dispose();
    this.ui.dispose?.();
    this.renderer.dispose();
    this.audio.dispose();
  }
}

function isTextField(t: EventTarget | null): boolean {
  return t instanceof HTMLElement && (t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes((t as HTMLInputElement).type)));
}
