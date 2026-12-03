/**
 * The Auditor's learned memory (v1). Small, versioned JSON persisted between nights through
 * HunterBrain.serialize()/deserialize() (the game stores it as `muzzle.memory.v1`).
 *
 * Everything here is learned ONLY from what the Auditor perceived:
 *  - routes:  where (room) and through which doorway it HEARD the player (its own localisation, not the truth)
 *  - hiding:  where it lost the player (its last belief) and where it found / killed them (where it touched them)
 *  - cadence: how the player's shots were spaced around each hit that landed on it
 *
 * A new night (deserialize) decays everything so it adapts rather than ratchets, and every value is capped
 * so a veteran save is harder, never impossible.
 */
import { LEVEL_M1 } from '../level/m1';
import type { JsonValue, LevelDef, Vec2 } from '../types';

export const MEMORY_VERSION = 1;

export type CadenceClass = 'rapid' | 'measured' | 'single';
export const CADENCE_CLASSES: CadenceClass[] = ['rapid', 'measured', 'single'];
/** shots < 0.6 s apart are rapid; 0.6..1.5 measured; > 1.5 single (or the first shot) */
export function classifyCadence(interval: number): CadenceClass {
  return interval < 0.6 ? 'rapid' : interval <= 1.5 ? 'measured' : 'single';
}

export interface Spot { x: number; z: number; n: number }
export interface MemoryData {
  v: number;
  brain: 'auditor';
  /** nights started with this memory (incremented by deserialize) */
  nights: number;
  /** room id -> how often it heard the player there (capped) */
  rooms: Record<string, number>;
  /** doorway id -> how often it heard the player pass through (capped) */
  doors: Record<string, number>;
  /** where it lost the player */
  lost: Spot[];
  /** where it found (touched) or killed the player */
  found: Spot[];
  /** stagger exposure per firing cadence: 0 = fresh (2.4 s stagger), STAGGER_EXPOSURE_CAP = floor */
  cadence: Record<CadenceClass, number>;
  /** relay id -> how often it was the first relay it heard thrown in a night (additive field; absent in older blobs) */
  firstRelay: Record<string, number>;
}

// ---- caps and rates
export const ROOM_CAP = 40;
export const DOOR_CAP = 25;
export const SPOT_MAX = 8;
export const FIRST_RELAY_CAP = 10;
export const SPOT_N_CAP = 6;
export const SPOT_MERGE_RADIUS = 2.5;
/** per-night decay of every learned value (new night = deserialize) */
export const NIGHT_DECAY = 0.6;
export const STAGGER_FRESH = 2.4;
export const STAGGER_FLOOR = 0.9;
/** seconds of stagger lost per unit exposure of the class used */
export const STAGGER_LEARN_RATE = 0.2;
export const STAGGER_EXPOSURE_CAP = (STAGGER_FRESH - STAGGER_FLOOR) / STAGGER_LEARN_RATE;
/** exposure recovered by the other classes on each hit */
export const CADENCE_RECOVERY = 0.25;

export function emptyMemory(): MemoryData {
  return { v: MEMORY_VERSION, brain: 'auditor', nights: 0, rooms: {}, doors: {}, lost: [], found: [], cadence: { rapid: 0, measured: 0, single: 0 }, firstRelay: {} };
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const finite = (x: unknown, lo: number, hi: number): number | null => (typeof x === 'number' && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : null);

function parseCounts(x: unknown, cap: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isObj(x)) return out;
  for (const k of Object.keys(x).sort().slice(0, 64)) {
    if (k.length > 64) continue;
    const v = finite(x[k], 0, cap);
    if (v !== null && v > 0) out[k] = v;
  }
  return out;
}
function parseSpots(x: unknown): Spot[] {
  if (!Array.isArray(x)) return [];
  const out: Spot[] = [];
  for (const s of x.slice(0, SPOT_MAX)) {
    if (!isObj(s)) continue;
    const px = finite(s.x, -1000, 1000), pz = finite(s.z, -1000, 1000), n = finite(s.n, 0, SPOT_N_CAP);
    if (px !== null && pz !== null && n !== null && n > 0) out.push({ x: px, z: pz, n });
  }
  return out;
}

/** Validate a stored blob. Anything corrupt, foreign or from another version returns null (= start fresh). */
export function parseMemory(json: unknown): MemoryData | null {
  try {
    if (!isObj(json) || json.v !== MEMORY_VERSION || json.brain !== 'auditor') return null;
    const m = emptyMemory();
    m.nights = Math.floor(finite(json.nights, 0, 1e6) ?? 0);
    m.rooms = parseCounts(json.rooms, ROOM_CAP);
    m.doors = parseCounts(json.doors, DOOR_CAP);
    m.lost = parseSpots(json.lost);
    m.found = parseSpots(json.found);
    m.firstRelay = parseCounts(json.firstRelay, FIRST_RELAY_CAP);
    if (isObj(json.cadence)) for (const c of CADENCE_CLASSES) m.cadence[c] = finite(json.cadence[c], 0, STAGGER_EXPOSURE_CAP) ?? 0;
    return m;
  } catch {
    return null;
  }
}

const r3 = (v: number): number => Math.round(v * 1000) / 1000;

/** Start of a new night: decay everything (adapt, never ratchet). */
export function decayForNewNight(m: MemoryData): MemoryData {
  const d = NIGHT_DECAY;
  const counts = (c: Record<string, number>): Record<string, number> => {
    const o: Record<string, number> = {};
    for (const k of Object.keys(c)) { const v = r3(c[k]! * d); if (v >= 0.25) o[k] = v; }
    return o;
  };
  const spots = (s: Spot[]): Spot[] => s.map((p) => ({ ...p, n: r3(p.n * d) })).filter((p) => p.n >= 0.25);
  return {
    v: MEMORY_VERSION, brain: 'auditor', nights: m.nights + 1,
    rooms: counts(m.rooms), doors: counts(m.doors), lost: spots(m.lost), found: spots(m.found),
    cadence: { rapid: r3(m.cadence.rapid * d), measured: r3(m.cadence.measured * d), single: r3(m.cadence.single * d) },
    firstRelay: counts(m.firstRelay),
  };
}

export function toJson(m: MemoryData): JsonValue {
  const counts = (c: Record<string, number>): Record<string, number> => {
    const o: Record<string, number> = {};
    for (const k of Object.keys(c).sort()) o[k] = r3(c[k]!);
    return o;
  };
  const spots = (s: Spot[]): JsonValue => s.map((p) => ({ x: r3(p.x), z: r3(p.z), n: r3(p.n) }));
  return {
    v: MEMORY_VERSION, brain: 'auditor', nights: m.nights,
    rooms: counts(m.rooms), doors: counts(m.doors), lost: spots(m.lost), found: spots(m.found),
    cadence: { rapid: r3(m.cadence.rapid), measured: r3(m.cadence.measured), single: r3(m.cadence.single) },
    firstRelay: counts(m.firstRelay),
  };
}

// ---- learning operations
export function bump(c: Record<string, number>, key: string, amount: number, cap: number): void {
  c[key] = Math.min(cap, (c[key] ?? 0) + amount);
}
export function addSpot(list: Spot[], p: Vec2, amount = 1): void {
  const near = list.find((s) => Math.hypot(s.x - p.x, s.z - p.z) < SPOT_MERGE_RADIUS);
  if (near) {
    const w = near.n / (near.n + amount);
    near.x = near.x * w + p.x * (1 - w); near.z = near.z * w + p.z * (1 - w);
    near.n = Math.min(SPOT_N_CAP, near.n + amount);
  } else {
    list.push({ x: p.x, z: p.z, n: amount });
    if (list.length > SPOT_MAX) { list.sort((a, b) => b.n - a.n); list.length = SPOT_MAX; }
  }
}
/** Stagger duration (before diminishing returns) for a cadence class. Never below the floor. */
export function staggerFor(m: MemoryData, c: CadenceClass): number {
  return Math.max(STAGGER_FLOOR, STAGGER_FRESH - STAGGER_LEARN_RATE * m.cadence[c]);
}
/** A hit with cadence `c` landed: that class is learned, the others recover a little. */
export function learnCadence(m: MemoryData, c: CadenceClass): void {
  for (const k of CADENCE_CLASSES) {
    if (k === c) m.cadence[k] = Math.min(STAGGER_EXPOSURE_CAP, m.cadence[k] + 1);
    else m.cadence[k] = Math.max(0, m.cadence[k] - CADENCE_RECOVERY);
  }
}

/** thresholds the Auditor acts on (describeMemory reports exactly these) */
export const AMBUSH_DOOR_MIN = 2;
export const FIRST_RELAY_MIN = 1.2;
export const LEARNED_SPOT_MIN = 0.6;
/** the relay it expects the player to take first, if it has learned one */
export function favouredFirstRelay(m: MemoryData): string | null {
  const t = topKey(m.firstRelay);
  return t && t[1] >= FIRST_RELAY_MIN && share(m.firstRelay, t[0]) >= 0.5 ? t[0] : null;
}
/** doorways it ambushes at, strongest first */
export function ambushDoors(m: MemoryData): string[] {
  return Object.keys(m.doors).filter((k) => m.doors[k]! >= AMBUSH_DOOR_MIN).sort((a, b) => m.doors[b]! - m.doors[a]! || (a < b ? -1 : 1));
}

/** share 0..1 of a key in a count table */
export function share(c: Record<string, number>, key: string): number {
  let sum = 0;
  for (const k of Object.keys(c)) sum += c[k]!;
  return sum > 0 ? (c[key] ?? 0) / sum : 0;
}
export function topKey(c: Record<string, number>): [string, number] | null {
  let best: [string, number] | null = null;
  for (const k of Object.keys(c).sort()) if (!best || c[k]! > best[1]) best = [k, c[k]!];
  return best;
}

/**
 * 3-5 plain-English lines about what the Auditor has learned (debug overlay, death screen).
 * Accepts the raw stored JSON; a corrupt blob reads as "remembers nothing".
 */
export function describeMemory(json: unknown, level: LevelDef = LEVEL_M1): string[] {
  const m = parseMemory(json);
  const roomName = (id: string): string => level.rooms.find((r) => r.id === id)?.name.replace(/\s*\(.*\)$/, '') ?? id;
  const roomOf = (p: Vec2): string | null => {
    const r = level.rooms.find((q) => p.x >= q.rect.x0 && p.x <= q.rect.x1 && p.z >= q.rect.z0 && p.z <= q.rect.z1);
    return r ? r.name.replace(/\s*\(.*\)$/, '') : null;
  };
  if (!m) return ['It remembers nothing of you.', 'It hunts by sound alone.', 'Every shot tells it where you are.'];
  // each line corresponds to a learned value that is over the threshold the Auditor actually acts on
  const lines: string[] = [];
  lines.push(m.nights === 0 ? 'This is its first night with you.' : `It has hunted you for ${m.nights} night${m.nights === 1 ? '' : 's'}.`);
  const fr = favouredFirstRelay(m);
  if (fr) { const r = level.relays.find((x) => x.id === fr); if (r) lines.push(`It waits near the ${roomName(r.roomId)} at the start: you always go there first.`); }
  const doors = ambushDoors(m);
  if (doors.length) {
    const d = level.doorways.find((x) => x.id === doors[0]);
    if (d) lines.push(`It lies in wait at the doorway between the ${roomName(d.a)} and the ${roomName(d.b)}.`);
  }
  const spots = [...m.found.map((s) => ({ ...s, n: s.n * 1.5 })), ...m.lost].filter((s) => s.n >= LEARNED_SPOT_MIN).sort((a, b) => b.n - a.n);
  const s0 = spots[0];
  if (s0) { const rn = roomOf(s0); if (rn) lines.push(`When it loses you, it checks the ${rn} first.`); }
  let worst: CadenceClass | null = null;
  for (const c of CADENCE_CLASSES) if (m.cadence[c] >= 1.5 && (!worst || m.cadence[c] > m.cadence[worst])) worst = c;
  if (worst) {
    const label = worst === 'rapid' ? 'Rapid fire' : worst === 'measured' ? 'Measured shots' : 'Single shots';
    lines.push(`${label} stagger it for ${staggerFor(m, worst).toFixed(1)} s now, not ${STAGGER_FRESH.toFixed(1)} s.`);
  }
  const tr = topKey(m.rooms);
  if (tr && tr[1] >= 3 && share(m.rooms, tr[0]) >= 0.12) lines.push(`It patrols the ${roomName(tr[0])}: you favour it.`);
  if (lines.length < 3) lines.push('It does not know your habits yet.');
  if (lines.length < 3) lines.push('Every shot tells it where you are.');
  return lines.slice(0, 5);
}
