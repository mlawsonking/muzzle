/**
 * MUZZLE renderer. Total darkness; the muzzle flash is the only real light.
 *
 * Per frame:  camera rig -> flash curve (sim time) -> lights -> [flash frames only: shadow map,
 * planar floor reflection] -> HDR scene (+ viewmodel layer) -> [flash: haze, bloom] ->
 * afterimage memory (capture at the flash peak, decay otherwise) -> composite to screen.
 * Everything time-based runs on sim time (frozen while the sim is paused, deterministic under
 * the debug stepper); the death sequence runs on wall time because the sim stops at death.
 */
import * as THREE from 'three';
import type { Renderer } from '../game/contracts';
import type { Settings } from '../game/settings';
import { DT, roomAt, vmath, type HunterState, type Level, type RoomDef, type ShotInfo, type SimEvent, type World } from '../sim';
import { fallbackCreature, fallbackViewmodel, loadCreatureFactory, loadViewmodelFactory, type CreatureHandle, type ViewmodelHandle } from './adapters';
import { Fx, type SurfaceKind } from './fx';
import { buildLevel, SELF_LIT_LAYER, type LevelView } from './levelgeo';
import { lightUniforms } from './lightcommon';
import { adaptStep, MEM_LIFE, memoryCurve } from './curves';
import { EgressMarkers } from './markers';
import { adaptUniforms, createMaterials, reflUniforms, type MatLib } from './materials';
import { Post } from './post';
import { eyeshine, lensDirt, softDisc } from './textures';
import { doorAt, readAdaptScale, readSettings, smoothstep, type Quality, type RenderSettings } from './util';
import { Water } from './water';

// ------------------------------------------------------------------------------------------------
// Flash: intensity curves (pure, sim-time driven) and the photosensitivity governor
// ------------------------------------------------------------------------------------------------
export interface FlashSample { core: number; ember: number }
/**
 * Normal: peaks on the first frame, decays over the 90 ms timer (tau 30 ms), plus a faint
 * 150-250 ms orange ember tail (gas/smoke glow).
 * Reduced: 30 % peak, 3-frame attack (50 ms), long soft decay, longer dim tail (~1.2 s).
 */
/** The spot's projected colour: hot neutral-white core, amber only at the fringe, slightly ragged. */
function spotGradient(): THREE.Texture {
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  gr.addColorStop(0, 'rgb(255,255,255)'); gr.addColorStop(0.45, 'rgb(250,248,244)');
  gr.addColorStop(0.75, 'rgb(240,205,160)'); gr.addColorStop(1, 'rgb(200,120,60)');
  g.fillStyle = gr; g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function flashCurve(age: number, reduced: boolean): FlashSample {
  if (!(age >= 0) || age > 2.0) return { core: 0, ember: 0 };
  if (!reduced) {
    const core = age < 0.14 ? Math.exp(-age / 0.03) : 0;
    const ember = 0.05 * smoothstep(0.0, 0.03, age) * Math.exp(-age / 0.075) * (age < 0.3 ? 1 : 0);
    return { core, ember };
  }
  const attack = smoothstep(0, 0.05, age);
  const core = 0.3 * attack * (age < 0.05 ? 1 : Math.exp(-(age - 0.05) / 0.09));
  const ember = 0.05 * smoothstep(0.03, 0.12, age) * Math.exp(-age / 0.45);
  return { core, ember };
}
/** Peak time of the curve: the afterimage is captured on the first frame at/after it. */
const peakAge = (reduced: boolean): number => (reduced ? 0.05 : 0);

/**
 * A relay's discharge when it is thrown: ONE hard blue-white arc of ~120 ms (full for 70 ms, then a 25 ms tail),
 * a light at the panel. Reduced: 30 % peak, a 50 ms soft attack and a slower, gentler tail. Like a shot it counts
 * toward the 3-per-second governor and burns into the afterimage.
 */
export function arcCurve(age: number, reduced: boolean): number {
  if (!(age >= 0)) return 0;
  // normal: it strikes at once, full on its very first frame (one rise, like the muzzle flash)
  if (!reduced) return age > 0.2 ? 0 : age < 0.07 ? 1 : Math.exp(-(age - 0.07) / 0.025);
  if (age > 0.5) return 0;
  return 0.3 * smoothstep(0, 0.05, age) * (age < 0.08 ? 1 : Math.exp(-(age - 0.08) / 0.07));
}
const ARC_PEAK_AGE = (reduced: boolean): number => (reduced ? 0.05 : 0);
/** candela of the arc at its peak (the muzzle flash is 85, next to the eye) */
const ARC_PEAK = 70;
const ARC_COLOR = new THREE.Color(0xc4d8ff);
const ARC_COLOR_REDUCED = new THREE.Color(0xd6dcea);

/** shader strength of the adaptation term (HDR, before exposure/tonemap) at full adaptation */
const ADAPT_STRENGTH = 0.014;

/** Never more than 3 luminance flashes per second from any effect (shots are capped at 2.5/s by the sim). */
export class FlashGovernor {
  private last = -1e9;
  note(t: number): void { this.last = t; }
  allowed(t: number): boolean { return t - this.last >= 1 / 3 + 1e-3; }
}

/**
 * A small, violent source: inverse-square, blown out within 2-3 m, a strong read to ~8-10 m, a
 * suggestion at ~18 m, black beyond (keep DECAY in sync with LC_DECAY in lightcommon.ts).
 */
const PEAK = 85;            // candela at the core peak
const DECAY = 2;
/** camera-space offset of the shadow-casting source from the muzzle, so near props and frames throw
 *  visible hard shadows instead of hiding them exactly behind themselves */
const LIGHT_OFFSET = new THREE.Vector3(0.3, -0.12, 0.05);
const VM_FOV = 50;
const FILL = 0.05;            // near fill (gun, hands): unshadowed, so kept small
const CORE_COLOR = new THREE.Color(0xf4f6ff);
const EMBER_COLOR = new THREE.Color(0xff9a4a);
const REDUCED_CORE = new THREE.Color(0xe8ddd0);
const REDUCED_EMBER = new THREE.Color(0xcf9a6a);

const TIER = {
  low: { shadow: 512, pixelRatio: 1, scale: 0.75, cull: 22, depth: 2, haze: true, refl: false, bloom: true },
  medium: { shadow: 1024, pixelRatio: 1, scale: 1, cull: 32, depth: 3, haze: true, refl: true, bloom: true },
  high: { shadow: 2048, pixelRatio: 1.5, scale: 1, cull: 44, depth: 4, haze: true, refl: true, bloom: true },
} as const;

/** per-room air: haze density, floor mist, dust motes, cold (breath) */
function roomAir(r: RoomDef | null): { haze: number; mist: number; motes: number; cold: boolean } {
  if (!r) return { haze: 0.01, mist: 0, motes: 0.04, cold: false };
  switch (r.kind) {
    case 'anechoic': return { haze: 0.0015, mist: 0, motes: 0.004, cold: false };
    case 'machine-hall': return { haze: 0.01, mist: 0.004, motes: 0.06, cold: false };
    case 'flooded': return { haze: 0.006, mist: 0.007, motes: 0.03, cold: true };
    case 'stairwell': return { haze: 0.02, mist: 0, motes: 0.12, cold: false };
    case 'utility': return { haze: 0.013, mist: r.id === 'coolant' ? 0.012 : 0, motes: 0.05, cold: r.id === 'coolant' };
    case 'closet': return { haze: 0.01, mist: 0.015, motes: 0.03, cold: true };
    case 'storage': return { haze: 0.012, mist: 0, motes: 0.08, cold: false };
    case 'corridor': return { haze: 0.005, mist: 0, motes: 0.05, cold: false };
    default: return { haze: 0.008, mist: 0, motes: 0.045, cold: false };
  }
}

interface Stage {
  quality: Quality;
  scene: THREE.Scene;
  mats: MatLib;
  level: LevelView;
  fx: Fx;
  post: Post;
  water: Water | null;
  spot: THREE.SpotLight;
  fill: THREE.PointLight;
  impact: THREE.PointLight;
  dark: THREE.PointLight;
  ledLights: THREE.PointLight[];
  /** the relay discharge: a shadowed spot at the panel, dark except for ~120 ms when a relay is thrown */
  arc: THREE.SpotLight;
  /** the same discharge's near glow (unshadowed): lights the panel face and the wall around it, which the spot,
   *  pointing out into the room, cannot */
  arcNear: THREE.PointLight;
  markers: EgressMarkers;
  hemi: THREE.HemisphereLight;
  reflRT: THREE.WebGLRenderTarget | null;
  creatures: CreatureHandle[];
  creatureFactory: ((o: { quality: Quality }) => CreatureHandle) | null;
  viewmodel: ViewmodelHandle;
  disc: THREE.Texture;
  /** eyeshine: the dish's retro-reflection as a minimum-size pale point (reads at 20-35 m) */
  shine: THREE.Sprite;
}

export function createMuzzleRenderer(canvas: HTMLCanvasElement, initialLevel: Level): Renderer {
  /** the level being drawn: follows world.level (The Descent's annex, then M1), rebuilding the stage on a change */
  let levelData: Level = initialLevel;
  const gl = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false });
  gl.setClearColor(0x000000, 1);
  gl.toneMapping = THREE.NoToneMapping;
  gl.outputColorSpace = THREE.SRGBColorSpace;
  gl.shadowMap.enabled = true;
  gl.shadowMap.type = THREE.PCFShadowMap;
  gl.shadowMap.autoUpdate = false;
  gl.info.autoReset = false;
  gl.autoClear = false;

  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.03, 120);
  camera.rotation.order = 'YXZ';
  camera.layers.enable(0);
  const reflCam = new THREE.PerspectiveCamera();
  const vmCam = new THREE.PerspectiveCamera();
  vmCam.rotation.order = 'YXZ';
  /** maps NDC z in [-1, 1] to [-1, -0.92] (window depth 0..0.04) */
  const DEPTH_SQUASH = new THREE.Matrix4().set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.04, -0.96, 0, 0, 0, 1);
  const params = new URLSearchParams(window.location.search);
  const debug = params.get('debug') === '1';
  const lightDebug = debug && params.get('lightdebug') === '1';
  const memReprojParam = debug && params.has('memreproj') ? Number(params.get('memreproj')) : NaN;

  let settings: RenderSettings = readSettings(null);
  let adaptScale = 1;
  let stage: Stage | null = null;
  let fullbright = false;
  let width = 1, height = 1;

  // ---- persistent state across frames
  let lastWorld: World | null = null;
  let lastTick = -1;
  let lastSimT = 0;
  let lastNow = -1;
  let fxTime = 0;
  const gov = new FlashGovernor();
  let lastShotSeen = -1;          // shotsFired already processed
  let capturedFor = -1;           // shot id whose peak has been burned into memory
  let memAge = 1e9;               // effect time since the last capture
  let memReduced = false;
  const memQuat = new THREE.Quaternion();
  const memPos = new THREE.Vector3();
  const memTan = new THREE.Vector2(1, 1);
  let adapt = { level: 0, dark: 0 };
  const adaptParam = debug && params.has('adapt') ? Number(params.get('adapt')) : NaN;
  const adaptGain = debug && params.has('adaptk') ? Number(params.get('adaptk')) || 1 : 1;
  let bobAmp = 0;
  let breathT = 0;
  // death sequence (wall time)
  let deathAt = -1;
  let dbgCore = 0, dbgEmber = 0;
  let deathFreeze = false;
  const deathHeadY = 1.85; // aim at the dish of the reared creature, so it fills the upper frame
  let deathHunter: { x: number; z: number; facing: number } | null = null;
  let dnow = 0;
  let deathFrom = { yaw: 0, pitch: 0 };
  let deathFlashAt = -1;
  let deathFlashUsed = false;
  // relay discharge: waiting for the governor, then running
  let arcPending: { relayId: string; since: number } | null = null;
  let arcStart = -1e9, arcPanel: { contact: THREE.Vector3; normal: THREE.Vector3 } | null = null, arcCount = 0, arcCore = 0;
  let dimShot = -1;            // a shot fired within 1/3 s of an arc: its flash is merged into the arc's tail
  let preArcT = 0;
  // debug only (scripts/shots.cjs): draw the creature at a fixed place in a fixed posture/speed, independent of the sim's
  // hunter (which the script parks far away), so pose screenshots are deterministic and bullets never touch it
  let poseHunter: { x: number; z: number; facing: number; posture: string; speed: number; mode: string } | null = null;
  let poseGait = 0;
  // flash shot bookkeeping
  let impactShot: ShotInfo | null = null;
  let pendingSmoke = 0;
  const muzzle = new THREE.Vector3();
  const tmpOff = new THREE.Vector3();
  const muzzleTrue = new THREE.Vector3();
  const tmpShine = new THREE.Vector3(), tmpShine2 = new THREE.Vector3(), tmpShine3 = new THREE.Vector3();
  const camDir = new THREE.Vector3();
  const tmpV = new THREE.Vector3();

  // ---- debug overlay
  let overlay: HTMLDivElement | null = null;
  const stats = { calls: 0, triangles: 0, cpuMs: 0, frameMs: 0, flash: false };
  const flashStats: Record<string, number> = { calls: 0, triangles: 0, points: 0, lines: 0 };
  let overlayT = 0;
  if (debug) {
    overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;left:6px;bottom:6px;z-index:50;font:11px/1.35 monospace;color:#7f8;background:rgba(0,0,0,.55);padding:4px 6px;pointer-events:none;white-space:pre';
    document.body.appendChild(overlay);
    (window as unknown as { __muzzleRender: unknown }).__muzzleRender = { stats, flashStats, get quality() { return stage?.quality; }, get memAge() { return memAge; }, get adapt() { return adapt.level; }, get markers() { return stage ? { total: stage.markers.defs.length, lit: stage.markers.litCount } : null; }, set freezeDeath(v: boolean) { deathFreeze = v; }, get fx() { return stage?.fx; }, set poseHunter(v: typeof poseHunter) { poseHunter = v; }, get arc() { return { age: fxTime - arcStart, core: arcCore, pending: !!arcPending, count: arcCount }; }, get camera() { return camera; }, get death() { return { deathAt, dnow, deathFlashAt, deathFlashUsed, core: dbgCore, ember: dbgEmber }; }, get creatures() { return stage?.creatures.map((c) => { const b = new THREE.Box3().setFromObject(c.object); return { visible: c.object.visible, parent: !!c.object.parent, pos: c.object.position.toArray(), box: [b.min.toArray(), b.max.toArray()], factory: !!stage?.creatureFactory }; }); } };
  }

  function buildStage(q: Quality): Stage {
    const t0 = performance.now();
    const scene = new THREE.Scene();
    scene.background = null;
    const maxAniso = gl.capabilities.getMaxAnisotropy();
    const mats = createMaterials(q, maxAniso);
    const disc = softDisc(128);
    const level = buildLevel(levelData, mats, q, disc);
    scene.add(level.root);
    const fx = new Fx(q, disc);
    scene.add(fx.group);
    scene.add(fx.flashSprite);
    const post = new Post(q, lensDirt(1024, 576));
    // water
    let water: Water | null = null;
    const flooded = levelData.def.rooms.find((r) => r.acoustics.floor === 'water');
    if (flooded) {
      water = new Water(flooded.rect, q);
      level.rooms.find((r) => r.id === flooded.id)?.group.add(water.mesh);
      level.floorMeshes.push(water.mesh);
    }
    // lights (fixed set: no shader recompiles when the flash fires)
    const spot = new THREE.SpotLight(0xffffff, 0, 35, 1.1, 0.35, DECAY);
    spot.castShadow = true;
    spot.shadow.mapSize.set(TIER[q].shadow, TIER[q].shadow);
    spot.shadow.bias = -0.0006;
    spot.shadow.normalBias = 0.025;
    spot.shadow.camera.near = 0.08;
    spot.shadow.camera.far = 35;
    spot.shadow.radius = 1;
    spot.map = spotGradient();
    // shadow maps are only re-rendered for the light that is actually on (see render())
    spot.shadow.autoUpdate = false;
    scene.add(spot, spot.target);
    const arc = new THREE.SpotLight(0xffffff, 0, 22, 1.2, 0.55, DECAY);
    arc.castShadow = true;
    arc.shadow.mapSize.set(TIER[q].shadow >> 1, TIER[q].shadow >> 1);
    arc.shadow.bias = -0.0008;
    arc.shadow.normalBias = 0.03;
    arc.shadow.camera.near = 0.05;
    arc.shadow.camera.far = 22;
    arc.shadow.autoUpdate = false;
    scene.add(arc, arc.target);
    const arcNear = new THREE.PointLight(0xffffff, 0, 4.5, DECAY);
    scene.add(arcNear);
    const fill = new THREE.PointLight(0xffffff, 0, 2.0, DECAY);
    const impact = new THREE.PointLight(0xffa050, 0, 3, 2);
    const dark = new THREE.PointLight(0x9fb2d0, 0, 1.8, 2);
    scene.add(fill, impact, dark);
    const ledLights: THREE.PointLight[] = [];
    for (let i = 0; i < 3; i++) { const l = new THREE.PointLight(0xffffff, 0, 3.2, 2); ledLights.push(l); scene.add(l); }
    const hemi = new THREE.HemisphereLight(0xffffff, 0x404040, 0);
    scene.add(hemi);
    for (const l of [spot, arc, arcNear, fill, impact, dark, hemi, ...ledLights]) l.layers.enableAll();
    // the faint near light only ever touches the gun in your hands (viewmodel layer): the world gets nothing
    // from it, so the dark is dark; seeing the room without a flash is dark adaptation (materials.ts)
    dark.layers.set(1);
    const markers = new EgressMarkers(levelData, SELF_LIT_LAYER);
    scene.add(markers.mesh);
    scene.add(camera);
    // viewmodel (fallback now, real one when it loads)
    const viewmodel = fallbackViewmodel();
    attachViewmodel(viewmodel);
    const reflRT = TIER[q].refl ? new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: true }) : null;
    const shineTex = eyeshine(64);
    const shine = new THREE.Sprite(new THREE.SpriteMaterial({ map: shineTex, color: 0x000000, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, toneMapped: false, sizeAttenuation: false }));
    // ~8-10 px core at 1280x720 regardless of distance (sizeAttenuation off), slightly wide
    shine.scale.set(0.05, 0.042, 1); shine.visible = false; shine.renderOrder = 6;
    scene.add(shine);
    const st: Stage = { quality: q, scene, mats, level, fx, post, water, spot, fill, impact, dark, ledLights, arc, arcNear, markers, hemi, reflRT, creatures: [], creatureFactory: null, viewmodel, disc, shine };
    void loadCreatureFactory().then((f) => { if (f && stage === st) { st.creatureFactory = f; for (const c of st.creatures) { scene.remove(c.object); c.dispose(); } st.creatures = []; } });
    void loadViewmodelFactory().then((f) => {
      if (!f || stage !== st) return;
      try {
        const vm = f({ quality: q });
        camera.remove(st.viewmodel.object); st.viewmodel.dispose();
        st.viewmodel = vm; attachViewmodel(vm);
      } catch (e) { console.warn('[render] createViewmodel failed, keeping the fallback', e); }
    });
    applySize(st);
    if (debug) console.info(`[render] stage ${q} built in ${(performance.now() - t0).toFixed(0)} ms`);
    return st;
  }
  function attachViewmodel(vm: ViewmodelHandle): void {
    camera.add(vm.object);
    vm.object.traverse((o) => { o.layers.set(1); o.frustumCulled = false; if ((o as THREE.Mesh).isMesh) { o.castShadow = false; o.receiveShadow = true; } });
  }
  function disposeStage(st: Stage): void {
    camera.remove(st.viewmodel.object);
    st.viewmodel.dispose();
    for (const c of st.creatures) c.dispose();
    st.level.dispose(); st.markers.dispose(); st.fx.dispose(); (st.shine.material as THREE.SpriteMaterial).map?.dispose(); (st.shine.material as THREE.Material).dispose(); st.post.dispose(); st.mats.dispose(); st.water?.dispose(); st.reflRT?.dispose(); st.disc.dispose();
    st.spot.shadow.map?.dispose(); st.arc.shadow.map?.dispose();
  }
  function applySize(st: Stage): void {
    const pr = Math.min(window.devicePixelRatio || 1, TIER[st.quality].pixelRatio);
    gl.setPixelRatio(pr);
    gl.setSize(width, height, false);
    const bw = Math.round(width * pr), bh = Math.round(height * pr);
    st.post.resize(bw, bh, TIER[st.quality].scale);
    st.reflRT?.setSize(Math.max(1, bw >> 1), Math.max(1, bh >> 1));
    st.fx.setViewport(bh * TIER[st.quality].scale, camera.fov);
    camera.aspect = width / Math.max(1, height);
    camera.updateProjectionMatrix();
  }
  function ensureStage(): Stage {
    if (!stage || stage.quality !== settings.quality) {
      if (stage) disposeStage(stage);
      stage = buildStage(settings.quality);
      resetEffects();
    }
    return stage;
  }
  function resetEffects(): void {
    stage?.fx.reset();
    if (stage) stage.post.clearMemory(gl);
    memAge = 1e9; capturedFor = -1; adapt = { level: 0, dark: 0 }; arcPending = null; arcStart = -1e9; arcPanel = null; arcCore = 0; dimShot = -1; deathAt = -1; deathFlashAt = -1; deathFlashUsed = false; deathHunter = null;
  }

  // ---------------------------------------------------------------------------------------------
  function surfaceAt(shot: ShotInfo): SurfaceKind {
    const p = shot.hitPoint!, n = shot.normal ?? { x: 0, y: 0, z: 0 };
    if (shot.hitKind === 'hunter') return 'flesh';
    const probe = { x: p.x + n.x * 0.05, z: p.z + n.z * 0.05 };
    const room = roomAt(levelData, probe);
    if (shot.hitKind === 'floor') {
      const f = room?.acoustics.floor;
      return f === 'water' ? 'water' : f === 'tile' ? 'tile' : f === 'grate' ? 'metal' : 'concrete';
    }
    if (room?.kind === 'anechoic') return 'soft';
    if (shot.hitKind === 'ceiling') return 'concrete';
    if (shot.hitKind === 'door') return 'metal';
    if (shot.hitKind === 'prop') {
      for (const pr of levelData.def.props) {
        const r = pr.rect;
        if (p.x > r.x0 - 0.06 && p.x < r.x1 + 0.06 && p.z > r.z0 - 0.06 && p.z < r.z1 + 0.06)
          return pr.kind === 'pillar' ? 'concrete' : pr.kind === 'crate' ? 'soft' : 'metal';
      }
      return 'metal';
    }
    if (!room) return 'concrete';
    switch (room.kind) {
      case 'lab': case 'medical': case 'galley': case 'mess': case 'closet': case 'lockers': return 'tile';
      case 'corridor': case 'lobby': case 'office': case 'control': case 'dormitory': case 'server': case 'lift': return room.id === 'lower_corridor' ? 'concrete' : 'metal';
      default: return 'concrete';
    }
  }

  function updateCamera(world: World, alpha: number, dt: number, wallDt: number, dnow: number): void {
    const p = world.player;
    const x = p.prevPos.x + (p.pos.x - p.prevPos.x) * alpha;
    const z = p.prevPos.z + (p.pos.z - p.prevPos.z) * alpha;
    const eye = p.prevEyeHeight + (p.eyeHeight - p.prevEyeHeight) * alpha;
    let yaw = p.prevYaw + vmath.wrapAngle(p.yaw - p.prevYaw) * alpha;
    let pitch = p.prevPitch + (p.pitch - p.prevPitch) * alpha;
    let roll = 0;
    // head bob (sim bobPhase), eased in/out with movement
    const target = !settings.headBob || p.mode === 'idle' ? 0 : p.mode === 'run' ? 0.05 : p.mode === 'crouch' ? 0.015 : 0.028;
    bobAmp += (target - bobAmp) * (1 - Math.exp(-dt * 8));
    const bobY = Math.abs(Math.sin(p.bobPhase)) * bobAmp * -1 + bobAmp * 0.5;
    const bobX = Math.cos(p.bobPhase) * bobAmp * 0.45;
    roll += Math.cos(p.bobPhase) * bobAmp * 0.06;
    // breathing sway: slow, deeper when winded
    breathT += dt * (0.22 + (1 - p.stamina) * 0.55);
    const breath = Math.sin(breathT * Math.PI * 2) * (0.0022 + (1 - p.stamina) * 0.006) * (settings.headBob ? 1 : 0.35);
    pitch += breath;
    let px = x + vmath.rightOf(yaw).x * bobX, pz = z + vmath.rightOf(yaw).z * bobX, py = eye + bobY;
    // death: the camera is wrenched toward the hunter
    if (deathAt >= 0) {
      const t = (dnow - deathAt) / 1000;
      if (deathHunter) {
        const toH = { x: deathHunter.x - x, z: deathHunter.z - z };
        const ty = vmath.yawOf(toH);
        const dist = Math.hypot(toH.x, toH.z);
        const tp = Math.atan2(deathHeadY - eye, Math.max(0.3, dist));
        const k = 1 - Math.pow(1 - Math.min(1, t / 0.25), 3);
        const over = Math.sin(Math.min(1, t / 0.5) * Math.PI) * 0.06;
        yaw = deathFrom.yaw + vmath.wrapAngle(ty - deathFrom.yaw) * k + over;
        pitch = deathFrom.pitch + (tp - deathFrom.pitch) * k;
        roll = 0.22 * k + Math.sin(t * 9) * 0.02 * (1 - k);
        py = eye - 0.12 * smoothstep(0.05, 0.4, t);
      }
      void wallDt;
    }
    camera.position.set(px, py, pz);
    camera.rotation.set(pitch, yaw, roll, 'YXZ');
  }

  function render(world: World, alpha: number, frameEvents: readonly SimEvent[]): void {
    const cpu0 = performance.now();
    if (world.level !== levelData) {
      // a different floor (The Descent -> Night 1): new geometry, markers, adjacency; same GL context and settings
      levelData = world.level;
      buildAdjacency();
      if (stage) { disposeStage(stage); stage = null; }
    }
    const st = ensureStage();
    const now = performance.now();
    const wallDt = lastNow < 0 ? 0 : Math.min(0.1, (now - lastNow) / 1000);
    stats.frameMs = lastNow < 0 ? 0 : now - lastNow;
    lastNow = now;
    const frozen = deathFreeze && deathAt >= 0;
    if (!frozen) dnow += Math.min(wallDt, 1 / 30) * 1000; // death sequence clock: wall time, but never skips frames
    gl.info.reset();

    // world identity / restart
    if (world !== lastWorld || world.tick < lastTick) {
      resetEffects();
      lastWorld = world;
      lastSimT = world.time;
      lastShotSeen = world.player.weapon.shotsFired;
      for (const c of st.creatures) { st.scene.remove(c.object); c.dispose(); }
      st.creatures = [];
    }
    lastTick = world.tick;
    const simT = world.time - (1 - alpha) * DT;
    const dtSim = Math.min(3, Math.max(0, simT - lastSimT));
    lastSimT = simT;
    const fxDt = world.phase === 'playing' && deathAt < 0 ? dtSim : frozen ? 0 : Math.min(wallDt, 1 / 30);
    fxTime += fxDt;
    const reduced = settings.reducedFlash;
    const events = frameEvents as SimEvent[];

    // ---- events
    for (const e of frameEvents) {
      if (e.type === 'player-death' && deathAt < 0) {
        deathAt = dnow;
        // stage it from wherever the hunter really is: at arm's length, facing us, reared up
        {
          const h = world.hunters[0], p = world.player;
          if (h) {
            const dx = h.pos.x - p.pos.x, dz = h.pos.z - p.pos.z, d = Math.hypot(dx, dz) || 1;
            const r = Math.min(Math.max(d, 0.85), 1.05);
            deathHunter = { x: p.pos.x + (dx / d) * r, z: p.pos.z + (dz / d) * r, facing: vmath.yawOf({ x: -dx, z: -dz }) };
          } else deathHunter = null;
        }
        deathFrom = { yaw: world.player.yaw, pitch: world.player.pitch };
        deathFlashAt = dnow + 260;
      } else if (e.type === 'shot') {
        impactShot = e.shot;
        pendingSmoke++;
        if (e.shot.hitPoint && e.shot.hitKind !== 'none') {
          const surf = surfaceAt(e.shot);
          st.fx.impact(e.shot, surf, reduced);
          if (surf === 'water' && st.water) st.water.drop(e.shot.hitPoint.x, e.shot.hitPoint.z, 0.12, -2.2);
        }
      } else if (e.type === 'relay' && e.state === 'thrown' && deathAt < 0) {
        arcPending = { relayId: e.relayId, since: fxTime };
      } else if (e.type === 'sound' && st.water) {
        const s = e.sound;
        if (s.material === 'water' || (s.kind === 'hunter-step' && s.roomId === 'flooded_hall')) st.water.drop(s.pos.x, s.pos.z, 0.22, s.kind === 'hunter-step' ? -1.4 : -0.7);
      }
    }

    // ---- camera + viewmodel
    camera.fov = settings.fov;
    updateCamera(world, alpha, fxDt, wallDt, dnow);
    const vm = st.viewmodel;
    try { vm.update(world, alpha, fxDt, events); } catch (e) { console.warn('[render] viewmodel update', e); }
    const kick = vm.kick;
    if (deathAt < 0) {
      camera.rotation.x += kick.pitch; camera.rotation.y += kick.yaw; camera.rotation.z += kick.roll;
    }
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    camera.getWorldDirection(camDir);
    if (kick.z) { camera.position.addScaledVector(camDir, -kick.z); camera.updateMatrixWorld(); }
    vm.object.visible = deathAt < 0; // the gun is gone the moment it has you
    vm.muzzleWorld(muzzle);
    // the viewmodel is drawn with its own narrower projection: move the muzzle to where it APPEARS,
    // so smoke, the flame and the light all come out of the barrel the player sees
    muzzleTrue.copy(muzzle);
    {
      const cs = muzzle.clone().applyMatrix4(camera.matrixWorldInverse);
      const k = Math.tan((camera.fov * Math.PI) / 360) / Math.tan((VM_FOV * Math.PI) / 360);
      cs.x *= k; cs.y *= k;
      muzzle.copy(cs.applyMatrix4(camera.matrixWorld));
    }
    if (deathAt >= 0) muzzle.copy(camera.position).addScaledVector(camDir, 0.35).add(new THREE.Vector3(0, -0.25, 0));
    if (!Number.isFinite(muzzle.x)) muzzle.copy(camera.position).addScaledVector(camDir, 0.4);
    if (lightDebug) muzzle.add(new THREE.Vector3(-1.2, 0.9, 0).applyQuaternion(camera.quaternion));

    // ---- flash
    const w = world.player.weapon;
    const newShot = w.shotsFired !== lastShotSeen;
    if (newShot) {
      lastShotSeen = w.shotsFired;
      // a shot right on top of a relay arc would be a second flash inside 1/3 s: it is merged into the arc's tail
      if (fxTime - arcStart < 1 / 3) dimShot = w.shotsFired;
      gov.note(fxTime);
    }
    // dark adaptation: every flash costs it (the death flash below too)
    adapt = adaptStep(adapt, fxDt, newShot ? (reduced ? 'reduced' : 'normal') : 'none');
    for (; pendingSmoke > 0; pendingSmoke--) st.fx.muzzleSmoke(muzzle, camDir, reduced);
    const shotAge = w.lastShotTime >= 0 ? Math.max(0, simT - w.lastShotTime) : 1e9;
    // after death the sim is frozen (possibly mid-flash): the renderer owns the light from here on
    let fs = deathAt >= 0 ? { core: 0, ember: 0 } : flashCurve(shotAge, reduced);
    if (dimShot === w.shotsFired) fs = { core: fs.core * 0.25, ember: fs.ember };
    // death: one last involuntary flash, if it would not exceed 3 flashes/s
    let deathFlash = false;
    if (deathAt >= 0 && !deathFlashUsed && dnow >= deathFlashAt) {
      if (gov.allowed(fxTime)) { deathFlashUsed = true; deathFlashAt = dnow; gov.note(fxTime); deathFlash = true; st.fx.muzzleSmoke(muzzle, camDir, reduced); adapt = adaptStep(adapt, 0, reduced ? 'reduced' : 'normal'); }
      else if (dnow - deathFlashAt > 500) deathFlashUsed = true;
    }
    if (deathFlashUsed && deathFlashAt > 0) {
      // the last frame: full on, held for ~3 frames (reduced: its gentle attack first), then a hard cut
      const t = (dnow - deathFlashAt) / 1000;
      fs = reduced ? { core: 0.3 * smoothstep(0, 0.05, t), ember: 0 } : { core: 1, ember: 0 };
    }
    dbgCore = fs.core; dbgEmber = fs.ember;
    const cutAt = deathFlashUsed && deathFlashAt > 0 ? deathFlashAt + (reduced ? 105 : 55) : deathAt + 760;
    const sceneCut = deathAt >= 0 ? (dnow > cutAt ? 0 : 1) : 1;
    const energy = fs.core + fs.ember;
    const lightOn = energy > 1e-4 && sceneCut > 0;
    const coreCol = reduced ? REDUCED_CORE : CORE_COLOR, emberCol = reduced ? REDUCED_EMBER : EMBER_COLOR;
    const col = tmpV.set(coreCol.r * fs.core + emberCol.r * fs.ember, coreCol.g * fs.core + emberCol.g * fs.ember, coreCol.b * fs.core + emberCol.b * fs.ember);
    const spot = st.spot;
    const halfDiag = Math.atan(Math.tan((camera.fov * Math.PI) / 360) * Math.hypot(1, camera.aspect));
    spot.angle = Math.min(1.45, (halfDiag + 0.15) * (reduced ? 0.85 : 1));
    spot.penumbra = reduced ? 0.6 : 0.35;
    spot.distance = reduced ? 18 : 35;
    spot.position.copy(muzzle).add(tmpOff.copy(LIGHT_OFFSET).applyQuaternion(camera.quaternion));
    spot.target.position.copy(muzzle).addScaledVector(camDir, 10);
    spot.target.updateMatrixWorld();
    spot.color.setRGB(col.x, col.y, col.z).multiplyScalar(energy > 0 ? 1 / energy : 0);
    spot.intensity = lightOn ? PEAK * energy : 0;
    st.fill.position.copy(muzzleTrue).addScaledVector(camDir, 0.12); // lights the gun the player sees (drawn with its own projection)
    st.fill.color.copy(spot.color);
    st.fill.intensity = lightOn ? FILL * energy * (reduced ? 0.7 : 1) : 0;
    // impact glow at the hit point, on the same timeline as the flash (no extra flashes)
    if (impactShot?.hitPoint && shotAge < 0.2 && impactShot.hitKind !== 'hunter' && impactShot.hitKind !== 'none') {
      const n = impactShot.normal ?? { x: 0, y: 0, z: 0 };
      st.impact.position.set(impactShot.hitPoint.x + n.x * 0.12, impactShot.hitPoint.y + n.y * 0.12, impactShot.hitPoint.z + n.z * 0.12);
      st.impact.intensity = lightOn ? (reduced ? 0.6 : 3) * (fs.core * 0.6 + fs.ember * 4) : 0;
    } else st.impact.intensity = 0;
    // ---- relay discharge (its own light at the panel; counts toward the flash governor)
    if (arcPending && deathAt < 0) {
      if (gov.allowed(fxTime)) {
        const panel = st.level.relays.find((r) => r.id === arcPending!.relayId) ?? null;
        arcPending = null;
        if (panel) {
          arcPanel = panel; arcStart = fxTime; arcCount++; gov.note(fxTime);
          adapt = adaptStep(adapt, 0, reduced ? 'reduced' : 'normal');
          st.fx.arcSparks(tmpV.copy(panel.contact).addScaledVector(panel.normal, 0.03), panel.normal, 16, reduced);
        }
      } else if (fxTime - arcPending.since > 2) arcPending = null; // under sustained fire: the relay still reads as thrown (lamps, markers)
    } else if (deathAt >= 0) arcPending = null;
    // pre-arcs: a held lever spits a tiny spark now and then from its contacts
    preArcT -= fxDt;
    for (const rs of world.relays) {
      const it = world.player.interact;
      const prog = it.kind === 'relay' && it.targetId === rs.id ? it.progress : rs.progress;
      if (rs.thrown || prog < 0.25 || preArcT > 0) continue;
      const panel = st.level.relays.find((r) => r.id === rs.id);
      if (panel) { st.fx.arcSparks(tmpV.copy(panel.contact).addScaledVector(panel.normal, 0.03), panel.normal, 2, reduced); preArcT = 0.22 + 0.25 * (1 - prog); }
    }
    arcCore = deathAt >= 0 || !arcPanel ? 0 : arcCurve(fxTime - arcStart, reduced);
    const arcOn = arcCore > 1e-4 && sceneCut > 0 && !fullbright;
    const arc = st.arc;
    if (arcOn && arcPanel) {
      arc.position.copy(arcPanel.contact).addScaledVector(arcPanel.normal, 0.09);
      arc.target.position.copy(arcPanel.contact).addScaledVector(arcPanel.normal, 6).add(tmpOff.set(0, -1.2, 0));
      arc.target.updateMatrixWorld();
      arc.color.copy(reduced ? ARC_COLOR_REDUCED : ARC_COLOR);
      arc.intensity = ARC_PEAK * arcCore * (reduced ? 0.8 : 1);
      arc.penumbra = reduced ? 0.8 : 0.55;
      st.arcNear.position.copy(arcPanel.contact).addScaledVector(arcPanel.normal, 0.3);
      st.arcNear.color.copy(arc.color);
      st.arcNear.intensity = 2.2 * arcCore * (reduced ? 0.8 : 1);
    } else { arc.intensity = 0; st.arcNear.intensity = 0; }
    const anyLit = lightOn || arcOn;
    st.spot.shadow.needsUpdate = lightOn && !fullbright;
    arc.shadow.needsUpdate = arcOn;
    gl.shadowMap.needsUpdate = anyLit && !fullbright;

    // custom-shader view of the light
    const lu = lightUniforms;
    lu.uLPos.value.copy(spot.position);
    lu.uLDir.value.copy(camDir);
    lu.uLColor.value.set(col.x, col.y, col.z).multiplyScalar(lightOn ? PEAK : 0);
    lu.uLCosOuter.value = Math.cos(spot.angle);
    lu.uLCosInner.value = Math.cos(spot.angle * (1 - spot.penumbra));
    lu.uLDist.value = spot.distance;
    lu.uFPos.value.copy(st.fill.position);
    lu.uFColor.value.set(col.x, col.y, col.z).multiplyScalar(lightOn ? FILL : 0);
    lu.uFDist.value = st.fill.distance;
    lu.uTime.value = fxTime;
    lu.uCamPos.value.copy(camera.position);

    // ---- visibility: rooms reachable from the camera's room through open doorways, by distance
    const cx = camera.position.x, cz = camera.position.z;
    const here = roomAt(levelData, { x: cx, z: cz });
    const vis = visibleRooms(world, here?.id ?? null, cx, cz, TIER[st.quality].cull, TIER[st.quality].depth);
    for (const r of st.level.rooms) r.group.visible = vis.has(r.id);
    for (const d of st.level.doorGroups) d.group.visible = vis.has(d.a) || vis.has(d.b);

    // ---- self-lit: nearest LEDs become tiny lights; the dark-adapted eye
    const led = st.level.leds
      .map((l) => ({ l, d: l.pos.distanceToSquared(camera.position) }))
      .filter((o) => o.d < 15 * 15 && o.l.level > 0.02 && (!here || o.l.roomId === here.id))
      .sort((a, b) => a.d - b.d);
    st.ledLights.forEach((L, i) => {
      const o = led[i];
      if (!o) { L.intensity = 0; return; }
      L.position.copy(o.l.pos);
      L.color.copy(o.l.color);
      L.intensity = 0.05 * o.l.level;
    });
    // ---- egress markers: flicker, and only in rooms being drawn
    st.markers.update(fxTime, (id) => vis.has(id), camera.position, camera.fov, st.post.sceneRT.height, (roomId) => world.relays.some((r) => r.thrown && levelData.def.relays.find((d) => d.id === r.id)?.roomId === roomId));
    // ---- dark adaptation (a material term on room surfaces; zero while anything is lit)
    {
      const a = Number.isFinite(adaptParam) ? Math.min(1, Math.max(0, adaptParam)) : adapt.level;
      const k = a * a * (3 - 2 * a);
      adaptUniforms.uAdapt.value = fullbright || anyLit || deathAt >= 0 ? 0 : ADAPT_STRENGTH * k * adaptScale * adaptGain;
      adaptUniforms.uAdaptFrame.value = (adaptUniforms.uAdaptFrame.value + 1) % 97;
    }
    st.dark.position.copy(camera.position);
    st.dark.intensity = fullbright ? 0 : 0.012 * settings.gamma * settings.gamma * sceneCut;
    st.hemi.intensity = fullbright ? 2.2 : 0;
    st.level.update(world, fxTime);


    const air = roomAir(here);

    // ---- creatures
    if (world.hunters.length !== st.creatures.length) {
      for (const c of st.creatures) { st.scene.remove(c.object); c.dispose(); }
      st.creatures = world.hunters.map(() => {
        let c: CreatureHandle;
        try { c = st.creatureFactory ? st.creatureFactory({ quality: st.quality }) : fallbackCreature(); }
        catch (e) { console.warn('[render] createCreature failed', e); c = fallbackCreature(); }
        c.object.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
        st.scene.add(c.object);
        return c;
      });
    }
    const posed = debug && poseHunter && deathAt < 0 ? poseHunter : null;
    if (posed) poseGait += (fxDt * posed.speed * Math.PI) / 1.3;
    world.hunters.forEach((h, i) => {
      const c = st.creatures[i]; if (!c) return;
      const rid = posed && i === 0 ? roomAt(levelData, { x: posed.x, z: posed.z })?.id ?? null : h.roomId;
      c.object.visible = deathAt >= 0 || (rid ? vis.has(rid) : true);
    });
    world.hunters.forEach((h, i) => {
      // during the death the creature is posed by a proxy (the world stays untouched)
      let hs: HunterState = h;
      if (deathAt >= 0 && i === 0 && deathHunter) {
        const pos = { x: deathHunter.x, z: deathHunter.z };
        hs = { ...h, pos, prevPos: pos, facing: deathHunter.facing, prevFacing: deathHunter.facing, vel: { x: 0, z: 0 }, mode: 'attack', modeTime: 0.2 } as HunterState;
        (hs as HunterState & { posture?: string }).posture = 'windup';
      } else if (posed && i === 0) {
        const pos = { x: posed.x, z: posed.z };
        const f = vmath.forwardOf(posed.facing);
        hs = { ...h, pos, prevPos: pos, facing: posed.facing, prevFacing: posed.facing, vel: { x: f.x * posed.speed, z: f.z * posed.speed }, mode: posed.mode, modeTime: 5, gaitPhase: poseGait, roomId: roomAt(levelData, pos)?.id ?? h.roomId } as HunterState;
        Object.assign(hs, { posture: posed.posture, moveSpeed: posed.speed, headYaw: posed.facing, staggerDir: null });
      }
      try { st.creatures[i]!.update(hs, alpha, fxDt, events, camera.position); } catch (e) { console.warn('[render] creature update', e); }
    });

    // ---- eyeshine: only on lit frames, dish facing us, in line of sight, beyond where the real dish reads
    st.shine.visible = false;
    {
      const c = st.creatures[0], h = world.hunters[0];
      const head = c?.object.getObjectByName('head');
      if (c && h && head && lightOn && deathAt < 0 && c.object.visible) {
        const dish = head.localToWorld(tmpShine.set(0, 0.095, -0.29));
        const fwd = tmpShine2.set(0, 0, -1).transformDirection(head.matrixWorld);
        const to = tmpShine3.copy(camera.position).sub(dish);
        const d = to.length(); to.divideScalar(d || 1);
        const facing = fwd.dot(to);
        if (d > 5 && d < 40 && facing > 0.64 && levelData.collision.lineOfSight({ x: camera.position.x, z: camera.position.z }, { x: dish.x, z: dish.z })) {
          const k = Math.min(1, energy / (reduced ? 0.3 : 1)) * smoothstep(0.64, 0.85, facing) * smoothstep(5, 10, d) * (1 - smoothstep(34, 40, d)) * (reduced ? 0.45 : 1);
          (st.shine.material as THREE.SpriteMaterial).color.setRGB(0.62 * k, 0.68 * k, 0.74 * k);
          st.shine.position.copy(dish);
          st.shine.visible = k > 0.01;
        }
      }
    }

    // ---- particles, water, breath
    st.fx.setMoteDensity(air.motes);
    const pl = world.player;
    const mouth = tmpV.copy(camera.position).add(new THREE.Vector3(0, -0.08, 0));
    st.fx.breathe(fxDt, air.cold && pl.alive, 1 + (1 - pl.stamina) * 1.6 + (pl.mode === 'run' ? 0.8 : 0), mouth, camDir.clone().setY(0).normalize());
    st.fx.update(fxDt, camera, { core: fs.core, reduced, muzzle, dir: camDir, visible: lightOn && (newShot || shotAge < 0.05 || deathFlash || deathFlashUsed), variant: w.shotsFired % 4, scale: reduced ? 0.035 : 0.06 });
    if (st.water) {
      const wr = st.water.rect;
      st.water.active = cx > wr.x0 - 12 && cx < wr.x1 + 12 && cz > wr.z0 - 12 && cz < wr.z1 + 12;
      if (st.water.active) {
        const sp = Math.hypot(pl.vel.x, pl.vel.z);
        if (sp > 0.1 && here?.acoustics.floor === 'water') st.water.drop(pl.pos.x, pl.pos.z, 0.18, -0.04 * sp);
        for (const h of world.hunters) { const hs = Math.hypot(h.vel.x, h.vel.z); if (hs > 0.1 && h.roomId === 'flooded_hall') st.water.drop(h.pos.x, h.pos.z, 0.25, -0.06 * hs); }
      }
      st.water.update(gl, fxDt, fxTime);
    }

    // ---- planar floor reflection (flash frames only)
    const post = st.post;
    reflUniforms.uReflStrength.value = 0;
    if (st.reflRT && !fullbright) {
      // flash frames: the lit room in the puddles; dark frames: only the LEDs, stretched into smears
      if (renderReflection(st, !lightOn)) {
        reflUniforms.uReflMap.value = st.reflRT.texture;
        reflUniforms.uReflStrength.value = 1;
      }
    }
    const callsRefl = gl.info.render.calls, trisRefl = gl.info.render.triangles;
    // ---- main pass
    gl.setRenderTarget(post.sceneRT);
    gl.setClearColor(0x000000, 1);
    gl.clear(true, true, false);
    camera.layers.set(0);
    gl.render(st.scene, camera);
    const callsMain = gl.info.render.calls - callsRefl, trisMain = gl.info.render.triangles - trisRefl;
    // viewmodel: same view, depth squashed into the first 4 % of the range so it never clips into a
    // wall, while the world's depth survives for the haze (and marks gun pixels for the afterimage)
    vmCam.position.copy(camera.position); vmCam.quaternion.copy(camera.quaternion);
    vmCam.projectionMatrix.makePerspective(-1, 1, 1, -1, 0.01, 10);
    { const t = 0.01 * Math.tan((VM_FOV * Math.PI) / 360); vmCam.projectionMatrix.makePerspective(-t * camera.aspect, t * camera.aspect, t, -t, 0.01, 10); }
    vmCam.projectionMatrix.premultiply(DEPTH_SQUASH);
    vmCam.projectionMatrixInverse.copy(vmCam.projectionMatrix).invert();
    vmCam.layers.set(1);
    gl.render(st.scene, vmCam);
    const callsVm = gl.info.render.calls - callsRefl - callsMain, trisVm = gl.info.render.triangles - trisRefl - trisMain;

    // ---- haze + bloom only while something is lit/hot
    const hazeOn = lightOn && !fullbright && TIER[st.quality].haze;
    if (hazeOn) post.haze(gl, camera, air.haze, air.mist);
    else post.hazeValid = false;
    if (TIER[st.quality].bloom && (anyLit || st.fx.hot > 0.3) && !fullbright) post.bloom(gl, reduced ? 2.0 : 1.1, hazeOn);
    else post.bloomValid = false;

    // ---- afterimage memory
    const exposure = 1.0 * (reduced || fullbright ? 1 : 1 + 0.55 * Math.max(fs.core, arcCore));
    const shotId = deathFlashUsed && deathFlashAt > 0 ? -2 : w.shotsFired;
    const ageNow = deathFlashUsed && deathFlashAt > 0 ? (dnow - deathFlashAt) / 1000 : shotAge;
    const arcKey = -100 - arcCount;
    const wantShotCapture = !fullbright && lightOn && dimShot !== w.shotsFired && capturedFor !== shotId && ageNow >= peakAge(reduced) - 1e-4;
    const wantArcCapture = !fullbright && arcOn && capturedFor !== arcKey && fxTime - arcStart >= ARC_PEAK_AGE(reduced) - 1e-4;
    const wantCapture = wantShotCapture || wantArcCapture;
    const reproj = Number.isFinite(memReprojParam) ? memReprojParam : 1;
    if (wantCapture) {
      // a new flash replaces the memory; the old one is not blended in
      post.capture(gl, { exposure, gain: reduced ? 1.0 : 0.6, hazeOn, bloomStr: reduced ? 0.03 : 0.08, near: camera.near, far: camera.far, creature: creatureMaskTarget(st) });
      capturedFor = wantArcCapture && !wantShotCapture ? arcKey : shotId;
      memAge = 0; memReduced = reduced;
      memQuat.copy(camera.quaternion); memPos.copy(camera.position);
      memTan.set(Math.tan((camera.fov * Math.PI) / 360) * camera.aspect, Math.tan((camera.fov * Math.PI) / 360));
    } else if (memAge < MEM_LIFE) memAge += fxDt;
    else if (memAge < 1e8) memAge = 1e9;

    // ---- composite
    // composited with max(): it only shows where it is brighter than the fading scene. While the live light is
    // still up the memory stays out of it: its blur (and the 8 px re-projection grid) would otherwise paint the lit
    // wall over a thin dark figure in the flash frame itself. It takes over as the light dies (the crossover is
    // smooth: the shots --seq luminance check counts no extra rise).
    const memVisible = 1 - smoothstep(0.05, 0.6, Math.max(fs.core, arcCore));
    post.composite(gl, {
      exposure, bloomStr: reduced ? 0.03 : 0.08, dirtStr: reduced ? 0 : 0.6 * fs.core, ca: reduced ? 0.0 : 0.002 + 0.008 * fs.core, hazeOn,
      sceneGain: sceneCut, memVisible: memAge < MEM_LIFE ? memVisible : 0, memAge, memReproj: reproj, reduced,
      curCam: camera, memQuat, memPos, memTan, memGain: memAge < MEM_LIFE ? memoryCurve(memAge, memReduced) : 0, grain: 0.032, gamma: settings.gamma, vignette: 0.5, tonemap: 1, fullbright,
    });

    // ---- stats
    stats.calls = gl.info.render.calls; stats.triangles = gl.info.render.triangles; stats.flash = lightOn;
    stats.cpuMs = performance.now() - cpu0;
    if (lightOn && fs.core > 0.5) { Object.assign(flashStats, { calls: gl.info.render.calls, triangles: gl.info.render.triangles, points: gl.info.render.points, lines: gl.info.render.lines, shadowPlusReflCalls: callsRefl, shadowPlusReflTris: trisRefl, mainCalls: callsMain, mainTris: trisMain, viewmodelCalls: callsVm, viewmodelTris: trisVm }); }
    if (overlay && now - overlayT > 250) {
      overlayT = now;
      overlay.textContent = `${st.quality}  ${stats.frameMs.toFixed(1)} ms/frame  cpu ${stats.cpuMs.toFixed(1)} ms\ncalls ${stats.calls}  tris ${stats.triangles}${lightOn ? '  FLASH' : ''}\nlast flash frame: calls ${flashStats.calls}  tris ${flashStats.triangles}\nroom ${here?.id ?? '-'}  mem ${memAge < MEM_LIFE ? memAge.toFixed(2) : '-'}  adapt ${adapt.level.toFixed(2)}  egress ${st.markers.litCount}`;
    }
  }

  /** the hunter as it is in this flash frame, for the afterimage's creature mask (null when it is not drawn) */
  function creatureMaskTarget(st: Stage): { root: THREE.Object3D; camera: THREE.Camera } | null {
    const c = st.creatures[0];
    if (!c || !c.object.visible || !c.object.parent || deathAt >= 0) return null;
    return { root: c.object, camera };
  }

  /** BFS over doorways from the camera's room; closed doors stop it (their leaves still draw). */
  const adjacency = new Map<string, { to: string; index: number; at: { x: number; z: number } }[]>();
  function buildAdjacency(): void {
    adjacency.clear();
    levelData.def.doorways.forEach((d, index) => {
      for (const [a, b] of [[d.a, d.b], [d.b, d.a]] as const) {
        let l = adjacency.get(a); if (!l) adjacency.set(a, (l = []));
        l.push({ to: b, index, at: d.at });
      }
    });
  }
  buildAdjacency();
  function visibleRooms(world: World, start: string | null, cx: number, cz: number, maxDist: number, maxDepth: number): Set<string> {
    const out = new Set<string>();
    if (!start) {
      for (const r of levelData.def.rooms) {
        const dx = Math.max(r.rect.x0 - cx, 0, cx - r.rect.x1), dz = Math.max(r.rect.z0 - cz, 0, cz - r.rect.z1);
        if (dx * dx + dz * dz < 36) out.add(r.id);
      }
      return out;
    }
    out.add(start);
    let frontier = [start];
    for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
      const next: string[] = [];
      for (const r of frontier) for (const e of adjacency.get(r) ?? []) {
        if (out.has(e.to)) continue;
        const st = doorAt(world.doors, e.index);
        const hasDoor = !!levelData.def.doorways[e.index]!.door;
        if (hasDoor && (!st || st.openAmount < 0.02)) continue;
        if (Math.hypot(e.at.x - cx, e.at.z - cz) > maxDist) continue;
        out.add(e.to); next.push(e.to);
      }
      frontier = next;
    }
    return out;
  }

  const reflPlane = new THREE.Plane();
  const clipPlane = new THREE.Vector4();
  const qv = new THREE.Vector4();
  const blackTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); blackTex.needsUpdate = true;
  function renderReflection(st: Stage, selfLitOnly: boolean): boolean {
    const rt = st.reflRT!;
    // reflective materials that are not floors (the machine-hall catwalk grate) are drawn into this
    // target: they must not sample it while it is bound (WebGL feedback loop)
    reflUniforms.uReflMap.value = blackTex;
    // mirror the camera in y = 0 (three's Reflector maths, oblique near plane on the floor)
    const normal = new THREE.Vector3(0, 1, 0);
    const camPos = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
    const rot = new THREE.Matrix4().extractRotation(camera.matrixWorld);
    const view = new THREE.Vector3(0, 0, 0).sub(camPos);
    if (view.dot(normal) > 0) return false;
    view.reflect(normal).negate();
    const look = new THREE.Vector3(0, 0, -1).applyMatrix4(rot).add(camPos);
    const target = new THREE.Vector3().sub(look).reflect(normal).negate();
    reflCam.position.copy(view);
    reflCam.up.set(0, 1, 0).applyMatrix4(rot).reflect(normal);
    reflCam.lookAt(target);
    reflCam.far = camera.far;
    reflCam.updateMatrixWorld();
    reflCam.projectionMatrix.copy(camera.projectionMatrix);
    reflUniforms.uReflMatrix.value.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1).multiply(reflCam.projectionMatrix).multiply(reflCam.matrixWorldInverse);
    reflPlane.setFromNormalAndCoplanarPoint(normal, new THREE.Vector3());
    reflPlane.applyMatrix4(reflCam.matrixWorldInverse);
    clipPlane.set(reflPlane.normal.x, reflPlane.normal.y, reflPlane.normal.z, reflPlane.constant);
    const pm = reflCam.projectionMatrix;
    qv.x = (Math.sign(clipPlane.x) + pm.elements[8]!) / pm.elements[0]!;
    qv.y = (Math.sign(clipPlane.y) + pm.elements[9]!) / pm.elements[5]!;
    qv.z = -1.0;
    qv.w = (1.0 + pm.elements[10]!) / pm.elements[14]!;
    clipPlane.multiplyScalar(2.0 / clipPlane.dot(qv));
    pm.elements[2] = clipPlane.x; pm.elements[6] = clipPlane.y; pm.elements[10] = clipPlane.z + 1.0 - 0.003; pm.elements[14] = clipPlane.w;
    reflCam.projectionMatrixInverse.copy(pm).invert();
    if (selfLitOnly) {
      const lit = st.level.leds.some((l) => l.level > 0.02) || st.markers.litCount > 0;
      if (!lit) return false;
      for (const l of st.level.leds) l.halo.scale.y *= 3.5;
      reflCam.layers.set(SELF_LIT_LAYER);
      gl.setRenderTarget(rt);
      gl.setClearColor(0x000000, 1);
      gl.clear(true, true, false);
      gl.render(st.scene, reflCam);
      for (const l of st.level.leds) l.halo.scale.y /= 3.5;
      return true;
    }
    for (const f of st.level.floorMeshes) f.visible = false;
    st.fx.flashSprite.visible = false;
    const here = roomAt(levelData, { x: camPos.x, z: camPos.z });
    const saved = st.level.rooms.map((r) => r.group.visible);
    for (const r of st.level.rooms) r.group.visible = r.group.visible && (!here || r.id === here.id);
    reflCam.layers.set(0);
    gl.setRenderTarget(rt);
    gl.setClearColor(0x000000, 1);
    gl.clear(true, true, false);
    reflUniforms.uReflStrength.value = 0;
    gl.render(st.scene, reflCam);
    for (const f of st.level.floorMeshes) f.visible = true;
    st.level.rooms.forEach((r, i) => { r.group.visible = saved[i]!; });
    return true;
  }

  return {
    render,
    resize(w: number, h: number): void {
      width = Math.max(1, w); height = Math.max(1, h);
      if (stage) applySize(stage);
    },
    setSettings(s: Settings): void {
      const prev = settings;
      settings = readSettings(s);
      adaptScale = readAdaptScale(s);
      camera.fov = settings.fov;
      camera.updateProjectionMatrix();
      if (!stage || stage.quality !== settings.quality) ensureStage();
      else if (prev.fov !== settings.fov) applySize(stage);
    },
    setFullbright(on: boolean): void { fullbright = on; },
    dispose(): void {
      if (stage) disposeStage(stage);
      stage = null;
      overlay?.remove();
      gl.dispose();
    },
  };
}
