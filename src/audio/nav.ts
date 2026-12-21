/**
 * Navigation by touch and ear: pure geometry over the sim's public, read-only level and door state.
 * Presentation only: nothing here is emitted into the sim, so the hunter never hears these cues.
 *   nearestContact() - what the player's body is touching (wall, closed door, prop) and where
 *   nearPortals()    - open doorways out of the listener's room within a radius, and the room beyond each
 */
import type { DoorState, Level } from '../sim';

export interface Contact {
  /** distance from the body's centre to the obstacle (m); touching when <= radius + a few cm */
  dist: number;
  /** unit normal from the obstacle toward the body */
  nx: number; nz: number;
  /** closest point on the obstacle */
  px: number; pz: number;
  kind: 'wall' | 'door' | 'prop';
}

function segPoint(ax: number, az: number, bx: number, bz: number, x: number, z: number): [number, number] {
  const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
  const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
  return [ax + dx * t, az + dz * t];
}

/** world.doors only holds doorways that have a door: look states up by DoorState.index (the doorway index) */
function doorMap(doors: readonly DoorState[]): Map<number, DoorState> { return new Map(doors.map((d) => [d.index, d])); }

/** props lower than this are stepped around without a bump (cables, rubble) */
const MIN_PROP_HEIGHT = 0.25;

/** Nearest wall / closed door / prop within maxDist of (x, z), or null. */
export function nearestContact(level: Level, doors: readonly DoorState[], x: number, z: number, maxDist: number): Contact | null {
  let best: Contact | null = null;
  const consider = (px: number, pz: number, kind: Contact['kind']): void => {
    const dx = x - px, dz = z - pz, d = Math.hypot(dx, dz);
    if (d > maxDist || (best && d >= best.dist)) return;
    best = { dist: d, nx: d > 1e-9 ? dx / d : 0, nz: d > 1e-9 ? dz / d : 0, px, pz, kind };
  };
  for (const w of level.walls) {
    // quick reject on the segment's bounding box
    if (x < Math.min(w.a.x, w.b.x) - maxDist || x > Math.max(w.a.x, w.b.x) + maxDist || z < Math.min(w.a.z, w.b.z) - maxDist || z > Math.max(w.a.z, w.b.z) + maxDist) continue;
    const [px, pz] = segPoint(w.a.x, w.a.z, w.b.x, w.b.z, x, z);
    consider(px, pz, 'wall');
  }
  const dm = doorMap(doors);
  for (const f of level.doorFrames) {
    // bars are a wall to the touch (a barred opening has no door)
    if (f.barred) { const [px, pz] = segPoint(f.a.x, f.a.z, f.b.x, f.b.z, x, z); consider(px, pz, 'wall'); continue; }
    if (!f.hasDoor) continue;
    const st = dm.get(f.index);
    if (st && st.openAmount > 0.5) continue;
    const [px, pz] = segPoint(f.a.x, f.a.z, f.b.x, f.b.z, x, z);
    consider(px, pz, 'door');
  }
  for (const p of level.def.props) {
    if (p.height < MIN_PROP_HEIGHT) continue;
    const r = p.rect;
    const px = Math.max(r.x0, Math.min(r.x1, x)), pz = Math.max(r.z0, Math.min(r.z1, z));
    consider(px, pz, 'prop');
  }
  return best;
}

export interface PortalNear {
  index: number;
  doorwayId: string;
  /** the room on the other side */
  beyond: string;
  /** distance from the listener to the opening (segment jamb to jamb) */
  dist: number;
  /** centre of the opening and the unit normal pointing into `beyond` */
  x: number; z: number; nx: number; nz: number;
  /** 0 = shut .. 1 = fully open (no door = 1) */
  open: number;
}

/** Open doorways of the listener's room within `radius`, nearest first. Closed doors are not portals. */
export function nearPortals(level: Level, doors: readonly DoorState[], roomId: string | null, x: number, z: number, radius: number): PortalNear[] {
  if (!roomId) return [];
  const out: PortalNear[] = [];
  const dm = doorMap(doors);
  for (const f of level.doorFrames) {
    const d = level.def.doorways[f.index]!;
    if (d.a !== roomId && d.b !== roomId) continue;
    const st = dm.get(f.index);
    const open = f.hasDoor ? Math.max(0, Math.min(1, st ? st.openAmount : 0)) : 1;
    if (open < 0.05) continue;
    const [px, pz] = segPoint(f.a.x, f.a.z, f.b.x, f.b.z, x, z);
    const dist = Math.hypot(x - px, z - pz);
    if (dist > radius) continue;
    const s = d.a === roomId ? 1 : -1; // frame normal points a -> b
    out.push({ index: f.index, doorwayId: d.id, beyond: d.a === roomId ? d.b : d.a, dist, x: (f.a.x + f.b.x) / 2, z: (f.a.z + f.b.z) / 2, nx: f.normal.x * s, nz: f.normal.z * s, open });
  }
  return out.sort((a, b) => a.dist - b.dist);
}
