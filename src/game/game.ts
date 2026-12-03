/**
 * Glue: owns the World, runs the fixed-step loop with render interpolation, routes input,
 * drives renderer/audio/UI, persists settings and hunter memory.
 */
import { createAudio } from '../audio';
import { createRenderer } from '../render';
import { createWorld, DT, getLevel, serializeMemory, step, type JsonValue, type SimEvent, type World } from '../sim';
import { createUI } from '../ui';
import type { AudioEngine, Renderer, Screen, UI } from './contracts';
import { InputController } from './input';
import { loadJson, MEMORY_KEY, saveJson } from './persistence';
import { loadSettings, saveSettings, type Settings } from './settings';

const MAX_STEPS_PER_FRAME = 8;

export interface GameOptions {
  seed: number;
  /** skip the title and pointer-lock requirement (automation) */
  autostart: boolean;
  debug: boolean;
}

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
  private acc = 0;
  private last = -1;
  private frameEvents: SimEvent[] = [];
  private raf = 0;
  private seed: number;

  constructor(private readonly canvas: HTMLCanvasElement, uiRoot: HTMLElement, readonly opts: GameOptions) {
    this.seed = opts.seed;
    this.settings = loadSettings();
    const level = getLevel();
    this.renderer = createRenderer(canvas, level);
    this.audio = createAudio();
    this.input = new InputController(canvas, this.settings);
    this.ui = createUI(uiRoot, this.settings, {
      onStart: () => this.start(),
      onResume: () => this.resume(),
      onRestart: () => this.restart(),
      onSettings: (s) => this.applySettings(s),
    });
    this.applySettings(this.settings);
    this.newWorld();
    window.addEventListener('resize', () => this.resize());
    document.addEventListener('pointerlockchange', () => {
      if (!this.input.locked && this.screen === 'playing' && !this.opts.autostart) this.pause();
    });
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Escape' && this.opts.autostart) { if (this.screen === 'playing') this.pause(); else if (this.screen === 'paused') this.resume(); }
    });
    this.resize();
    this.ui.show('title');
    if (opts.autostart) this.start();
    this.raf = requestAnimationFrame(this.frame);
  }

  private newWorld(): void {
    const memory = loadJson<JsonValue>(MEMORY_KEY);
    this.world = createWorld({ seed: this.seed, memory });
    this.acc = 0;
    this.frameEvents = [];
  }

  applySettings(s: Settings): void {
    this.settings = { ...s };
    saveSettings(this.settings);
    this.renderer.setSettings(this.settings);
    this.audio.setSettings(this.settings);
    this.input.setSettings(this.settings);
    this.ui.setSettings(this.settings);
  }

  start(): void {
    void this.audio.resume().catch(() => {});
    if (!this.opts.autostart) this.input.requestLock();
    this.setScreen('playing');
  }
  pause(): void {
    if (this.screen !== 'playing') return;
    this.input.clear();
    this.setScreen('paused');
  }
  resume(): void {
    if (this.screen !== 'paused') return;
    void this.audio.resume().catch(() => {});
    if (!this.opts.autostart) this.input.requestLock();
    this.last = -1;
    this.setScreen('playing');
  }
  restart(): void {
    this.persistMemory();
    this.newWorld();
    this.start();
  }
  private setScreen(s: Screen): void {
    this.screen = s;
    this.ui.show(s, this.world);
  }
  private persistMemory(): void { saveJson(MEMORY_KEY, serializeMemory(this.world)); }

  resize(): void {
    const w = window.innerWidth, h = window.innerHeight;
    this.canvas.width = w; this.canvas.height = h;
    this.renderer.resize(w, h);
  }

  /** Advance exactly n ticks now (debug / automation), regardless of pause. */
  stepTicks(n: number): SimEvent[] {
    const out: SimEvent[] = [];
    for (let i = 0; i < n; i++) out.push(...this.tick(i === 0));
    this.frameEvents.push(...out);
    return out;
  }

  private tick(first: boolean): SimEvent[] {
    const ev = step(this.world, this.input.sample(first));
    if (this.world.phase !== 'playing' && (this.screen === 'playing')) {
      this.persistMemory();
      this.input.exitLock();
      this.setScreen(this.world.phase === 'dead' ? 'dead' : 'won');
    }
    return ev;
  }

  private readonly frame = (now: number): void => {
    this.raf = requestAnimationFrame(this.frame);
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
    this.renderer.render(this.world, alpha, events);
    this.audio.update(this.world, events);
    this.ui.update(this.world, events);
  };

  dispose(): void {
    cancelAnimationFrame(this.raf);
    this.input.dispose();
    this.renderer.dispose();
    this.audio.dispose();
  }
}
