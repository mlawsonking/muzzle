/**
 * Grid navigation for circular agents. Cell = 0.25 m. A cell is walkable when a circle of
 * the agent radius centred on it is inside a room and clear of walls and props.
 * Doors are ignored (treated as passable): the hunter opens them; bots must interact.
 */
import type { Level } from './level/level';
import { roomAt } from './level/level';
import type { Vec2 } from './types';

export const NAV_CELL = 0.25;

export class NavGrid {
  readonly cols: number;
  readonly rows: number;
  readonly x0: number;
  readonly z0: number;
  readonly radius: number;
  readonly walkable: Uint8Array;
  /** connected-component label per cell (0 = blocked) */
  readonly component: Int32Array;
  private readonly g: Float64Array;
  private readonly f: Float64Array;
  private readonly parent: Int32Array;
  private readonly seen: Uint32Array;
  private readonly closed: Uint32Array;
  private gen = 0;
  private readonly heap: Int32Array;

  constructor(level: Level, radius: number) {
    const b = level.def.bounds;
    this.radius = radius;
    this.x0 = b.x0; this.z0 = b.z0;
    this.cols = Math.ceil((b.x1 - b.x0) / NAV_CELL);
    this.rows = Math.ceil((b.z1 - b.z0) / NAV_CELL);
    const n = this.cols * this.rows;
    this.walkable = new Uint8Array(n);
    for (let r = 0; r < this.rows; r++)
      for (let c = 0; c < this.cols; c++) {
        const p = this.center(r * this.cols + c);
        if (roomAt(level, p) && !level.collision.circleBlocked(p, radius, false, true)) this.walkable[r * this.cols + c] = 1;
      }
    this.component = new Int32Array(n);
    let label = 0;
    const stack: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!this.walkable[i] || this.component[i]) continue;
      label++;
      this.component[i] = label; stack.push(i);
      while (stack.length) {
        const k = stack.pop()!;
        for (const m of this.neighbours4(k)) if (this.walkable[m] && !this.component[m]) { this.component[m] = label; stack.push(m); }
      }
    }
    // drop slivers (< 1 m^2) between props and walls so snapping never lands in a pocket
    const size = new Int32Array(label + 1);
    for (let i = 0; i < n; i++) size[this.component[i]!]!++;
    for (let i = 0; i < n; i++) if (this.component[i] && size[this.component[i]!]! < 16) { this.component[i] = 0; this.walkable[i] = 0; }
    this.g = new Float64Array(n); this.f = new Float64Array(n);
    this.parent = new Int32Array(n); this.seen = new Uint32Array(n); this.closed = new Uint32Array(n);
    this.heap = new Int32Array(n * 2);
  }

  private *neighbours4(k: number): Generator<number> {
    const c = k % this.cols, r = (k - c) / this.cols;
    if (c > 0) yield k - 1;
    if (c < this.cols - 1) yield k + 1;
    if (r > 0) yield k - this.cols;
    if (r < this.rows - 1) yield k + this.cols;
  }

  cellOf(p: Vec2): number {
    const c = Math.floor((p.x - this.x0) / NAV_CELL), r = Math.floor((p.z - this.z0) / NAV_CELL);
    if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return -1;
    return r * this.cols + c;
  }
  center(k: number): Vec2 {
    const c = k % this.cols, r = (k - c) / this.cols;
    return { x: this.x0 + (c + 0.5) * NAV_CELL, z: this.z0 + (r + 0.5) * NAV_CELL };
  }
  isWalkable(p: Vec2): boolean { const k = this.cellOf(p); return k >= 0 && this.walkable[k] === 1; }

  /** Nearest walkable cell to p within maxDist metres (ring search), or -1. */
  snap(p: Vec2, maxDist = 2): number {
    const k0 = this.cellOf(p);
    if (k0 >= 0 && this.walkable[k0]) return k0;
    const c0 = Math.floor((p.x - this.x0) / NAV_CELL), r0 = Math.floor((p.z - this.z0) / NAV_CELL);
    const maxR = Math.ceil(maxDist / NAV_CELL);
    let best = -1, bestD = Infinity;
    for (let ring = 1; ring <= maxR; ring++) {
      for (let dr = -ring; dr <= ring; dr++)
        for (let dc = -ring; dc <= ring; dc++) {
          if (Math.max(Math.abs(dr), Math.abs(dc)) !== ring) continue;
          const c = c0 + dc, r = r0 + dr;
          if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) continue;
          const k = r * this.cols + c;
          if (!this.walkable[k]) continue;
          const q = this.center(k);
          const d = (q.x - p.x) ** 2 + (q.z - p.z) ** 2;
          if (d < bestD) { bestD = d; best = k; }
        }
      if (best >= 0) return best;
    }
    return -1;
  }

  /** True if every cell along the segment is walkable (sampled at quarter-cell steps). */
  clearLine(a: Vec2, b: Vec2): boolean {
    const L = Math.hypot(b.x - a.x, b.z - a.z);
    const n = Math.max(1, Math.ceil(L / (NAV_CELL * 0.25)));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const k = this.cellOf({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
      if (k < 0 || !this.walkable[k]) return false;
    }
    return true;
  }

  reachable(a: Vec2, b: Vec2): boolean {
    const ka = this.snap(a), kb = this.snap(b);
    return ka >= 0 && kb >= 0 && this.component[ka] === this.component[kb];
  }

  /**
   * A* from `from` to `to`. Returns smoothed waypoints (excluding the start, ending at the
   * goal), [] if already there, or null if unreachable.
   */
  findPath(from: Vec2, to: Vec2): Vec2[] | null {
    const s = this.snap(from), t = this.snap(to);
    if (s < 0 || t < 0 || this.component[s] !== this.component[t]) return null;
    if (s === t) return [this.walkable[this.cellOf(to)] ? { x: to.x, z: to.z } : this.center(t)];
    const gen = ++this.gen;
    const cols = this.cols;
    const tc = t % cols, tr = (t - tc) / cols;
    const h = (k: number): number => {
      const c = k % cols, r = (k - c) / cols;
      const dx = Math.abs(c - tc), dz = Math.abs(r - tr);
      return (dx + dz + (Math.SQRT2 - 2) * Math.min(dx, dz)) * NAV_CELL;
    };
    let hs = 0;
    const heap = this.heap, f = this.f, g = this.g;
    const push = (k: number): void => {
      let i = hs++; heap[i] = k;
      while (i > 0) { const p = (i - 1) >> 1; if (f[heap[p]!]! <= f[k]!) break; heap[i] = heap[p]!; i = p; }
      heap[i] = k;
    };
    const pop = (): number => {
      const top = heap[0]!; const last = heap[--hs]!;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1; if (l >= hs) break;
        const r = l + 1; const m = r < hs && f[heap[r]!]! < f[heap[l]!]! ? r : l;
        if (f[heap[m]!]! >= f[last]!) break;
        heap[i] = heap[m]!; i = m;
      }
      heap[i] = last;
      return top;
    };
    g[s] = 0; f[s] = h(s); this.seen[s] = gen; this.parent[s] = -1; push(s);
    const W = this.walkable;
    let found = false;
    while (hs > 0) {
      const k = pop();
      if (this.closed[k] === gen) continue;
      this.closed[k] = gen;
      if (k === t) { found = true; break; }
      const c = k % cols, r = (k - c) / cols;
      for (let dr = -1; dr <= 1; dr++)
        for (let dc = -1; dc <= 1; dc++) {
          if (!dr && !dc) continue;
          const nc = c + dc, nr = r + dr;
          if (nc < 0 || nr < 0 || nc >= cols || nr >= this.rows) continue;
          const m = nr * cols + nc;
          if (!W[m] || this.closed[m] === gen) continue;
          if (dr && dc && (!W[r * cols + nc] || !W[nr * cols + c])) continue;
          const ng = g[k]! + (dr && dc ? Math.SQRT2 : 1) * NAV_CELL;
          if (this.seen[m] !== gen || ng < g[m]!) {
            this.seen[m] = gen; g[m] = ng; f[m] = ng + h(m); this.parent[m] = k; push(m);
          }
        }
    }
    if (!found) return null;
    const cells: number[] = [];
    for (let k = t; k !== -1; k = this.parent[k]!) cells.push(k);
    cells.reverse();
    const pts = cells.map((k) => this.center(k));
    if (this.walkable[this.cellOf(to)] === 1) pts[pts.length - 1] = { x: to.x, z: to.z };
    // string-pull smoothing
    const out: Vec2[] = [];
    let anchor: Vec2 = { x: from.x, z: from.z };
    if (!this.isWalkable(anchor)) anchor = pts[0]!;
    let i = 0;
    while (i < pts.length - 1) {
      let j = pts.length - 1;
      while (j > i + 1 && !this.clearLine(anchor, pts[j]!)) j--;
      out.push(pts[j]!);
      anchor = pts[j]!;
      i = j;
    }
    if (out.length === 0) out.push(pts[pts.length - 1]!);
    return out;
  }
}

/** Convenience: path for an agent of `radius` (default hunter radius 0.45). */
export function findPath(level: Level, from: Vec2, to: Vec2, radius = 0.45): Vec2[] | null {
  return level.nav(radius).findPath(from, to);
}
