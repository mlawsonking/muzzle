/**
 * Material library: procedural PBR maps -> MeshStandardMaterials. Floors get a planar-reflection
 * hook (wet patches mirror the flash-lit room; see reflection.ts). Every material is lit only by
 * the renderer's lights: there is no ambient term anywhere.
 */
import * as THREE from 'three';
import * as T from './textures';
import type { Quality } from './util';
import { lightUniforms } from './lightcommon';

/** Shared uniforms for the planar floor reflection (y = 0). */
export const reflUniforms = {
  uReflMap: { value: null as THREE.Texture | null },
  uReflMatrix: { value: new THREE.Matrix4() },
  uReflStrength: { value: 0 },
};

/**
 * Dark adaptation (no light involved): after a long time without a flash the eye starts to separate the
 * largest surfaces right in front of it from black. A faint grey term on room surfaces only (walls, lintels,
 * floors, ceilings, door frames and leaves; never props, which stay darker masses), keyed to view distance
 * (gone beyond ~2 m), independent of albedo and normal maps (no texture, no colour), slightly stronger on
 * surfaces facing the eye, broken by per-pixel temporal noise. uAdapt is 0 right after any flash.
 */
export const adaptUniforms = {
  uAdapt: { value: 0 },
  uAdaptNear: { value: 1.0 },
  uAdaptFar: { value: 2.1 },
  uAdaptFrame: { value: 0 },
};
export function injectAdapt(sh: THREE.WebGLProgramParametersWithUniforms): void {
  sh.uniforms.uAdapt = adaptUniforms.uAdapt;
  sh.uniforms.uAdaptNear = adaptUniforms.uAdaptNear;
  sh.uniforms.uAdaptFar = adaptUniforms.uAdaptFar;
  sh.uniforms.uAdaptFrame = adaptUniforms.uAdaptFrame;
  sh.fragmentShader = sh.fragmentShader
    .replace('#include <common>', '#include <common>\nuniform float uAdapt; uniform float uAdaptNear; uniform float uAdaptFar; uniform float uAdaptFrame;')
    .replace('#include <opaque_fragment>', `
      if (uAdapt > 0.0) {
        float adD = length(vViewPosition);
        float adK = uAdapt * (1.0 - smoothstep(uAdaptNear, uAdaptFar, adD));
        if (adK > 0.0) {
          vec3 adN = nonPerturbedNormal;
          float adF = abs(dot(adN, normalize(vViewPosition)));
          vec2 adP = floor(gl_FragCoord.xy * 0.5);
          float adR = fract(sin(dot(adP + uAdaptFrame * vec2(7.13, 3.71), vec2(12.9898, 78.233))) * 43758.5453);
          outgoingLight += vec3(adK * (0.45 + 0.55 * adF) * (0.55 + 0.9 * adR));
        }
      }
      #include <opaque_fragment>`);
}

/**
 * Retro-reflective paint (relay-room door frames and letter boards): sends the muzzle flash straight back at the
 * eye beside it, so those markings still read in a flash from 15-20 m where diffuse paint is a suggestion. Driven
 * only by the flash (zero in the dark), compressed with distance: about 3x diffuse paint at 15 m, little extra up close.
 */
export function injectRetro(sh: THREE.WebGLProgramParametersWithUniforms): void {
  sh.uniforms.uLColor = lightUniforms.uLColor;
  sh.fragmentShader = sh.fragmentShader
    .replace('#include <common>', '#include <common>\nuniform vec3 uLColor;')
    .replace('#include <opaque_fragment>', `
      {
        float rtD = length(vViewPosition);
        float rtE = dot(uLColor, vec3(0.3, 0.59, 0.11)) / max(rtD * rtD, 0.5);
        float rtF = sqrt(max(dot(normalize(nonPerturbedNormal), normalize(vViewPosition)) * -1.0, 0.0));
        outgoingLight += diffuseColor.rgb * 0.55 * rtF * rtE / (rtE + 0.3) * smoothstep(2.0, 6.0, rtD); // up close plain paint is bright enough
      }
      #include <opaque_fragment>`);
}

/** Inject a planar-reflection term weighted by gloss (1 - roughness) and Fresnel. */
export function makeReflective(m: THREE.MeshStandardMaterial, strength = 1, distort = 0.04): void {
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uReflMap = reflUniforms.uReflMap;
    sh.uniforms.uReflMatrix = reflUniforms.uReflMatrix;
    sh.uniforms.uReflStrength = reflUniforms.uReflStrength;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform mat4 uReflMatrix;\nvarying vec4 vReflCoord;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvReflCoord = uReflMatrix * (modelMatrix * vec4(transformed, 1.0));');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D uReflMap;\nuniform float uReflStrength;\nvarying vec4 vReflCoord;')
      .replace('#include <opaque_fragment>', `
        if (uReflStrength > 0.0) {
          vec3 nV = normalize(normal);
          vec4 rc = vReflCoord;
          rc.xy += nV.xy * ${distort.toFixed(3)} * rc.w;
          vec3 refl = texture2DProj(uReflMap, rc).rgb;
          float NdV = saturate(dot(nV, normalize(vViewPosition)));
          float fres = 0.03 + 0.97 * pow(1.0 - NdV, 5.0);
          float gloss = pow(saturate(1.0 - roughnessFactor), 3.0);
          outgoingLight += refl * fres * gloss * uReflStrength * ${strength.toFixed(3)};
        }
        #include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => 'refl' + strength.toFixed(3) + distort.toFixed(3);
}

export type MatKey =
  | 'concrete' | 'concreteDark' | 'panelCorridor' | 'panelOffice' | 'panelLift' | 'tile' | 'tileMint'
  | 'floorConcrete' | 'floorWet' | 'floorTile' | 'floorTileLab' | 'grate' | 'grateOpen'
  | 'ceilConcrete' | 'ceilTiles' | 'foam'
  | 'metalGrey' | 'metalGreen' | 'metalBlue' | 'metalBeige' | 'metalDark' | 'metalRed' | 'steel'
  | 'locker' | 'rack' | 'hazard' | 'tank' | 'wood' | 'laminate' | 'rubber' | 'glass' | 'cardboard' | 'paper' | 'pillar' | 'hazardRetro';

export interface MatLib {
  get(k: MatKey): THREE.MeshStandardMaterial;
  /** the same material plus the dark-adaptation term (room surfaces only) */
  getAdapted(k: MatKey): THREE.MeshStandardMaterial;
  /** materials used by floors (receive the reflection hook) */
  readonly floorKeys: ReadonlySet<MatKey>;
  dispose(): void;
}

export function createMaterials(quality: Quality, maxAniso: number): MatLib {
  const S = quality === 'low' ? 256 : 512;
  const disposables: { dispose(): void }[] = [];
  const mats = new Map<MatKey, THREE.MeshStandardMaterial>();
  const std = (k: MatKey, maps: T.SurfaceMaps | null, p: THREE.MeshStandardMaterialParameters = {}): void => {
    const m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 1, ...p });
    if (maps) {
      m.map = maps.map; m.normalMap = maps.normalMap; m.roughnessMap = maps.orm; m.metalnessMap = maps.orm;
      for (const t of [maps.map, maps.normalMap, maps.orm]) { t.anisotropy = Math.min(t.anisotropy, maxAniso); disposables.push(t); }
    } else if (p.metalness === undefined) m.metalness = 0;
    m.name = k;
    mats.set(k, m);
    disposables.push(m);
  };
  const concrete = T.concreteWall(S, 11, 0x8a857c);
  std('concrete', concrete);
  std('concreteDark', T.concreteWall(S, 12, 0x5d5a55));
  std('pillar', concrete, { color: 0xd0ccc4 });
  std('panelCorridor', T.paintedPanels(S, 21, 0x9fa3a1, 0x34403b));
  std('panelOffice', T.paintedPanels(S, 22, 0xa9aba4, 0x4c4a46));
  std('panelLift', T.paintedPanels(S, 23, 0x8d9295, 0x50565a));
  std('tile', T.tileWall(S, 31, 0xcfd0c6));
  std('tileMint', T.tileWall(S, 32, 0xa9c4b6));
  std('floorConcrete', T.concreteFloor(S, 41, 0.35));
  std('floorWet', T.concreteFloor(S, 42, 0.75));
  std('floorTile', T.tileFloor(S, 51, 0x8d8a80, 0x63625d));
  std('floorTileLab', T.tileFloor(S, 52, 0x9aa39c, 0x7c8580));
  std('grate', T.grate(S, 61, false));
  const go = T.grate(S, 62, true);
  std('grateOpen', go, { alphaTest: 0.5, side: THREE.DoubleSide });
  std('ceilConcrete', T.concreteWall(S, 13, 0x4a4844));
  std('ceilTiles', T.ceilingTiles(S, 71));
  std('foam', T.foam(S, 81));
  const pm = T.paintedMetal(S, 91);
  std('metalGrey', pm, { color: 0x8a8d8e });
  std('metalGreen', pm, { color: 0x56685c });
  std('metalBlue', pm, { color: 0x4c5d6e });
  std('metalBeige', pm, { color: 0xb3a98f });
  std('metalDark', pm, { color: 0x2e3033 });
  std('metalRed', pm, { color: 0x5a2219 });
  std('steel', null, { color: 0x8a8c8e, roughness: 0.55, metalness: 0.85 });
  std('locker', T.lockerDoor(S, 111), { color: 0x5f7180 });
  std('rack', T.rackFront(S, 121));
  std('hazard', T.hazard(S, 131));
  {
    const m = mats.get('hazard')!.clone();
    m.name = 'hazardRetro';
    m.onBeforeCompile = (sh) => injectRetro(sh);
    m.customProgramCacheKey = () => 'hazardRetro';
    mats.set('hazardRetro', m); disposables.push(m);
  }
  std('tank', T.tankSteel(S, 141));
  std('wood', T.crateWood(S, 101));
  std('laminate', T.laminate(S, 151));
  std('rubber', null, { color: 0x0c0c0c, roughness: 0.9, metalness: 0 });
  std('glass', null, { color: 0x050607, roughness: 0.05, metalness: 0.0 });
  std('cardboard', pm, { color: 0x8a6a42, metalness: 0 });
  std('paper', null, { color: 0xb9b4a6, roughness: 0.9, metalness: 0 });

  const floorKeys = new Set<MatKey>(['floorConcrete', 'floorWet', 'floorTile', 'floorTileLab', 'grate']);
  for (const k of floorKeys) makeReflective(mats.get(k)!);
  // glossy tiles and glass also mirror a little
  const adapted = new Map<MatKey, THREE.MeshStandardMaterial>();
  const getAdapted = (k: MatKey): THREE.MeshStandardMaterial => {
    let m = adapted.get(k);
    if (m) return m;
    const base = mats.get(k)!;
    m = base.clone();
    m.name = k + '+adapt';
    const prev = base.onBeforeCompile;
    const prevKey = base.customProgramCacheKey();
    m.onBeforeCompile = (sh, r) => { prev.call(base, sh, r); injectAdapt(sh); };
    m.customProgramCacheKey = () => prevKey + '|adapt';
    adapted.set(k, m);
    disposables.push(m);
    return m;
  };
  return {
    get: (k) => mats.get(k)!,
    getAdapted,
    floorKeys,
    dispose: () => { for (const d of disposables) d.dispose(); },
  };
}
