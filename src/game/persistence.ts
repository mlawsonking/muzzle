/** localStorage wrappers. Every access is guarded: storage may be blocked or full. */
export const SETTINGS_KEY = 'muzzle.settings.v1';
export const MEMORY_KEY = 'muzzle.memory.v1';

export function loadJson<T>(key: string): T | null {
  try {
    const s = globalThis.localStorage?.getItem(key);
    return s ? (JSON.parse(s) as T) : null;
  } catch {
    return null;
  }
}
export function saveJson(key: string, value: unknown): void {
  try { globalThis.localStorage?.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}
export function removeKey(key: string): void {
  try { globalThis.localStorage?.removeItem(key); } catch { /* ignore */ }
}
