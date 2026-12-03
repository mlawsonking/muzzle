import { loadJson, saveJson, SETTINGS_KEY } from './persistence';

/** Player settings. Persisted as JSON under SETTINGS_KEY. PLACEHOLDER: the UI engineer owns the final set. */
export interface Settings {
  /** 0..1 */
  masterVolume: number;
  /** multiplier on BASE_MOUSE_RAD_PER_PX */
  mouseSensitivity: number;
  /** dims and softens the muzzle flash (photosensitivity) */
  reducedFlash: boolean;
  /** vertical field of view, degrees */
  fov: number;
}

export const BASE_MOUSE_RAD_PER_PX = 0.0022;
export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({ masterVolume: 0.8, mouseSensitivity: 1, reducedFlash: false, fov: 75 });

const clamp = (v: unknown, lo: number, hi: number, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

/** Load settings, tolerating missing/corrupt storage. */
export function loadSettings(): Settings {
  const raw = loadJson<Partial<Settings>>(SETTINGS_KEY) ?? {};
  return {
    masterVolume: clamp(raw.masterVolume, 0, 1, DEFAULT_SETTINGS.masterVolume),
    mouseSensitivity: clamp(raw.mouseSensitivity, 0.1, 5, DEFAULT_SETTINGS.mouseSensitivity),
    reducedFlash: typeof raw.reducedFlash === 'boolean' ? raw.reducedFlash : DEFAULT_SETTINGS.reducedFlash,
    fov: clamp(raw.fov, 50, 110, DEFAULT_SETTINGS.fov),
  };
}
export function saveSettings(s: Settings): void { saveJson(SETTINGS_KEY, s); }
