/**
 * Procedural geometry for the first-person pistol ("Kestrel 9", an original design) and the gloved hands.
 * Gun space: metres, bore axis along -Z, +Y up, origin on the bore axis at the rear face of the slide.
 * Hands are SDF-modelled (welded fingers, gloves, cuffs, sleeves) with the same mesher as the creature.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  accelerate, add, ellipsoid, frame, len, meshField, mul, norm, roundCone, smoothstep, sphere, sub, vnoise,
  type Field, type Prim, type V3,
} from '../creature/sdf';

export type Quality = 'low' | 'medium' | 'high';

// ------------------------------------------------------------------ shading helpers
const NOISE = /* glsl */ `
float vm_hash(vec3 p){ p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float vm_noise(vec3 x){ vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(vm_hash(i), vm_hash(i + vec3(1,0,0)), f.x), mix(vm_hash(i + vec3(0,1,0)), vm_hash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(vm_hash(i + vec3(0,0,1)), vm_hash(i + vec3(1,0,1)), f.x), mix(vm_hash(i + vec3(0,1,1)), vm_hash(i + vec3(1,1,1)), f.x), f.y), f.z); }
`;
/** a procedural object-space bump, applied in finalize() */
const BUMPS = new WeakMap<THREE.Material, { glsl: string; scale: number }>();
function bumped(mat: THREE.MeshStandardMaterial, heightGlsl: string, scale: number, _key: string): THREE.MeshStandardMaterial {
  BUMPS.set(mat, { glsl: heightGlsl, scale });
  return mat;
}

/** shared uniforms of the muzzle-gas fill light (view space position, colour * intensity) */
export interface FillUniforms { uFillPos: { value: THREE.Vector3 }; uFillColor: { value: THREE.Color } }

/**
 * Compiles bump + the muzzle-gas fill into a material. The fill is a small, non-shadowing point light
 * evaluated only by viewmodel materials (no cost for the world): for the frames of the flash the burning
 * gas around the muzzle lights the slide top, sights, knuckles and cuffs from the front and sides.
 */
function finalize(mat: THREE.MeshStandardMaterial, key: string, fill: FillUniforms): void {
  const bump = BUMPS.get(mat);
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uFillPos = fill.uFillPos;
    sh.uniforms.uFillColor = fill.uFillColor;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vObj;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvObj = position;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vObj;\nuniform vec3 uFillPos; uniform vec3 uFillColor;\n${NOISE}\nfloat vm_h(vec3 p){ float fw = max(length(fwidth(p)), 1e-6); ${bump ? bump.glsl : 'return 0.0;'} }`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
${bump ? `{ float hh = vm_h(vObj); vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition);
  vec3 r1 = cross(sy, normal), r2 = cross(normal, sx); float det = dot(sx, r1) * faceDirection;
  vec3 g = sign(det) * (dFdx(hh) * r1 + dFdy(hh) * r2) * ${bump.scale.toFixed(6)};
  normal = normalize(abs(det) * normal - g); }` : ''}`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
if (uFillColor.r + uFillColor.g + uFillColor.b > 0.0) {
  vec3 fp = -vViewPosition; vec3 Ld = uFillPos - fp; float d2 = max(dot(Ld, Ld), 0.0009); vec3 L = Ld * inversesqrt(d2);
  float nl = max(dot(normal, L), 0.0);
  vec3 irr = uFillColor / d2;
  reflectedLight.directDiffuse += irr * (nl * 0.8 + 0.2) * BRDF_Lambert(material.diffuseColor);
  reflectedLight.directSpecular += irr * nl * BRDF_GGX(L, geometryViewDir, normal, material);
}`);
  };
  mat.customProgramCacheKey = () => 'vm-' + key + (bump ? '-b' : '');
}

export interface Materials {
  steel: THREE.MeshStandardMaterial;
  polymer: THREE.MeshStandardMaterial;
  barrel: THREE.MeshStandardMaterial;
  dark: THREE.MeshStandardMaterial;
  brass: THREE.MeshStandardMaterial;
  glove: THREE.MeshStandardMaterial;
  sleeve: THREE.MeshStandardMaterial;
  tritium: THREE.MeshBasicMaterial;
  tritiumRing: THREE.MeshStandardMaterial;
  witness: THREE.MeshStandardMaterial;
  halo: THREE.SpriteMaterial;
  witnessHalo: THREE.SpriteMaterial;
  flame: THREE.MeshBasicMaterial;
  ember: THREE.SpriteMaterial;
  fill: FillUniforms;
  all: THREE.Material[];
  textures: THREE.Texture[];
}

function haloTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.18, 'rgba(255,255,255,0.55)');
  gr.addColorStop(0.45, 'rgba(255,255,255,0.12)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function createMaterials(quality: Quality): Materials {
  const hi = quality !== 'low';
  const steel = new THREE.MeshStandardMaterial({ color: 0x3a3c40, metalness: 0.9, roughness: 0.22 });
  const polymer = new THREE.MeshStandardMaterial({ color: 0x1b1b1c, metalness: 0.0, roughness: 0.62 });
  // stippled grip below the frame rails (gun space y < -0.04)
  const barrel = new THREE.MeshStandardMaterial({ color: 0x5a5852, metalness: 0.9, roughness: 0.28 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x050505, metalness: 0.2, roughness: 0.8 });
  const brass = new THREE.MeshStandardMaterial({ color: 0xc4954a, metalness: 1.0, roughness: 0.24 });
  const glove = new THREE.MeshStandardMaterial({ color: 0x232220, metalness: 0.0, roughness: 0.55 });
  // smooth woven nylon: a low-frequency grain only. The old 2600/m weave bump aliased into moire at
  // viewmodel distance (sub-pixel frequency through derivative-based bump mapping).
  if (hi) bumped(glove, `return vm_noise(p * 160.0) * (1.0 - smoothstep(0.3, 0.6, fw * 160.0));`, 0.0005, 'glove');
  const sleeve = new THREE.MeshStandardMaterial({ color: 0x2a2c22, metalness: 0.0, roughness: 0.93 });
  if (hi) bumped(sleeve, `return vm_noise(p * 60.0) * (1.0 - smoothstep(0.3, 0.6, fw * 60.0));`, 0.0012, 'sleeve');
  const tritium = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.4, 1.0, 0.5).multiplyScalar(3.0), toneMapped: false });
  const tritiumRing = new THREE.MeshStandardMaterial({ color: 0xd8d8d0, metalness: 0, roughness: 0.4, emissive: new THREE.Color(0.02, 0.05, 0.025) });
  const witness = new THREE.MeshStandardMaterial({ color: 0xff7a1a, emissive: new THREE.Color(1.0, 0.38, 0.05), emissiveIntensity: 0, roughness: 0.5 });
  const tex = haloTexture();
  const halo = new THREE.SpriteMaterial({ map: tex, color: new THREE.Color(0.25, 1.0, 0.4), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, opacity: 0.5, toneMapped: false });
  const witnessHalo = new THREE.SpriteMaterial({ map: tex, color: new THREE.Color(1.0, 0.45, 0.1), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: false, opacity: 0, toneMapped: false });
  const fill: FillUniforms = { uFillPos: { value: new THREE.Vector3() }, uFillColor: { value: new THREE.Color(0, 0, 0) } };
  const lit = { steel, polymer, barrel, dark, brass, glove, sleeve, tritiumRing, witness };
  for (const [k, m] of Object.entries(lit)) finalize(m, k, fill);
  const flame = new THREE.MeshBasicMaterial({ vertexColors: true, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide });
  const ember = new THREE.SpriteMaterial({ map: tex, color: new THREE.Color(1.0, 0.5, 0.15), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, opacity: 0, toneMapped: false });
  const all = [steel, polymer, barrel, dark, brass, glove, sleeve, tritium, tritiumRing, witness, halo, witnessHalo, flame, ember];
  return { steel, polymer, barrel, dark, brass, glove, sleeve, tritium, tritiumRing, witness, halo, witnessHalo, flame, ember, fill, all, textures: [tex] };
}

// ------------------------------------------------------------------ gun
type P2 = [number, number];
/** extrude a polygon given in (forward u = -z, up v = y) along X, centred on x = 0 */
function sideExtrude(pts: P2[], width: number, bevel: number, holes: P2[][] = [], curveSegs = 1): THREE.BufferGeometry {
  const sh = new THREE.Shape(pts.map(([u, v]) => new THREE.Vector2(u, v)));
  for (const h of holes) sh.holes.push(new THREE.Path(h.map(([u, v]) => new THREE.Vector2(u, v))));
  const g = new THREE.ExtrudeGeometry(sh, { depth: width - 2 * bevel, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2, curveSegments: curveSegs });
  g.rotateY(Math.PI / 2); // shape x -> -z, extrusion z -> x
  g.translate(-(width - 2 * bevel) / 2, 0, 0);
  g.computeVertexNormals();
  return g;
}
/** extrude a cross-section given in (x, y) along Z, spanning z1..z0 (z1 < z0) */
function crossExtrude(pts: P2[], z0: number, z1: number, bevel: number): THREE.BufferGeometry {
  const sh = new THREE.Shape(pts.map(([x, y]) => new THREE.Vector2(x, y)));
  const depth = Math.abs(z0 - z1) - 2 * bevel;
  const g = new THREE.ExtrudeGeometry(sh, { depth, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel * 0.6, bevelOffset: -bevel * 0.6, bevelSegments: 2, curveSegments: 1 });
  g.translate(0, 0, Math.min(z0, z1) + bevel);
  g.computeVertexNormals();
  return g;
}
const box = (w: number, h: number, d: number, x: number, y: number, z: number): THREE.BufferGeometry => new THREE.BoxGeometry(w, h, d).translate(x, y, z);

export interface GunParts {
  root: THREE.Group;
  slide: THREE.Group;
  trigger: THREE.Object3D;
  mag: THREE.Group;
  muzzle: THREE.Object3D;
  port: THREE.Object3D;
  witness: THREE.Mesh;
  witnessHalo: THREE.Sprite;
  dots: THREE.Object3D[];
  geometries: THREE.BufferGeometry[];
}

export const SLIDE_LEN = 0.19;
export const GRIP_AXIS = new THREE.Vector3(0, -0.962, 0.275).normalize();
/** gun-space height of the sight line (centre of the tritium dots) */
export const SIGHT_Y = 0.0195 + 0.0057;
export const MAG_SEAT = new THREE.Vector3(0, -0.02, 0.006);

export function buildGun(M: Materials): GunParts {
  const geos: THREE.BufferGeometry[] = [];
  const mesh = (g: THREE.BufferGeometry, m: THREE.Material, parent: THREE.Object3D, name = ''): THREE.Mesh => {
    geos.push(g);
    const o = new THREE.Mesh(g, m);
    o.name = name;
    o.castShadow = false; // the flash light sits at this muzzle: self-shadowing would only add acne
    o.receiveShadow = false;
    parent.add(o);
    return o;
  };
  const root = new THREE.Group();
  root.name = 'pistol';

  // ---- frame (polymer): dust cover, trigger guard, angled grip, beavertail
  const frameProfile: P2[] = [
    [-0.006, -0.0105], [0.176, -0.0105], [0.18, -0.014], [0.18, -0.027], [0.172, -0.031], [0.128, -0.031],
    [0.127, -0.043], [0.121, -0.056], [0.108, -0.062], [0.08, -0.064], [0.062, -0.06], [0.054, -0.052],
    [0.05, -0.058], [0.046, -0.07], [0.047, -0.082], [0.041, -0.094], [0.042, -0.106], [0.036, -0.118], [0.034, -0.128], [0.026, -0.146],
    [0.022, -0.151], [-0.03, -0.151], [-0.035, -0.146], [-0.031, -0.12], [-0.022, -0.085], [-0.014, -0.05],
    [-0.016, -0.038], [-0.03, -0.03], [-0.034, -0.024], [-0.028, -0.019], [-0.012, -0.0105],
  ];
  const guardHole: P2[] = [[0.117, -0.034], [0.116, -0.046], [0.11, -0.053], [0.098, -0.057], [0.078, -0.058], [0.064, -0.054], [0.058, -0.046], [0.06, -0.034]];
  mesh(sideExtrude(frameProfile, 0.022, 0.0016, [guardHole]), M.polymer, root, 'frame');
  // accessory rail grooves under the dust cover
  for (let k = 0; k < 3; k++) mesh(box(0.0225, 0.0016, 0.006, 0, -0.026, -0.14 - k * 0.011), M.dark, root);
  // controls on the left: slide stop, takedown lever, magazine release
  mesh(box(0.003, 0.004, 0.026, -0.0118, -0.0135, -0.062), M.steel, root, 'slide-stop');
  mesh(box(0.0025, 0.0035, 0.008, -0.0118, -0.019, -0.106), M.steel, root, 'takedown');
  mesh(box(0.0035, 0.008, 0.007, -0.0115, -0.043, -0.048), M.polymer, root, 'mag-release');
  // trigger: a curved blade with a safety tab
  const trigger = new THREE.Group();
  trigger.position.set(0, -0.034, -0.088);
  root.add(trigger);
  const trig: P2[] = [[-0.002, 0.0], [0.004, 0.0], [0.0055, -0.006], [0.0045, -0.013], [0.0015, -0.019], [-0.002, -0.021], [-0.003, -0.019], [0.0, -0.013], [0.001, -0.006], [-0.002, -0.002]];
  mesh(sideExtrude(trig, 0.0055, 0.0006), M.polymer, trigger, 'trigger');
  mesh(box(0.0018, 0.008, 0.0016, 0, -0.011, 0.002), M.polymer, trigger);

  // ---- barrel (visible at the port, the muzzle and when the slide is back)
  const barrel = new THREE.CylinderGeometry(0.0062, 0.0062, 0.146, 12).rotateX(Math.PI / 2).translate(0, 0.0, -0.118);
  mesh(barrel, M.barrel, root, 'barrel');
  mesh(box(0.0125, 0.0135, 0.046, 0, 0.0048, -0.072), M.barrel, root, 'barrel-hood');
  mesh(new THREE.CylinderGeometry(0.0046, 0.0046, 0.004, 16).rotateX(Math.PI / 2).translate(0, 0, -0.1905), M.dark, root, 'bore');
  mesh(new THREE.CylinderGeometry(0.0032, 0.0032, 0.01, 12).rotateX(Math.PI / 2).translate(0, -0.0165, -0.186), M.steel, root, 'guide-rod');

  // ---- slide (steel): rear section, ejection-port section (open top-right), front section
  const slide = new THREE.Group();
  slide.name = 'slide';
  root.add(slide);
  const W = 0.0122, yb = -0.0105, yt = 0.0195, ch = 0.0042;
  const full: P2[] = [[-W, yb], [W, yb], [W, yt - ch], [W - ch, yt], [-W + ch, yt], [-W, yt - ch]];
  // ejection port: open across the top-right so the barrel hood (and the empty-chamber insert) shows
  const portSec: P2[] = [[-W, yb], [W, yb], [W, 0.0015], [-0.0035, 0.0015], [-0.0035, yt], [-W + ch, yt], [-W, yt - ch]];
  mesh(crossExtrude(full, 0.0, -0.046, 0.0012), M.steel, slide, 'slide-rear');
  mesh(crossExtrude(portSec, -0.046, -0.098, 0.0006), M.steel, slide, 'slide-port');
  mesh(crossExtrude(full, -0.098, -SLIDE_LEN, 0.0016), M.steel, slide, 'slide-front');
  // muzzle bore opening in the slide face
  mesh(new THREE.CylinderGeometry(0.0072, 0.0072, 0.0012, 20).rotateX(Math.PI / 2).translate(0, 0, -SLIDE_LEN - 0.0002), M.dark, slide);
  // cocking serrations (rear) and a short set at the front, both sides
  for (const s of [-1, 1]) {
    for (let k = 0; k < 8; k++) mesh(box(0.0009, 0.021, 0.0013, s * (W + 0.00025), 0.0035, -0.008 - k * 0.0034), M.steel, slide);
    for (let k = 0; k < 5; k++) mesh(box(0.0009, 0.016, 0.0012, s * (W + 0.00025), 0.004, -0.15 - k * 0.0034), M.steel, slide);
  }
  // extractor on the right of the port
  mesh(box(0.0016, 0.004, 0.018, W + 0.0004, 0.0035, -0.036), M.barrel, slide, 'extractor');
  // rear sight: a dovetailed block with a U notch and two tritium vials
  mesh(box(0.0215, 0.0045, 0.009, 0, yt + 0.0016, -0.008), M.steel, slide, 'rear-sight-base');
  for (const s of [-1, 1]) mesh(box(0.0075, 0.0055, 0.008, s * 0.0068, yt + 0.0055, -0.0078), M.steel, slide, 'rear-sight-ear');
  // front sight post
  mesh(box(0.0048, 0.0084, 0.0075, 0, yt + 0.0042, -0.179), M.steel, slide, 'front-sight');
  const dots: THREE.Object3D[] = [];
  const vial = (x: number, y: number, z: number): void => {
    const ring = mesh(new THREE.CylinderGeometry(0.0022, 0.0022, 0.0006, 16).rotateX(Math.PI / 2).translate(x, y, z + 0.0003), M.tritiumRing, slide);
    void ring;
    const core = mesh(new THREE.SphereGeometry(0.00155, 8, 6).translate(x, y, z + 0.0006), M.tritium, slide, 'tritium');
    core.renderOrder = 2;
    if (Math.abs(x) < 1e-6) { // one soft halo, on the front dot only (three sprites cost three draws)
      const halo = new THREE.Sprite(M.halo);
      halo.position.set(x, y, z + 0.0012);
      halo.scale.setScalar(0.03);
      halo.renderOrder = 3;
      slide.add(halo);
    }
    dots.push(core);
  };
  vial(-0.0068, yt + 0.0057, -0.0037);
  vial(0.0068, yt + 0.0057, -0.0037);
  vial(0, yt + 0.0057, -0.1752); // level with the rear pair: a true three-dot sight picture

  // ---- empty-chamber cue: a luminous amber insert on the barrel hood, seen through the port; it only glows
  // when the slide has locked back on an empty magazine
  const witness = mesh(box(0.008, 0.0035, 0.0012, 0, 0.0095, -0.0488), M.witness, root, 'empty-cue');
  const witnessHalo = new THREE.Sprite(M.witnessHalo);
  witnessHalo.position.set(0, 0.011, -0.046);
  witnessHalo.renderOrder = 4;
  witnessHalo.scale.setScalar(0.022);
  root.add(witnessHalo);

  // ---- magazine: body hidden in the grip, extended baseplate below it
  const mag = new THREE.Group();
  mag.name = 'magazine';
  root.add(mag);
  const magBody = sideExtrude([[0.028, 0], [-0.006, 0], [-0.016, -0.04], [-0.027, -0.12], [0.008, -0.12], [0.017, -0.04]], 0.019, 0.0008);
  mesh(magBody, M.steel, mag, 'mag-body');
  mesh(sideExtrude([[0.026, -0.12], [-0.03, -0.12], [-0.032, -0.126], [-0.027, -0.131], [0.022, -0.131], [0.027, -0.126]], 0.0235, 0.0012), M.polymer, mag, 'baseplate');
  mag.position.copy(MAG_SEAT);

  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0, -0.196);
  root.add(muzzle);
  const port = new THREE.Object3D();
  port.position.set(0.008, 0.008, -0.06);
  root.add(port);
  return { root, slide, trigger, mag, muzzle, port, witness, witnessHalo, dots, geometries: geos };
}

/** muzzle flame: a hot core cone plus five lobes, re-posed per shot (additive, gradient vertex colours) */
export function buildFlame(M: Materials): { root: THREE.Group; core: THREE.Mesh; lobes: THREE.Mesh[]; ember: THREE.Sprite; geos: THREE.BufferGeometry[] } {
  const grad = (g: THREE.BufferGeometry, hot: THREE.Color, cool: THREE.Color, h: number): THREE.BufferGeometry => {
    const pos = g.attributes.position as THREE.BufferAttribute;
    const col = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const t = clampN((pos.getY(i) + h / 2) / h, 0, 1); // 0 at the base, 1 at the tip
      const c = hot.clone().lerp(cool, Math.pow(t, 0.7)).multiplyScalar(1 - Math.pow(t, 1.6));
      col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.translate(0, h / 2, 0); // base at the origin, pointing +Y
    return g;
  };
  const root = new THREE.Group();
  root.name = 'muzzle-flame';
  const coreG = grad(new THREE.ConeGeometry(0.011, 1, 9, 3, true), new THREE.Color(5, 4.2, 3), new THREE.Color(2.2, 0.8, 0.15), 1);
  const core = new THREE.Mesh(coreG, M.flame);
  root.add(core);
  const lobeG = grad(new THREE.ConeGeometry(0.008, 1, 7, 3, true), new THREE.Color(3.6, 2.2, 0.9), new THREE.Color(1.4, 0.35, 0.05), 1);
  const lobes: THREE.Mesh[] = [];
  for (let i = 0; i < 5; i++) { const m = new THREE.Mesh(lobeG, M.flame); root.add(m); lobes.push(m); }
  const ember = new THREE.Sprite(M.ember);
  ember.scale.setScalar(0.06);
  root.add(ember);
  root.traverse((o) => { o.castShadow = false; o.renderOrder = 5; o.frustumCulled = false; });
  root.visible = false;
  return { root, core, lobes, ember, geos: [coreG, lobeG] };
}
const clampN = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));

export function buildCasing(M: Materials): { mesh: THREE.Group; geos: THREE.BufferGeometry[] } {
  const g1 = new THREE.CylinderGeometry(0.0048, 0.0048, 0.0185, 14, 1, true);
  const g2 = new THREE.CylinderGeometry(0.005, 0.0044, 0.0014, 14).translate(0, -0.0095, 0);
  const g3 = new THREE.CircleGeometry(0.0043, 12).rotateX(-Math.PI / 2).translate(0, 0.009, 0);
  const grp = new THREE.Group();
  // one mesh per casing (brass body + rim); the dark primer face is folded into the rim
  const merged = mergeGeometries([g1.toNonIndexed(), g2.toNonIndexed(), g3.toNonIndexed()].map((g) => { for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k); return g; }), false)!;
  const a = new THREE.Mesh(merged, M.brass);
  (a.material as THREE.Material).side = THREE.DoubleSide;
  grp.add(a);
  grp.traverse((o) => { o.castShadow = false; });
  return { mesh: grp, geos: [g1, g2, g3, merged] };
}

// ------------------------------------------------------------------ hands (SDF)
/** a point on the outside of the grip: t along the grip axis from its top, phi around it (0 = front, +90 = right) */
function gripPoint(t: number, phi: number, out: number): V3 {
  const top: V3 = [0, -0.04, -0.012];
  const a: V3 = [GRIP_AXIS.x, GRIP_AXIS.y, GRIP_AXIS.z];
  const f: V3 = norm([0, -0.275, -0.962]); // forward, perpendicular to the axis
  const rd = 0.0255 + out, rw = 0.0128 + out;
  const c = Math.cos(phi), s = Math.sin(phi);
  return add(add(add(top, mul(a, t)), mul(f, c * rd)), [s * rw, 0, 0]);
}

interface HandBuild { prims: Prim[] }
function handPrims(): { right: HandBuild; left: HandBuild; rightSleeve: HandBuild; leftSleeve: HandBuild; rack: HandBuild; rackSleeve: HandBuild } {
  const mk = (): HandBuild => ({ prims: [] });
  const R = mk(), L = mk(), RS = mk(), LS = mk();
  const cone = (H: HandBuild, a: V3, b: V3, r1: number, r2: number, k: number): void => {
    H.prims.push({ d: roundCone(a, b, r1, r2), c: mul(add(a, b), 0.5), r: len(sub(b, a)) / 2 + Math.max(r1, r2), k, bones: [0] });
  };
  const ball = (H: HandBuild, c: V3, r: number, k: number): void => { H.prims.push({ d: sphere(c, r), c, r, k, bones: [0] }); };
  const ell = (H: HandBuild, c: V3, r: V3, k: number, y: V3, z: V3): void => {
    const [ax, ay, az] = frame(y, z);
    H.prims.push({ d: ellipsoid(c, r, ax, ay, az), c, r: Math.max(...r), k, bones: [0] });
  };
  const finger = (H: HandBuild, pts: V3[], r0: number, r1: number): void => {
    for (let i = 0; i < pts.length - 1; i++) {
      const ra = r0 + (r1 - r0) * (i / (pts.length - 1)), rb = r0 + (r1 - r0) * ((i + 1) / (pts.length - 1));
      cone(H, pts[i]!, pts[i + 1]!, ra, rb, 0.0025);
      if (i > 0) ball(H, pts[i]!, ra * 1.08, 0.002); // knuckle
    }
  };
  // ---- right (firing) hand: palm on the right side and back strap, fingers wrapped under the guard
  ell(R, gripPoint(0.04, 2.1, 0.016), [0.016, 0.047, 0.034], 0.012, [GRIP_AXIS.x, GRIP_AXIS.y, GRIP_AXIS.z], [1, 0, 0.6]);
  ell(R, gripPoint(0.03, 3.0, 0.014), [0.022, 0.04, 0.016], 0.012, [GRIP_AXIS.x, GRIP_AXIS.y, GRIP_AXIS.z], [0.3, 0, 1]); // heel on the back strap
  for (const [k, t] of [0.03, 0.05, 0.069].entries()) {
    const out = 0.0088;
    const len0 = k === 2 ? 0.85 : 1;
    const pts = [gripPoint(t, 1.5, out + 0.004), gripPoint(t + 0.002, 0.75, out), gripPoint(t + 0.003, 0.0, out), gripPoint(t + 0.003, -0.75 * len0, out)];
    finger(R, pts, 0.0088 - k * 0.0005, 0.0076 - k * 0.0005);
  }
  // index finger on the trigger
  finger(R, [gripPoint(0.006, 1.5, 0.011), [0.019, -0.04, -0.052], [0.016, -0.044, -0.074], [0.004, -0.048, -0.084]], 0.0092, 0.0078);
  // thumb along the left side, high
  finger(R, [gripPoint(-0.002, 3.4, 0.014), [-0.02, -0.025, 0.004], [-0.022, -0.027, -0.03], [-0.0205, -0.026, -0.052]], 0.011, 0.0085);
  // wrist and glove cuff
  const rWrist: V3 = [0.016, -0.076, 0.062];
  cone(R, gripPoint(0.04, 2.4, 0.016), rWrist, 0.024, 0.026, 0.016);
  cone(R, add(rWrist, [0.004, -0.008, 0.016]), add(rWrist, [0.012, -0.026, 0.06]), 0.032, 0.034, 0.008); // cuff
  cone(RS, add(rWrist, [0.012, -0.028, 0.06]), [0.07, -0.2, 0.2], 0.046, 0.055, 0.02);
  // ---- left (support) hand: wraps over the right fingers, thumb forward along the frame
  const LO = 0.0255;
  ell(L, gripPoint(0.045, -1.9, 0.028), [0.017, 0.05, 0.036], 0.012, [GRIP_AXIS.x, GRIP_AXIS.y, GRIP_AXIS.z], [-1, 0, 0.5]);
  for (const [k, t] of [0.024, 0.043, 0.061, 0.077].entries()) {
    const pts = [gripPoint(t, -1.45, LO), gripPoint(t, -0.7, LO + 0.001), gripPoint(t + 0.001, 0.05, LO + 0.002), gripPoint(t + 0.001, 0.8 - k * 0.08, LO)];
    finger(L, pts, 0.0086 - k * 0.0004, 0.0075 - k * 0.0004);
  }
  finger(L, [gripPoint(0.01, -1.9, 0.03), [-0.03, -0.034, -0.02], [-0.028, -0.03, -0.05], [-0.025, -0.028, -0.072]], 0.0115, 0.009);
  const lWrist: V3 = [-0.042, -0.08, 0.048];
  cone(L, gripPoint(0.045, -2.2, 0.03), lWrist, 0.025, 0.026, 0.016);
  cone(L, add(lWrist, [-0.006, -0.008, 0.016]), add(lWrist, [-0.018, -0.024, 0.056]), 0.032, 0.034, 0.008);
  cone(LS, add(lWrist, [-0.018, -0.026, 0.056]), [-0.11, -0.2, 0.2], 0.046, 0.055, 0.02);
  // ---- left hand, overhand on the slide for the rack: palm over the rear serrations, fingers hooked
  // down the right flank, thumb down the left
  const K = mk(), KS = mk();
  ell(K, [0.002, 0.033, -0.026], [0.024, 0.0095, 0.036], 0.008, [0, 1, 0], [0, 0, 1]);
  for (const z of [-0.006, -0.019, -0.032, -0.045]) ball(K, [0.012, 0.039, z], 0.0085, 0.006); // knuckle ridge
  for (const [k, z] of [-0.006, -0.019, -0.032, -0.045].entries()) {
    finger(K, [[0.012, 0.037, z], [0.022, 0.027, z - 0.001], [0.0225, 0.01, z - 0.002], [0.019, -0.004, z - 0.002]], 0.0088 - k * 0.0004, 0.0076 - k * 0.0004);
  }
  finger(K, [[-0.018, 0.034, -0.002], [-0.0215, 0.02, -0.01], [-0.021, 0.006, -0.022]], 0.0108, 0.009);
  const kWrist: V3 = [-0.036, 0.05, 0.03];
  cone(K, [-0.012, 0.038, -0.01], kWrist, 0.024, 0.026, 0.014);
  cone(K, add(kWrist, [-0.008, 0.002, 0.014]), add(kWrist, [-0.026, -0.006, 0.05]), 0.032, 0.034, 0.008);
  cone(KS, add(kWrist, [-0.026, -0.008, 0.05]), [-0.14, -0.2, 0.2], 0.046, 0.055, 0.02);
  return { right: R, left: L, rightSleeve: RS, leftSleeve: LS, rack: K, rackSleeve: KS };
}

function meshPrims(H: HandBuild, h: number, detail: (p: V3, d: number) => number): THREE.BufferGeometry {
  const f: Field = { prims: H.prims, detail };
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of H.prims) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k]!, p.c[k]! - p.r - 0.01); max[k] = Math.max(max[k]!, p.c[k]! + p.r + 0.01); }
  accelerate(f, min, max, Math.max(0.01, h * 4), 0.02);
  const m = meshField(f, min, max, h);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(m.normals, 3));
  g.setIndex(new THREE.BufferAttribute(m.indices, 1));
  g.computeBoundingSphere();
  return g;
}

type HandGeos = { right: THREE.BufferGeometry; left: THREE.BufferGeometry; rightSleeve: THREE.BufferGeometry; leftSleeve: THREE.BufferGeometry; rack: THREE.BufferGeometry; rackSleeve: THREE.BufferGeometry };
const handCache = new Map<Quality, HandGeos>();
export function buildHands(quality: Quality): HandGeos {
  const hit = handCache.get(quality);
  if (hit) return hit;
  const H = handPrims();
  const h = quality === 'high' ? 0.0042 : quality === 'medium' ? 0.0046 : 0.0058;
  const gloveDetail = (p: V3, d: number): number => d + 0.00015 * vnoise(p[0] * 60, p[1] * 60, p[2] * 60, 2);
  const sleeveDetail = (p: V3, d: number): number => {
    // canvas folds bunching toward the cuff
    const fold = Math.sin(p[2] * 95 + 3 * vnoise(p[0] * 30, p[1] * 30, p[2] * 30, 4)) * 0.004 * smoothstep(0.45, 0.1, p[2]);
    return d + fold + 0.0012 * vnoise(p[0] * 40, p[1] * 40, p[2] * 40, 9);
  };
  const out = {
    right: meshPrims(H.right, h, gloveDetail),
    left: meshPrims(H.left, h, gloveDetail),
    rightSleeve: meshPrims(H.rightSleeve, h * 3.5, sleeveDetail),
    leftSleeve: meshPrims(H.leftSleeve, h * 3.5, sleeveDetail),
    rack: meshPrims(H.rack, h, gloveDetail),
    rackSleeve: meshPrims(H.rackSleeve, h * 3.5, sleeveDetail),
  };
  handCache.set(quality, out);
  return out;
}
