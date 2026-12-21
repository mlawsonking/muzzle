/**
 * Collision + raycasting against the derived level geometry.
 * Walls are zero-thickness segments (one per room face), props are AABBs, doors are
 * segments that block only while closed. A uniform bucket grid accelerates queries.
 */
import { closestOnSegment, segmentsIntersect } from './math';
import type { RaycastHit, Rect, Vec2 } from './types';

export interface Seg { a: Vec2; b: Vec2 }

const CELL = 2;

export interface RaycastOptions {
  /** include props (default true) */
  props?: boolean;
  /** include closed doors (default true) */
  doors?: boolean;
  /** ignore props lower than this height at the hit (for 3D shots); default 0 */
  minPropHeight?: number;
}

export class CollisionWorld {
  readonly walls: Seg[];
  readonly props: Rect[];
  readonly propHeights: number[];
  /** door segments indexed by doorway index (null when the doorway has no door) */
  readonly doors: (Seg | null)[];
  /** 1 = this door currently blocks (closed) */
  readonly doorClosed: Uint8Array;
  /** barred openings: block bodies (movement, overlap, crossing) but not rays (sight, sound, bullets) */
  readonly bars: Seg[];
  readonly bounds: Rect;
  private readonly cols: number;
  private readonly rows: number;
  private readonly cellWalls: number[][];
  private readonly cellProps: number[][];
  private readonly cellDoors: number[][];
  private readonly cellBars: number[][];
  private stamp = 1;
  private readonly wallStamp: Uint32Array;
  private readonly propStamp: Uint32Array;
  private readonly doorStamp: Uint32Array;
  private readonly barStamp: Uint32Array;

  constructor(bounds: Rect, walls: Seg[], props: { rect: Rect; height: number }[], doors: (Seg | null)[], bars: Seg[] = []) {
    this.bounds = bounds;
    this.walls = walls;
    this.props = props.map((p) => p.rect);
    this.propHeights = props.map((p) => p.height);
    this.doors = doors;
    this.doorClosed = new Uint8Array(doors.length);
    this.bars = bars;
    this.cols = Math.ceil((bounds.x1 - bounds.x0) / CELL) + 1;
    this.rows = Math.ceil((bounds.z1 - bounds.z0) / CELL) + 1;
    const n = this.cols * this.rows;
    this.cellWalls = Array.from({ length: n }, () => []);
    this.cellProps = Array.from({ length: n }, () => []);
    this.cellDoors = Array.from({ length: n }, () => []);
    this.cellBars = Array.from({ length: n }, () => []);
    walls.forEach((s, i) => this.insertRect(this.cellWalls, segBox(s), i));
    this.props.forEach((r, i) => this.insertRect(this.cellProps, r, i));
    doors.forEach((s, i) => { if (s) this.insertRect(this.cellDoors, segBox(s), i); });
    bars.forEach((s, i) => this.insertRect(this.cellBars, segBox(s), i));
    this.wallStamp = new Uint32Array(walls.length);
    this.propStamp = new Uint32Array(this.props.length);
    this.doorStamp = new Uint32Array(doors.length);
    this.barStamp = new Uint32Array(bars.length);
  }

  private cx(x: number): number { return Math.max(0, Math.min(this.cols - 1, Math.floor((x - this.bounds.x0) / CELL))); }
  private cz(z: number): number { return Math.max(0, Math.min(this.rows - 1, Math.floor((z - this.bounds.z0) / CELL))); }

  private insertRect(grid: number[][], r: Rect, i: number): void {
    for (let z = this.cz(r.z0 - 0.01); z <= this.cz(r.z1 + 0.01); z++)
      for (let x = this.cx(r.x0 - 0.01); x <= this.cx(r.x1 + 0.01); x++) grid[z * this.cols + x]!.push(i);
  }

  /** Visit candidate wall/prop/door indices overlapping an AABB (deduplicated). */
  private gather(r: Rect, includeDoors: boolean, out: { walls: number[]; props: number[]; doors: number[]; bars: number[] }): void {
    out.walls.length = 0; out.props.length = 0; out.doors.length = 0; out.bars.length = 0;
    const s = ++this.stamp;
    for (let z = this.cz(r.z0); z <= this.cz(r.z1); z++)
      for (let x = this.cx(r.x0); x <= this.cx(r.x1); x++) {
        const c = z * this.cols + x;
        for (const i of this.cellWalls[c]!) if (this.wallStamp[i] !== s) { this.wallStamp[i] = s; out.walls.push(i); }
        for (const i of this.cellProps[c]!) if (this.propStamp[i] !== s) { this.propStamp[i] = s; out.props.push(i); }
        if (includeDoors) for (const i of this.cellDoors[c]!) if (this.doorStamp[i] !== s && this.doorClosed[i]) { this.doorStamp[i] = s; out.doors.push(i); }
        for (const i of this.cellBars[c]!) if (this.barStamp[i] !== s) { this.barStamp[i] = s; out.bars.push(i); }
      }
  }
  private readonly scratch = { walls: [] as number[], props: [] as number[], doors: [] as number[], bars: [] as number[] };

  /** True if a circle at p overlaps any wall, prop or closed door. */
  circleBlocked(p: Vec2, r: number, includeDoors = true, includeProps = true): boolean {
    const g = this.scratch;
    this.gather({ x0: p.x - r, z0: p.z - r, x1: p.x + r, z1: p.z + r }, includeDoors, g);
    const r2 = r * r - 1e-9;
    for (const i of g.walls) { const s = this.walls[i]!; const c = closestOnSegment(p, s.a, s.b); if ((p.x - c.x) ** 2 + (p.z - c.z) ** 2 < r2) return true; }
    for (const i of g.doors) { const s = this.doors[i]!; const c = closestOnSegment(p, s.a, s.b); if ((p.x - c.x) ** 2 + (p.z - c.z) ** 2 < r2) return true; }
    for (const i of g.bars) { const s = this.bars[i]!; const c = closestOnSegment(p, s.a, s.b); if ((p.x - c.x) ** 2 + (p.z - c.z) ** 2 < r2) return true; }
    if (includeProps) for (const i of g.props) { const b = this.props[i]!; const cx = Math.max(b.x0, Math.min(p.x, b.x1)), cz = Math.max(b.z0, Math.min(p.z, b.z1)); if ((p.x - cx) ** 2 + (p.z - cz) ** 2 < r2) return true; }
    return false;
  }

  /** Distance from p to the nearest wall segment (static walls only), capped at `cap`. */
  wallClearance(p: Vec2, cap: number): number {
    const g = this.scratch;
    this.gather({ x0: p.x - cap, z0: p.z - cap, x1: p.x + cap, z1: p.z + cap }, false, g);
    let best = cap;
    for (const i of g.walls) { const s = this.walls[i]!; const c = closestOnSegment(p, s.a, s.b); best = Math.min(best, Math.hypot(p.x - c.x, p.z - c.z)); }
    for (const i of g.props) { const b = this.props[i]!; const cx = Math.max(b.x0, Math.min(p.x, b.x1)), cz = Math.max(b.z0, Math.min(p.z, b.z1)); best = Math.min(best, Math.hypot(p.x - cx, p.z - cz)); }
    return best;
  }

  /** Push a circle out of overlapping geometry (a few relaxation passes). */
  private resolve(p: Vec2, r: number): Vec2 {
    let x = p.x, z = p.z;
    const g = this.scratch;
    for (let iter = 0; iter < 4; iter++) {
      this.gather({ x0: x - r - 0.1, z0: z - r - 0.1, x1: x + r + 0.1, z1: z + r + 0.1 }, true, g);
      let moved = false;
      const pushSeg = (s: Seg): void => {
        const c = closestOnSegment({ x, z }, s.a, s.b);
        const dx = x - c.x, dz = z - c.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < r * r) {
          const d = Math.sqrt(d2);
          if (d > 1e-9) { const k = (r - d) / d; x += dx * k; z += dz * k; moved = true; }
        }
      };
      for (const i of g.walls) pushSeg(this.walls[i]!);
      for (const i of g.doors) pushSeg(this.doors[i]!);
      for (const i of g.bars) pushSeg(this.bars[i]!);
      for (const i of g.props) {
        const b = this.props[i]!;
        const cx = Math.max(b.x0, Math.min(x, b.x1)), cz = Math.max(b.z0, Math.min(z, b.z1));
        const dx = x - cx, dz = z - cz;
        const d2 = dx * dx + dz * dz;
        if (d2 < r * r) {
          if (d2 > 1e-12) { const d = Math.sqrt(d2); const k = (r - d) / d; x += dx * k; z += dz * k; }
          else {
            // centre inside the box: push out along the smallest axis
            const l = x - b.x0, rr = b.x1 - x, t = z - b.z0, bb = b.z1 - z;
            const m = Math.min(l, rr, t, bb);
            if (m === l) x = b.x0 - r; else if (m === rr) x = b.x1 + r; else if (m === t) z = b.z0 - r; else z = b.z1 + r;
          }
          moved = true;
        }
      }
      if (!moved) break;
    }
    return { x, z };
  }

  /** True if the straight move a->b crosses a wall or closed door segment. */
  crossesBarrier(a: Vec2, b: Vec2): boolean {
    const g = this.scratch;
    this.gather({ x0: Math.min(a.x, b.x) - 0.01, z0: Math.min(a.z, b.z) - 0.01, x1: Math.max(a.x, b.x) + 0.01, z1: Math.max(a.z, b.z) + 0.01 }, true, g);
    for (const i of g.walls) { const s = this.walls[i]!; if (segmentsIntersect(a, b, s.a, s.b)) return true; }
    for (const i of g.doors) { const s = this.doors[i]!; if (segmentsIntersect(a, b, s.a, s.b)) return true; }
    for (const i of g.bars) { const s = this.bars[i]!; if (segmentsIntersect(a, b, s.a, s.b)) return true; }
    return false;
  }

  /** True if the straight line a->b passes through a barred opening (a strike cannot reach through bars). */
  crossesBars(a: Vec2, b: Vec2): boolean {
    for (const s of this.bars) if (segmentsIntersect(a, b, s.a, s.b)) return true;
    return false;
  }

  /**
   * Move a circle by `delta`, sliding along geometry. Substeps keep each step below r/2,
   * and any substep whose centre path crosses a wall/closed door is rejected, so a body
   * can never tunnel out of the level.
   */
  moveCircle(pos: Vec2, delta: Vec2, r: number): Vec2 {
    const L = Math.hypot(delta.x, delta.z);
    const n = Math.max(1, Math.ceil(L / (r * 0.5)));
    let p = pos;
    for (let i = 0; i < n; i++) {
      const target = { x: p.x + delta.x / n, z: p.z + delta.z / n };
      const q = this.resolve(target, r);
      if (!this.crossesBarrier(p, q)) p = q;
    }
    return p;
  }

  /**
   * Cast a horizontal ray. `dir` must be normalised. Returns the nearest hit within maxDist.
   */
  raycast(origin: Vec2, dir: Vec2, maxDist: number, opts: RaycastOptions = {}): RaycastHit | null {
    const useProps = opts.props ?? true;
    const useDoors = opts.doors ?? true;
    let bestT = maxDist;
    let best: RaycastHit | null = null;
    const s = ++this.stamp;
    // DDA over buckets
    const ox = origin.x - this.bounds.x0, oz = origin.z - this.bounds.z0;
    let cx = Math.floor(ox / CELL), cz = Math.floor(oz / CELL);
    const stepX = dir.x > 0 ? 1 : -1, stepZ = dir.z > 0 ? 1 : -1;
    const tDeltaX = dir.x !== 0 ? Math.abs(CELL / dir.x) : Infinity;
    const tDeltaZ = dir.z !== 0 ? Math.abs(CELL / dir.z) : Infinity;
    let tMaxX = dir.x !== 0 ? ((dir.x > 0 ? (cx + 1) * CELL - ox : ox - cx * CELL) / Math.abs(dir.x)) : Infinity;
    let tMaxZ = dir.z !== 0 ? ((dir.z > 0 ? (cz + 1) * CELL - oz : oz - cz * CELL) / Math.abs(dir.z)) : Infinity;
    let tCellStart = 0;
    for (let guard = 0; guard < 4096; guard++) {
      if (cx >= 0 && cz >= 0 && cx < this.cols && cz < this.rows) {
        const c = cz * this.cols + cx;
        for (const i of this.cellWalls[c]!) {
          if (this.wallStamp[i] === s) continue; this.wallStamp[i] = s;
          const t = raySeg(origin, dir, this.walls[i]!);
          if (t !== null && t < bestT) { bestT = t; best = mkHit(origin, dir, t, this.walls[i]!, 'wall', i); }
        }
        if (useDoors) for (const i of this.cellDoors[c]!) {
          if (this.doorStamp[i] === s || !this.doorClosed[i]) continue; this.doorStamp[i] = s;
          const t = raySeg(origin, dir, this.doors[i]!);
          if (t !== null && t < bestT) { bestT = t; best = mkHit(origin, dir, t, this.doors[i]!, 'door', i); }
        }
        if (useProps) for (const i of this.cellProps[c]!) {
          if (this.propStamp[i] === s) continue; this.propStamp[i] = s;
          if (opts.minPropHeight !== undefined && this.propHeights[i]! < opts.minPropHeight) continue;
          const h = rayBox(origin, dir, this.props[i]!);
          if (h && h.t < bestT) { bestT = h.t; best = { t: h.t, point: { x: origin.x + dir.x * h.t, z: origin.z + dir.z * h.t }, normal: h.n, kind: 'prop', index: i }; }
        }
      }
      if (tCellStart > bestT) break;
      if (tMaxX < tMaxZ) { tCellStart = tMaxX; tMaxX += tDeltaX; cx += stepX; }
      else { tCellStart = tMaxZ; tMaxZ += tDeltaZ; cz += stepZ; }
      if (tCellStart > bestT || tCellStart > maxDist) break;
      if ((cx < -1 || cz < -1 || cx > this.cols || cz > this.rows)) break;
    }
    return best;
  }

  /** Line of sight between two points: walls and closed doors block, props do not. */
  lineOfSight(a: Vec2, b: Vec2): boolean {
    const dx = b.x - a.x, dz = b.z - a.z;
    const L = Math.hypot(dx, dz);
    if (L < 1e-6) return true;
    return this.raycast(a, { x: dx / L, z: dz / L }, L - 1e-4, { props: false, doors: true }) === null;
  }
}

function segBox(s: Seg): Rect {
  return { x0: Math.min(s.a.x, s.b.x), z0: Math.min(s.a.z, s.b.z), x1: Math.max(s.a.x, s.b.x), z1: Math.max(s.a.z, s.b.z) };
}

function raySeg(o: Vec2, d: Vec2, s: Seg): number | null {
  const ex = s.b.x - s.a.x, ez = s.b.z - s.a.z;
  const den = d.x * ez - d.z * ex;
  if (Math.abs(den) < 1e-12) return null;
  const wx = s.a.x - o.x, wz = s.a.z - o.z;
  const t = (wx * ez - wz * ex) / den;
  const u = (wx * d.z - wz * d.x) / den;
  if (t < 0 || u < 0 || u > 1) return null;
  return t;
}

function mkHit(o: Vec2, d: Vec2, t: number, s: Seg, kind: 'wall' | 'door', index: number): RaycastHit {
  const ex = s.b.x - s.a.x, ez = s.b.z - s.a.z;
  const l = Math.hypot(ex, ez) || 1;
  let nx = -ez / l, nz = ex / l;
  if (nx * d.x + nz * d.z > 0) { nx = -nx; nz = -nz; }
  return { t, point: { x: o.x + d.x * t, z: o.z + d.z * t }, normal: { x: nx, z: nz }, kind, index };
}

export function rayBox(o: Vec2, d: Vec2, b: Rect): { t: number; n: Vec2 } | null {
  let tmin = -Infinity, tmax = Infinity;
  let n: Vec2 = { x: 0, z: 0 };
  if (Math.abs(d.x) < 1e-12) { if (o.x < b.x0 || o.x > b.x1) return null; }
  else {
    const t1 = (b.x0 - o.x) / d.x, t2 = (b.x1 - o.x) / d.x;
    const lo = Math.min(t1, t2), hi = Math.max(t1, t2);
    if (lo > tmin) { tmin = lo; n = { x: d.x > 0 ? -1 : 1, z: 0 }; }
    tmax = Math.min(tmax, hi);
  }
  if (Math.abs(d.z) < 1e-12) { if (o.z < b.z0 || o.z > b.z1) return null; }
  else {
    const t1 = (b.z0 - o.z) / d.z, t2 = (b.z1 - o.z) / d.z;
    const lo = Math.min(t1, t2), hi = Math.max(t1, t2);
    if (lo > tmin) { tmin = lo; n = { x: 0, z: d.z > 0 ? -1 : 1 }; }
    tmax = Math.min(tmax, hi);
  }
  if (tmax < Math.max(tmin, 0)) return null;
  if (tmin < 0) return null; // origin inside box: ignore
  return { t: tmin, n };
}
