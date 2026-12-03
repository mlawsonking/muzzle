/**
 * Tiny SDF toolkit + narrow-band surface-nets mesher used to build organic, welded meshes
 * (the Auditor's body, the viewmodel's gloved hands). Pure math, no three.js dependency.
 */

export type V3 = [number, number, number];

export const v3 = (x: number, y: number, z: number): V3 => [x, y, z];
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: V3): V3 => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const lerp3 = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

export const clamp = (x: number, a: number, b: number): number => (x < a ? a : x > b ? b : x);
export const smoothstep = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/** polynomial smooth min */
export function smin(a: number, b: number, k: number): number {
  if (k <= 0) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}
export function smax(a: number, b: number, k: number): number { return -smin(-a, -b, k); }

// ------------------------------------------------------------------ noise
function hash3(x: number, y: number, z: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647 + seed * 144665) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h & 0xffff) / 0xffff;
}
/** value noise in [-1, 1] */
export function vnoise(x: number, y: number, z: number, seed = 0): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  const c = (dx: number, dy: number, dz: number): number => hash3(xi + dx, yi + dy, zi + dz, seed);
  const x00 = c(0, 0, 0) + (c(1, 0, 0) - c(0, 0, 0)) * u;
  const x10 = c(0, 1, 0) + (c(1, 1, 0) - c(0, 1, 0)) * u;
  const x01 = c(0, 0, 1) + (c(1, 0, 1) - c(0, 0, 1)) * u;
  const x11 = c(0, 1, 1) + (c(1, 1, 1) - c(0, 1, 1)) * u;
  const y0 = x00 + (x10 - x00) * v, y1 = x01 + (x11 - x01) * v;
  return (y0 + (y1 - y0) * w) * 2 - 1;
}
export function fbm(x: number, y: number, z: number, oct: number, seed = 0): number {
  let a = 0.5, f = 1, s = 0;
  for (let i = 0; i < oct; i++) { s += a * vnoise(x * f, y * f, z * f, seed + i * 17); f *= 2.03; a *= 0.5; }
  return s;
}

// ------------------------------------------------------------------ primitives
export interface Prim {
  /** signed distance */
  d(p: V3): number;
  /** bounding sphere for culling */
  c: V3;
  r: number;
  /** smooth-union radius used when merging into the body */
  k: number;
  /** candidate bones for skin weights */
  bones: number[];
  /** subtractive primitive */
  neg?: boolean;
  tag?: string;
  /** vertices nearest to this primitive are skinned to its bones only */
  rigid?: boolean;
}

/** capsule with radii r1 at a and r2 at b (round cone, iq), allocation free */
export function roundCone(a: V3, b: V3, r1: number, r2: number): (p: V3) => number {
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2];
  const l2 = bax * bax + bay * bay + baz * baz;
  const rr = r1 - r2;
  const a2 = l2 - rr * rr;
  const il2 = 1 / l2;
  const srr = Math.sign(rr) * rr * rr;
  const ax = a[0], ay = a[1], az = a[2];
  return (p: V3): number => {
    const pax = p[0] - ax, pay = p[1] - ay, paz = p[2] - az;
    const y = pax * bax + pay * bay + paz * baz;
    const z = y - l2;
    const xx = pax * l2 - bax * y, xy = pay * l2 - bay * y, xz = paz * l2 - baz * y;
    const x2 = xx * xx + xy * xy + xz * xz;
    const y2 = y * y * l2;
    const z2 = z * z * l2;
    const k = srr * x2;
    if (Math.sign(z) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - r2;
    if (Math.sign(y) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - r1;
    return (Math.sqrt(x2 * a2 * il2) + y * rr) * il2 - r1;
  };
}
export function sphere(c: V3, r: number): (p: V3) => number {
  const cx = c[0], cy = c[1], cz = c[2];
  return (p) => Math.hypot(p[0] - cx, p[1] - cy, p[2] - cz) - r;
}
/** ellipsoid with axis frame (ax, ay, az unit vectors) and radii; approximate (iq bound) */
export function ellipsoid(c: V3, r: V3, ax: V3 = [1, 0, 0], ay: V3 = [0, 1, 0], az: V3 = [0, 0, 1]): (p: V3) => number {
  const [rx, ry, rz] = r;
  const minR = Math.min(rx, ry, rz);
  return (p) => {
    const qx = p[0] - c[0], qy = p[1] - c[1], qz = p[2] - c[2];
    const x = qx * ax[0] + qy * ax[1] + qz * ax[2];
    const y = qx * ay[0] + qy * ay[1] + qz * ay[2];
    const z = qx * az[0] + qy * az[1] + qz * az[2];
    const k0 = Math.sqrt((x / rx) ** 2 + (y / ry) ** 2 + (z / rz) ** 2);
    const k1 = Math.sqrt((x / (rx * rx)) ** 2 + (y / (ry * ry)) ** 2 + (z / (rz * rz)) ** 2);
    return k1 === 0 ? -minR : (k0 * (k0 - 1)) / k1;
  };
}
/** frame from a main axis (y) and a hint for z */
export function frame(yAxis: V3, zHint: V3): [V3, V3, V3] {
  const y = norm(yAxis);
  let x = cross(y, zHint);
  if (len(x) < 1e-6) x = cross(y, [1, 0, 0]);
  x = norm(x);
  const z = norm(cross(x, y));
  return [x, y, z];
}

// ------------------------------------------------------------------ field + mesher
export interface Field {
  prims: Prim[];
  /** optional uniform-grid acceleration (see accelerate) */
  accel?: { min: V3; cell: number; nx: number; ny: number; nz: number; lists: (Prim[] | null)[]; far: number };
  /** extra displacement added to the union distance (noise, ribs...) */
  detail?: (p: V3, d: number) => number;
}

/** Bucket primitives into a uniform grid: each cell lists the prims that can affect points in it (within `far`). */
export function accelerate(f: Field, min: V3, max: V3, cell = 0.08, far = 0.12): void {
  const nx = Math.ceil((max[0] - min[0]) / cell), ny = Math.ceil((max[1] - min[1]) / cell), nz = Math.ceil((max[2] - min[2]) / cell);
  const lists: (Prim[] | null)[] = new Array(nx * ny * nz).fill(null);
  const halfDiag = cell * Math.sqrt(3) / 2;
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const c: V3 = [min[0] + (x + 0.5) * cell, min[1] + (y + 0.5) * cell, min[2] + (z + 0.5) * cell];
    const l: Prim[] = [];
    for (const pr of f.prims) {
      const dc = Math.hypot(c[0] - pr.c[0], c[1] - pr.c[1], c[2] - pr.c[2]) - pr.r - halfDiag;
      if (dc < far + pr.k) l.push(pr);
    }
    // keep subtractive prims after additive ones
    l.sort((a, b) => Number(!!a.neg) - Number(!!b.neg));
    lists[x + nx * (y + ny * z)] = l.length ? l : null;
  }
  f.accel = { min, cell, nx, ny, nz, lists, far };
}

export function evalField(f: Field, p: V3): number {
  let prims = f.prims;
  const A = f.accel;
  if (A) {
    const x = Math.floor((p[0] - A.min[0]) / A.cell), y = Math.floor((p[1] - A.min[1]) / A.cell), z = Math.floor((p[2] - A.min[2]) / A.cell);
    if (x < 0 || y < 0 || z < 0 || x >= A.nx || y >= A.ny || z >= A.nz) return A.far;
    const l = A.lists[x + A.nx * (y + A.ny * z)];
    if (!l) return A.far;
    prims = l;
  }
  let d = 1e9;
  for (let i = 0; i < prims.length; i++) {
    const pr = prims[i]!;
    if (pr.neg) continue;
    const dc = Math.hypot(p[0] - pr.c[0], p[1] - pr.c[1], p[2] - pr.c[2]) - pr.r;
    if (dc > d + pr.k && dc > 0) continue;
    d = smin(d, pr.d(p), pr.k);
  }
  if (A && d > A.far) d = A.far;
  if (f.detail && d < 0.06) d = f.detail(p, d);
  for (let i = 0; i < prims.length; i++) {
    const pr = prims[i]!;
    if (!pr.neg) continue;
    const dc = Math.hypot(p[0] - pr.c[0], p[1] - pr.c[1], p[2] - pr.c[2]) - pr.r;
    if (dc > pr.k + 0.001) continue;
    d = smax(d, -pr.d(p), pr.k);
  }
  return d;
}

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
}

/**
 * Narrow-band surface nets. Samples the field on a coarse grid first and only refines blocks near
 * the surface, then projects vertices onto the zero set and takes SDF-gradient normals.
 */
export function meshField(f: Field, min: V3, max: V3, h: number): MeshData {
  const nx = Math.ceil((max[0] - min[0]) / h) + 1;
  const ny = Math.ceil((max[1] - min[1]) / h) + 1;
  const nz = Math.ceil((max[2] - min[2]) / h) + 1;
  const B = 4; // coarse block
  const field = new Float32Array(nx * ny * nz);
  const idx = (x: number, y: number, z: number): number => x + nx * (y + ny * z);
  const P: V3 = [0, 0, 0];
  const at = (x: number, y: number, z: number): V3 => { P[0] = min[0] + x * h; P[1] = min[1] + y * h; P[2] = min[2] + z * h; return P; };
  // coarse samples
  const cx = Math.ceil((nx - 1) / B) + 1, cy = Math.ceil((ny - 1) / B) + 1, cz = Math.ceil((nz - 1) / B) + 1;
  const coarse = new Float32Array(cx * cy * cz);
  for (let z = 0; z < cz; z++) for (let y = 0; y < cy; y++) for (let x = 0; x < cx; x++) {
    coarse[x + cx * (y + cy * z)] = evalField(f, at(Math.min(x * B, nx - 1), Math.min(y * B, ny - 1), Math.min(z * B, nz - 1)));
  }
  const band = B * h * 1.0 + 0.02;
  for (let bz = 0; bz < cz - 1; bz++) for (let by = 0; by < cy - 1; by++) for (let bx = 0; bx < cx - 1; bx++) {
    let mn = Infinity, sgn = 0;
    for (let k = 0; k < 8; k++) {
      const v = coarse[(bx + (k & 1)) + cx * ((by + ((k >> 1) & 1)) + cy * (bz + ((k >> 2) & 1)))]!;
      mn = Math.min(mn, Math.abs(v)); if (k === 0) sgn = v;
    }
    const near = mn < band;
    const x1 = Math.min(bx * B + B, nx - 1), y1 = Math.min(by * B + B, ny - 1), z1 = Math.min(bz * B + B, nz - 1);
    for (let z = bz * B; z <= z1; z++) for (let y = by * B; y <= y1; y++) for (let x = bx * B; x <= x1; x++) {
      const i = idx(x, y, z);
      if (near) field[i] = evalField(f, at(x, y, z));
      else if (field[i] === 0) field[i] = sgn > 0 ? 1 : -1;
    }
  }
  // vertices
  const cellVert = new Int32Array((nx - 1) * (ny - 1) * (nz - 1)).fill(-1);
  const cidx = (x: number, y: number, z: number): number => x + (nx - 1) * (y + (ny - 1) * z);
  const pos: number[] = [];
  const corner = new Float32Array(8);
  for (let z = 0; z < nz - 1; z++) for (let y = 0; y < ny - 1; y++) for (let x = 0; x < nx - 1; x++) {
    let mask = 0;
    for (let k = 0; k < 8; k++) {
      const v = field[idx(x + (k & 1), y + ((k >> 1) & 1), z + ((k >> 2) & 1))]!;
      corner[k] = v; if (v < 0) mask |= 1 << k;
    }
    if (mask === 0 || mask === 255) continue;
    let sx = 0, sy = 0, sz = 0, n = 0;
    for (let k = 0; k < 8; k++) for (let ax = 0; ax < 3; ax++) {
      const bit = 1 << ax;
      if (k & bit) continue;
      const k2 = k | bit;
      const a = corner[k]!, b = corner[k2]!;
      if ((a < 0) === (b < 0)) continue;
      const t = a / (a - b);
      const px = (k & 1) + (ax === 0 ? t : 0), py = ((k >> 1) & 1) + (ax === 1 ? t : 0), pz = ((k >> 2) & 1) + (ax === 2 ? t : 0);
      sx += px; sy += py; sz += pz; n++;
    }
    cellVert[cidx(x, y, z)] = pos.length / 3;
    pos.push(min[0] + (x + sx / n) * h, min[1] + (y + sy / n) * h, min[2] + (z + sz / n) * h);
  }
  // faces
  const ind: number[] = [];
  const quad = (a: number, b: number, c: number, d: number, flip: boolean): void => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) { const t = b; b = d; d = t; }
    // split along the shorter diagonal
    const dac = (pos[a * 3]! - pos[c * 3]!) ** 2 + (pos[a * 3 + 1]! - pos[c * 3 + 1]!) ** 2 + (pos[a * 3 + 2]! - pos[c * 3 + 2]!) ** 2;
    const dbd = (pos[b * 3]! - pos[d * 3]!) ** 2 + (pos[b * 3 + 1]! - pos[d * 3 + 1]!) ** 2 + (pos[b * 3 + 2]! - pos[d * 3 + 2]!) ** 2;
    if (dac < dbd) ind.push(a, b, c, a, c, d); else ind.push(a, b, d, b, c, d);
  };
  for (let z = 1; z < nz - 1; z++) for (let y = 1; y < ny - 1; y++) for (let x = 1; x < nx - 1; x++) {
    const v0 = field[idx(x, y, z)]! < 0;
    // x edge
    if (x < nx - 1 && (field[idx(x + 1, y, z)]! < 0) !== v0) {
      quad(cellVert[cidx(x, y - 1, z - 1)]!, cellVert[cidx(x, y, z - 1)]!, cellVert[cidx(x, y, z)]!, cellVert[cidx(x, y - 1, z)]!, !v0);
    }
    if (y < ny - 1 && (field[idx(x, y + 1, z)]! < 0) !== v0) {
      quad(cellVert[cidx(x - 1, y, z - 1)]!, cellVert[cidx(x - 1, y, z)]!, cellVert[cidx(x, y, z)]!, cellVert[cidx(x, y, z - 1)]!, !v0);
    }
    if (z < nz - 1 && (field[idx(x, y, z + 1)]! < 0) !== v0) {
      quad(cellVert[cidx(x - 1, y - 1, z)]!, cellVert[cidx(x, y - 1, z)]!, cellVert[cidx(x, y, z)]!, cellVert[cidx(x - 1, y, z)]!, !v0);
    }
  }
  // project to surface + normals
  const vc = pos.length / 3;
  const positions = new Float32Array(pos);
  const normals = new Float32Array(vc * 3);
  const e = h * 0.35;
  const q: V3 = [0, 0, 0];
  const grad = (x: number, y: number, z: number, out: V3): void => {
    q[0] = x + e; q[1] = y; q[2] = z; const dx1 = evalField(f, q);
    q[0] = x - e; const dx0 = evalField(f, q);
    q[0] = x; q[1] = y + e; const dy1 = evalField(f, q);
    q[1] = y - e; const dy0 = evalField(f, q);
    q[1] = y; q[2] = z + e; const dz1 = evalField(f, q);
    q[2] = z - e; const dz0 = evalField(f, q);
    out[0] = dx1 - dx0; out[1] = dy1 - dy0; out[2] = dz1 - dz0;
    const l = Math.hypot(out[0], out[1], out[2]) || 1;
    out[0] /= l; out[1] /= l; out[2] /= l;
  };
  const g: V3 = [0, 0, 0];
  for (let i = 0; i < vc; i++) {
    let x = positions[i * 3]!, y = positions[i * 3 + 1]!, z = positions[i * 3 + 2]!;
    for (let it = 0; it < 2; it++) {
      q[0] = x; q[1] = y; q[2] = z;
      const d = evalField(f, q);
      if (Math.abs(d) > h) break;
      grad(x, y, z, g);
      x -= g[0] * d; y -= g[1] * d; z -= g[2] * d;
    }
    positions[i * 3] = x; positions[i * 3 + 1] = y; positions[i * 3 + 2] = z;
    grad(x, y, z, g);
    normals[i * 3] = g[0]; normals[i * 3 + 1] = g[1]; normals[i * 3 + 2] = g[2];
  }
  // orient every triangle with the SDF normal (robust against winding mistakes)
  const indices = new Uint32Array(ind);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t]! * 3, b = indices[t + 1]! * 3, c = indices[t + 2]! * 3;
    const ux = positions[b]! - positions[a]!, uy = positions[b + 1]! - positions[a + 1]!, uz = positions[b + 2]! - positions[a + 2]!;
    const wx = positions[c]! - positions[a]!, wy = positions[c + 1]! - positions[a + 1]!, wz = positions[c + 2]! - positions[a + 2]!;
    const fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx;
    const nxs = normals[a]! + normals[b]! + normals[c]!, nys = normals[a + 1]! + normals[b + 1]! + normals[c + 1]!, nzs = normals[a + 2]! + normals[b + 2]! + normals[c + 2]!;
    if (fx * nxs + fy * nys + fz * nzs < 0) { const tmp = indices[t + 1]!; indices[t + 1] = indices[t + 2]!; indices[t + 2] = tmp; }
  }
  return { positions, normals, indices, vertexCount: vc };
}
