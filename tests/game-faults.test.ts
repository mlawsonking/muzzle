/**
 * The screen flow when the browser misbehaves (src/game/game.ts, src/game/input.ts): a crashed frame, a double click
 * on Begin, a mouse that is refused or arrives late, a lost WebGL context, clicks shorter than a frame, fast mice.
 * The renderer, audio and UI are stand-ins; the DOM is the few members the glue touches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UINotice } from '../src/game/contracts';
import type { Game as GameType } from '../src/game/game';
import { _resetMetaCache, loadMeta, recordDescentDone } from '../src/game/meta';
import { DEFAULT_SETTINGS } from '../src/game/settings';
import { descentOf } from '../src/sim';

type Lock = 'grant' | 'deny' | 'sandboxed' | 'hold';
interface Log { shows: string[]; notices: UINotice[]; silenced: number; handlers: Record<string, (...a: unknown[]) => unknown>; throwOnRender: boolean }
let log: Log;

vi.mock('../src/render', () => ({ createRenderer: () => ({ render() { if (log.throwOnRender) throw new Error('boom'); }, resize() {}, setSettings() {}, setFullbright() {}, dispose() {} }) }));
vi.mock('../src/audio', () => ({ createAudio: () => ({ resume: async () => {}, suspend: async () => {}, update() {}, setSettings() {}, dispose() { log.silenced++; }, setPaused() {} }) }));
vi.mock('../src/ui', () => ({
  createUI: (_root: unknown, _s: unknown, handlers: Log['handlers']) => {
    log.handlers = handlers;
    return { show(s: string, w?: { mode: string }) { log.shows.push(w ? `${s}:${w.mode}` : s); }, update() {}, setSettings() {}, notify(n: UINotice) { log.notices.push(n); }, dispose() {} };
  },
}));
vi.mock('../src/ui/debug-overlay', () => ({ createDebugOverlay: () => null }));

const g = globalThis as unknown as Record<string, unknown>;
const KEYS = ['window', 'document', 'HTMLElement', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'];
let saved: Record<string, PropertyDescriptor | undefined> = {};
let canvas: EventTarget & { requestPointerLock(): Promise<void> };
let doc: EventTarget & { pointerLockElement: unknown };
let raf: ((t: number) => void) | null;
let lock: Lock;
let landLock: () => void;
let game: GameType;
let clock = 0;

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const fire = (t: EventTarget, type: string, props: object = {}): void => { t.dispatchEvent(Object.assign(new Event(type), props)); };
/** run one animation frame `ms` after the last one */
const frame = (ms = 17): void => { const f = raf; raf = null; clock += ms; f?.(clock); };

beforeEach(async () => {
  saved = Object.fromEntries(KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  log = { shows: [], notices: [], silenced: 0, handlers: {}, throwOnRender: false };
  lock = 'grant'; raf = null; landLock = () => {};
  class FakeElement extends EventTarget { requestPointerLock(): void {} }
  const setLock = (el: unknown): void => { doc.pointerLockElement = el; fire(doc, 'pointerlockchange'); };
  canvas = Object.assign(new FakeElement(), {
    requestPointerLock: (): Promise<void> => {
      if (lock === 'sandboxed') return Promise.reject(Object.assign(new Error("Blocked pointer lock on an element because the element's frame is sandboxed and the 'allow-pointer-lock' permission is not set."), { name: 'SecurityError' }));
      if (lock === 'deny') return Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
      return new Promise((res) => { landLock = () => { setLock(canvas); res(); }; if (lock === 'grant') queueMicrotask(landLock); });
    },
  });
  doc = Object.assign(new EventTarget(), {
    pointerLockElement: null as unknown, fullscreenElement: null, visibilityState: 'visible',
    exitPointerLock: () => { queueMicrotask(() => setLock(null)); },
    createElement: () => ({ getContext: () => ({ getExtension: () => null }) }),
  });
  const store = new Map<string, string>();
  const put = (k: string, value: unknown): void => { Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }); };
  put('window', Object.assign(new EventTarget(), { innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1, setTimeout: globalThis.setTimeout.bind(globalThis) }));
  put('document', doc);
  put('HTMLElement', FakeElement);
  put('requestAnimationFrame', (f: (t: number) => void) => { raf = f; return 1; });
  put('cancelAnimationFrame', () => { raf = null; });
  put('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
  _resetMetaCache();
  const { Game } = await import('../src/game/game');
  game = new Game(canvas as unknown as HTMLCanvasElement, {} as HTMLElement, { seed: 1, autostart: false, debug: false });
});
afterEach(() => {
  game.dispose();
  for (const k of KEYS) { const d = saved[k]; if (d) Object.defineProperty(globalThis, k, d); else delete g[k]; }
  _resetMetaCache();
});

describe('a frame that crashes', () => {
  it('leaves the one clear message up: losing the mouse afterwards does not put the pause menu over it', async () => {
    game.start(); await settle();
    expect(game.screen).toBe('playing');
    log.throwOnRender = true;
    const shows = log.shows.length;
    frame(); await settle();
    expect(log.notices.some((n) => n.kind === 'fatal')).toBe(true);
    game.resume(); await settle();
    expect(log.shows.length).toBe(shows);
    expect(doc.pointerLockElement).toBeNull();
    // and the ambience does not play on behind it
    expect(log.silenced).toBe(1);
  });
});

describe('Begin and Try again pressed twice (a double click, Enter held down)', () => {
  it('start one night, not two', async () => {
    lock = 'hold';
    game.start(); game.start(); game.start();
    landLock(); await settle();
    expect(game.screen).toBe('playing');
    expect(loadMeta().nightsPlayed).toBe(1);
    game.world.phase = 'dead'; game.screen = 'dead'; doc.pointerLockElement = null;
    game.restart(); game.restart();
    landLock(); await settle();
    expect(loadMeta().nightsPlayed).toBe(2);
    expect(game.screen).toBe('playing');
  });
  it('a refused mouse does not block the next press', async () => {
    lock = 'deny';
    game.start(); await settle();
    expect(game.screen).toBe('paused');
    lock = 'grant';
    game.resume(); await settle();
    expect(game.screen).toBe('playing');
    expect(loadMeta().nightsPlayed).toBe(1);
  });
});

describe('the mouse is refused or arrives late', () => {
  it('skipping The Descent with the mouse refused shows the pause screen of the night, not of The Descent', async () => {
    recordDescentDone();
    game.startDescent(); await settle();
    game.pause(); await settle();
    lock = 'deny';
    game.input.lastUnlockAt = -Infinity;
    game.skipDescent(); await settle();
    expect(game.screen).toBe('paused');
    expect(log.shows[log.shows.length - 1]).toBe('paused:night');
  });
  it('a frame that may never capture the mouse is told so, not asked to click again', async () => {
    lock = 'sandboxed';
    game.start(); await settle();
    expect(log.notices[log.notices.length - 1]).toEqual({ kind: 'lock-failed', reason: 'unsupported' });
  });
  it('a capture that lands after quitting to the title is given back', async () => {
    game.start(); await settle();
    game.pause(); await settle();
    lock = 'hold';
    game.input.lastUnlockAt = -Infinity;
    game.resume();
    game.quit();
    landLock(); await settle();
    expect(game.screen).toBe('title');
    expect(doc.pointerLockElement).toBeNull();
  });
});

describe('the capture lands when there is nothing to play on', () => {
  const lose = (): void => { fire(canvas, 'webglcontextlost'); };
  it('a mouse captured late, while the game is paused for a lost picture, is given back', async () => {
    game.start(); await settle();
    lose(); await settle();
    canvas.requestPointerLock().catch(() => {}); // the late one (the harness grants it)
    await settle();
    expect(game.screen).toBe('paused');
    expect(doc.pointerLockElement).toBeNull();
  });
  it('the picture lost while the capture is being asked for: from the title and from the pause screen', async () => {
    lock = 'hold';
    game.start(); await settle();
    lose(); landLock(); await settle();
    expect(game.screen).toBe('paused');
    expect(doc.pointerLockElement).toBeNull();
    expect(game.input.capturing).toBe(false);
    fire(canvas, 'webglcontextrestored');
    game.input.lastUnlockAt = -Infinity;
    game.resume(); landLock(); await settle();
    expect(game.screen).toBe('playing');
  });
  it('the tab hidden while the capture is being asked for', async () => {
    lock = 'hold';
    game.start(); await settle();
    (doc as unknown as { visibilityState: string }).visibilityState = 'hidden';
    fire(doc, 'visibilitychange'); landLock(); await settle();
    expect(game.screen).toBe('paused');
    expect(doc.pointerLockElement).toBeNull();
  });
});

describe('the graphics context is lost', () => {
  it('pauses the night instead of letting it go on behind a dead picture', async () => {
    game.start(); await settle();
    fire(canvas, 'webglcontextlost'); await settle();
    expect(game.screen).toBe('paused');
    // given back: the night goes on
    fire(canvas, 'webglcontextrestored');
    game.input.lastUnlockAt = -Infinity;
    game.resume(); await settle();
    expect(game.screen).toBe('playing');
  });
  it('says so, instead of resuming into a black screen, when it never comes back', async () => {
    game.start(); await settle();
    fire(canvas, 'webglcontextlost'); await settle();
    game.input.lastUnlockAt = -Infinity;
    game.resume(); await settle();
    expect(game.screen).toBe('paused');
    expect(log.notices[log.notices.length - 1]!.kind).toBe('fatal');
  });
});

describe('input between two frames', () => {
  it('a click or a key tap that is over before the next frame still counts, once', async () => {
    game.start(); await settle();
    fire(canvas, 'mousedown', { button: 0 }); fire(window, 'mouseup', { button: 0 });
    fire(window, 'keydown', { code: 'KeyE' }); fire(window, 'keyup', { code: 'KeyE' });
    const a = game.input.sample(true), b = game.input.sample(false);
    expect([a.fire, a.interact]).toEqual([true, true]);
    expect([b.fire, b.interact]).toEqual([false, false]);
  });
  it('a tap made on a menu or before a pause is not carried into play', async () => {
    fire(window, 'keydown', { code: 'KeyE' }); fire(window, 'keyup', { code: 'KeyE' });
    game.start(); await settle();
    expect(game.input.sample(true).interact).toBe(false);
    fire(canvas, 'mousedown', { button: 0 }); fire(window, 'mouseup', { button: 0 });
    game.pause(); await settle();
    expect(game.input.sample(true).fire).toBe(false);
  });
  it('a key let go while Cmd is down (macOS sends no keyup) does not stay held', async () => {
    game.start(); await settle();
    fire(window, 'keydown', { code: 'KeyW' }); fire(window, 'keydown', { code: 'MetaLeft' }); fire(window, 'keyup', { code: 'MetaLeft' });
    game.input.sample(true);
    expect(game.input.sample(true).moveZ).toBe(0);
  });
  it('Win / Super on Windows and Linux: every keyup arrives there, so the keys still held stay held', async () => {
    game.start(); await settle();
    const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    try {
      for (const ua of ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Mozilla/5.0 (X11; Linux x86_64)', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)']) {
        Object.defineProperty(globalThis, 'navigator', { value: { userAgent: ua }, configurable: true });
        for (const code of ['ShiftLeft', 'KeyW', 'MetaLeft']) fire(window, 'keydown', { code });
        fire(window, 'keyup', { code: 'MetaLeft' });
        game.input.sample(true); // (the taps)
        const now = game.input.sample(true), mac = ua.includes('Mac');
        expect([ua, now.run, now.moveZ]).toEqual([ua, !mac, mac ? 0 : 1]);
        game.input.clear();
      }
    } finally { if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete g.navigator; }
  });
  it('keys held while a new world begins (a failed beat again, Night 1, Try again) are still held in it', async () => {
    game.start(); await settle();
    for (const code of ['ShiftLeft', 'KeyW', 'KeyR']) fire(window, 'keydown', { code });
    fire(window, 'keyup', { code: 'KeyR' });
    game.input.reset();
    const now = game.input.sample(true);
    expect([now.run, now.moveZ, now.reload]).toEqual([true, 1, false]);
    fire(window, 'keyup', { code: 'KeyW' });
    expect(game.input.sample(true).moveZ).toBe(0);
  });
  it('the jump the browser reports while it takes the cursor does not turn the view', async () => {
    lock = 'hold';
    game.start(); await settle();
    doc.pointerLockElement = canvas; // Chromium: locked already, the change event still to come
    fire(doc, 'mousemove', { movementX: -148, movementY: -286 });
    game.input.capturing = true; // (the request's promise may resolve, and play begin, before that event)
    fire(doc, 'mousemove', { movementX: -148, movementY: -286 });
    landLock(); await settle();
    expect(game.screen).toBe('playing');
    const a = game.input.sample(true);
    expect([Math.abs(a.yawDelta), Math.abs(a.pitchDelta)]).toEqual([0, 0]);
    fire(doc, 'mousemove', { movementX: -10, movementY: 0 });
    expect(game.input.sample(true).yawDelta).toBeGreaterThan(0);
  });
  it('a fast mouse turned down to a low sensitivity still turns; a spurious jump is still dropped', async () => {
    game.start(); await settle();
    game.input.setSettings({ ...DEFAULT_SETTINGS, mouseSensitivity: 0.2 });
    fire(doc, 'mousemove', { movementX: 900, movementY: 0 });
    expect(game.input.sample(true).yawDelta).toBeLessThan(-0.3);
    fire(doc, 'mousemove', { movementX: 9000, movementY: 0 });
    game.input.setSettings({ ...DEFAULT_SETTINGS });
    fire(doc, 'mousemove', { movementX: 700, movementY: 0 });
    expect(Math.abs(game.input.sample(true).yawDelta)).toBe(0);
  });
});

describe('what is on record', () => {
  it('The Descent counts as done once its lift goes down: quitting or reloading in that black does not owe it again', async () => {
    game.startDescent(7); await settle();
    const dir = descentOf(game.world)!;
    dir.done = true; game.world.phase = 'won';
    game.stepTicks(1);
    expect(loadMeta().descents).toBe(1);
    game.pause(); game.quit();
    expect(loadMeta().descents).toBe(1);
    // and only once when it is watched to the end
    game.startDescent(7); await settle();
    descentOf(game.world)!.done = true; game.world.phase = 'won';
    game.stepTicks(400);
    expect(game.world.mode).toBe('night');
    expect(loadMeta().descents).toBe(2);
    expect(loadMeta().nightsPlayed).toBe(1);
  });
  it('a full disk that still holds an older memory: the next night is built on what it learned tonight', async () => {
    game.start(); await settle();
    const nights = (): number => (game.world.brains[0]!.serialize() as { nights: number }).nights;
    game.stepTicks(1); game.pause(); game.quit(); // stored: one night
    expect(nights()).toBe(1);
    (localStorage as unknown as { setItem(): void }).setItem = () => { throw new Error('QuotaExceededError'); };
    game.input.lastUnlockAt = -Infinity;
    game.start(); await settle();
    game.stepTicks(1); game.pause(); game.quit();
    expect(nights()).toBe(2);
  });
});
