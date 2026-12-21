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

/**
 * The hunter's own curve (presentation only: the sim's loudness values, which drive the hunter's hearing and the
 * bots, are untouched). The global curve above is set by the player's gunshot, which put everything the Auditor
 * does near the noise floor (a click at 10 m came out ~34 dB under the shot). The player tracks it by ear, so its
 * class has a steeper, louder curve: near 1:1 in the far field (distance is audible as level), compressive near,
 * and capped well under the gunshot.
 *   full : 30 dB -> -41 dBFS, 55 dB -> -20, 85 dB -> -10, cap -8 (the gunshot is -3)
 *   night: the same shape at 0.8:1, ~11 dB lower (cap -17). Night's master compressor (threshold -30, 6:1, 3 ms
 *          attack) adds ~15 dB of make-up gain to everything under its knee and pins everything over it near the
 *          gunshot, so the hunter has to go in LOWER than on full to come out with the same ordering. Rendered
 *          (levels-night): a click at 10 m ~14 dB under the gunshot peak (~20 on full), the shriek the loudest hunter
 *          sound at 10 m. (Before: 0.6:1 toward -23, which put the click 9 dB and the strike 0.6 dB under the shot.)
 *          A knee on top of this does not help: it flattens the sustained shriek while the strike's transient
 *          passes the 3 ms attack untouched.
 */
export const NIGHT_HUNTER = { slope: 0.8, offset: -11.3 } as const;
export function hunterOutputDb(perceived: number, range: DynamicRange = 'full'): number {
  const p = perceived;
  let o: number;
  if (p < 30) o = -41.25 - (30 - p) * 1.3;
  else if (p < 55) o = -20 - (55 - p) * 0.85;
  else o = -20 + (p - 55) * 0.4;
  if (o > -11) o = -11 + (o + 11) * 0.35;
  o = Math.min(-8, o);
  if (range === 'night') return Math.min(-17, NIGHT_HUNTER.slope * o + NIGHT_HUNTER.offset);
  return o;
}
export function hunterOutputGain(perceived: number, range: DynamicRange = 'full'): number {
  if (!Number.isFinite(perceived) || perceived < PLAY_FLOOR_DB) return 0;
  return dbToLin(hunterOutputDb(perceived, range));
}

/**
 * Presentation offsets (dB, added to the PERCEIVED level before the hunter curve) per hunter sound. The sim keeps
 * its footsteps 20 dB under its clicks (that is what the Auditor's hearing and the bots use); a player still needs
 * to hear the steps of something walking 10 m away, so the presentation lifts them.
 */
export const HUNTER_PRESENT_DB: Readonly<Record<string, number>> = {
  'hunter-click': 4, 'hunter-step': 11, 'hunter-breath': 14, 'hunter-shriek': -14, 'hunter-strike': -16,
  'hunter-windup': -17, 'hunter-stagger': -8, 'hunter-joint': 12, 'hunter-skin': 12, 'flesh-hit': -6,
};

/**
 * The constant presence (signature loop): its level by path length is the gradient the player reads. It is louder
 * than physics near and fades steeply far (an extra expansion on top of the hunter curve), audible to ~40 m of path.
 * PRESENCE_DB is its loudness at 1 m (presentation only; never a sim sound).
 */
export const PRESENCE = { db: 75, ref: 52, k: 0.55, capDb: -13 } as const;
export function presenceOutputDb(perceived: number, range: DynamicRange = 'full'): number {
  const o = hunterOutputDb(perceived, range) + PRESENCE.k * (perceived - PRESENCE.ref);
  return Math.min(range === 'night' ? PRESENCE.capDb - 6 : PRESENCE.capDb, o);
}
/** brightness of the presence by distance: dark and low far away, full and wet close */
export function presenceCutoff(pathLength: number): number {
  const u = clamp((pathLength - 2) / 38, 0, 1);
  return 9000 * Math.pow(500 / 9000, Math.pow(u, 0.7));
}
/** the near detail layer (wet throat, saliva, skin): 0 beyond ~18 m, 1 within ~3 m */
export function presenceDetail(pathLength: number): number {
  const u = clamp((18 - pathLength) / 15, 0, 1);
  return u * u * (3 - 2 * u);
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
