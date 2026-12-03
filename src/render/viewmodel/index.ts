/**
 * First-person viewmodel: an original semi-automatic pistol held in two gloved hands.
 * Driven by `shot` / `reload` / dry-fire events and `player.weapon`; camera recoil is exposed via `kick`
 * for the world renderer to add to the camera. The object is a child of the camera (-Z forward).
 *
 * In darkness only the three tritium dots (and, when the slide locks back empty, an amber follower
 * glowing through the open action) are visible: that is the HUD.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { World, SimEvent } from '../../sim/index';
import { buildCasing, buildFlame, buildGun, buildHands, createMaterials, GRIP_AXIS, MAG_SEAT, SIGHT_Y, type Quality } from './build';

export interface Viewmodel {
  object: THREE.Object3D;
  muzzleWorld(out: THREE.Vector3): THREE.Vector3;
  update(world: World, alpha: number, dt: number, events: SimEvent[]): void;
  kick: { pitch: number; yaw: number; roll: number; z: number };
  /** optional: honours `reducedFlash` (smaller, dimmer, warmer flame, no white core) */
  setSettings?(s: { reducedFlash?: boolean }): void;
  dispose(): void;
}

/** damped spring on a scalar */
class Spring {
  x = 0; v = 0;
  constructor(public k: number, public zeta: number) {}
  step(target: number, dt: number): number {
    const c = 2 * Math.sqrt(this.k) * this.zeta;
    // two substeps for stability at low frame rates
    for (let i = 0; i < 2; i++) { const h = dt / 2; this.v += (-this.k * (this.x - target) - c * this.v) * h; this.x += this.v * h; }
    return this.x;
  }
}

const clamp = (x: number, a: number, b: number): number => (x < a ? a : x > b ? b : x);
const ss = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const wrap = (a: number): number => { while (a > Math.PI) a -= Math.PI * 2; while (a < -Math.PI) a += Math.PI * 2; return a; };

/**
 * Rest pose in camera space: the sight line passes through the eye, so the front dot sits level
 * between the rear pair at the screen centre, where hitscan shots land. Rear sight 29 cm from the eye.
 */
/**
 * Rest pose: drawn by the renderer with its own 50 degree projection. The rear sight sits at ~64 % of
 * screen height (below centre) so the middle of the frame is clear: the flash is for seeing, not for
 * looking at the gun. Hands and gun stay in the lower-central quarter; the forearms leave the frame
 * almost at once.
 */
const REST = new THREE.Vector3(0.004, -SIGHT_Y - 0.052, -0.36);
const VM_SCALE = 0.78;

/** Merge the static meshes of a group by material (gun parts are dozens of tiny pieces). */
function mergeStatic(g: THREE.Object3D): void {
  const byMat = new Map<THREE.Material, THREE.Mesh[]>();
  for (const c of [...g.children]) {
    const m = c as THREE.Mesh;
    if (!m.isMesh || m.children.length) continue;
    const mat = m.material as THREE.Material;
    let a = byMat.get(mat); if (!a) byMat.set(mat, (a = [])); a.push(m);
  }
  for (const [mat, ms] of byMat) {
    if (ms.length < 2) continue;
    const geos = ms.map((m) => {
      m.updateMatrix();
      let gg = m.geometry.clone().applyMatrix4(m.matrix);
      if (gg.index) gg = gg.toNonIndexed();
      for (const k of Object.keys(gg.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'uv') gg.deleteAttribute(k);
      if (!gg.attributes.uv) gg.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(gg.attributes.position!.count * 2), 2));
      gg.clearGroups();
      return gg;
    });
    const merged = mergeGeometries(geos, false);
    if (!merged) continue;
    for (const m of ms) g.remove(m);
    const mesh = new THREE.Mesh(merged, mat);
    mesh.renderOrder = Math.max(...ms.map((m) => m.renderOrder));
    g.add(mesh);
  }
}

export function createViewmodel(opts: { quality: 'low' | 'medium' | 'high' }): Viewmodel {
  const quality: Quality = opts.quality;
  const M = createMaterials(quality);
  const object = new THREE.Group();
  object.name = 'viewmodel';
  const sway = new THREE.Group(); // bob, sway, lowering
  const recoil = new THREE.Group(); // recoil, reload tilt; pivot near the wrist
  object.add(sway);
  sway.add(recoil);
  const gunParts = buildGun(M);
  const gun = gunParts.root;
  recoil.add(gun);
  // pivot recoil about the hands: put the gun's grip near the recoil group's origin
  recoil.position.set(0.0, -0.05, 0.03);
  gun.position.set(0, 0.05, -0.03);

  const hands = buildHands(quality);
  const handMesh = (g: THREE.BufferGeometry, m: THREE.Material, parent: THREE.Object3D): THREE.Mesh => {
    const o = new THREE.Mesh(g, m);
    o.castShadow = false; o.receiveShadow = false;
    parent.add(o);
    return o;
  };
  handMesh(hands.right, M.glove, gun);
  handMesh(hands.rightSleeve, M.sleeve, gun);
  const leftHand = new THREE.Group();
  gun.add(leftHand);
  handMesh(hands.left, M.glove, leftHand);
  handMesh(hands.leftSleeve, M.sleeve, leftHand);
  const rackHand = new THREE.Group();
  rackHand.visible = false;
  gun.add(rackHand);
  handMesh(hands.rack, M.glove, rackHand);
  handMesh(hands.rackSleeve, M.sleeve, rackHand);
  mergeStatic(gun); mergeStatic(gunParts.slide); mergeStatic(gunParts.trigger); mergeStatic(gunParts.mag);
  // muzzle flame: the renderer draws the one flame (a small hot bloom); this one stays hidden
  const flame = buildFlame(M);
  flame.root.position.copy(gunParts.muzzle.position);
  gun.add(flame.root);
  let flameT = 99, emberT = 99, reduced = false;
  // muzzle-gas fill light position (gun space): just ahead of and above the muzzle
  const fillLocal = new THREE.Vector3(0.006, 0.05, -0.2);
  const fillWorld = new THREE.Vector3();
  let fillIntensity = 0;
  const setFillFromCamera = (_r: unknown, _s: unknown, cam: THREE.Camera): void => {
    fillWorld.copy(fillLocal).applyMatrix4(gun.matrixWorld).applyMatrix4(cam.matrixWorldInverse);
    M.fill.uFillPos.value.copy(fillWorld);
  };

  // spare magazine carried by the left hand during the reload
  const spare = gunParts.mag.clone();
  spare.visible = false;
  gun.add(spare);
  const dropMag = gunParts.mag.clone();
  dropMag.visible = false;
  gun.add(dropMag);

  // casings
  const casings: { mesh: THREE.Group; vel: THREE.Vector3; ang: THREE.Vector3; t: number; live: boolean }[] = [];
  const casingGeos: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 2; i++) { // 2.5 shots/s, 0.8 s flight: two are never all in the air
    const c = buildCasing(M);
    casingGeos.push(...c.geos);
    c.mesh.visible = false;
    object.add(c.mesh);
    casings.push({ mesh: c.mesh, vel: new THREE.Vector3(), ang: new THREE.Vector3(), t: 0, live: false });
  }

  object.position.copy(REST);
  object.scale.setScalar(VM_SCALE);
  object.traverse((o) => { if ((o as THREE.Mesh).isMesh) o.onBeforeRender = setFillFromCamera as THREE.Object3D['onBeforeRender']; });

  // ---- state
  const kick = { pitch: 0, yaw: 0, roll: 0, z: 0 };
  const rz = new Spring(420, 0.5), rp = new Spring(300, 0.42), ry = new Spring(260, 0.5), rr = new Spring(240, 0.45), ry2 = new Spring(380, 0.6);
  const kp = new Spring(110, 0.85), ky = new Spring(140, 0.8), kr = new Spring(140, 0.7), kz = new Spring(200, 0.8);
  const lower = new Spring(60, 1.0);
  const swayX = new Spring(90, 0.8), swayY = new Spring(90, 0.8);
  const bobAmt = new Spring(40, 1.0);
  let slideT = 99; // seconds since the slide started cycling
  let slideLocked = false;
  let rackOffset = 0;
  let triggerT = 99;
  let dryT = 99;
  let seed = 1;
  const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  let time = 0;
  let magDropT = 99;
  let insertBump = 99;
  let prevYaw: number | null = null, prevPitch: number | null = null;

  const fireCasing = (): void => {
    const c = casings.find((k) => !k.live) ?? casings[0]!;
    c.live = true; c.t = 0; c.mesh.visible = true;
    gun.updateWorldMatrix(true, false);
    object.updateWorldMatrix(true, false);
    const p = gunParts.port.getWorldPosition(new THREE.Vector3());
    object.worldToLocal(p);
    c.mesh.position.copy(p);
    c.mesh.rotation.set(rnd() * 3, 0, Math.PI / 2);
    c.vel.set(1.5 + rnd() * 0.6, 1.3 + rnd() * 0.5, 0.25 + rnd() * 0.4);
    c.ang.set((rnd() - 0.5) * 50, (rnd() - 0.5) * 20, 25 + rnd() * 25);
  };

  const tmp = new THREE.Vector3();
  return {
    object,
    kick,
    muzzleWorld(out) {
      gunParts.muzzle.updateWorldMatrix(true, false);
      return gunParts.muzzle.getWorldPosition(out);
    },
    update(world, alpha, dtIn, events) {
      const dt = clamp(dtIn, 0, 0.1);
      time += dt;
      const p = world.player;
      const w = p.weapon;
      // ---- events
      for (const e of events) {
        if (e.type === 'shot') {
          const v = 0.85 + rnd() * 0.3;
          rz.v += 1.45 * v; rp.v += 13 * v; ry.v += (rnd() - 0.5) * 3.0; rr.v += (rnd() - 0.35) * 5;
          ry2.v += 0.15 * v;
          kp.v += 0.95 * v; ky.v += (rnd() - 0.5) * 0.25; kr.v += (rnd() - 0.5) * 0.35; kz.v += 0.5 * v;
          slideT = 0; triggerT = 0;
          // re-pose the flame: 3-5 irregular lobes around a forward core
          flameT = 0; emberT = 0;
          const nl = 3 + Math.floor(rnd() * 3), base = rnd() * Math.PI * 2;
          const sc = reduced ? 0.75 : 1;
          flame.core.visible = !reduced;
          flame.core.scale.set(1.4 + rnd() * 0.8, (0.05 + rnd() * 0.05) * sc, 1.4 + rnd() * 0.8);
          flame.core.rotation.set(-Math.PI / 2 + (rnd() - 0.5) * 0.1, 0, (rnd() - 0.5) * 0.1);
          flame.lobes.forEach((l, i) => {
            l.visible = i < nl;
            const a = base + (i / nl) * Math.PI * 2 + (rnd() - 0.5) * 0.9;
            const out = 1.05 + rnd() * 0.45; // angle away from the bore axis: a star around the muzzle
            l.rotation.set(0, 0, 0);
            l.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(Math.cos(a) * Math.sin(out), Math.sin(a) * Math.sin(out), -Math.cos(out)));
            l.scale.set(0.9 + rnd() * 0.9, (0.035 + rnd() * 0.045) * sc, 0.9 + rnd() * 0.9);
          });
          flame.root.rotation.z = rnd() * 6.28;
          flame.root.scale.setScalar(reduced ? 0.85 : 1);
          slideLocked = w.mag === 0;
          fireCasing();
        }
        if (e.type === 'reload' && e.stage === 'mag-out') magDropT = 0;
        if (e.type === 'reload' && e.stage === 'mag-in') { insertBump = 0; rp.v -= 3; }
        if (e.type === 'reload' && e.stage === 'slide') { slideLocked = false; slideT = 0.03; rz.v += 0.4; }
        if (e.type === 'sound' && e.sound.kind === 'dry-fire' && e.sound.source === 'player') { dryT = 0; triggerT = 0; }
      }
      slideT += dt; triggerT += dt; flameT += dt; emberT += dt; dryT += dt; magDropT += dt; insertBump += dt;
      if (w.mag === 0 && !w.reloading && w.shotsFired > 0 && slideT > 0.08) slideLocked = true;
      if (w.mag > 0 && !w.reloading) slideLocked = false;

      // ---- movement: bob, sway, lowering
      const speed = Math.hypot(p.vel.x, p.vel.z);
      const running = p.mode === 'run' && speed > 2.5;
      const low = lower.step(running && !w.reloading ? 1 : 0, dt);
      const moveAmt = bobAmt.step(clamp(speed / 1.6, 0, running ? 2.4 : 1.2), dt);
      const b = p.bobPhase;
      const bx = Math.sin(b) * 0.0065 * moveAmt;
      const by = -Math.abs(Math.sin(b)) * 0.0055 * moveAmt + 0.0022 * moveAmt;
      const breath = Math.sin(time * 1.4) * 0.0012;
      const yaw = p.prevYaw + wrap(p.yaw - p.prevYaw) * alpha, pitch = p.prevPitch + (p.pitch - p.prevPitch) * alpha;
      let dYaw = 0, dPitch = 0;
      if (prevYaw !== null && prevPitch !== null && dt > 0) { dYaw = wrap(yaw - prevYaw) / dt; dPitch = (pitch - prevPitch) / dt; }
      prevYaw = yaw; prevPitch = pitch;
      const sx = swayX.step(clamp(-dYaw * 0.006, -0.025, 0.025), dt);
      const sy = swayY.step(clamp(-dPitch * 0.005, -0.02, 0.02), dt);
      sway.position.set(bx + sx - low * 0.035, by + breath + sy - low * 0.07 + (p.crouching ? 0.006 : 0), low * 0.05);
      sway.rotation.set(-low * 0.62 + sy * 1.5, low * 0.55 + sx * 2.0, low * 0.45 + Math.sin(b) * 0.012 * moveAmt, 'YXZ');

      // ---- fear tremor: the hand shakes when the Auditor is close and attentive
      let fear = 0;
      const hnt = world.hunters[0];
      if (hnt) {
        const d = Math.hypot(hnt.pos.x - p.pos.x, hnt.pos.z - p.pos.z);
        fear = clamp((9 - d) / 7, 0, 1) * (0.35 + 0.65 * hnt.alert);
      }
      const trem = fear * 0.0028;
      const tx = (Math.sin(time * 47.1) * 0.5 + Math.sin(time * 61.7 + 1.3) * 0.3 + Math.sin(time * 23.3) * 0.2) * trem;
      const ty = (Math.sin(time * 53.9 + 0.7) * 0.5 + Math.sin(time * 37.1) * 0.5) * trem;

      // ---- reload choreography (timeline on the sim's reload timer)
      const rt = w.reloading ? w.reloadTimer : -1;
      // the rack is done with the gun brought back down and pushed out, so the overhand grip reads
      const rackPhase = w.reloading ? ss(1.12, 1.36, rt) * (1 - ss(1.6, 1.78, rt)) : 0;
      const tilt = w.reloading ? ss(0, 0.2, rt) * (1 - ss(1.62, 1.8, rt)) * (1 - 0.7 * rackPhase) : 0;
      // ---- recoil springs
      const z = rz.step(0, dt), pr = rp.step(0, dt), yr = ry.step(0, dt), ro = rr.step(0, dt);
      const lift = ry2.step(0, dt);
      const bump = insertBump < 0.12 ? Math.sin(insertBump / 0.12 * Math.PI) * 0.006 : 0;
      recoil.position.set(tilt * -0.04, -0.05 + lift * 0.08 + tilt * 0.035 + bump + (dryT < 0.1 ? -Math.sin(dryT / 0.1 * Math.PI) * 0.002 : 0), 0.03 + z * 0.4 + tilt * 0.05 - rackPhase * 0.05);
      recoil.rotation.set(pr * 0.06 + tilt * 0.32 + ty, yr * 0.03 + tilt * 0.25 + tx, ro * 0.03 - tilt * 0.75, 'YXZ');

      // camera kick for the world renderer
      kick.pitch = kp.step(0, dt) * 0.75;
      kick.yaw = ky.step(0, dt) * 0.5;
      kick.roll = kr.step(0, dt) * 0.3;
      kick.z = kz.step(0, dt) * 0.3;

      // ---- slide: cycles back 32 mm in ~22 ms, returns by ~75 ms; locks back on empty
      const travel = 0.032;
      let sl: number;
      if (slideT < 0.022) sl = travel * ss(0, 0.022, slideT);
      else if (slideLocked) sl = travel;
      else sl = travel * (1 - ss(0.022, 0.075, slideT));
      // reload rack (left hand pulls the slide past the lock, then lets it fly)
      rackOffset = 0;
      if (w.reloading && rt > 1.42 && rt < 1.6) rackOffset = ss(1.42, 1.56, rt) * (travel + 0.006 - (slideLocked ? travel : 0));
      gunParts.slide.position.z = Math.min(travel + 0.006, sl + rackOffset);
      gunParts.trigger.rotation.x = triggerT < 0.09 ? -Math.sin(Math.min(1, triggerT / 0.09) * Math.PI) * 0.28 : 0;

      // ---- empty cue: the follower glows amber through the open action
      const emptyGlow = slideLocked || (w.mag === 0 && w.reloading && rt < 1.05) ? 1 : 0;
      M.witness.emissiveIntensity += (emptyGlow * 2.4 - M.witness.emissiveIntensity) * Math.min(1, dt * 12);
      M.witnessHalo.opacity = M.witness.emissiveIntensity * 0.22;
      gunParts.witnessHalo.visible = M.witnessHalo.opacity > 0.002;

      // ---- magazine + left hand
      const seat = MAG_SEAT;
      const axis = GRIP_AXIS;
      const lh = leftHand.position.set(0, 0, 0);
      leftHand.rotation.set(0, 0, 0);
      leftHand.visible = true;
      rackHand.visible = false;
      spare.visible = false;
      dropMag.visible = false;
      gunParts.mag.visible = true;
      gunParts.mag.position.copy(seat);
      if (w.reloading) {
        // left hand leaves the grip, drops to the belt, returns with a fresh magazine, seats it, racks
        const away = ss(0.12, 0.4, rt) * (1 - ss(0.62, 0.9, rt));
        const toMag = ss(0.62, 0.9, rt) * (1 - ss(1.08, 1.22, rt));
        const toSlide = ss(1.12, 1.36, rt) * (1 - ss(1.6, 1.78, rt));
        lh.set(-0.02 * away, -0.17 * away, 0.08 * away);
        lh.addScaledVector(tmp.copy(axis), 0.16 * toMag * (1 - ss(0.88, 1.05, rt))).add(tmp.set(0.012 * toMag, -0.004 * toMag, 0));
        lh.add(tmp.set(0.018 * toSlide, 0.085 * toSlide, 0.022 * toSlide + rackOffset));
        leftHand.rotation.set(-0.35 * away + 0.12 * toSlide, 0.2 * away, -0.15 * toSlide, 'YXZ');
        // overhand rack: swap to the overhand pose as the hand arrives on the slide
        if (toSlide > 0.45) {
          leftHand.visible = false;
          rackHand.visible = true;
          const a = ss(0.45, 1, toSlide);
          rackHand.position.set(-0.01 * (1 - a), 0.035 * (1 - a), 0.02 * (1 - a) + gunParts.slide.position.z);
          rackHand.rotation.set(0.25 * (1 - a), 0, 0);
        }
        if (rt < 0.3) gunParts.mag.position.copy(seat);
        else gunParts.mag.visible = false;
        if (rt >= 0.3 && magDropT < 0.7) {
          dropMag.visible = true;
          const t = magDropT;
          dropMag.position.copy(seat).addScaledVector(axis, Math.min(t, 0.08) * 1.4 + Math.max(0, t - 0.08) ** 2 * 6);
          dropMag.rotation.set(Math.max(0, t - 0.08) * 2.5, 0, Math.max(0, t - 0.08) * 1.2);
        }
        if (rt > 0.62 && rt < 1.05) {
          spare.visible = true;
          const ins = ss(0.62, 1.05, rt);
          spare.position.copy(seat).addScaledVector(axis, 0.16 * (1 - ss(0.88, 1.05, rt)) + 0.08 * (1 - ins) * (1 - ss(0.62, 0.9, rt)));
          spare.position.y -= 0.17 * (1 - ss(0.62, 0.9, rt));
          spare.rotation.set(0.4 * (1 - ss(0.75, 0.95, rt)), 0, 0);
        }
        if (rt >= 1.05) gunParts.mag.visible = true;
      }

      // ---- casings (camera space ballistic; only seen for the 90 ms of flash)
      for (const c of casings) {
        if (!c.live) continue;
        c.t += dt;
        c.vel.y -= 9.8 * dt;
        c.mesh.position.addScaledVector(c.vel, dt);
        c.mesh.rotation.x += c.ang.x * dt; c.mesh.rotation.y += c.ang.y * dt; c.mesh.rotation.z += c.ang.z * dt;
        if (c.t > 0.8) { c.live = false; c.mesh.visible = false; }
      }
      // tritium is self-lit; nothing to do. Keep the halo subtle when the flash is up.
      M.halo.opacity = w.flash > 0 ? 0.2 : 0.5;
      // ---- flame (two frames), ember glow, muzzle-gas fill
      flame.root.visible = false;
      for (const l of flame.lobes) if (flameT >= 0.034) l.visible = false;
      if (flameT >= 0.034) flame.core.visible = false;
      const emb = emberT < 0.16 ? Math.pow(1 - emberT / 0.16, 2) : 0;
      M.ember.opacity = emb * (reduced ? 0.35 : 0.8);
      M.ember.color.setRGB(1.0, reduced ? 0.38 : 0.5, reduced ? 0.08 : 0.15);
      flame.ember.scale.setScalar((reduced ? 0.04 : 0.07) * (0.6 + emb * 0.6));
      const fl = clamp(w.flash / 0.09, 0, 1);
      fillIntensity = Math.pow(fl, 0.6) * (reduced ? 0.025 : 0.06);
      M.fill.uFillColor.value.setRGB(1.0, reduced ? 0.6 : 0.72, reduced ? 0.3 : 0.45).multiplyScalar(fillIntensity);
    },
    setSettings(st) { reduced = !!st.reducedFlash; },
    dispose() {
      object.removeFromParent();
      for (const g of flame.geos) g.dispose();
      for (const g of gunParts.geometries) g.dispose();
      for (const g of casingGeos) g.dispose();
      for (const m of M.all) m.dispose();
      for (const t of M.textures) t.dispose();
      // hand geometries are cached per quality and shared
    },
  };
}
