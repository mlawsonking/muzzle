/**
 * The Auditor's constant presence: WHEN it sounds (pure, DOM-free; shared by the engine and scripts/audio-presence.ts).
 *
 * THE ONE RULE: the presence is heard while the hunter moves, and goes silent when it listens or freezes
 * (posture 'listening', the cues `listening-stop` / `stalk-freeze`, standing still in stalk / intercept / ambush /
 * search waits). Silence then means "it is close and listening for you", not "nothing is happening".
 * Charging, attacking and staggering always sound. Dormant never does.
 */
export interface PresenceGate { frozen: boolean; still: number; on: boolean }

export interface PresenceHunter {
  mode: string;
  vel: { x: number; z: number };
  moveSpeed?: number;
  posture?: string;
}

/** a body standing still for this long counts as listening/waiting (s) */
export const PRESENCE_STILL_S = 0.2;
/** the presence fades out over this long when it goes silent (s) */
export const PRESENCE_FADE_S = 0.3;

export const newPresenceGate = (): PresenceGate => ({ frozen: false, still: 0, on: false });

export function presenceCue(g: PresenceGate, cue: string): void {
  if (cue === 'listening-stop' || cue === 'stalk-freeze') { g.frozen = true; g.on = false; }
  else if (cue === 'listening-resume' || cue === 'stalk-creep' || cue === 'charge-windup' || cue === 'charge-go' || cue === 'commit') g.frozen = false;
}

/** advance by dt seconds; returns whether the presence should sound now */
export function stepPresence(g: PresenceGate, h: PresenceHunter, dt: number): boolean {
  const speed = typeof h.moveSpeed === 'number' ? h.moveSpeed : Math.hypot(h.vel.x, h.vel.z);
  g.still = speed < 0.2 ? g.still + dt : 0;
  if (speed > 0.3) g.frozen = false;
  if (h.mode === 'dormant') g.on = false;
  else if (h.mode === 'charge' || h.mode === 'attack' || h.mode === 'staggered') { g.frozen = false; g.on = true; }
  else g.on = h.posture !== 'listening' && !g.frozen && g.still <= PRESENCE_STILL_S;
  return g.on;
}
