/**
 * Keyboard/mouse -> sim Input. Pointer lock for mouselook.
 * Bindings: WASD/arrows move, Shift run, C or Ctrl crouch (hold, or toggle in settings), LMB fire, R reload, E interact.
 * Mouse deltas accumulate between frames and are delivered on the first sim tick of a frame.
 * Debug `override` values (from __muzzle.setInput) persist every tick until changed.
 */
import { makeInput, type Input } from '../sim';
import { BASE_MOUSE_RAD_PER_PX, type Settings } from './settings';

export type LockResult = 'locked' | 'unsupported' | 'denied' | 'cooldown';

/** Browsers refuse a new lock for ~1 s after the user leaves it with Esc. */
export const RELOCK_COOLDOWN_MS = 1150;
/**
 * a single mousemove that turns further than this at normal sensitivity is a known browser glitch (spurious jump on
 * lock / focus change). Below normal sensitivity the limit grows with it: a fast mouse (raw counts, one event per
 * frame) goes past 400 on any quick turn, and the same turn is what must be let through.
 */
const MAX_EVENT_DELTA = 400;

const CROUCH_KEYS = new Set(['KeyC', 'ControlLeft', 'ControlRight']);

/** any platform not known to send every keyup */
const metaEatsKeyups = (): boolean => typeof navigator === 'undefined' || !/Windows|Linux|X11|CrOS/.test(navigator.userAgent);

export class InputController {
  private keys = new Set<string>();
  private mouseFire = false;
  /** pressed since the last sim tick, even if already released: a tap shorter than a frame still counts */
  private taps = new Set<string>();
  private mouseTap = false;
  private crouchLatched = false;
  /** the browser has announced the lock. Before that Chromium reports one jump (the cursor being taken), which must not turn the view */
  private lockSettled = false;
  private dx = 0;
  private dy = 0;
  /** debug override (merged over the live input every tick) */
  override: Partial<Input> = {};
  /** one-shot pulses: held true for exactly one tick, then released */
  private pulses: (keyof Input)[] = [];
  private readonly ac = new AbortController();
  /** performance.now() when the lock was last lost (for the re-lock cooldown) */
  lastUnlockAt = -Infinity;
  /** raw (unadjusted) mouse movement is active */
  rawInput = false;
  /** true while gameplay keys should be captured (preventDefault on browser shortcuts) */
  capturing = false;

  constructor(private readonly canvas: HTMLCanvasElement, private settings: Settings) {
    const o = { signal: this.ac.signal };
    window.addEventListener('keydown', (e) => {
      if (this.capturing) {
        // keep browser shortcuts (Ctrl+W/S/D, Space scroll, arrows) from firing while playing
        if (e.ctrlKey || ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'].includes(e.code)) e.preventDefault();
      }
      if (CROUCH_KEYS.has(e.code) && !e.repeat && this.settings.crouchToggle && this.capturing) this.crouchLatched = !this.crouchLatched;
      this.keys.add(e.code);
      if (this.capturing && !e.repeat) this.taps.add(e.code);
    }, o);
    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
      // macOS sends no keyup for a key let go while Cmd is down: drop them all, or the player walks on by themselves
      // (a key still held comes back with its next repeat; but only the last one pressed repeats, so not where the
      // Win / Super key loses nothing: Shift + W would stop running)
      if ((e.code === 'MetaLeft' || e.code === 'MetaRight') && metaEatsKeyups()) this.keys.clear();
    }, o);
    window.addEventListener('blur', () => this.clear(), o);
    canvas.addEventListener('mousedown', (e) => { if (e.button === 0 && this.locked) { this.mouseFire = true; this.mouseTap = this.capturing; } }, o);
    window.addEventListener('mouseup', (e) => { if (e.button === 0) this.mouseFire = false; }, o);
    document.addEventListener('mousemove', (e) => {
      if (!this.locked || !this.capturing || !this.lockSettled) return;
      const max = MAX_EVENT_DELTA / Math.min(1, this.settings.mouseSensitivity);
      if (Math.abs(e.movementX) > max || Math.abs(e.movementY) > max) return;
      this.dx += e.movementX; this.dy += e.movementY;
    }, o);
    document.addEventListener('pointerlockchange', () => { this.lockSettled = this.locked; if (!this.locked) { this.lastUnlockAt = performance.now(); this.mouseFire = false; } }, o);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault(), o);
  }

  get locked(): boolean { return document.pointerLockElement === this.canvas; }
  static get supported(): boolean { return typeof HTMLElement !== 'undefined' && 'requestPointerLock' in HTMLElement.prototype; }
  /** ms left before the browser will accept a new lock after Esc */
  cooldownLeft(): number { return Math.max(0, RELOCK_COOLDOWN_MS - (performance.now() - this.lastUnlockAt)); }

  /**
   * Ask for pointer lock (call from a user gesture). Tries raw input first and falls back.
   * Resolves with the outcome; never rejects. Handles old (void-returning) and new (promise) APIs,
   * and the `pointerlockerror` event that sandboxed iframes fire instead of rejecting.
   */
  requestLock(): Promise<LockResult> {
    if (this.locked) return Promise.resolve('locked');
    if (!InputController.supported) return Promise.resolve('unsupported');
    if (this.cooldownLeft() > 0) return Promise.resolve('cooldown');
    const c = this.canvas as HTMLCanvasElement & { requestPointerLock(o?: { unadjustedMovement?: boolean }): Promise<void> | void };
    return new Promise<LockResult>((resolve) => {
      let done = false;
      const finish = (r: LockResult): void => {
        if (done) return; done = true;
        document.removeEventListener('pointerlockchange', onChange);
        document.removeEventListener('pointerlockerror', onError);
        clearTimeout(timer);
        resolve(r);
      };
      const onChange = (): void => { if (this.locked) finish('locked'); };
      // with the promise API the promise is authoritative (Chromium also fires pointerlockerror for the raw-input
      // NotSupportedError, which must not cancel the plain retry); the event only matters for the legacy API
      let promiseApi = false;
      const onError = (): void => { if (!promiseApi) finish(this.cooldownLeft() > 0 ? 'cooldown' : 'denied'); };
      document.addEventListener('pointerlockchange', onChange);
      document.addEventListener('pointerlockerror', onError);
      // some environments neither lock nor report an error: give up after 4 s (a lock that still arrives later is
      // picked up by Game's pointerlockchange handler)
      const timer = setTimeout(() => finish(this.locked ? 'locked' : 'denied'), 4000);
      const plain = (): void => {
        try {
          const r = c.requestPointerLock();
          this.rawInput = false;
          if (r && typeof (r as Promise<void>).then === 'function') promiseApi = true;
          if (r && typeof (r as Promise<void>).then === 'function') (r as Promise<void>).then(() => finish('locked'), (err: unknown) => finish(classify(err)));
        } catch (err) { finish(classify(err)); }
      };
      try {
        const r = c.requestPointerLock({ unadjustedMovement: true });
        if (r && typeof (r as Promise<void>).then === 'function') {
          promiseApi = true;
          this.rawInput = true;
          (r as Promise<void>).then(() => finish('locked'), (err: unknown) => {
            // NotSupportedError => no raw input on this platform; anything else (cooldown, no gesture) is a real refusal
            if ((err as { name?: string })?.name === 'NotSupportedError') plain(); else finish(classify(err));
          });
        } else this.rawInput = false; // legacy API: options ignored, outcome arrives as an event
      } catch { plain(); }
    });

    function classify(err: unknown): LockResult {
      const name = (err as { name?: string })?.name ?? '';
      const msg = String((err as { message?: string })?.message ?? '');
      if (/exited the lock|before this request|too soon|cool/i.test(msg)) return 'cooldown';
      // embedded without allow-pointer-lock: no click will ever get it
      if (name === 'NotSupportedError' || name === 'WrongDocumentError' || /sandbox/i.test(msg)) return 'unsupported';
      return 'denied';
    }
  }
  exitLock(): void { try { if (this.locked) document.exitPointerLock(); } catch { /* ignore */ } }
  setSettings(s: Settings): void { this.settings = s; if (!s.crouchToggle) this.crouchLatched = false; }
  pulse(key: keyof Input): void { this.pulses.push(key); }
  clear(): void { this.keys.clear(); this.taps.clear(); this.mouseFire = false; this.mouseTap = false; this.dx = 0; this.dy = 0; }
  /**
   * A new world (a night, or a beat of The Descent again): drop what was latched or tapped, but not the keys that are
   * physically down. Only the last key pressed repeats, so a dropped Shift or W would stay dead until pressed again.
   */
  reset(): void { const down = [...this.keys]; this.clear(); this.keys = new Set(down); this.crouchLatched = false; }

  /** Build the Input for one sim tick. `firstTickOfFrame` consumes the accumulated mouse delta. */
  sample(firstTickOfFrame: boolean): Input {
    const k = (c: string): boolean => this.keys.has(c) || this.taps.has(c);
    const sens = BASE_MOUSE_RAD_PER_PX * this.settings.mouseSensitivity;
    const crouchHeld = k('KeyC') || k('ControlLeft') || k('ControlRight');
    const input = makeInput({
      moveX: (k('KeyD') || k('ArrowRight') ? 1 : 0) - (k('KeyA') || k('ArrowLeft') ? 1 : 0),
      moveZ: (k('KeyW') || k('ArrowUp') ? 1 : 0) - (k('KeyS') || k('ArrowDown') ? 1 : 0),
      run: k('ShiftLeft') || k('ShiftRight'),
      crouch: this.settings.crouchToggle ? this.crouchLatched : crouchHeld,
      fire: this.mouseFire || this.mouseTap,
      reload: k('KeyR'),
      interact: k('KeyE'),
    });
    this.taps.clear(); this.mouseTap = false;
    if (firstTickOfFrame) {
      input.yawDelta = -this.dx * sens;
      input.pitchDelta = -this.dy * sens * (this.settings.invertY ? -1 : 1);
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
