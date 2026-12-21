/**
 * "The Descent": Station Halcyon, Sublevel 2, a short service annex the player crosses once, as the prologue,
 * before the lift takes them down to Sublevel 3 (M1). Same data path as M1: collision, nav, the sound graph and
 * all rendered geometry come from this one LevelDef (see level.ts). The scripted beats that run on it live in
 * src/sim/descent/director.ts; the named points below are the script's marks.
 *
 * The route runs east to west, then south:
 *   Holding Cage -> Grate Walk (a barred grille along its north side onto the Return Passage, where it walks)
 *   -> Pipe Gallery (it passes you here) -> Long Walk (it screams and charges) -> Relay Room (amber door)
 *   -> Lift Lobby -> Lift Car.
 * Plan coordinates: +X east, +Z south, metres (as M1). The lift sits on the west wall at x = 3 like M1's, so the
 * renderer's lift panel dressing lands on the wall here too.
 */
import type { Acoustics, DoorwayDef, LedDef, LevelDef, PropDef, PropKind, RoomDef, RoomKind, Vec2 } from '../types';

const ac = (volume: Acoustics['volume'], reverb: number, floor: Acoustics['floor'], damping = 0): Acoustics => ({ volume, reverb, floor, damping });
const R = (id: string, name: string, kind: RoomKind, x0: number, z0: number, x1: number, z1: number, ceiling: number, acoustics: Acoustics): RoomDef =>
  ({ id, name, kind, rect: { x0, z0, x1, z1 }, ceiling, acoustics });

const rooms: RoomDef[] = [
  R('sl2_cage', 'Holding Cage', 'stairwell', 40, 14, 44, 18, 2.5, ac('small', 0.3, 'concrete')),
  R('sl2_grate', 'Grate Walk', 'corridor', 24, 14, 40, 17, 2.8, ac('large', 0.6, 'concrete')),
  R('sl2_return', 'Return Passage', 'corridor', 22, 11, 40, 14, 2.8, ac('large', 0.65, 'grate')),
  R('sl2_plant', 'Pump Plant', 'utility', 4, 6, 22, 14, 3.6, ac('large', 0.6, 'concrete')),
  R('sl2_gallery', 'Pipe Gallery', 'corridor', 4, 14, 24, 16.6, 2.6, ac('large', 0.6, 'concrete')),
  R('sl2_long', 'Long Walk', 'corridor', 4, 16.6, 6.6, 37, 2.8, ac('large', 0.7, 'concrete')),
  R('sl2_relay', 'Relay Room', 'utility', 6.6, 29, 14, 37, 3.0, ac('small', 0.4, 'tile')),
  R('sl2_lobby', 'Lift Lobby', 'lobby', 3, 37, 14, 47, 3.2, ac('medium', 0.5, 'concrete')),
  R('sl2_car', 'Lift Car', 'lift', 0, 43, 3, 46, 2.6, ac('tiny', 0.2, 'grate')),
];

type DoorOpt = DoorwayDef['door'];
const D = (id: string, a: string, b: string, normalAxis: 'x' | 'z', x: number, z: number, width: number, door?: DoorOpt, extra: Partial<DoorwayDef> = {}): DoorwayDef =>
  ({ id, a, b, normalAxis, at: { x, z }, width, ...(door ? { door } : {}), ...extra });
const locked: DoorOpt = { initiallyOpen: false, locked: true };

const doorways: DoorwayDef[] = [
  D('sd_cage', 'sl2_cage', 'sl2_grate', 'x', 40, 16, 1.2),
  // the grille: 10 m of bars between the Grate Walk and the Return Passage (sound, light and bullets pass; bodies do not)
  D('sd_bars', 'sl2_grate', 'sl2_return', 'z', 32, 14, 10, undefined, { barred: true, height: 2.45 }),
  D('sd_return_plant', 'sl2_return', 'sl2_plant', 'x', 22, 12.5, 1.4),
  // the director unlocks these two as the beats need them
  D('sd_plant_gallery', 'sl2_plant', 'sl2_gallery', 'z', 7, 14, 1.4, locked),
  D('sd_grate_gallery', 'sl2_grate', 'sl2_gallery', 'x', 24, 15.3, 1.4),
  D('sd_gallery_long', 'sl2_gallery', 'sl2_long', 'z', 5.3, 16.6, 1.6, locked),
  D('sd_long_relay', 'sl2_long', 'sl2_relay', 'x', 6.6, 33, 1.4, { initiallyOpen: false }),
  D('sd_relay_lobby', 'sl2_relay', 'sl2_lobby', 'z', 10.5, 37, 1.4, locked),
  D('sd_long_lobby', 'sl2_long', 'sl2_lobby', 'z', 5.3, 37, 1.6, locked),
  D('sd_lift', 'sl2_lobby', 'sl2_car', 'x', 3, 44.5, 2.0, { initiallyOpen: false, locked: true, heavy: true }),
];

let propN = 0;
const P = (roomId: string, kind: PropKind, x0: number, z0: number, x1: number, z1: number, height: number): PropDef =>
  ({ id: `s2p${propN++}_${kind}`, kind, roomId, rect: { x0, z0, x1, z1 }, height });

const props: PropDef[] = [
  P('sl2_cage', 'shelf', 43.35, 14.3, 43.9, 17.7, 1.0), // a bench along the back wall
  P('sl2_grate', 'shelf', 28, 16.4, 30.2, 16.9, 1.8),
  P('sl2_grate', 'crate', 35.5, 16.2, 36.6, 16.9, 0.9),
  P('sl2_return', 'crate', 38.6, 11.2, 39.8, 11.9, 1.1),
  P('sl2_plant', 'tank', 9, 7, 12, 10, 3.0),
  P('sl2_plant', 'tank', 15, 7.5, 18, 10.5, 3.0),
  P('sl2_relay', 'desk', 7.6, 29.4, 9.6, 30.4, 0.9),
  P('sl2_relay', 'shelf', 13.3, 35, 13.9, 36.7, 1.9),
  P('sl2_lobby', 'desk', 10.5, 44.2, 12.6, 45.2, 1.0),
];

const L = (id: string, roomId: string, x: number, y: number, z: number, color: LedDef['color'], blinkPeriod: number): LedDef => ({ id, roomId, pos: { x, y, z }, color, blinkPeriod });
const leds: LedDef[] = [
  L('sled_long', 'sl2_long', 4.06, 2.4, 25, 'green', 0),
  L('sled_plant', 'sl2_plant', 21.94, 2.6, 8, 'amber', 2.2),
  L('sled_lobby', 'sl2_lobby', 13.94, 2.1, 41, 'red', 0),
];

export const LEVEL_DESCENT: LevelDef = {
  id: 'descent',
  name: 'Station Halcyon — Sublevel 2 (service annex)',
  bounds: { x0: 0, z0: 5, x1: 46, z1: 48 },
  rooms,
  doorways,
  props,
  hidingSpots: [],
  relays: [{ id: 'relay_s2', label: 'Relay (Service Annex)', roomId: 'sl2_relay', pos: { x: 13.55, z: 32.6 }, facingYaw: Math.PI / 2 }],
  lift: { carRoomId: 'sl2_car', lobbyRoomId: 'sl2_lobby', doorwayId: 'sd_lift', panelPos: { x: 3.15, z: 42.2 }, travelTime: 15 },
  playerSpawn: { pos: { x: 42.2, z: 16 }, yaw: Math.PI / 2 },
  hunterSpawns: [{ pos: { x: 23.2, z: 12.5 }, yaw: -Math.PI / 2 }],
  leds,
};

/** Named marks for the script (positions on this level). */
export const DESCENT_MARKS = {
  /** the grille's span along x (z = 14) */
  barsX0: 27.25, barsX1: 36.75, barsZ: 14,
  /** where it stands on the passage side of the bars, pressed to them */
  barsHunterZ: 13.5,
  returnWest: { x: 23.2, z: 12.5 } as Vec2,
  returnEast: { x: 39.2, z: 12.5 } as Vec2,
  plantWait: { x: 13.5, z: 12.4 } as Vec2,
  plantDoorN: { x: 7, z: 13.1 } as Vec2,
  galleryX0: 4, galleryX1: 24, galleryZ0: 14, galleryZ1: 16.6,
  /** where it waits, out of the way, between beats (the Grate Walk, far from the route ahead) */
  farPost: { x: 31, z: 15.6 } as Vec2,
  galleryEastDoor: { x: 24, z: 15.3 } as Vec2,
  longTop: { x: 5.3, z: 17.6 } as Vec2,
  /** beat 5: it waits here, at the end of the gallery behind the player, before it screams */
  longPost: { x: 5.4, z: 15.3 } as Vec2,
  longRelayDoorOut: { x: 5.6, z: 33 } as Vec2,
  longLobbyDoorOut: { x: 5.3, z: 35.9 } as Vec2,
  liftDoorOut: { x: 3.7, z: 44.5 } as Vec2,
} as const;
