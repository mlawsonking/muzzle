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
  /**
   * "prev>next" -> how often it heard relay `next` thrown right after `prev` ('start' = the first of the night).
   * Learned only from relay clunks it heard (additive field; absent in older blobs).
   */
  relaySeq: Record<string, number>;
  /**
   * How competent the player has shown itself, from what it heard: relays thrown, the lift called, how long the
   * nights lasted (`nightScore`, added at the end of each night, decayed like everything else). Learned habits act
   * in proportion to `competence()`: a struggling player is not hunted with what it learned (additive field; an
   * older blob without it is estimated from the relays it heard thrown).
   */
  skill: number;
}

// ---- caps and rates
export const ROOM_CAP = 40;
export const DOOR_CAP = 25;
export const SPOT_MAX = 8;
export const FIRST_RELAY_CAP = 10;
export const RELAY_SEQ_CAP = 4;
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

// ---- competence: learning must not pile onto a struggling player
export const SKILL_CAP = 10;
/** competence() is 0 at or below SKILL_ZERO and 1 at SKILL_FULL (a player who throws every relay most nights) */
export const SKILL_ZERO = 1;
export const SKILL_FULL = 6;
/** learned routes (interception) only once competence reaches this */
export const INTERCEPT_COMPETENCE = 0.5;
/** what a night adds to skill: each relay heard thrown 1, the lift called 2, up to 1 for a night that lasted 5 minutes */
export function nightScore(relays: number, liftCalled: boolean, seconds: number): number {
  return relays + (liftCalled ? 2 : 0) + Math.min(1, Math.max(0, seconds) / 300);
}
export function competence(m: MemoryData): number {
  return Math.min(1, Math.max(0, (m.skill - SKILL_ZERO) / (SKILL_FULL - SKILL_ZERO)));
}
/**
 * How much of tonight's lessons about places (rooms, doorways, where it lost / found the player) and cadence are
 * kept, by how long the night lasted: nothing for a night under LEARN_START s, all of it from LEARN_FULL s. A death
 * in the first minute teaches it nothing about where the player starts. (Within the night it acts on all of it.)
 */
export const LEARN_START = 60;
export const LEARN_FULL = 150;
export function learnWeight(t: number): number {
  return Math.min(1, Math.max(0, (t - LEARN_START) / (LEARN_FULL - LEARN_START)));
}

export function emptyMemory(): MemoryData {
  return { v: MEMORY_VERSION, brain: 'auditor', nights: 0, rooms: {}, doors: {}, lost: [], found: [], cadence: { rapid: 0, measured: 0, single: 0 }, firstRelay: {}, relaySeq: {}, skill: 0 };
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
    m.relaySeq = parseCounts(json.relaySeq, RELAY_SEQ_CAP);
    if (isObj(json.cadence)) for (const c of CADENCE_CLASSES) m.cadence[c] = finite(json.cadence[c], 0, STAGGER_EXPOSURE_CAP) ?? 0;
    // older blobs have no skill: estimate it from the relays it heard thrown (a relay habit means a player who gets around)
    const sk = finite(json.skill, 0, SKILL_CAP);
    if (sk !== null) m.skill = sk;
    else {
      let seq = 0;
      for (const k of Object.keys(m.relaySeq)) seq += m.relaySeq[k]!;
      if (!seq) for (const k of Object.keys(m.firstRelay)) seq += m.firstRelay[k]!;
      m.skill = Math.min(SKILL_CAP, seq);
    }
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
    firstRelay: counts(m.firstRelay), relaySeq: counts(m.relaySeq), skill: r3(m.skill * d),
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
    firstRelay: counts(m.firstRelay), relaySeq: counts(m.relaySeq), skill: r3(m.skill),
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
export function learnCadence(m: MemoryData, c: CadenceClass, amount = 1): void {
  for (const k of CADENCE_CLASSES) {
    if (k === c) m.cadence[k] = Math.min(STAGGER_EXPOSURE_CAP, m.cadence[k] + amount);
    else m.cadence[k] = Math.max(0, m.cadence[k] - CADENCE_RECOVERY * amount);
  }
}
/**
 * What the Auditor acts on for a player of this memory's competence: every learned count, spot and cadence
 * exposure scaled by competence(); learned relay routes only from INTERCEPT_COMPETENCE. The stored memory keeps
 * everything (a player who gets better meets all of it); a struggling player meets little of it.
 */
export function effectiveMemory(m: MemoryData): MemoryData {
  const k = competence(m);
  const counts = (c: Record<string, number>): Record<string, number> => {
    const o: Record<string, number> = {};
    for (const key of Object.keys(c)) { const v = c[key]! * k; if (v > 0) o[key] = v; }
    return o;
  };
  const spots = (sp: Spot[]): Spot[] => sp.map((p) => ({ ...p, n: p.n * k })).filter((p) => p.n > 0);
  const routes = k >= INTERCEPT_COMPETENCE;
  return {
    v: m.v, brain: 'auditor', nights: m.nights, skill: m.skill,
    rooms: counts(m.rooms), doors: counts(m.doors), lost: spots(m.lost), found: spots(m.found),
    cadence: { rapid: m.cadence.rapid * k, measured: m.cadence.measured * k, single: m.cadence.single * k },
    firstRelay: routes ? { ...m.firstRelay } : {}, relaySeq: routes ? { ...m.relaySeq } : {},
  };
}

/** thresholds the Auditor acts on (describeMemory reports exactly these) */
export const AMBUSH_DOOR_MIN = 2;
export const FIRST_RELAY_MIN = 1.2;
export const LEARNED_SPOT_MIN = 0.6;
/** a relay sequence step it acts on: heard on most of the last ~3 nights (one bump a night decays 0.6/night) */
export const RELAY_SEQ_MIN = 0.9;
/** and it must be the clear habit after `prev` */
export const RELAY_SEQ_SHARE = 0.6;
/**
 * The relay it expects the player to throw after `prev` ('start' = first of the night), if it has learned a habit,
 * skipping relays already heard tonight.
 */
export function predictNextRelay(m: MemoryData, prev: string, heard: readonly string[] = []): string | null {
  const c: Record<string, number> = {};
  for (const k of Object.keys(m.relaySeq)) {
    const i = k.indexOf('>');
    if (i < 0 || k.slice(0, i) !== prev) continue;
    const next = k.slice(i + 1);
    if (!heard.includes(next)) c[next] = m.relaySeq[k]!;
  }
  // older blobs only know the first relay
  if (prev === 'start' && !Object.keys(c).length) for (const k of Object.keys(m.firstRelay)) if (!heard.includes(k)) c[k] = m.firstRelay[k]! * (RELAY_SEQ_MIN / FIRST_RELAY_MIN);
  const t = topKey(c);
  return t && t[1] >= RELAY_SEQ_MIN && share(c, t[0]) >= RELAY_SEQ_SHARE ? t[0] : null;
}
/** the relay it expects the player to take first, if it has learned one */
export function favouredFirstRelay(m: MemoryData): string | null {
  return predictNextRelay(m, 'start');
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

/** room patrol bias the Auditor's roam acts on (pickRoamGoal weights rooms by learned share) */
export const ROOM_LEARNED_MIN = 3;
export const ROOM_LEARNED_SHARE = 0.12;
/** a cadence is reported once it has cost this much stagger; "no longer stops it" once at most this long */
export const CADENCE_REPORT_MIN = 1.5;
export const CADENCE_SHRUG = 1.3;

/**
 * 3-5 plain-English lines about what the Auditor has learned (debug overlay, death screen): a header, then up to
 * 4 specific lines. Each specific line is printed only when the matching value, as the NEXT night will load it
 * (after the per-night decay), is over the threshold the Auditor acts on.
 * Accepts the raw stored JSON; a corrupt blob reads as "remembers nothing".
 */
export function describeMemory(json: unknown, level: LevelDef = LEVEL_M1): string[] {
  const raw = parseMemory(json);
  const name = (id: string): string => level.rooms.find((r) => r.id === id)?.name.replace(/\s*\(.*\)$/, '') ?? id;
  const the = (id: string): string => { const n = name(id); return /^the /i.test(n) ? n.replace(/^The /, 'the ') : `the ${n}`; };
  const roomOf = (p: Vec2): string | null => {
    const r = level.rooms.find((q) => p.x >= q.rect.x0 && p.x <= q.rect.x1 && p.z >= q.rect.z0 && p.z <= q.rect.z1);
    return r ? r.id : null;
  };
  if (!raw) return ['It remembers nothing of you.', 'It hunts by sound alone.', 'Every shot tells it where you are.'];
  const head = raw.nights === 0 ? 'This is its first night with you.' : `It has hunted you for ${raw.nights} night${raw.nights === 1 ? '' : 's'}.`;
  // what the next night acts on (scaled by the competence the player has shown)
  const m = effectiveMemory(decayForNewNight(raw));
  const lines: string[] = [];
  const relayRoom = (id: string): string | null => level.relays.find((x) => x.id === id)?.roomId ?? null;
  // learned route: where it goes ahead of the player (interception)
  const first = predictNextRelay(m, 'start');
  const fr = first ? relayRoom(first) : null;
  if (first && fr) {
    lines.push(`It waits near ${the(fr)}. You always go there first.`);
    const second = predictNextRelay(m, first, [first]);
    const sr = second ? relayRoom(second) : null;
    if (sr) lines.push(`After ${the(fr)}, it goes ahead of you to ${the(sr)}.`);
  }
  // learned hiding / kill places (searched first, patrolled)
  const spots = [...m.found.map((s) => ({ ...s, n: s.n * 1.5 })), ...m.lost].filter((s) => s.n >= LEARNED_SPOT_MIN).sort((a, b) => b.n - a.n);
  const s0 = spots[0] ? roomOf(spots[0]) : null;
  if (s0) lines.push(`When it loses you, it checks ${the(s0)} first.`);
  // firing cadence
  let worst: CadenceClass | null = null;
  for (const c of CADENCE_CLASSES) if (STAGGER_FRESH - staggerFor(m, c) >= STAGGER_LEARN_RATE * CADENCE_REPORT_MIN && (!worst || m.cadence[c] > m.cadence[worst])) worst = c;
  if (worst) {
    const label = worst === 'rapid' ? 'Rapid fire' : worst === 'measured' ? 'Measured fire' : 'A single shot';
    const st = staggerFor(m, worst);
    lines.push(st <= CADENCE_SHRUG ? `${label} no longer stops it for long.` : `${label} staggers it for ${st.toFixed(1)} s now, not ${STAGGER_FRESH.toFixed(1)} s.`);
  }
  // doorway waits
  const doors = ambushDoors(m);
  const d = doors.length ? level.doorways.find((x) => x.id === doors[0]) : undefined;
  if (d) lines.push(`It lies in wait at the doorway between ${the(d.a)} and ${the(d.b)}.`);
  // patrol bias
  const tr = topKey(m.rooms);
  if (tr && tr[1] >= ROOM_LEARNED_MIN && share(m.rooms, tr[0]) >= ROOM_LEARNED_SHARE) lines.push(`It has learned ${the(tr[0])}.`);
  const out = [head, ...lines.slice(0, 4)];
  if (out.length < 3) out.push('It does not know your habits yet.');
  if (out.length < 3) out.push('Every shot tells it where you are.');
  return out;
}
