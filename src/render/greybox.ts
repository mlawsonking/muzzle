/**
 * PROVISIONAL greybox renderer. Builds everything from Level data; owns no game state.
 * Total darkness by default: the only light is the muzzle flash (spikes on the sim flash
 * timer, ~90 ms). LEDs are unlit emissive dots. `setFullbright(true)` adds flat lighting.
 * The rendering/VFX engineer replaces this file; keep the Renderer contract.
 */
import * as THREE from 'three';
import type { Renderer } from '../game/contracts';
import type { Settings } from '../game/settings';
import { DT, WEAPONS, vmath, type Level, type SimEvent, type Vec2, type World } from '../sim';

const FLOOR_COLORS = { concrete: 0x6b6b6b, tile: 0x7a7d82, grate: 0x50585c, water: 0x2a4652 } as const;
const PROP_COLORS = { pillar: 0x777777, locker: 0x55606a, desk: 0x7a6a55, tank: 0x5d6b5d, crate: 0x7a6440, shelf: 0x6a6a60 } as const;
const LED_COLORS = { red: 0xff2a2a, green: 0x33ff66, amber: 0xffaa22, blue: 0x3388ff } as const;
const MUZZLE_PEAK = 60;

export function createGreyboxRenderer(canvas: HTMLCanvasElement, level: Level): Renderer {
  const gl = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  gl.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  gl.setClearColor(0x000000, 1);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.05, 200);
  camera.rotation.order = 'YXZ';
  scene.add(camera);

  const ambient = new THREE.AmbientLight(0xffffff, 0);
  const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 0);
  scene.add(ambient, hemi);
  const muzzle = new THREE.PointLight(0xffd9a0, 0, 45, 1.3);
  scene.add(muzzle);

  const disposables: { dispose(): void }[] = [];
  const mat = (color: number, side: THREE.Side = THREE.FrontSide): THREE.MeshStandardMaterial => {
    const m = new THREE.MeshStandardMaterial({ color, roughness: 0.9, metalness: 0.05, side });
    disposables.push(m);
    return m;
  };
  const wallMat = mat(0x8c8a84), ceilMat = mat(0x4a4a4a), lintelMat = mat(0x8c8a84), doorMat = mat(0x5a4a3a, THREE.DoubleSide);
  const floorMats = Object.fromEntries(Object.entries(FLOOR_COLORS).map(([k, c]) => [k, mat(c)])) as Record<keyof typeof FLOOR_COLORS, THREE.MeshStandardMaterial>;
  const propMats = Object.fromEntries(Object.entries(PROP_COLORS).map(([k, c]) => [k, mat(c)])) as Record<keyof typeof PROP_COLORS, THREE.MeshStandardMaterial>;

  const geo = new THREE.Group();
  scene.add(geo);
  const vplane = (a: Vec2, b: Vec2, normal: Vec2, y0: number, y1: number, m: THREE.Material): void => {
    const w = Math.hypot(b.x - a.x, b.z - a.z);
    const g = new THREE.PlaneGeometry(w, y1 - y0); disposables.push(g);
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set((a.x + b.x) / 2, (y0 + y1) / 2, (a.z + b.z) / 2);
    mesh.rotation.y = Math.atan2(normal.x, normal.z);
    geo.add(mesh);
  };
  for (const w of level.walls) vplane(w.a, w.b, w.normal, 0, w.height, wallMat);
  for (const l of level.lintels) vplane(l.a, l.b, l.normal, l.bottom, l.top, lintelMat);
  for (const f of level.floors) {
    const g = new THREE.PlaneGeometry(f.rect.x1 - f.rect.x0, f.rect.z1 - f.rect.z0); disposables.push(g);
    const m = new THREE.Mesh(g, floorMats[f.material]);
    m.rotation.x = -Math.PI / 2; m.position.set((f.rect.x0 + f.rect.x1) / 2, f.y, (f.rect.z0 + f.rect.z1) / 2);
    geo.add(m);
  }
  for (const c of level.ceilings) {
    const g = new THREE.PlaneGeometry(c.rect.x1 - c.rect.x0, c.rect.z1 - c.rect.z0); disposables.push(g);
    const m = new THREE.Mesh(g, ceilMat);
    m.rotation.x = Math.PI / 2; m.position.set((c.rect.x0 + c.rect.x1) / 2, c.y, (c.rect.z0 + c.rect.z1) / 2);
    geo.add(m);
  }
  for (const p of level.def.props) {
    const g = new THREE.BoxGeometry(p.rect.x1 - p.rect.x0, p.height, p.rect.z1 - p.rect.z0); disposables.push(g);
    const m = new THREE.Mesh(g, propMats[p.kind]);
    m.position.set((p.rect.x0 + p.rect.x1) / 2, p.height / 2, (p.rect.z0 + p.rect.z1) / 2);
    geo.add(m);
  }
  // doors: hinge at jamb a, swing toward room b
  const doorPivots = new Map<number, THREE.Group>();
  for (const f of level.doorFrames) {
    if (!f.hasDoor) continue;
    const w = Math.hypot(f.b.x - f.a.x, f.b.z - f.a.z);
    const g = new THREE.BoxGeometry(w - 0.04, f.height - 0.05, 0.06); disposables.push(g);
    const panel = new THREE.Mesh(g, doorMat);
    panel.position.set(w / 2, (f.height - 0.05) / 2, 0);
    const pivot = new THREE.Group();
    pivot.position.set(f.a.x, 0, f.a.z);
    pivot.rotation.y = Math.atan2(-(f.b.z - f.a.z), f.b.x - f.a.x);
    pivot.userData.base = pivot.rotation.y;
    // sign so that the door swings into room b
    const along = { x: (f.b.x - f.a.x) / w, z: (f.b.z - f.a.z) / w };
    const swingDir = along.x * f.normal.z - along.z * f.normal.x; // cross(along, normal).y sign
    pivot.userData.sign = swingDir > 0 ? -1 : 1;
    pivot.add(panel);
    geo.add(pivot);
    doorPivots.set(f.index, pivot);
  }
  // relays
  const relayMeshes = new Map<string, THREE.Mesh>();
  for (const r of level.def.relays) {
    const g = new THREE.BoxGeometry(0.6, 0.9, 0.25); disposables.push(g);
    const m = new THREE.MeshStandardMaterial({ color: 0x806030, emissive: 0x000000 }); disposables.push(m);
    const mesh = new THREE.Mesh(g, m);
    const f = vmath.forwardOf(r.facingYaw);
    mesh.position.set(r.pos.x - f.x * 0.3, 1.3, r.pos.z - f.z * 0.3);
    mesh.rotation.y = r.facingYaw;
    geo.add(mesh);
    relayMeshes.set(r.id, mesh);
  }
  // LEDs (unlit)
  const leds: { mesh: THREE.Mesh; period: number; mat: THREE.MeshBasicMaterial }[] = [];
  const ledGeo = new THREE.SphereGeometry(0.025, 8, 6); disposables.push(ledGeo);
  for (const l of level.def.leds) {
    const m = new THREE.MeshBasicMaterial({ color: LED_COLORS[l.color] }); disposables.push(m);
    const mesh = new THREE.Mesh(ledGeo, m);
    mesh.position.set(l.pos.x, l.pos.y, l.pos.z);
    scene.add(mesh);
    leds.push({ mesh, period: l.blinkPeriod, mat: m });
  }
  // hunter
  const hunterGeo = new THREE.CapsuleGeometry(0.4, 1.5, 4, 12); disposables.push(hunterGeo);
  const hunterMat = mat(0x1c1a19);
  const hunterMeshes: THREE.Mesh[] = [];

  let settings: Settings | null = null;
  let fullbright = false;

  return {
    render(world: World, alpha: number, _frameEvents: readonly SimEvent[]): void {
      const p = world.player;
      const x = p.prevPos.x + (p.pos.x - p.prevPos.x) * alpha;
      const z = p.prevPos.z + (p.pos.z - p.prevPos.z) * alpha;
      const eye = p.prevEyeHeight + (p.eyeHeight - p.prevEyeHeight) * alpha;
      const bob = p.mode === 'idle' ? 0 : Math.sin(p.bobPhase) * (p.mode === 'run' ? 0.045 : 0.025);
      camera.position.set(x, eye + bob, z);
      camera.rotation.y = p.prevYaw + vmath.wrapAngle(p.yaw - p.prevYaw) * alpha;
      camera.rotation.x = p.prevPitch + (p.pitch - p.prevPitch) * alpha;

      // muzzle flash from the sim timer (frozen if the sim is paused -> reliable screenshots)
      const w = WEAPONS[p.weapon.weaponId];
      const flash = Math.max(0, p.weapon.flash - alpha * DT) / w.flashDuration;
      const reduced = settings?.reducedFlash ?? false;
      muzzle.intensity = flash > 0 ? MUZZLE_PEAK * (reduced ? 0.3 : 1) * (reduced ? flash : flash * flash) : 0;
      const fwd = vmath.forwardOf(camera.rotation.y);
      muzzle.position.set(x + fwd.x * 0.5, eye - 0.15, z + fwd.z * 0.5);

      for (const d of world.doors) {
        const pivot = doorPivots.get(d.index);
        if (pivot) pivot.rotation.y = pivot.userData.base + pivot.userData.sign * d.openAmount * (Math.PI / 2) * 0.95;
      }
      for (const r of world.relays) {
        const m = relayMeshes.get(r.id)!.material as THREE.MeshStandardMaterial;
        m.emissive.setHex(r.thrown ? 0x331a00 : 0x000000);
      }
      for (const l of leds) l.mesh.visible = l.period <= 0 || (world.time % l.period) < l.period * 0.5;
      while (hunterMeshes.length < world.hunters.length) { const m = new THREE.Mesh(hunterGeo, hunterMat); scene.add(m); hunterMeshes.push(m); }
      world.hunters.forEach((h, i) => {
        const m = hunterMeshes[i]!;
        m.position.set(h.prevPos.x + (h.pos.x - h.prevPos.x) * alpha, 1.15, h.prevPos.z + (h.pos.z - h.prevPos.z) * alpha);
        m.rotation.y = h.facing;
      });
      ambient.intensity = fullbright ? 0.9 : 0;
      hemi.intensity = fullbright ? 1.2 : 0;
      gl.render(scene, camera);
    },
    resize(width: number, height: number): void {
      gl.setSize(width, height, false);
      camera.aspect = width / Math.max(1, height);
      camera.updateProjectionMatrix();
    },
    setSettings(s: Settings): void {
      settings = s;
      camera.fov = s.fov;
      camera.updateProjectionMatrix();
    },
    setFullbright(on: boolean): void { fullbright = on; },
    dispose(): void {
      for (const d of disposables) d.dispose();
      gl.dispose();
    },
  };
}
