/**
 * Keyboard/mouse -> sim Input. Pointer lock for mouselook.
 * Bindings: WASD/arrows move, Shift run, C crouch, LMB fire, R reload, E interact.
 * Mouse deltas accumulate between frames and are delivered on the first sim tick of a frame.
 * Debug `override` values (from __muzzle.setInput) persist every tick until changed.
 */
import { makeInput, type Input } from '../sim';
import { BASE_MOUSE_RAD_PER_PX, type Settings } from './settings';

export class InputController {
  private keys = new Set<string>();
  private mouseFire = false;
  private dx = 0;
  private dy = 0;
  /** debug override (merged over the live input every tick) */
  override: Partial<Input> = {};
  /** one-shot pulses: held true for exactly one tick, then released */
  private pulses: (keyof Input)[] = [];
  private readonly ac = new AbortController();

  constructor(private readonly canvas: HTMLCanvasElement, private settings: Settings) {
    const o = { signal: this.ac.signal };
    window.addEventListener('keydown', (e) => { this.keys.add(e.code); if (['Space', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault(); }, o);
    window.addEventListener('keyup', (e) => this.keys.delete(e.code), o);
    window.addEventListener('blur', () => { this.keys.clear(); this.mouseFire = false; }, o);
    canvas.addEventListener('mousedown', (e) => { if (e.button === 0 && this.locked) this.mouseFire = true; }, o);
    window.addEventListener('mouseup', (e) => { if (e.button === 0) this.mouseFire = false; }, o);
    document.addEventListener('mousemove', (e) => { if (this.locked) { this.dx += e.movementX; this.dy += e.movementY; } }, o);
  }

  get locked(): boolean { return document.pointerLockElement === this.canvas; }
  requestLock(): void {
    try {
      const r = this.canvas.requestPointerLock() as unknown;
      if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch(() => {});
    } catch { /* not available (e.g. headless) */ }
  }
  exitLock(): void { if (this.locked) document.exitPointerLock(); }
  setSettings(s: Settings): void { this.settings = s; }
  pulse(key: keyof Input): void { this.pulses.push(key); }
  clear(): void { this.keys.clear(); this.mouseFire = false; this.dx = 0; this.dy = 0; }

  /** Build the Input for one sim tick. `firstTickOfFrame` consumes the accumulated mouse delta. */
  sample(firstTickOfFrame: boolean): Input {
    const k = (c: string): boolean => this.keys.has(c);
    const sens = BASE_MOUSE_RAD_PER_PX * this.settings.mouseSensitivity;
    const input = makeInput({
      moveX: (k('KeyD') || k('ArrowRight') ? 1 : 0) - (k('KeyA') || k('ArrowLeft') ? 1 : 0),
      moveZ: (k('KeyW') || k('ArrowUp') ? 1 : 0) - (k('KeyS') || k('ArrowDown') ? 1 : 0),
      run: k('ShiftLeft') || k('ShiftRight'),
      crouch: k('KeyC') || k('ControlLeft'),
      fire: this.mouseFire,
      reload: k('KeyR'),
      interact: k('KeyE'),
    });
    if (firstTickOfFrame) {
      input.yawDelta = -this.dx * sens;
      input.pitchDelta = -this.dy * sens;
      this.dx = 0; this.dy = 0;
    }
    Object.assign(input, this.override);
    if (this.pulses.length) {
      for (const p of this.pulses) (input as unknown as Record<string, unknown>)[p] = true;
      this.pulses = [];
    }
    return input;
  }

  dispose(): void { this.ac.abort(); }
}
