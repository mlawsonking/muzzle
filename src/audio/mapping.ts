/**
 * Pure mapping functions from the sim's game-scale dB to playback parameters.
 * Kept separate (and DOM-free) so tests can check the dynamic-range design directly.
 */
import { clamp, dbToLin } from './dsp';

export type DynamicRange = 'full' | 'night';

/** below this perceived dB a sound is not played at all (sim's hearing threshold is 25) */
export const PLAY_FLOOR_DB = 14;

/**
 * Perceived game dB -> output level in dBFS (before master volume and dynamics).
 * Piecewise linear and compressive: 77 dB of game range (footstep 48 .. own gunshot 125)
 * maps to ~36 dB of output range on 'full', ~27 dB on 'night'. Below the hearing threshold
 * it fades out steeply instead of cutting.
 *   full : 25 dB -> -52 dBFS, 85 dB -> -19 dBFS, 125 dB -> -3 dBFS
 *   night: 25 dB -> -48 dBFS, 70 dB -> -23 dBFS, 125 dB -> -12 dBFS
 */
export function outputDb(perceived: number, range: DynamicRange = 'full'): number {
  const p = perceived;
  if (range === 'night') {
    if (p < 25) return -48 - (25 - p) * 1.6;
    if (p < 70) return -48 + (p - 25) * 0.555;
    return Math.min(-6, -23 + (p - 70) * 0.2);
  }
  if (p < 25) return -52 - (25 - p) * 1.6;
  if (p < 85) return -52 + (p - 25) * 0.55;
  return Math.min(-1, -19 + (p - 85) * 0.4);
}

export function outputGain(perceived: number, range: DynamicRange = 'full'): number {
  if (!Number.isFinite(perceived) || perceived < PLAY_FLOOR_DB) return 0;
  return dbToLin(outputDb(perceived, range));
}

/** occlusion 0..1 (+ path length) -> low-pass cutoff in Hz */
export function occlusionCutoff(occlusion: number, pathLength: number, closedDoors: number): number {
  const o = clamp(occlusion, 0, 1);
  // open portals bend sound (mild HF loss); closed doors muffle hard
  const floor = closedDoors > 0 ? 260 : 900;
  const occ = 20000 * Math.pow(floor / 20000, Math.pow(o, 0.65));
  const air = 20000 * Math.exp(-Math.max(0, pathLength) / 70);
  return clamp(Math.min(occ, air), 120, 20000);
}

/** occlusion -> high-pass ("thinning") in Hz: diffracted, leaked sound loses its body */
export function occlusionHighpass(occlusion: number, closedDoors: number): number {
  const o = clamp(occlusion, 0, 1);
  return 18 + (closedDoors > 0 ? 50 : 170) * o;
}

/** seconds of propagation delay */
export const SPEED_OF_SOUND = 343;
export function propagationDelay(pathLength: number): number { return clamp(pathLength / SPEED_OF_SOUND, 0, 0.5); }
