/**
 * Post pipeline (all custom, one HDR scene target):
 *   haze     – half-res ray-march through drifting dust/mist lit by the flash, occluded by its
 *              shadow map (only while the light is on: free in the dark)
 *   bloom    – threshold + mip chain on the flash core, sparks and embers (only while needed)
 *   memory   – the AFTERIMAGE: the peak-flash frame burned into a persistent buffer that decays
 *              over ~3 s; displayed with a phosphene shift (warm -> desaturated -> green), edges
 *              outliving flat areas, and partial reprojection against camera rotation so it reads
 *              as a memory of the room rather than a sticker on the lens
 *   composite – exposure punch, AgX/ACES, chromatic fringe, lens dirt, vignette, grain, gamma
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { LIGHT_GLSL, lightUniforms } from './lightcommon';
import type { Quality } from './util';

const VS = /* glsl */ `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const COMMON = /* glsl */ `
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 agxContrast(vec3 x) { vec3 x2 = x * x; vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232; }
vec3 agx(vec3 c) {
  const mat3 inset = mat3(vec3(0.856627153315983, 0.137318972929847, 0.11189821299995), vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903), vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  const mat3 outset = mat3(vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826), vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  c = inset * c;
  c = clamp((log2(max(c, 1e-10)) + 12.47393) / 16.5, 0.0, 1.0);
  c = agxContrast(c);
  c = outset * c;
  return clamp(pow(max(c, 0.0), vec3(2.2)), 0.0, 1.0);
}
vec3 aces(vec3 x) {
  const mat3 i = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
  const mat3 o = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
  x = i * x;
  vec3 a = x * (x + 0.0245786) - 0.000090537;
  vec3 b = x * (0.983729 * x + 0.4329510) + 0.238081;
  return clamp(o * (a / b), 0.0, 1.0);
}
uniform float uTonemap;
vec3 tonemap(vec3 c) { return uTonemap < 0.5 ? agx(c) : aces(c); }
vec3 toSRGB(vec3 c) { c = max(c, 0.0); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
uvec3 pcg3(uvec3 v) { v = v * 1664525u + 1013904223u; v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y; v ^= v >> 16u; v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y; return v; }
vec3 rnd3(vec2 p, float f) { return vec3(pcg3(uvec3(uvec2(p), uint(f)))) / 4294967295.0; }
`;

// ------------------------------------------------------------------------------------------------
const HAZE_FS = (steps: number): string => /* glsl */ `
${LIGHT_GLSL}
uniform sampler2D uDepth; uniform mat4 uInvProj; uniform mat4 uCamWorld;
uniform float uDensity; uniform float uFloorMist; uniform float uMaxDist; uniform float uFrame; uniform vec2 uRes;
varying vec2 vUv;
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
float h3(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float vn(vec3 x) {
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h3(i), h3(i + vec3(1, 0, 0)), f.x), mix(h3(i + vec3(0, 1, 0)), h3(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(h3(i + vec3(0, 0, 1)), h3(i + vec3(1, 0, 1)), f.x), mix(h3(i + vec3(0, 1, 1)), h3(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float dens(vec3 p) {
  vec3 q = p * 0.45 + vec3(uTime * 0.05, -uTime * 0.02, uTime * 0.03);
  float n = vn(q) * 0.65 + vn(q * 2.7 + 3.1) * 0.35;
  float mist = uFloorMist * exp(-max(p.y, 0.0) * 2.2);
  return uDensity * (0.1 + 2.4 * n * n * n) + mist * (0.3 + 1.2 * n * n);
}
void main() {
  float d = texture2D(uDepth, vUv).r;
  vec4 vp = uInvProj * vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vp.xyz /= vp.w;
  vec3 wp = (uCamWorld * vec4(vp.xyz, 1.0)).xyz;
  vec3 ro = uCamPos;
  vec3 rd = wp - ro; float len = min(length(rd), uMaxDist); rd = normalize(rd);
  float t0 = 0.3;
  len = max(len - t0, 0.0);
  float stepLen = len / float(${steps});
  float j = fract(ign(gl_FragCoord.xy) + uFrame * 0.61803398875);
  vec3 acc = vec3(0.0); float trans = 1.0;
  for (int i = 0; i < ${steps}; i++) {
    float t = t0 + (float(i) + j) * stepLen;
    vec3 p = ro + rd * t;
    float de = dens(p);
    // the near field of a point light is a singularity: clamp it (a soft glow, not a hot pixel)
    vec3 Lv = uLPos - p; float d2 = dot(Lv, Lv);
    vec3 L = (lcSpot(p, 1.0) + lcFill(p)) * min(1.0, d2 / 2.5);
    acc += L * de * stepLen * trans;
    trans *= exp(-de * stepLen * 0.6);
  }
  gl_FragColor = vec4(acc * 0.08, 1.0); // isotropic phase 1/4pi
}`;

const PREFILTER_FS = /* glsl */ `
uniform sampler2D uScene; uniform sampler2D uHaze; uniform float uThreshold; uniform vec2 uTexel; uniform float uHazeOn;
varying vec2 vUv;
vec3 s(vec2 o) { return texture2D(uScene, vUv + o * uTexel).rgb; }
void main() {
  vec3 c = (s(vec2(-1.0, -1.0)) + s(vec2(1.0, -1.0)) + s(vec2(-1.0, 1.0)) + s(vec2(1.0, 1.0))) * 0.25;
  if (uHazeOn > 0.5) c += texture2D(uHaze, vUv).rgb;
  float br = max(c.r, max(c.g, c.b));
  float knee = uThreshold * 0.6;
  float soft = clamp(br - uThreshold + knee, 0.0, 2.0 * knee); soft = soft * soft / (4.0 * knee + 1e-4);
  float w = max(soft, br - uThreshold) / max(br, 1e-4);
  gl_FragColor = vec4(min(c * w, vec3(60.0)), 1.0);
}`;
const DOWN_FS = /* glsl */ `
uniform sampler2D uSrc; uniform vec2 uTexel; varying vec2 vUv;
void main() {
  vec3 a = texture2D(uSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb + texture2D(uSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb
         + texture2D(uSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb + texture2D(uSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  vec3 b = texture2D(uSrc, vUv).rgb;
  gl_FragColor = vec4(a * 0.125 + b * 0.5, 1.0);
}`;
const UP_FS = /* glsl */ `
uniform sampler2D uSrc; uniform vec2 uTexel; uniform float uWeight; varying vec2 vUv;
void main() {
  vec3 c = texture2D(uSrc, vUv).rgb * 4.0;
  c += (texture2D(uSrc, vUv + uTexel * vec2(-1.0, 0.0)).rgb + texture2D(uSrc, vUv + uTexel * vec2(1.0, 0.0)).rgb + texture2D(uSrc, vUv + uTexel * vec2(0.0, -1.0)).rgb + texture2D(uSrc, vUv + uTexel * vec2(0.0, 1.0)).rgb) * 2.0;
  c += texture2D(uSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb + texture2D(uSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb + texture2D(uSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb + texture2D(uSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  gl_FragColor = vec4(c / 16.0 * uWeight, 1.0);
}`;

// memory update: decay (+diffusion) or capture-merge (with reprojection of the old memory)
const MEM_FS = /* glsl */ `
${COMMON}
uniform sampler2D uPrev; uniform sampler2D uScene; uniform sampler2D uBloom; uniform sampler2D uHaze; uniform sampler2D uDepth;
uniform float uCapture; uniform float uRatio; uniform float uBlur; uniform vec2 uTexel; uniform float uExposure; uniform float uGain; uniform float uHazeOn; uniform float uBloomStr;
uniform mat3 uPrevRot; uniform vec2 uNewTan; uniform vec2 uPrevTan;
varying vec2 vUv;
vec3 prevAt(vec2 uv) {
  vec3 c = texture2D(uPrev, uv).rgb * 0.4;
  c += (texture2D(uPrev, uv + vec2(uTexel.x, 0.0) * uBlur).rgb + texture2D(uPrev, uv - vec2(uTexel.x, 0.0) * uBlur).rgb
      + texture2D(uPrev, uv + vec2(0.0, uTexel.y) * uBlur).rgb + texture2D(uPrev, uv - vec2(0.0, uTexel.y) * uBlur).rgb) * 0.15;
  return c;
}
void main() {
  if (uCapture > 0.5) {
    float burnMask = 1.0;
    vec3 dirN = normalize(vec3((vUv * 2.0 - 1.0) * uNewTan, -1.0));
    vec3 dirP = uPrevRot * dirN;
    vec3 old = vec3(0.0);
    if (dirP.z < -0.01) {
      vec2 puv = (dirP.xy / -dirP.z) / uPrevTan * 0.5 + 0.5;
      if (all(greaterThan(puv, vec2(0.0))) && all(lessThan(puv, vec2(1.0)))) old = texture2D(uPrev, puv).rgb;
    }
    vec3 hdr = texture2D(uScene, vUv).rgb + texture2D(uBloom, vUv).rgb * uBloomStr;
    if (uHazeOn > 0.5) hdr += texture2D(uHaze, vUv).rgb;
    vec3 disp = tonemap(hdr * uExposure);
    // gun pixels (squashed depth range) are flagged in alpha: the composite keeps their memory
    // locked to the screen (the gun moves with you) while the world's memory is reprojected
    float gun = 1.0 - step(0.045, texture2D(uDepth, vUv).r);
    burnMask = 1.0 - gun;
    // burn-in: bright regions saturate the retina more than mid-tones
    // contrast-expanded burn: a dark figure against a lit wall must remain a clear hole in the memory
    vec3 burn = pow(disp, vec3(1.35)) * (0.6 + 0.9 * smoothstep(0.05, 0.7, luma(disp))) * uGain * burnMask;
    gl_FragColor = vec4(max(old * uRatio, burn), gun);
  } else {
    gl_FragColor = vec4(prevAt(vUv) * uRatio, texture2D(uPrev, vUv).a);
  }
}`;

const COMPOSITE_FS = /* glsl */ `
${COMMON}
uniform sampler2D uScene; uniform sampler2D uBloom; uniform sampler2D uHaze; uniform sampler2D uMem; uniform sampler2D uDirt; uniform sampler2D uDepthC;
uniform float uExposure; uniform float uBloomStr; uniform float uDirtStr; uniform float uCA; uniform float uHazeOn;
uniform float uSceneGain; uniform float uMemVisible; uniform float uMemAge; uniform float uMemReproj; uniform float uReduced;
uniform mat3 uMemRot; uniform vec2 uCurTan; uniform vec2 uMemTan; uniform vec2 uMemTexel;
uniform float uGrain; uniform float uFrame; uniform float uGamma; uniform float uVignette; uniform vec2 uRes;
varying vec2 vUv;
vec3 memAt(vec2 uv, float r) {
  vec2 a = uMemTexel * r, d = a * 0.7071;
  vec3 c = texture2D(uMem, uv).rgb * 0.2;
  c += (texture2D(uMem, uv + vec2(a.x, 0.0)).rgb + texture2D(uMem, uv - vec2(a.x, 0.0)).rgb
      + texture2D(uMem, uv + vec2(0.0, a.y)).rgb + texture2D(uMem, uv - vec2(0.0, a.y)).rgb) * 0.1;
  c += (texture2D(uMem, uv + d).rgb + texture2D(uMem, uv - d).rgb
      + texture2D(uMem, uv + vec2(d.x, -d.y)).rgb + texture2D(uMem, uv + vec2(-d.x, d.y)).rgb) * 0.1;
  return c;
}
void main() {
  vec2 uv = vUv;
  vec2 cc = uv - 0.5;
  // chromatic fringe (radial), strongest at the edges
  vec2 ca = cc * dot(cc, cc) * uCA;
  vec3 hdr;
  hdr.r = texture2D(uScene, uv - ca).r;
  hdr.g = texture2D(uScene, uv).g;
  hdr.b = texture2D(uScene, uv + ca).b;
  vec3 bloom = texture2D(uBloom, uv).rgb;
  if (uHazeOn > 0.5) {
    vec2 ht = uMemTexel * 1.25, h2 = uMemTexel * 2.75;
    vec3 hz = texture2D(uHaze, uv).rgb * 0.2;
    hz += (texture2D(uHaze, uv + vec2(ht.x, ht.y)).rgb + texture2D(uHaze, uv + vec2(-ht.x, ht.y)).rgb + texture2D(uHaze, uv + vec2(ht.x, -ht.y)).rgb + texture2D(uHaze, uv - ht).rgb) * 0.12;
    hz += (texture2D(uHaze, uv + vec2(h2.x, 0.0)).rgb + texture2D(uHaze, uv - vec2(h2.x, 0.0)).rgb + texture2D(uHaze, uv + vec2(0.0, h2.y)).rgb + texture2D(uHaze, uv - vec2(0.0, h2.y)).rgb) * 0.08;
    hdr += hz;
  }
  hdr += bloom * uBloomStr;
  hdr += texture2D(uDirt, uv).rgb * bloom * uDirtStr;
  vec3 col = tonemap(hdr * uExposure) * uSceneGain;

  // ---- afterimage
  // where the gun is now, it blocks the view: no afterimage over it (its own burn is never stored)
  float gunNow = 1.0 - smoothstep(0.045, 0.3, texture2D(uDepthC, uv).r);
  if (uMemVisible > 0.0 && gunNow < 0.99) {
    vec3 dirV = normalize(vec3((uv * 2.0 - 1.0) * uCurTan, -1.0));
    vec3 dirC = uMemRot * dirV;
    vec2 ruv = dirC.z < -0.01 ? (dirC.xy / -dirC.z) / uMemTan * 0.5 + 0.5 : vec2(-1.0);
    vec2 muv = mix(uv, ruv, uMemReproj);
    // the gun is never burned in; where it hid the world, fill from the surrounding memory
    float hole = smoothstep(0.2, 0.8, texture2D(uMem, muv).a);
    // the memory wavers a little as it fades (never jumps)
    float wav = smoothstep(0.2, 2.5, uMemAge) * 0.0025;
    muv += vec2(sin(uv.y * 23.0 + uMemAge * 1.7), cos(uv.x * 19.0 + uMemAge * 1.3)) * wav;
    if (all(greaterThan(muv, vec2(0.0))) && all(lessThan(muv, vec2(1.0)))) {
      float blurR = 1.0 + sqrt(uMemAge) * 1.6;
      vec3 m = memAt(muv, blurR);
      vec3 mb = memAt(muv, blurR * 4.0 + 3.0);
      if (hole > 0.0) {
        vec3 acc = vec3(0.0); float wsum = 1e-4;
        for (int k = 0; k < 12; k++) {
          float an = float(k) * 0.5236;
          for (int r = 1; r <= 2; r++) {
            vec2 o = vec2(cos(an), sin(an)) * uMemTexel * float(r) * 38.0;
            vec4 sm = texture2D(uMem, muv + o);
            float wk = 1.0 - sm.a;
            acc += sm.rgb * wk; wsum += wk;
          }
        }
        vec3 fill = acc / wsum * 0.8;
        m = mix(m, fill, hole); mb = mix(mb, fill, hole);
      }
      float l = luma(m), lb = luma(mb);
      // flat areas fade first; edges and the brightest shapes outlive them
      float shift = smoothstep(0.02, 0.7, uMemAge);
      float edge = max(0.0, l - lb * 0.85);
      vec3 warm = m;
      vec3 phos = vec3(0.58, 1.0, 0.74) * (l * mix(0.9, 0.55, shift) + edge * (1.0 + 1.6 * shift));
      vec3 mcol = mix(warm, phos, shift);
      // never saturated red: pull reds toward amber in reduced-flash mode
      if (uReduced > 0.5) mcol = mix(mcol, vec3(luma(mcol)) * vec3(1.0, 0.92, 0.78), 0.5);
      // the remembered frame has soft borders (it is a memory, not a window)
      vec2 e = min(muv, 1.0 - muv);
      // a dark shape against a lit surface stays a hole: darken where the pixel is darker than its surround
      float hollow = max(0.0, lb - l) / max(lb, 0.02);
      mcol *= 1.0 - 0.85 * smoothstep(0.08, 0.5, hollow);
      mcol *= uMemVisible * smoothstep(0.0, 0.12, min(e.x, e.y * 1.6)) * (1.0 - gunNow);
      // max, not add/screen: the afterimage can take over from the fading flash but never brighten the screen
      col = max(col, clamp(mcol, 0.0, 1.0));
    }
  }

  // vignette
  float v = 1.0 - uVignette * smoothstep(0.25, 0.95, length(cc * vec2(1.25, 1.0)));
  col *= v;
  // reduced-flash: soft shoulder, nothing ever reaches white
  if (uReduced > 0.5) col = 0.82 * col / (0.82 + 0.18 * col);
  vec3 s = toSRGB(col);
  s = pow(s, vec3(1.0 / uGamma));
  // grain: visible in the dark, so black is alive rather than a dead screen
  vec3 r1 = rnd3(gl_FragCoord.xy, uFrame);
  vec3 r2 = rnd3(floor(gl_FragCoord.xy / 2.0) + 4096.0, uFrame + 7.0);
  float n1 = r1.x - 0.5, n2 = r2.x - 0.5;
  float lum = luma(s);
  float amp = uGrain * mix(1.0, 0.35, smoothstep(0.0, 0.5, lum));
  s += (n1 * 0.6 + n2 * 0.4) * amp;
  gl_FragColor = vec4(s, 1.0);
}`;

export interface CompositeParams {
  exposure: number; bloomStr: number; dirtStr: number; ca: number; hazeOn: boolean; sceneGain: number;
  memVisible: number; memAge: number; memReproj: number; reduced: boolean;
  curCam: THREE.PerspectiveCamera; memQuat: THREE.Quaternion; memTan: THREE.Vector2;
  grain: number; gamma: number; vignette: number; tonemap: 0 | 1; fullbright: boolean;
}

export class Post {
  readonly sceneRT: THREE.WebGLRenderTarget;
  private readonly hazeRT: THREE.WebGLRenderTarget;
  private readonly bloomRTs: THREE.WebGLRenderTarget[] = [];
  private readonly memRTs: THREE.WebGLRenderTarget[];
  private memCur = 0;
  private readonly quad = new FullScreenQuad();
  private readonly hazeMat: THREE.ShaderMaterial;
  private readonly preMat: THREE.ShaderMaterial;
  private readonly downMat: THREE.ShaderMaterial;
  private readonly upMat: THREE.ShaderMaterial;
  private readonly memMat: THREE.ShaderMaterial;
  private readonly compMat: THREE.ShaderMaterial;
  private readonly blackTex: THREE.DataTexture;
  private frame = 0;
  private w = 1; private h = 1;
  bloomValid = false;
  hazeValid = false;

  constructor(readonly quality: Quality, private readonly dirt: THREE.Texture) {
    const samples = quality === 'high' ? 4 : quality === 'medium' ? 2 : 0;
    const hdr = { type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter } as const;
    this.sceneRT = new THREE.WebGLRenderTarget(1, 1, { ...hdr, samples, depthBuffer: true, depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType) });
    this.hazeRT = new THREE.WebGLRenderTarget(1, 1, { ...hdr, depthBuffer: false });
    for (let i = 0; i < (quality === 'low' ? 4 : 6); i++) this.bloomRTs.push(new THREE.WebGLRenderTarget(1, 1, { ...hdr, depthBuffer: false }));
    this.memRTs = [0, 1].map(() => new THREE.WebGLRenderTarget(1, 1, { ...hdr, depthBuffer: false }));
    this.blackTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); this.blackTex.needsUpdate = true;
    const steps = quality === 'low' ? 8 : quality === 'medium' ? 14 : 22;
    const mk = (fs: string, uniforms: Record<string, THREE.IUniform>, blending: THREE.Blending = THREE.NoBlending): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({ vertexShader: VS, fragmentShader: fs, uniforms, depthTest: false, depthWrite: false, blending });
    this.hazeMat = mk(HAZE_FS(steps), { ...lightUniforms, uDepth: { value: null }, uInvProj: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() }, uDensity: { value: 0.03 }, uFloorMist: { value: 0 }, uMaxDist: { value: 30 }, uFrame: { value: 0 }, uRes: { value: new THREE.Vector2() } });
    this.preMat = mk(PREFILTER_FS, { uScene: { value: null }, uHaze: { value: null }, uThreshold: { value: 1.2 }, uTexel: { value: new THREE.Vector2() }, uHazeOn: { value: 0 } });
    this.downMat = mk(DOWN_FS, { uSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
    this.upMat = mk(UP_FS, { uSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uWeight: { value: 1 } }, THREE.AdditiveBlending);
    const tm = { uTonemap: { value: 0 } };
    this.memMat = mk(MEM_FS, { ...tm, uDepth: { value: null }, uPrev: { value: null }, uScene: { value: null }, uBloom: { value: null }, uHaze: { value: null }, uCapture: { value: 0 }, uRatio: { value: 1 }, uBlur: { value: 0 }, uTexel: { value: new THREE.Vector2() }, uExposure: { value: 1 }, uGain: { value: 1 }, uHazeOn: { value: 0 }, uBloomStr: { value: 0 }, uPrevRot: { value: new THREE.Matrix3() }, uNewTan: { value: new THREE.Vector2(1, 1) }, uPrevTan: { value: new THREE.Vector2(1, 1) } });
    this.compMat = mk(COMPOSITE_FS, {
      ...tm, uDepthC: { value: null }, uScene: { value: null }, uBloom: { value: null }, uHaze: { value: null }, uMem: { value: null }, uDirt: { value: dirt },
      uExposure: { value: 1 }, uBloomStr: { value: 0 }, uDirtStr: { value: 0 }, uCA: { value: 0 }, uHazeOn: { value: 0 },
      uSceneGain: { value: 1 }, uMemVisible: { value: 0 }, uMemAge: { value: 0 }, uMemReproj: { value: 0 }, uReduced: { value: 0 },
      uMemRot: { value: new THREE.Matrix3() }, uCurTan: { value: new THREE.Vector2(1, 1) }, uMemTan: { value: new THREE.Vector2(1, 1) }, uMemTexel: { value: new THREE.Vector2() },
      uGrain: { value: 0.03 }, uFrame: { value: 0 }, uGamma: { value: 1 }, uVignette: { value: 0.35 }, uRes: { value: new THREE.Vector2() },
    });
    // the composite shares the tonemap uniform object with the memory pass
    this.compMat.uniforms.uTonemap = this.memMat.uniforms.uTonemap!;
  }

  setTonemap(t: 0 | 1): void { this.memMat.uniforms.uTonemap!.value = t; }

  resize(w: number, h: number, scale: number): void {
    const sw = Math.max(1, Math.round(w * scale)), sh = Math.max(1, Math.round(h * scale));
    this.w = sw; this.h = sh;
    this.sceneRT.setSize(sw, sh);
    const hw = Math.max(1, sw >> 1), hh = Math.max(1, sh >> 1);
    this.hazeRT.setSize(hw, hh);
    this.bloomRTs.forEach((rt, i) => rt.setSize(Math.max(1, sw >> (i + 1)), Math.max(1, sh >> (i + 1))));
    for (const m of this.memRTs) m.setSize(hw, hh);
    this.memMat.uniforms.uTexel!.value.set(1 / hw, 1 / hh);
    this.compMat.uniforms.uMemTexel!.value.set(1 / hw, 1 / hh);
    this.compMat.uniforms.uRes!.value.set(w, h);
    this.hazeMat.uniforms.uRes!.value.set(hw, hh);
  }

  private pass(r: THREE.WebGLRenderer, mat: THREE.Material, target: THREE.WebGLRenderTarget | null, clear = true): void {
    r.setRenderTarget(target);
    if (clear) r.clear(true, false, false);
    this.quad.material = mat;
    this.quad.render(r);
  }

  haze(r: THREE.WebGLRenderer, cam: THREE.PerspectiveCamera, density: number, floorMist: number): void {
    const u = this.hazeMat.uniforms;
    u.uDepth!.value = this.sceneRT.depthTexture;
    u.uInvProj!.value.copy(cam.projectionMatrixInverse);
    u.uCamWorld!.value.copy(cam.matrixWorld);
    u.uDensity!.value = density; u.uFloorMist!.value = floorMist;
    u.uFrame!.value = this.frame % 64;
    this.pass(r, this.hazeMat, this.hazeRT);
    this.hazeValid = true;
  }

  bloom(r: THREE.WebGLRenderer, threshold: number, hazeOn: boolean): void {
    const p = this.preMat.uniforms;
    p.uScene!.value = this.sceneRT.texture; p.uHaze!.value = this.hazeRT.texture; p.uHazeOn!.value = hazeOn ? 1 : 0;
    p.uThreshold!.value = threshold;
    p.uTexel!.value.set(1 / this.w, 1 / this.h);
    this.pass(r, this.preMat, this.bloomRTs[0]!);
    for (let i = 1; i < this.bloomRTs.length; i++) {
      const src = this.bloomRTs[i - 1]!;
      this.downMat.uniforms.uSrc!.value = src.texture;
      this.downMat.uniforms.uTexel!.value.set(1 / src.width, 1 / src.height);
      this.pass(r, this.downMat, this.bloomRTs[i]!);
    }
    for (let i = this.bloomRTs.length - 1; i > 0; i--) {
      const src = this.bloomRTs[i]!;
      this.upMat.uniforms.uSrc!.value = src.texture;
      this.upMat.uniforms.uTexel!.value.set(1 / src.width, 1 / src.height);
      this.upMat.uniforms.uWeight!.value = 1;
      this.pass(r, this.upMat, this.bloomRTs[i - 1]!, false);
    }
    this.bloomValid = true;
  }

  /** advance the afterimage buffer; on capture frames burn the current frame into it */
  memory(r: THREE.WebGLRenderer, o: { capture: boolean; ratio: number; blur: number; exposure: number; gain: number; hazeOn: boolean; bloomStr: number; prevRot: THREE.Matrix3; newTan: THREE.Vector2; prevTan: THREE.Vector2 }): void {
    const u = this.memMat.uniforms;
    u.uPrev!.value = this.memRTs[this.memCur]!.texture;
    u.uScene!.value = this.sceneRT.texture;
    u.uBloom!.value = this.bloomValid ? this.bloomRTs[0]!.texture : this.blackTex;
    u.uHaze!.value = this.hazeRT.texture; u.uHazeOn!.value = o.hazeOn ? 1 : 0; u.uDepth!.value = this.sceneRT.depthTexture;
    u.uCapture!.value = o.capture ? 1 : 0; u.uRatio!.value = o.ratio; u.uBlur!.value = o.blur;
    u.uExposure!.value = o.exposure; u.uGain!.value = o.gain; u.uBloomStr!.value = o.bloomStr;
    u.uPrevRot!.value.copy(o.prevRot); u.uNewTan!.value.copy(o.newTan); u.uPrevTan!.value.copy(o.prevTan);
    this.memCur ^= 1;
    this.pass(r, this.memMat, this.memRTs[this.memCur]!);
  }
  clearMemory(r: THREE.WebGLRenderer): void {
    for (const m of this.memRTs) { r.setRenderTarget(m); r.setClearColor(0x000000, 1); r.clear(true, false, false); }
  }

  composite(r: THREE.WebGLRenderer, p: CompositeParams): void {
    const u = this.compMat.uniforms;
    this.frame++;
    u.uScene!.value = this.sceneRT.texture;
    u.uBloom!.value = this.bloomValid ? this.bloomRTs[0]!.texture : this.blackTex;
    u.uHaze!.value = this.hazeRT.texture;
    u.uMem!.value = this.memRTs[this.memCur]!.texture;
    u.uDepthC!.value = this.sceneRT.depthTexture;
    u.uExposure!.value = p.exposure; u.uBloomStr!.value = this.bloomValid ? p.bloomStr : 0; u.uDirtStr!.value = this.bloomValid ? p.dirtStr : 0;
    u.uCA!.value = p.ca; u.uHazeOn!.value = p.hazeOn && this.hazeValid ? 1 : 0; u.uSceneGain!.value = p.sceneGain;
    u.uMemVisible!.value = p.fullbright ? 0 : p.memVisible; u.uMemAge!.value = p.memAge; u.uMemReproj!.value = p.memReproj; u.uReduced!.value = p.reduced ? 1 : 0;
    // rotation taking current view-space directions into the capture camera's view space
    const inv = p.memQuat.clone().invert().multiply(p.curCam.quaternion);
    u.uMemRot!.value.setFromMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(inv));
    const ty = Math.tan((p.curCam.fov * Math.PI) / 360);
    u.uCurTan!.value.set(ty * p.curCam.aspect, ty);
    u.uMemTan!.value.copy(p.memTan);
    u.uGrain!.value = p.grain; u.uFrame!.value = this.frame % 1000; u.uGamma!.value = p.gamma; u.uVignette!.value = p.vignette;
    this.setTonemap(p.tonemap);
    this.pass(r, this.compMat, null);
  }

  get frameIndex(): number { return this.frame; }

  dispose(): void {
    this.sceneRT.dispose(); this.hazeRT.dispose();
    for (const b of this.bloomRTs) b.dispose();
    for (const m of this.memRTs) m.dispose();
    for (const m of [this.hazeMat, this.preMat, this.downMat, this.upMat, this.memMat, this.compMat]) m.dispose();
    this.quad.dispose(); this.blackTex.dispose(); this.dirt.dispose();
  }
}
