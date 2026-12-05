/**
 * Post pipeline (all custom, one HDR scene target):
 *   haze     – half-res ray-march through drifting dust/mist lit by the flash, occluded by its
 *              shadow map (only while the light is on: free in the dark)
 *   bloom    – threshold + mip chain on the flash core, sparks and embers (only while needed)
 *   memory   – the AFTERIMAGE: the peak-flash frame burned into a buffer together with its view
 *              depth (the gun's pixels filled from around them). It does not change after the
 *              capture: every frame the stored depth is turned back into a grid of world points and
 *              projected through the CURRENT camera (full rotation and translation; one instanced
 *              draw, depth-tested), so it stays attached to the world as you turn and walk, sliding
 *              off-screen and stretching thin where it never saw (depth edges).
 *              With age (memoryCurve, ~10 s) it dims, blurs, drifts, erodes in patches and shifts
 *              to a green phosphene where edges outlive flat areas: vaguer, not just darker.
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

// memory capture: burn the flash frame (tonemapped, contrast-expanded) + linear view depth in alpha.
// Gun pixels (squashed depth range) are never burned in: colour and depth are filled from around them.
const MEM_FS = /* glsl */ `
${COMMON}
uniform sampler2D uScene; uniform sampler2D uBloom; uniform sampler2D uHaze; uniform sampler2D uDepth;
uniform float uExposure; uniform float uGain; uniform float uHazeOn; uniform float uBloomStr; uniform float uNear; uniform float uFar;
uniform sampler2D uMask; uniform float uMaskOn; uniform vec2 uMaskTexel;
varying vec2 vUv;
float linDepth(float d) { float z = d * 2.0 - 1.0; return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear)); }
vec3 burnAt(vec2 uv) {
  vec3 hdr = texture2D(uScene, uv).rgb + texture2D(uBloom, uv).rgb * uBloomStr;
  if (uHazeOn > 0.5) hdr += texture2D(uHaze, uv).rgb;
  vec3 disp = tonemap(hdr * uExposure);
  // burn-in: bright regions saturate the retina more than mid-tones; contrast-expanded so a dark figure
  // against a lit wall remains a clear hole in the memory
  return pow(disp, vec3(1.35)) * (0.6 + 0.9 * smoothstep(0.05, 0.7, luma(disp))) * uGain;
}
// The hunter is burned in on purpose, harder than the rest of the frame: a solid black figure, its dish a pale
// concave shape, and a thin pale fringe just outside its outline (the retina's edge contrast), so "where it WAS"
// stays a legible shape in the memory for seconds (r = body coverage, g = lit dish, from the creature mask).
vec3 creatureBurn(vec3 c, vec2 uv) {
  if (uMaskOn < 0.5) return c;
  vec4 m = texture2D(uMask, uv);
  float around = 0.0;
  for (int k = 0; k < 8; k++) {
    float an = float(k) * 0.7854;
    vec2 o = vec2(cos(an), sin(an));
    around = max(around, texture2D(uMask, uv + o * uMaskTexel * 2.5).r);
    around = max(around, texture2D(uMask, uv + o * uMaskTexel * 5.0).r * 0.6);
  }
  float fringe = around * (1.0 - m.r);
  c *= 1.0 - 0.94 * m.r;
  c += vec3(0.12, 0.13, 0.14) * fringe * uGain;
  c = max(c, vec3(0.62, 0.68, 0.74) * m.g * uGain);
  return c;
}
void main() {
  float d = texture2D(uDepth, vUv).r;
  if (d >= 0.045) { gl_FragColor = vec4(creatureBurn(burnAt(vUv), vUv), linDepth(d)); return; }
  vec3 acc = vec3(0.0); float zacc = 0.0, wsum = 0.0;
  for (int k = 0; k < 12; k++) {
    float an = float(k) * 0.5236 + 0.26;
    for (int r = 1; r <= 3; r++) {
      vec2 o = vec2(cos(an), sin(an) * 1.7778) * float(r) * 0.055;
      vec2 uv = vUv + o;
      if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) continue;
      float dd = texture2D(uDepth, uv).r;
      if (dd < 0.045) continue;
      float w = 1.0 / float(r);
      acc += burnAt(uv) * w; zacc += linDepth(dd) * w; wsum += w;
    }
  }
  gl_FragColor = wsum > 0.0 ? vec4(acc / wsum * 0.8, zacc / wsum) : vec4(0.0, 0.0, 0.0, uFar);
}`;

// creature mask for the memory capture: the skinned hunter, depth-tested against the flash frame's depth.
// r = 1 on the body; g = how much of the dish lining faces the eye (its concave interior)
const MASK_VS = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>
attribute float aRetro;
varying float vRetro; varying vec3 vN; varying vec3 vV;
void main() {
  #include <skinbase_vertex>
  #include <beginnormal_vertex>
  #include <skinnormal_vertex>
  #include <begin_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
  vRetro = aRetro;
  vN = normalize(normalMatrix * objectNormal);
  vV = -mvPosition.xyz;
}`;
const MASK_FS = /* glsl */ `
uniform sampler2D uDepth; uniform vec2 uRes;
varying float vRetro; varying vec3 vN; varying vec3 vV;
void main() {
  float sd = texture2D(uDepth, gl_FragCoord.xy / uRes).r;
  if (gl_FragCoord.z > sd + 0.0004) discard;
  vec3 n = normalize(vN); if (!gl_FrontFacing) n = -n;
  float facing = dot(n, normalize(vV));
  float dish = vRetro * smoothstep(0.05, 0.45, facing);
  gl_FragColor = vec4(1.0, dish, 0.0, 1.0);
}`;

// memory projection: a grid over the memory (one quad per cell, instanced); each vertex is the remembered
// world point (memory uv + stored depth) seen from the CURRENT camera. Output: the memory uv, how much to
// trust it (cells spanning a depth edge stretch into thin "curtains": low trust), coverage.
const MEMPROJ_VS = /* glsl */ `
attribute vec2 aCell;
uniform sampler2D uMem; uniform vec2 uGrid; uniform vec2 uMemTan; uniform mat3 uMemToCur; uniform vec3 uMemToCurT; uniform mat4 uCurProj;
varying vec3 vMuvW; varying float vOk;
float zAt(vec2 m) { return max(textureLod(uMem, m, 0.0).a, 0.05); }
void main() {
  vec2 c0 = aCell / uGrid, c1 = (aCell + 1.0) / uGrid;
  vec2 m = mix(c0, c1, position.xy);
  float a = zAt(c0), b = zAt(vec2(c1.x, c0.y)), c = zAt(vec2(c0.x, c1.y)), d = zAt(c1);
  float ratio = max(max(a, b), max(c, d)) / min(min(a, b), min(c, d));
  // a cell spanning a depth edge only stretches into a "curtain" once the eye has MOVED (rotation has no parallax):
  // standing still, trust it fully, or the edge of every remembered figure turns into an 8 px staircase
  vOk = mix(1.0, 1.0 - smoothstep(1.12, 1.5, ratio), smoothstep(0.03, 0.3, length(uMemToCurT)));
  float z = zAt(m);
  vec3 pc = uMemToCur * vec3((m * 2.0 - 1.0) * uMemTan * z, -z) + uMemToCurT;
  gl_Position = uCurProj * vec4(pc, 1.0);
  // screen-linear (not perspective-correct) interpolation of the memory uv inside a cell: with the camera where
  // it was at the flash, every pixel maps back onto exactly itself. Perspective-correct interpolation across a
  // cell that spans a depth edge (a thin limb in front of a wall) skewed the lookup by pixels and smeared the
  // wall over the hunter in 8 px blocks, in the flash frame itself.
  vMuvW = vec3(m * gl_Position.w, gl_Position.w);
}`;
const MEMPROJ_FS = /* glsl */ `
varying vec3 vMuvW; varying float vOk;
void main() { gl_FragColor = vec4(vMuvW.xy / vMuvW.z, vOk, 1.0); }`;

const COMPOSITE_FS = /* glsl */ `
${COMMON}
uniform sampler2D uScene; uniform sampler2D uBloom; uniform sampler2D uHaze; uniform sampler2D uMem; uniform sampler2D uDirt; uniform sampler2D uDepthC;
uniform float uExposure; uniform float uBloomStr; uniform float uDirtStr; uniform float uCA; uniform float uHazeOn;
uniform float uSceneGain; uniform float uMemVisible; uniform float uMemAge; uniform float uMemReproj; uniform float uReduced;
uniform sampler2D uMemProj; uniform vec2 uMemTexel; uniform float uMemGain;
uniform float uGrain; uniform float uFrame; uniform float uGamma; uniform float uVignette; uniform vec2 uRes;
varying vec2 vUv;
float vh(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(vh(i), vh(i + vec2(1.0, 0.0)), f.x), mix(vh(i + vec2(0.0, 1.0)), vh(i + vec2(1.0, 1.0)), f.x), f.y); }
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

  // ---- afterimage: a memory of the room, attached to the world
  // where the gun is now, it blocks the view: no afterimage over it (its own burn is never stored)
  float gunNow = 1.0 - smoothstep(0.045, 0.3, texture2D(uDepthC, uv).r);
  if (uMemVisible > 0.0 && uMemGain > 0.0 && gunNow < 0.99) {
    // which remembered point lies under this pixel now (projected through the current camera, depth-tested)
    vec4 mp = texture2D(uMemProj, uv);
    vec2 muv = vec2(-1.0); float trust = 0.0;
    if (mp.a > 0.5) { muv = mix(uv, mp.xy, uMemReproj); trust = mix(1.0, mp.z, uMemReproj); }
    // older: the remembered room drifts a little and slowly (never jumps)
    float vague = smoothstep(1.5, 10.0, uMemAge);
    vec2 wq = muv * vec2(2.3, 1.6);
    muv += (vec2(vnoise(wq + vec2(0.0, uMemAge * 0.06)), vnoise(wq + vec2(17.3, -uMemAge * 0.05))) - 0.5) * 0.026 * vague;
    if (trust > 0.0 && all(greaterThan(muv, vec2(0.0))) && all(lessThan(muv, vec2(1.0)))) {
      float blurR = 1.0 + 6.0 * smoothstep(0.3, 9.5, uMemAge);
      vec3 m = memAt(muv, blurR);
      vec3 mb = memAt(muv, blurR * 4.0 + 3.0);
      float l = luma(m), lb = luma(mb);
      // flat areas fade first; edges and the brightest shapes outlive them
      float shift = smoothstep(0.02, 0.7, uMemAge);
      float edge = max(0.0, l - lb * 0.85);
      vec3 phos = vec3(0.58, 1.0, 0.74) * (l * mix(0.95, 0.6, vague) + edge * (1.0 + 1.6 * shift));
      vec3 mcol = mix(m, phos, shift);
      // the shift re-weights (flat areas fade, edges hold); it never makes a remembered pixel brighter
      mcol *= min(1.0, l / max(luma(mcol), 1e-5));
      // never saturated red: pull reds toward amber in reduced-flash mode
      if (uReduced > 0.5) mcol = mix(mcol, vec3(luma(mcol)) * vec3(1.0, 0.92, 0.78), 0.5);
      // a dark shape against a lit surface stays a hole: darken where the pixel is darker than its surround
      float hollow = max(0.0, lb - l) / max(lb, 0.02);
      mcol *= 1.0 - 0.85 * smoothstep(0.08, 0.5, hollow);
      // it erodes in patches (fixed to the remembered world, not the screen) as it gets old
      float er = 0.4 * smoothstep(3.5, 10.5, uMemAge);
      float patchy = smoothstep(er - 0.12, er + 0.12, vnoise(muv * vec2(6.0, 3.5) + 3.7) * 0.7 + vnoise(muv * vec2(15.0, 9.0)) * 0.3);
      // the remembered frame has soft borders (it is a memory, not a window)
      vec2 e = min(muv, 1.0 - muv);
      mcol *= uMemGain * uMemVisible * trust * patchy * smoothstep(0.0, 0.12, min(e.x, e.y * 1.6)) * (1.0 - gunNow);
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
  curCam: THREE.PerspectiveCamera; memQuat: THREE.Quaternion; memPos: THREE.Vector3; memTan: THREE.Vector2;
  /** brightness envelope of the memory at memAge (memoryCurve) */
  memGain: number;
  grain: number; gamma: number; vignette: number; tonemap: 0 | 1; fullbright: boolean;
}

export class Post {
  readonly sceneRT: THREE.WebGLRenderTarget;
  private readonly hazeRT: THREE.WebGLRenderTarget;
  private readonly bloomRTs: THREE.WebGLRenderTarget[] = [];
  private readonly memRT: THREE.WebGLRenderTarget;
  private readonly maskRT: THREE.WebGLRenderTarget;
  private readonly maskMat: THREE.ShaderMaterial;
  /** per-pixel memory uv for the current view (projected grid of remembered points) */
  private readonly memProjRT: THREE.WebGLRenderTarget;
  private readonly memProjMat: THREE.ShaderMaterial;
  private readonly memProjScene = new THREE.Scene();
  private readonly memProjCam = new THREE.Camera();
  private readonly memGridGeo: THREE.InstancedBufferGeometry;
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
    // rgb = burned frame, a = linear view depth (metres) of the remembered point
    this.memRT = new THREE.WebGLRenderTarget(1, 1, { ...hdr, depthBuffer: false });
    this.maskRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: true });
    this.maskMat = new THREE.ShaderMaterial({ vertexShader: MASK_VS, fragmentShader: MASK_FS, side: THREE.DoubleSide, uniforms: { uDepth: { value: null }, uRes: { value: new THREE.Vector2(1, 1) } } });
    this.memProjRT = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true });
    const GX = 160, GY = 90;
    this.memGridGeo = new THREE.InstancedBufferGeometry();
    this.memGridGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 3));
    this.memGridGeo.setIndex([0, 1, 2, 0, 2, 3]);
    const cells = new Float32Array(GX * GY * 2);
    for (let y = 0, i = 0; y < GY; y++) for (let x = 0; x < GX; x++, i += 2) { cells[i] = x; cells[i + 1] = y; }
    this.memGridGeo.setAttribute('aCell', new THREE.InstancedBufferAttribute(cells, 2));
    this.memGridGeo.instanceCount = GX * GY;
    this.memProjMat = new THREE.ShaderMaterial({
      vertexShader: MEMPROJ_VS, fragmentShader: MEMPROJ_FS, side: THREE.DoubleSide, depthTest: true, depthWrite: true,
      uniforms: { uMem: { value: null }, uGrid: { value: new THREE.Vector2(GX, GY) }, uMemTan: { value: new THREE.Vector2(1, 1) }, uMemToCur: { value: new THREE.Matrix3() }, uMemToCurT: { value: new THREE.Vector3() }, uCurProj: { value: new THREE.Matrix4() } },
    });
    const gridMesh = new THREE.Mesh(this.memGridGeo, this.memProjMat);
    gridMesh.frustumCulled = false;
    this.memProjScene.add(gridMesh);
    this.blackTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); this.blackTex.needsUpdate = true;
    const steps = quality === 'low' ? 8 : quality === 'medium' ? 14 : 22;
    const mk = (fs: string, uniforms: Record<string, THREE.IUniform>, blending: THREE.Blending = THREE.NoBlending): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({ vertexShader: VS, fragmentShader: fs, uniforms, depthTest: false, depthWrite: false, blending });
    this.hazeMat = mk(HAZE_FS(steps), { ...lightUniforms, uDepth: { value: null }, uInvProj: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() }, uDensity: { value: 0.03 }, uFloorMist: { value: 0 }, uMaxDist: { value: 30 }, uFrame: { value: 0 }, uRes: { value: new THREE.Vector2() } });
    this.preMat = mk(PREFILTER_FS, { uScene: { value: null }, uHaze: { value: null }, uThreshold: { value: 1.2 }, uTexel: { value: new THREE.Vector2() }, uHazeOn: { value: 0 } });
    this.downMat = mk(DOWN_FS, { uSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
    this.upMat = mk(UP_FS, { uSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uWeight: { value: 1 } }, THREE.AdditiveBlending);
    const tm = { uTonemap: { value: 0 } };
    this.memMat = mk(MEM_FS, { ...tm, uDepth: { value: null }, uScene: { value: null }, uBloom: { value: null }, uHaze: { value: null }, uExposure: { value: 1 }, uGain: { value: 1 }, uHazeOn: { value: 0 }, uBloomStr: { value: 0 }, uNear: { value: 0.03 }, uFar: { value: 120 }, uMask: { value: null }, uMaskOn: { value: 0 }, uMaskTexel: { value: new THREE.Vector2() } });
    this.compMat = mk(COMPOSITE_FS, {
      ...tm, uDepthC: { value: null }, uScene: { value: null }, uBloom: { value: null }, uHaze: { value: null }, uMem: { value: null }, uDirt: { value: dirt },
      uExposure: { value: 1 }, uBloomStr: { value: 0 }, uDirtStr: { value: 0 }, uCA: { value: 0 }, uHazeOn: { value: 0 },
      uSceneGain: { value: 1 }, uMemVisible: { value: 0 }, uMemAge: { value: 0 }, uMemReproj: { value: 0 }, uReduced: { value: 0 },
      uMemProj: { value: null }, uMemGain: { value: 0 },
      uMemTexel: { value: new THREE.Vector2() },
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
    this.memRT.setSize(hw, hh);
    this.maskRT.setSize(hw, hh);
    this.memMat.uniforms.uMaskTexel!.value.set(1 / hw, 1 / hh);
    this.maskMat.uniforms.uRes!.value.set(hw, hh);
    this.memProjRT.setSize(hw, hh);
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

  /** burn the current (flash) frame and its depth into the memory; it is not touched again until the next flash */
  capture(r: THREE.WebGLRenderer, o: { exposure: number; gain: number; hazeOn: boolean; bloomStr: number; near: number; far: number; creature?: { root: THREE.Object3D; camera: THREE.Camera } | null }): void {
    const u = this.memMat.uniforms;
    u.uMaskOn!.value = o.creature ? this.renderMask(r, o.creature.root, o.creature.camera) : 0;
    u.uMask!.value = this.maskRT.texture;
    u.uScene!.value = this.sceneRT.texture;
    u.uBloom!.value = this.bloomValid ? this.bloomRTs[0]!.texture : this.blackTex;
    u.uHaze!.value = this.hazeRT.texture; u.uHazeOn!.value = o.hazeOn ? 1 : 0; u.uDepth!.value = this.sceneRT.depthTexture;
    u.uExposure!.value = o.exposure; u.uGain!.value = o.gain; u.uBloomStr!.value = o.bloomStr;
    u.uNear!.value = o.near; u.uFar!.value = o.far;
    this.pass(r, this.memMat, this.memRT);
  }
  /** the hunter alone, with the mask material, depth-tested against the scene: 1 if anything was drawn */
  private renderMask(r: THREE.WebGLRenderer, root: THREE.Object3D, cam: THREE.Camera): number {
    this.maskMat.uniforms.uDepth!.value = this.sceneRT.depthTexture;
    const saved: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
    root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { saved.push([m, m.material]); m.material = this.maskMat; } });
    if (!saved.length) return 0;
    const parent = root.parent; // render it in place (its world matrix), then put it back
    r.setRenderTarget(this.maskRT);
    r.setClearColor(0x000000, 0);
    r.clear(true, true, false);
    const vis = root.visible; root.visible = true;
    r.render(root, cam);
    root.visible = vis;
    r.setClearColor(0x000000, 1);
    for (const [m, mat] of saved) m.material = mat;
    void parent;
    return 1;
  }
  clearMemory(r: THREE.WebGLRenderer): void {
    r.setRenderTarget(this.memRT); r.setClearColor(0x000000, 1); r.clear(true, false, false);
  }

  composite(r: THREE.WebGLRenderer, p: CompositeParams): void {
    const u = this.compMat.uniforms;
    this.frame++;
    u.uScene!.value = this.sceneRT.texture;
    u.uBloom!.value = this.bloomValid ? this.bloomRTs[0]!.texture : this.blackTex;
    u.uHaze!.value = this.hazeRT.texture;
    u.uMem!.value = this.memRT.texture;
    u.uDepthC!.value = this.sceneRT.depthTexture;
    u.uExposure!.value = p.exposure; u.uBloomStr!.value = this.bloomValid ? p.bloomStr : 0; u.uDirtStr!.value = this.bloomValid ? p.dirtStr : 0;
    u.uCA!.value = p.ca; u.uHazeOn!.value = p.hazeOn && this.hazeValid ? 1 : 0; u.uSceneGain!.value = p.sceneGain;
    u.uMemVisible!.value = p.fullbright ? 0 : p.memVisible; u.uMemAge!.value = p.memAge; u.uMemReproj!.value = p.memReproj; u.uReduced!.value = p.reduced ? 1 : 0;
    if (u.uMemVisible!.value > 0 && p.memGain > 0) this.projectMemory(r, p);
    u.uMemProj!.value = this.memProjRT.texture;
    u.uMemGain!.value = p.memGain;
    u.uGrain!.value = p.grain; u.uFrame!.value = this.frame % 1000; u.uGamma!.value = p.gamma; u.uVignette!.value = p.vignette;
    this.setTonemap(p.tonemap);
    this.pass(r, this.compMat, null);
  }

  /** project the remembered points through the current camera: memory uv per pixel (memProjRT) */
  private projectMemory(r: THREE.WebGLRenderer, p: CompositeParams): void {
    const u = this.memProjMat.uniforms;
    const curInv = p.curCam.quaternion.clone().invert();
    // memory view -> current view: rotation (current^-1 * memory) and the capture eye in current view space
    u.uMemToCur!.value.setFromMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(curInv.clone().multiply(p.memQuat)));
    u.uMemToCurT!.value.copy(p.memPos).sub(p.curCam.position).applyQuaternion(curInv);
    u.uMemTan!.value.copy(p.memTan);
    u.uCurProj!.value.copy(p.curCam.projectionMatrix);
    u.uMem!.value = this.memRT.texture;
    r.setRenderTarget(this.memProjRT);
    r.setClearColor(0x000000, 0);
    r.clear(true, true, false);
    r.render(this.memProjScene, this.memProjCam);
    r.setClearColor(0x000000, 1);
  }

  get frameIndex(): number { return this.frame; }

  dispose(): void {
    this.sceneRT.dispose(); this.hazeRT.dispose();
    for (const b of this.bloomRTs) b.dispose();
    this.memRT.dispose(); this.maskRT.dispose(); this.maskMat.dispose(); this.memProjRT.dispose(); this.memProjMat.dispose(); this.memGridGeo.dispose();
    for (const m of [this.hazeMat, this.preMat, this.downMat, this.upMat, this.memMat, this.compMat]) m.dispose();
    this.quad.dispose(); this.blackTex.dispose(); this.dirt.dispose();
  }
}
