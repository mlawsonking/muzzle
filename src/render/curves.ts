/**
 * Pure time curves of the dark: how long the afterimage lasts and how dark adaptation builds and is lost.
 * (No three.js, no DOM: unit-tested in tests/darknav.test.ts.)
 */
import { smoothstep } from './util';

/** how long a flash stays in memory (s) */
export const MEM_LIFE = 11;
/**
 * Afterimage brightness relative to the captured frame: the retinal burn drops fast, then a long usable
 * tail: clear for ~2 s, readable to ~5 s, ghostly to ~10 s, gone at MEM_LIFE. (Vagueness, drift and erosion
 * with age are in the composite.) Smooth and monotonic: never a luminance flash.
 */
export function memoryCurve(t: number, reduced: boolean): number {
  if (t <= 0) return 1;
  if (t >= MEM_LIFE) return 0;
  const tail = Math.exp(-t / 4.8) * (1 - smoothstep(9.5, MEM_LIFE, t));
  return reduced ? 0.15 * Math.exp(-t / 0.15) + 0.85 * tail : 0.25 * Math.exp(-t / 0.1) + 0.75 * tail;
}

/**
 * Dark adaptation: after ADAPT_HOLD s without a flash the eye starts to adapt, reaching full adaptation over
 * a further ADAPT_BUILD s. A normal flash resets it to zero ("you just blinded yourself"); a reduced flash
 * keeps 40 % and restarts sooner. Pure, so it is testable: returns the new {level, dark}.
 */
export const ADAPT_HOLD = 12, ADAPT_BUILD = 10;
export function adaptStep(st: { level: number; dark: number }, dt: number, flash: 'none' | 'normal' | 'reduced'): { level: number; dark: number } {
  if (flash === 'normal') return { level: 0, dark: 0 };
  if (flash === 'reduced') return { level: st.level * 0.4, dark: ADAPT_HOLD * 0.5 };
  const dark = st.dark + dt;
  const level = dark > ADAPT_HOLD ? Math.min(1, st.level + dt / ADAPT_BUILD) : st.level;
  return { level, dark };
}
