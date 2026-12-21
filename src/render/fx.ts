/**
 * Things in the air and on the walls: dust motes (lit only by the flash, shadowed by its shadow
 * map), gun smoke and impact dust that linger and are caught by the NEXT flash, sparks, chips of
 * debris that stay on the floor, persistent bullet holes (the player's breadcrumbs, metal ones
 * glow for a moment), breath vapour in cold rooms, and the muzzle-flash star itself.
 */
import * as THREE from 'three';
import type { ShotInfo } from '../sim';
import { LIGHT_GLSL, lightUniforms } from './lightcommon';
import { flashAtlas, smokeAtlas, Surf } from './textures';
import { rng, type Quality } from './util';

const COUNTS = { low: { motes: 700, smoke: 64, sparks: 120, debris: 96, holes: 128 }, medium: { motes: 1800, smoke: 128, sparks: 240, debris: 192, holes: 256 }, high: { motes: 3200, smoke: 160, sparks: 320, debris: 256, holes: 384 } } as const;

// ------------------------------------------------------------------------------------------------
const MOTE_VS = /* glsl */ `
${LIGHT_GLSL}
attribute float aSeed;
uniform float uBox; uniform float uScale; uniform float uDensity;
varying vec3 vCol; varying float vBokeh;
void main() {
  vec3 drift = vec3(sin(uTime * 0.11 + aSeed * 40.0), -0.6 + 0.3 * sin(aSeed * 91.0), cos(uTime * 0.09 + aSeed * 23.0)) * 0.05 * uTime;
  vec3 p = position * uBox + drift;
  p += vec3(sin(uTime * 0.7 + aSeed * 13.0), sin(uTime * 0.5 + aSeed * 7.0), cos(uTime * 0.6 + aSeed * 5.0)) * 0.04;
  vec3 wp = mod(p - uCamPos + 0.5 * uBox, uBox) + uCamPos - 0.5 * uBox;
  vec3 light = lcSpot(wp, 1.0) + lcFill(wp);
  // mostly back-scatter toward the viewer near the gun; sparkle variation per mote
  float spark = 0.4 + 0.6 * fract(aSeed * 173.13);
  vCol = light * spark * uDensity * 2.5;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  float dist = -mv.z;
  float focus = 1.0 + max(0.0, 0.9 - dist) * 9.0; // out of focus near the lens: bigger and dimmer
  vBokeh = 1.0 / (focus * focus);
  gl_PointSize = clamp(uScale * (0.005 + fract(aSeed * 31.7) * 0.006) * focus / max(dist, 0.05), 1.5, 64.0);
  gl_Position = projectionMatrix * mv;
  if (dot(vCol, vec3(1.0)) < 1e-5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`;
const MOTE_FS = /* glsl */ `
varying vec3 vCol; varying float vBokeh;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float r = length(c) * 2.0;
  float a = smoothstep(1.0, 0.3, r);
  gl_FragColor = vec4(vCol * a * vBokeh, 1.0);
}`;

// smoke: instanced billboards, lit per vertex by the flash (with shadow) + hot-gas emission
const SMOKE_VS = /* glsl */ `
${LIGHT_GLSL}
attribute vec4 aPosSize;   // xyz, size
attribute vec4 aParams;    // age, life, seed, kind (0 smoke, 1 dust, 2 breath, 3 dark)
uniform float uAxisK;      // 1 / how many puffs stack on the line of sight (CPU, per frame): caps the centre's total
varying vec2 vUv; varying vec3 vLight; varying float vAlpha; varying vec2 vAtlas; varying vec3 vEmit; varying vec3 vClip;
void main() {
  float age = aParams.x, life = aParams.y, seed = aParams.z, kind = aParams.w;
  float t = clamp(age / life, 0.0, 1.0);
  // gun smoke bursts open in its first ~0.2 s (a puff, not a pillar), and thins as it opens
  float burst = kind < 0.5 ? 1.0 - exp(-age / 0.09) : 0.0;
  float size = aPosSize.w * (0.6 + 3.2 * sqrt(t) + 1.1 * burst);
  vec3 center = aPosSize.xyz;
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  float rot = seed * 6.283 + age * (fract(seed * 7.0) - 0.5) * 0.6;
  vec2 q = vec2(cos(rot) * position.x - sin(rot) * position.y, sin(rot) * position.x + cos(rot) * position.y);
  vec3 wp = center + (camR * q.x + camU * q.y) * size;
  vUv = position.xy + 0.5;
  float v = floor(fract(seed * 3.7) * 4.0);
  vAtlas = vec2(mod(v, 2.0), floor(v / 2.0)) * 0.5;
  vec3 Lv = uLPos - wp;
  vec3 light = (lcSpot(wp, 1.0) + lcFill(wp)) * min(1.0, dot(Lv, Lv) / 1.0);
  vec3 alb = kind < 0.5 ? vec3(0.62, 0.6, 0.57) : kind < 1.5 ? vec3(0.55, 0.5, 0.44) : kind < 2.5 ? vec3(0.8, 0.82, 0.85) : vec3(0.08, 0.07, 0.07);
  vLight = min(light * alb * 0.08, vec3(1.2)); // thin: a lit veil, never an opaque white blob
  float fadeIn = smoothstep(0.03, 0.14, age); // not formed yet during its own flash
  float dens = kind < 0.5 ? 0.16 : kind < 1.5 ? 0.6 : kind < 2.5 ? 0.35 : 0.6;
  vAlpha = min(0.16, dens * fadeIn * (1.0 - t) * (1.0 - 0.6 * t)) * (1.0 - 0.45 * burst * exp(-age / 0.6));
  // incandescent gas only in the first few frames of gun smoke
  vEmit = kind < 0.5 ? vec3(1.0, 0.55, 0.25) * 1.2 * exp(-age / 0.03) : vec3(0.0);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  // clip x (aspect-corrected), y and w: the fragment's exact place on screen for the centre veil below
  vClip = vec3(gl_Position.x * projectionMatrix[1][1] / projectionMatrix[0][0], gl_Position.y, gl_Position.w);
}`;
const SMOKE_FS = /* glsl */ `
uniform sampler2D uMap;
uniform float uAxisK;
varying vec2 vUv; varying vec3 vLight; varying float vAlpha; varying vec2 vAtlas; varying vec3 vEmit; varying vec3 vClip;
void main() {
  float a = texture2D(uMap, vAtlas + vUv * 0.5).a * vAlpha;
  // smoke veils, never hides: toward the frame centre (the line of sight, where the next 10-15 m is) each puff is
  // thinner, and the puffs stacked along that line share a fixed budget, so the centre's total cover stays under ~0.15
  float r = length(vClip.xy / max(vClip.z, 1e-3));
  float onAxis = 1.0 - smoothstep(0.12, 0.5, r);
  a *= mix(1.0, 0.5 * uAxisK, onAxis);
  if (a < 0.002) discard;
  gl_FragColor = vec4((vLight + vEmit) * a, a);
}`;

const SPARK_VS = /* glsl */ `
attribute vec3 color;
varying vec3 vColor;
void main() { vColor = color; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const SPARK_FS = /* glsl */ `
varying vec3 vColor;
void main() { gl_FragColor = vec4(vColor, 1.0); }`;

/**
 * Share of the centre's smoke budget each puff gets: 1 / (how many puffs cover the frame centre), weighted by how
 * dense each one still is. One puff on the line of sight keeps its own (halved) density; ten share it.
 */
export function smokeAxisK(sm: readonly Smoke[], camera: THREE.Camera): number {
  const e = camera.matrixWorldInverse.elements;
  let n = 0;
  for (const s of sm) {
    if (s.kind === 2) continue; // breath: tiny and brief
    const z = -(e[2]! * s.x + e[6]! * s.y + e[10]! * s.z + e[14]!);
    if (z < 0.05) continue;
    const x = e[0]! * s.x + e[4]! * s.y + e[8]! * s.z + e[12]!, y = e[1]! * s.x + e[5]! * s.y + e[9]! * s.z + e[13]!;
    const t = Math.min(1, s.age / s.life);
    const size = s.size * (0.6 + 3.2 * Math.sqrt(t) + (s.kind === 0 ? 1.1 * (1 - Math.exp(-s.age / 0.09)) : 0));
    // covers the centre (tangent of the off-axis angle within its own angular radius plus the core's 0.2)
    if (Math.hypot(x, y) / z < size / z + 0.2) n += (1 - t);
  }
  return Math.min(1, 1.6 / Math.max(1, n));
}

export interface Smoke { x: number; y: number; z: number; vx: number; vy: number; vz: number; size: number; age: number; life: number; seed: number; kind: number }
interface Spark { x: number; y: number; z: number; vx: number; vy: number; vz: number; age: number; life: number; heat: number; cold?: boolean }
interface Chip { x: number; y: number; z: number; vx: number; vy: number; vz: number; rx: number; ry: number; rz: number; s: number; rest: boolean; alive: boolean; sink: boolean }
interface Hole { age: number; hot: number; pos: THREE.Vector3 }

export type SurfaceKind = 'concrete' | 'metal' | 'tile' | 'soft' | 'water' | 'flesh';

/** Bullet-hole atlas: 2x2 variants (concrete, metal, tile, soft). */
function holeAtlas(size: number): { map: THREE.Texture; normalMap: THREE.Texture; orm: THREE.Texture } {
  const s = new Surf(size, 5150);
  s.alpha = new Float32Array(s.n);
  const half = size / 2;
  s.fill([0.4, 0.4, 0.4]);
  for (let q = 0; q < 4; q++) {
    const ox = (q % 2) * half, oy = Math.floor(q / 2) * half;
    const cx = ox + half / 2, cy = oy + half / 2;
    const R = half * 0.45;
    const r = s.rand;
    const lobes = Array.from({ length: 9 }, () => 0.7 + r() * 0.5);
    for (let y = 0; y < half; y++) for (let x = 0; x < half; x++) {
      const i = s.idx(ox + x, oy + y);
      const dx = ox + x - cx, dy = oy + y - cy;
      const d = Math.hypot(dx, dy) / R;
      const a = Math.atan2(dy, dx);
      const lobe = lobes[Math.floor(((a + Math.PI) / (2 * Math.PI)) * 9) % 9]!;
      let alpha = 0, col: [number, number, number] = [0, 0, 0], h = 0.5, rough = 0.9, metal = 0;
      if (q === 0) { // concrete: spalled crater, lighter raw concrete ring, dark core
        const dd = d / lobe;
        if (dd < 0.22) { col = [0.03, 0.03, 0.03]; alpha = 1; h = 0; }
        else if (dd < 0.75) { const t = (dd - 0.22) / 0.53; col = [0.55 + t * 0.1, 0.53 + t * 0.1, 0.5 + t * 0.08]; alpha = 1; h = t * 0.5; }
        else if (dd < 1) { col = [0.35, 0.34, 0.32]; alpha = (1 - dd) * 4; h = 0.5; }
      } else if (q === 1) { // metal: clean punched hole, scraped bright ring, paint flaked
        if (d < 0.18) { col = [0.01, 0.01, 0.01]; alpha = 1; h = 0; }
        else if (d < 0.3) { col = [0.7, 0.68, 0.64]; alpha = 1; h = 0.8; rough = 0.25; metal = 1; }
        else if (d < 0.6 * lobe) { col = [0.45, 0.44, 0.42]; alpha = 0.9; h = 0.55; rough = 0.4; metal = 0.8; }
        else if (d < 0.9 * lobe) { col = [0.2, 0.18, 0.16]; alpha = (0.9 * lobe - d) * 3; }
      } else if (q === 2) { // tile: hole + radiating cracks
        if (d < 0.2) { col = [0.04, 0.04, 0.04]; alpha = 1; h = 0; }
        else if (d < 0.45 * lobe) { col = [0.75, 0.75, 0.72]; alpha = 1; h = 0.3; }
        const crack = Math.abs(Math.sin(a * 4.5 + lobe)) < 0.05 && d < 1.0;
        if (crack) { col = [0.05, 0.05, 0.05]; alpha = Math.max(alpha, 1 - d * 0.8); h = 0.1; }
      } else { // soft (foam/wood): torn ragged hole
        const dd = d / lobe;
        if (dd < 0.3) { col = [0.01, 0.01, 0.01]; alpha = 1; h = 0; }
        else if (dd < 0.55) { col = [0.25, 0.22, 0.2]; alpha = 1; h = 0.7 * (dd - 0.3) * 4; }
        else if (dd < 0.8) { col = [0.1, 0.09, 0.08]; alpha = (0.8 - dd) * 4; }
      }
      s.r[i] = col[0]; s.g[i] = col[1]; s.b[i] = col[2]; s.alpha[i] = Math.min(1, alpha); s.h[i] = h; s.rough[i] = rough; s.metal[i] = metal;
    }
  }
  const m = s.build(4);
  for (const t of [m.map, m.normalMap, m.orm]) { t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping; }
  return m;
}

export class Fx {
  readonly group = new THREE.Group();
  private readonly motes: THREE.Points;
  private readonly moteMat: THREE.ShaderMaterial;
  private readonly smokeMesh: THREE.Mesh;
  private readonly smokeGeo: THREE.InstancedBufferGeometry;
  private readonly smokePos: THREE.InstancedBufferAttribute;
  private readonly smokePar: THREE.InstancedBufferAttribute;
  readonly smoke: Smoke[] = [];
  private readonly sparkGeo: THREE.BufferGeometry;
  private readonly sparks: Spark[] = [];
  private readonly sparkLines: THREE.LineSegments;
  private readonly chipMesh: THREE.InstancedMesh;
  private readonly chips: Chip[] = [];
  private chipNext = 0;
  private readonly holeMesh: THREE.InstancedMesh;
  private readonly holeVariant: THREE.InstancedBufferAttribute;
  private readonly holes: Hole[] = [];
  private holeNext = 0;
  private readonly glowMesh: THREE.InstancedMesh;
  readonly flashSprite: THREE.Sprite;
  private readonly flashMat: THREE.SpriteMaterial;
  private readonly flashTex: THREE.Texture;
  private readonly disposables: { dispose(): void }[] = [];
  private readonly rand = rng(1234);
  private readonly counts: (typeof COUNTS)[Quality];
  private breathTimer = 1.5;
  /** brightest active spark/glow, for the bloom gate */
  hot = 0;

  constructor(quality: Quality, discTex: THREE.Texture) {
    const c = (this.counts = COUNTS[quality]);
    // ---- motes
    const mg = new THREE.BufferGeometry();
    const mp = new Float32Array(c.motes * 3), ms = new Float32Array(c.motes);
    const r = rng(99);
    for (let i = 0; i < c.motes; i++) { mp[i * 3] = r(); mp[i * 3 + 1] = r(); mp[i * 3 + 2] = r(); ms[i] = r(); }
    mg.setAttribute('position', new THREE.BufferAttribute(mp, 3));
    mg.setAttribute('aSeed', new THREE.BufferAttribute(ms, 1));
    this.moteMat = new THREE.ShaderMaterial({
      uniforms: { ...lightUniforms, uBox: { value: 12 }, uScale: { value: 800 }, uDensity: { value: 0.04 } },
      vertexShader: MOTE_VS, fragmentShader: MOTE_FS,
      blending: THREE.AdditiveBlending, depthWrite: false, transparent: true,
    });
    this.motes = new THREE.Points(mg, this.moteMat);
    this.motes.frustumCulled = false;
    this.motes.renderOrder = 10;
    this.group.add(this.motes);
    this.disposables.push(mg, this.moteMat);

    // ---- smoke
    const quad = new THREE.PlaneGeometry(1, 1);
    this.smokeGeo = new THREE.InstancedBufferGeometry();
    this.smokeGeo.index = quad.index;
    this.smokeGeo.setAttribute('position', quad.attributes.position!);
    this.smokePos = new THREE.InstancedBufferAttribute(new Float32Array(c.smoke * 4), 4);
    this.smokePar = new THREE.InstancedBufferAttribute(new Float32Array(c.smoke * 4), 4);
    this.smokePos.setUsage(THREE.DynamicDrawUsage); this.smokePar.setUsage(THREE.DynamicDrawUsage);
    this.smokeGeo.setAttribute('aPosSize', this.smokePos);
    this.smokeGeo.setAttribute('aParams', this.smokePar);
    this.smokeGeo.instanceCount = 0;
    const smokeTex = smokeAtlas(quality === 'low' ? 256 : 512);
    const smat = new THREE.ShaderMaterial({
      uniforms: { ...lightUniforms, uMap: { value: smokeTex }, uAxisK: { value: 1 } },
      vertexShader: SMOKE_VS, fragmentShader: SMOKE_FS,
      transparent: true, depthWrite: false,
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.smokeMesh = new THREE.Mesh(this.smokeGeo, smat);
    this.smokeMesh.frustumCulled = false;
    this.smokeMesh.renderOrder = 12;
    this.group.add(this.smokeMesh);
    this.disposables.push(this.smokeGeo, smat, smokeTex, quad);

    // ---- sparks
    this.sparkGeo = new THREE.BufferGeometry();
    this.sparkGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(c.sparks * 6), 3).setUsage(THREE.DynamicDrawUsage));
    this.sparkGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(c.sparks * 6), 3).setUsage(THREE.DynamicDrawUsage));
    this.sparkGeo.setDrawRange(0, 0);
    const spm = new THREE.ShaderMaterial({ vertexShader: SPARK_VS, fragmentShader: SPARK_FS, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true });
    this.sparkLines = new THREE.LineSegments(this.sparkGeo, spm);
    this.sparkLines.frustumCulled = false;
    this.sparkLines.renderOrder = 13;
    this.group.add(this.sparkLines);
    this.disposables.push(this.sparkGeo, spm);

    // ---- debris chips
    const cg = new THREE.TetrahedronGeometry(1, 0);
    const cm = new THREE.MeshStandardMaterial({ color: 0x8a8580, roughness: 0.9, metalness: 0 });
    this.chipMesh = new THREE.InstancedMesh(cg, cm, c.debris);
    this.chipMesh.count = 0;
    this.chipMesh.castShadow = false; this.chipMesh.receiveShadow = true;
    this.chipMesh.frustumCulled = false;
    this.chipMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.chipMesh);
    this.disposables.push(cg, cm);

    // ---- bullet holes
    const ha = holeAtlas(quality === 'low' ? 256 : 512);
    const hg = new THREE.PlaneGeometry(1, 1);
    this.holeVariant = new THREE.InstancedBufferAttribute(new Float32Array(c.holes * 2), 2);
    hg.setAttribute('aVariant', this.holeVariant);
    const hm = new THREE.MeshStandardMaterial({ map: ha.map, normalMap: ha.normalMap, roughnessMap: ha.orm, metalnessMap: ha.orm, roughness: 1, metalness: 1, alphaTest: 0.35, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -6 });
    hm.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec2 aVariant;')
        .replace('#include <uv_vertex>', '#include <uv_vertex>\nvMapUv = vMapUv * 0.5 + aVariant; vNormalMapUv = vNormalMapUv * 0.5 + aVariant; vRoughnessMapUv = vRoughnessMapUv * 0.5 + aVariant; vMetalnessMapUv = vMetalnessMapUv * 0.5 + aVariant;');
    };
    hm.customProgramCacheKey = () => 'bullethole';
    this.holeMesh = new THREE.InstancedMesh(hg, hm, c.holes);
    this.holeMesh.count = 0;
    this.holeMesh.receiveShadow = true;
    this.holeMesh.frustumCulled = false;
    this.holeMesh.renderOrder = 2;
    this.group.add(this.holeMesh);
    this.disposables.push(hg, hm, ha.map, ha.normalMap, ha.orm);
    // hot glow on fresh metal holes (tiny, fades over ~2 s: an ember, not a flash)
    const gm = new THREE.MeshBasicMaterial({ map: discTex, color: 0xffffff, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, toneMapped: false });
    this.glowMesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), gm, 16);
    this.glowMesh.count = 0;
    this.glowMesh.frustumCulled = false;
    this.glowMesh.renderOrder = 14;
    this.glowMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(16 * 3), 3);
    this.group.add(this.glowMesh);
    this.disposables.push(this.glowMesh.geometry, gm);

    // ---- muzzle flash star
    this.flashTex = flashAtlas(512);
    this.flashTex.repeat.set(0.5, 0.5);
    this.flashMat = new THREE.SpriteMaterial({ map: this.flashTex, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, transparent: true, toneMapped: false });
    this.flashSprite = new THREE.Sprite(this.flashMat);
    this.flashSprite.visible = false;
    this.flashSprite.renderOrder = 20;
    // main pass, no depth test: placed at the muzzle as it appears (see renderer), never clipped by a wall
    this.disposables.push(this.flashTex, this.flashMat);
  }

  reset(): void {
    this.smoke.length = 0; this.sparks.length = 0; this.chips.length = 0; this.holes.length = 0;
    this.chipNext = 0; this.holeNext = 0;
    this.chipMesh.count = 0; this.holeMesh.count = 0; this.glowMesh.count = 0;
    this.smokeGeo.instanceCount = 0; this.sparkGeo.setDrawRange(0, 0);
  }

  setMoteDensity(d: number): void { this.moteMat.uniforms.uDensity!.value = d; }
  setViewport(h: number, fovDeg: number): void { this.moteMat.uniforms.uScale!.value = h / (2 * Math.tan((fovDeg * Math.PI) / 360)); }

  addSmoke(p: THREE.Vector3, v: THREE.Vector3, size: number, life: number, kind: number): void {
    if (this.smoke.length >= this.counts.smoke) this.smoke.shift();
    this.smoke.push({ x: p.x, y: p.y, z: p.z, vx: v.x, vy: v.y, vz: v.z, size, age: 0, life, seed: this.rand(), kind });
  }

  /** gun smoke at the muzzle (lingers ~5 s; the next flash lights it) */
  muzzleSmoke(p: THREE.Vector3, dir: THREE.Vector3, reduced: boolean): void {
    const n = reduced ? 4 : 6;
    for (let i = 0; i < n; i++) {
      // thrown forward less far (it used to reach ~1.4 m straight down the line of sight) and spread wider
      const sp = 0.6 + this.rand() * 1.7;
      const v = new THREE.Vector3(dir.x * sp + (this.rand() - 0.5) * 1.5, dir.y * sp + 0.3 + this.rand() * 0.5, dir.z * sp + (this.rand() - 0.5) * 1.5);
      this.addSmoke(p.clone().addScaledVector(dir, 0.06 + i * 0.05).add(new THREE.Vector3(0, 0.03, 0)), v, 0.12 + this.rand() * 0.14, 4 + this.rand() * 3.5, 0);
    }
  }

  breath(p: THREE.Vector3, dir: THREE.Vector3): void {
    for (let i = 0; i < 3; i++) {
      const v = new THREE.Vector3(dir.x * 0.35 + (this.rand() - 0.5) * 0.08, -0.03 + this.rand() * 0.06, dir.z * 0.35 + (this.rand() - 0.5) * 0.08);
      this.addSmoke(p.clone().addScaledVector(dir, 0.18), v, 0.08 + this.rand() * 0.05, 1.6 + this.rand() * 0.6, 2);
    }
  }
  /** called every frame by the renderer with the player's breathing pace */
  breathe(dt: number, cold: boolean, pace: number, mouth: THREE.Vector3, dir: THREE.Vector3): void {
    this.breathTimer -= dt * pace;
    if (this.breathTimer <= 0) { this.breathTimer = 3.2 + this.rand() * 0.8; if (cold) this.breath(mouth, dir); }
  }

  impact(shot: ShotInfo, surface: SurfaceKind, reduced: boolean): void {
    if (!shot.hitPoint) return;
    const p = new THREE.Vector3(shot.hitPoint.x, shot.hitPoint.y, shot.hitPoint.z);
    const n = shot.normal ? new THREE.Vector3(shot.normal.x, shot.normal.y, shot.normal.z).normalize() : new THREE.Vector3(-shot.dir.x, -shot.dir.y, -shot.dir.z);
    const d = new THREE.Vector3(shot.dir.x, shot.dir.y, shot.dir.z);
    // reflected direction for ricochet sparks
    const refl = d.clone().addScaledVector(n, -2 * d.dot(n)).normalize();
    if (surface === 'water') {
      for (let i = 0; i < 10; i++) this.chip(p, new THREE.Vector3((this.rand() - 0.5) * 1.2, 2 + this.rand() * 2, (this.rand() - 0.5) * 1.2), 0.01, true);
      this.addSmoke(p.clone().add(new THREE.Vector3(0, 0.1, 0)), new THREE.Vector3(0, 0.15, 0), 0.2, 1.5, 2);
      return;
    }
    if (surface === 'flesh') {
      for (let i = 0; i < 3; i++) this.addSmoke(p.clone().addScaledVector(n, 0.05), n.clone().multiplyScalar(0.2 + this.rand() * 0.3).add(new THREE.Vector3(0, -0.1, 0)), 0.12, 1.4, 3);
      for (let i = 0; i < 6; i++) this.chip(p, n.clone().multiplyScalar(1 + this.rand() * 2).add(new THREE.Vector3((this.rand() - 0.5) * 2, this.rand(), (this.rand() - 0.5) * 2)), 0.008, false);
      return;
    }
    const hard = surface === 'metal' || surface === 'tile' || surface === 'concrete';
    const nSparks = hard ? (surface === 'metal' ? 18 : 9) * (reduced ? 0.4 : 1) : 0;
    for (let i = 0; i < nSparks; i++) {
      if (this.sparks.length >= this.counts.sparks) this.sparks.shift();
      const v = refl.clone().multiplyScalar(2 + this.rand() * 7).add(new THREE.Vector3((this.rand() - 0.5) * 4, (this.rand() - 0.3) * 4, (this.rand() - 0.5) * 4));
      v.addScaledVector(n, Math.max(0, -v.dot(n)) + 0.5);
      this.sparks.push({ x: p.x, y: p.y, z: p.z, vx: v.x, vy: v.y, vz: v.z, age: 0, life: 0.08 + this.rand() * 0.28, heat: reduced ? 0.4 : 1 });
    }
    // debris chips that stay on the floor
    const nChips = surface === 'soft' ? 6 : 10;
    for (let i = 0; i < nChips; i++) {
      const v = n.clone().multiplyScalar(0.8 + this.rand() * 2.5).add(new THREE.Vector3((this.rand() - 0.5) * 2, this.rand() * 1.5, (this.rand() - 0.5) * 2));
      this.chip(p.clone().addScaledVector(n, 0.02), v, 0.006 + this.rand() * 0.014, false);
    }
    // dust puff: lingers, the next flash finds it
    const kind = surface === 'soft' ? 3 : 1;
    for (let i = 0; i < 3; i++) this.addSmoke(p.clone().addScaledVector(n, 0.06 + i * 0.05), n.clone().multiplyScalar(0.25 + this.rand() * 0.3).add(new THREE.Vector3(0, 0.03, 0)), 0.1 + this.rand() * 0.1, 3 + this.rand() * 2, kind);
    this.hole(p, n, surface);
  }

  /** an electrical discharge at a relay's contacts: a few blue-white sparks that spill out and fall */
  arcSparks(p: THREE.Vector3, n: THREE.Vector3, count: number, reduced: boolean): void {
    const k = Math.round(count * (reduced ? 0.4 : 1));
    for (let i = 0; i < k; i++) {
      if (this.sparks.length >= this.counts.sparks) this.sparks.shift();
      const v = n.clone().multiplyScalar(0.6 + this.rand() * 2.2).add(new THREE.Vector3((this.rand() - 0.5) * 2.2, (this.rand() - 0.2) * 2.0, (this.rand() - 0.5) * 2.2));
      this.sparks.push({ x: p.x, y: p.y, z: p.z, vx: v.x, vy: v.y, vz: v.z, age: 0, life: 0.25 + this.rand() * 0.55, heat: (reduced ? 0.35 : 0.8) * (0.5 + this.rand() * 0.5), cold: true });
    }
  }

  private chip(p: THREE.Vector3, v: THREE.Vector3, s: number, sink: boolean): void {
    const c: Chip = { x: p.x, y: p.y, z: p.z, vx: v.x, vy: v.y, vz: v.z, rx: this.rand() * 6, ry: this.rand() * 6, rz: this.rand() * 6, s, rest: false, alive: true, sink };
    if (this.chips.length < this.counts.debris) this.chips.push(c);
    else { this.chips[this.chipNext] = c; this.chipNext = (this.chipNext + 1) % this.counts.debris; }
  }

  private hole(p: THREE.Vector3, n: THREE.Vector3, surface: SurfaceKind): void {
    const i = this.holes.length < this.counts.holes ? this.holes.length : this.holeNext;
    if (this.holes.length >= this.counts.holes) this.holeNext = (this.holeNext + 1) % this.counts.holes;
    const variant = surface === 'concrete' ? 0 : surface === 'metal' ? 1 : surface === 'tile' ? 2 : 3;
    const size = surface === 'concrete' ? 0.11 + this.rand() * 0.05 : surface === 'metal' ? 0.07 : surface === 'tile' ? 0.14 : 0.08;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
    q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), this.rand() * Math.PI * 2));
    m.compose(p.clone().addScaledVector(n, 0.004), q, new THREE.Vector3(size, size, 1));
    this.holeMesh.setMatrixAt(i, m);
    this.holeVariant.setXY(i, (variant % 2) * 0.5, Math.floor(variant / 2) * 0.5);
    this.holeVariant.needsUpdate = true;
    this.holeMesh.instanceMatrix.needsUpdate = true;
    const h: Hole = { age: 0, hot: surface === 'metal' ? 1 : surface === 'concrete' ? 0.25 : 0, pos: p.clone().addScaledVector(n, 0.01) };
    if (i < this.holes.length) this.holes[i] = h; else this.holes.push(h);
    this.holeMesh.count = this.holes.length;
  }

  /** advance particles; dt is effect time (sim time, frozen while paused) */
  update(dt: number, camera: THREE.Camera, flash: { core: number; reduced: boolean; muzzle: THREE.Vector3; dir: THREE.Vector3; visible: boolean; variant: number; scale: number }): void {
    // ---- smoke
    const sm = this.smoke;
    for (let i = sm.length - 1; i >= 0; i--) {
      const s = sm[i]!;
      s.age += dt;
      if (s.age >= s.life) { sm.splice(i, 1); continue; }
      const drag = Math.exp(-dt * (s.kind === 0 ? 2.4 : 2.2));
      s.vx *= drag; s.vy *= drag; s.vz *= drag;
      s.vy += (s.kind === 0 ? 0.12 : s.kind === 2 ? 0.02 : s.kind === 3 ? -0.04 : 0.01) * dt;
      const t = s.age * 0.6 + s.seed * 10;
      s.vx += Math.sin(t * 1.3) * 0.01 * dt; s.vz += Math.cos(t * 1.1) * 0.01 * dt;
      s.x += s.vx * dt; s.y += s.vy * dt; s.z += s.vz * dt;
    }
    for (let i = 0; i < sm.length; i++) {
      const s = sm[i]!;
      this.smokePos.setXYZW(i, s.x, s.y, s.z, s.size);
      this.smokePar.setXYZW(i, s.age, s.life, s.seed, s.kind);
    }
    this.smokeGeo.instanceCount = sm.length;
    this.smokePos.needsUpdate = true; this.smokePar.needsUpdate = true;
    (this.smokeMesh.material as THREE.ShaderMaterial).uniforms.uAxisK!.value = smokeAxisK(sm, camera);

    // ---- sparks
    let hot = 0;
    const sp = this.sparks;
    const pa = this.sparkGeo.attributes.position as THREE.BufferAttribute, ca = this.sparkGeo.attributes.color as THREE.BufferAttribute;
    for (let i = sp.length - 1; i >= 0; i--) {
      const s = sp[i]!;
      s.age += dt;
      if (s.age >= s.life) { sp.splice(i, 1); continue; }
      s.vy -= 9.8 * dt;
      const dr = Math.exp(-dt * 1.5);
      s.vx *= dr; s.vy *= dr; s.vz *= dr;
      s.x += s.vx * dt; s.y += s.vy * dt; s.z += s.vz * dt;
      if (s.y < 0.01) { s.y = 0.01; s.vy = -s.vy * 0.35; s.vx *= 0.6; s.vz *= 0.6; }
    }
    for (let i = 0; i < sp.length; i++) {
      const s = sp[i]!;
      const k = 1 - s.age / s.life;
      const tl = 0.018;
      pa.setXYZ(i * 2, s.x, s.y, s.z);
      pa.setXYZ(i * 2 + 1, s.x - s.vx * tl, s.y - s.vy * tl, s.z - s.vz * tl);
      const heat = s.heat * k * k * 14;
      if (s.cold) {
        ca.setXYZ(i * 2, heat * 0.6, heat * 0.75, heat);
        ca.setXYZ(i * 2 + 1, heat * 0.15, heat * 0.2, heat * 0.4);
      } else {
        ca.setXYZ(i * 2, heat, heat * 0.55, heat * 0.18);
        ca.setXYZ(i * 2 + 1, heat * 0.4, heat * 0.12, heat * 0.02);
      }
      hot = Math.max(hot, heat);
    }
    this.sparkGeo.setDrawRange(0, sp.length * 2);
    pa.needsUpdate = true; ca.needsUpdate = true;

    // ---- chips
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), v = new THREE.Vector3(), sc = new THREE.Vector3();
    let moved = false;
    for (let i = 0; i < this.chips.length; i++) {
      const c = this.chips[i]!;
      if (!c.rest && c.alive) {
        moved = true;
        c.vy -= 9.8 * dt;
        c.x += c.vx * dt; c.y += c.vy * dt; c.z += c.vz * dt;
        c.rx += dt * 12; c.ry += dt * 9;
        if (c.y < c.s * 0.5) {
          if (c.sink) { c.alive = false; }
          c.y = c.s * 0.5;
          c.vy = -c.vy * 0.3; c.vx *= 0.5; c.vz *= 0.5;
          if (Math.abs(c.vy) < 0.3) { c.rest = true; c.vy = 0; }
        }
      }
      m.compose(v.set(c.x, c.y, c.z), q.setFromEuler(e.set(c.rx, c.ry, c.rz)), sc.setScalar(c.alive ? c.s : 0));
      this.chipMesh.setMatrixAt(i, m);
    }
    if (moved || this.chipMesh.count !== this.chips.length) this.chipMesh.instanceMatrix.needsUpdate = true;
    this.chipMesh.count = this.chips.length;

    // ---- hole glows
    let g = 0;
    const camQ = camera.quaternion;
    for (const h of this.holes) {
      h.age += dt;
      if (h.hot <= 0 || h.age > 2.5 || g >= 16) continue;
      const k = h.hot * Math.exp(-h.age / 0.6) * (1 - h.age / 2.5);
      m.compose(h.pos, camQ, sc.setScalar(0.035 + 0.02 * k));
      this.glowMesh.setMatrixAt(g, m);
      this.glowMesh.instanceColor!.setXYZ(g, 3 * k, 0.9 * k, 0.2 * k);
      hot = Math.max(hot, 3 * k);
      g++;
    }
    this.glowMesh.count = g;
    this.glowMesh.instanceMatrix.needsUpdate = true;
    if (this.glowMesh.instanceColor) this.glowMesh.instanceColor.needsUpdate = true;

    // ---- the flash star at the muzzle
    const fs = this.flashSprite;
    fs.visible = flash.visible && flash.core > 0.4; // one or two frames, then gone
    if (fs.visible) {
      fs.position.copy(flash.muzzle).addScaledVector(flash.dir, 0.05);
      const s = flash.scale * (0.6 + 0.6 * flash.core);
      fs.scale.set(s, s, s);
      this.flashMat.rotation = flash.variant * 1.7;
      this.flashTex.offset.set((flash.variant % 2) * 0.5, Math.floor((flash.variant % 4) / 2) * 0.5);
      const k = flash.core * (flash.reduced ? 0.7 : 7);
      this.flashMat.color.setRGB(k, k * (flash.reduced ? 0.85 : 0.97), k * (flash.reduced ? 0.7 : 0.93));
    }
    this.hot = hot;
  }

  dispose(): void { for (const d of this.disposables) d.dispose(); }
}
