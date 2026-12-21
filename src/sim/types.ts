/**
 * MUZZLE simulation contracts.
 *
 * Coordinates: metres, Y up. The level plan lives on the X/Z plane:
 *   +X = east (map right), +Z = south (map down). y = 0 is the floor.
 * Yaw: radians, yaw = 0 faces north (-Z). Positive yaw turns LEFT (counter-clockwise seen
 *   from above), matching three.js `rotation.y`. Forward = (-sin yaw, 0, -cos yaw).
 * Pitch: radians, positive looks up, clamped to +-1.45.
 *
 * Everything in src/sim is pure and deterministic: no DOM, no three, no Web Audio,
 * no Math.random, no Date. One step = exactly 1/60 s.
 */

import type { Level } from './level/level';
export type { Level };

// ---------------------------------------------------------------- math
export interface Vec2 { x: number; z: number }
export interface Vec3 { x: number; y: number; z: number }
/** Axis-aligned rectangle on the X/Z plane. Invariant: x0 < x1, z0 < z1. */
export interface Rect { x0: number; z0: number; x1: number; z1: number }

// ---------------------------------------------------------------- level (authored data)
export type FloorMaterial = 'concrete' | 'grate' | 'water' | 'tile';
export type VolumeClass = 'tiny' | 'small' | 'medium' | 'large' | 'huge';

export interface Acoustics {
  volume: VolumeClass;
  /** 0 = dead, 1 = cathedral. Drives reverb wetness/decay in the audio renderer. */
  reverb: number;
  floor: FloorMaterial;
  /** 0..1 extra absorption. 1 = anechoic: sounds born here lose 10 dB on indirect paths. */
  damping: number;
}

export type RoomKind =
  | 'lift' | 'lobby' | 'corridor' | 'stairwell' | 'office' | 'mess' | 'galley' | 'dormitory'
  | 'closet' | 'server' | 'control' | 'lab' | 'utility' | 'machine-hall' | 'anechoic'
  | 'storage' | 'lockers' | 'medical' | 'flooded';

export interface RoomDef {
  id: string;
  name: string;
  kind: RoomKind;
  rect: Rect;
  /** Ceiling height in metres (floor is y = 0 everywhere on this floor). */
  ceiling: number;
  acoustics: Acoustics;
}

/**
 * An opening on the shared edge between rooms `a` and `b`.
 * `normalAxis` is the axis you travel along to pass through it:
 *   'x' => the doorway lies on a line of constant x (a wall running north-south),
 *   'z' => the doorway lies on a line of constant z (a wall running east-west).
 * `at` is the centre of the opening on that line; `width` spans the other axis.
 */
export interface DoorwayDef {
  id: string;
  a: string;
  b: string;
  normalAxis: 'x' | 'z';
  at: Vec2;
  width: number;
  /** Opening height (default DOORWAY_HEIGHT). Wall above it up to the ceiling is a lintel. */
  height?: number;
  /** Present if the doorway has a physical door. Absent = open arch. */
  door?: { initiallyOpen: boolean; locked?: boolean; heavy?: boolean };
  /**
   * A barred opening (a grille of vertical bars, floor to `height`): sound, light, line of sight and bullets pass
   * (the gaps are wider than a round); bodies do not, and a strike does not reach through it. Never has a door,
   * never carries an egress marker, never a route for navigation. Additive: absent = an ordinary doorway.
   */
  barred?: boolean;
}

export type PropKind = 'pillar' | 'locker' | 'desk' | 'tank' | 'crate' | 'shelf';
export interface PropDef { id: string; kind: PropKind; roomId: string; rect: Rect; height: number }

export type HidingKind = 'locker' | 'under-desk' | 'alcove' | 'behind-tank';
export interface HidingSpotDef { id: string; roomId: string; pos: Vec2; kind: HidingKind }

export interface RelayDef { id: string; label: string; roomId: string; pos: Vec2; /** yaw the relay panel faces */ facingYaw: number }

export interface LiftDef {
  carRoomId: string;
  lobbyRoomId: string;
  /** Doorway between car and lobby; its door is locked until the lift arrives. */
  doorwayId: string;
  /** Call panel on the lobby wall. */
  panelPos: Vec2;
  /** Seconds from call to arrival. */
  travelTime: number;
}

export type LedColor = 'red' | 'green' | 'amber' | 'blue';
/** Tiny self-lit indicator, a landmark in the dark. Not a light source. */
export interface LedDef { id: string; roomId: string; pos: Vec3; color: LedColor; /** seconds, 0 = steady */ blinkPeriod: number }

export interface SpawnDef { pos: Vec2; yaw: number }

export interface LevelDef {
  id: string;
  name: string;
  bounds: Rect;
  rooms: RoomDef[];
  doorways: DoorwayDef[];
  props: PropDef[];
  hidingSpots: HidingSpotDef[];
  relays: RelayDef[];
  lift: LiftDef;
  playerSpawn: SpawnDef;
  hunterSpawns: SpawnDef[];
  leds: LedDef[];
}

// ---------------------------------------------------------------- level (derived geometry)
/** A vertical wall face from floor (y=0) to `height`. `normal` points INTO the room it belongs to. */
export interface WallSegment {
  id: number;
  roomId: string;
  a: Vec2;
  b: Vec2;
  normal: Vec2;
  height: number;
}
/** Wall above a doorway, from y = bottom to y = top, spanning a..b, facing `normal` into `roomId`. */
export interface Lintel { doorwayId: string; roomId: string; a: Vec2; b: Vec2; normal: Vec2; bottom: number; top: number }
export interface FloorRect { roomId: string; rect: Rect; y: number; material: FloorMaterial }
export interface CeilingRect { roomId: string; rect: Rect; y: number }
/** Door opening, jamb to jamb. `normal` points from room a to room b. */
export interface DoorFrame { doorwayId: string; index: number; a: Vec2; b: Vec2; normal: Vec2; height: number; hasDoor: boolean; /** a barred opening (DoorwayDef.barred) */ barred?: boolean }

export interface RaycastHit {
  /** distance along the (normalised, horizontal) ray */
  t: number;
  point: Vec2;
  /** surface normal facing back toward the ray origin */
  normal: Vec2;
  kind: 'wall' | 'door' | 'prop';
  /** wall segment id, doorway index, or prop index */
  index: number;
}

// ---------------------------------------------------------------- sound
export type SoundKind =
  | 'gunshot' | 'dry-fire' | 'reload-mag-out' | 'reload-mag-in' | 'reload-slide'
  | 'footstep-walk' | 'footstep-run' | 'footstep-crouch' | 'land'
  | 'door-open' | 'door-close' | 'door-slam' | 'door-locked' | 'door-bash'
  | 'relay-clunk' | 'panel-denied' | 'lift-call' | 'lift-machinery' | 'lift-arrive'
  | 'hunter-step' | 'hunter-click' | 'hunter-breath' | 'hunter-shriek' | 'hunter-strike'
  | 'body-fall';

export type SoundSource = 'player' | 'hunter' | 'world';

export interface SoundEvent {
  id: number;
  kind: SoundKind;
  /** emitter position; y is height of the emitter (0 for feet) */
  pos: Vec3;
  /** dB at 1 m (game scale; see SOUND_LOUDNESS) */
  loudness: number;
  /** sim time in seconds */
  time: number;
  source: SoundSource;
  /** player id 'player', hunter id, or world object id */
  sourceId: string;
  roomId: string | null;
  /** floor material for footsteps */
  material?: FloorMaterial;
}

export interface Propagation {
  audible: boolean;
  /** dB at the listener */
  perceivedLoudness: number;
  /** where the sound seems to come from: emitter if direct line of sight, else the last portal on the cheapest path */
  apparentPos: Vec3;
  /** metres travelled along the cheapest path */
  pathLength: number;
  /** 0 = direct, 1 = heavily occluded (walls/closed doors crossed) */
  occlusion: number;
  /** true if there was a direct line of sight from emitter to listener */
  direct: boolean;
  /** room whose reverb the sound excites (the emitter's room) */
  reverbRoomId: string | null;
  /** room the listener is in */
  listenerRoomId: string | null;
  /** number of portals crossed / closed doors crossed on the chosen path */
  portals: number;
  closedDoors: number;
}

export type PerceivedSound = Propagation & { event: SoundEvent };

// ---------------------------------------------------------------- input
/**
 * One tick of player intent. The same struct is produced by the keyboard/mouse layer,
 * by bots, and by the debug `setInput` hook.
 */
export interface Input {
  /** strafe: -1 left .. +1 right */
  moveX: number;
  /** -1 back .. +1 forward */
  moveZ: number;
  /** radians to add to yaw this tick (positive = turn left) */
  yawDelta: number;
  /** radians to add to pitch this tick (positive = look up) */
  pitchDelta: number;
  run: boolean;
  crouch: boolean;
  /** held state; the pistol is semi-automatic and fires on the rising edge */
  fire: boolean;
  /** held state; a reload starts on the rising edge */
  reload: boolean;
  /** held state; doors/lift panel act on the rising edge, relays need it held */
  interact: boolean;
}

// ---------------------------------------------------------------- weapons
export type WeaponId = 'pistol';
export interface ReloadStage { at: number; kind: 'reload-mag-out' | 'reload-mag-in' | 'reload-slide' }
export interface WeaponStats {
  id: WeaponId;
  name: string;
  magSize: number;
  /** requested seconds between shots; the sim never allows less than 1 / MAX_SHOTS_PER_SECOND */
  fireInterval: number;
  reloadTime: number;
  reloadStages: ReloadStage[];
  /** radians, max cone half-angle */
  spread: number;
  range: number;
  /** seconds the muzzle flash lasts (sim flash timer) */
  flashDuration: number;
  /** seconds the hunter is staggered by a hit (advisory; the brain decides) */
  staggerTime: number;
}
export interface WeaponState {
  weaponId: WeaponId;
  mag: number;
  reloading: boolean;
  /** seconds since reload start */
  reloadTimer: number;
  /** next reload stage index to emit */
  reloadStage: number;
  /** seconds until the gun may fire again */
  cooldown: number;
  /** seconds of muzzle flash remaining (0 = dark) */
  flash: number;
  shotsFired: number;
  lastShotTime: number;
}

export type HitKind = 'wall' | 'door' | 'prop' | 'hunter' | 'floor' | 'ceiling' | 'none';
export interface ShotInfo {
  weaponId: WeaponId;
  time: number;
  origin: Vec3;
  /** unit vector including spread */
  dir: Vec3;
  /** null when nothing was hit within range */
  hitPoint: Vec3 | null;
  hitKind: HitKind;
  normal: Vec3 | null;
  /** id of the hunter hit, if any */
  hunterId: string | null;
}

// ---------------------------------------------------------------- player
export type MoveMode = 'idle' | 'walk' | 'run' | 'crouch';
export type InteractKind = 'door' | 'relay' | 'lift-panel';
export interface InteractState {
  kind: InteractKind | null;
  /** doorway id, relay id or 'lift-panel' */
  targetId: string | null;
  /** relays only: 0..1 hold progress */
  progress: number;
}
export interface PlayerState {
  pos: Vec2;
  prevPos: Vec2;
  vel: Vec2;
  yaw: number;
  pitch: number;
  prevYaw: number;
  prevPitch: number;
  /** current eye height (smoothly crouches) */
  eyeHeight: number;
  prevEyeHeight: number;
  radius: number;
  mode: MoveMode;
  crouching: boolean;
  /** 0..1 */
  stamina: number;
  /** radians; advances PI per stride (one footstep per half cycle) */
  bobPhase: number;
  /** 0..1 how loud the player currently is (decays after each footstep) */
  noise: number;
  strideAccum: number;
  roomId: string | null;
  alive: boolean;
  /** the interactable currently under the crosshair (or being held) */
  interact: InteractState;
  weapon: WeaponState;
  prevFire: boolean;
  prevReload: boolean;
  prevInteract: boolean;
}

// ---------------------------------------------------------------- hunter
export type HunterMode = 'dormant' | 'roam' | 'investigate' | 'stalk' | 'charge' | 'staggered' | 'search' | 'attack';
export type HunterKind = 'auditor';
export interface HunterState {
  id: string;
  kind: HunterKind;
  pos: Vec2;
  prevPos: Vec2;
  /** yaw convention as the player */
  facing: number;
  prevFacing: number;
  vel: Vec2;
  mode: HunterMode;
  /** radians, advances PI per stride, for animation */
  gaitPhase: number;
  /** 0..1 */
  alert: number;
  /** where the brain is currently going / interested in (null = nowhere) */
  targetPos: Vec2 | null;
  radius: number;
  height: number;
  roomId: string | null;
  /** seconds spent in the current mode */
  modeTime: number;
  /** written each tick by ctx.moveToward(); consumed and zeroed by the world */
  desiredVel: Vec2;
  /** if set, the world turns the hunter to face this instead of its velocity */
  faceTarget: Vec2 | null;
  strideAccum: number;
  // ---- optional presentation hints (written by the brain every tick; absent with the stub) ----
  /** world yaw the listening dish points at; it turns toward sounds before the body follows */
  headYaw?: number;
  /** body language for animation; see HunterPosture */
  posture?: HunterPosture;
  /** unit knock-back direction of the last hit (the bullet's travel direction on the plane); null when not recoiling */
  staggerDir?: Vec2 | null;
  /** current ground speed in m/s (|vel|), for gait blending */
  moveSpeed?: number;
  /** dB added to this hunter's footsteps (negative = stepping softly while stalking, positive = charging). The world applies it. */
  stepDb?: number;
}

/**
 * 'upright' normal walk · 'low' stalking crouch, head forward · 'listening' stopped dead, dish raised and still ·
 * 'recoil' staggered by a hit · 'lunge' charging · 'windup' charge telegraph or attack wind-up (about to strike/accelerate).
 */
export type HunterPosture = 'upright' | 'low' | 'listening' | 'recoil' | 'lunge' | 'windup';

/**
 * Behaviour beats for presentation (vocal layers, music stingers, subtitles). Emitted as `hunter-cue` events.
 * listening-stop: stopped dead to listen (silent 2-5 s) · listening-resume: moving again after a listen ·
 * stalk-begin: has a good fix, goes quiet and slow · stalk-freeze: the player went silent, it froze too ·
 * stalk-creep: the player made noise, it moves again · charge-windup: shriek + wind-up before a charge ·
 * charge-go: accelerating · lost-player: lost the fix, starts searching · found-player: touched the player ·
 * flank-begin: after a stagger, it disengages to come back another way · hum-drawn: drawn to a relay hum or the lift machinery ·
 * give-up: search over, back to roaming.
 */
export type HunterCue =
  | 'listening-stop' | 'listening-resume' | 'stalk-begin' | 'stalk-freeze' | 'stalk-creep'
  | 'charge-windup' | 'charge-go' | 'lost-player' | 'found-player' | 'flank-begin' | 'hum-drawn' | 'give-up'
  /** hit for the 3rd time in a chain: it roars (shriek) and commits; further hits only make it flinch */
  | 'commit'
  /** a hit it shrugged off while committed (no stagger) */
  | 'flinch'
  /** it brushed against something it was not hunting: it stops dead and turns its dish (a beat before any wind-up) */
  | 'brush';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

/** What a hunter brain is allowed to touch. Senses are delivered via onSound/onShotHit/touch. */
export interface HunterContext {
  readonly hunter: HunterState;
  readonly level: Level;
  readonly time: number;
  readonly dt: number;
  /** deterministic RNG (shared world stream) */
  random(): number;
  /** read-only world for future senses; Auditor brains should only use senses below */
  readonly world: Readonly<World>;
  /** distance to the player if within TOUCH_RANGE (touch / bump sense), else null */
  touch(): number | null;
  findPath(from: Vec2, to: Vec2): Vec2[] | null;
  lineOfSight(a: Vec2, b: Vec2): boolean;
  /** request movement this tick (world integrates collisions, opens unlocked doors with a bang) */
  moveToward(target: Vec2, speed: number): void;
  /** request facing this tick */
  faceToward(target: Vec2): void;
  /** emit a hunter vocal sound at the hunter's head */
  vocalize(kind: 'hunter-click' | 'hunter-breath' | 'hunter-shriek'): void;
  /** strike: kills the player if within STRIKE_REACH; returns true on a kill */
  strike(): boolean;
  /** emit a `hunter-cue` presentation event (optional: absent in hand-made test contexts) */
  cue?(cue: HunterCue): void;
}

export interface HunterBrain {
  readonly name: string;
  step(ctx: HunterContext, dt: number): void;
  /** called (before step) for every sound audible to this hunter that it did not make itself */
  onSound(perceived: PerceivedSound, ctx: HunterContext): void;
  /** called when a player shot hits this hunter */
  onShotHit(shot: ShotInfo, ctx: HunterContext): void;
  /** learned memory, persisted by the game in localStorage (muzzle.memory.v1) */
  serialize(): JsonValue;
  deserialize(data: JsonValue): void;
}

// ---------------------------------------------------------------- world
export type GamePhase = 'playing' | 'dead' | 'won';
export interface DoorState {
  doorwayId: string;
  index: number;
  open: boolean;
  locked: boolean;
  /** 0 closed .. 1 open, animated over DOOR_SWING_TIME for renderers */
  openAmount: number;
  lastChange: number;
}
export interface RelayState { id: string; thrown: boolean; progress: number; thrownAt: number }
export type LiftPhase = 'unpowered' | 'ready' | 'moving' | 'open';
export interface LiftState { phase: LiftPhase; /** seconds until arrival while moving */ eta: number; calledAt: number; machineryTimer: number }

/** 'night' = a normal night on a station floor; 'descent' = the scripted prologue (src/sim/descent/). */
export type WorldMode = 'night' | 'descent';

/**
 * A deterministic script attached to a world (the Descent's director). The world calls it at the end of every
 * step (after the hunters, before the win check) with that tick's events; it may mutate the world like any sim system.
 */
export interface WorldScript {
  readonly kind: string;
  step(world: World, events: SimEvent[]): void;
}

export interface World {
  seed: number;
  /** 'night' unless created with mode 'descent' (additive) */
  mode: WorldMode;
  /** the Descent's director (absent on nights) */
  script?: WorldScript;
  tick: number;
  /** seconds = tick / 60 */
  time: number;
  phase: GamePhase;
  level: Level;
  rngState: number;
  player: PlayerState;
  hunters: HunterState[];
  /** parallel to hunters */
  brains: HunterBrain[];
  doors: DoorState[];
  relays: RelayState[];
  lift: LiftState;
  nextSoundId: number;
  /** sounds emitted during the current tick, delivered to hunters then cleared */
  pendingSounds: SoundEvent[];
  stats: { shots: number; hunterHits: number; relays: number; deathTime: number; winTime: number };
  /** bumped whenever a door opens/closes; sound graph caches key off it */
  doorsVersion: number;
}

// ---------------------------------------------------------------- events
export type SimEvent =
  | { type: 'sound'; tick: number; sound: SoundEvent }
  | { type: 'shot'; tick: number; shot: ShotInfo }
  | { type: 'reload'; tick: number; stage: 'start' | 'mag-out' | 'mag-in' | 'slide' | 'done' }
  | { type: 'door'; tick: number; doorwayId: string; open: boolean; by: 'player' | 'hunter' | 'world'; slam: boolean }
  | { type: 'relay'; tick: number; relayId: string; state: 'started' | 'aborted' | 'thrown' }
  | { type: 'lift'; tick: number; phase: LiftPhase | 'denied' }
  | { type: 'objective'; tick: number; relaysDone: number; relaysTotal: number; lift: LiftPhase }
  | { type: 'hunter-mode'; tick: number; hunterId: string; from: HunterMode; to: HunterMode }
  | { type: 'hunter-stagger'; tick: number; hunterId: string }
  | { type: 'hunter-attack-windup'; tick: number; hunterId: string }
  | { type: 'hunter-hit'; tick: number; hunterId: string; point: Vec3 }
  | { type: 'hunter-cue'; tick: number; hunterId: string; cue: HunterCue }
  | { type: 'player-death'; tick: number; by: string }
  | { type: 'win'; tick: number; time: number };

