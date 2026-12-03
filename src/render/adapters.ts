/**
 * Integration with the creature and viewmodel modules (owned by another engineer). Until their
 * modules exist (or if they fail to load) a capsule hunter and a box pistol stand in behind the
 * same interface. Their modules are discovered at build time with import.meta.glob, so a missing
 * file is never a build error, and loaded lazily so a broken one cannot take the renderer down.
 */
import * as THREE from 'three';
import { DT, type HunterState, type SimEvent, type World } from '../sim';
import type { Quality } from './util';

export interface CreatureHandle {
  object: THREE.Object3D;
  update(h: HunterState, alpha: number, dt: number, events: SimEvent[], cameraPos: THREE.Vector3): void;
  dispose(): void;
}
export interface ViewmodelHandle {
  object: THREE.Object3D;
  muzzleWorld(out: THREE.Vector3): THREE.Vector3;
  update(world: World, alpha: number, dt: number, events: SimEvent[]): void;
  kick: { pitch: number; yaw: number; roll: number; z: number };
  dispose(): void;
}
type CreatureModule = { createCreature?: (o: { quality: Quality }) => CreatureHandle };
type ViewmodelModule = { createViewmodel?: (o: { quality: Quality }) => ViewmodelHandle };

const creatureMods = import.meta.glob('./creature/index.ts');
const viewmodelMods = import.meta.glob('./viewmodel/index.ts');

export async function loadCreatureFactory(): Promise<((o: { quality: Quality }) => CreatureHandle) | null> {
  const f = creatureMods['./creature/index.ts'];
  if (!f) return null;
  try { const m = (await f()) as CreatureModule; return typeof m.createCreature === 'function' ? m.createCreature : null; }
  catch (e) { console.warn('[render] creature module failed to load, keeping the fallback', e); return null; }
}
export async function loadViewmodelFactory(): Promise<((o: { quality: Quality }) => ViewmodelHandle) | null> {
  const f = viewmodelMods['./viewmodel/index.ts'];
  if (!f) return null;
  try { const m = (await f()) as ViewmodelModule; return typeof m.createViewmodel === 'function' ? m.createViewmodel : null; }
  catch (e) { console.warn('[render] viewmodel module failed to load, keeping the fallback', e); return null; }
}

/** Fallback hunter: a tall dark capsule with a narrow head, standing on its interpolated position. */
export function fallbackCreature(): CreatureHandle {
  const g = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ color: 0x15130f, roughness: 0.55, metalness: 0.1 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.34, 1.45, 4, 12), mat);
  body.position.y = 1.15; body.scale.set(1, 1, 0.7);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 10), mat);
  head.position.set(0, 2.15, -0.08); head.scale.set(0.8, 1.3, 1);
  const armGeo = new THREE.CapsuleGeometry(0.07, 1.1, 3, 6);
  const armL = new THREE.Mesh(armGeo, mat), armR = new THREE.Mesh(armGeo, mat);
  armL.position.set(-0.42, 1.25, -0.05); armR.position.set(0.42, 1.25, -0.05);
  g.add(body, head, armL, armR);
  g.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  return {
    object: g,
    update(h, alpha) {
      g.position.set(h.prevPos.x + (h.pos.x - h.prevPos.x) * alpha, 0, h.prevPos.z + (h.pos.z - h.prevPos.z) * alpha);
      let df = h.facing - h.prevFacing;
      while (df > Math.PI) df -= Math.PI * 2;
      while (df < -Math.PI) df += Math.PI * 2;
      g.rotation.y = h.prevFacing + df * alpha;
      const sway = Math.sin(h.gaitPhase) * 0.12;
      armL.rotation.x = sway; armR.rotation.x = -sway;
    },
    dispose() { body.geometry.dispose(); head.geometry.dispose(); armGeo.dispose(); mat.dispose(); },
  };
}

/** Fallback gun: a blocky pistol in camera space with a sprung recoil. */
export function fallbackViewmodel(): ViewmodelHandle {
  const g = new THREE.Group();
  const dark = new THREE.MeshStandardMaterial({ color: 0x1b1c1e, roughness: 0.45, metalness: 0.8 });
  const grip = new THREE.MeshStandardMaterial({ color: 0x0d0d0d, roughness: 0.8, metalness: 0.1 });
  const skin = new THREE.MeshStandardMaterial({ color: 0x6b5446, roughness: 0.7, metalness: 0 });
  const slide = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.035, 0.2), dark); slide.position.set(0, 0.02, -0.06);
  const frame = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.02, 0.16), dark); frame.position.set(0, -0.005, -0.04);
  const handle = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.11, 0.045), grip); handle.position.set(0, -0.06, 0.02); handle.rotation.x = 0.25;
  const hand = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.08, 0.09), skin); hand.position.set(0.0, -0.07, 0.05); hand.rotation.x = 0.25;
  const gun = new THREE.Group(); gun.add(slide, frame, handle, hand);
  g.add(gun);
  g.position.set(0.17, -0.16, -0.32);
  g.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.receiveShadow = true; o.castShadow = false; } });
  const tip = new THREE.Vector3(0, 0.022, -0.17);
  const kick = { pitch: 0, yaw: 0, roll: 0, z: 0 };
  let rec = 0, recV = 0, lastShots = -1;
  return {
    object: g, kick,
    muzzleWorld(out) { gun.updateWorldMatrix(true, false); return out.copy(tip).applyMatrix4(gun.matrixWorld); },
    update(world, _alpha, dt, events) {
      if (lastShots < 0) lastShots = world.player.weapon.shotsFired;
      if (events.some((e) => e.type === 'shot')) { recV += 9; }
      lastShots = world.player.weapon.shotsFired;
      // critically damped-ish spring
      const k = 220, c = 22;
      const steps = Math.max(1, Math.ceil(dt / DT));
      const h = dt / steps;
      for (let i = 0; i < steps; i++) { recV += (-k * rec - c * recV) * h; rec += recV * h; }
      gun.position.z = rec * 0.05;
      gun.rotation.x = rec * 0.35;
      kick.pitch = rec * 0.025; kick.z = rec * 0.02; kick.roll = rec * 0.004;
      const rl = world.player.weapon.reloading ? Math.sin(Math.min(1, world.player.weapon.reloadTimer / 1.8) * Math.PI) : 0;
      g.position.y = -0.16 - rl * 0.08; g.rotation.z = rl * 0.5;
    },
    dispose() { for (const m of [slide, frame, handle, hand]) m.geometry.dispose(); dark.dispose(); grip.dispose(); skin.dispose(); },
  };
}
