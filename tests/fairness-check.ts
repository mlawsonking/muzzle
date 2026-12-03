/**
 * Per-tick fairness invariant checker for the hunter, run inside bot episodes (tests and the sim CLI share it).
 * It has full World access (it is the referee, not a player).
 */
import { runEpisode, type Bot, type EpisodeResult } from '../src/bot';
import {
  AUDITOR_MAX_SPEED, CAMP_RADIUS, CHAIN_STAGGER_MIN, DT, ISOLATION_WINDOW, propagate, STAGGER_FLOOR, type JsonValue, type SimEvent, type Vec2, type World,
} from '../src/sim';

export interface CheckResult {
  result: EpisodeResult;
  violations: string[];
  /** for each death: seconds since the last hunter sound the player could hear (excluding the strike) */
  warnings: number[];
  charges: number;
  hits: number;
  maxCampSeconds: number;
  /** per kill: seconds from the start of the final audible stretch to the strike */
  leads: number[];
}

export const CAMP_LIMIT_TEST = 40;
const EPS = 1e-6;

export function runChecked(bot: Bot, seed: number, maxSeconds: number, memory?: JsonValue): CheckResult {
  const violations: string[] = [];
  const warnings: number[] = [];
  let lastAudibleAtPlayer = -Infinity;
  let lastPlayerHeardByHunter = -Infinity;
  let chargeStart = -1;
  let prevSpeed = 0;
  let shriekTick = -1;
  let charges = 0, hits = 0;
  let staggerUntilTick = -1;
  let lastHitTick = -1e9;
  const audibleTimes: number[] = [];
  let lastAudibleShriek = -Infinity;
  const leads: number[] = [];
  let windupTick = -1;
  const camp: { since: number }[] = [];
  let maxCamp = 0;
  let objectivePts: Vec2[] | null = null;
  const v = (w: World, msg: string): void => { if (violations.length < 20) violations.push(`seed ${seed} t=${w.time.toFixed(2)}: ${msg}`); };

  const onTick = (w: World, events: SimEvent[]): void => {
    const h = w.hunters[0]!;
    const p = w.player;
    if (!objectivePts) objectivePts = [...w.level.def.relays.map((r) => r.pos), w.level.def.lift.panelPos];
    const head = { x: p.pos.x, y: p.eyeHeight, z: p.pos.z };
    const hhead = { x: h.pos.x, y: h.height - 0.2, z: h.pos.z };
    let strikeThisTick = false;
    const flinched = events.some((e) => e.type === 'hunter-cue' && e.cue === 'flinch');
    for (const e of events) {
      if (e.type === 'sound') {
        const s = e.sound;
        if (s.source === 'hunter') {
          if (s.kind === 'hunter-strike') strikeThisTick = true;
          else if (propagate(w, s, head).audible) {
            lastAudibleAtPlayer = w.time;
            audibleTimes.push(w.time);
            if (s.kind === 'hunter-shriek') lastAudibleShriek = w.time;
          }
          if (s.kind === 'hunter-shriek') shriekTick = w.tick;
          if (s.kind === 'door-locked') v(w, 'hunter rattled a locked door');
        } else if (s.source === 'player') {
          if (propagate(w, s, hhead).audible) lastPlayerHeardByHunter = w.time;
        }
      } else if (e.type === 'hunter-mode') {
        if (e.to === 'charge') {
          charges++;
          chargeStart = w.tick;
          if (shriekTick !== w.tick) v(w, 'charge without a shriek on the same tick');
        }
        if (e.to === 'attack') windupTick = w.tick;
      } else if (e.type === 'hunter-hit') {
        // DESIGN CHANGE (round 2, by the director): "a hit always staggers >= floor" became
        // "a hit that lands after >= 4 s without any hit staggers >= the learned floor (0.9 s min)".
        // Follow-up hits inside 4 s halve (down to ~0.2 s) and after 3 in a chain it commits: hits only make it flinch.
        hits++;
        const isolated = (w.tick - lastHitTick) * DT >= ISOLATION_WINDOW;
        lastHitTick = w.tick;
        if (isolated && flinched) v(w, 'an isolated hit was shrugged off');
        if (!flinched) {
          const min = isolated ? STAGGER_FLOOR : CHAIN_STAGGER_MIN;
          staggerUntilTick = Math.max(staggerUntilTick, w.tick + Math.floor(min / DT) - 1);
          windupTick = -1;
        }
      } else if (e.type === 'player-death') {
        warnings.push(w.time - lastAudibleAtPlayer);
        // warning lead: start of the final audible stretch (gaps < 3 s) before the kill
        let i = audibleTimes.length - 1;
        if (i >= 0 && w.time - audibleTimes[i]! < 3) {
          while (i > 0 && audibleTimes[i]! - audibleTimes[i - 1]! < 3) i--;
          const lead = w.time - audibleTimes[i]!;
          leads.push(lead);
          const shrieked = w.time - lastAudibleShriek < 10;
          if (lead < 1.0 - EPS && !shrieked) v(w, `kill with only ${lead.toFixed(2)} s of audible warning`);
        }
        if (!(w.time - lastAudibleAtPlayer <= 3)) v(w, `kill without warning (last audible hunter sound ${(w.time - lastAudibleAtPlayer).toFixed(2)} s before)`);
      }
    }
    // strikes: only after a full, uninterrupted attack wind-up, never while staggered
    if (strikeThisTick) {
      if (w.tick <= staggerUntilTick) v(w, 'strike during stagger');
      if (windupTick < 0 || (w.tick - windupTick) * DT < 0.6 - EPS) v(w, `strike without a full 0.6 s wind-up (${windupTick < 0 ? 'none' : ((w.tick - windupTick) * DT).toFixed(2)})`);
      windupTick = -1;
    }
    // a hit staggers at least the floor
    if (w.tick <= staggerUntilTick && h.mode !== 'staggered' && w.phase === 'playing') v(w, `hit did not stagger for its minimum (mode ${h.mode})`);
    // speed caps, no teleports
    const moved = Math.hypot(h.pos.x - h.prevPos.x, h.pos.z - h.prevPos.z);
    if (moved > AUDITOR_MAX_SPEED * DT + EPS) v(w, `hunter moved ${(moved / DT).toFixed(2)} m/s (cap ${AUDITOR_MAX_SPEED})`);
    // charge wind-up: for the first 0.8 s it never speeds up beyond a walk (it may still be slowing from its earlier pace)
    const speed = moved / DT;
    if (h.mode === 'charge' && chargeStart >= 0 && chargeStart < w.tick) {
      const t = (w.tick - chargeStart) * DT;
      if (t < 0.8 && speed > 1.35 && speed > prevSpeed + 1e-3) v(w, `charge accelerated during the wind-up (${speed.toFixed(2)} m/s at ${t.toFixed(2)} s)`);
    }
    prevSpeed = speed;
    // bodies do not overlap
    if (p.alive && Math.hypot(h.pos.x - p.pos.x, h.pos.z - p.pos.z) < h.radius + p.radius - 0.02) v(w, 'hunter and player bodies overlap');
    // never inside the locked lift car
    const liftDoor = w.doors.find((d) => d.doorwayId === w.level.def.lift.doorwayId);
    if (liftDoor?.locked && h.roomId === w.level.def.lift.carRoomId) v(w, 'hunter inside the locked lift car');
    // no camping near relays / lift panel without fresh player sound
    objectivePts.forEach((o, i) => {
      const near = Math.hypot(o.x - h.pos.x, o.z - h.pos.z) < CAMP_RADIUS;
      if (!camp[i]) camp[i] = { since: -1 };
      const c = camp[i]!;
      if (!near || lastPlayerHeardByHunter >= w.time - DT / 2) { c.since = -1; return; }
      if (c.since < 0) c.since = w.time;
      const dur = w.time - c.since;
      maxCamp = Math.max(maxCamp, dur);
      if (dur > CAMP_LIMIT_TEST && dur - DT <= CAMP_LIMIT_TEST) v(w, `camped within ${CAMP_RADIUS} m of objective ${i} for ${CAMP_LIMIT_TEST} s without player sound`);
    });
  };
  const result = runEpisode(bot, { seed, maxSeconds, ...(memory !== undefined ? { memory } : {}), onTick });
  return { result, violations, warnings, charges, hits, maxCampSeconds: maxCamp, leads };
}
