import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, loadSettings, sanitizeSettings, saveSettings } from '../src/game/settings';
import { _resetMetaCache, acknowledgeWarnings, hintSeen, loadMeta, recordHintSeen, resetHints, recordDeath, recordNightStarted, recordWin, sanitizeMeta, warningsAcknowledged } from '../src/game/meta';
import { loadJson, MEMORY_KEY, META_KEY, removeKey, saveJson, SETTINGS_KEY, storageAvailable } from '../src/game/persistence';

class MemStorage {
  data = new Map<string, string>();
  getItem(k: string): string | null { return this.data.get(k) ?? null; }
  setItem(k: string, v: string): void { this.data.set(k, String(v)); }
  removeItem(k: string): void { this.data.delete(k); }
  clear(): void { this.data.clear(); }
  key(i: number): string | null { return [...this.data.keys()][i] ?? null; }
  get length(): number { return this.data.size; }
}
class ThrowingStorage extends MemStorage {
  override getItem(): string | null { throw new DOMException('denied', 'SecurityError'); }
  override setItem(): void { throw new DOMException('full', 'QuotaExceededError'); }
  override removeItem(): void { throw new DOMException('denied', 'SecurityError'); }
}

const g = globalThis as unknown as { localStorage?: unknown };
let mem: MemStorage;
beforeEach(() => { mem = new MemStorage(); g.localStorage = mem; _resetMetaCache(); });
afterEach(() => { delete g.localStorage; _resetMetaCache(); });

describe('settings', () => {
  it('defaults when nothing is stored', () => {
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toMatchObject({ masterVolume: 0.8, invertY: false, fov: 75, reducedFlash: false, quality: 'medium', headBob: true, gamma: 1, dynamicRange: 'full', subtitles: false });
  });

  it('migrates the original 4-field v1 shape, keeping the player values', () => {
    mem.setItem(SETTINGS_KEY, JSON.stringify({ masterVolume: 0.35, mouseSensitivity: 2.5, reducedFlash: true, fov: 90 }));
    const s = loadSettings();
    expect(s).toMatchObject({ masterVolume: 0.35, mouseSensitivity: 2.5, reducedFlash: true, fov: 90 });
    expect(s.quality).toBe('medium');
    expect(s.headBob).toBe(true);
    expect(s.dynamicRange).toBe('full');
  });

  it('clamps out-of-range values (old fov range was 50..110) and rejects wrong types', () => {
    mem.setItem(SETTINGS_KEY, JSON.stringify({ masterVolume: 7, fov: 110, gamma: 0.1, mouseSensitivity: 'fast', quality: 'ultra', invertY: 'yes', dynamicRange: 'night', headBob: false }));
    const s = loadSettings();
    expect(s.masterVolume).toBe(1);
    expect(s.fov).toBe(100);
    expect(s.gamma).toBe(0.8);
    expect(s.mouseSensitivity).toBe(DEFAULT_SETTINGS.mouseSensitivity);
    expect(s.quality).toBe('medium');
    expect(s.invertY).toBe(false);
    expect(s.dynamicRange).toBe('night');
    expect(s.headBob).toBe(false);
  });

  it('survives corrupt JSON, arrays, null, NaN', () => {
    mem.setItem(SETTINGS_KEY, '{not json');
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    for (const v of [null, [], 3, 'x', { fov: NaN, gamma: Infinity }]) expect(sanitizeSettings(v)).toEqual(DEFAULT_SETTINGS);
  });

  it('round-trips through storage and drops unknown keys', () => {
    saveSettings({ ...DEFAULT_SETTINGS, fov: 82, quality: 'high', crouchToggle: true, bogus: 1 } as never);
    const raw = JSON.parse(mem.getItem(SETTINGS_KEY)!);
    expect(raw.bogus).toBeUndefined();
    expect(loadSettings()).toMatchObject({ fov: 82, quality: 'high', crouchToggle: true });
  });

  it('works with storage that throws, and with no storage at all', () => {
    g.localStorage = new ThrowingStorage();
    expect(storageAvailable()).toBe(false);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(() => saveSettings({ ...DEFAULT_SETTINGS })).not.toThrow();
    expect(saveJson(MEMORY_KEY, { a: 1 })).toBe(false);
    expect(loadJson(MEMORY_KEY)).toBeNull();
    expect(() => removeKey(MEMORY_KEY)).not.toThrow();
    delete g.localStorage;
    expect(storageAvailable()).toBe(false);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('works when merely touching localStorage throws (sandboxed iframe)', () => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('denied', 'SecurityError'); } });
    try {
      expect(storageAvailable()).toBe(false);
      expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
      expect(saveJson(SETTINGS_KEY, {})).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: undefined });
    }
  });
});

describe('meta (muzzle.meta.v1)', () => {
  it('records acknowledgement, nights, deaths, wins and best time', () => {
    expect(warningsAcknowledged()).toBe(false);
    acknowledgeWarnings();
    recordNightStarted(); recordNightStarted(); recordNightStarted();
    recordDeath();
    recordWin(300); recordWin(250); recordWin(400);
    _resetMetaCache();
    const m = loadMeta();
    expect(warningsAcknowledged()).toBe(true);
    expect(m).toMatchObject({ nightsPlayed: 3, deaths: 1, wins: 3, bestTime: 250 });
    expect(JSON.parse(mem.getItem(META_KEY)!).wins).toBe(3);
  });

  it('sanitizes junk', () => {
    expect(sanitizeMeta({ nightsPlayed: -3, deaths: 'x', bestTime: -1, warningsAck: 1.7, onboarded: 'true' }))
      .toEqual({ warningsAck: 1, nightsPlayed: 0, deaths: 0, wins: 0, bestTime: null, onboarded: false, hints: {} });
    expect(sanitizeMeta({ hints: { look: true, door: 'yes', bogus: true, relay: true } }).hints).toEqual({ look: true, relay: true });
    expect(sanitizeMeta({ hints: [1, 2] }).hints).toEqual({});
  });

  it('migrates the old single onboarded flag to per-hint flags', () => {
    expect(sanitizeMeta({ onboarded: true }).hints).toEqual({ look: true, move: true, fire: true, hit: true });
    // explicit flags win over the legacy flag
    expect(sanitizeMeta({ onboarded: true, hints: { door: true } }).hints).toEqual({ door: true });
  });

  it('persists seen hints and replays them on request', () => {
    expect(hintSeen('relay')).toBe(false);
    recordHintSeen('relay'); recordHintSeen('look'); recordHintSeen('move'); recordHintSeen('fire');
    _resetMetaCache();
    expect(hintSeen('relay')).toBe(true);
    expect(loadMeta().onboarded).toBe(true);
    expect(JSON.parse(mem.getItem(META_KEY)!).hints).toMatchObject({ relay: true, look: true });
    resetHints();
    _resetMetaCache();
    expect(loadMeta().hints).toEqual({});
    expect(hintSeen('relay')).toBe(false);
  });

  it('keeps counting in memory when storage is unavailable', () => {
    g.localStorage = new ThrowingStorage();
    _resetMetaCache();
    acknowledgeWarnings();
    recordNightStarted();
    expect(warningsAcknowledged()).toBe(true);
    expect(loadMeta().nightsPlayed).toBe(1);
  });
});
