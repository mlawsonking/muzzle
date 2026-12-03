/** Cross-session player record, `muzzle.meta.v1`. Never required: every field has a safe default. */
import { loadJson, META_KEY, saveJson } from './persistence';

/** bump when the warning text changes materially, so players see it again */
export const WARNINGS_VERSION = 1;

export interface Meta {
  /** WARNINGS_VERSION the player acknowledged (0 = never) */
  warningsAck: number;
  nightsPlayed: number;
  deaths: number;
  wins: number;
  /** fastest win, seconds of sim time; null until the first win */
  bestTime: number | null;
  /** the first-minute onboarding lines have been completed once */
  onboarded: boolean;
}

export const DEFAULT_META: Readonly<Meta> = Object.freeze({ warningsAck: 0, nightsPlayed: 0, deaths: 0, wins: 0, bestTime: null, onboarded: false });

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

export function sanitizeMeta(input: unknown): Meta {
  const r = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  return {
    warningsAck: count(r.warningsAck),
    nightsPlayed: count(r.nightsPlayed),
    deaths: count(r.deaths),
    wins: count(r.wins),
    bestTime: typeof r.bestTime === 'number' && Number.isFinite(r.bestTime) && r.bestTime > 0 ? r.bestTime : null,
    onboarded: r.onboarded === true,
  };
}

/** in-memory copy so the game behaves consistently within a page load even when storage is unavailable */
let cache: Meta | null = null;

export function loadMeta(): Meta {
  if (!cache) cache = sanitizeMeta(loadJson<unknown>(META_KEY));
  return { ...cache };
}
export function updateMeta(fn: (m: Meta) => void): Meta {
  const m = loadMeta();
  fn(m);
  cache = sanitizeMeta(m);
  saveJson(META_KEY, cache);
  return { ...cache };
}
/** test helper: forget the in-memory copy */
export function _resetMetaCache(): void { cache = null; }

export const warningsAcknowledged = (): boolean => loadMeta().warningsAck >= WARNINGS_VERSION;
export const acknowledgeWarnings = (): Meta => updateMeta((m) => { m.warningsAck = WARNINGS_VERSION; });
export const recordNightStarted = (): Meta => updateMeta((m) => { m.nightsPlayed++; });
export const recordDeath = (): Meta => updateMeta((m) => { m.deaths++; });
export const recordWin = (time: number): Meta =>
  updateMeta((m) => { m.wins++; if (time > 0 && (m.bestTime === null || time < m.bestTime)) m.bestTime = time; });
export const recordOnboarded = (): Meta => updateMeta((m) => { m.onboarded = true; });
