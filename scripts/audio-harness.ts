/**
 * Browser-side offline render harness (bundled by scripts/audio-render.cjs with esbuild and run
 * in headless Chromium). Each scene drives a real sim World plus scripted hunter events, and
 * feeds the REAL audio engine (src/audio/engine.ts) running on an OfflineAudioContext, frame
 * by frame (ctx.suspend at every 1/60 s). Returns the rendered stereo buffer plus probes.
 */
import { createMuzzleAudio, type AudioLayers, type MuzzleAudio } from '../src/audio/engine';
import { DescentBot, observe } from '../src/bot';
import {
  createDescentWorld, createWorld, descentOf, LEVEL_M1, makeInput, propagate, roomAt, step, teleportHunter, teleportPlayer, type LevelDef,
  type HunterBrain, type HunterMode, type Input, type SimEvent, type SoundEvent, type SoundKind, type World,
} from '../src/sim';

const SR = 44100;
const FPS = 60;

const idleBrain = (): HunterBrain => ({ name: 'idle', step() {}, onSound() {}, onShotHit() {}, serialize: () => null, deserialize() {} });

interface FrameOut { input?: Partial<Input>; events?: SimEvent[] }
interface SceneCtx { world: World; audio: MuzzleAudio; t: number; k: number; mark(label: string): void; probe(key: string, v: unknown): void; restart(): void }
interface Scene {
  dur: number;
  /** build the World from this level instead of M1 */
  level?: LevelDef;
  layers: Partial<AudioLayers>;
  settings?: { dynamicRange?: 'full' | 'night' };
  /** build the World with this instead (The Descent: its director and scripted hunter run for real) */
  make?: () => World;
  /** the sim drives the hunter (no freezing, its own sounds kept): The Descent scenes */
  live?: boolean;
  setup(world: World): void;
  frame(c: SceneCtx): FrameOut | void;
}

// ------------------------------------------------------------------ helpers
let sid = 100000;
function sound(world: World, kind: SoundKind | string, pos: { x: number; y: number; z: number }, loudness: number, source: SoundEvent['source'], extra: Partial<SoundEvent> = {}): SimEvent {
  const room = roomAt(world.level, { x: pos.x, z: pos.z });
  const ev: SoundEvent = { id: sid++, kind: kind as SoundKind, pos, loudness, time: world.time, source, sourceId: source === 'hunter' ? 'auditor' : source, roomId: room ? room.id : null, ...extra };
  if (!ev.material && room) ev.material = room.acoustics.floor;
  return { type: 'sound', tick: world.tick, sound: ev };
}
function placeHunter(world: World, x: number, z: number, facing = 0, mode?: HunterMode): SimEvent[] {
  const h = world.hunters[0]!;
  const out: SimEvent[] = [];
  const vx = x - h.pos.x, vz = z - h.pos.z;
  h.vel = { x: vx * FPS, z: vz * FPS };
  h.prevPos = { ...h.pos };
  h.pos = { x, z };
  h.facing = facing; h.prevFacing = facing;
  h.roomId = roomAt(world.level, h.pos)?.id ?? null;
  if (mode && mode !== h.mode) { out.push({ type: 'hunter-mode', tick: world.tick, hunterId: h.id, from: h.mode, to: mode }); h.mode = mode; }
  return out;
}
/** teleport the player to the nearest free spot around (x, z) */
function place(world: World, x: number, z: number, yaw: number): void {
  for (let r = 0; r < 4; r += 0.25) for (let a = 0; a < 8; a++) {
    if (teleportPlayer(world, x + r * Math.cos(a * Math.PI / 4), z + r * Math.sin(a * Math.PI / 4), yaw)) return;
    if (r === 0) break;
  }
  throw new Error(`cannot place the player near ${x},${z}`);
}
function openDoor(world: World, id: string, open = true): void {
  const d = world.doors.find((x) => x.doorwayId === id);
  if (d) { d.open = open; d.openAmount = open ? 1 : 0; d.locked = false; world.doorsVersion++; }
}
const at = (t: number, c: SceneCtx): boolean => c.k === Math.round(t * FPS);
const every = (period: number, c: SceneCtx, from = 0, to = Infinity): boolean => c.t >= from && c.t < to && c.k % Math.max(1, Math.round(period * FPS)) === 0;
const stepLoud = (speed: number, mat: string): number => 60 + 10 * Math.log10(Math.max(0.3, speed) / 1.5) + (mat === 'water' ? 10 : mat === 'grate' ? 5 : 0);
const CLEAN: Partial<AudioLayers> = { ambience: false, body: false, score: false, presence: false, beacons: false };
/** only the navigation cues (wall scuff, bumps, doorway air) */
const NAV_ONLY: Partial<AudioLayers> = { ambience: false, body: false, score: false, presence: false, beacons: false, nav: true };
/** only the wayfinding beacons */
const BEACONS_ONLY: Partial<AudioLayers> = { ambience: false, body: false, score: false, presence: false, beacons: true };
const RELAY_EAST = { x: 69.55, z: 14.5 };
/** path length from relay_east's beacon to the listener (what propagate() makes of it) */
function beaconPath(w: World, relay = RELAY_EAST): number {
  const ev: SoundEvent = { id: -1, kind: 'relay-clunk', pos: { x: relay.x - 0.15, y: 1.4, z: relay.z }, loudness: 50, time: w.time, source: 'world', sourceId: 'probe', roomId: roomAt(w.level, relay)?.id ?? null };
  const p = w.player;
  return propagate(w, ev, { x: p.pos.x, y: p.eyeHeight, z: p.pos.z }).pathLength;
}
function beaconScene(x: number, z: number): Scene {
  return {
    dur: 4.5, layers: BEACONS_ONLY,
    setup(w) { place(w, x, z, -Math.PI / 2); teleportHunter(w, 1.5, 27.5); },
    frame(c) { if (at(0.1, c)) c.probe('path', beaconPath(c.world)); if (at(4.4, c)) c.probe('beacons', c.audio.getDebugInfo().beacons); },
  };
}
/** M1 with relay C moved 3 m inside the flooded hall's door from the pump control room (a door between relay and listener) */
const DOOR_LEVEL: LevelDef = { ...LEVEL_M1, relays: LEVEL_M1.relays.map((r) => (r.id === 'relay_south' ? { ...r, pos: { x: 50, z: 43 }, facingYaw: 0 } : r)) };

// ------------------------------------------------------------------ scenes
const GUN_ROOMS: Array<[string, number, number, number]> = [
  // room, x, z, yaw
  ['anechoic', 32, 41, 0],
  ['records', 15, 15, 0],
  ['spine', 30, 27.5, Math.PI / 2],
  ['flooded_hall', 50, 46, 0],
  ['machine_hall', 61, 22, 0],
];
function gunScene(room: string, x: number, z: number, yaw: number, night = false): Scene {
  return {
    dur: 3.6, layers: CLEAN, settings: { dynamicRange: night ? 'night' : 'full' },
    setup(w) { place(w, x, z, yaw); teleportHunter(w, 1.5, 27.5); },
    frame(c) { if (at(0.3, c)) { c.mark('shot'); return { input: { fire: true } }; } if (at(0.2, c)) c.probe('room', [room, c.world.player.roomId]); },
  };
}

/** probe the navigation debug state every 0.1 s */
function navProbe(c: SceneCtx): void {
  if (c.k % 6 === 0) { const n = c.audio.getDebugInfo().nav; const p = c.world.player; c.probe('nav', { t: c.t, x: p.pos.x, z: p.pos.z, touching: n.touching, bumps: n.bumps, scuff: n.scuff, portals: n.portals }); }
}
/** walk east along the Spine 1 m from its south wall, past the Instrument Store doorway (x 40, on the right) */
function passDoorScene(open: boolean): Scene {
  return {
    dur: 7.5, layers: NAV_ONLY,
    setup(w) { openDoor(w, 'd_spine_instr', open); openDoor(w, 'd_vault_spine', false); openDoor(w, 'd_spine_ante', false); place(w, 35.5, 28.0, -Math.PI / 2); teleportHunter(w, 1.5, 27.5); },
    frame(c) { navProbe(c); if (at(0.05, c)) c.probe('door', c.world.doors.find((d) => d.doorwayId === 'd_spine_instr')?.openAmount); return { input: c.t > 0.5 && c.t < 6.6 ? { moveZ: 1 } : {} }; },
  };
}
/** one footstep then silence, in a room of a given size (the step's own echo) */
function stepEchoScene(x: number, z: number, yaw: number): Scene {
  return {
    dur: 2.6, layers: { ambience: false, score: false, presence: false, beacons: false, body: true, nav: false },
    setup(w) { place(w, x, z, yaw); teleportHunter(w, 1.5, 27.5); },
    frame(c) { if (at(0.1, c)) c.probe('room', c.world.player.roomId); return { input: c.t < 0.62 ? { moveZ: 1 } : {} }; },
  };
}

// ------------------------------------------------------------------ the level table (mix a human can play by)
/** listener in the Spine facing east; the hunter in the Spine (direct) or in the Galley (through d_galley_spine) */
const LEVEL_LISTENER = { x: 12, z: 27.5 };
const DOOR_LISTENER = { x: 35, z: 27.5 };
/** near: only the click and the step are measured there; lx/lz: listener position for a door case */
export const LEVEL_POSITIONS: Array<{ key: string; hx: number; hz: number; door?: 'open' | 'closed'; near?: boolean; lx?: number; lz?: number }> = [
  { key: 'd1', hx: 13.1, hz: 27.5 }, { key: 'd3', hx: 15, hz: 27.5 }, { key: 'd10', hx: 22, hz: 27.5 }, { key: 'd20', hx: 32, hz: 27.5 }, { key: 'd30', hx: 42, hz: 27.5 }, { key: 'd35', hx: 47, hz: 27.5, near: true },
  { key: 'open15', hx: 26, hz: 20.5, door: 'open' }, { key: 'closed15', hx: 26, hz: 20.5, door: 'closed' },
  { key: 'closed8', hx: 26, hz: 22.3, door: 'closed', near: true, lx: 29.5, lz: 27.0 },
];
export const LEVEL_SOUNDS = ['click', 'step', 'breath', 'windup', 'strike', 'shriek'] as const;
const SLOT = 2.5, SHRIEK_SLOT = 4.0;
function levelSlots(): Array<{ pos: number; snd: string; t0: number; t1: number }> {
  const out: Array<{ pos: number; snd: string; t0: number; t1: number }> = [];
  let t = 0.5;
  LEVEL_POSITIONS.forEach((p, i) => {
    for (const s of LEVEL_SOUNDS) {
      if (p.near && s !== 'click' && s !== 'step') continue;
      const len = s === 'shriek' ? SHRIEK_SLOT : SLOT;
      out.push({ pos: i, snd: s, t0: t, t1: t + len }); t += len;
    }
  });
  return out;
}
function levelsScene(presence: boolean): Scene {
  const slots = levelSlots();
  const tEnd = slots[slots.length - 1]!.t1;
  let cur = -1;
  return {
    // + own footsteps (walking) and one own gunshot at the end
    dur: tEnd + 6.5, layers: { ...CLEAN, presence, body: false },
    setup(w) { openDoor(w, 'd_mess_galley', false); place(w, LEVEL_LISTENER.x, LEVEL_LISTENER.z, -Math.PI / 2); placeHunter(w, 15, 27.5, Math.PI / 2, 'roam'); },
    frame(c) {
      const w = c.world;
      const ev: SimEvent[] = [];
      const si = slots.findIndex((s) => c.t >= s.t0 && c.t < s.t1);
      if (si >= 0) {
        const s = slots[si]!, p = LEVEL_POSITIONS[s.pos]!;
        if (si !== cur) {
          cur = si;
          if (p.door) { openDoor(w, 'd_galley_spine', p.door === 'open'); place(w, p.lx ?? DOOR_LISTENER.x, p.lz ?? DOOR_LISTENER.z, -Math.PI / 2); }
          else { openDoor(w, 'd_galley_spine', false); place(w, LEVEL_LISTENER.x, LEVEL_LISTENER.z, -Math.PI / 2); }
          ev.push(...placeHunter(w, p.hx, p.hz, Math.PI / 2, 'roam'));
          const h = w.hunters[0]!; h.vel = { x: 0, z: 1.5 }; (h as unknown as { moveSpeed: number }).moveSpeed = 1.5;
          c.mark(`slot:${p.key}:${s.snd}`);
          const pr = propagate(w, { id: -1, kind: 'hunter-click', pos: { x: p.hx, y: 2.2, z: p.hz }, loudness: 74, time: w.time, source: 'hunter', sourceId: 'auditor', roomId: roomAt(w.level, { x: p.hx, z: p.hz })?.id ?? null }, { x: w.player.pos.x, y: w.player.eyeHeight, z: w.player.pos.z });
          c.probe('path', { key: p.key, path: +pr.pathLength.toFixed(1), perceived: +pr.perceivedLoudness.toFixed(1), closed: pr.closedDoors, direct: pr.direct });
        }
        // three clicks per click slot (a click's peak varies by variant: the table takes the median)
        if (s.snd === 'click' && (Math.abs(c.t - (s.t0 + 1.05)) < 0.5 / FPS || Math.abs(c.t - (s.t0 + 1.85)) < 0.5 / FPS)) ev.push(sound(w, 'hunter-click', { x: p.hx, y: 2.2, z: p.hz }, 74, 'hunter'));
        if (Math.abs(c.t - (s.t0 + 0.25)) < 0.5 / FPS) {
          const hp = { x: p.hx, y: 2.2, z: p.hz };
          if (s.snd === 'click') ev.push(sound(w, 'hunter-click', hp, 74, 'hunter'));
          if (s.snd === 'step') c.probe('step-at', c.t);
          if (s.snd === 'step') ev.push(sound(w, 'hunter-step', { ...hp, y: 0 }, 54, 'hunter'));
          if (s.snd === 'breath') ev.push(sound(w, 'hunter-breath', hp, 44, 'hunter'));
          if (s.snd === 'shriek') ev.push(sound(w, 'hunter-shriek', hp, 108, 'hunter'));
          if (s.snd === 'strike') ev.push(sound(w, 'hunter-strike', { ...hp, y: 1.4 }, 90, 'hunter'));
          if (s.snd === 'windup') ev.push({ type: 'hunter-attack-windup', tick: w.tick, hunterId: w.hunters[0]!.id });
        }
        return { events: ev };
      }
      if (c.t >= tEnd && cur !== -2) { cur = -2; openDoor(w, 'd_galley_spine', false); place(w, LEVEL_LISTENER.x, LEVEL_LISTENER.z, -Math.PI / 2); ev.push(...placeHunter(w, 1.5, 27.5, 0, 'dormant')); c.mark('own-steps'); }
      if (c.t >= tEnd + 0.3 && c.t < tEnd + 3.3) return { input: { moveZ: 1 }, events: ev };
      if (at(tEnd + 4.3, c)) { c.mark('own-shot'); return { input: { fire: true }, events: ev }; }
      return { input: {}, events: ev };
    },
  };
}

// ------------------------------------------------------------------ the constant presence
type HunterExt = { moveSpeed?: number; posture?: string };
/** position along a polyline at distance s */
function along(pts: Array<[number, number]>, s: number): [number, number] {
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1]!, [bx, bz] = pts[i]!, L = Math.hypot(bx - ax, bz - az);
    if (s <= L) return [ax + (bx - ax) * s / L, az + (bz - az) * s / L];
    s -= L;
  }
  return pts[pts.length - 1]!;
}
function hunterPath(w: World): number {
  const h = w.hunters[0]!;
  const ev: SoundEvent = { id: -1, kind: 'hunter-breath', pos: { x: h.pos.x, y: 2.1, z: h.pos.z }, loudness: 40, time: w.time, source: 'hunter', sourceId: 'auditor', roomId: roomAt(w.level, h.pos)?.id ?? null };
  return propagate(w, ev, { x: w.player.pos.x, y: w.player.eyeHeight, z: w.player.pos.z }).pathLength;
}
/** the hunter walks a polyline at `speed` (m/s), presence only (or the full mix: steps and clicks too) */
function approachScene(pts: Array<[number, number]>, listener: [number, number, number], speed: number, mix: boolean, setupDoors?: (w: World) => void): Scene {
  let len = 0; for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  const walk = len / speed;
  let stepAcc = 0;
  return {
    dur: walk + 3.5, layers: { ...CLEAN, presence: true },
    setup(w) { setupDoors?.(w); place(w, listener[0], listener[1], listener[2]); placeHunter(w, pts[0]![0], pts[0]![1], 0, 'investigate'); },
    frame(c) {
      const w = c.world, h = w.hunters[0]!;
      const t = Math.max(0, c.t - 0.5);
      const moving = c.t > 0.5 && t < walk;
      const [x, z] = along(pts, Math.min(len, t * speed));
      const ev = placeHunter(w, x, z, 0);
      if (!moving) h.vel = { x: 0, z: 0 };
      (h as unknown as HunterExt).moveSpeed = moving ? speed : 0;
      (h as unknown as HunterExt).posture = 'upright';
      if (c.k % 6 === 0) { const d = c.audio.getDebugInfo(); c.probe('path', { t: c.t, path: hunterPath(w), db: d.presence?.[0]?.db ?? -200, on: d.presence?.[0]?.on ?? false }); }
      if (mix && moving) {
        stepAcc += speed / FPS;
        if (stepAcc > 0.65) { stepAcc = 0; ev.push(sound(w, 'hunter-step', { x, y: 0, z }, 54 - 6, 'hunter')); }
        if (every(2.3, c, 1)) ev.push(sound(w, 'hunter-click', { x, y: 2.2, z }, 74, 'hunter'));
      }
      return { events: ev };
    },
  };
}
const SPINE_APPROACH: Array<[number, number]> = [[47, 27.5], [14, 27.5]];
const HALL_APPROACH: Array<[number, number]> = [[69, 12.5], [54, 25.5], [54, 27.5], [42, 27.5]];

/**
 * The Descent, live: its director and TutorialBrain run, the DescentBot plays; probes the presence (dB, on/off) and the
 * director's sub-step every 0.1 s. 'descent-bars': beat 3 (fire once; it slams to the bars; be still; it listens;
 * it leaves). 'descent-passby': beat 4 (against the wall; it walks the gallery, stops beside you, listens, passes).
 */
function descentScene(beat: number, dur: number): Scene {
  const bot = new DescentBot();
  let events: SimEvent[] = [];
  let lastSub = '';
  return {
    dur, live: true, layers: { ...CLEAN, presence: true, body: true },
    make: () => createDescentWorld(7, beat),
    setup() { /* the checkpoint is the setup */ },
    frame(c) {
      const w = c.world, d = descentOf(w)!;
      if (d.sub !== lastSub) { lastSub = d.sub; c.mark(d.sub); }
      if (c.k % 6 === 0) {
        const dbg = c.audio.getDebugInfo();
        const h = w.hunters[0]!;
        c.probe('presence', { t: c.t, on: dbg.presence?.[0]?.on ?? false, db: dbg.presence?.[0]?.db ?? -200, path: hunterPath(w), sub: d.sub, posture: h.posture, dist: Math.hypot(h.pos.x - w.player.pos.x, h.pos.z - w.player.pos.z) });
      }
      const input = w.phase === 'playing' && !d.fail ? bot.act(observe(w, events)) : {};
      return { input };
    },
    // the runner hands back this frame's sim events for the bot's ears
    onEvents(ev: SimEvent[]) { events = ev; },
  } as Scene & { onEvents(ev: SimEvent[]): void };
}

const SCENES: Record<string, () => Scene> = {
  'descent-bars': () => descentScene(3, 26),
  'descent-passby': () => descentScene(4, 44),
  /** the level table: every hunter sound at 3/10/20/30 m direct and 15 m through an open / a closed door, then own steps and a shot */
  levels: () => levelsScene(false),
  'levels-night': () => ({ ...levelsScene(false), settings: { dynamicRange: 'night' } }),
  /** the constant presence: the hunter walks from 35 m to 2 m down the Spine (presence only / full mix) */
  'approach-open': () => approachScene(SPINE_APPROACH, [12, 27.5, -Math.PI / 2], 1.5, false),
  'approach-open-mix': () => approachScene(SPINE_APPROACH, [12, 27.5, -Math.PI / 2], 1.5, true),
  /** ... and from the far end of the Machine Hall through its doorway into the Spine (presence only) */
  'approach-door': () => approachScene(HALL_APPROACH, [40, 27.5, -Math.PI / 2], 1.5, false, (w) => { openDoor(w, 'd_hall_coolant', false); }),
  /** the one rule: walking at ~14 m, `listening-stop` at 4 s (stands, dish up), `listening-resume` at 8 s, walks on */
  'presence-listen': () => {
    let x = 30;
    return {
      dur: 12, layers: { ...CLEAN, presence: true },
      setup(w) { place(w, 12, 27.5, -Math.PI / 2); placeHunter(w, x, 27.5, 0, 'roam'); },
      frame(c) {
        const w = c.world, h = w.hunters[0]!;
        const ev: SimEvent[] = [];
        const listening = c.t >= 4 && c.t < 8;
        if (at(4, c)) { c.mark('listen'); ev.push({ type: 'hunter-cue', tick: w.tick, hunterId: h.id, cue: 'listening-stop' }); }
        if (at(8, c)) { c.mark('resume'); ev.push({ type: 'hunter-cue', tick: w.tick, hunterId: h.id, cue: 'listening-resume' }); }
        const sp = listening ? 0 : 1.2;
        x -= sp / FPS * 0.5; // drifts slowly so the path stays ~14-18 m
        ev.push(...placeHunter(w, x, 27.5, 0));
        if (listening) h.vel = { x: 0, z: 0 };
        (h as unknown as HunterExt).moveSpeed = sp;
        (h as unknown as HunterExt).posture = listening ? 'listening' : 'upright';
        if (c.k % 6 === 0) { const d = c.audio.getDebugInfo(); c.probe('presence', { t: c.t, on: d.presence?.[0]?.on ?? false, db: d.presence?.[0]?.db ?? -200, path: hunterPath(w) }); }
        return { events: ev };
      },
    };
  },
  /** the presence loop circling the listener at 8 m (moving): ILD must follow azimuth */
  'presence-circle': () => ({
    dur: 13, layers: { ...CLEAN, presence: true },
    setup(w) { place(w, 61, 19.5, 0); placeHunter(w, 61, 11.5, 0, 'investigate'); },
    frame(c) {
      const ang = (Math.max(0, c.t - 0.5) / 12) * Math.PI * 2;
      const hx = 61 + 8 * Math.sin(ang), hz = 19.5 - 8 * Math.cos(ang);
      const ev = placeHunter(c.world, hx, hz, 0);
      (c.world.hunters[0] as unknown as HunterExt).moveSpeed = 2 * Math.PI * 8 / 12;
      if (c.k % 6 === 0) c.probe('az', { t: c.t, az: Math.sin(ang) });
      return { events: ev };
    },
  }),
  /** ear fatigue: a relay humming (world bus), the hunter's presence at 10 m (its bus); four shots 2.5 s apart */
  fatigue: () => ({
    dur: 13, layers: { ...CLEAN, presence: true },
    setup(w) { place(w, 64.55, 15.5, -Math.PI / 2); const r = w.relays.find((x) => x.id === 'relay_east')!; r.thrown = true; r.thrownAt = -10; placeHunter(w, 58, 22, 0, 'roam'); },
    frame(c) {
      const h = c.world.hunters[0]!;
      const ev = placeHunter(c.world, 58 + 0.3 * Math.sin(c.t), 22, 0);
      (h as unknown as HunterExt).moveSpeed = 1.0;
      const d = c.audio.getDebugInfo();
      c.probe('duck', { t: c.t, ...d.ducks });
      for (const ts of [3, 5.5, 8, 10.5]) if (at(ts, c)) { c.mark('shot'); return { input: { fire: true }, events: ev }; }
      return { input: {}, events: ev };
    },
  }),
  /** the gate's quiet calibration (playTestSound('hunter')) */
  'test-hunter': () => ({
    dur: 8, layers: CLEAN,
    setup(w) { place(w, 61, 25, -Math.PI / 2); teleportHunter(w, 1.5, 27.5); },
    frame(c) {
      if (at(0.3, c)) { c.mark('test'); c.audio.playTestSound?.('hunter'); }
      // then the same thing in game: the Auditor clicking 10 m to the left (Machine Hall)
      if (at(5.0, c)) { c.mark('game'); return { events: placeHunter(c.world, 61, 15, 0, 'roam') }; }
      for (const ts of [5.2, 5.9, 6.6]) if (at(ts, c)) return { events: [sound(c.world, 'hunter-click', { x: 61, y: 2.2, z: 15 }, 74, 'hunter')] };
    },
  }),
  'levels-own-night': () => ({ ...SCENES['levels-own']!(), settings: { dynamicRange: 'night' } }),
  /** the references: the player's own walking footsteps (concrete, Spine) and own gunshot */
  'levels-own': () => ({
    dur: 6, layers: { ...CLEAN, body: true },
    setup(w) { place(w, LEVEL_LISTENER.x, LEVEL_LISTENER.z, -Math.PI / 2); teleportHunter(w, 1.5, 27.5); },
    frame(c) {
      if (at(0.2, c)) c.mark('own-steps');
      if (c.t > 0.3 && c.t < 3.3) return { input: { moveZ: 1 } };
      if (at(4.3, c)) { c.mark('own-shot'); return { input: { fire: true } }; }
      return { input: {} };
    },
  }),
  /** strafe left into the Spine's north wall (a bump), then walk east pressed against it (a scuff, on the left) */
  'nav-wall-slide': () => ({
    dur: 7.5, layers: NAV_ONLY,
    setup(w) { place(w, 27.5, 27.5, -Math.PI / 2); teleportHunter(w, 1.5, 27.5); },
    frame(c) {
      navProbe(c);
      if (c.t < 0.5) return { input: {} };
      if (c.t < 2.0) return { input: { moveX: -1 } };
      if (c.t < 6.0) return { input: { moveZ: 1, moveX: -0.3 } };
      return { input: {} };
    },
  }),
  /** walk straight into the Spine's north wall and keep pushing: one bump, no scuff while pushing head-on */
  'nav-bump': () => ({
    dur: 4.5, layers: NAV_ONLY,
    setup(w) { place(w, 29, 27.5, 0); teleportHunter(w, 1.5, 27.5); },
    frame(c) { navProbe(c); return { input: c.t > 0.5 && c.t < 3.5 ? { moveZ: 1 } : {} }; },
  }),
  /** the control: walking down the middle of the Spine touches nothing and passes no open doorway */
  'nav-free': () => ({
    dur: 5, layers: NAV_ONLY,
    setup(w) { openDoor(w, 'd_spine_ante', false); openDoor(w, 'd_vault_spine', false); place(w, 27.5, 27.5, -Math.PI / 2); teleportHunter(w, 1.5, 27.5); },
    frame(c) { navProbe(c); return { input: c.t > 0.5 && c.t < 4.0 ? { moveZ: 1 } : {} }; },
  }),
  'nav-door-open': () => passDoorScene(true),
  'nav-door-closed': () => passDoorScene(false),
  /** the player's own footstep echo: small tiled office, the Spine (corridor), the Machine Hall */
  'echo-records': () => stepEchoScene(14.5, 17, 0),
  'echo-spine': () => stepEchoScene(25, 27.5, -Math.PI / 2),
  'echo-machine_hall': () => stepEchoScene(59, 24, -Math.PI / 2),

  ...Object.fromEntries(GUN_ROOMS.map(([r, x, z, y]) => [`gun-${r}`, () => gunScene(r, x, z, y)])),
  'gun-records-night': () => gunScene('records', 15, 15, 0, true),

  /** an unthrown relay's beacon heard at 5 m, 12 m (line of sight, Machine Hall) and ~25 m of path (Spine, round the doorway) */
  'beacon-5m': () => beaconScene(64.55, 14.5),
  'beacon-12m': () => beaconScene(57.55, 14.5),
  'beacon-25m': () => beaconScene(48, 27.5),
  /** the same relay heard through a doorway with its door open / closed (relay C moved behind the pump-control door) */
  ...Object.fromEntries((['open', 'closed'] as const).map((state) => [`beacon-door-${state}`, (): Scene => ({
    dur: 4.5, layers: BEACONS_ONLY, level: DOOR_LEVEL,
    setup(w) { place(w, 50, 37.5, Math.PI); teleportHunter(w, 1.5, 27.5); openDoor(w, 'd_pump_flood', state === 'open'); },
    frame(c) { if (at(0.1, c)) c.probe('path', beaconPath(c.world, { x: 50, z: 43.15 })); },
  })])),
  /** the beacon stops the moment the relay is thrown (the hum takes over) */
  'beacon-throw': () => ({
    dur: 6, layers: BEACONS_ONLY,
    setup(w) { place(w, 64.55, 14.5, -Math.PI / 2); teleportHunter(w, 1.5, 27.5); },
    frame(c) {
      const w = c.world;
      if (at(3.0, c)) { const r = w.relays.find((x) => x.id === 'relay_east')!; r.thrown = true; r.thrownAt = w.time; c.mark('thrown'); c.probe('beaconsAtThrow', c.audio.getDebugInfo().beacons); }
      if (at(5.9, c)) c.probe('beaconsEnd', c.audio.getDebugInfo().beacons);
    },
  }),
  /** all relays thrown: the lift panel chimes until the lift is called, then stops; no voice is left behind */
  'lift-chime': () => ({
    dur: 10, layers: BEACONS_ONLY,
    setup(w) { for (const r of w.relays) { r.thrown = true; r.thrownAt = -10; } w.lift.phase = 'ready'; place(w, 6.5, 27.5, Math.PI / 2); teleportHunter(w, 68.5, 36); },
    frame(c) {
      const w = c.world;
      if (at(6.0, c)) { w.lift.phase = 'moving'; w.lift.eta = 45; w.lift.calledAt = w.time; c.mark('called'); c.probe('chimesAtCall', c.audio.getDebugInfo().beacons); }
      if (at(9.9, c)) { const d = c.audio.getDebugInfo(); c.probe('chimesEnd', d.beacons); c.probe('voicesEnd', d.voices + d.headVoices); }
    },
  }),
  /** playTestSound (the gate's volume check) against a real shot in the same room */
  'test-sound': () => ({
    dur: 4, layers: CLEAN,
    setup(w) { place(w, 15, 15, 0); teleportHunter(w, 1.5, 27.5); },
    frame(c) {
      if (at(0.3, c)) { c.mark('shot'); return { input: { fire: true } }; }
      if (at(2.3, c)) { c.mark('test'); c.audio.playTestSound?.(); }
    },
  }),
  /** death while reloading, with the lift machinery running and a relay humming; then a restart (a new night) */
  ...Object.fromEntries((['death', 'win'] as const).map((end) => [`${end}-mid`, (): Scene => ({
    dur: 11, layers: { ambience: false, score: false, presence: false, body: true, beacons: false },
    setup(w) {
      place(w, 6.5, 27.5, Math.PI / 2); teleportHunter(w, 68.5, 36);
      const r = w.relays[0]!; r.thrown = true; r.thrownAt = -10;
      w.lift.phase = 'moving'; w.lift.eta = 20; w.lift.calledAt = 0;
    },
    frame(c) {
      const w = c.world;
      if (at(0.4, c)) { w.player.weapon.mag = 3; return { input: { reload: true } }; }
      if (at(1.2, c)) {
        c.mark('end'); c.probe('reloadingAtEnd', w.player.weapon.reloading); c.probe('sustainedAtEnd', c.audio.getDebugInfo().sustained);
        w.phase = end === 'death' ? 'dead' : 'won';
        return { events: end === 'death' ? [{ type: 'player-death', tick: w.tick, by: 'auditor' }] : [{ type: 'win', tick: w.tick, time: w.time }] };
      }
      if (at(4.5, c)) c.probe('sustainedAfter', c.audio.getDebugInfo().sustained);
      if (at(7.0, c)) { c.restart(); place(c.world, 6.5, 27.5, Math.PI / 2); teleportHunter(c.world, 68.5, 36); c.mark('restart'); }
      if (at(10.9, c)) c.probe('sustainedRestart', c.audio.getDebugInfo().sustained);
    },
  })])),

  /** footsteps on each material, walk / run / crouch, then one shot (loudness ratio) */
  footsteps: () => {
    const legs: Array<[string, number, number, number]> = [['lobby', 5, 32, 0], ['mess', 12, 25.2, -Math.PI / 2], ['machine_hall', 53, 14, -Math.PI / 2], ['flooded_hall', 45, 52, -Math.PI / 2]];
    return {
      dur: 18.5, layers: { ambience: false, score: false, presence: false, body: true },
      setup(w) { teleportHunter(w, 1.5, 27.5); },
      frame(c) {
        const leg = Math.floor(c.t / 4.2), lt = c.t - leg * 4.2;
        if (leg < 4) {
          if (Math.abs(lt) < 1e-6 || c.k === Math.round(leg * 4.2 * FPS)) { const [, x, z, y] = legs[leg]!; place(c.world, x, z, y); c.mark('leg:' + legs[leg]![0]); c.world.player.stamina = 1; }
          if (lt < 1.8) return { input: { moveZ: 1 } };
          if (lt < 2.9) return { input: { moveZ: 1, run: true } };
          if (lt < 4.0) return { input: { moveZ: 1, crouch: true } };
          return { input: {} };
        }
        if (at(17.2, c)) { c.mark('shot'); return { input: { fire: true } }; }
        return { input: {} };
      },
    };
  },

  /** the Auditor circles the listener at 6 m, clicking: check ILD vs azimuth */
  'click-circle': () => ({
    dur: 13, layers: CLEAN,
    setup(w) { place(w, 61, 19.5, 0); placeHunter(w, 61, 13.5, 0, 'investigate'); },
    frame(c) {
      const ang = (c.t / 12) * Math.PI * 2; // starts north (ahead), goes clockwise from above: east (right) first
      const hx = 61 + 6 * Math.sin(ang), hz = 19.5 - 6 * Math.cos(ang);
      const ev = placeHunter(c.world, hx, hz, 0);
      if (c.t < 12.2 && every(0.4, c, 0.2)) {
        c.probe('click', { t: c.t, az: Math.sin(ang) });
        ev.push(sound(c.world, 'hunter-click', { x: hx, y: 2.2, z: hz }, 74, 'hunter'));
      }
      return { events: ev };
    },
  }),

  /** the Auditor approaches the galley door from inside the galley; listener in the Spine */
  ...Object.fromEntries((['closed', 'open'] as const).map((state) => [`door-${state}`, (): Scene => ({
    dur: 8, layers: CLEAN,
    setup(w) { place(w, 26, 28, 0); placeHunter(w, 26, 20.2, Math.PI, 'investigate'); openDoor(w, 'd_mess_galley', false); openDoor(w, 'd_galley_spine', state === 'open'); },
    frame(c) {
      const z = 20.2 + Math.min(1, c.t / 7) * 4.6;
      const ev = placeHunter(c.world, 26, z, Math.PI);
      if (every(0.62, c, 0.1, 7.5)) ev.push(sound(c.world, 'hunter-step', { x: 26, y: 0, z }, stepLoud(1.2, 'tile'), 'hunter'));
      if (every(0.8, c, 0.35, 7.5)) ev.push(sound(c.world, 'hunter-click', { x: 26, y: 2.2, z }, 74, 'hunter'));
      if (at(0.05, c)) c.probe('door', c.world.doors.find((d) => d.doorwayId === 'd_galley_spine')?.open);
      return { events: ev };
    },
  })])),

  /** walking from the antechamber into the anechoic chamber, then standing, then crouching still */
  anechoic: () => ({
    dur: 18, layers: { score: false, presence: false },
    setup(w) { openDoor(w, 'd_ante_anechoic'); place(w, 32, 31, Math.PI); teleportHunter(w, 1.5, 27.5); },
    frame(c) {
      if (at(0.1, c)) c.mark('ante');
      if (c.t < 1.5) return { input: {} };
      if (c.t < 7.0) return { input: { moveZ: c.world.player.pos.z < 40 ? 1 : 0 } };
      if (at(7.0, c)) c.mark('inside');
      if (c.t > 11) return { input: { crouch: true } };
      return { input: {} };
    },
  }),

  'anechoic-nobody': () => ({ ...SCENES['anechoic']!(), layers: { score: false, presence: false, body: false } }),

  /** full charge sequence from behind: stalk with quickening clicks, shriek, near-silence, pounding charge, wind-up, strike, death */
  charge: () => {
    const P = { x: 40, z: 27.5 };
    let hx = 55;
    return {
      dur: 15, layers: { presence: true, score: true, body: true, ambience: true },
      setup(w) { place(w, P.x, P.z, Math.PI / 2); placeHunter(w, 55, 27.6, Math.PI / 2, 'roam'); },
      frame(c) {
        const ev: SimEvent[] = [];
        const w = c.world;
        let speed: number;
        if (c.t < 6.5) {
          if (at(1.0, c)) ev.push(...placeHunter(w, hx, 27.6, Math.PI / 2, 'stalk'));
          speed = c.t > 1 ? 0.8 : 0;
          hx -= speed / FPS;
          // clicks quicken as it grows confident
          const period = 1.2 - 0.13 * c.t;
          if (c.t > 0.5 && every(Math.max(0.35, period), c)) ev.push(sound(w, 'hunter-click', { x: hx, y: 2.2, z: 27.6 }, 74, 'hunter'));
          if (c.t > 1 && every(1.3 / 0.8 / 2, c)) ev.push(sound(w, 'hunter-step', { x: hx, y: 0, z: 27.6 }, stepLoud(0.8, 'concrete'), 'hunter'));
          if (at(4.5, c)) ev.push(...placeHunter(w, hx, 27.6, Math.PI / 2), sound(w, 'hunter-breath', { x: hx, y: 2.2, z: 27.6 }, 44, 'hunter'));
        } else if (c.t < 7.6) {
          // it stops. it listens. (felt absence) then the shriek
          if (at(6.5, c)) { c.mark('listen'); ev.push({ type: 'hunter-listening', tick: w.tick } as unknown as SimEvent); }
          if (at(7.3, c)) { c.mark('shriek'); ev.push(...placeHunter(w, hx, 27.6, Math.PI / 2, 'charge'), sound(w, 'hunter-shriek', { x: hx, y: 2.2, z: 27.6 }, 108, 'hunter')); }
        } else if (hx > P.x + 1.0) {
          speed = c.t < 10.0 ? 0 : 6; // the near-silence after the shriek, then it comes
          hx = Math.max(P.x + 1.0, hx - speed / FPS);
          if (speed > 0 && every(1.3 / 6 * 2, c)) ev.push(sound(w, 'hunter-step', { x: hx, y: 0, z: 27.6 }, stepLoud(6, 'concrete'), 'hunter'));
          if (at(10.0, c)) c.mark('charge-run');
        }
        ev.push(...placeHunter(w, hx, 27.6, Math.PI / 2));
        return { events: ev };
      },
    };
  },

  /** reload: two shots, dry fire on an empty magazine, full reload */
  reload: () => ({
    dur: 9, layers: { score: false, presence: false },
    setup(w) { place(w, 15, 15, 0); teleportHunter(w, 1.5, 27.5); },
    frame(c) {
      if (at(0.5, c)) return { input: { fire: true } };
      if (at(1.3, c)) return { input: { fire: true } };
      if (at(2.6, c)) { c.world.player.weapon.mag = 0; c.mark('dry'); return { input: { fire: true } }; }
      if (at(3.3, c)) return { input: { fire: true } };
      if (at(4.2, c)) { c.mark('reload'); return { input: { reload: true } }; }
      return { input: {} };
    },
  }),

  /** world: relay clunk then hum; the player walks away from it; doors around */
  world: () => ({
    dur: 14, layers: { score: false, presence: false, body: false },
    setup(w) { place(w, 67.5, 15.5, Math.PI / 2); teleportHunter(w, 1.5, 27.5); },
    frame(c) {
      const w = c.world;
      const ev: SimEvent[] = [];
      if (at(0.5, c)) { const r = w.relays.find((x) => x.id === 'relay_east')!; r.thrown = true; r.thrownAt = w.time; ev.push(sound(w, 'relay-clunk', { x: 69.55, y: 1.4, z: 14.5 }, 112, 'world')); c.mark('relay'); }
      const input = c.t > 3 && c.t < 7.5 ? { moveZ: 1 } : {};
      const door = { x: 52, y: 1.1, z: 17 };
      if (at(8.0, c)) ev.push(sound(w, 'door-open', door, 56, 'world'));
      if (at(9.5, c)) ev.push(sound(w, 'door-close', door, 58, 'world'));
      if (at(11.0, c)) ev.push(sound(w, 'door-locked', door, 54, 'world'));
      if (at(12.3, c)) ev.push(sound(w, 'door-bash', door, 92, 'hunter'));
      if (at(13.0, c)) ev.push(sound(w, 'some-future-kind', door, 70, 'world')); // unknown kind must not throw
      return { input, events: ev };
    },
  }),
};

// the charge scene needs explicit wind-up / strike / death at fixed times (once the hunter has arrived)
const chargeTail = (c: SceneCtx): SimEvent[] => {
  const w = c.world, h = w.hunters[0]!;
  const out: SimEvent[] = [];
  if (at(11.8, c)) { out.push({ type: 'hunter-attack-windup', tick: w.tick, hunterId: h.id }, ...placeHunter(w, h.pos.x, h.pos.z, Math.PI / 2, 'attack')); c.mark('windup'); }
  if (at(12.4, c)) { out.push(sound(w, 'hunter-strike', { x: h.pos.x, y: 1.4, z: h.pos.z }, 90, 'hunter'), { type: 'player-death', tick: w.tick, by: h.id }); c.mark('strike'); }
  return out;
};

// ------------------------------------------------------------------ runner
export interface RenderResult { name: string; sampleRate: number; L: string; R: string; marks: Array<[string, number]>; probes: Array<[string, unknown]>; debug: unknown[]; errors: string[]; voicesEnd: { voices: number; headVoices: number; peak: number } }

function b64(x: Float32Array): string {
  const u8 = new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, Array.from(u8.subarray(i, i + 0x8000)));
  return btoa(s);
}

async function render(name: string): Promise<RenderResult> {
  const make = SCENES[name];
  if (!make) throw new Error('unknown scene ' + name);
  const scene = make();
  const frames = Math.round(scene.dur * FPS);
  const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: Math.ceil(scene.dur * SR), sampleRate: SR });
  // existing scenes predate the navigation cues: they render without them unless a scene asks
  const audio = createMuzzleAudio({ context: ctx, seed: 1234, layers: { nav: false, ...scene.layers }, exposeDebug: false });
  const world = scene.make ? scene.make() : createWorld({ seed: 7, brain: idleBrain, ...(scene.level ? { level: scene.level } : {}) });
  scene.setup(world);
  audio.setSettings({ masterVolume: 0.8, mouseSensitivity: 1, reducedFlash: false, fov: 75, ...(scene.settings ?? {}) } as never);
  audio.prepare(world);
  const marks: Array<[string, number]> = [], probes: Array<[string, unknown]> = [], debug: unknown[] = [], errors: string[] = [];
  const sctx: SceneCtx = {
    world, audio, t: 0, k: 0, mark: (l) => marks.push([l, sctx.t]), probe: (k, v) => probes.push([k, v]),
    // a new night (Try again): the engine sees a new World, like the game's restart
    restart: () => { sctx.world = createWorld({ seed: 8, brain: idleBrain, ...(scene.level ? { level: scene.level } : {}) }); },
  };
  // chained: each frame schedules the next suspend before resuming (more robust than hundreds of suspends up front)
  const frame = (k: number): void => {
    void ctx.suspend(k / FPS).then(() => {
      try {
        sctx.k = k; sctx.t = k / FPS;
        const out = scene.frame(sctx) ?? {};
        const world = sctx.world;
        // the scene scripts the hunter: keep the sim from integrating/stepping it on its own
        const h = world.hunters[0]!;
        const keep = { pos: { ...h.pos }, prevPos: { ...h.prevPos }, vel: { ...h.vel }, facing: h.facing, roomId: h.roomId, mode: h.mode, moveSpeed: h.moveSpeed, posture: h.posture };
        const raw = world.phase === 'playing' ? step(world, makeInput(out.input ?? {})) : [];
        (scene as Scene & { onEvents?(ev: SimEvent[]): void }).onEvents?.(raw);
        const evs = scene.live ? raw : raw.filter((e) => !(e.type === 'sound' && e.sound.source === 'hunter') && e.type !== 'hunter-mode');
        if (!scene.live) Object.assign(h, keep);
        const extra = [...(out.events ?? []), ...(name === 'charge' ? chargeTail(sctx) : [])];
        audio.update(world, [...evs, ...extra]);
        if (k % 30 === 0) { const d = audio.getDebugInfo(); debug.push({ t: sctx.t, ...d, last: d.last.slice(-2) }); }
      } catch (e) { errors.push(String((e as Error).stack ?? e)); }
      if (k + 1 < frames) frame(k + 1);
      void ctx.resume();
    });
  };
  frame(0);
  const buf = await ctx.startRendering();
  const d = audio.getDebugInfo();
  return {
    name, sampleRate: SR, L: b64(buf.getChannelData(0)), R: b64(buf.getChannelData(1)), marks, probes, debug, errors,
    voicesEnd: { voices: d.voices, headVoices: d.headVoices, peak: d.peakVoices },
  };
}

(window as unknown as { __harness: unknown }).__harness = { render, scenes: Object.keys(SCENES) };
