import { loadJson, saveJson, SETTINGS_KEY } from './persistence';

export type Quality = 'low' | 'medium' | 'high';
export type DynamicRange = 'full' | 'night';

/** Player settings. Persisted as JSON under SETTINGS_KEY (`muzzle.settings.v1`). Additive only: never rename a field. */
export interface Settings {
  /** 0..1 */
  masterVolume: number;
  /** multiplier on BASE_MOUSE_RAD_PER_PX (0.1..5) */
  mouseSensitivity: number;
  /** invert vertical mouse look */
  invertY: boolean;
  /** vertical field of view, degrees (60..100) */
  fov: number;
  /** dims and softens the muzzle flash (photosensitivity) */
  reducedFlash: boolean;
  /** renderer quality tier */
  quality: Quality;
  /** camera head bob while walking/running */
  headBob: boolean;
  /** display gamma multiplier, 0.8..1.4 (1 = neutral) */
  gamma: number;
  /** 'night' = compressed dynamic range for low-volume listening (audio engine applies) */
  dynamicRange: DynamicRange;
  /** reserved: captions for important sounds */
  subtitles: boolean;
  /** UI-only extras (additive) */
  /** crouch key toggles instead of hold */
  crouchToggle: boolean;
  /** request fullscreen when starting a night */
  fullscreenOnStart: boolean;
}

export const BASE_MOUSE_RAD_PER_PX = 0.0022;
export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  masterVolume: 0.8,
  mouseSensitivity: 1,
  invertY: false,
  fov: 75,
  reducedFlash: false,
  quality: 'medium',
  headBob: true,
  gamma: 1,
  dynamicRange: 'full',
  subtitles: false,
  crouchToggle: false,
  fullscreenOnStart: false,
} as Settings);

export const SETTINGS_LIMITS = Object.freeze({
  masterVolume: [0, 1],
  mouseSensitivity: [0.1, 5],
  fov: [60, 100],
  gamma: [0.8, 1.4],
} as const);

const clamp = (v: unknown, lo: number, hi: number, d: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
const oneOf = <T extends string>(v: unknown, opts: readonly T[], d: T): T => (opts.includes(v as T) ? (v as T) : d);

/** Coerce any stored/unknown value into a valid Settings (missing, wrong-typed or out-of-range fields fall back to defaults/clamps). */
export function sanitizeSettings(input: unknown): Settings {
  const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const D = DEFAULT_SETTINGS;
  const L = SETTINGS_LIMITS;
  return {
    masterVolume: clamp(raw.masterVolume, L.masterVolume[0], L.masterVolume[1], D.masterVolume),
    mouseSensitivity: clamp(raw.mouseSensitivity, L.mouseSensitivity[0], L.mouseSensitivity[1], D.mouseSensitivity),
    invertY: bool(raw.invertY, D.invertY),
    fov: clamp(raw.fov, L.fov[0], L.fov[1], D.fov),
    reducedFlash: bool(raw.reducedFlash, D.reducedFlash),
    quality: oneOf(raw.quality, ['low', 'medium', 'high'] as const, D.quality),
    headBob: bool(raw.headBob, D.headBob),
    gamma: clamp(raw.gamma, L.gamma[0], L.gamma[1], D.gamma),
    dynamicRange: oneOf(raw.dynamicRange, ['full', 'night'] as const, D.dynamicRange),
    subtitles: bool(raw.subtitles, D.subtitles),
    crouchToggle: bool(raw.crouchToggle, D.crouchToggle),
    fullscreenOnStart: bool(raw.fullscreenOnStart, D.fullscreenOnStart),
  };
}

/** Load settings, tolerating missing/corrupt storage and migrating older shapes (v1 had only 4 fields). */
export function loadSettings(): Settings {
  return sanitizeSettings(loadJson<unknown>(SETTINGS_KEY));
}
export function saveSettings(s: Settings): void { saveJson(SETTINGS_KEY, sanitizeSettings(s)); }
