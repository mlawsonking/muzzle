/**
 * Onboarding and objective text, without DOM (unit-tested in tests/coach.test.ts).
 *
 * Coach: every hint is taught once, when it becomes relevant, and never stalls the sequence:
 *   - each line has a hard maximum display time (and a minimum, so a fast player can still read it);
 *   - a hint is only "wanted" while it is relevant (recent door / relay / hunter sound); a missed chance expires;
 *   - urgent hints (stand still, a hit, reload) may cut a calm line short once it has been read for a moment;
 *   - a line counts as taught once it was on screen for its minimum time; seen flags persist (muzzle.meta.v1 `hints`).
 * All timing is sim time, so lines freeze with the game while it is paused.
 */
import type { HintId } from '../game/meta';
import { propagate, type SimEvent, type World } from '../sim';

/** sim facts the hints react to (sim time stamps; -1e9 = never) */
export interface CoachFacts {
  look: number;
  moved: number;
  fired: boolean;
  hitAt: number;
  doorNearAt: number;
  doorUsed: boolean;
  relayNearAt: number;
  relayTouched: boolean;
  heardNearAt: number;
}

interface HintDef {
  /** internal key (brief has two lines) */
  key: string;
  /** persisted flag */
  flag: HintId;
  text: (f: CoachFacts) => string;
  /** seconds on screen before it can be dismissed by `done` (and before it counts as taught) */
  min: number;
  /** hard cap: the line always goes after this long */
  max: number;
  prio: number;
  urgent?: boolean;
  want(w: World, f: CoachFacts, c: Coach): boolean;
  done?(w: World, f: CoachFacts): boolean;
}

const NEVER = -1e9;
/** how long a moment of relevance keeps a hint wanted */
const FRESH = 6;
/** pause between two lines, so each one reads as new */
export const LINE_GAP = 1.0;
/** a hunter sound within this much path counts as "nearby" for the stand-still hint */
export const HEARD_NEAR_M = 14;

export const HINTS: readonly HintDef[] = [
  {
    // the first night after The Descent (planMode): the one thing it did not teach, where the floor plan is
    key: 'plan', flag: 'plan', min: 6.5, max: 8, prio: 46,
    text: () => 'The plan is on the wall. Fire to read it.\nThree relays, then the lift.',
    want: (w, _f, c) => c.planMode && w.time > 0.8 && !c.isSeen('plan'),
  },
  {
    key: 'brief1', flag: 'brief', min: 5.5, max: 5.5, prio: 45,
    text: () => 'The station’s power is cut at three relay panels. Their red lights still burn.',
    // the plan line (once, after The Descent) stands in for this one
    want: (w, _f, c) => w.time > 0.8 && !c.isSeen('brief') && !(c.planMode && !c.isSeen('plan')),
  },
  {
    key: 'brief2', flag: 'brief', min: 5.5, max: 5.5, prio: 44,
    // the owner walked past the relay rooms: say what their doors look like (the plan is in the pre-descent brief)
    text: () => 'Throw all three to power the lift. Relay doors: two amber lights, a yellow letter.',
    want: (_w, _f, c) => (c.wasShown('brief1') || (c.planMode && c.wasShown('plan'))) && !c.isSeen('brief'),
  },
  {
    key: 'look', flag: 'look', min: 2.5, max: 7, prio: 30,
    text: () => 'Move the mouse to look.',
    want: (w, _f, c) => w.time > 1.5 && (c.isSeen('brief') || c.wasShown('brief2')),
    done: (_w, f) => f.look > 1.2,
  },
  {
    key: 'move', flag: 'move', min: 3, max: 9, prio: 29,
    text: () => 'W A S D to move. Walking is quiet. Running (Shift) is not.',
    want: (_w, _f, c) => c.isSeen('look'),
    done: (_w, f) => f.moved > 2.5,
  },
  {
    key: 'fire', flag: 'fire', min: 5, max: 9, prio: 28,
    text: (f) => (f.fired
      ? 'The flash is the only light you have. Every shot tells it where you are.'
      : 'Click to fire. The flash is the only light you have, and every shot tells it where you are.'),
    want: (w, f, c) => c.isSeen('move') || f.fired || w.time > 45,
    done: (_w, f) => f.fired,
  },
  {
    key: 'hit', flag: 'hit', min: 4.5, max: 4.5, prio: 80, urgent: true,
    text: () => 'A hit only staggers it. It will come again.',
    want: (w, f) => w.time - f.hitAt < FRESH,
  },
  {
    key: 'reload', flag: 'reload', min: 2.5, max: 7, prio: 70, urgent: true,
    text: () => 'R reload. It hears that too.',
    want: (w) => w.player.weapon.mag <= 3 && !w.player.weapon.reloading,
    done: (w) => w.player.weapon.reloading,
  },
  {
    key: 'still', flag: 'still', min: 4.5, max: 4.5, prio: 90, urgent: true,
    text: () => 'Stand still. It hunts by sound.',
    want: (w, f) => w.time - f.heardNearAt < FRESH,
  },
  {
    key: 'relay', flag: 'relay', min: 3, max: 7, prio: 60,
    text: () => 'Hold E to throw the relay. It will hear the clunk.',
    want: (w, f) => w.time - f.relayNearAt < FRESH && !f.relayTouched,
    done: (_w, f) => f.relayTouched,
  },
  {
    key: 'door', flag: 'door', min: 3, max: 6, prio: 50,
    text: () => 'E opens and closes doors. Running into one is loud.',
    want: (w, f) => w.time - f.doorNearAt < FRESH && !f.doorUsed,
    done: (_w, f) => f.doorUsed,
  },
];

function angleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

export class Coach {
  facts: CoachFacts = Coach.freshFacts();
  private seen: Set<HintId>;
  private shown = new Set<string>();
  private cur: HintDef | null = null;
  private curStart = 0;
  private gapUntil = 0;
  private startX = 0;
  private startZ = 0;
  private lastYaw = 0;
  private lastPitch = 0;
  private world: World | null = null;
  /** the night right after The Descent: open with the floor-plan line instead of the first brief line */
  planMode = false;

  /** @param seen hints already taught (from meta); @param onSeen persist a newly taught hint */
  constructor(seen: Iterable<HintId>, private readonly onSeen: (id: HintId) => void = () => {}) {
    this.seen = new Set(seen);
  }

  static freshFacts(): CoachFacts {
    return { look: 0, moved: 0, fired: false, hitAt: NEVER, doorNearAt: NEVER, doorUsed: false, relayNearAt: NEVER, relayTouched: false, heardNearAt: NEVER };
  }

  isSeen(id: HintId): boolean { return this.seen.has(id); }
  wasShown(key: string): boolean { return this.shown.has(key); }
  /** "Replay hints" */
  resetSeen(seen: Iterable<HintId> = []): void { this.seen = new Set(seen); this.shown.clear(); }
  /** key of the line on screen (debug/tests) */
  get current(): string | null { return this.cur?.key ?? null; }

  /** a new night */
  begin(world: World): void {
    this.world = world;
    this.facts = Coach.freshFacts();
    this.shown.clear();
    this.cur = null;
    this.gapUntil = 0;
    const p = world.player;
    this.startX = p.pos.x; this.startZ = p.pos.z; this.lastYaw = p.yaw; this.lastPitch = p.pitch;
  }

  private observe(w: World, events: readonly SimEvent[]): void {
    const f = this.facts, p = w.player, now = w.time;
    f.look += Math.abs(angleDiff(p.yaw, this.lastYaw)) + Math.abs(p.pitch - this.lastPitch);
    this.lastYaw = p.yaw; this.lastPitch = p.pitch;
    f.moved = Math.max(f.moved, Math.hypot(p.pos.x - this.startX, p.pos.z - this.startZ));
    if (p.interact.kind === 'door') f.doorNearAt = now;
    if (p.interact.kind === 'relay') f.relayNearAt = now;
    else {
      for (const rd of w.level.def.relays) {
        const st = w.relays.find((r) => r.id === rd.id);
        if (st && !st.thrown && p.roomId === rd.roomId && Math.hypot(p.pos.x - rd.pos.x, p.pos.z - rd.pos.z) < 4) f.relayNearAt = now;
      }
    }
    for (const e of events) {
      if (e.type === 'shot') f.fired = true;
      else if (e.type === 'hunter-hit') f.hitAt = now;
      else if (e.type === 'door' && e.by === 'player') f.doorUsed = true;
      else if (e.type === 'relay') f.relayTouched = true;
      else if (e.type === 'sound' && e.sound.source === 'hunter' && p.alive) {
        const pr = propagate(w, e.sound, { x: p.pos.x, y: p.eyeHeight, z: p.pos.z });
        if (pr.audible && pr.pathLength <= HEARD_NEAR_M) f.heardNearAt = now;
      }
    }
  }

  private finish(now: number, counted: boolean): void {
    const h = this.cur;
    if (!h) return;
    if (counted) {
      this.shown.add(h.key);
      // after The Descent the plan line stands in for the first brief line
      if (h.key === 'plan') this.shown.add('brief1');
      // multi-line hints (the brief) are taught once their last line has been read
      const last = !HINTS.some((x) => x.flag === h.flag && x.key !== h.key && !this.shown.has(x.key));
      if (last && !this.seen.has(h.flag)) { this.seen.add(h.flag); this.onSeen(h.flag); }
    }
    this.cur = null;
    this.gapUntil = now + LINE_GAP;
  }

  private pick(w: World): HintDef | null {
    let best: HintDef | null = null;
    for (const h of HINTS) {
      if (this.seen.has(h.flag) || this.shown.has(h.key)) continue;
      if (!h.want(w, this.facts, this)) continue;
      if (!best || h.prio > best.prio) best = h;
    }
    return best;
  }

  /** per frame: returns the line to show ('' = none) */
  update(w: World, events: readonly SimEvent[]): string {
    if (w !== this.world) this.begin(w);
    this.observe(w, events);
    const now = w.time;
    if (w.phase !== 'playing') { if (this.cur) this.finish(now, now - this.curStart >= this.cur.min); return ''; }
    if (this.cur) {
      const h = this.cur, shown = now - this.curStart;
      const next = this.pick(w);
      if (shown >= h.max || (shown >= h.min && h.done?.(w, this.facts))) this.finish(now, true);
      else if (next?.urgent && !h.urgent && next !== h && shown >= 1.5) this.finish(now, shown >= h.min);
    }
    if (!this.cur && now >= this.gapUntil) {
      const next = this.pick(w);
      if (next) { this.cur = next; this.curStart = now; }
    }
    return this.cur ? this.cur.text(this.facts) : '';
  }
}

// ------------------------------------------------------------------ objective text

export interface ObjectiveItem { text: string; done: boolean }

const shortRelayName = (label: string, i: number): string => {
  // 'Relay A (Hydrophone Lab)' -> 'Relay A · Hydrophone Lab'
  const m = /^(.*?)\s*\((.*)\)\s*$/.exec(label);
  return m ? `${m[1]} · ${m[2]}` : label || `Relay ${i + 1}`;
};

/** the objective as one short line (HUD, resume) */
export function objectiveLine(w: World): string {
  const total = w.relays.length;
  const done = w.relays.filter((r) => r.thrown).length;
  if (w.lift.phase === 'open') return 'Board the lift';
  if (w.lift.phase === 'moving') return `The lift is coming. ${Math.max(0, Math.ceil(w.lift.eta))}`;
  if (done >= total) return 'Power is on. Call the lift';
  return `Relays ${done} of ${total}. Then the lift`;
}

/** the objective as a checklist (pause screen) */
export function objectiveItems(w: World): ObjectiveItem[] {
  const items: ObjectiveItem[] = w.level.def.relays.map((rd, i) => ({
    text: shortRelayName(rd.label ?? '', i),
    done: !!w.relays.find((r) => r.id === rd.id)?.thrown,
  }));
  const lift = w.lift.phase;
  const travel = Math.round(w.level.def.lift.travelTime);
  items.push({
    text: lift === 'moving' ? `Lift called. It arrives in ${Math.max(0, Math.ceil(w.lift.eta))} s` : `Call the lift from the panel in the Lift Lobby. It takes ${travel} s, and it is loud`,
    done: lift === 'moving' || lift === 'open',
  });
  items.push({ text: lift === 'open' ? 'Board the lift. It is open' : 'Board the lift', done: false });
  return items;
}
