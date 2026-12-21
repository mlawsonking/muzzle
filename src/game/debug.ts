/**
 * Debug/automation hooks, installed only with ?debug=1. See docs/ARCHITECTURE.md.
 *   window.__muzzle = { world, settings, game, setInput, look, pulse, teleport, fullbright,
 *                       stepPaused, step, getState, ready }
 */
import { descentOf, hashWorld, roomAt, teleportHunter, teleportPlayer, type DescentStatus, type Input, type SimEvent } from '../sim';
import type { Game } from './game';

export interface MuzzleDebugState {
  phase: string;
  /** 'night' or 'descent' (additive) */
  mode: string;
  screen: string;
  tick: number;
  time: number;
  player: { x: number; z: number; yaw: number; pitch: number; room: string | null; mode: string; mag: number; reloading: boolean; flash: number; stamina: number };
  hunter: { x: number; z: number; mode: string; room: string | null; alert: number } | null;
  relaysDone: number;
  relaysTotal: number;
  lift: string;
  liftEta: number;
  shots: number;
  hunterHits: number;
}

export interface MuzzleDebug {
  readonly world: Game['world'];
  readonly settings: Game['settings'];
  readonly game: Game;
  /** merge into the input used every tick until changed; pass {} to clear. yawDelta/pitchDelta apply per tick. */
  setInput(partial: Partial<Input>): void;
  /** set absolute yaw/pitch (radians) */
  look(yaw: number, pitch?: number): void;
  /** hold a boolean input for exactly one tick (e.g. pulse('fire')) */
  pulse(key: 'fire' | 'reload' | 'interact'): void;
  teleport(x: number, z: number, yaw?: number): boolean;
  fullbright(on: boolean): void;
  stepPaused: boolean;
  /** advance n ticks immediately (works while stepPaused) and return their events */
  step(n?: number): SimEvent[];
  getState(): MuzzleDebugState;
  /** additive: show/hide the F3 text overlay and the M map overlay */
  overlay(text: boolean, map?: boolean): void;
  /** additive: put the hunter at (x, z) (e.g. onto the player to test death) */
  teleportHunter(x: number, z: number): boolean;
  /** additive: hashWorld(world), to compare a live run tick-for-tick with a headless one */
  hash(): string;
  /** additive: The Descent's director status (beat, sub-step, line, fail, done), or null on a night */
  descent(): (DescentStatus & { curtain: boolean }) | null;
  ready: boolean;
}

export function installDebug(game: Game): MuzzleDebug {
  const api: MuzzleDebug = {
    get world() { return game.world; },
    get settings() { return game.settings; },
    game,
    setInput(partial) { game.input.override = { ...partial }; },
    look(yaw, pitch) {
      const p = game.world.player;
      p.yaw = yaw; p.prevYaw = yaw;
      if (pitch !== undefined) { p.pitch = pitch; p.prevPitch = pitch; }
    },
    pulse(key) { game.input.pulse(key); },
    teleport(x, z, yaw) { return teleportPlayer(game.world, x, z, yaw); },
    fullbright(on) { game.renderer.setFullbright(on); },
    get stepPaused() { return game.stepPaused; },
    set stepPaused(v: boolean) { game.stepPaused = v; },
    step(n = 1) { return game.stepTicks(n); },
    getState() {
      const w = game.world, p = w.player, h = w.hunters[0];
      return {
        phase: w.phase, mode: w.mode, screen: game.screen, tick: w.tick, time: w.time,
        player: { x: p.pos.x, z: p.pos.z, yaw: p.yaw, pitch: p.pitch, room: roomAt(w.level, p.pos)?.id ?? null, mode: p.mode, mag: p.weapon.mag, reloading: p.weapon.reloading, flash: p.weapon.flash, stamina: p.stamina },
        hunter: h ? { x: h.pos.x, z: h.pos.z, mode: h.mode, room: h.roomId, alert: h.alert } : null,
        relaysDone: w.relays.filter((r) => r.thrown).length, relaysTotal: w.relays.length,
        lift: w.lift.phase, liftEta: w.lift.eta, shots: w.stats.shots, hunterHits: w.stats.hunterHits,
      };
    },
    overlay(text, map) { game.overlay?.setText(text); if (map !== undefined) game.overlay?.setMap(map); },
    teleportHunter(x, z) { return teleportHunter(game.world, x, z); },
    hash() { return String(hashWorld(game.world)); },
    descent() {
      const d = descentOf(game.world);
      return d ? { ...d.status(), curtain: !!document.querySelector('#ui .curtain.on') } : null;
    },
    ready: true,
  };
  (window as unknown as { __muzzle: MuzzleDebug }).__muzzle = api;
  return api;
}
