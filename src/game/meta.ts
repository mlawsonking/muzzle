/** Cross-session player record, `muzzle.meta.v1`. Never required: every field has a safe default. */
import { loadJson, META_KEY, saveJson } from './persistence';

/** bump when the warning text changes materially, so players see it again */
export const WARNINGS_VERSION = 1;

/** Onboarding hints, each taught once (see src/ui/hud.ts). Additive: never rename an id. */
export const HINT_IDS = ['brief', 'look', 'move', 'fire', 'hit', 'reload', 'door', 'relay', 'still', 'plan'] as const;
export type HintId = (typeof HINT_IDS)[number];
/** the hints the pre-v2 onboarding (the single `onboarded` flag) taught */
const LEGACY_ONBOARDING: readonly HintId[] = ['look', 'move', 'fire', 'hit'];

export interface Meta {
  /** WARNINGS_VERSION the player acknowledged (0 = never) */
  warningsAck: number;
  nightsPlayed: number;
  deaths: number;
  wins: number;
  /** fastest win, seconds of sim time; null until the first win */
  bestTime: number | null;
  /** the basic onboarding (look, move, fire) has been completed once */
  onboarded: boolean;
  /** hints already taught (true = seen). Cleared by "Replay hints". */
  hints: Partial<Record<HintId, true>>;
  /**
   * times The Descent (the playable prologue) was completed; absent = never (it then runs on Begin, and cannot be
   * skipped). Additive and only written once it is > 0, so older records and readers are unaffected.
   */
  descents?: number;
}

export const DEFAULT_META: Readonly<Meta> = Object.freeze({ warningsAck: 0, nightsPlayed: 0, deaths: 0, wins: 0, bestTime: null, onboarded: false, hints: {} });

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

export function sanitizeMeta(input: unknown): Meta {
  const r = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const onboarded = r.onboarded === true;
  const rawHints = (r.hints && typeof r.hints === 'object' && !Array.isArray(r.hints) ? r.hints : null) as Record<string, unknown> | null;
  const hints: Meta['hints'] = {};
  if (rawHints) { for (const id of HINT_IDS) if (rawHints[id] === true) hints[id] = true; }
  // a record from before per-hint flags: the old onboarding taught these
  else if (onboarded) for (const id of LEGACY_ONBOARDING) hints[id] = true;
  return {
    warningsAck: count(r.warningsAck),
    nightsPlayed: count(r.nightsPlayed),
    deaths: count(r.deaths),
    wins: count(r.wins),
    bestTime: typeof r.bestTime === 'number' && Number.isFinite(r.bestTime) && r.bestTime > 0 ? r.bestTime : null,
    onboarded,
    hints,
    ...(count(r.descents) > 0 ? { descents: count(r.descents) } : {}),
  };
}

/** in-memory copy so the game behaves consistently within a page load even when storage is unavailable */
let cache: Meta | null = null;

const copy = (m: Meta): Meta => ({ ...m, hints: { ...m.hints } });
export function loadMeta(): Meta {
  if (!cache) cache = sanitizeMeta(loadJson<unknown>(META_KEY));
  return copy(cache);
}
export function updateMeta(fn: (m: Meta) => void): Meta {
  const m = loadMeta();
  fn(m);
  cache = sanitizeMeta(m);
  saveJson(META_KEY, cache);
  return copy(cache);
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
export const hintSeen = (id: HintId): boolean => loadMeta().hints[id] === true;
export const recordHintSeen = (id: HintId): Meta => updateMeta((m) => {
  m.hints[id] = true;
  if (m.hints.look && m.hints.move && m.hints.fire) m.onboarded = true;
});
/** The Descent has not been completed yet: Begin runs it (first run), and pause offers no skip. */
export const descentPending = (): boolean => !loadMeta().descents;
/** The Descent can be skipped (pause) and replayed (title) once it was completed once. */
export const descentSkippable = (): boolean => (loadMeta().descents ?? 0) > 0;
/** what the Descent taught in-world (no need to teach it again on a night) */
export const DESCENT_TAUGHT: readonly HintId[] = ['look', 'move', 'fire', 'hit', 'reload', 'door', 'relay', 'still'];
/**
 * The Descent was completed: count it, mark what it taught, and queue the one line for the night that follows
 * ("The plan is on the wall..."). Nights played, deaths, wins and best time are untouched.
 */
export const recordDescentDone = (): Meta => updateMeta((m) => {
  m.descents = (m.descents ?? 0) + 1;
  for (const id of DESCENT_TAUGHT) m.hints[id] = true;
  delete m.hints.plan;
  m.onboarded = true;
});

/** "Replay hints": every hint is taught again (from the next line on) */
export const resetHints = (): Meta => updateMeta((m) => { m.hints = {}; m.onboarded = false; });
