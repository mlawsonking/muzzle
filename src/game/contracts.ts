/**
 * Presentation contracts. The game loop only talks to renderer/audio/UI through these.
 * Replace the provisional implementations in src/render, src/audio, src/ui freely as long
 * as these signatures hold.
 */
import type { Level, SimEvent, World } from '../sim';
import type { Settings } from './settings';

export interface Renderer {
  /** draw the world; alpha in [0,1) interpolates prev* -> current state; frameEvents = all events of the sim steps since the last frame */
  render(world: World, alpha: number, frameEvents: readonly SimEvent[]): void;
  resize(width: number, height: number): void;
  setSettings(s: Settings): void;
  /** debug: light everything */
  setFullbright(on: boolean): void;
  dispose(): void;
  /** OPTIONAL (additive): called with window.devicePixelRatio on start-up and whenever it changes (e.g. window dragged to another monitor), followed by resize(). */
  setPixelRatio?(ratio: number): void;
  /** OPTIONAL (additive): shown in the ?debug=1 overlay (F3). Keep it cheap; called ~4x per second. */
  getDebugInfo?(): Record<string, unknown> | string;
}
export type CreateRenderer = (canvas: HTMLCanvasElement, level: Level) => Renderer;

export interface AudioEngine {
  /** must be called from a user gesture (Start click) */
  resume(): Promise<void>;
  update(world: World, frameEvents: readonly SimEvent[]): void;
  setSettings(s: Settings): void;
  dispose(): void;
  /** OPTIONAL (additive): tab hidden / page frozen. resume() is called again on the next Start/Resume gesture. */
  suspend?(): Promise<void>;
  /** OPTIONAL (additive): game paused (menus) or unpaused; the sim is frozen while paused. */
  setPaused?(paused: boolean): void;
  /** OPTIONAL (additive): play one gunshot at the level a shot is heard by the shooter (with the current masterVolume), for the
   *  pre-play volume check. Called from a gesture, after resume(). If absent the UI synthesises its own approximation.
   *  `kind` (additive): 'hunter' plays the Auditor's click and presence at its real in-game 10 m level instead. */
  playTestSound?(kind?: 'gunshot' | 'hunter'): void;
  /** OPTIONAL (additive): shown in the ?debug=1 overlay (F3). Keep it cheap; called ~4x per second. */
  getDebugInfo?(): Record<string, unknown> | string;
}
export type CreateAudio = () => AudioEngine;

export type Screen = 'title' | 'playing' | 'paused' | 'dead' | 'won';
export interface UIHandlers {
  onStart(): void;
  onResume(): void;
  onRestart(): void;
  onSettings(s: Settings): void;
  /** OPTIONAL (additive) */
  onQuit?(): void;
  /** clear hunter memory (after the player confirmed) */
  onForgetMemory?(): void;
  onToggleFullscreen?(): void;
  /** play the gunshot-level test sound through the game's audio engine; return false to let the UI synthesise one */
  onTestSound?(kind?: 'gunshot' | 'hunter'): boolean;
  /** OPTIONAL (additive): start The Descent (the playable prologue) from the title */
  onStartDescent?(): void;
  /** OPTIONAL (additive): skip the rest of The Descent (pause; only once it was completed once) and go to the night */
  onSkipDescent?(): void;
}
/** OPTIONAL (additive) out-of-band notices from the game to the UI. */
export type UINotice =
  | { kind: 'lock-failed'; reason: 'unsupported' | 'denied' | 'cooldown' }
  | { kind: 'lock-pending' }
  | { kind: 'fatal'; title: string; detail: string }
  /** The Descent: fade to black with one line (a failed beat; '' for the lift going down), or lift the black */
  | { kind: 'curtain'; on: boolean; text?: string };
export interface UI {
  show(screen: Screen, world?: World): void;
  /** per-frame HUD update */
  update(world: World, frameEvents: readonly SimEvent[]): void;
  setSettings(s: Settings): void;
  /** OPTIONAL (additive) */
  notify?(n: UINotice): void;
  dispose?(): void;
}
export type CreateUI = (root: HTMLElement, settings: Settings, handlers: UIHandlers) => UI;
