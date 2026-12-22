/**
 * MUZZLE audio engine (replaces the provisional clicks.ts).
 *
 * Signal flow
 *   spatial voices (HRTF) ─────────────► worldBus ─► fatigue LPF ─► worldDuck ─┐
 *   the Auditor (voices + presence) ───► hunterBus ─► fatigue LPF ─► hunterDuck ┤
 *   ambience beds/emitters ─► ambDuck ─► worldBus                              │
 *   head-locked body (steps, breath, heart) ─► bodyBus ─► bodyDuck ────────────┤
 *   own gun layers ─► gunBus ──────────────────────────────────────────────────┤
 *   reverb slots (one convolver per room, diffuse in the listener's room,      ├─► mix ─► master(volume)
 *     HRTF-panned from the portal for other rooms) ─► reverbBus ─► reverbDuck ─┤      ─► cut(death/pause)
 *   dread score (sub, noise beds) ─► scoreDuck ────────────────────────────────┤      ─► compressor ─► limiter
 *   tinnitus / blood rush ─────────────────────────────────────────────────────┘      ─► soft clip ─► out
 *   stings ─► stingBus ─► (after cut) compressor
 *
 * Every world sound goes through sim `propagate()`: apparent position, perceived dB -> gain
 * (mapping.ts), occlusion -> low-pass/high-pass, path length -> delay, reverb room -> slot.
 * Works on any BaseAudioContext, so the offline harness renders the very same graph.
 */
import type { AudioEngine } from '../game/contracts';
import type { Settings } from '../game/settings';
import { propagate, roomAt, type HunterState, type Propagation, type SimEvent, type SoundEvent, type Vec3, type World } from '../sim';
import { SoundBank } from './bank';
import { clamp, dbToLin, linToDb, Rand, smoothstep } from './dsp';
import { buildIR, roomAcoustics, type RoomAcousticInfo, type RoomShape } from './impulse';
import { nearestContact, nearPortals } from './nav';
import {
  HUNTER_PRESENT_DB, hunterOutputGain, occlusionCutoff, occlusionHighpass, outputGain, PRESENCE, presenceCutoff, presenceDetail, presenceOutputDb,
  propagationDelay, type DynamicRange,
} from './mapping';
import { newPresenceGate, PRESENCE_FADE_S, presenceCue, stepPresence, type PresenceGate } from './presence';
import { TRIM_DB } from './synth';

/**
 * beacons = the player's wayfinding cues (unthrown relays tick, the powered lift panel chimes);
 * nav = navigating blind by touch and ear (wall scuff, bumps, the air of an open doorway): presentation only
 */
export interface AudioLayers { ambience: boolean; body: boolean; score: boolean; presence: boolean; beacons: boolean; nav: boolean }
export interface MuzzleAudioOptions {
  /** render into this context instead of creating a realtime AudioContext (offline harness) */
  context?: BaseAudioContext;
  seed?: number;
  layers?: Partial<AudioLayers>;
  /** install window.__muzzleAudio (defaults to ?debug=1) */
  exposeDebug?: boolean;
}
export interface DebugSound { t: number; kind: string; src: string; db: number; outDb: number; occ: number; delayMs: number; room: string | null; direct: boolean }
export type AudioDebugInfo = {
  state: string;
  voices: number;
  headVoices: number;
  peakVoices: number;
  sustained: number;
  reverbSlots: number;
  listenerRoom: string | null;
  threat: number;
  hunterDist: number | null;
  hunterListening: boolean;
  /** the constant presence per hunter: sounding (the one rule), output level (dBFS before master), path length */
  presence: Array<{ id: string; on: boolean; db: number; dist: number }>;
  fatigue: number;
  /** current ear-fatigue duck gains (dB) of the world, hunter and body buses, and the world / hunter low-pass (Hz) */
  ducks: { world: number; hunter: number; body: number; worldLP: number; hunterLP: number };
  anechoic: number;
  buffersBuilt: number;
  buildMs: number;
  /** wayfinding cues played so far (relay ticks, lift chimes) */
  beacons: number;
  /** navigation cues: touching / bumps so far / scuff gain / open doorways leaking in (doorway id, side -1 left .. +1 right, gain) */
  nav: { touching: string | null; bumps: number; scuff: number; portals: Array<{ id: string; beyond: string; side: number; gain: number }> };
  last: DebugSound[];
};
export interface MuzzleAudio extends AudioEngine {
  getDebugInfo(): AudioDebugInfo;
  /** 'gunshot' (default): the own shot at its real level; 'hunter': the Auditor's click + presence at the real 10 m level */
  playTestSound(kind?: 'gunshot' | 'hunter'): void;
  /** synchronously synthesise every buffer and IR (offline harness / loading screen) */
  prepare(world?: World): void;
  readonly context: BaseAudioContext | null;
}

const MAX_VOICES = 40;
const MAX_HEAD = 24;
const MAX_SLOTS = 6;
const SUSTAIN_HZ = 8;
/** calibration of the diffuse reverb send (game dB) */
const REVERB_K = 6;

/**
 * Wayfinding beacons (presentation only: synthesised here, never emitted into the sim, so the hunter cannot hear
 * them). Loudness is game dB @ 1 m, run through propagate() like any world sound; below BEACON_FLOOR_DB perceived
 * they are not played at all, which puts the edge of hearing at ~15 m of path in the open (12 m: faint).
 */
export const BEACON = {
  relayDb: 50, relayPeriod: 1.4, relayRates: [0.9, 1.0, 1.12] as readonly number[],
  chimeDb: 56, chimePeriod: 2.4,
  floorDb: 25,
  /** near/far contrast on top of the compressive dB mapping: 5 m clearly louder than 12 m */
  expand: { ref: 35, k: 0.5 },
} as const;

// ------------------------------------------------------------------ param helpers
type AnyParam = AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
function hold(p: AudioParam, t: number): void {
  const q = p as AnyParam;
  if (typeof q.cancelAndHoldAtTime === 'function') q.cancelAndHoldAtTime(t);
  else { p.cancelScheduledValues(t); p.setValueAtTime(p.value, t); }
}
/**
 * Freeze a param at its current value without cancelAndHoldAtTime: Chromium can compute a wrong held value when the
 * cancelled automation is a setTargetAtTime (seen as a one-frame -27 dB dip on the ear-fatigue duck).
 */
function holdNow(p: AudioParam, t: number): void { p.cancelScheduledValues(t); p.setValueAtTime(p.value, t); }
function setNow(p: AudioParam, v: number, t: number): void { p.cancelScheduledValues(t); p.setValueAtTime(v, t); }
const glide = (p: AudioParam, v: number, t: number, tau: number): void => { p.setTargetAtTime(v, t, tau); };

function setPannerPos(p: PannerNode, v: Vec3, t: number, tau: number): void {
  if (p.positionX) {
    if (tau <= 0) { setNow(p.positionX, v.x, t); setNow(p.positionY, v.y, t); setNow(p.positionZ, v.z, t); }
    else { glide(p.positionX, v.x, t, tau); glide(p.positionY, v.y, t, tau); glide(p.positionZ, v.z, t, tau); }
  } else (p as unknown as { setPosition(x: number, y: number, z: number): void }).setPosition(v.x, v.y, v.z);
}
function makePanner(ctx: BaseAudioContext): PannerNode {
  const p = ctx.createPanner();
  p.panningModel = 'HRTF';
  p.distanceModel = 'inverse';
  p.refDistance = 1;
  p.rolloffFactor = 0; // we apply distance loss ourselves from propagate()
  p.coneInnerAngle = 360; p.coneOuterAngle = 360;
  return p;
}

// ------------------------------------------------------------------ voices
interface Layer { buf: AudioBuffer; gain?: number; offset?: number; rate?: number }

class SpatialVoice {
  readonly pre: GainNode; readonly dry: GainNode; readonly shelf: BiquadFilterNode; readonly lp: BiquadFilterNode;
  readonly hp: BiquadFilterNode; readonly panner: PannerNode; readonly widen: StereoPannerNode; readonly send: GainNode;
  busyUntil = 0;
  sources: AudioBufferSourceNode[] = [];
  slotKey: string | null = null;
  out: AudioNode;
  constructor(private readonly ctx: BaseAudioContext, out: AudioNode) {
    this.out = out;
    this.pre = ctx.createGain();
    this.dry = ctx.createGain();
    this.shelf = ctx.createBiquadFilter(); this.shelf.type = 'lowshelf'; this.shelf.frequency.value = 160;
    this.lp = ctx.createBiquadFilter(); this.lp.type = 'lowpass'; this.lp.Q.value = 0.5;
    this.hp = ctx.createBiquadFilter(); this.hp.type = 'highpass'; this.hp.Q.value = 0.5;
    this.panner = makePanner(ctx);
    this.widen = ctx.createStereoPanner();
    this.send = ctx.createGain();
    this.pre.connect(this.dry).connect(this.shelf).connect(this.lp).connect(this.hp).connect(this.panner).connect(this.widen).connect(out);
    this.pre.connect(this.send);
  }
  setOut(out: AudioNode): void {
    if (this.out === out) return;
    try { this.widen.disconnect(); } catch { /* none */ }
    this.widen.connect(out);
    this.out = out;
  }
  stop(t: number): void {
    for (const s of this.sources) { try { s.stop(t); } catch { /* already stopped */ } }
    this.sources = [];
    this.busyUntil = t;
  }
  route(slotKey: string | null, input: AudioNode | null): void {
    if (this.slotKey === slotKey) return;
    try { this.send.disconnect(); } catch { /* none */ }
    if (input) this.send.connect(input);
    this.slotKey = input ? slotKey : null;
  }
  play(layers: Layer[], when: number): void {
    let end = when;
    for (const l of layers) {
      const s = this.ctx.createBufferSource();
      s.buffer = l.buf;
      if (l.rate && l.rate !== 1) s.playbackRate.value = l.rate;
      let node: AudioNode = s;
      if (l.gain !== undefined && l.gain !== 1) { const g = this.ctx.createGain(); g.gain.value = l.gain; s.connect(g); node = g; }
      node.connect(this.pre);
      const at = when + (l.offset ?? 0);
      s.start(at);
      this.sources.push(s);
      end = Math.max(end, at + l.buf.duration / (l.rate ?? 1));
    }
    this.busyUntil = end + 0.05;
  }
}

class HeadVoice {
  readonly gain: GainNode; readonly pan: StereoPannerNode; readonly send: GainNode;
  busyUntil = 0;
  sources: AudioBufferSourceNode[] = [];
  bus: AudioNode | null = null;
  slotKey: string | null = null;
  constructor(private readonly ctx: BaseAudioContext) {
    this.gain = ctx.createGain();
    this.pan = ctx.createStereoPanner();
    this.send = ctx.createGain();
    this.gain.connect(this.pan);
    this.gain.connect(this.send);
  }
  setBus(bus: AudioNode): void {
    if (this.bus === bus) return;
    try { this.pan.disconnect(); } catch { /* none */ }
    this.pan.connect(bus);
    this.bus = bus;
  }
  route(slotKey: string | null, input: AudioNode | null): void {
    if (this.slotKey === slotKey) return;
    try { this.send.disconnect(); } catch { /* none */ }
    if (input) this.send.connect(input);
    this.slotKey = input ? slotKey : null;
  }
  play(buf: AudioBuffer, when: number, rate = 1): void {
    const s = this.ctx.createBufferSource();
    s.buffer = buf;
    if (rate !== 1) s.playbackRate.value = rate;
    s.connect(this.gain);
    s.start(when);
    this.sources = [s];
    this.busyUntil = when + buf.duration / rate + 0.05;
  }
  stop(t: number): void {
    for (const s of this.sources) { try { s.stop(t); } catch { /* */ } }
    this.sources = [];
    this.busyUntil = t;
  }
}

/** a looping positional source re-propagated a few times a second */
class Sustained {
  readonly src: AudioBufferSourceNode; readonly dry: GainNode; readonly shelf: BiquadFilterNode; readonly lp: BiquadFilterNode;
  readonly hp: BiquadFilterNode; readonly panner: PannerNode; readonly widen: StereoPannerNode; readonly send: GainNode;
  /** on/off gate ahead of the level (dry) and the reverb send: fades independent of the level glides */
  readonly gate: GainNode;
  slotKey: string | null = null;
  started = false;
  stopped = false;
  constructor(ctx: BaseAudioContext, buf: AudioBuffer, out: AudioNode, offset: number) {
    this.src = ctx.createBufferSource();
    this.src.buffer = buf; this.src.loop = true;
    this.dry = ctx.createGain(); this.dry.gain.value = 0;
    this.shelf = ctx.createBiquadFilter(); this.shelf.type = 'lowshelf'; this.shelf.frequency.value = 160;
    this.lp = ctx.createBiquadFilter(); this.lp.type = 'lowpass'; this.lp.Q.value = 0.5; this.lp.frequency.value = 20000;
    this.hp = ctx.createBiquadFilter(); this.hp.type = 'highpass'; this.hp.Q.value = 0.5; this.hp.frequency.value = 18;
    this.panner = makePanner(ctx);
    this.widen = ctx.createStereoPanner();
    this.send = ctx.createGain(); this.send.gain.value = 0;
    this.gate = ctx.createGain();
    this.src.connect(this.gate);
    this.gate.connect(this.dry).connect(this.shelf).connect(this.lp).connect(this.hp).connect(this.panner).connect(this.widen).connect(out);
    this.gate.connect(this.send);
    this.src.start(ctx.currentTime, offset % buf.duration);
    this.started = true;
  }
  route(slotKey: string | null, input: AudioNode | null): void {
    if (this.slotKey === slotKey) return;
    try { this.send.disconnect(); } catch { /* */ }
    if (input) this.send.connect(input);
    this.slotKey = input ? slotKey : null;
  }
  stop(t: number, fade = 0.25): void {
    if (this.stopped) return;
    this.stopped = true;
    hold(this.dry.gain, t); this.dry.gain.linearRampToValueAtTime(0, t + fade);
    hold(this.send.gain, t); this.send.gain.linearRampToValueAtTime(0, t + fade);
    try { this.src.stop(t + fade + 0.05); } catch { /* */ }
    const nodes: AudioNode[] = [this.src, this.gate, this.dry, this.shelf, this.lp, this.hp, this.panner, this.widen, this.send];
    this.src.onended = () => { for (const n of nodes) { try { n.disconnect(); } catch { /* */ } } };
  }
}

class ReverbSlot {
  readonly input: GainNode; readonly conv: ConvolverNode; readonly diffuse: GainNode; readonly remote: GainNode;
  readonly rlp: BiquadFilterNode; readonly rpan: PannerNode;
  lastUse = 0;
  constructor(ctx: BaseAudioContext, readonly roomId: string, ir: AudioBuffer, out: AudioNode, listenerHere: boolean) {
    this.input = ctx.createGain();
    this.conv = ctx.createConvolver();
    this.conv.normalize = false;
    this.conv.buffer = ir;
    this.diffuse = ctx.createGain(); this.diffuse.gain.value = listenerHere ? 1 : 0;
    this.remote = ctx.createGain(); this.remote.gain.value = listenerHere ? 0 : 1;
    this.rlp = ctx.createBiquadFilter(); this.rlp.type = 'lowpass'; this.rlp.frequency.value = 3000; this.rlp.Q.value = 0.5;
    this.rpan = makePanner(ctx);
    this.input.connect(this.conv);
    this.conv.connect(this.diffuse).connect(out);
    this.conv.connect(this.remote).connect(this.rlp).connect(this.rpan).connect(out);
  }
  dispose(): void { for (const n of [this.input, this.conv, this.diffuse, this.remote, this.rlp, this.rpan]) { try { n.disconnect(); } catch { /* */ } } }
}

interface RoomInfo { shape: RoomShape; ac: RoomAcousticInfo; kind: string; center: Vec3 }

interface HunterTrack {
  id: string;
  presence: Sustained | null;
  /** the near detail layer of the presence (wet, close) */
  detail: Sustained | null;
  gate: PresenceGate;
  gateOn: boolean;
  presenceDb: number;
  lastPos: { x: number; z: number };
  speed: number;
  still: number;
  listening: boolean;
  mode: string;
  nextCrackle: number;
  dist: number;
}

interface Emitter { kind: string; pos: Vec3; roomId: string; rate: number; loud: number }

/** a gunshot's perceived level at its own shooter's ears (125 dB at 1 m; the muzzle is < 1 m from the head) */
const SHOOTER_PERCEIVED_DB = 125 - 0.08 * 0.5;

const MODE_THREAT: Record<string, number> = { dormant: 0, roam: 0.1, investigate: 0.35, search: 0.45, stalk: 0.75, charge: 1, attack: 1, staggered: 0.55 };

// ------------------------------------------------------------------ the engine
export function createMuzzleAudio(opts: MuzzleAudioOptions = {}): MuzzleAudio {
  const layersOn: AudioLayers = { ambience: true, body: true, score: true, presence: true, beacons: true, nav: true, ...(opts.layers ?? {}) };
  const rand = new Rand(opts.seed ?? ((Math.random() * 2 ** 32) >>> 0));
  const offline = !!opts.context;

  let ctx: BaseAudioContext | null = opts.context ?? null;
  let bank: SoundBank | null = null;
  let volume = 0.8;
  let range: DynamicRange = 'full';
  let disposed = false;
  let gestureHooked = false;
  let warmTimer: ReturnType<typeof setTimeout> | null = null;

  // graph
  let mix!: GainNode, master!: GainNode, cut!: GainNode, comp!: DynamicsCompressorNode, limiter!: DynamicsCompressorNode, clipper!: WaveShaperNode;
  let worldBus!: GainNode, worldLP!: BiquadFilterNode, worldDuck!: GainNode, ambDuck!: GainNode, bodyBus!: GainNode, bodyDuck!: GainNode, gunBus!: GainNode;
  let reverbBus!: GainNode, reverbDuck!: GainNode, scoreDuck!: GainNode, stingBus!: GainNode, testBus!: GainNode, bodyBoost!: GainNode;
  let hunterBus!: GainNode, hunterLP!: BiquadFilterNode, hunterDuck!: GainNode;
  // score / beds
  let subGain!: GainNode, bedGain!: GainNode, stalkGain!: GainNode;
  let airGain!: GainNode, airLP!: BiquadFilterNode, rumbleGain!: GainNode, rumbleLP!: BiquadFilterNode, fanGain!: GainNode;
  let tinGain!: GainNode, tinOsc!: OscillatorNode, quietGain!: GainNode, rushGain!: GainNode;
  const persistent: AudioScheduledSourceNode[] = [];

  const voices: SpatialVoice[] = [];
  const heads: HeadVoice[] = [];
  let peakVoices = 0;
  const slots = new Map<string, ReverbSlot>();
  const irCache = new Map<string, AudioBuffer | null>();
  const sustained = new Map<string, Sustained>();
  const tracks = new Map<string, HunterTrack>();
  const lastSounds: DebugSound[] = [];

  // world-attached state
  let attached: World | null = null;
  let rooms = new Map<string, RoomInfo>();
  let emitters: Emitter[] = [];
  let lastNow = -1;
  let lastTick = -1;
  let tickTime = 0;
  let paused = false;
  let ended: 'dead' | 'won' | null = null;
  let listenerRoom: string | null = null;
  let listenerInit = false;
  let lis = { x: 0, y: 1.6, z: 0, yaw: 0 };
  let nextSustain = 0;
  let fatigue = 0, fatigueAt = -10;
  let threat = 0, stalkness = 0, anechoic = 0, exertion = 0;
  let chargeUntil = -1, chargeDrop = false, listeningUntil = -1;
  let nextGroan = 0, nextAmbiguous = 0;
  let nextBreath = 0, breathIn = true, holding = false, holdStart = 0, stillFor = 0, breathDebt = 0;
  let nextBeat = 0;
  let hunterDist: number | null = null;
  let anyListening = false;
  let menuPaused = false;
  const nextBeacon = new Map<string, number>();
  let beaconCount = 0;
  // navigation by touch and ear (built on first use)
  interface PortalChan { airLP: BiquadFilterNode; airG: GainNode; rumLP: BiquadFilterNode; rumG: GainNode; out: GainNode; panner: PannerNode; widen: StereoPannerNode; send: GainNode; slot: ReverbSlot | null; id: string | null }
  let scuffGain: GainNode | null = null, scuffPan: StereoPannerNode | null = null;
  const portalCh: PortalChan[] = [];
  let navPrevVel = { x: 0, z: 0 };
  let nextBump = 0, bumpCount = 0;
  const navDbg: AudioDebugInfo['nav'] = { touching: null, bumps: 0, scuff: 0, portals: [] };

  // ---------------------------------------------------------------- setup
  function buildGraph(c: BaseAudioContext): void {
    bank = new SoundBank(c, rand);
    mix = c.createGain();
    master = c.createGain(); master.gain.value = volume;
    cut = c.createGain();
    comp = c.createDynamicsCompressor();
    limiter = c.createDynamicsCompressor();
    limiter.threshold.value = -2.5; limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.001; limiter.release.value = 0.08;
    clipper = c.createWaveShaper();
    const curve = new Float32Array(2049);
    // input range is [-1, 1] (clamped beyond): linear to 0.7, soft knee to a -1.2 dBFS ceiling
    for (let i = 0; i < curve.length; i++) { const x = i / 1024 - 1, a = Math.abs(x); curve[i] = a < 0.7 ? x : Math.sign(x) * (0.7 + 0.17 * Math.tanh((a - 0.7) / 0.17)); }
    clipper.curve = curve;
    clipper.oversample = 'none';
    applyRange();
    mix.connect(cut).connect(master).connect(comp).connect(limiter).connect(clipper).connect(c.destination);
    stingBus = c.createGain(); stingBus.connect(master);
    testBus = c.createGain(); testBus.connect(master);

    worldBus = c.createGain();
    worldLP = c.createBiquadFilter(); worldLP.type = 'lowpass'; worldLP.frequency.value = 20000; worldLP.Q.value = 0.5;
    worldDuck = c.createGain();
    worldBus.connect(worldLP).connect(worldDuck).connect(mix);
    // the Auditor has its own bus: its own curve (mapping.ts hunterOutputDb), and ear fatigue ducks it less
    hunterBus = c.createGain();
    hunterLP = c.createBiquadFilter(); hunterLP.type = 'lowpass'; hunterLP.frequency.value = 20000; hunterLP.Q.value = 0.5;
    hunterDuck = c.createGain();
    hunterBus.connect(hunterLP).connect(hunterDuck).connect(mix);
    ambDuck = c.createGain(); ambDuck.connect(worldBus);
    bodyBus = c.createGain(); bodyBoost = c.createGain(); bodyDuck = c.createGain();
    bodyBus.connect(bodyBoost).connect(bodyDuck).connect(mix);
    gunBus = c.createGain(); gunBus.connect(mix);
    reverbBus = c.createGain(); reverbDuck = c.createGain();
    reverbBus.connect(reverbDuck).connect(mix);
    scoreDuck = c.createGain(); scoreDuck.connect(mix);

    // tinnitus after shots (and the faint ever-present whine in the anechoic chamber)
    tinOsc = c.createOscillator(); tinOsc.frequency.value = 7200;
    const tin2 = c.createOscillator(); tin2.frequency.value = 7231;
    tinGain = c.createGain(); tinGain.gain.value = 0;
    tinOsc.connect(tinGain); tin2.connect(tinGain); tinGain.connect(mix);
    persistent.push(tinOsc, tin2);
    const q1 = c.createOscillator(); q1.frequency.value = 5870;
    quietGain = c.createGain(); quietGain.gain.value = 0;
    q1.connect(quietGain).connect(bodyDuck);
    persistent.push(q1);
  }

  function applyRange(): void {
    if (!comp) return;
    if (range === 'night') { comp.threshold.value = -30; comp.ratio.value = 6; comp.knee.value = 10; comp.attack.value = 0.003; comp.release.value = 0.25; }
    else { comp.threshold.value = -16; comp.ratio.value = 3; comp.knee.value = 8; comp.attack.value = 0.004; comp.release.value = 0.2; }
  }

  function startBeds(c: BaseAudioContext): void {
    if (!bank) return;
    const loopSrc = (name: string, offset = 0): AudioBufferSourceNode => {
      const s = c.createBufferSource(); s.buffer = bank!.pick(name); s.loop = true; s.start(c.currentTime, offset); persistent.push(s); return s;
    };
    // room tone layers
    airLP = c.createBiquadFilter(); airLP.type = 'lowpass'; airLP.frequency.value = 1000; airLP.Q.value = 0.4;
    airGain = c.createGain(); airGain.gain.value = 0;
    loopSrc('air-loop', 1.3).connect(airLP).connect(airGain).connect(ambDuck);
    rumbleLP = c.createBiquadFilter(); rumbleLP.type = 'lowpass'; rumbleLP.frequency.value = 120;
    rumbleGain = c.createGain(); rumbleGain.gain.value = 0;
    loopSrc('rumble-loop', 2.1).connect(rumbleLP).connect(rumbleGain).connect(ambDuck);
    fanGain = c.createGain(); fanGain.gain.value = 0;
    loopSrc('fan-loop').connect(fanGain).connect(ambDuck);
    // blood rush (anechoic)
    const rushLP = c.createBiquadFilter(); rushLP.type = 'lowpass'; rushLP.frequency.value = 220;
    rushGain = c.createGain(); rushGain.gain.value = 0;
    loopSrc('rumble-loop', 5.7).connect(rushLP).connect(rushGain).connect(bodyDuck);
    // dread score
    subGain = c.createGain(); subGain.gain.value = 0;
    const subLP = c.createBiquadFilter(); subLP.type = 'lowpass'; subLP.frequency.value = 90;
    for (const f of [31, 34.6, 46.2]) { const o = c.createOscillator(); o.frequency.value = f; o.connect(subLP); o.start(); persistent.push(o); }
    subLP.connect(subGain).connect(scoreDuck);
    const bedBP = c.createBiquadFilter(); bedBP.type = 'bandpass'; bedBP.frequency.value = 420; bedBP.Q.value = 3;
    const lfo = c.createOscillator(); lfo.frequency.value = 0.047; const lfoAmt = c.createGain(); lfoAmt.gain.value = 160;
    lfo.connect(lfoAmt).connect(bedBP.frequency); lfo.start(); persistent.push(lfo);
    bedGain = c.createGain(); bedGain.gain.value = 0;
    loopSrc('rumble-loop', 3.3).connect(bedBP).connect(bedGain).connect(scoreDuck);
    const stalkBP = c.createBiquadFilter(); stalkBP.type = 'bandpass'; stalkBP.frequency.value = 3100; stalkBP.Q.value = 14;
    stalkGain = c.createGain(); stalkGain.gain.value = 0;
    loopSrc('air-loop', 4.4).connect(stalkBP).connect(stalkGain).connect(scoreDuck);
    for (const p of persistent) { try { if (p instanceof OscillatorNode) p.start(); } catch { /* already started */ } }
  }

  function ensure(): BaseAudioContext | null {
    if (disposed) return null;
    if (!ctx) {
      const AC: typeof AudioContext | undefined = typeof window !== 'undefined'
        ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext) : undefined;
      if (!AC) return null;
      ctx = new AC({ latencyHint: 'interactive' });
      // a resume still on its way when the tab is hidden wins over the suspend and would play on unseen: catch it as it starts
      ctx.addEventListener('statechange', () => { if ((ctx as AudioContext | null)?.state === 'running') onVisibility(); });
    }
    if (!bank) {
      buildGraph(ctx);
      // the sounds needed in the first seconds; the rest is built in idle slices
      for (const n of ['gun-crack', 'gun-body', 'gun-mech', 'air-loop', 'rumble-loop', 'fan-loop', 'step-walk-concrete', 'hunter-click']) bank!.get(n);
      startBeds(ctx);
      if (!offline) scheduleWarm();
    }
    return ctx;
  }

  function scheduleWarm(): void {
    if (warmTimer || !bank) return;
    const stepWarm = (): void => {
      warmTimer = null;
      if (disposed || !bank) return;
      // IRs first for the room we are in and its neighbours (closest first), one per slice
      if (attached) {
        const pending = [...rooms.entries()].filter(([id]) => !irCache.has(id))
          .sort((a, b) => Math.hypot(a[1].center.x - lis.x, a[1].center.z - lis.z) - Math.hypot(b[1].center.x - lis.x, b[1].center.z - lis.z));
        if (pending.length) { irFor(pending[0]![0]); warmTimer = setTimeout(stepWarm, 30); return; }
      }
      if (!bank.warmSome(6)) warmTimer = setTimeout(stepWarm, 30);
    };
    warmTimer = setTimeout(stepWarm, 50);
  }

  function hookGestures(): void {
    if (gestureHooked || offline || typeof window === 'undefined') return;
    gestureHooked = true;
    window.addEventListener('pointerdown', onGesture, true);
    window.addEventListener('keydown', onGesture, true);
    document.addEventListener('visibilitychange', onVisibility);
  }
  function onGesture(): void {
    const c = ctx as AudioContext | null;
    if (c && c.state === 'suspended' && !document.hidden) void c.resume().catch(() => {});
  }
  function onVisibility(): void {
    const c = ctx as AudioContext | null;
    if (!c) return;
    // suspend when hidden (no stuck loops); resuming is left to the next Start/Resume gesture (contract)
    if (document.hidden) void c.suspend().catch(() => {});
  }

  // ---------------------------------------------------------------- rooms & reverb
  function attach(world: World): void {
    attached = world;
    rooms = new Map();
    for (const r of world.level.def.rooms) {
      const shape: RoomShape = { id: r.id, kind: r.kind, w: r.rect.x1 - r.rect.x0, d: r.rect.z1 - r.rect.z0, h: r.ceiling, reverb: r.acoustics.reverb, damping: r.acoustics.damping, floor: r.acoustics.floor };
      rooms.set(r.id, { shape, ac: roomAcoustics(shape), kind: r.kind, center: { x: (r.rect.x0 + r.rect.x1) / 2, y: 1.5, z: (r.rect.z0 + r.rect.z1) / 2 } });
    }
    buildEmitters(world);
    resetSession();
  }

  function resetSession(): void {
    const c = ctx;
    if (!c) return;
    const t = c.currentTime;
    for (const s of sustained.values()) s.stop(t, 0.05);
    sustained.clear();
    for (const tr of tracks.values()) { tr.presence?.stop(t, 0.05); tr.detail?.stop(t, 0.05); }
    tracks.clear();
    for (const v of voices) v.stop(t);
    for (const h of heads) h.stop(t);
    nextBeacon.clear();
    silenceNav(t);
    navPrevVel = { x: 0, z: 0 }; nextBump = 0;
    ended = null; paused = false; chargeUntil = -1; chargeDrop = false; listeningUntil = -1;
    fatigue = 0; threat = 0; stalkness = 0; exertion = 0; holding = false; breathDebt = 0;
    lastTick = -1; listenerInit = false; listenerRoom = null;
    nextGroan = t + 20 + rand.range(0, 30); nextAmbiguous = t + 60 + rand.range(0, 60);
    nextBreath = t + 1; nextBeat = t + 0.5;
    hold(cut.gain, t); cut.gain.linearRampToValueAtTime(1, t + 0.3);
    for (const g of [worldDuck, hunterDuck, bodyDuck, reverbDuck, scoreDuck, ambDuck]) { hold(g.gain, t); g.gain.linearRampToValueAtTime(1, t + 0.3); }
    for (const f of [worldLP, hunterLP]) { hold(f.frequency, t); f.frequency.linearRampToValueAtTime(20000, t + 0.3); }
  }

  function irFor(roomId: string): AudioBuffer | null {
    if (irCache.has(roomId)) return irCache.get(roomId)!;
    const info = rooms.get(roomId);
    const c = ctx;
    if (!info || !c) return null;
    const ir = buildIR(info.shape, c.sampleRate);
    let buf: AudioBuffer | null = null;
    if (ir) {
      buf = c.createBuffer(2, ir[0].length, c.sampleRate);
      buf.copyToChannel(ir[0] as Float32Array<ArrayBuffer>, 0); buf.copyToChannel(ir[1] as Float32Array<ArrayBuffer>, 1);
    }
    irCache.set(roomId, buf);
    return buf;
  }

  function slotFor(roomId: string | null, now: number): ReverbSlot | null {
    if (!roomId || !ctx) return null;
    let s = slots.get(roomId);
    if (!s) {
      const ir = irFor(roomId);
      if (!ir) return null;
      if (slots.size >= MAX_SLOTS) {
        let worst: ReverbSlot | null = null;
        for (const x of slots.values()) if (x.roomId !== listenerRoom && (!worst || x.lastUse < worst.lastUse)) worst = x;
        if (worst) { worst.dispose(); slots.delete(worst.roomId); for (const v of voices) if (v.slotKey === worst.roomId) v.route(null, null); for (const h of heads) if (h.slotKey === worst.roomId) h.route(null, null); for (const ss of sustained.values()) if (ss.slotKey === worst.roomId) ss.route(null, null); for (const tr of tracks.values()) { if (tr.presence?.slotKey === worst.roomId) tr.presence.route(null, null); if (tr.detail?.slotKey === worst.roomId) tr.detail.route(null, null); } }
      }
      s = new ReverbSlot(ctx, roomId, ir, reverbBus, roomId === listenerRoom);
      slots.set(roomId, s);
    }
    s.lastUse = now;
    return s;
  }

  /** diffuse reverberant level (game dB) a sound produces in its room, minus what the portals cost */
  function reverbSendDb(ev: SoundEvent, pr: Propagation): number {
    const info = pr.reverbRoomId ? rooms.get(pr.reverbRoomId) : undefined;
    if (!info || info.ac.anechoic) return -Infinity;
    const path = Math.max(1, pr.pathLength);
    const portalDb = pr.direct ? 0 : Math.max(0, ev.loudness - pr.perceivedLoudness - 20 * Math.log10(path) - 0.08 * path);
    return ev.loudness - portalDb - 10 * Math.log10(info.ac.volume / Math.max(0.15, info.ac.rt60)) + REVERB_K + 6 * (info.shape.reverb - 0.5);
  }

  // ---------------------------------------------------------------- listener
  function updateListener(world: World, now: number): void {
    const c = ctx!;
    const p = world.player;
    const yaw = p.yaw, pitch = p.pitch * 0.5; // half pitch: the head turns less than the gun
    const pos = { x: p.pos.x, y: p.eyeHeight, z: p.pos.z };
    lis = { ...pos, yaw };
    const fx = -Math.sin(yaw) * Math.cos(pitch), fy = Math.sin(pitch), fz = -Math.cos(yaw) * Math.cos(pitch);
    const ux = Math.sin(yaw) * Math.sin(pitch), uy = Math.cos(pitch), uz = Math.cos(yaw) * Math.sin(pitch);
    const L = c.listener;
    const tau = listenerInit ? 0.012 : 0;
    if (L.positionX) {
      const set = (prm: AudioParam, v: number): void => { if (tau === 0) setNow(prm, v, now); else glide(prm, v, now, tau); };
      set(L.positionX, pos.x); set(L.positionY, pos.y); set(L.positionZ, pos.z);
      set(L.forwardX, fx); set(L.forwardY, fy); set(L.forwardZ, fz);
      set(L.upX, ux); set(L.upY, uy); set(L.upZ, uz);
    } else {
      const l = L as unknown as { setPosition(x: number, y: number, z: number): void; setOrientation(a: number, b: number, c: number, d: number, e: number, f: number): void };
      l.setPosition(pos.x, pos.y, pos.z); l.setOrientation(fx, fy, fz, ux, uy, uz);
    }
    listenerInit = true;
    const room = p.roomId ?? roomAt(world.level, p.pos)?.id ?? null;
    if (room !== listenerRoom) {
      listenerRoom = room;
      for (const s of slots.values()) {
        const here = s.roomId === room;
        glide(s.diffuse.gain, here ? 1 : 0, now, 0.25);
        glide(s.remote.gain, here ? 0 : 1, now, 0.25);
      }
      if (room) slotFor(room, now);
      applyRoomTone(now);
    }
  }

  /** sin(azimuth): +1 = fully right of the listener */
  function azimuthSin(pos: { x: number; z: number }): number {
    const dx = pos.x - lis.x, dz = pos.z - lis.z;
    const d = Math.hypot(dx, dz);
    if (d < 1e-6) return 0;
    return (dx * Math.cos(lis.yaw) - dz * Math.sin(lis.yaw)) / d;
  }

  // ---------------------------------------------------------------- voice allocation
  function allocVoice(now: number, bus: AudioNode = worldBus): SpatialVoice {
    let free: SpatialVoice | null = null, oldest: SpatialVoice | null = null;
    for (const v of voices) {
      if (v.busyUntil <= now) { free = v; break; }
      if (!oldest || v.busyUntil < oldest.busyUntil) oldest = v;
    }
    if (!free) {
      if (voices.length < MAX_VOICES) { free = new SpatialVoice(ctx!, worldBus); voices.push(free); }
      else { free = oldest!; free.stop(now); }
    }
    free.setOut(bus);
    return free;
  }
  function allocHead(now: number): HeadVoice {
    let free: HeadVoice | null = null, oldest: HeadVoice | null = null;
    for (const h of heads) {
      if (h.busyUntil <= now) { free = h; break; }
      if (!oldest || h.busyUntil < oldest.busyUntil) oldest = h;
    }
    if (!free) {
      if (heads.length < MAX_HEAD) { free = new HeadVoice(ctx!); heads.push(free); }
      else { free = oldest!; free.stop(now); }
    }
    return free;
  }
  function activeCounts(now: number): { v: number; h: number } {
    let v = 0, h = 0;
    for (const x of voices) if (x.busyUntil > now) v++;
    for (const x of heads) if (x.busyUntil > now) h++;
    return { v, h };
  }

  function log(ev: SoundEvent, pr: Propagation, outDb: number, delay: number): void {
    lastSounds.push({ t: ev.time, kind: ev.kind, src: ev.source, db: Math.round(pr.perceivedLoudness * 10) / 10, outDb: Math.round(outDb * 10) / 10, occ: Math.round(pr.occlusion * 100) / 100, delayMs: Math.round(delay * 1000), room: pr.reverbRoomId, direct: pr.direct });
    if (lastSounds.length > 16) lastSounds.shift();
  }

  // ---------------------------------------------------------------- playback primitives
  interface SpatialOpts {
    near?: number; trimDb?: number; extraLP?: number; sendScale?: number; offsetDelay?: number;
    /** not played at all below this perceived dB */
    minDb?: number;
    /** extra level slope (dB per perceived dB around `ref`): steeper near/far contrast than the global mapping */
    expand?: { ref: number; k: number };
    /** 'hunter': the Auditor's own curve, presentation offset (by `kind`) and bus */
    cls?: 'hunter';
    kind?: string;
  }
  /** output gain of a world sound (by class) */
  function gainFor(perceived: number, o: { cls?: 'hunter'; kind?: string; trimDb?: number }): number {
    if (o.cls === 'hunter') return hunterOutputGain(perceived + (HUNTER_PRESENT_DB[o.kind ?? ''] ?? 0), range) * dbToLin(o.trimDb ?? 0);
    return outputGain(perceived, range) * dbToLin(o.trimDb ?? 0);
  }
  /**
   * The Auditor's reverb: the diffuse send is the room's, but a long corridor does not keep a constant diffuse field,
   * and a reverb-dominated far hunter cannot be placed by ear. Its send is lower and falls with the path.
   */
  function hunterSendDb(pathLength: number): number { return -7 - 0.3 * Math.max(0, pathLength - 4); }
  /** play one or more buffers as a world sound described by `ev`, through propagate(); false if not played */
  function playWorld(world: World, ev: SoundEvent, layers: Layer[], now: number, o: SpatialOpts = {}): boolean {
    const pr = propagate(world, ev, { x: lis.x, y: lis.y, z: lis.z }, -Infinity);
    if (o.minDb !== undefined && !(pr.perceivedLoudness >= o.minDb)) return false;
    const g = gainFor(pr.perceivedLoudness, o) * dbToLin(o.expand ? o.expand.k * (pr.perceivedLoudness - o.expand.ref) : 0);
    const delay = propagationDelay(pr.pathLength) + (o.offsetDelay ?? 0);
    log(ev, pr, linToDb(g), delay);
    if (g <= 0.0003) return false;
    const when = now + delay;
    const v = allocVoice(now, o.cls === 'hunter' ? hunterBus : worldBus);
    const near = o.near ?? 0;
    setNow(v.dry.gain, g, now);
    setNow(v.shelf.gain, 9 * near, now);
    setNow(v.lp.frequency, Math.min(o.extraLP ?? 20000, occlusionCutoff(pr.occlusion, pr.pathLength, pr.closedDoors)), now);
    setNow(v.hp.frequency, occlusionHighpass(pr.occlusion, pr.closedDoors), now);
    setNow(v.widen.pan, clamp(azimuthSin(pr.apparentPos) * 0.6 * near, -0.8, 0.8), now);
    setPannerPos(v.panner, pr.apparentPos, now, 0);
    const sendDb = reverbSendDb(ev, pr);
    const slot = Number.isFinite(sendDb) ? slotFor(pr.reverbRoomId, now) : null;
    if (slot) {
      v.route(slot.roomId, slot.input);
      const sendG = o.cls === 'hunter' ? gainFor(sendDb, o) * dbToLin(hunterSendDb(pr.pathLength)) : outputGain(sendDb, range) * dbToLin(o.trimDb ?? 0);
      setNow(v.send.gain, sendG * (o.sendScale ?? 1) * (1 - 0.7 * near), now);
      if (slot.roomId !== listenerRoom) {
        setPannerPos(slot.rpan, pr.apparentPos, when, 0.05);
        glide(slot.rlp.frequency, occlusionCutoff(pr.occlusion * 0.8, 0, pr.closedDoors), when, 0.05);
      }
    } else { v.route(null, null); }
    v.play(layers, when);
    const n = activeCounts(now).v; if (n > peakVoices) peakVoices = n;
    return true;
  }

  /** head-locked sound (the player's own body / gun) */
  function playHead(bus: AudioNode, buf: AudioBuffer, gain: number, now: number, o: { pan?: number; rate?: number; sendRoom?: string | null; sendGain?: number; at?: number } = {}): void {
    if (gain <= 0.0002) return;
    const h = allocHead(now);
    h.setBus(bus);
    setNow(h.gain.gain, gain, now);
    setNow(h.pan.pan, clamp(o.pan ?? 0, -1, 1), now);
    const slot = o.sendRoom && o.sendGain ? slotFor(o.sendRoom, now) : null;
    if (slot) { h.route(slot.roomId, slot.input); setNow(h.send.gain, (o.sendGain ?? 0) / Math.max(gain, 1e-6), now); }
    else { h.route(null, null); setNow(h.send.gain, 0, now); }
    h.play(buf, o.at ?? now, o.rate ?? 1);
  }

  function synth(kind: string, pos: Vec3, loudness: number, source: SoundEvent['source'], sourceId: string, world: World): SoundEvent {
    const room = roomAt(world.level, { x: pos.x, z: pos.z });
    return { id: -1, kind: kind as SoundEvent['kind'], pos, loudness, time: world.time, source, sourceId, roomId: room ? room.id : null };
  }

  // ---------------------------------------------------------------- event handlers
  function hunterById(world: World, id: string): HunterState | undefined { return world.hunters.find((h) => h.id === id); }

  function hunterGait(world: World, id: string): 'creep' | 'walk' | 'pound' {
    const h = hunterById(world, id);
    if (!h) return 'walk';
    const sp = (h as HunterState & { moveSpeed?: number }).moveSpeed ?? Math.hypot(h.vel.x, h.vel.z);
    if (h.mode === 'charge' || h.mode === 'attack' || sp > 3.2) return 'pound';
    if (h.mode === 'stalk' || sp < 1.0) return 'creep';
    return 'walk';
  }

  function nearness(pos: { x: number; z: number }): number {
    return 1 - smoothstep(0.9, 2.3, Math.hypot(pos.x - lis.x, pos.z - lis.z));
  }

  function onSound(world: World, ev: SoundEvent, now: number): void {
    const b = bank!;
    const kind = ev.kind as string;
    const mat = ev.material ?? (ev.roomId ? rooms.get(ev.roomId)?.shape.floor : undefined) ?? 'concrete';
    const isPlayer = ev.source === 'player';

    if (isPlayer && kind === 'gunshot') { playerGunshot(world, ev, now); return; }
    if (isPlayer && (kind === 'dry-fire' || kind.startsWith('reload-'))) {
      const pr = propagate(world, ev, { x: lis.x, y: lis.y, z: lis.z }, -Infinity);
      const g = outputGain(pr.perceivedLoudness, range) * dbToLin(TRIM_DB[kind] ?? 0);
      log(ev, pr, linToDb(g), 0);
      playHead(gunBus, b.pick(b.has(kind) ? kind : 'generic'), g * 1.4, now, { pan: 0.12, sendRoom: listenerRoom, sendGain: outputGain(reverbSendDb(ev, pr), range) });
      return;
    }
    if (isPlayer && (kind.startsWith('footstep-') || kind === 'land')) {
      if (!layersOn.body) return;
      const mode = kind === 'land' ? 'run' : kind.slice('footstep-'.length);
      const name = `step-${mode === 'run' || mode === 'walk' || mode === 'crouch' ? mode : 'walk'}-${mat}`;
      const pr = propagate(world, ev, { x: lis.x, y: lis.y, z: lis.z }, -Infinity);
      const g = outputGain(pr.perceivedLoudness, range);
      log(ev, pr, linToDb(g), 0);
      const side = rand.next() < 0.5 ? -1 : 1;
      // your own steps carry the size of the room: their echo rises with the room's volume (navigation by ear)
      const lr = listenerRoom ? rooms.get(listenerRoom) : undefined;
      const echoDb = lr ? 6 * clamp(Math.log10(Math.max(1, lr.ac.volume) / 60) / 1.6, 0, 1) : 0;
      playHead(bodyBus, b.pick(b.has(name) ? name : 'generic'), g, now, { pan: side * 0.08, rate: rand.range(0.96, 1.04), sendRoom: listenerRoom, sendGain: outputGain(reverbSendDb(ev, pr), range) * dbToLin(echoDb) });
      // clothing moves with the body
      playHead(bodyBus, b.pick('rustle'), g * dbToLin((TRIM_DB['rustle'] ?? -14) + (mode === 'crouch' ? 6 : 0)), now, { pan: rand.range(-0.3, 0.3), at: now + rand.range(0.0, 0.08), rate: rand.range(0.9, 1.1) });
      return;
    }
    if (isPlayer && kind === 'body-fall') {
      const pr = propagate(world, ev, { x: lis.x, y: lis.y, z: lis.z }, -Infinity);
      playHead(bodyBus, b.pick('body-fall'), outputGain(pr.perceivedLoudness, range), now, { sendRoom: listenerRoom, sendGain: outputGain(reverbSendDb(ev, pr), range) });
      return;
    }

    let name: string;
    let opts: SpatialOpts = {};
    switch (kind) {
      case 'hunter-step': name = `hstep-${hunterGait(world, ev.sourceId)}-${mat}`; opts = { near: nearness(ev.pos), cls: 'hunter', kind }; break;
      case 'hunter-click': case 'hunter-breath': name = kind; opts = { near: nearness(ev.pos), cls: 'hunter', kind }; break;
      // the strike carries its own sub: the near-field bass shelf would only push its peak past the gunshot's
      case 'hunter-strike': name = kind; opts = { near: 0.2 * nearness(ev.pos), cls: 'hunter', kind }; break;
      case 'hunter-shriek': name = kind; opts = { near: nearness(ev.pos), cls: 'hunter', kind }; beginCharge(now); break;
      case 'lift-machinery': {
        const eta = world.lift.eta, tt = Math.max(1, world.level.def.lift.travelTime);
        name = 'lift-accent'; opts = { trimDb: -26 * clamp(eta / tt, 0, 1), extraLP: 500 + 6000 * (1 - clamp(eta / tt, 0, 1)) };
        break;
      }
      case 'gunshot': name = 'gun-crack'; break;
      default:
        name = b.has(kind) ? kind : kind.startsWith('footstep') ? `step-walk-${mat}` : 'generic';
    }
    const layers: Layer[] = [{ buf: b.pick(name), rate: kind.startsWith('hunter') ? rand.range(0.97, 1.03) : rand.range(0.98, 1.02) }];
    if (kind === 'gunshot') layers.push({ buf: b.pick('gun-body'), gain: 0.9 });
    playWorld(world, ev, layers, now, opts);
  }

  /**
   * The player's own gunshot layers. Shared by the real shot and playTestSound (the pre-play volume check), so the
   * check is the same buffers, at the same level, through the same bus and master chain.
   * `g` = output gain of the perceived level at the shooter's ears; `send` = reverb send gain into `roomId`.
   */
  function ownGunshotLayers(bus: AudioNode, g: number, send: number, roomId: string | null, now: number): void {
    const b = bank!;
    const room = roomId ? rooms.get(roomId) : undefined;
    // smaller harder rooms: more crack; big rooms: more body
    const small = room ? 1 - smoothstep(150, 1500, room.ac.volume) : 0.5;
    playHead(bus, b.pick('gun-crack'), g * dbToLin(-1 + 2 * small), now, { sendRoom: roomId, sendGain: send });
    playHead(bus, b.pick('gun-body'), g * dbToLin(-2 - 1.5 * small), now, { pan: rand.range(-0.05, 0.05) });
    playHead(bus, b.pick('gun-mech'), g * dbToLin(TRIM_DB['gun-mech'] ?? -15), now, { pan: 0.3, at: now + 0.002 });
  }

  function playerGunshot(world: World, ev: SoundEvent, now: number): void {
    const b = bank!;
    const pr = propagate(world, ev, { x: lis.x, y: lis.y, z: lis.z }, -Infinity);
    const g = outputGain(pr.perceivedLoudness, range);
    log(ev, pr, linToDb(g), 0);
    ownGunshotLayers(gunBus, g, outputGain(reverbSendDb(ev, pr), range), listenerRoom, now);
    earFatigue(now);
    // the spent casing lands to the right, ~0.5 s later
    const p = world.player;
    const rx = Math.cos(p.yaw), rz = -Math.sin(p.yaw);
    const fx = -Math.sin(p.yaw), fz = -Math.cos(p.yaw);
    const cpos = { x: p.pos.x + rx * rand.range(0.6, 1.1) + fx * rand.range(-0.2, 0.4), y: 0, z: p.pos.z + rz * rand.range(0.6, 1.1) + fz * rand.range(-0.2, 0.4) };
    const cev = synth('casing', cpos, 50, 'player', 'player', world);
    const floor = (cev.roomId ? rooms.get(cev.roomId)?.shape.floor : undefined) ?? 'concrete';
    playWorld(world, cev, [{ buf: b.pick(`casing-${floor}`), rate: rand.range(0.95, 1.05) }], now, { offsetDelay: rand.range(0.42, 0.6) });
  }

  /**
   * Firing costs hearing, briefly: the world ducks ~8 dB (a little more under rapid fire, never past 11) and loses its
   * top for under half a second, then the faint ring. The Auditor's bus ducks about half as much and keeps more top:
   * a player who fires every few seconds must still be able to track it.
   */
  function earFatigue(now: number): void {
    const since = now - fatigueAt;
    fatigue = Math.min(1.4, fatigue * Math.exp(-since / 0.8) + 1);
    fatigueAt = now;
    const f = fatigue;
    const t = now + 0.015; // after the transient
    const duck = (g: GainNode, db: number): void => { holdNow(g.gain, t); g.gain.linearRampToValueAtTime(dbToLin(db), t + 0.02); g.gain.setValueAtTime(dbToLin(db), t + 0.12); g.gain.setTargetAtTime(1, t + 0.12, 0.09); };
    duck(worldDuck, -8 * f);
    duck(hunterDuck, -4 * f);
    duck(bodyDuck, -6 * f);
    const dull = (fl: BiquadFilterNode, hz: number): void => { holdNow(fl.frequency, t); fl.frequency.exponentialRampToValueAtTime(hz, t + 0.02); fl.frequency.setTargetAtTime(20000, t + 0.1, 0.1); };
    dull(worldLP, 2600 / f);
    dull(hunterLP, 6000 / f);
    holdNow(reverbDuck.gain, t + 0.04); reverbDuck.gain.linearRampToValueAtTime(dbToLin(-4 * f), t + 0.1); reverbDuck.gain.setTargetAtTime(1, t + 0.15, 0.12);
    tinOsc.frequency.setValueAtTime(rand.range(6600, 7800), t);
    hold(tinGain.gain, t); tinGain.gain.setTargetAtTime(0.0035 * f, t + 0.05, 0.06); tinGain.gain.setTargetAtTime(0, t + 0.45, 0.5);
  }

  function beginCharge(now: number): void {
    chargeUntil = now + 1.35; // the shriek; then the near-silence
    chargeDrop = false;
  }

  function onEvent(world: World, e: SimEvent, now: number): void {
    const b = bank!;
    switch (e.type) {
      case 'sound': onSound(world, e.sound, now); break;
      case 'shot': {
        const s = e.shot;
        if (!s.hitPoint || s.hitKind === 'hunter' || s.hitKind === 'none') break;
        const dist = Math.hypot(s.hitPoint.x - s.origin.x, s.hitPoint.y - s.origin.y, s.hitPoint.z - s.origin.z);
        const ev = synth('ricochet', s.hitPoint, 84, 'player', 'player', world);
        playWorld(world, ev, [{ buf: b.pick('ricochet'), rate: rand.range(0.9, 1.1) }], now, { offsetDelay: dist / 360 });
        break;
      }
      case 'hunter-hit': {
        const ev = synth('flesh-hit', e.point, 92, 'hunter', e.hunterId, world);
        playWorld(world, ev, [{ buf: b.pick('flesh-hit') }], now, { near: nearness(e.point), cls: 'hunter', kind: 'flesh-hit' });
        break;
      }
      case 'hunter-stagger': case 'hunter-attack-windup': {
        const h = hunterById(world, e.hunterId);
        if (!h) break;
        const name = e.type === 'hunter-stagger' ? 'hunter-stagger' : 'hunter-windup';
        const ev = synth(name, { x: h.pos.x, y: h.height - 0.2, z: h.pos.z }, e.type === 'hunter-stagger' ? 98 : 80, 'hunter', h.id, world);
        playWorld(world, ev, [{ buf: b.pick(name) }], now, { near: (name === 'hunter-windup' ? 0.4 : 1) * nearness(h.pos), cls: 'hunter', kind: name });
        if (e.type === 'hunter-stagger') { chargeUntil = -1; chargeDrop = false; }
        break;
      }
      case 'hunter-mode': {
        const tr = tracks.get(e.hunterId);
        if (tr) tr.mode = e.to;
        if (e.to === 'charge' && chargeUntil < now) chargeUntil = now + 0.2;
        if (e.from === 'charge' || e.from === 'attack') { if (e.to !== 'attack') { chargeUntil = -1; chargeDrop = false; } }
        break;
      }
      case 'hunter-cue': {
        const tr = tracks.get(e.hunterId);
        if (tr) {
          presenceCue(tr.gate, e.cue);
          if (!tr.gate.on && tr.gateOn) gatePresence(tr, false, now);
        }
        if (e.cue === 'listening-stop' || e.cue === 'stalk-freeze') listeningUntil = now + 1.5;
        if (e.cue === 'listening-resume' || e.cue === 'stalk-creep') listeningUntil = -1;
        break;
      }
      case 'reload':
        if (e.stage === 'start' && layersOn.body) playHead(bodyBus, b.pick('rustle'), dbToLin(-50), now, { pan: 0.2 });
        break;
      case 'player-death': death(now); break;
      case 'win': win(now); break;
      default: {
        const t = (e as { type: string }).type;
        if (typeof t === 'string' && t.includes('listen')) listeningUntil = now + 1.5;
      }
    }
  }

  function death(now: number): void {
    if (ended) return;
    ended = 'dead';
    const tc = now + 0.14; // let the strike land, then nothing
    hold(cut.gain, tc); cut.gain.linearRampToValueAtTime(0, tc + 0.008);
    for (const s of sustained.values()) s.stop(tc + 0.01, 0.01);
    sustained.clear();
    for (const tr of tracks.values()) { tr.presence?.stop(tc + 0.01, 0.01); tr.detail?.stop(tc + 0.01, 0.01); }
    tracks.clear();
    hold(tinGain.gain, tc); tinGain.gain.linearRampToValueAtTime(0, tc + 0.01);
    silenceNav(tc);
    const h = allocHead(now); h.setBus(stingBus); h.route(null, null);
    setNow(h.gain.gain, dbToLin(-9), now); setNow(h.pan.pan, 0, now);
    h.play(bank!.pick('sting-death'), tc + 0.9);
  }
  function win(now: number): void {
    if (ended) return;
    ended = 'won';
    hold(cut.gain, now); cut.gain.linearRampToValueAtTime(0, now + 3);
    silenceNav(now);
    for (const s of sustained.values()) s.stop(now + 2.5, 0.5);
    sustained.clear();
    const h = allocHead(now); h.setBus(stingBus); h.route(null, null);
    setNow(h.gain.gain, dbToLin(-13), now); setNow(h.pan.pan, 0, now);
    h.play(bank!.pick('sting-win'), now + 0.4);
  }

  // ---------------------------------------------------------------- sustained sources
  function upsertSustained(key: string, bufName: string, world: World, ev: SoundEvent, now: number, extraLP = 20000, near = 0, trimDb = 0): void {
    let s = sustained.get(key);
    if (!s) { s = new Sustained(ctx!, bank!.pick(bufName), worldBus, rand.range(0, 4)); sustained.set(key, s); }
    driveSustained(s, world, ev, now, extraLP, near, trimDb);
  }
  function driveSustained(s: Sustained, world: World, ev: SoundEvent, now: number, extraLP: number, near: number, trimDb: number): void {
    const pr = propagate(world, ev, { x: lis.x, y: lis.y, z: lis.z }, -Infinity);
    const g = outputGain(pr.perceivedLoudness, range) * dbToLin(trimDb);
    const tau = 0.12;
    glide(s.dry.gain, g, now, tau);
    glide(s.lp.frequency, Math.min(extraLP, occlusionCutoff(pr.occlusion, pr.pathLength, pr.closedDoors)), now, tau);
    glide(s.hp.frequency, occlusionHighpass(pr.occlusion, pr.closedDoors), now, tau);
    glide(s.shelf.gain, 9 * near, now, tau);
    glide(s.widen.pan, clamp(azimuthSin(pr.apparentPos) * 0.6 * near, -0.8, 0.8), now, tau);
    setPannerPos(s.panner, pr.apparentPos, now, 0.08);
    const sendDb = reverbSendDb(ev, pr);
    const slot = Number.isFinite(sendDb) ? slotFor(pr.reverbRoomId, now) : null;
    if (slot) { s.route(slot.roomId, slot.input); glide(s.send.gain, outputGain(sendDb, range) * dbToLin(trimDb) * (1 - 0.7 * near), now, tau); }
    else { s.route(null, null); glide(s.send.gain, 0, now, tau); }
  }

  /**
   * Wayfinding by ear: each UNTHROWN relay arcs with a slow electrical tick (its own pitch), and once all three are
   * thrown the lift panel chimes softly until the lift is called. Synthesised events through propagate() (occluded,
   * heard through doorways, silent beyond ~15 m of path); never part of the sim, so the hunter does not hear them.
   */
  function updateBeacons(world: World, now: number): void {
    if (!layersOn.beacons || !bank || world.phase !== 'playing') return;
    const def = world.level.def;
    const fire = (key: string, period: number, phase: number, play: () => void): void => {
      let due = nextBeacon.get(key);
      if (due === undefined) { due = now + phase; nextBeacon.set(key, due); }
      if (now < due) return;
      play();
      // never bunch up after a stall (tab hidden, slow frame): next tick is one period from now
      nextBeacon.set(key, Math.max(due + period, now + period * 0.5) + rand.range(-0.06, 0.06));
    };
    let unthrown = 0;
    for (let i = 0; i < def.relays.length; i++) {
      const rd = def.relays[i]!, st = world.relays.find((r) => r.id === rd.id);
      const key = 'beacon:' + rd.id;
      if (!st || st.thrown) { nextBeacon.delete(key); continue; }
      unthrown++;
      const rate = BEACON.relayRates[i % BEACON.relayRates.length]!;
      // a little in front of the panel, at panel height
      const pos = { x: rd.pos.x - Math.sin(rd.facingYaw) * 0.15, y: 1.4, z: rd.pos.z - Math.cos(rd.facingYaw) * 0.15 };
      fire(key, BEACON.relayPeriod * (0.96 + 0.04 * i), 0.3 + 0.45 * i, () => {
        if (playWorld(world, synth('relay-beacon', pos, BEACON.relayDb, 'world', rd.id, world), [{ buf: bank!.pick('relay-beacon'), rate: rate * rand.range(0.99, 1.01) }], now, { minDb: BEACON.floorDb, expand: BEACON.expand, trimDb: TRIM_DB['relay-beacon'] ?? 0 })) beaconCount++;
      });
    }
    if (unthrown === 0 && def.relays.length > 0 && world.lift.phase === 'ready') {
      const pp = def.lift.panelPos;
      fire('beacon:lift', BEACON.chimePeriod, 0.8, () => {
        if (playWorld(world, synth('lift-chime', { x: pp.x, y: 1.5, z: pp.z }, BEACON.chimeDb, 'world', 'lift', world), [{ buf: bank!.pick('lift-chime') }], now, { minDb: BEACON.floorDb, expand: BEACON.expand, trimDb: TRIM_DB['lift-chime'] ?? 0 })) beaconCount++;
      });
    } else nextBeacon.delete('beacon:lift');
  }

  function updateSustained(world: World, now: number): void {
    // relay hum (50 Hz mains, 100 Hz transformer) while thrown
    const def = world.level.def;
    for (let i = 0; i < world.relays.length; i++) {
      const r = world.relays[i]!, rd = def.relays.find((d) => d.id === r.id);
      const key = 'relay:' + r.id;
      if (r.thrown && rd) {
        if (world.time - r.thrownAt < 0.3) continue; // after the clunk
        upsertSustained(key, 'relay-hum', world, synth('relay-hum', { x: rd.pos.x, y: 1.4, z: rd.pos.z }, 63, 'world', r.id, world), now);
      } else if (sustained.has(key)) { sustained.get(key)!.stop(now); sustained.delete(key); }
    }
    // lift machinery: distant-then-arriving
    if (world.lift.phase === 'moving') {
      const car = rooms.get(def.lift.carRoomId);
      const k = clamp(world.lift.eta / Math.max(1, def.lift.travelTime), 0, 1);
      if (car) upsertSustained('lift', 'lift-loop', world, synth('lift-machinery', { x: car.center.x, y: 2.4 + 20 * k, z: car.center.z }, 86 - 30 * k, 'world', 'lift', world), now, 350 + 7000 * (1 - k) * (1 - k));
    } else if (sustained.has('lift')) { sustained.get('lift')!.stop(now, 0.6); sustained.delete('lift'); }
  }

  // ---------------------------------------------------------------- the Auditor (presence, crackles, absence)
  /** fade the presence in / out (the one rule: silent while it listens) */
  function gatePresence(tr: HunterTrack, on: boolean, now: number): void {
    tr.gateOn = on;
    for (const s of [tr.presence, tr.detail]) {
      if (!s) continue;
      holdNow(s.gate.gain, now);
      if (on) s.gate.gain.setTargetAtTime(1, now, 0.12);
      else {
        s.gate.gain.linearRampToValueAtTime(0, now + PRESENCE_FADE_S);
        // the room's share goes first, so no reverb tail hangs on after the silence
        holdNow(s.send.gain, now); s.send.gain.linearRampToValueAtTime(0, now + 0.12);
      }
    }
  }

  /**
   * The constant presence: two loops at the hunter's head (body: the low wet throat; detail: wet, close), run through
   * propagate() like any world sound (occluded, round doorways, room reverb), on the Auditor's bus. Level, brightness
   * and detail rise as the path shortens (mapping.ts presence*). Presentation only: never a sim sound.
   */
  function drivePresence(tr: HunterTrack, h: HunterState, world: World, probe: SoundEvent, now: number): void {
    const c = ctx!;
    if (!tr.presence) { tr.presence = new Sustained(c, bank!.pick('hunter-presence'), hunterBus, rand.range(0, 12)); tr.presence.gate.gain.value = 0; }
    if (!tr.detail) { tr.detail = new Sustained(c, bank!.pick('hunter-presence-detail'), hunterBus, rand.range(0, 9)); tr.detail.gate.gain.value = 0; }
    const ev = { ...probe, loudness: PRESENCE.db + (h.mode === 'charge' ? 6 : 0) };
    const pr = propagate(world, ev, { x: lis.x, y: lis.y, z: lis.z }, -Infinity);
    const db = Number.isFinite(pr.perceivedLoudness) && pr.perceivedLoudness > 10 ? presenceOutputDb(pr.perceivedLoudness, range) : -200;
    tr.presenceDb = db;
    const near = nearness(h.pos);
    const tau = 0.15;
    const lpOcc = occlusionCutoff(pr.occlusion, pr.pathLength, pr.closedDoors);
    const sendDb = reverbSendDb(ev, pr);
    const slot = Number.isFinite(sendDb) ? slotFor(pr.reverbRoomId, now) : null;
    const detailK = presenceDetail(pr.pathLength);
    const layers: Array<[Sustained, number, number]> = [[tr.presence, dbToLin(db), Math.min(lpOcc, presenceCutoff(pr.pathLength))], [tr.detail, dbToLin(db - 4) * detailK, lpOcc]];
    for (const [s, g, lp] of layers) {
      glide(s.dry.gain, g, now, tau);
      glide(s.lp.frequency, lp, now, tau);
      glide(s.hp.frequency, occlusionHighpass(pr.occlusion, pr.closedDoors), now, tau);
      glide(s.shelf.gain, 9 * near, now, tau);
      glide(s.widen.pan, clamp(azimuthSin(pr.apparentPos) * 0.6 * near, -0.8, 0.8), now, tau);
      setPannerPos(s.panner, pr.apparentPos, now, 0.08);
      if (slot) { s.route(slot.roomId, slot.input); glide(s.send.gain, tr.gateOn ? g * dbToLin(hunterSendDb(pr.pathLength) + clamp(sendDb - pr.perceivedLoudness, -30, 0)) * (1 - 0.7 * near) : 0, now, tau); }
      else { s.route(null, null); glide(s.send.gain, 0, now, tau); }
    }
  }

  function updateHunters(world: World, now: number, dt: number, doSustain: boolean): void {
    anyListening = false;
    if (doSustain) hunterDist = null;
    let bestThreat = 0;
    for (const h of world.hunters) {
      let tr = tracks.get(h.id);
      if (!tr) { tr = { id: h.id, presence: null, detail: null, gate: newPresenceGate(), gateOn: false, presenceDb: -200, lastPos: { ...h.pos }, speed: 0, still: 0, listening: false, mode: h.mode, nextCrackle: now + 1, dist: 99 }; tracks.set(h.id, tr); }
      const ext = h as HunterState & { moveSpeed?: number; posture?: string };
      const sp = typeof ext.moveSpeed === 'number' ? ext.moveSpeed : Math.hypot(h.vel.x, h.vel.z);
      tr.speed = sp; tr.mode = h.mode;
      tr.still = sp < 0.15 ? tr.still + dt : 0;
      const alertMode = h.mode === 'investigate' || h.mode === 'stalk' || h.mode === 'search';
      tr.listening = (ext.posture === 'listening') || (alertMode && tr.still > 0.35) || listeningUntil > now;
      if (tr.listening) anyListening = true;
      // the one rule, evaluated every frame so the fade starts at once
      const want = layersOn.presence && world.phase === 'playing' && stepPresence(tr.gate, ext, dt) && !chargeDrop;
      if (tr.presence && want !== tr.gateOn) gatePresence(tr, want, now);
      if (!doSustain) continue;
      const head = { x: h.pos.x, y: h.height - 0.3, z: h.pos.z };
      const probe = synth('hunter-breath', head, 40, 'hunter', h.id, world);
      const pr = propagate(world, probe, { x: lis.x, y: lis.y, z: lis.z }, -Infinity);
      tr.dist = pr.pathLength;
      hunterDist = hunterDist === null ? pr.pathLength : Math.min(hunterDist, pr.pathLength);
      const prox = 1 - smoothstep(3, 24, pr.pathLength);
      const t = clamp((MODE_THREAT[h.mode] ?? 0.3) * 0.6 + prox * 0.55, 0, 1);
      if (t > bestThreat) bestThreat = t;
      if (h.mode === 'stalk') stalkness = Math.min(1, stalkness + 0.25); else stalkness *= 0.9;
      if (layersOn.presence && h.mode !== 'dormant' && world.phase === 'playing') {
        const fresh = !tr.presence;
        drivePresence(tr, h, world, probe, now);
        if (fresh && want) gatePresence(tr, true, now);
      }
      // weight: joints and skin as it moves (louder and more often the faster it goes), heard to ~20 m of path
      if (layersOn.presence && tr.dist < 20 && sp > 0.2 && tr.gateOn && now > tr.nextCrackle && world.phase === 'playing') {
        const k = rand.next() < 0.55 ? 'hunter-joint' : 'hunter-skin';
        const ev = synth(k, { x: h.pos.x, y: rand.range(0.8, 2.0), z: h.pos.z }, (k === 'hunter-joint' ? 46 : 42) + 4 * clamp(sp - 1.3, -1, 2), 'hunter', h.id, world);
        playWorld(world, ev, [{ buf: bank!.pick(k), rate: rand.range(0.9, 1.1) }], now, { near: nearness(h.pos), cls: 'hunter', kind: k });
        tr.nextCrackle = now + rand.range(0.5, 1.8) / clamp(sp / 1.3, 0.5, 2.5);
      }
    }
    if (doSustain) {
      const up = bestThreat > threat;
      threat += (bestThreat - threat) * (1 - Math.exp(-(1 / SUSTAIN_HZ) / (up ? 2.0 : 5.0)));
    }
  }

  // ---------------------------------------------------------------- the player's body
  function updateBody(world: World, now: number, dt: number): void {
    if (!layersOn.body || !bank) return;
    const p = world.player;
    const speed = Math.hypot(p.vel.x, p.vel.z);
    const exTarget = p.mode === 'run' ? 1 : clamp((1 - p.stamina) * 0.9, 0, 1);
    exertion += (exTarget - exertion) * (1 - Math.exp(-dt / (exTarget > exertion ? 1.5 : 4)));
    const fear = threat;
    const arousal = Math.max(exertion, fear * 0.85);
    const ane = anechoic;
    // holding breath when crouched and still
    stillFor = speed < 0.05 ? stillFor + dt : 0;
    // crouched and still -> hold your breath; and everyone holds their breath when it shrieks
    const wantHold = (p.crouching && stillFor > 0.5) || chargeDrop;
    if (wantHold && !holding) { holding = true; holdStart = now; }
    const held = now - holdStart;
    const maxHold = 7 + 5 * (1 - arousal);
    if (holding && (!wantHold || held > maxHold)) {
      holding = false;
      if (held > 1.5) {
        // the release: shaky, a little loud, and then you are short of air
        playHead(bodyBus, bank.pick('breath-out-shaky'), outputGain(34 + 6 * clamp(held / maxHold, 0, 1) + 10 * ane, range) * dbToLin(TRIM_DB['breath-out-shaky'] ?? -5), now);
        breathDebt = clamp(held / maxHold, 0.3, 1);
        nextBreath = now + 1.4;
        breathIn = true;
      }
      if (wantHold) { holding = true; holdStart = now + 3; } // must breathe before holding again
    }
    breathDebt *= Math.exp(-dt / 8);
    if (!holding && now >= nextBreath) {
      const ar = Math.max(arousal, breathDebt);
      const period = 4.6 - 3.3 * ar;
      const hard = ar > 0.55;
      const name = breathIn ? (hard ? 'breath-in-hard' : 'breath-in') : (hard ? 'breath-out-hard' : 'breath-out');
      const db = 26 + 18 * ar + 11 * ane;
      playHead(bodyBus, bank.pick(name), outputGain(db, range) * dbToLin(TRIM_DB[name] ?? -6), now, { pan: rand.range(-0.04, 0.04), rate: rand.range(0.94, 1.06) * (hard ? 1.05 : 1) });
      nextBreath = now + (breathIn ? period * 0.42 : period * 0.58) * rand.range(0.9, 1.12);
      breathIn = !breathIn;
    }
    // heartbeat: almost subliminal, rising with threat
    if (now >= nextBeat) {
      const bpm = clamp(60 + 75 * fear + 35 * exertion + (holding ? 8 : 0), 55, 155);
      const db = 18 + 22 * Math.max(fear, exertion * 0.6) + 14 * ane;
      const g = outputGain(db, range);
      playHead(bodyBus, bank.pick('heart-lub'), g, now);
      playHead(bodyBus, bank.pick('heart-dub'), g * dbToLin(TRIM_DB['heart-dub'] ?? -4), now, { at: now + clamp(0.36 - 0.0012 * (bpm - 60), 0.22, 0.36) });
      if (ane > 0.05) { // blood rush pulses with the heart in the dead room
        hold(rushGain.gain, now); rushGain.gain.setTargetAtTime(dbToLin(-50) * ane, now, 0.03); rushGain.gain.setTargetAtTime(dbToLin(-60) * ane, now + 0.12, 0.25);
      }
      nextBeat = now + 60 / bpm;
    }
  }

  // ---------------------------------------------------------------- ambience
  function buildEmitters(world: World): void {
    const r = new Rand(world.seed ^ 0x5eed);
    emitters = [];
    const wet = new Set(['flooded_hall', 'pump_control', 'lower_corridor']);
    for (const rm of world.level.def.rooms) {
      const { x0, z0, x1, z1 } = rm.rect;
      const at = (): Vec3 => ({ x: r.range(x0 + 0.5, x1 - 0.5), y: r.range(0.3, rm.ceiling - 0.2), z: r.range(z0 + 0.5, z1 - 0.5) });
      if (rm.acoustics.damping >= 0.95) continue; // nothing drips in the dead room
      if (rm.kind === 'flooded' || rm.acoustics.floor === 'water') for (let i = 0; i < 6; i++) emitters.push({ kind: 'amb-drip', pos: at(), roomId: rm.id, rate: r.range(0.25, 0.7), loud: r.range(40, 48) });
      else if (wet.has(rm.id)) for (let i = 0; i < 2; i++) emitters.push({ kind: 'amb-drip', pos: at(), roomId: rm.id, rate: r.range(0.08, 0.2), loud: 40 });
      else if (r.next() < 0.3) emitters.push({ kind: 'amb-drip', pos: at(), roomId: rm.id, rate: r.range(0.02, 0.05), loud: 38 });
      if (['utility', 'corridor', 'machine-hall', 'server'].includes(rm.kind) && r.next() < 0.7) emitters.push({ kind: 'amb-tick', pos: { ...at(), y: rm.ceiling - 0.3 }, roomId: rm.id, rate: r.range(0.01, 0.03), loud: 46 });
    }
  }

  const ROOM_TONE: Record<string, { air: number; airLP: number; rumble: number; rumbleLP: number; fan: number }> = {
    corridor: { air: -60, airLP: 900, rumble: -52, rumbleLP: 110, fan: -120 },
    utility: { air: -57, airLP: 1600, rumble: -47, rumbleLP: 190, fan: -120 },
    'machine-hall': { air: -60, airLP: 600, rumble: -45, rumbleLP: 85, fan: -120 },
    server: { air: -58, airLP: 3000, rumble: -56, rumbleLP: 120, fan: -50 },
    flooded: { air: -55, airLP: 2600, rumble: -52, rumbleLP: 140, fan: -120 },
    lift: { air: -62, airLP: 800, rumble: -50, rumbleLP: 140, fan: -120 },
    stairwell: { air: -58, airLP: 1200, rumble: -50, rumbleLP: 90, fan: -120 },
    anechoic: { air: -120, airLP: 200, rumble: -120, rumbleLP: 60, fan: -120 },
    default: { air: -61, airLP: 1200, rumble: -57, rumbleLP: 100, fan: -120 },
  };
  function applyRoomTone(now: number): void {
    if (!layersOn.ambience || !airGain) return;
    const kind = listenerRoom ? rooms.get(listenerRoom)?.kind ?? 'default' : 'default';
    const t = ROOM_TONE[kind] ?? ROOM_TONE['default']!;
    const tau = 0.6;
    glide(airGain.gain, dbToLin(t.air), now, tau); glide(airLP.frequency, t.airLP, now, tau);
    glide(rumbleGain.gain, dbToLin(t.rumble), now, tau); glide(rumbleLP.frequency, t.rumbleLP, now, tau);
    glide(fanGain.gain, dbToLin(t.fan), now, tau);
  }

  function updateAmbience(world: World, now: number, dt: number): void {
    if (!layersOn.ambience || !bank) return;
    for (const em of emitters) {
      if (rand.next() >= em.rate * dt) continue;
      if (Math.hypot(em.pos.x - lis.x, em.pos.z - lis.z) > 40) continue;
      playWorld(world, synth(em.kind, em.pos, em.loud, 'world', 'amb', world), [{ buf: bank.pick(em.kind), rate: rand.range(0.92, 1.08) }], now, { trimDb: TRIM_DB[em.kind] ?? 0 });
    }
    const roomsArr = [...rooms.values()].filter((r) => !r.ac.anechoic);
    const far = (min: number, max: number): RoomInfo | null => {
      const c = roomsArr.filter((r) => { const d = Math.hypot(r.center.x - lis.x, r.center.z - lis.z); return d >= min && d <= max; });
      return c.length ? c[Math.floor(rand.next() * c.length)]! : null;
    };
    if (now >= nextGroan) {
      nextGroan = now + rand.range(25, 70);
      const rm = far(12, 45);
      if (rm) playWorld(world, synth('amb-groan', { ...rm.center, y: rm.shape.h - 0.2 }, 80, 'world', 'amb', world), [{ buf: bank.pick('amb-groan'), rate: rand.range(0.8, 1.1) }], now);
    }
    if (now >= nextAmbiguous) {
      nextAmbiguous = now + rand.range(70, 160);
      const rm = far(9, 28);
      const k = rand.next() < 0.6 ? 'amb-tock' : 'amb-slap';
      if (rm) playWorld(world, synth(k, { x: rm.center.x + rand.range(-1, 1), y: k === 'amb-tock' ? 2.1 : 0.1, z: rm.center.z + rand.range(-1, 1) }, k === 'amb-tock' ? 62 : 58, 'world', 'amb', world), [{ buf: bank.pick(k) }], now);
    }
  }

  // ---------------------------------------------------------------- mix state (score, ducks, anechoic)
  function updateMix(world: World, now: number, dt: number): void {
    const room = listenerRoom ? rooms.get(listenerRoom) : undefined;
    const aneTarget = room && room.ac.anechoic ? 1 : 0;
    anechoic += (aneTarget - anechoic) * (1 - Math.exp(-dt / 1.2));
    // charge: shriek, then a drop to near-silence until it resolves
    if (chargeUntil > 0 && now >= chargeUntil && !chargeDrop) chargeDrop = true;
    const charging = chargeDrop && world.hunters.some((h) => h.mode === 'charge' || h.mode === 'attack');
    if (chargeDrop && !charging) { chargeDrop = false; chargeUntil = -1; }
    const tau = 0.25;
    const listen = anyListening;
    const ambDb = (charging ? -26 : 0) + (listen ? -5 : 0) - 28 * anechoic;
    glide(ambDuck.gain, dbToLin(ambDb), now, charging ? 0.08 : tau * 2);
    const scoreDb = charging ? -30 : listen ? -9 : 0;
    glide(scoreDuck.gain, dbToLin(scoreDb), now, charging ? 0.06 : listen ? 0.3 : 1.0);
    glide(bodyBoost.gain, dbToLin(4 * anechoic), now, 0.5);
    glide(quietGain.gain, layersOn.body ? dbToLin(-64) * anechoic : 0, now, 1.0);
    if (anechoic <= 0.05) glide(rushGain.gain, 0, now, 0.5);
    if (layersOn.score) {
      glide(subGain.gain, dbToLin(-72 + 30 * smoothstep(0.4, 1, threat)), now, 1.5);
      glide(bedGain.gain, dbToLin(-74 + 30 * smoothstep(0.5, 1, threat)), now, 1.2);
      glide(stalkGain.gain, dbToLin(-80 + 32 * stalkness), now, 1.2);
    }
  }

  // ---------------------------------------------------------------- navigating blind: touch and the air of doorways
  /**
   * Presentation only (never emitted into the sim; the hunter cannot hear any of it), derived from the sim's
   * public state: the player's position/velocity, the level's walls/props/doorways and the door states.
   *  - a soft sleeve/palm scuff while the body slides along a wall, closed door or prop (wall-following is audible)
   *  - a small dull bump when walking into one
   *  - within ~2 m of an OPEN doorway the room tone and reverb of the space beyond leak in from that side
   */
  const NAV = {
    touch: 0.05,          // contact tolerance beyond the body radius (m)
    scuffDb: -31,         // scuff gain at walking speed
    bumpDb: -40, bumpMinSpeed: 0.5, bumpCooldown: 0.45,
    portalRadius: 2.4, portalNear: 0.5, portalFar: 2.2,
    leakDb: 23,           // the beyond room's tone, relative to its own room-tone level
    portalSend: 0.06,     // into the beyond room's reverb (diffuse wash from that side)
  } as const;

  function buildNav(c: BaseAudioContext): void {
    if (!bank || scuffGain) return;
    const loop = (name: string, offset: number): AudioBufferSourceNode => {
      const s = c.createBufferSource(); s.buffer = bank!.pick(name); s.loop = true; s.start(c.currentTime, offset); persistent.push(s); return s;
    };
    scuffGain = c.createGain(); scuffGain.gain.value = 0;
    scuffPan = c.createStereoPanner();
    loop('wall-scuff', rand.range(0, 4)).connect(scuffGain).connect(scuffPan).connect(bodyBus);
    for (let i = 0; i < 2; i++) {
      const airLP = c.createBiquadFilter(); airLP.type = 'lowpass'; airLP.Q.value = 0.5; airLP.frequency.value = 1200;
      const airG = c.createGain(); airG.gain.value = 0;
      const rumLP = c.createBiquadFilter(); rumLP.type = 'lowpass'; rumLP.Q.value = 0.5; rumLP.frequency.value = 120;
      const rumG = c.createGain(); rumG.gain.value = 0;
      const out = c.createGain(); out.gain.value = 0;
      const panner = makePanner(c);
      const widen = c.createStereoPanner();
      const send = c.createGain(); send.gain.value = 0;
      loop('air-loop', 2.7 + i * 3.1).connect(airLP).connect(airG).connect(out);
      loop('rumble-loop', 1.1 + i * 2.3).connect(rumLP).connect(rumG).connect(out);
      out.connect(panner).connect(widen).connect(worldBus);
      out.connect(send);
      portalCh.push({ airLP, airG, rumLP, rumG, out, panner, widen, send, slot: null, id: null });
    }
  }
  function silenceNav(t: number): void {
    if (scuffGain) { hold(scuffGain.gain, t); scuffGain.gain.linearRampToValueAtTime(0, t + 0.02); }
    for (const ch of portalCh) { hold(ch.out.gain, t); ch.out.gain.linearRampToValueAtTime(0, t + 0.02); hold(ch.send.gain, t); ch.send.gain.linearRampToValueAtTime(0, t + 0.02); ch.id = null; }
    navDbg.touching = null; navDbg.scuff = 0; navDbg.portals = [];
  }

  function updateNav(world: World, now: number): void {
    if (!layersOn.nav || !bank || !ctx) return;
    if (!scuffGain) buildNav(ctx);
    const p = world.player;
    const lvl = world.level;
    const alive = p.alive && world.phase === 'playing';
    const vx = p.vel.x, vz = p.vel.z, speed = Math.hypot(vx, vz);
    // ---- touch
    const con = alive ? nearestContact(lvl, world.doors, p.pos.x, p.pos.z, p.radius + 0.4) : null;
    const touching = !!con && con.dist <= p.radius + NAV.touch;
    navDbg.touching = touching && con ? con.kind : null;
    const scuff = touching && speed > 0.2 ? dbToLin(NAV.scuffDb) * clamp(speed / 1.6, 0, 1.4) * (p.crouching ? 1.25 : 1) : 0;
    navDbg.scuff = Math.round(scuff * 1e4) / 1e4;
    glide(scuffGain!.gain, scuff, now, scuff > scuffGain!.gain.value ? 0.03 : 0.07);
    if (con) glide(scuffPan!.pan, clamp(azimuthSin({ x: con.px, z: con.pz }) * 0.8, -0.85, 0.85), now, 0.05);
    // bump: the body was moving INTO the obstacle and has just been stopped by it
    if (touching && con) {
      const into = -(navPrevVel.x * con.nx + navPrevVel.z * con.nz);
      const intoNow = -(vx * con.nx + vz * con.nz);
      if (into > NAV.bumpMinSpeed && intoNow < into * 0.4 && now >= nextBump) {
        const g = dbToLin(NAV.bumpDb + 6 * clamp((into - 1.6) / 2.6, -0.5, 1) + (con.kind === 'door' ? 2 : 0));
        playHead(bodyBus, bank.pick('wall-bump'), g, now, { pan: clamp(azimuthSin({ x: con.px, z: con.pz }) * 0.7, -0.8, 0.8), rate: (con.kind === 'door' ? 1.15 : 1) * rand.range(0.95, 1.05), sendRoom: listenerRoom, sendGain: g * 0.25 });
        nextBump = now + NAV.bumpCooldown;
        bumpCount++; navDbg.bumps = bumpCount;
      }
    }
    navPrevVel = { x: vx, z: vz };
    // ---- the air of open doorways (closed doors are not portals: nothing leaks through them)
    const ports = alive ? nearPortals(lvl, world.doors, listenerRoom, p.pos.x, p.pos.z, NAV.portalRadius).slice(0, portalCh.length) : [];
    const used = new Set<number>();
    const dbg: AudioDebugInfo['nav']['portals'] = [];
    for (const pt of ports) {
      let ci = portalCh.findIndex((c, i) => c.id === pt.doorwayId && !used.has(i));
      if (ci < 0) ci = portalCh.findIndex((c, i) => !used.has(i) && !ports.some((q) => q.doorwayId === c.id));
      if (ci < 0) continue;
      used.add(ci);
      const ch = portalCh[ci]!;
      const fresh = ch.id !== pt.doorwayId;
      ch.id = pt.doorwayId;
      const far = rooms.get(pt.beyond);
      const tone = ROOM_TONE[far?.kind ?? 'default'] ?? ROOM_TONE['default']!;
      // bigger spaces beyond leak more (and darker); the dead chamber leaks nothing
      const size = far ? clamp(Math.log10(Math.max(1, far.ac.volume) / 60) / 1.6, 0, 1) : 0.3;
      const k = (1 - smoothstep(NAV.portalNear, NAV.portalFar, pt.dist)) * pt.open;
      const level = dbToLin(NAV.leakDb + 4 * size) * k;
      // the source sits a metre into the room beyond, at head height: heard from that side
      const pos = { x: pt.x + pt.nx * 1.0, y: 1.5, z: pt.z + pt.nz * 1.0 };
      const tau = fresh ? 0 : 0.06;
      setPannerPos(ch.panner, pos, now, tau);
      const side = azimuthSin(pos);
      glide(ch.widen.pan, clamp(side * 0.55, -0.7, 0.7), now, 0.06);
      glide(ch.airLP.frequency, tone.airLP * (1.1 - 0.4 * size), now, 0.2);
      glide(ch.airG.gain, dbToLin(tone.air), now, 0.2);
      glide(ch.rumLP.frequency, tone.rumbleLP, now, 0.2);
      glide(ch.rumG.gain, dbToLin(tone.rumble - 6 + 6 * size), now, 0.2);
      glide(ch.out.gain, level, now, 0.08);
      const slot = far && !far.ac.anechoic ? slotFor(pt.beyond, now) : null;
      if (slot) {
        if (ch.slot !== slot) { try { ch.send.disconnect(); } catch { /* none */ } ch.send.connect(slot.input); ch.slot = slot; }
        glide(ch.send.gain, level * NAV.portalSend * (0.5 + size), now, 0.08);
        if (slot.roomId !== listenerRoom) setPannerPos(slot.rpan, pos, now, 0.08);
      } else glide(ch.send.gain, 0, now, 0.08);
      dbg.push({ id: pt.doorwayId, beyond: pt.beyond, side: Math.round(side * 100) / 100, gain: Math.round(level * 1e4) / 1e4 });
    }
    portalCh.forEach((ch, i) => { if (!used.has(i)) { glide(ch.out.gain, 0, now, 0.1); glide(ch.send.gain, 0, now, 0.1); ch.id = null; } });
    navDbg.portals = dbg;
  }

  // ---------------------------------------------------------------- frame update
  function update(world: World, frameEvents: readonly SimEvent[]): void {
    const c = ctx;
    if (!c || !bank || disposed) return;
    if (!offline && (c as AudioContext).state !== 'running') return;
    if (world !== attached) attach(world);
    const now = c.currentTime;
    const dt = lastNow < 0 ? 0 : clamp(now - lastNow, 0, 0.25);
    lastNow = now;
    // pause detection: the sim stops ticking while the game is paused
    if (world.tick !== lastTick) { lastTick = world.tick; tickTime = now; if (paused) { paused = false; hold(cut.gain, now); cut.gain.linearRampToValueAtTime(ended ? 0 : 1, now + 0.25); } }
    else if (!paused && !ended && (menuPaused || now - tickTime > 0.35) && world.phase === 'playing') { paused = true; hold(cut.gain, now); cut.gain.linearRampToValueAtTime(0.18, now + 0.3); }

    updateListener(world, now);
    for (const e of frameEvents) {
      if (ended && e.type !== 'player-death' && e.type !== 'win') continue;
      try { onEvent(world, e, now); } catch (err) { if (typeof console !== 'undefined') console.warn('[audio] event failed', (e as { type: string }).type, err); }
    }
    if (ended || paused) return;
    const doSustain = now >= nextSustain;
    if (doSustain) { nextSustain = now + 1 / SUSTAIN_HZ; updateSustained(world, now); }
    updateBeacons(world, now);
    updateNav(world, now);
    updateHunters(world, now, dt, doSustain);
    updateBody(world, now, dt);
    updateAmbience(world, now, dt);
    updateMix(world, now, dt);
  }

  /**
   * The quiet calibration: the Auditor at the real in-game 10 m level (direct, in the open), on the real hunter curve
   * and through the real master chain (testBus -> master -> compressor -> limiter -> clip): ~1.7 s of its presence
   * with three clicks, 10 m to the left, then the same to the right. Set the volume so this is clearly heard.
   */
  const HUNTER_TEST_M = 10;
  function playHunterTest(c: BaseAudioContext, now: number): void {
    const b = bank!;
    const path = Math.hypot(HUNTER_TEST_M, 0.6);
    const perceivedAt = (db: number): number => db - 20 * Math.log10(path) - 0.08 * path;
    const clickG = hunterOutputGain(perceivedAt(74) + (HUNTER_PRESENT_DB['hunter-click'] ?? 0), range);
    const presDb = presenceOutputDb(perceivedAt(PRESENCE.db), range);
    const detailG = dbToLin(presDb - 4) * presenceDetail(path);
    const L = listenerInit ? lis : { x: 0, y: 0, z: 0, yaw: 0 };
    const rx = Math.cos(L.yaw), rz = -Math.sin(L.yaw);
    const voice = (buf: AudioBuffer, gain: number, side: number, at: number, len: number, offset: number, lp: number): void => {
      const src = c.createBufferSource(); src.buffer = buf;
      const g = c.createGain(); g.gain.value = 0;
      const f = c.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = 0.5; f.frequency.value = lp;
      const pan = makePanner(c);
      setPannerPos(pan, { x: L.x + rx * side * HUNTER_TEST_M, y: L.y + 0.6, z: L.z + rz * side * HUNTER_TEST_M }, at, 0);
      src.connect(g).connect(f).connect(pan).connect(testBus);
      const fade = Math.min(0.15, len / 4);
      g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(gain, at + fade);
      g.gain.setValueAtTime(gain, at + len - fade); g.gain.linearRampToValueAtTime(0, at + len);
      src.start(at, offset % buf.duration); src.stop(at + len + 0.05);
      src.onended = () => { for (const n of [src, g, f, pan]) { try { n.disconnect(); } catch { /* */ } } };
    };
    [-1, 1].forEach((side, i) => {
      const t0 = now + i * 2.2;
      voice(b.pick('hunter-presence'), dbToLin(presDb), side, t0, 1.9, rand.range(0, 10), presenceCutoff(path));
      voice(b.pick('hunter-presence-detail'), detailG, side, t0, 1.9, rand.range(0, 8), 20000);
      for (const dt of [0.35, 0.95, 1.45]) { const ck = b.pick('hunter-click'); voice(ck, clickG, side, t0 + dt, ck.duration, 0, 20000); }
    });
  }

  const engine: MuzzleAudio = {
    get context() { return ctx; },
    async resume(): Promise<void> {
      const c = ensure();
      if (!c) return;
      hookGestures();
      if (!offline) {
        const ac = c as AudioContext;
        if (ac.state !== 'running') {
          // resolves only once the browser allows it; never block the caller forever
          await Promise.race([ac.resume().catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
        }
      }
    },
    prepare(world?: World): void {
      const c = ensure();
      if (!c || !bank) return;
      bank.warmAll();
      if (world) { if (world !== attached) attach(world); for (const id of rooms.keys()) irFor(id); }
    },
    update,
    setSettings(s: Settings): void {
      const v = (s as Partial<Settings>).masterVolume;
      volume = typeof v === 'number' && Number.isFinite(v) ? clamp(v, 0, 1) : 0.8;
      const dr = (s as unknown as { dynamicRange?: unknown }).dynamicRange;
      range = dr === 'night' ? 'night' : 'full';
      if (master && ctx) { glide(master.gain, volume, ctx.currentTime, 0.03); applyRange(); }
    },
    async suspend(): Promise<void> {
      const c = ctx as AudioContext | null;
      if (c && !offline && c.state === 'running') await c.suspend().catch(() => {});
    },
    setPaused(p: boolean): void {
      menuPaused = p;
      const c = ctx;
      if (!c || !cut) return;
      const now = c.currentTime;
      if (p && !paused && !ended) { paused = true; hold(cut.gain, now); cut.gain.linearRampToValueAtTime(0.18, now + 0.3); }
      else if (!p && paused) { paused = false; tickTime = now; hold(cut.gain, now); cut.gain.linearRampToValueAtTime(ended ? 0 : 1, now + 0.25); }
    },
    playTestSound(kind: 'gunshot' | 'hunter' = 'gunshot'): void {
      const c = ensure();
      if (!c || !bank) return;
      const now = c.currentTime + 0.01;
      if (kind === 'hunter') { playHunterTest(c, now); return; }
      // the exact in-game shot: the same perceived level at the shooter's ears (propagated from the muzzle when a
      // world is attached), the same layers and room colour, through the same master chain
      // (testBus -> master -> compressor -> limiter -> clip). Only the pause/death `cut` stage is bypassed, so the
      // check is at full level from the pause menu too, as a real shot is.
      let g = outputGain(SHOOTER_PERCEIVED_DB, range), send = 0;
      let roomId: string | null = listenerRoom;
      const w = attached;
      if (w) {
        const p = w.player;
        const muzzle = { x: p.pos.x - Math.sin(p.yaw) * 0.45, y: p.eyeHeight - 0.12, z: p.pos.z - Math.cos(p.yaw) * 0.45 };
        const ev = synth('gunshot', muzzle, 125, 'player', 'player', w);
        const pr = propagate(w, ev, { x: p.pos.x, y: p.eyeHeight, z: p.pos.z }, -Infinity);
        g = outputGain(pr.perceivedLoudness, range);
        send = outputGain(reverbSendDb(ev, pr), range);
        roomId = roomId ?? pr.listenerRoomId ?? null;
      }
      ownGunshotLayers(testBus, g, send, roomId, now);
    },
    getDebugInfo(): AudioDebugInfo {
      const now = ctx ? ctx.currentTime : 0;
      const n = activeCounts(now);
      return {
        state: ctx ? (offline ? 'offline' : (ctx as AudioContext).state) + (paused ? ' (paused)' : '') + (ended ? ` (${ended})` : '') : 'none',
        voices: n.v, headVoices: n.h, peakVoices, sustained: sustained.size + [...tracks.values()].filter((t) => t.presence).length,
        reverbSlots: slots.size, listenerRoom, threat: Math.round(threat * 100) / 100, hunterDist: hunterDist === null ? null : Math.round(hunterDist * 10) / 10,
        presence: [...tracks.values()].map((t) => ({ id: t.id, on: t.gateOn, db: Math.round(t.presenceDb * 10) / 10, dist: Math.round(t.dist * 10) / 10 })),
        hunterListening: anyListening, fatigue: Math.round(fatigue * 100) / 100,
        ducks: worldDuck ? { world: +linToDb(worldDuck.gain.value).toFixed(2), hunter: +linToDb(hunterDuck.gain.value).toFixed(2), body: +linToDb(bodyDuck.gain.value).toFixed(2), worldLP: Math.round(worldLP.frequency.value), hunterLP: Math.round(hunterLP.frequency.value) } : { world: 0, hunter: 0, body: 0, worldLP: 20000, hunterLP: 20000 }, anechoic: Math.round(anechoic * 100) / 100,
        buffersBuilt: bank?.builtCount ?? 0, buildMs: Math.round(bank?.buildMs ?? 0), beacons: beaconCount, nav: { ...navDbg, portals: navDbg.portals.slice() }, last: lastSounds.slice(),
      };
    },
    dispose(): void {
      disposed = true;
      if (warmTimer) clearTimeout(warmTimer);
      if (gestureHooked && typeof window !== 'undefined') {
        window.removeEventListener('pointerdown', onGesture, true);
        window.removeEventListener('keydown', onGesture, true);
        document.removeEventListener('visibilitychange', onVisibility);
      }
      for (const p of persistent) { try { p.stop(); } catch { /* */ } }
      if (ctx && !offline) void (ctx as AudioContext).close().catch(() => {});
      ctx = null;
    },
  };

  const wantDebug = opts.exposeDebug ?? (typeof location !== 'undefined' && /[?&]debug=1/.test(location.search));
  if (wantDebug && typeof window !== 'undefined') (window as unknown as { __muzzleAudio?: MuzzleAudio }).__muzzleAudio = engine;
  return engine;
}
