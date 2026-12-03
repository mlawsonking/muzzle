/**
 * Standalone lab for the creature and the viewmodel (lab.html; not part of the game bundle).
 * A grey room, a shadow-casting point light placed like a muzzle flash, a synthetic HunterState you can
 * scrub, and the viewmodel with fake shot/reload events. `window.lab` is driven by scripts/lab-shots.cjs.
 */
import * as THREE from 'three';
import type { HunterMode, HunterState, SimEvent, World, PlayerState, WeaponState } from '../../sim/index';
import { createCreature } from '../creature/index';
import { createViewmodel } from '../viewmodel/index';

type Quality = 'low' | 'medium' | 'high';
type LightMode = 'flash' | 'lit' | 'dark' | 'flash+fill';

const canvas = document.getElementById('lab') as HTMLCanvasElement;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.setClearColor(0x000000, 1);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.05, 200);
camera.rotation.order = 'YXZ';
scene.add(camera);

const greyMat = new THREE.MeshStandardMaterial({ color: 0x6b6b6b, roughness: 0.92, metalness: 0.02 });
const wallMat = new THREE.MeshStandardMaterial({ color: 0x8c8a84, roughness: 0.9, metalness: 0.02 });
const floor = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), greyMat);
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);
const wall = new THREE.Mesh(new THREE.PlaneGeometry(60, 8), wallMat);
wall.position.set(0, 4, -14);
wall.receiveShadow = true;
scene.add(wall);
const sideWall = new THREE.Mesh(new THREE.PlaneGeometry(60, 8), wallMat);
sideWall.rotation.y = -Math.PI / 2;
sideWall.position.set(1.5, 4, -20);
sideWall.receiveShadow = true;
sideWall.visible = false;
scene.add(sideWall);

const flash = new THREE.SpotLight(0xffd9a0, 0, 90, 1.05, 0.7, 2);
flash.castShadow = true;
flash.shadow.mapSize.set(1024, 1024);
flash.shadow.bias = -0.002;
flash.shadow.normalBias = 0.02;
flash.shadow.camera.near = 0.05;
scene.add(flash, flash.target);
const hemi = new THREE.HemisphereLight(0xdde6ff, 0x3a342e, 0);
scene.add(hemi);
const key = new THREE.DirectionalLight(0xffffff, 0);
key.position.set(3, 6, 4);
key.castShadow = true;
key.shadow.mapSize.set(2048, 2048);
key.shadow.camera.left = -4; key.shadow.camera.right = 4; key.shadow.camera.top = 4; key.shadow.camera.bottom = -4;
scene.add(key, key.target);
const rim = new THREE.DirectionalLight(0xaabbff, 0);
rim.position.set(-4, 3, -5);
scene.add(rim);

function setLight(mode: LightMode, muzzle: THREE.Vector3, intensity = 60): void {
  flash.intensity = mode === 'flash' || mode === 'flash+fill' ? intensity : 0;
  flash.position.copy(muzzle);
  flash.target.position.copy(muzzle).add(camera.getWorldDirection(new THREE.Vector3()));
  flash.target.updateMatrixWorld();
  hemi.intensity = mode === 'lit' ? 1.1 : mode === 'flash+fill' ? 0.08 : 0;
  key.intensity = mode === 'lit' ? 2.2 : 0;
  rim.intensity = mode === 'lit' ? 1.6 : 0;
}

// ------------------------------------------------------------------ synthetic sim state
function makeHunter(): HunterState {
  return {
    id: 'h0', kind: 'auditor', pos: { x: 0, z: 0 }, prevPos: { x: 0, z: 0 }, facing: 0, prevFacing: 0, vel: { x: 0, z: 0 },
    mode: 'roam', gaitPhase: 0, alert: 0, targetPos: null, radius: 0.45, height: 2.4, roomId: null, modeTime: 0,
    desiredVel: { x: 0, z: 0 }, faceTarget: null, strideAccum: 0,
  };
}

export interface CreatureCell {
  mode: HunterMode;
  posture?: string;
  dist: number;
  speed?: number;
  /** seconds simulated before the frame */
  time?: number;
  /** movement direction (world yaw); default = toward the camera */
  moveYaw?: number;
  /** facing override (world yaw) */
  facing?: number;
  alert?: number;
  light?: LightMode;
  quality?: Quality;
  /** turntable: orbit camera around the creature */
  orbit?: { yaw: number; radius: number; height: number; lookY: number };
  /** camera offset from origin (default eye height 1.62 at origin looking -Z) */
  cam?: { x: number; y: number; z: number; yaw?: number; pitch?: number };
  events?: { at: number; type: 'stagger' | 'shot' | 'windup' }[];
  headYaw?: number;
  lateral?: number;
  wallBehind?: number;
  flashIntensity?: number;
  fov?: number;
  mat?: Record<string, number>;
  /** x of a side wall parallel to the view (receives the long raking shadow) */
  sideWall?: number;
}

const creatures = new Map<Quality, ReturnType<typeof createCreature>>();
function getCreature(q: Quality): ReturnType<typeof createCreature> {
  // a fresh instance each time keeps cells independent (the geometry is cached)
  const old = creatures.get(q);
  if (old) old.dispose();
  const c = createCreature({ quality: q });
  creatures.set(q, c);
  scene.add(c.object);
  return c;
}

function renderCreature(cell: CreatureCell): { info: string } {
  const q = cell.quality ?? 'high';
  for (const [k, c] of creatures) if (k !== q) { c.dispose(); creatures.delete(k); }
  const cr = getCreature(q);
  if (cell.mat) cr.object.traverse((o) => { const m = (o as THREE.Mesh).material as THREE.Material | undefined; if (m && (o as THREE.Mesh).isMesh) { Object.assign(m, cell.mat); m.needsUpdate = true; } });
  vm.object.visible = false;
  const dt = 1 / 60;
  const T = cell.time ?? 1.5;
  const speed = cell.speed ?? 0;
  camera.fov = cell.fov ?? 75;
  camera.aspect = canvas.width / canvas.height;
  camera.updateProjectionMatrix();
  const end = new THREE.Vector3(cell.lateral ?? 0, 0, -cell.dist);
  const camPos = new THREE.Vector3(0, 1.62, 0);
  if (cell.cam) camPos.set(cell.cam.x, cell.cam.y, cell.cam.z);
  const towardCam = Math.atan2(-(camPos.x - end.x), -(camPos.z - end.z));
  const myaw = cell.moveYaw ?? towardCam;
  const dir = new THREE.Vector3(-Math.sin(myaw), 0, -Math.cos(myaw));
  const h = makeHunter();
  h.mode = cell.mode;
  h.alert = cell.alert ?? 0.3;
  if (cell.posture) (h as unknown as { posture?: string }).posture = cell.posture;
  if (cell.headYaw !== undefined) (h as HunterState & { headYaw?: number }).headYaw = cell.headYaw;
  const start = end.clone().addScaledVector(dir, -speed * T);
  h.pos = { x: start.x, z: start.z }; h.prevPos = { ...h.pos };
  h.facing = h.prevFacing = cell.facing ?? (speed > 0 ? myaw : towardCam);
  const evs = [...(cell.events ?? [])].sort((a, b) => a.at - b.at);
  const steps = Math.round(T / dt);
  let tick = 0;
  for (let i = 0; i < steps; i++) {
    const t = i * dt;
    h.prevPos = { ...h.pos }; h.prevFacing = h.facing;
    h.vel = { x: dir.x * speed, z: dir.z * speed };
    h.pos = { x: h.pos.x + h.vel.x * dt, z: h.pos.z + h.vel.z * dt };
    h.gaitPhase += Math.PI * speed * dt / 1.3;
    h.modeTime += dt;
    const frame: SimEvent[] = [];
    while (evs.length && evs[0]!.at <= t) {
      const e = evs.shift()!;
      if (e.type === 'stagger') { h.mode = 'staggered'; h.modeTime = 0; frame.push({ type: 'hunter-stagger', tick, hunterId: 'h0' }, { type: 'hunter-hit', tick, hunterId: 'h0', point: { x: h.pos.x, y: 1.5, z: h.pos.z } }); }
      if (e.type === 'windup') { h.mode = 'attack'; h.modeTime = 0; frame.push({ type: 'hunter-attack-windup', tick, hunterId: 'h0' }); }
      if (e.type === 'shot') frame.push({ type: 'shot', tick, shot: { weaponId: 'pistol', time: t, origin: { x: 0, y: 1.5, z: 0 }, dir: { x: 0, y: 0, z: -1 }, hitPoint: null, hitKind: 'none', normal: null, hunterId: null } });
    }
    if (h.mode === 'staggered' || h.mode === 'attack') h.vel = { x: 0, z: 0 };
    cr.update(h, 1, dt, frame, camPos);
    tick++;
  }
  // camera
  if (cell.orbit) {
    const o = cell.orbit;
    const c = new THREE.Vector3(h.pos.x, 0, h.pos.z);
    camera.position.set(c.x + Math.sin(o.yaw) * o.radius, o.height, c.z + Math.cos(o.yaw) * o.radius);
    camera.lookAt(c.x, o.lookY, c.z);
  } else {
    camera.position.copy(camPos);
    camera.rotation.set(cell.cam?.pitch ?? 0, cell.cam?.yaw ?? 0, 0, 'YXZ');
    if (cell.cam?.yaw === undefined && cell.cam?.pitch === undefined) {
      camera.lookAt(h.pos.x, Math.min(1.25, 1.62), h.pos.z);
      // keep the horizon level like the game camera
      const e = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
      camera.rotation.set(e.x, e.y, 0, 'YXZ');
    }
  }
  camera.updateMatrixWorld(true);
  const muzzle = new THREE.Vector3(0.12, -0.12, -0.45).applyMatrix4(camera.matrixWorld);
  setLight(cell.light ?? 'flash', muzzle, cell.flashIntensity ?? 90);
  wall.position.z = -(cell.wallBehind ?? (cell.dist + 1.6));
  wall.visible = cell.wallBehind !== -1;
  sideWall.visible = cell.sideWall !== undefined;
  if (cell.sideWall !== undefined) { sideWall.position.x = cell.sideWall; sideWall.rotation.y = cell.sideWall > 0 ? -Math.PI / 2 : Math.PI / 2; }
  renderer.render(scene, camera);
  return { info: `${cr.debug.posture}${cr.debug.frozen ? ' (frozen)' : ''} ${cr.debug.gait} tris ${cr.triangles}` };
}

// ------------------------------------------------------------------ viewmodel
const vm = createViewmodel({ quality: 'high' });
camera.add(vm.object);
vm.object.visible = false;

function makeWorld(): World {
  const weapon: WeaponState = { weaponId: 'pistol', mag: 12, reloading: false, reloadTimer: 0, reloadStage: 0, cooldown: 0, flash: 0, shotsFired: 0, lastShotTime: -10 };
  const player: PlayerState = {
    pos: { x: 0, z: 0 }, prevPos: { x: 0, z: 0 }, vel: { x: 0, z: 0 }, yaw: 0, pitch: 0, prevYaw: 0, prevPitch: 0, eyeHeight: 1.62, prevEyeHeight: 1.62,
    radius: 0.3, mode: 'idle', crouching: false, stamina: 1, bobPhase: 0, noise: 0, strideAccum: 0, roomId: null, alive: true,
    interact: { kind: null, targetId: null, progress: 0 }, weapon, prevFire: false, prevReload: false, prevInteract: false,
  };
  const hunter = makeHunter();
  hunter.pos = { x: 0, z: -20 };
  return { seed: 1, tick: 0, time: 0, phase: 'playing', player, hunters: [hunter], brains: [], doors: [], relays: [], lift: { phase: 'unpowered', eta: 0, calledAt: 0, machineryTimer: 0 }, nextSoundId: 0, pendingSounds: [], stats: { shots: 0, hunterHits: 0, relays: 0, deathTime: 0, winTime: 0 }, doorsVersion: 0 } as unknown as World;
}

export interface GunCell {
  /** seconds since last shot (undefined = no shot) */
  shotAgo?: number;
  shots?: number;
  mag?: number;
  /** reload timer seconds (undefined = not reloading) */
  reloadAt?: number;
  light?: LightMode;
  mode?: 'idle' | 'walk' | 'run' | 'crouch';
  bobPhase?: number;
  /** inspect: third-person camera orbiting the viewmodel */
  inspect?: { yaw: number; pitch: number; dist: number };
  fear?: number;
  time?: number;
  reduced?: boolean;
}

function renderGun(cell: GunCell): { info: string } {
  for (const [, c] of creatures) c.object.visible = false;
  vm.object.visible = true;
  wall.visible = true;
  sideWall.visible = false;
  wall.position.z = -6;
  const w = makeWorld();
  vm.setSettings?.({ reducedFlash: !!cell.reduced });
  const p = w.player;
  p.mode = cell.mode ?? 'idle';
  const dt = 1 / 60;
  const T = cell.time ?? 1.2;
  const steps = Math.round(T / dt);
  const shotAt = cell.shotAgo !== undefined ? T - cell.shotAgo : -1;
  const reloadStart = cell.reloadAt !== undefined ? T - cell.reloadAt : -1;
  const stages: [number, 'mag-out' | 'mag-in' | 'slide' | 'done'][] = [[0.3, 'mag-out'], [1.05, 'mag-in'], [1.6, 'slide'], [1.8, 'done']];
  const speed = p.mode === 'run' ? 4.2 : p.mode === 'walk' ? 1.6 : p.mode === 'crouch' ? 0.8 : 0;
  p.weapon.mag = cell.mag ?? 12;
  if (cell.fear) { w.hunters[0]!.pos = { x: 0, z: -2.5 * (1 - cell.fear) - 1 }; w.hunters[0]!.alert = cell.fear; }
  let stageIdx = 0;
  for (let i = 0; i <= steps; i++) {
    const t = i * dt;
    const ev: SimEvent[] = [];
    w.time = t; w.tick = i;
    p.vel = { x: 0, z: -speed };
    p.bobPhase += Math.PI * speed * dt / (p.mode === 'run' ? 1.15 : p.mode === 'crouch' ? 0.55 : 0.75);
    if (cell.bobPhase !== undefined && i === steps) p.bobPhase = cell.bobPhase;
    p.weapon.flash = Math.max(0, p.weapon.flash - dt);
    if (shotAt >= 0 && Math.abs(t - shotAt) < dt / 2) {
      const nShots = cell.shots ?? 1;
      void nShots;
      p.weapon.flash = 0.09; p.weapon.shotsFired++; p.weapon.lastShotTime = t;
      ev.push({ type: 'shot', tick: i, shot: { weaponId: 'pistol', time: t, origin: { x: 0, y: 1.6, z: 0 }, dir: { x: 0, y: 0, z: -1 }, hitPoint: null, hitKind: 'none', normal: null, hunterId: null } });
    }
    if (reloadStart >= 0 && t >= reloadStart) {
      if (!p.weapon.reloading && stageIdx === 0) { p.weapon.reloading = true; p.weapon.reloadTimer = 0; ev.push({ type: 'reload', tick: i, stage: 'start' }); }
      else if (p.weapon.reloading) p.weapon.reloadTimer += dt;
      while (stageIdx < stages.length && p.weapon.reloading && p.weapon.reloadTimer >= stages[stageIdx]![0]) {
        const st = stages[stageIdx]![1];
        ev.push({ type: 'reload', tick: i, stage: st });
        if (st === 'mag-in') p.weapon.mag = 12;
        if (st === 'done') p.weapon.reloading = false;
        stageIdx++;
      }
    }
    vm.update(w, 1, dt, ev);
  }
  camera.fov = 75;
  camera.aspect = canvas.width / canvas.height;
  camera.updateProjectionMatrix();
  camera.position.set(0, 1.62, 0);
  camera.rotation.set(vm.kick.pitch, vm.kick.yaw, vm.kick.roll, 'YXZ');
  camera.updateMatrixWorld(true);
  const muzzle = vm.muzzleWorld(new THREE.Vector3());
  const lit = cell.light ?? 'dark';
  let flashOn = p.weapon.flash > 0 || lit === 'lit';
  if (cell.inspect) {
    // detach into the scene and orbit around it
    const o = cell.inspect;
    const cpos = new THREE.Vector3(0.05, 1.5, -0.35);
    const view = new THREE.PerspectiveCamera(35, canvas.width / canvas.height, 0.01, 50);
    view.position.set(cpos.x + Math.sin(o.yaw) * Math.cos(o.pitch) * o.dist, cpos.y + Math.sin(o.pitch) * o.dist, cpos.z + Math.cos(o.yaw) * Math.cos(o.pitch) * o.dist);
    view.lookAt(cpos);
    setLight(lit === 'dark' ? 'dark' : lit, muzzle);
    if (lit === 'lit') { key.position.set(view.position.x + 1, view.position.y + 2, view.position.z + 1); key.target.position.copy(cpos); }
    renderer.render(scene, view);
    key.position.set(3, 6, 4); key.target.position.set(0, 0, 0);
    return { info: 'inspect' };
  }
  setLight(flashOn ? (lit === 'lit' ? 'lit' : 'flash') : 'dark', muzzle);
  flashOn = false;
  renderer.render(scene, camera);
  return { info: `mag ${p.weapon.mag} kick ${vm.kick.pitch.toFixed(3)}` };
}

// ------------------------------------------------------------------ contact sheets
interface SheetCell { kind: 'creature' | 'gun'; cfg: CreatureCell | GunCell; label: string }
async function sheet(cells: SheetCell[], cols: number, cw: number, ch: number, title = ''): Promise<string> {
  const rows = Math.ceil(cells.length / cols);
  const head = title ? 28 : 0;
  const out = document.createElement('canvas');
  out.width = cols * cw; out.height = rows * ch + head;
  const g = out.getContext('2d')!;
  g.fillStyle = '#000'; g.fillRect(0, 0, out.width, out.height);
  if (title) { g.fillStyle = '#ddd'; g.font = 'bold 15px monospace'; g.fillText(title, 8, 19); }
  renderer.setSize(cw, ch, false);
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i]!;
    const r = c.kind === 'creature' ? renderCreature(c.cfg as CreatureCell) : renderGun(c.cfg as GunCell);
    const x = (i % cols) * cw, y = Math.floor(i / cols) * ch + head;
    g.drawImage(canvas, x, y, cw, ch);
    g.strokeStyle = '#333'; g.strokeRect(x + 0.5, y + 0.5, cw - 1, ch - 1);
    g.font = '12px monospace';
    g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillRect(x + 4, y + 4, Math.max(g.measureText(c.label).width, g.measureText(r.info).width) + 8, 34);
    g.fillStyle = '#e6e6e6'; g.fillText(c.label, x + 8, y + 18);
    g.fillStyle = '#9a9'; g.fillText(r.info, x + 8, y + 33);
    await new Promise((res) => setTimeout(res, 0));
  }
  return out.toDataURL('image/png');
}

// ------------------------------------------------------------------ interactive mode
const state: CreatureCell & { view: 'creature' | 'gun' } = { view: 'creature', mode: 'stalk', dist: 5, speed: 1.2, time: 2, light: 'flash+fill' };
const panel = document.getElementById('panel')!;
function control(label: string, el: HTMLElement): void { const l = document.createElement('label'); l.textContent = label + ' '; l.appendChild(el); panel.appendChild(l); }
function select(label: string, opts: string[], get: () => string, set: (v: string) => void): void {
  const s = document.createElement('select');
  for (const o of opts) { const op = document.createElement('option'); op.value = op.textContent = o; s.appendChild(op); }
  s.value = get(); s.onchange = () => { set(s.value); redraw(); };
  control(label, s);
}
function slider(label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void): void {
  const s = document.createElement('input'); s.type = 'range'; s.min = String(min); s.max = String(max); s.step = String(step); s.value = String(get());
  s.oninput = () => { set(Number(s.value)); redraw(); };
  control(label, s);
}
select('view', ['creature', 'gun'], () => state.view, (v) => { state.view = v as 'creature' | 'gun'; });
select('mode', ['dormant', 'roam', 'investigate', 'stalk', 'charge', 'staggered', 'search', 'attack'], () => state.mode, (v) => { state.mode = v as HunterMode; });
select('light', ['flash', 'flash+fill', 'lit', 'dark'], () => state.light ?? 'flash', (v) => { state.light = v as LightMode; });
slider('distance', 1, 14, 0.1, () => state.dist, (v) => { state.dist = v; });
slider('speed', 0, 6, 0.05, () => state.speed ?? 0, (v) => { state.speed = v; });
slider('time (gait)', 0.2, 4, 0.01, () => state.time ?? 1, (v) => { state.time = v; });
slider('orbit', -3.14, 3.14, 0.01, () => state.orbit?.yaw ?? 0, (v) => { state.orbit = v === 0 ? undefined : { yaw: v, radius: 4, height: 1.4, lookY: 1.1 }; });
let gunCell: GunCell = { light: 'dark' };
slider('gun: shotAgo', 0, 0.4, 0.005, () => gunCell.shotAgo ?? 0, (v) => { gunCell = { ...gunCell, shotAgo: v || undefined, light: 'flash' }; });
slider('gun: reload t', 0, 1.8, 0.01, () => gunCell.reloadAt ?? 0, (v) => { gunCell = { ...gunCell, reloadAt: v || undefined }; });
function redraw(): void {
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  if (state.view === 'creature') renderCreature(state); else renderGun(gunCell);
}
const params = new URLSearchParams(location.search);
if (!params.has('auto')) { window.addEventListener('resize', redraw); redraw(); } else panel.style.display = 'none';

(window as unknown as { lab: unknown }).lab = { ready: true, sheet, renderCreature, renderGun, renderer };
