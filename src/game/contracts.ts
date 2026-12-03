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
}
export type CreateRenderer = (canvas: HTMLCanvasElement, level: Level) => Renderer;

export interface AudioEngine {
  /** must be called from a user gesture (Start click) */
  resume(): Promise<void>;
  update(world: World, frameEvents: readonly SimEvent[]): void;
  setSettings(s: Settings): void;
  dispose(): void;
}
export type CreateAudio = () => AudioEngine;

export type Screen = 'title' | 'playing' | 'paused' | 'dead' | 'won';
export interface UIHandlers {
  onStart(): void;
  onResume(): void;
  onRestart(): void;
  onSettings(s: Settings): void;
}
export interface UI {
  show(screen: Screen, world?: World): void;
  /** per-frame HUD update */
  update(world: World, frameEvents: readonly SimEvent[]): void;
  setSettings(s: Settings): void;
}
export type CreateUI = (root: HTMLElement, settings: Settings, handlers: UIHandlers) => UI;
