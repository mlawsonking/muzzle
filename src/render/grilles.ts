/**
 * Barred openings (DoorwayDef.barred): a grille of vertical steel bars across the whole opening, floor to header,
 * with two flat cross rails. Light passes between the bars, so the flash throws their shadows; the hunter on the
 * far side is seen through them. Geometry only: added to the doorway's frame batch by levelgeo.ts.
 */
import * as THREE from 'three';
import type { DoorFrame } from '../sim';
import type { MatKey } from './materials';

/** centre-to-centre spacing of the bars (m): narrow enough to read as a cage, wide enough to see through */
export const BAR_PITCH = 0.15;

export function addGrille(f: DoorFrame, add: (k: MatKey, g: THREE.BufferGeometry) => void): void {
  const w = Math.hypot(f.b.x - f.a.x, f.b.z - f.a.z);
  const ux = (f.b.x - f.a.x) / w, uz = (f.b.z - f.a.z) / w;
  const yaw = Math.atan2(-uz, ux);
  const h = f.height;
  const n = Math.max(2, Math.floor((w - 0.12) / BAR_PITCH));
  const step = (w - 0.12) / n;
  for (let i = 0; i <= n; i++) {
    const t = 0.06 + i * step;
    // a little irregularity: a few bars bent or rusted thinner, so the grille is not a perfect comb
    const r = i % 7 === 3 ? 0.014 : 0.019;
    const g = new THREE.CylinderGeometry(r, r, h, 7, 1, true);
    g.translate(f.a.x + ux * t, h / 2, f.a.z + uz * t);
    add('metalDark', g);
  }
  for (const y of [0.12, 1.02, h - 0.35]) {
    const g = new THREE.BoxGeometry(w, 0.055, 0.035);
    g.rotateY(yaw);
    g.translate((f.a.x + f.b.x) / 2, y, (f.a.z + f.b.z) / 2);
    add('metalGrey', g);
  }
}
