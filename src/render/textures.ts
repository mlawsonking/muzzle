/**
 * Procedural PBR surfaces, generated at load into DataTextures. Every surface is painted into
 * float layers (albedo sRGB, height, roughness, metalness, AO) and converted to:
 *   map (sRGB albedo), normalMap (from height, Sobel), orm (R = AO, G = roughness, B = metalness).
 * All patterns are tileable (periodic noise), so world-space UVs repeat seamlessly.
 */
import * as THREE from 'three';
import { rng } from './util';

export interface SurfaceMaps { map: THREE.Texture; normalMap: THREE.Texture; orm: THREE.Texture; alpha?: THREE.Texture }

/** Tileable value noise over a lattice of `period` cells. */
class TileNoise {
  private readonly v: Float32Array;
  constructor(readonly period: number, seed: number) {
    const r = rng(seed);
    this.v = new Float32Array(period * period);
    for (let i = 0; i < this.v.length; i++) this.v[i] = r();
  }
  /** u, v in [0,1) texture space */
  sample(u: number, v: number): number {
    const p = this.period;
    const x = u * p, y = v * p;
    const xi = Math.floor(x), yi = Math.floor(y);
    const fx = x - xi, fy = y - yi;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const x0 = ((xi % p) + p) % p, y0 = ((yi % p) + p) % p, x1 = (x0 + 1) % p, y1 = (y0 + 1) % p;
    const a = this.v[y0 * p + x0]!, b = this.v[y0 * p + x1]!, c = this.v[y1 * p + x0]!, d = this.v[y1 * p + x1]!;
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  }
}

export class Fbm {
  private readonly oct: TileNoise[] = [];
  constructor(base: number, octaves: number, seed: number) {
    for (let i = 0; i < octaves; i++) this.oct.push(new TileNoise(base << i, seed + i * 977));
  }
  /** 0..1 */
  at(u: number, v: number): number {
    let s = 0, a = 0.5, n = 0;
    for (const o of this.oct) { s += o.sample(u, v) * a; n += a; a *= 0.5; }
    return s / n;
  }
}

export class Surf {
  readonly n: number;
  readonly r: Float32Array; readonly g: Float32Array; readonly b: Float32Array;
  readonly h: Float32Array; readonly rough: Float32Array; readonly metal: Float32Array; readonly ao: Float32Array;
  alpha: Float32Array | null = null;
  readonly rand: () => number;
  constructor(readonly size: number, seed: number) {
    this.n = size * size;
    this.r = new Float32Array(this.n); this.g = new Float32Array(this.n); this.b = new Float32Array(this.n);
    this.h = new Float32Array(this.n); this.rough = new Float32Array(this.n).fill(0.8);
    this.metal = new Float32Array(this.n); this.ao = new Float32Array(this.n).fill(1);
    this.rand = rng(seed);
  }
  /** iterate every texel with u, v in [0,1) */
  each(fn: (i: number, u: number, v: number, x: number, y: number) => void): void {
    const s = this.size;
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) fn(y * s + x, (x + 0.5) / s, (y + 0.5) / s, x, y);
  }
  fill(c: [number, number, number]): void { this.r.fill(c[0]); this.g.fill(c[1]); this.b.fill(c[2]); }
  idx(x: number, y: number): number { const s = this.size; return (((y % s) + s) % s) * s + (((x % s) + s) % s); }
  /** multiply albedo at i */
  mul(i: number, k: number): void { this.r[i]! *= k; this.g[i]! *= k; this.b[i]! *= k; }
  mix(i: number, c: [number, number, number], t: number): void {
    this.r[i] = this.r[i]! + (c[0] - this.r[i]!) * t;
    this.g[i] = this.g[i]! + (c[1] - this.g[i]!) * t;
    this.b[i] = this.b[i]! + (c[2] - this.b[i]!) * t;
  }
  /** Stamp a wrapped disc with falloff fn(d) in [0..1] where d = dist/radius. */
  disc(cx: number, cy: number, rad: number, fn: (i: number, d: number) => void): void {
    const r = Math.ceil(rad);
    for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) {
      const d = Math.hypot(x, y) / rad;
      if (d <= 1) fn(this.idx(Math.round(cx) + x, Math.round(cy) + y), d);
    }
  }
  /** Rectangle in texel space (wrapped), fn gets local 0..1 coords */
  rect(x0: number, y0: number, w: number, h: number, fn: (i: number, lx: number, ly: number) => void): void {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) fn(this.idx(Math.round(x0) + x, Math.round(y0) + y), (x + 0.5) / w, (y + 0.5) / h);
  }
  /** A wobbly line from a to b (wrapped) */
  line(ax: number, ay: number, bx: number, by: number, width: number, fn: (i: number, d: number) => void): void {
    const len = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(len));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      this.disc(ax + (bx - ax) * t, ay + (by - ay) * t, width, fn);
    }
  }

  build(normalStrength: number, opts: { anisotropy?: number; alphaTest?: boolean } = {}): SurfaceMaps {
    const s = this.size, n = this.n;
    const col = new Uint8Array(n * 4), nor = new Uint8Array(n * 4), orm = new Uint8Array(n * 4);
    const h = this.h;
    const c8 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0);
    for (let y = 0; y < s; y++) {
      const ym = ((y - 1 + s) % s) * s, y0 = y * s, yp = ((y + 1) % s) * s;
      for (let x = 0; x < s; x++) {
        const i = y0 + x;
        const xm = (x - 1 + s) % s, xp = (x + 1) % s;
        const ao = 0.45 + 0.55 * this.ao[i]!; // AO baked into albedo: there is no ambient light for an aoMap to act on
        const o = i * 4;
        col[o] = c8(this.r[i]! * ao); col[o + 1] = c8(this.g[i]! * ao); col[o + 2] = c8(this.b[i]! * ao);
        col[o + 3] = this.alpha ? c8(this.alpha[i]!) : 255;
        // sobel (wrapped); texture rows run along +v, so the y axis matches the uv v axis
        const gx = (h[ym + xp]! + 2 * h[y0 + xp]! + h[yp + xp]!) - (h[ym + xm]! + 2 * h[y0 + xm]! + h[yp + xm]!);
        const gy = (h[yp + xm]! + 2 * h[yp + x]! + h[yp + xp]!) - (h[ym + xm]! + 2 * h[ym + x]! + h[ym + xp]!);
        let nx = -gx * normalStrength, ny = -gy * normalStrength, nz = 1;
        const l = 1 / Math.sqrt(nx * nx + ny * ny + 1); nx *= l; ny *= l; nz *= l;
        nor[o] = c8(nx * 0.5 + 0.5); nor[o + 1] = c8(ny * 0.5 + 0.5); nor[o + 2] = c8(nz * 0.5 + 0.5); nor[o + 3] = 255;
        orm[o] = c8(this.ao[i]!); orm[o + 1] = c8(this.rough[i]!); orm[o + 2] = c8(this.metal[i]!); orm[o + 3] = 255;
      }
    }
    const mk = (data: Uint8Array, srgb: boolean): THREE.DataTexture => {
      const t = new THREE.DataTexture(data, s, s, THREE.RGBAFormat, THREE.UnsignedByteType);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearMipmapLinearFilter;
      t.generateMipmaps = true;
      t.anisotropy = opts.anisotropy ?? 4;
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      t.needsUpdate = true;
      return t;
    };
    return { map: mk(col, true), normalMap: mk(nor, false), orm: mk(orm, false) };
  }
}

const hex = (h: number): [number, number, number] => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255];

// ------------------------------------------------------------------------------------------------
// Surfaces. Texture space covers a fixed world extent (see TEX_SCALE in levelgeo): walls 3 m.
// ------------------------------------------------------------------------------------------------

/** Poured concrete wall: formwork panels, tie holes, vertical water streaks, grime at the floor. */
export function concreteWall(size: number, seed = 11, tint = 0x8a857c): SurfaceMaps {
  const s = new Surf(size, seed);
  const big = new Fbm(4, 5, seed), fine = new Fbm(32, 3, seed + 5), streak = new Fbm(16, 3, seed + 9);
  const base = hex(tint);
  s.each((i, u, v) => {
    const m = big.at(u, v), f = fine.at(u, v);
    const k = 0.78 + m * 0.35 + (f - 0.5) * 0.12;
    s.r[i] = base[0] * k; s.g[i] = base[1] * k; s.b[i] = base[2] * k;
    s.h[i] = f * 0.6 + m * 0.4;
    s.rough[i] = 0.88 + (f - 0.5) * 0.1;
    // vertical streaks running down from the formwork joins (v = 0 top in our wall mapping is the floor; v grows upward)
    const st = streak.at(u * 3, v * 0.25);
    const streakMask = Math.max(0, st - 0.55) * 2.2;
    s.mul(i, 1 - streakMask * 0.35);
    s.rough[i] = s.rough[i]! - streakMask * 0.25;
    // grime band near the floor (v small)
    const grime = Math.max(0, 1 - v / 0.12) * (0.6 + m * 0.4);
    s.mix(i, [0.12, 0.11, 0.1], grime * 0.55);
  });
  // formwork panel joins: horizontal every 1.0 of v/3 (i.e. 1 m), vertical every 1.5 m
  const S = size;
  for (let k = 0; k < 3; k++) {
    const y = Math.round((k / 3) * S);
    for (let x = 0; x < S; x++) for (let d = -1; d <= 1; d++) { const i = s.idx(x, y + d); s.h[i]! -= 0.35 * (1 - Math.abs(d) * 0.5); s.mul(i, 0.86); }
  }
  for (let k = 0; k < 2; k++) {
    const x = Math.round((k / 2) * S);
    for (let y = 0; y < S; y++) for (let d = -1; d <= 1; d++) { const i = s.idx(x + d, y); s.h[i]! -= 0.3 * (1 - Math.abs(d) * 0.5); s.mul(i, 0.88); }
  }
  // tie holes
  for (let k = 0; k < 12; k++) {
    const cx = ((k % 4) + 0.5) / 4 * S + (s.rand() - 0.5) * 3, cy = (Math.floor(k / 4) + 0.5) / 3 * S + (s.rand() - 0.5) * 3;
    s.disc(cx, cy, S / 120 + 2, (i, d) => { s.h[i]! -= (1 - d) * 0.8; s.mul(i, 0.55 + d * 0.4); s.ao[i] = 0.5 + d * 0.5; });
    // rust drip below some tie holes (v decreases downward)
    if (s.rand() < 0.5) s.line(cx, cy, cx + (s.rand() - 0.5) * 4, cy - S * (0.05 + s.rand() * 0.15), 1.5, (i, d) => s.mix(i, [0.32, 0.18, 0.1], (1 - d) * 0.35));
  }
  // cracks
  for (let k = 0; k < 4; k++) {
    let x = s.rand() * S, y = s.rand() * S, a = s.rand() * Math.PI * 2;
    for (let st = 0; st < 60; st++) {
      const nx = x + Math.cos(a) * 3, ny = y + Math.sin(a) * 3;
      s.line(x, y, nx, ny, 0.9, (i, d) => { s.h[i]! -= (1 - d) * 0.5; s.mul(i, 0.7 + d * 0.3); });
      x = nx; y = ny; a += (s.rand() - 0.5) * 0.9;
    }
  }
  return s.build(2.2);
}

/** Painted steel wall panels: two-tone paint, seams with rivets, chipped paint revealing rust/steel. */
export function paintedPanels(size: number, seed = 21, upper = 0xb7b3a6, lower = 0x3f4a44): SurfaceMaps {
  const s = new Surf(size, seed);
  const S = size;
  const wear = new Fbm(8, 5, seed), fine = new Fbm(64, 2, seed + 3), chips = new Fbm(24, 4, seed + 7);
  const up = hex(upper), lo = hex(lower);
  s.each((i, u, v) => {
    // v in texture = world y / 3 m. Lower band below 1.1 m (v < 0.366), stripe at the boundary
    const lowerBand = v < 0.366;
    const c = lowerBand ? lo : up;
    const w = wear.at(u, v), f = fine.at(u, v);
    const k = 0.85 + w * 0.25 + (f - 0.5) * 0.06;
    s.r[i] = c[0] * k; s.g[i] = c[1] * k; s.b[i] = c[2] * k;
    s.rough[i] = 0.55 + w * 0.25;
    s.metal[i] = 0;
    s.h[i] = f * 0.05;
    if (Math.abs(v - 0.366) < 0.008) { s.r[i] = 0.12; s.g[i] = 0.12; s.b[i] = 0.11; }
    // chipped paint
    const ch = chips.at(u, v) + (lowerBand ? 0.05 : 0) - (v > 0.5 ? 0.05 : 0);
    if (ch > 0.73) {
      const rust = chips.at(u * 2 + 0.3, v * 2) > 0.58;
      const t = Math.min(1, (ch - 0.73) * 10);
      s.mix(i, rust ? [0.33, 0.21, 0.13] : [c[0] * 0.62 + 0.12, c[1] * 0.62 + 0.12, c[2] * 0.62 + 0.12], t * 0.85);
      s.rough[i] = rust ? 0.9 : 0.5; s.metal[i] = rust ? 0.1 : 0.5 * t;
      s.h[i] = s.h[i]! - 0.25 * t;
    }
    // grime gathering at the floor
    s.mix(i, [0.08, 0.07, 0.06], Math.max(0, 1 - v / 0.07) * 0.6);
    // drips under the band
    const drip = fine.at(u * 0.5, v * 0.02);
    if (v < 0.36 && drip > 0.62) s.mul(i, 0.85);
  });
  // seams: horizontal at 1.1 m, 2.2 m; vertical every 1 m (3 per tile)
  const seam = (x: number, y: number): void => { const i = s.idx(x, y); s.h[i]! -= 0.6; s.mul(i, 0.55); s.ao[i] = 0.6; };
  for (const vy of [0.366, 0.733]) { const y = Math.round(vy * S); for (let x = 0; x < S; x++) { seam(x, y); seam(x, y + 1); } }
  for (let k = 0; k < 3; k++) { const x = Math.round((k / 3) * S); for (let y = 0; y < S; y++) { seam(x, y); seam(x + 1, y); } }
  // rivets along seams
  const rv = Math.max(1.4, S / 260);
  for (let k = 0; k < 3; k++) for (let j = 0; j < 12; j++) {
    const x = Math.round((k / 3) * S) + 5, y = (j + 0.5) / 12 * S;
    s.disc(x, y, rv, (i, d) => { s.h[i] = s.h[i]! + (1 - d * d) * 0.5; });
    s.disc(x - 10, y, rv, (i, d) => { s.h[i] = s.h[i]! + (1 - d * d) * 0.5; });
  }
  return s.build(3.0);
}

/** Ceramic wall tiles (15 cm), dirty grout, cracked and missing tiles. Glossy: catches the flash. */
export function tileWall(size: number, seed = 31, tint = 0xc9cbc2, tilesPerTile = 20): SurfaceMaps {
  const s = new Surf(size, seed);
  const S = size, T = S / tilesPerTile;
  const dirt = new Fbm(6, 5, seed), fine = new Fbm(48, 2, seed + 1);
  const base = hex(tint);
  const tileVar = new Float32Array(tilesPerTile * tilesPerTile).map(() => s.rand());
  s.each((i, u, v, x, y) => {
    const tx = Math.floor(x / T), ty = Math.floor(y / T);
    const fx = (x % T) / T, fy = (y % T) / T;
    const grout = Math.min(fx, fy, 1 - fx, 1 - fy) * T < Math.max(1, T * 0.05);
    const tv = tileVar[ty * tilesPerTile + tx]!;
    const d = dirt.at(u, v), f = fine.at(u, v);
    const k = 0.8 + tv * 0.12 - d * 0.45;
    s.r[i] = base[0] * k; s.g[i] = base[1] * k * 0.98; s.b[i] = base[2] * k * 0.9;
    s.rough[i] = 0.18 + d * 0.35 + f * 0.05;
    // slight pillow on each tile
    const px = Math.sin(fx * Math.PI), py = Math.sin(fy * Math.PI);
    s.h[i] = Math.min(px, py) ** 0.15 * 0.25;
    if (grout) { s.r[i] = 0.16 + d * 0.06; s.g[i] = 0.15 + d * 0.06; s.b[i] = 0.12; s.rough[i] = 0.95; s.h[i] = 0; s.ao[i] = 0.7; }
    // grime rising from the floor, water stains from above
    s.mix(i, [0.2, 0.17, 0.12], Math.min(0.85, Math.max(0, 1 - v / 0.2) * 0.6 + Math.max(0, d - 0.5) * 1.4));
    if (tv > 0.985) { s.r[i] = 0.1; s.g[i] = 0.1; s.b[i] = 0.09; s.rough[i] = 0.95; s.h[i] = -0.6; } // missing tile
  });
  // cracks across a few tiles
  for (let k = 0; k < 6; k++) {
    let x = s.rand() * S, y = s.rand() * S, a = s.rand() * Math.PI * 2;
    for (let st = 0; st < 25; st++) {
      const nx = x + Math.cos(a) * 2.5, ny = y + Math.sin(a) * 2.5;
      s.line(x, y, nx, ny, 0.7, (i) => { s.h[i]! -= 0.4; s.mul(i, 0.6); s.rough[i] = 0.9; });
      x = nx; y = ny; a += (s.rand() - 0.5) * 1.2;
    }
  }
  return s.build(1.6);
}

/** Concrete floor (3 m tile): sealed, cracked, oil stains, and WET patches (low roughness, flat). */
export function concreteFloor(size: number, seed = 41, wetness = 0.5): SurfaceMaps {
  const s = new Surf(size, seed);
  const S = size;
  const big = new Fbm(3, 5, seed), fine = new Fbm(64, 3, seed + 2), wet = new Fbm(4, 5, seed + 4), oil = new Fbm(6, 4, seed + 6);
  s.each((i, u, v) => {
    const m = big.at(u, v), f = fine.at(u, v);
    const k = 0.36 + m * 0.16 + (f - 0.5) * 0.08;
    s.r[i] = k * 1.02; s.g[i] = k; s.b[i] = k * 0.95;
    s.h[i] = f * 0.7 + m * 0.3;
    s.rough[i] = 0.82 + (f - 0.5) * 0.15;
    const o = oil.at(u, v);
    if (o > 0.64) { const t = Math.min(1, (o - 0.64) * 6); s.mul(i, 1 - t * 0.55); s.rough[i] = s.rough[i]! - t * 0.3; }
    const w = wet.at(u, v) + (wetness - 0.5) * 0.3;
    if (w > 0.55) {
      const t = Math.min(1, (w - 0.55) * 10);
      s.mul(i, 1 - t * 0.45);
      s.rough[i] = s.rough[i]! * (1 - t) + 0.06 * t;
      s.h[i] = s.h[i]! * (1 - t * 0.9) + 0.2 * t;
    }
  });
  // saw-cut control joints every 1.5 m
  for (const p of [0, 0.5]) {
    const c = Math.round(p * S);
    for (let k = 0; k < S; k++) for (let d = 0; d <= 1; d++) {
      for (const i of [s.idx(c + d, k), s.idx(k, c + d)]) { s.h[i]! -= 0.5; s.mul(i, 0.6); s.ao[i] = 0.6; }
    }
  }
  for (let k = 0; k < 5; k++) {
    let x = s.rand() * S, y = s.rand() * S, a = s.rand() * Math.PI * 2;
    for (let st = 0; st < 70; st++) {
      const nx = x + Math.cos(a) * 3, ny = y + Math.sin(a) * 3;
      s.line(x, y, nx, ny, 0.8, (i, d) => { s.h[i]! -= (1 - d) * 0.6; s.mul(i, 0.65 + d * 0.3); });
      x = nx; y = ny; a += (s.rand() - 0.5) * 0.7;
    }
  }
  return s.build(2.0, { anisotropy: 8 });
}

/** Floor tiles (30 cm), alternating tone, dirty grout, a few broken tiles, scuffs. */
export function tileFloor(size: number, seed = 51, a = 0x8d8a80, b = 0x6e6c66): SurfaceMaps {
  const s = new Surf(size, seed);
  const N = 10, S = size, T = S / N;
  const dirt = new Fbm(5, 5, seed), fine = new Fbm(64, 2, seed + 3), wet = new Fbm(3, 4, seed + 8);
  const A = hex(a), B = hex(b);
  const tv = new Float32Array(N * N).map(() => s.rand());
  s.each((i, u, v, x, y) => {
    const tx = Math.floor(x / T), ty = Math.floor(y / T);
    const fx = (x % T) / T, fy = (y % T) / T;
    const c = (tx + ty) % 2 ? A : B;
    const d = dirt.at(u, v), f = fine.at(u, v);
    const k = 0.85 + tv[ty * N + tx]! * 0.15 - d * 0.35 + (f - 0.5) * 0.05;
    s.r[i] = c[0] * k; s.g[i] = c[1] * k; s.b[i] = c[2] * k;
    s.rough[i] = 0.35 + d * 0.4;
    s.h[i] = 0.5;
    if (Math.min(fx, fy, 1 - fx, 1 - fy) * T < 1.5) { s.r[i] = 0.12; s.g[i] = 0.11; s.b[i] = 0.1; s.rough[i] = 0.95; s.h[i] = 0; s.ao[i] = 0.7; }
    const w = wet.at(u, v);
    if (w > 0.6) { const t = Math.min(1, (w - 0.6) * 8); s.rough[i] = s.rough[i]! * (1 - t) + 0.05 * t; s.mul(i, 1 - 0.25 * t); }
  });
  return s.build(2.0, { anisotropy: 8 });
}

/** Steel bar grating. `open` = alpha holes (the anechoic catwalk), else dark voids. */
export function grate(size: number, seed = 61, open = false): SurfaceMaps {
  const s = new Surf(size, seed);
  const S = size, cells = 16, C = S / cells;
  const rust = new Fbm(6, 4, seed);
  if (open) s.alpha = new Float32Array(s.n);
  s.each((i, u, v, x, y) => {
    const fx = (x % C) / C, fy = (y % (C * 0.5)) / (C * 0.5);
    const bar = fx < 0.18 || fx > 0.82;       // bearing bars
    const cross = fy < 0.12;                  // cross rods
    const solid = bar || cross;
    const r = rust.at(u, v);
    if (solid) {
      const k = 0.3 + r * 0.15;
      s.r[i] = k * 1.05; s.g[i] = k; s.b[i] = k * 0.92;
      s.metal[i] = 0.85; s.rough[i] = 0.45 + r * 0.35;
      s.h[i] = bar ? 0.9 - Math.abs(fx - (fx < 0.5 ? 0.09 : 0.91)) * 3 : 0.6;
      if (r > 0.62) { s.mix(i, [0.3, 0.15, 0.07], (r - 0.62) * 3); s.metal[i] = 0.3; s.rough[i] = 0.9; }
      if (open) s.alpha![i] = 1;
    } else {
      s.r[i] = 0.015; s.g[i] = 0.015; s.b[i] = 0.015; s.h[i] = -0.6; s.ao[i] = 0.2; s.rough[i] = 1;
      if (open) s.alpha![i] = 0;
    }
  });
  return s.build(3.5, { anisotropy: 8 });
}

/** Ceiling: either dark sprayed concrete or a grid of suspended acoustic tiles. */
export function ceilingTiles(size: number, seed = 71): SurfaceMaps {
  const s = new Surf(size, seed);
  const N = 5, S = size, T = S / N;
  const stain = new Fbm(4, 5, seed), fine = new Fbm(96, 2, seed + 2);
  const tv = new Float32Array(N * N).map(() => s.rand());
  s.each((i, u, v, x, y) => {
    const tx = Math.floor(x / T), ty = Math.floor(y / T), fx = (x % T) / T, fy = (y % T) / T;
    const st = stain.at(u, v), f = fine.at(u, v);
    const k = 0.55 + (f - 0.5) * 0.15 - Math.max(0, st - 0.55) * 1.2;
    s.r[i] = k; s.g[i] = k * 0.97; s.b[i] = k * 0.9;
    s.rough[i] = 0.95; s.h[i] = f * 0.4;
    if (tv[ty * N + tx]! > 0.9) { s.r[i] = 0.02; s.g[i] = 0.02; s.b[i] = 0.02; s.h[i] = -1; s.ao[i] = 0.1; } // missing tile: void
    if (Math.min(fx, fy, 1 - fx, 1 - fy) * T < 2) { s.r[i] = 0.3; s.g[i] = 0.3; s.b[i] = 0.3; s.metal[i] = 0.6; s.rough[i] = 0.5; s.h[i] = 0.6; }
    // water rings
    const ring = Math.abs(st - 0.6);
    if (ring < 0.01) s.mix(i, [0.25, 0.18, 0.1], 0.6);
  });
  return s.build(2.0);
}

/** Anechoic foam: dark charcoal-blue open-cell foam, very rough. Fine porous normal. */
export function foam(size: number, seed = 81): SurfaceMaps {
  const s = new Surf(size, seed);
  const fine = new Fbm(64, 3, seed), big = new Fbm(4, 4, seed + 1), dust = new Fbm(8, 4, seed + 2);
  s.each((i, u, v) => {
    const f = fine.at(u, v), b = big.at(u, v), d = dust.at(u, v);
    const k = 0.3 + b * 0.06 + (f - 0.5) * 0.08;
    s.r[i] = k * 0.86; s.g[i] = k * 0.93; s.b[i] = k * 1.08;
    s.rough[i] = 1; s.h[i] = f;
    s.ao[i] = 0.7 + f * 0.3;
    if (d > 0.62) s.mix(i, [0.25, 0.24, 0.22], (d - 0.62) * 1.5); // settled dust
  });
  return s.build(4.0);
}

const smoothW = (w: number): number => Math.min(1, Math.max(0, (w - 0.2) * 2));

/** Generic painted metal (tinted by material.color): scratches, edge wear, grime. Albedo is near-white. */
export function paintedMetal(size: number, seed = 91): SurfaceMaps {
  const s = new Surf(size, seed);
  const wear = new Fbm(6, 5, seed), fine = new Fbm(64, 2, seed + 1), chips = new Fbm(20, 4, seed + 2);
  s.each((i, u, v) => {
    const w = wear.at(u, v), f = fine.at(u, v);
    const k = 0.78 + w * 0.22 + (f - 0.5) * 0.05;
    s.r[i] = k; s.g[i] = k; s.b[i] = k;
    s.rough[i] = 0.5 + w * 0.3; s.h[i] = f * 0.1;
    const c = chips.at(u, v);
    if (c > 0.74) { const t = Math.min(1, (c - 0.74) * 8); s.mix(i, [0.5, 0.48, 0.46], t * 0.7); s.metal[i] = 0.4 * t; s.rough[i] = 0.45; s.h[i]! -= 0.15 * t; }
    s.mul(i, 0.8 + 0.2 * smoothW(w)); // grime
  });
  for (let k = 0; k < 40; k++) {
    const x = s.rand() * size, y = s.rand() * size, a = s.rand() * Math.PI, l = 10 + s.rand() * 40;
    s.line(x, y, x + Math.cos(a) * l, y + Math.sin(a) * l, 0.6, (i) => { s.mix(i, [0.55, 0.55, 0.55], 0.5); s.metal[i] = 0.9; s.rough[i] = 0.35; s.h[i]! -= 0.15; });
  }
  return s.build(1.5);
}

/** Rough wooden planks for crates (uv 0..1 per box face). */
export function crateWood(size: number, seed = 101): SurfaceMaps {
  const s = new Surf(size, seed);
  const grain = new Fbm(4, 4, seed), fine = new Fbm(64, 2, seed + 1);
  const planks = 5;
  s.each((i, u, v) => {
    const p = Math.floor(v * planks), pv = (v * planks) % 1;
    const g = grain.at(u * 0.3 + p * 0.37, v * 8 + p);
    const k = 0.42 + g * 0.18 + (fine.at(u, v) - 0.5) * 0.05;
    s.r[i] = k * 1.0; s.g[i] = k * 0.78; s.b[i] = k * 0.52;
    s.rough[i] = 0.85; s.h[i] = g * 0.3;
    if (pv < 0.04 || pv > 0.96) { s.mul(i, 0.35); s.h[i] = -0.5; s.ao[i] = 0.5; }
    // frame battens around the edge
    if (u < 0.08 || u > 0.92 || v < 0.08 || v > 0.92) { s.h[i] = s.h[i]! + 0.6; s.mul(i, 0.85); }
  });
  // stencil-ish dark mark
  for (let k = 0; k < 3; k++) s.rect(size * 0.3, size * (0.4 + k * 0.08), size * 0.4, size * 0.04, (i) => s.mul(i, 0.4));
  return s.build(2.0);
}

/** Locker front (uv 0..1 on one door): louvres at top and bottom, handle recess, number plate. */
export function lockerDoor(size: number, seed = 111): SurfaceMaps {
  const s = new Surf(size, seed);
  const wear = new Fbm(5, 4, seed);
  s.each((i, u, v) => {
    const w = wear.at(u, v);
    const k = 0.82 + w * 0.2;
    s.r[i] = k; s.g[i] = k; s.b[i] = k;
    s.rough[i] = 0.45 + w * 0.3; s.h[i] = 0.5;
    if (u < 0.04 || u > 0.96 || v < 0.02 || v > 0.98) { s.h[i] = 0; s.mul(i, 0.4); s.ao[i] = 0.5; }
    // louvres (v up): near top 0.82..0.94 and bottom 0.06..0.18
    for (const [a, b] of [[0.82, 0.94], [0.06, 0.18]] as const) {
      if (v > a && v < b && u > 0.2 && u < 0.8) {
        const f = ((v - a) / (b - a)) * 6 % 1;
        s.h[i] = 0.5 + (f < 0.5 ? f : 1 - f) * 0.8;
        if (f > 0.85) { s.mul(i, 0.15); s.ao[i] = 0.3; }
      }
    }
    if (u > 0.72 && u < 0.86 && v > 0.48 && v < 0.56) { s.h[i] = 0.1; s.mul(i, 0.3); }
    if (u > 0.35 && u < 0.65 && v > 0.7 && v < 0.76) { s.r[i] = 0.75; s.g[i] = 0.72; s.b[i] = 0.6; s.metal[i] = 0.6; s.rough[i] = 0.3; }
  });
  return s.build(3.0);
}

/** Server rack front: perforated door, dead status lights. */
export function rackFront(size: number, seed = 121): SurfaceMaps {
  const s = new Surf(size, seed);
  s.each((i, u, v, x, y) => {
    const k = 0.08;
    s.r[i] = k; s.g[i] = k; s.b[i] = k * 1.05; s.metal[i] = 0.7; s.rough[i] = 0.5; s.h[i] = 0.5;
    if (u > 0.1 && u < 0.9 && v > 0.08 && v < 0.92) {
      const hole = (x % 6) < 3 && (y % 6) < 3;
      if (hole) { s.h[i] = 0; s.r[i] = s.g[i] = s.b[i] = 0.01; s.ao[i] = 0.2; }
    }
    if (u < 0.03 || u > 0.97) { s.r[i] = s.g[i] = s.b[i] = 0.2; s.metal[i] = 0.9; s.rough[i] = 0.3; }
  });
  return s.build(2.0);
}

/** Painted hazard stripes (black/yellow chevrons, worn). uv 0..1, stripes at 45 degrees. */
export function hazard(size: number, seed = 131): SurfaceMaps {
  const s = new Surf(size, seed);
  const wear = new Fbm(8, 5, seed), fine = new Fbm(64, 2, seed + 1);
  s.each((i, u, v) => {
    const band = ((u + v) * 4) % 1 < 0.5;
    const w = wear.at(u, v), f = fine.at(u, v);
    const c: [number, number, number] = band ? [0.78, 0.56, 0.06] : [0.06, 0.06, 0.055];
    const k = 0.85 + (f - 0.5) * 0.1;
    s.r[i] = c[0] * k; s.g[i] = c[1] * k; s.b[i] = c[2] * k;
    s.rough[i] = 0.6; s.h[i] = f * 0.1;
    if (w > 0.62) { const t = Math.min(1, (w - 0.62) * 6); s.mix(i, [0.32, 0.3, 0.28], t); s.h[i]! -= 0.2 * t; }
  });
  return s.build(1.5);
}

/** Rusted tank steel: paint mostly gone, rust streaks running down, weld seams. */
export function tankSteel(size: number, seed = 141): SurfaceMaps {
  const s = new Surf(size, seed);
  const big = new Fbm(4, 5, seed), streak = new Fbm(16, 3, seed + 3), fine = new Fbm(64, 2, seed + 5);
  s.each((i, u, v) => {
    const b = big.at(u, v), st = streak.at(u * 2, v * 0.2), f = fine.at(u, v);
    const k = 0.6 + b * 0.3;
    s.r[i] = 0.42 * k; s.g[i] = 0.47 * k; s.b[i] = 0.44 * k; // faded green-grey paint
    s.rough[i] = 0.6; s.h[i] = f * 0.15;
    const r = Math.max(0, st - 0.5) * 2.5 + Math.max(0, b - 0.7) * 2;
    s.mix(i, [0.33, 0.17, 0.08], Math.min(1, r));
    s.rough[i] = s.rough[i]! + Math.min(1, r) * 0.3;
  });
  for (const vy of [0.25, 0.75]) { const y = Math.round(vy * size); for (let x = 0; x < size; x++) for (let d = -2; d <= 2; d++) { const i = s.idx(x, y + d); s.h[i] = s.h[i]! + (1 - Math.abs(d) / 3) * 0.6; } }
  return s.build(2.0);
}

/** Office desk laminate. */
export function laminate(size: number, seed = 151): SurfaceMaps {
  const s = new Surf(size, seed);
  const g = new Fbm(3, 5, seed), fine = new Fbm(64, 2, seed + 1);
  s.each((i, u, v) => {
    const w = g.at(u * 0.4, v * 4), f = fine.at(u, v);
    const k = 0.5 + w * 0.15;
    s.r[i] = k * 0.86; s.g[i] = k * 0.78; s.b[i] = k * 0.62;
    s.rough[i] = 0.4 + f * 0.2; s.h[i] = f * 0.05;
    if (g.at(u, v) > 0.66) { s.mul(i, 0.7); s.rough[i] = 0.25; } // rings, spills
  });
  return s.build(1.0);
}

/** Water: not a texture set but the shared ripple-normal detail map (tileable, small waves). */
export function waterDetail(size: number, seed = 161): THREE.DataTexture {
  const s = new Surf(size, seed);
  const a = new Fbm(8, 4, seed), b = new Fbm(16, 3, seed + 1);
  s.each((i, u, v) => { s.h[i] = a.at(u, v) * 0.7 + b.at(u, v) * 0.3; });
  return s.build(6).normalMap as THREE.DataTexture;
}

/** Small RGBA canvas helpers for sprites (soft discs, smoke puffs, flash stars, lens dirt). */
export function canvasTexture(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void, srgb = true): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d')!;
  draw(g);
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** Soft smoke puff atlas: 2x2 variants, white with alpha. */
export function smokeAtlas(size: number): THREE.CanvasTexture {
  return canvasTexture(size, size, (g) => {
    const r = rng(777);
    const half = size / 2;
    for (let q = 0; q < 4; q++) {
      const ox = (q % 2) * half, oy = Math.floor(q / 2) * half;
      for (let k = 0; k < 26; k++) {
        const a = r() * Math.PI * 2, d = Math.pow(r(), 0.7) * half * 0.26;
        const x = ox + half / 2 + Math.cos(a) * d, y = oy + half / 2 + Math.sin(a) * d;
        const rad = half * (0.08 + r() * 0.16);
        const grd = g.createRadialGradient(x, y, 0, x, y, rad);
        grd.addColorStop(0, `rgba(255,255,255,${0.10 + r() * 0.12})`);
        grd.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = grd;
        g.fillRect(ox, oy, half, half);
      }
    }
  }, false);
}

/** Muzzle flame: 4 variants (2x2) of a small irregular hot blob: white core, thin orange rim, soft. */
export function flashAtlas(size: number): THREE.CanvasTexture {
  return canvasTexture(size, size, (g) => {
    const r = rng(4242);
    const half = size / 2;
    for (let q = 0; q < 4; q++) {
      const cx = (q % 2) * half + half / 2, cy = Math.floor(q / 2) * half + half / 2;
      g.save();
      g.beginPath(); g.rect(cx - half / 2, cy - half / 2, half, half); g.clip();
      g.globalCompositeOperation = 'lighter';
      // a few overlapping soft lumps make the outline irregular
      for (let k = 0; k < 7; k++) {
        const a = r() * Math.PI * 2, d = r() * half * 0.12;
        const x = cx + Math.cos(a) * d, y = cy + Math.sin(a) * d * 0.8, rad = half * (0.1 + r() * 0.12);
        const rim = g.createRadialGradient(x, y, rad * 0.55, x, y, rad);
        rim.addColorStop(0, 'rgba(255,150,60,0.22)'); rim.addColorStop(1, 'rgba(255,90,20,0)');
        g.fillStyle = rim; g.fillRect(cx - half / 2, cy - half / 2, half, half);
        const core = g.createRadialGradient(x, y, 0, x, y, rad * 0.6);
        core.addColorStop(0, 'rgba(255,255,252,0.55)'); core.addColorStop(0.6, 'rgba(255,246,230,0.25)'); core.addColorStop(1, 'rgba(255,220,180,0)');
        g.fillStyle = core; g.fillRect(cx - half / 2, cy - half / 2, half, half);
      }
      g.restore();
    }
  }, false);
}

/** Eyeshine: a slightly elliptical, slightly mottled, off-white disc with a soft halo. */
export function eyeshine(size: number): THREE.CanvasTexture {
  return canvasTexture(size, size, (g) => {
    const r = rng(2525), c = size / 2;
    const halo = g.createRadialGradient(c, c, 0, c, c, c);
    halo.addColorStop(0, 'rgba(255,255,255,0.0)'); halo.addColorStop(0.3, 'rgba(255,255,255,0.18)'); halo.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = halo; g.fillRect(0, 0, size, size);
    g.save(); g.translate(c, c); g.scale(1, 0.82);
    const disc = g.createRadialGradient(0, 0, 0, 0, 0, size * 0.27);
    disc.addColorStop(0, 'rgba(255,255,255,0.95)'); disc.addColorStop(0.75, 'rgba(255,255,255,0.8)'); disc.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = disc; g.beginPath(); g.arc(0, 0, size * 0.27, 0, Math.PI * 2); g.fill();
    g.globalCompositeOperation = 'destination-out';
    for (let k = 0; k < 40; k++) { g.fillStyle = `rgba(0,0,0,${r() * 0.35})`; g.beginPath(); g.arc((r() - 0.5) * size * 0.4, (r() - 0.5) * size * 0.4, r() * size * 0.06, 0, Math.PI * 2); g.fill(); }
    g.restore();
  }, false);
}

/** Gaussian disc for halos/motes. */
export function softDisc(size: number): THREE.CanvasTexture {
  return canvasTexture(size, size, (g) => {
    const grd = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.15, 'rgba(255,255,255,0.55)');
    grd.addColorStop(0.45, 'rgba(255,255,255,0.12)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, size, size);
  }, false);
}

/** Lens dirt: smudges, specks and a faint fingerprint arc; multiplied by bloom. */
export function lensDirt(w: number, h: number): THREE.CanvasTexture {
  return canvasTexture(w, h, (g) => {
    const r = rng(9091);
    g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
    g.globalCompositeOperation = 'lighter';
    for (let k = 0; k < 70; k++) {
      const x = r() * w, y = r() * h, rad = (0.004 + r() * r() * 0.05) * w;
      const grd = g.createRadialGradient(x, y, 0, x, y, rad);
      const a = 0.05 + r() * 0.18;
      grd.addColorStop(0, `rgba(255,250,240,${a})`);
      grd.addColorStop(0.7, `rgba(255,250,240,${a * 0.5})`);
      grd.addColorStop(1, 'rgba(255,250,240,0)');
      g.fillStyle = grd; g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2); g.fill();
    }
    g.strokeStyle = 'rgba(255,255,255,0.05)';
    for (let k = 0; k < 14; k++) {
      g.lineWidth = 1 + r() * 2;
      g.beginPath(); g.arc(w * 0.72, h * 0.66, w * (0.04 + k * 0.006), -0.4, 1.9); g.stroke();
    }
    for (let k = 0; k < 6; k++) {
      g.lineWidth = 8 + r() * 30;
      g.strokeStyle = `rgba(255,255,255,${0.02 + r() * 0.03})`;
      g.beginPath(); const x = r() * w, y = r() * h; g.moveTo(x, y); g.bezierCurveTo(x + r() * 300 - 150, y + r() * 200, x + r() * 300, y - r() * 100, x + r() * 400 - 200, y + r() * 200 - 100); g.stroke();
    }
  }, false);
}
