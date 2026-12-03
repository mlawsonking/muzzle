/** localStorage wrappers. Every access is guarded: storage may be blocked (privacy mode, sandboxed iframe, disabled cookies) or full. */
export const SETTINGS_KEY = 'muzzle.settings.v1';
export const MEMORY_KEY = 'muzzle.memory.v1';
export const META_KEY = 'muzzle.meta.v1';

function store(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function loadJson<T>(key: string): T | null {
  try {
    const s = store()?.getItem(key);
    return s ? (JSON.parse(s) as T) : null;
  } catch {
    return null;
  }
}
export function saveJson(key: string, value: unknown): boolean {
  try { const st = store(); if (!st) return false; st.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}
export function removeKey(key: string): void {
  try { store()?.removeItem(key); } catch { /* ignore */ }
}
/** true if a write+read round trip works (used to tell the player progress will not be kept) */
export function storageAvailable(): boolean {
  try {
    const st = store(); if (!st) return false;
    const k = 'muzzle.__probe';
    st.setItem(k, '1'); const ok = st.getItem(k) === '1'; st.removeItem(k);
    return ok;
  } catch { return false; }
}
