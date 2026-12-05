/**
 * Oil-on-rubber skin. Physical material with a hard clearcoat; normal detail (wrinkles, striations,
 * pores) is generated in the shader from bind-space position, so it sticks to the skin while skinned.
 * Rib membranes flutter in the vertex shader (aMembrane attribute).
 */
import * as THREE from 'three';
import type { Quality } from './body';

export interface CreatureMaterial {
  material: THREE.MeshPhysicalMaterial | THREE.MeshStandardMaterial;
  uniforms: { uTime: { value: number }; uFlutter: { value: number }; uFlutterSeed: { value: number } };
}

const NOISE_GLSL = /* glsl */ `
float cr_hash(vec3 p){ p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float cr_noise(vec3 x){
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(cr_hash(i), cr_hash(i + vec3(1,0,0)), f.x), mix(cr_hash(i + vec3(0,1,0)), cr_hash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(cr_hash(i + vec3(0,0,1)), cr_hash(i + vec3(1,0,1)), f.x), mix(cr_hash(i + vec3(0,1,1)), cr_hash(i + vec3(1,1,1)), f.x), f.y), f.z);
}
`;

export function createCreatureMaterial(quality: Quality): CreatureMaterial {
  const uniforms = { uTime: { value: 0 }, uFlutter: { value: 0.3 }, uFlutterSeed: { value: 0 } };
  const mat = quality === 'low'
    ? new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.22, metalness: 0.0 })
    : new THREE.MeshPhysicalMaterial({
        vertexColors: true,
        roughness: 0.5,
        metalness: 0.0,
        clearcoat: 0.7,
        clearcoatRoughness: 0.11,
        specularIntensity: 0.12,
      });
  mat.name = 'auditor-skin';
  const detailed = quality !== 'low';
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
attribute float aMembrane;
attribute float aRetro;
varying float vRetro;
uniform float uTime; uniform float uFlutter; uniform float uFlutterSeed;
varying vec3 vBind;
varying float vMembrane;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vBind = position;
vMembrane = aMembrane;
vRetro = aRetro;
{
  // tympanic slits: fast, irregular flutter travelling along the ribs
  float ph = position.y * 140.0 - position.z * 60.0 + uFlutterSeed;
  float fl = sin(uTime * 47.0 + ph) * 0.6 + sin(uTime * 83.0 + ph * 1.7) * 0.4;
  transformed += objectNormal * aMembrane * uFlutter * 0.0055 * fl;
}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <lights_physical_pars_fragment>', THREE.ShaderChunk.lights_physical_pars_fragment.replace(
        'reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );\n}',
        'reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );\n\treflectedLight.directSpecular += cr_retro( directLight.direction, directLight.color, geometryNormal, geometryViewDir ) + cr_rim( directLight.direction, directLight.color, geometryNormal, geometryViewDir );\n}'))
      .replace('#include <common>', `#include <common>
varying vec3 vBind;
varying float vMembrane;
varying float vRetro;
${NOISE_GLSL}
// Retro-reflective dish lining: returns light straight back toward its source (the player's muzzle,
// next to the eye). Driven only by incident light, so it is exactly zero in darkness. Compressed so a
// disc 30 m down a corridor still reads while a close one does not blow out.
vec3 cr_retro(vec3 L, vec3 col, vec3 N, vec3 V){
  if (vRetro <= 0.001) return vec3(0.0);
  float lobe = pow(max(dot(L, V), 0.0), 12.0);
  vec3 irr = col * (0.35 + 0.65 * max(dot(N, L), 0.0));
  float e = dot(irr, vec3(0.3, 0.59, 0.11));
  if (e <= 0.0) return vec3(0.0);
  // near-constant apparent brightness from 2 m to 30 m: a pale, cold disc that never clips to white
  float k = 0.55 * e / (e + 0.0025);
  // the lining: fibrous radial texture and concentric growth, so it reads as tissue, not a lamp
  float r = length(vBind.xy - vec2(0.0, 2.235));
  float lining = 0.55 + 0.25 * sin(r * 260.0) * 0.5 + 0.45 * cr_noise(vec3(atan(vBind.y - 2.235, vBind.x) * 9.0, r * 60.0, 0.0)) ;
  return k * lobe * vRetro * lining * vec3(0.74, 0.82, 0.9) * (0.55 + 0.45 * max(dot(N, V), 0.0));
}
// Wet edge: a film of liquid on a curved black body catches the flash along its outline (the light sits a hand's
// width from the eye, so the grazing skin still sees it). Compressed like the dish, so the outline holds from 2 m to
// 10 m+ instead of fading with the square of the distance: the FORM (dish, hump, forelimbs) separates from a dark
// background where the black body alone would not. Zero in darkness.
vec3 cr_rim(vec3 L, vec3 col, vec3 N, vec3 V){
  float e = dot(col, vec3(0.3, 0.59, 0.11));
  if (e <= 0.0) return vec3(0.0);
  float nv = clamp(dot(N, V), 0.0, 1.0);
  float edge = pow(1.0 - nv, 3.0) * smoothstep(-0.25, 0.25, dot(N, L) + 0.15);
  return vec3(0.75, 0.8, 0.85) * 0.09 * edge * e / (e + 0.01);
}
float cr_height(vec3 p){
  // stretched, striated skin: anisotropic wrinkles plus pores; octaves fade out before they alias
  float fw = max(length(fwidth(p)), 1e-5);
  float h = 0.0;
  h += cr_noise(vec3(p.x * 90.0, p.y * 22.0, p.z * 90.0)) * 0.55 * (1.0 - smoothstep(0.15, 0.45, fw * 90.0));
  h += cr_noise(p * 210.0) * 0.25 * (1.0 - smoothstep(0.15, 0.45, fw * 210.0));
  h += cr_noise(p * 480.0) * 0.12 * (1.0 - smoothstep(0.15, 0.45, fw * 480.0));
  // fine concentric growth rings inside the dish (head region)
  float r = length(p.xy - vec2(0.0, 2.235));
  h += smoothstep(1.95, 2.05, p.y) * smoothstep(-0.02, -0.1, p.z) * sin(r * 260.0) * 0.25 * (1.0 - smoothstep(0.15, 0.45, fw * 260.0 / 6.28));
  return h;
}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
${detailed ? `{
  float hh = cr_height(vBind);
  float dHx = dFdx(hh), dHy = dFdy(hh);
  vec3 vSigmaX = dFdx(-vViewPosition), vSigmaY = dFdy(-vViewPosition);
  vec3 R1 = cross(vSigmaY, normal), R2 = cross(normal, vSigmaX);
  float fDet = dot(vSigmaX, R1) * faceDirection;
  vec3 vGrad = sign(fDet) * (dHx * R1 + dHy * R2) * 0.0016;
  normal = normalize(abs(fDet) * normal - vGrad);
}` : ''}`)
      // point-blank the flash would turn the pale-over-bone patches into a grey lump: compress the
      // diffuse response so the skin stays near-black and only the wet highlights blow out
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
reflectedLight.directDiffuse /= 1.0 + 30.0 * dot(reflectedLight.directDiffuse, vec3(0.3333));`)
      // wet highlights as a few long streaks along the limbs and ribs (noise stretched along the bind-space
      // long axis), the skin between them rough and black: no chrome dots
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
float crStreak = smoothstep(0.6, 0.7, cr_noise(vec3(vBind.x * 55.0, vBind.y * 4.0, vBind.z * 55.0)) * 0.7 + cr_noise(vec3(vBind.x * 9.0, vBind.y * 26.0, vBind.z * 9.0)) * 0.3);
// a broad wet sheen everywhere (so a black body still shows its FORM in a flash at 5-8 m, where it is otherwise
// black on a black corridor), tighter streaks on top
roughnessFactor = mix(0.4, 0.12, crStreak);`)
      // three widens lobes by the screen-space normal variation (specular AA). On thin wet limbs lit
      // from the camera that turns the whole body into a grey sheen; keep the lobes tight so the flash
      // draws hard coaxial highlights down each limb instead.
      .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>
material.roughness = min(max(roughnessFactor, 0.0525) + geometryRoughness * 0.35, 1.0);
#ifdef USE_CLEARCOAT
material.clearcoatRoughness = min(mix(0.3, 0.06, crStreak) + geometryRoughness * 0.2, 1.0);
material.clearcoat *= 0.55 + 0.45 * crStreak;
#endif`);
    if (detailed) {
      shader.fragmentShader = shader.fragmentShader.replace('#include <clearcoat_normal_fragment_begin>', `#include <clearcoat_normal_fragment_begin>
#ifdef USE_CLEARCOAT
clearcoatNormal = normalize(mix(clearcoatNormal, normal, 0.15));
#endif`);
    }
  };
  mat.customProgramCacheKey = () => 'auditor-skin-' + quality;
  return { material: mat, uniforms };
}
