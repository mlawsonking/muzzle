/**
 * The muzzle-flash light as seen by custom shaders (dust motes, smoke, haze). Mirrors three's
 * physically based spot light (inverse-square with smooth cutoff, smoothstep cone) and samples
 * its RGBA-packed shadow map, so particles and fog are occluded exactly like the surfaces.
 */
import * as THREE from 'three';

export const lightUniforms = {
  uLPos: { value: new THREE.Vector3() },
  uLDir: { value: new THREE.Vector3(0, 0, -1) },
  uLColor: { value: new THREE.Vector3() },      // colour * intensity (candela)
  uLCosOuter: { value: 0.5 },
  uLCosInner: { value: 0.8 },
  uLDist: { value: 30 },
  uShadowMap: { value: null as THREE.Texture | null },
  uShadowMatrix: { value: new THREE.Matrix4() },
  uShadowOn: { value: 0 },
  uFPos: { value: new THREE.Vector3() },
  uFColor: { value: new THREE.Vector3() },
  uFDist: { value: 5 },
  uTime: { value: 0 },
  uCamPos: { value: new THREE.Vector3() },
};

export const LIGHT_GLSL = /* glsl */ `
#include <packing>
#define LC_DECAY 2.0
uniform vec3 uLPos; uniform vec3 uLDir; uniform vec3 uLColor; uniform float uLCosOuter; uniform float uLCosInner; uniform float uLDist;
uniform sampler2D uShadowMap; uniform mat4 uShadowMatrix; uniform float uShadowOn;
uniform vec3 uFPos; uniform vec3 uFColor; uniform float uFDist;
uniform float uTime; uniform vec3 uCamPos;
float lcDepth(vec4 v) { return unpackRGBAToDepth(v); }
float lcShadow(vec3 wp) {
  if (uShadowOn < 0.5) return 1.0;
  vec4 sc = uShadowMatrix * vec4(wp, 1.0);
  sc.xyz /= sc.w;
  if (sc.w <= 0.0 || sc.x < 0.0 || sc.x > 1.0 || sc.y < 0.0 || sc.y > 1.0 || sc.z > 1.0) return 1.0;
  float d = lcDepth(texture2D(uShadowMap, sc.xy));
  return step(sc.z - 0.0015, d);
}
float lcFalloff(float d, float cutoff) {
  float x = d / cutoff;
  float c = clamp(1.0 - x * x * x * x, 0.0, 1.0);
  return c * c / max(pow(d, LC_DECAY), 0.13);
}
// irradiance-like value at a point in the air from the spot (with shadow) and the fill
vec3 lcSpot(vec3 wp, float useShadow) {
  vec3 L = uLPos - wp; float d = length(L);
  float cone = smoothstep(uLCosOuter, uLCosInner, dot(-L / max(d, 1e-4), uLDir));
  if (cone <= 0.0) return vec3(0.0);
  float sh = useShadow > 0.5 ? lcShadow(wp) : 1.0;
  return uLColor * lcFalloff(d, uLDist) * cone * sh;
}
vec3 lcFill(vec3 wp) { float d = length(uFPos - wp); return uFColor * lcFalloff(d, uFDist); }
`;
