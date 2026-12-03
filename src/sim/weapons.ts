import { MAX_SHOTS_PER_SECOND } from './constants';
import type { WeaponId, WeaponStats } from './types';

/** Weapon data table. Add new weapons here; the sim reads stats only through this table. */
export const WEAPONS: Record<WeaponId, WeaponStats> = {
  pistol: {
    id: 'pistol',
    name: 'Service Pistol',
    magSize: 12,
    fireInterval: 1 / 2.5,
    reloadTime: 1.8,
    reloadStages: [
      { at: 0.3, kind: 'reload-mag-out' },
      { at: 1.05, kind: 'reload-mag-in' },
      { at: 1.6, kind: 'reload-slide' },
    ],
    spread: 0.012,
    range: 60,
    flashDuration: 0.09,
    staggerTime: 2.0,
  },
};

/** Seconds between shots actually enforced: never faster than MAX_SHOTS_PER_SECOND (photosensitivity cap). */
export function effectiveFireInterval(w: WeaponStats): number {
  return Math.max(w.fireInterval, 1 / MAX_SHOTS_PER_SECOND);
}
