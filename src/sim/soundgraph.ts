/**
 * Room/portal graph for sound. Nodes are doorways (portals). Within a room, sound travels
 * in a straight line between portals (rooms are convex rectangles). Each portal crossed
 * costs dB (more if its door is closed). All-pairs cheapest portal->portal paths are
 * cached per door configuration (Floyd–Warshall, ~50 portals => recomputed in well under 1 ms).
 */
import { CLOSED_DOOR_LOSS_DB, DB_TO_METRES, PORTAL_LOSS_DB } from './constants';
import type { Level } from './level/level';
import type { Vec2 } from './types';

export const HEAVY_DOOR_EXTRA_DB = 8;

export interface PortalMatrices {
  /** effective cost (metres + DB_TO_METRES * dB) */
  cost: Float64Array;
  /** geometric length (metres) */
  len: Float64Array;
  /** dB lost at portals */
  db: Float64Array;
  closed: Int32Array;
  portals: Int32Array;
}

export class SoundGraph {
  readonly portalPos: Vec2[];
  /** portal indices per room index */
  readonly roomPortals: number[][];
  readonly n: number;
  private readonly heavy: boolean[];

  constructor(level: Level) {
    const defs = level.def.doorways;
    this.n = defs.length;
    this.portalPos = defs.map((d) => ({ x: d.at.x, z: d.at.z }));
    this.heavy = defs.map((d) => !!d.door?.heavy);
    this.roomPortals = level.rooms.map(() => []);
    defs.forEach((d, i) => {
      this.roomPortals[level.roomIndex[d.a]!]!.push(i);
      this.roomPortals[level.roomIndex[d.b]!]!.push(i);
    });
  }

  portalLossDb(i: number, closed: ArrayLike<number>): number {
    return closed[i] ? CLOSED_DOOR_LOSS_DB + (this.heavy[i] ? HEAVY_DOOR_EXTRA_DB : 0) : PORTAL_LOSS_DB;
  }

  /** Compute all-pairs portal matrices for a door configuration (closed[i] = 1 if doorway i has a closed door). */
  compute(closed: ArrayLike<number>): PortalMatrices {
    const n = this.n, N = n * n;
    const cost = new Float64Array(N).fill(Infinity), len = new Float64Array(N), db = new Float64Array(N);
    const cl = new Int32Array(N), po = new Int32Array(N);
    const pen = (i: number): number => this.portalLossDb(i, closed);
    for (let i = 0; i < n; i++) {
      cost[i * n + i] = DB_TO_METRES * pen(i); db[i * n + i] = pen(i); cl[i * n + i] = closed[i] ? 1 : 0; po[i * n + i] = 1;
    }
    for (const ps of this.roomPortals)
      for (const i of ps)
        for (const j of ps) {
          if (i === j) continue;
          const L = Math.hypot(this.portalPos[i]!.x - this.portalPos[j]!.x, this.portalPos[i]!.z - this.portalPos[j]!.z);
          const d = pen(i) + pen(j);
          const c = L + DB_TO_METRES * d;
          const k = i * n + j;
          if (c < cost[k]!) { cost[k] = c; len[k] = L; db[k] = d; cl[k] = (closed[i] ? 1 : 0) + (closed[j] ? 1 : 0); po[k] = 2; }
        }
    for (let k = 0; k < n; k++) {
      const pk = DB_TO_METRES * pen(k), dk = pen(k), ck = closed[k] ? 1 : 0;
      for (let i = 0; i < n; i++) {
        const ik = i * n + k;
        const cik = cost[ik]!;
        if (cik === Infinity) continue;
        for (let j = 0; j < n; j++) {
          const kj = k * n + j;
          const c = cik + cost[kj]! - pk;
          const ij = i * n + j;
          if (c < cost[ij]! - 1e-9) {
            cost[ij] = c; len[ij] = len[ik]! + len[kj]!; db[ij] = db[ik]! + db[kj]! - dk;
            cl[ij] = cl[ik]! + cl[kj]! - ck; po[ij] = po[ik]! + po[kj]! - 1;
          }
        }
      }
    }
    return { cost, len, db, closed: cl, portals: po };
  }
}
