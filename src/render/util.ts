/** Small shared helpers for the renderer (deterministic RNG, settings view). */
import type { Settings } from '../game/settings';

export type Quality = 'low' | 'medium' | 'high';

/** Deterministic PRNG so the station looks identical every load (and in screenshots). */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
export const smoothstep = (a: number, b: number, x: number): number => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** The renderer's view of the settings, read defensively (the UI owns the type and may add fields later). */
export interface RenderSettings { reducedFlash: boolean; fov: number; quality: Quality; headBob: boolean; gamma: number }
export function readSettings(s: Settings | null | undefined): RenderSettings {
  const r = (s ?? {}) as unknown as Record<string, unknown>;
  const num = (k: string, lo: number, hi: number, d: number): number => { const v = r[k]; return typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  const q = r.quality;
  let quality: Quality = q === 'low' || q === 'medium' || q === 'high' ? q : 'medium';
  try {
    const p = new URLSearchParams(window.location.search).get('quality');
    if (p === 'low' || p === 'medium' || p === 'high') quality = p;
  } catch { /* no window */ }
  return {
    reducedFlash: r.reducedFlash === true,
    fov: num('fov', 40, 120, 75),
    quality,
    headBob: r.headBob !== false,
    gamma: num('gamma', 0.8, 1.4, 1),
  };
}

/**
 * Optional strength of the dark-adaptation term (settings field `darkAdaptation`, 0..1.5, default 1). Read
 * defensively: the UI does not offer it yet; 0 turns the effect off.
 */
export function readAdaptScale(s: unknown): number {
  const v = (s as Record<string, unknown> | null | undefined)?.darkAdaptation;
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(1.5, Math.max(0, v)) : 1;
}

/**
 * DoorState for a doorway index. world.doors only holds doorways that HAVE a door (DoorState.index is the
 * doorway index), so it must never be indexed by doorway index directly. Cached per doors array.
 */
const doorIndexCache = new WeakMap<readonly { index: number }[], Map<number, unknown>>();
export function doorAt<T extends { index: number }>(doors: readonly T[], doorwayIndex: number): T | undefined {
  let m = doorIndexCache.get(doors) as Map<number, T> | undefined;
  if (!m || m.size !== doors.length) { m = new Map(doors.map((d) => [d.index, d])); doorIndexCache.set(doors, m); }
  return m.get(doorwayIndex);
}
