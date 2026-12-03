/**
 * The Flooded Pump Hall's black water: a GPU height-field ripple simulation (wakes from the
 * player and the hunter, rings from shots, the odd drip from the ceiling) driving the normals of
 * an opaque, mirror-like surface that reflects the flash (planar reflection) and LED smears.
 */
import * as THREE from 'three';
import type { Rect } from '../sim';
import { reflUniforms } from './materials';
import { waterDetail } from './textures';

const SIM_VS = /* glsl */ `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const SIM_FS = /* glsl */ `
precision highp float;
uniform sampler2D uPrev; uniform vec2 uTexel; uniform vec4 uDrops[8]; uniform float uDamp;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(uPrev, vUv);
  float n = texture2D(uPrev, vUv + vec2(uTexel.x, 0.0)).r + texture2D(uPrev, vUv - vec2(uTexel.x, 0.0)).r
          + texture2D(uPrev, vUv + vec2(0.0, uTexel.y)).r + texture2D(uPrev, vUv - vec2(0.0, uTexel.y)).r;
  float h = (n * 0.5 - c.g) * uDamp;
  for (int i = 0; i < 8; i++) {
    vec4 d = uDrops[i];
    if (d.w != 0.0) { float r = length((vUv - d.xy) / uTexel) / d.z; h += d.w * exp(-r * r * 2.0); }
  }
  // soft edge so waves die at the walls instead of ringing forever
  vec2 e = min(vUv, 1.0 - vUv) / uTexel;
  h *= smoothstep(0.0, 3.0, min(e.x, e.y));
  gl_FragColor = vec4(h, c.r, 0.0, 1.0);
}`;

export class Water {
  readonly mesh: THREE.Mesh;
  private readonly rts: THREE.WebGLRenderTarget[];
  private cur = 0;
  private readonly simMat: THREE.ShaderMaterial;
  private readonly simScene = new THREE.Scene();
  private readonly simCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly drops: THREE.Vector4[] = [];
  private acc = 0;
  private readonly res: number;
  private readonly detail: THREE.Texture;
  private readonly uniforms: Record<string, THREE.IUniform>;
  private dripTimer = 1;
  private dripSeed = 1;
  active = false;

  constructor(readonly rect: Rect, quality: 'low' | 'medium' | 'high') {
    this.res = quality === 'low' ? 128 : 256;
    const mk = (): THREE.WebGLRenderTarget => new THREE.WebGLRenderTarget(this.res, this.res, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    this.rts = [mk(), mk()];
    for (let i = 0; i < 8; i++) this.drops.push(new THREE.Vector4());
    this.simMat = new THREE.ShaderMaterial({ vertexShader: SIM_VS, fragmentShader: SIM_FS, uniforms: { uPrev: { value: null }, uTexel: { value: new THREE.Vector2(1 / this.res, 1 / this.res) }, uDrops: { value: this.drops }, uDamp: { value: 0.985 } }, depthTest: false, depthWrite: false });
    const q = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.simMat);
    q.frustumCulled = false;
    this.simScene.add(q);

    this.detail = waterDetail(256);
    const w = rect.x1 - rect.x0, d = rect.z1 - rect.z0;
    const g = new THREE.PlaneGeometry(w, d);
    g.rotateX(-Math.PI / 2);
    g.translate((rect.x0 + rect.x1) / 2, 0.0, (rect.z0 + rect.z1) / 2);
    const m = new THREE.MeshStandardMaterial({ color: 0x050706, roughness: 0.04, metalness: 0 });
    this.uniforms = {
      uRipple: { value: this.rts[0]!.texture },
      uRect: { value: new THREE.Vector4(rect.x0, rect.z0, w, d) },
      uDetail: { value: this.detail },
      uWTime: { value: 0 },
      uRippleTexel: { value: 1 / this.res },
    };
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, this.uniforms);
      sh.uniforms.uReflMap = reflUniforms.uReflMap;
      sh.uniforms.uReflMatrix = reflUniforms.uReflMatrix;
      sh.uniforms.uReflStrength = reflUniforms.uReflStrength;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform mat4 uReflMatrix; varying vec4 vReflCoord; varying vec2 vWXZ;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvec4 wpW = modelMatrix * vec4(transformed, 1.0); vReflCoord = uReflMatrix * wpW; vWXZ = wpW.xz;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
uniform sampler2D uRipple; uniform vec4 uRect; uniform sampler2D uDetail; uniform float uWTime; uniform float uRippleTexel;
uniform sampler2D uReflMap; uniform float uReflStrength; varying vec4 vReflCoord; varying vec2 vWXZ;`)
        .replace('#include <normal_fragment_maps>', `
{
  vec2 ruv = (vWXZ - uRect.xy) / uRect.zw;
  float t = uRippleTexel;
  float hl = texture2D(uRipple, ruv - vec2(t, 0.0)).r, hr = texture2D(uRipple, ruv + vec2(t, 0.0)).r;
  float hd = texture2D(uRipple, ruv - vec2(0.0, t)).r, hu = texture2D(uRipple, ruv + vec2(0.0, t)).r;
  vec3 nW = normalize(vec3((hl - hr) * 6.0, 1.0, (hd - hu) * 6.0));
  vec3 d1 = texture2D(uDetail, vWXZ * 0.21 + vec2(uWTime * 0.006, uWTime * 0.004)).xyz * 2.0 - 1.0;
  vec3 d2 = texture2D(uDetail, vWXZ * 0.13 - vec2(uWTime * 0.004, -uWTime * 0.005)).xyz * 2.0 - 1.0;
  nW = normalize(nW + vec3(d1.x + d2.x, 0.0, d1.y + d2.y) * 0.035);
  normal = normalize((viewMatrix * vec4(nW, 0.0)).xyz);
}`)
        .replace('#include <opaque_fragment>', `
{
  vec3 nV = normalize(normal);
  vec4 rc = vReflCoord;
  rc.xy += nV.xz * 0.06 * rc.w;
  vec3 refl = texture2DProj(uReflMap, rc).rgb;
  float NdV = saturate(dot(nV, normalize(vViewPosition)));
  float fres = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);
  outgoingLight += refl * mix(0.25, 1.0, fres) * uReflStrength;
}
#include <opaque_fragment>`);
    };
    m.customProgramCacheKey = () => 'muzzle-water';
    this.mesh = new THREE.Mesh(g, m);
    this.mesh.receiveShadow = true;
    this.mesh.userData.floor = true;
  }

  /** add an impulse at world (x, z) with radius in metres and strength */
  drop(x: number, z: number, radius: number, strength: number): void {
    const u = (x - this.rect.x0) / (this.rect.x1 - this.rect.x0), v = (z - this.rect.z0) / (this.rect.z1 - this.rect.z0);
    if (u < 0 || u > 1 || v < 0 || v > 1) return;
    const texels = radius / ((this.rect.x1 - this.rect.x0) / this.res);
    let slot = this.drops.findIndex((d) => d.w === 0);
    if (slot < 0) slot = this.drops.reduce((best, d, i) => (Math.abs(d.w) < Math.abs(this.drops[best]!.w) ? i : best), 0);
    this.drops[slot]!.set(u, v, Math.max(1, texels), strength);
  }

  update(renderer: THREE.WebGLRenderer, dt: number, time: number): void {
    (this.uniforms.uWTime!).value = time;
    if (!this.active) return;
    // ceiling drips: slow, irregular
    this.dripTimer -= dt;
    if (this.dripTimer <= 0) {
      this.dripSeed = (this.dripSeed * 16807) % 2147483647;
      const r1 = (this.dripSeed % 1000) / 1000, r2 = ((this.dripSeed / 1000) % 1000) / 1000;
      this.drop(this.rect.x0 + 1 + r1 * (this.rect.x1 - this.rect.x0 - 2), this.rect.z0 + 1 + r2 * (this.rect.z1 - this.rect.z0 - 2), 0.05, -0.25);
      this.dripTimer = 0.6 + r1 * 1.8;
    }
    this.acc += dt;
    let steps = 0;
    const STEP = 1 / 24;
    const prevTarget = renderer.getRenderTarget();
    while (this.acc >= STEP && steps < 4) {
      this.acc -= STEP;
      this.simMat.uniforms.uPrev!.value = this.rts[this.cur]!.texture;
      this.cur ^= 1;
      renderer.setRenderTarget(this.rts[this.cur]!);
      renderer.render(this.simScene, this.simCam);
      for (const d of this.drops) d.set(0, 0, 0, 0);
      steps++;
    }
    if (steps === 4) this.acc = 0;
    renderer.setRenderTarget(prevTarget);
    (this.uniforms.uRipple!).value = this.rts[this.cur]!.texture;
  }

  dispose(): void {
    for (const r of this.rts) r.dispose();
    this.simMat.dispose(); this.detail.dispose();
    this.mesh.geometry.dispose(); (this.mesh.material as THREE.Material).dispose();
  }
}
