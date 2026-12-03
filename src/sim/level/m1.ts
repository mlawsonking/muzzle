/**
 * M1: "Station Halcyon, Sublevel 3" — the single authored floor for milestone 1.
 * This is the ONE source of truth: collision, navigation, sound graph and all
 * rendered geometry are derived from it (see level.ts). Edit here, run `npm run map`.
 *
 * Plan coordinates: +X east, +Z south, metres. Rooms touch along shared edges;
 * doorways sit on those shared edges. Gaps between rooms are solid rock/concrete.
 */
import type { Acoustics, DoorwayDef, HidingSpotDef, LedDef, LevelDef, PropDef, PropKind, RoomDef, RoomKind } from '../types';

const ac = (volume: Acoustics['volume'], reverb: number, floor: Acoustics['floor'], damping = 0): Acoustics =>
  ({ volume, reverb, floor, damping });

const R = (id: string, name: string, kind: RoomKind, x0: number, z0: number, x1: number, z1: number, ceiling: number, acoustics: Acoustics): RoomDef =>
  ({ id, name, kind, rect: { x0, z0, x1, z1 }, ceiling, acoustics });

const rooms: RoomDef[] = [
  R('lift_car', 'Lift Car', 'lift', 0, 26, 3, 29, 2.6, ac('tiny', 0.2, 'grate')),
  R('lobby', 'Lift Lobby', 'lobby', 3, 22, 11, 33, 3.2, ac('medium', 0.5, 'concrete')),
  R('checkpoint', 'Security Checkpoint', 'office', 3, 12, 11, 22, 3.0, ac('medium', 0.4, 'tile')),
  R('stairwell', 'Stairwell B (collapsed)', 'stairwell', 3, 33, 9, 39, 8.0, ac('medium', 0.8, 'concrete')),
  R('north_corridor', 'North Corridor', 'corridor', 3, 9, 46, 12, 2.8, ac('large', 0.6, 'concrete')),
  R('records', 'Records Office', 'office', 11, 12, 18, 19, 2.8, ac('small', 0.3, 'tile')),
  R('mess', 'Mess Hall', 'mess', 11, 19, 23, 26, 3.0, ac('medium', 0.5, 'tile')),
  R('galley', 'Galley', 'galley', 23, 19, 29, 26, 2.8, ac('small', 0.45, 'tile')),
  R('cold_store', 'Cold Store', 'closet', 29, 19, 33, 26, 2.6, ac('small', 0.3, 'tile', 0.2)),
  R('dormitory', 'Dormitory', 'dormitory', 18, 12, 33, 19, 2.8, ac('medium', 0.3, 'concrete')),
  R('server', 'Server Room', 'server', 33, 12, 43, 22, 3.0, ac('medium', 0.35, 'tile')),
  R('cable_vault', 'Cable Vault', 'utility', 33, 22, 43, 26, 2.6, ac('small', 0.4, 'concrete')),
  R('control', 'Control Room', 'control', 43, 12, 52, 22, 3.0, ac('medium', 0.4, 'tile')),
  R('observation', 'Observation Gallery', 'control', 43, 22, 52, 26, 2.8, ac('small', 0.45, 'tile')),
  R('acoustics_lab', 'Acoustics Lab', 'lab', 8, 2, 20, 9, 3.2, ac('medium', 0.35, 'tile')),
  R('hydrophone_lab', 'Hydrophone Lab', 'lab', 20, 2, 32, 9, 3.2, ac('medium', 0.55, 'tile')),
  R('radio', 'Radio Room', 'office', 34, 2, 46, 9, 2.8, ac('medium', 0.35, 'concrete')),
  R('ventilation', 'Ventilation Plant', 'utility', 46, 2, 58, 12, 4.0, ac('large', 0.65, 'grate')),
  R('machine_hall', 'Machine Hall', 'machine-hall', 52, 12, 70, 26, 6.0, ac('huge', 0.85, 'grate')),
  R('spine', 'The Spine', 'corridor', 11, 26, 56, 29, 3.0, ac('large', 0.7, 'concrete')),
  R('coolant', 'Coolant Plant', 'utility', 56, 26, 70, 40, 4.5, ac('large', 0.7, 'concrete')),
  R('antechamber', 'Chamber Antechamber', 'utility', 29, 29, 35, 36, 2.6, ac('small', 0.25, 'tile')),
  R('anechoic', 'Anechoic Chamber', 'anechoic', 26, 36, 38, 46, 5.0, ac('large', 0.0, 'grate', 1)),
  R('instrument_store', 'Instrument Store', 'storage', 35, 29, 44, 36, 3.0, ac('small', 0.35, 'concrete')),
  R('pump_control', 'Pump Control', 'utility', 44, 29, 56, 40, 3.5, ac('medium', 0.55, 'concrete')),
  R('flooded_hall', 'Flooded Pump Hall', 'flooded', 44, 40, 62, 54, 3.5, ac('large', 0.8, 'water')),
  R('lockers', 'Locker Room', 'lockers', 11, 29, 19, 38, 2.8, ac('small', 0.45, 'tile')),
  R('infirmary', 'Infirmary', 'medical', 19, 29, 26, 38, 2.8, ac('small', 0.35, 'tile')),
  R('supply', 'Supply Depot', 'storage', 9, 38, 26, 46, 4.0, ac('medium', 0.5, 'concrete')),
  R('lower_corridor', 'Drainage Walk', 'corridor', 9, 46, 44, 48.5, 2.6, ac('large', 0.6, 'grate')),
];

type DoorOpt = DoorwayDef['door'];
const closed: DoorOpt = { initiallyOpen: false };
const open: DoorOpt = { initiallyOpen: true };
const heavy: DoorOpt = { initiallyOpen: false, heavy: true };
const D = (id: string, a: string, b: string, normalAxis: 'x' | 'z', x: number, z: number, width: number, door?: DoorOpt): DoorwayDef =>
  door ? { id, a, b, normalAxis, at: { x, z }, width, door } : { id, a, b, normalAxis, at: { x, z }, width };

const doorways: DoorwayDef[] = [
  D('d_lift', 'lobby', 'lift_car', 'x', 3, 27.5, 2.0, { initiallyOpen: false, locked: true, heavy: true }),
  D('d_lobby_spine', 'lobby', 'spine', 'x', 11, 27.5, 2.4),
  D('d_lobby_checkpoint', 'lobby', 'checkpoint', 'z', 7, 22, 1.6, open),
  D('d_lobby_stair', 'lobby', 'stairwell', 'z', 6, 33, 1.4, closed),
  D('d_lobby_lockers', 'lobby', 'lockers', 'x', 11, 31, 1.4, closed),
  D('d_checkpoint_ncorr', 'checkpoint', 'north_corridor', 'z', 7, 12, 1.6, open),
  D('d_checkpoint_records', 'checkpoint', 'records', 'x', 11, 16, 1.4, closed),
  D('d_ncorr_records', 'north_corridor', 'records', 'z', 15, 12, 1.4),
  D('d_records_mess', 'records', 'mess', 'z', 15, 19, 1.4),
  D('d_records_dorm', 'records', 'dormitory', 'x', 18, 15.5, 1.4),
  D('d_mess_spine', 'mess', 'spine', 'z', 17, 26, 2.4),
  D('d_mess_galley', 'mess', 'galley', 'x', 23, 22.5, 1.4, open),
  D('d_galley_spine', 'galley', 'spine', 'z', 26, 26, 1.4, closed),
  D('d_galley_cold', 'galley', 'cold_store', 'x', 29, 23, 1.2, closed),
  D('d_galley_dorm', 'galley', 'dormitory', 'z', 26, 19, 1.4),
  D('d_ncorr_dorm', 'north_corridor', 'dormitory', 'z', 25, 12, 1.4, closed),
  D('d_ncorr_server', 'north_corridor', 'server', 'z', 38, 12, 1.6, closed),
  D('d_dorm_server', 'dormitory', 'server', 'x', 33, 15.5, 1.4, closed),
  D('d_server_vault', 'server', 'cable_vault', 'z', 38, 22, 1.6),
  D('d_vault_spine', 'cable_vault', 'spine', 'z', 36, 26, 1.4, closed),
  D('d_server_control', 'server', 'control', 'x', 43, 17, 1.4, closed),
  D('d_ncorr_control', 'north_corridor', 'control', 'z', 44.5, 12, 1.4, open),
  D('d_control_obs', 'control', 'observation', 'z', 47.5, 22, 1.6),
  D('d_obs_spine', 'observation', 'spine', 'z', 47.5, 26, 2.4),
  D('d_vault_obs', 'cable_vault', 'observation', 'x', 43, 24, 1.4, closed),
  D('d_control_hall', 'control', 'machine_hall', 'x', 52, 17, 1.6, heavy),
  D('d_ncorr_vent', 'north_corridor', 'ventilation', 'x', 46, 10.5, 1.6, closed),
  D('d_radio_vent', 'radio', 'ventilation', 'x', 46, 5, 1.4),
  D('d_ncorr_radio', 'north_corridor', 'radio', 'z', 40, 9, 1.4, closed),
  D('d_ncorr_acoustics', 'north_corridor', 'acoustics_lab', 'z', 14, 9, 1.4, closed),
  D('d_ncorr_hydro', 'north_corridor', 'hydrophone_lab', 'z', 26, 9, 1.4),
  D('d_acoustics_hydro', 'acoustics_lab', 'hydrophone_lab', 'x', 20, 5.5, 1.4, closed),
  D('d_vent_hall', 'ventilation', 'machine_hall', 'z', 55, 12, 1.6),
  D('d_spine_hall', 'spine', 'machine_hall', 'z', 54, 26, 2.4),
  D('d_spine_coolant', 'spine', 'coolant', 'x', 56, 27.5, 2.4, open),
  D('d_hall_coolant', 'machine_hall', 'coolant', 'z', 63, 26, 2.0),
  D('d_spine_ante', 'spine', 'antechamber', 'z', 32, 29, 1.4, closed),
  D('d_ante_anechoic', 'antechamber', 'anechoic', 'z', 32, 36, 1.4, heavy),
  D('d_ante_instr', 'antechamber', 'instrument_store', 'x', 35, 32.5, 1.4),
  D('d_spine_instr', 'spine', 'instrument_store', 'z', 40, 29, 1.4, closed),
  D('d_instr_pump', 'instrument_store', 'pump_control', 'x', 44, 33, 1.4, closed),
  D('d_spine_pump', 'spine', 'pump_control', 'z', 50, 29, 1.6),
  D('d_pump_coolant', 'pump_control', 'coolant', 'x', 56, 34, 1.4, closed),
  D('d_pump_flood', 'pump_control', 'flooded_hall', 'z', 50, 40, 1.6, open),
  D('d_coolant_flood', 'coolant', 'flooded_hall', 'z', 59, 40, 1.4),
  D('d_spine_lockers', 'spine', 'lockers', 'z', 15, 29, 1.4, closed),
  D('d_spine_infirmary', 'spine', 'infirmary', 'z', 22.5, 29, 1.4, closed),
  D('d_lockers_infirmary', 'lockers', 'infirmary', 'x', 19, 34, 1.4),
  D('d_lockers_supply', 'lockers', 'supply', 'z', 15, 38, 1.4),
  D('d_infirmary_supply', 'infirmary', 'supply', 'z', 22.5, 38, 1.4, closed),
  D('d_supply_lower', 'supply', 'lower_corridor', 'z', 18, 46, 1.6),
  D('d_anechoic_lower', 'anechoic', 'lower_corridor', 'z', 32, 46, 1.4, heavy),
  D('d_lower_flood', 'lower_corridor', 'flooded_hall', 'x', 44, 47.25, 1.6),
];

let propN = 0;
const P = (roomId: string, kind: PropKind, x0: number, z0: number, x1: number, z1: number, height: number): PropDef =>
  ({ id: `p${propN++}_${kind}`, kind, roomId, rect: { x0, z0, x1, z1 }, height });
const pillar = (roomId: string, cx: number, cz: number): PropDef => P(roomId, 'pillar', cx - 0.4, cz - 0.4, cx + 0.4, cz + 0.4, 6);

const props: PropDef[] = [
  P('lobby', 'desk', 8.5, 23, 10.3, 24, 1.0),
  P('checkpoint', 'desk', 4, 15, 5, 18, 0.9),
  P('checkpoint', 'shelf', 3.2, 19, 3.8, 21.5, 2.0),
  P('stairwell', 'crate', 4, 37, 8.6, 39, 1.8), // collapsed stairs
  P('stairwell', 'crate', 6.5, 35.3, 8, 36.4, 1.0),
  P('records', 'shelf', 11.2, 12.4, 11.8, 14.6, 2.1),
  P('records', 'shelf', 17.4, 16.8, 18, 18.8, 2.1),
  P('records', 'desk', 12.5, 17, 14, 18.2, 0.8),
  P('mess', 'desk', 13, 21, 15.5, 22.2, 0.8),
  P('mess', 'desk', 17.5, 21, 20, 22.2, 0.8),
  P('mess', 'desk', 13, 23.4, 15.2, 24.4, 0.8),
  P('galley', 'shelf', 23.2, 19.2, 25, 19.8, 1.9),
  P('galley', 'desk', 27.6, 19.5, 28.8, 21.8, 0.95),
  P('cold_store', 'shelf', 32.4, 19.5, 33, 25.5, 2.0),
  P('dormitory', 'shelf', 19, 12.2, 21, 13.2, 1.8),
  P('dormitory', 'shelf', 21.6, 12.2, 23.6, 13.2, 1.8),
  P('dormitory', 'shelf', 27, 12.2, 29, 13.2, 1.8),
  P('dormitory', 'shelf', 29.6, 12.2, 31.6, 13.2, 1.8),
  P('dormitory', 'shelf', 19, 17.8, 21, 18.8, 1.8),
  P('dormitory', 'shelf', 21.6, 17.8, 23.6, 18.8, 1.8),
  P('dormitory', 'shelf', 28, 17.8, 30, 18.8, 1.8),
  P('dormitory', 'shelf', 30.6, 17.8, 32.6, 18.8, 1.8),
  P('server', 'shelf', 34.5, 13.5, 36.5, 14.3, 2.1),
  P('server', 'shelf', 34.5, 18.5, 36.5, 19.3, 2.1),
  P('server', 'shelf', 39.5, 13.5, 41.5, 14.3, 2.1),
  P('server', 'shelf', 39.5, 19.5, 41.5, 20.3, 2.1),
  P('cable_vault', 'crate', 33.3, 22.3, 34.8, 23.5, 1.2),
  P('cable_vault', 'crate', 39, 25, 40.5, 25.8, 1.0),
  P('control', 'desk', 46.5, 12.3, 51.5, 13.3, 1.0),
  P('control', 'desk', 46, 16, 49, 17.2, 1.0),
  P('observation', 'desk', 50, 22.4, 51.6, 23.4, 0.9),
  P('acoustics_lab', 'desk', 9, 3, 12, 4, 0.9),
  P('acoustics_lab', 'desk', 15, 3, 18, 4, 0.9),
  P('acoustics_lab', 'tank', 10, 6, 11.5, 7.5, 1.2),
  P('hydrophone_lab', 'tank', 22, 3, 25, 6, 1.5),
  P('hydrophone_lab', 'tank', 27, 4, 29, 5.5, 1.5),
  P('radio', 'desk', 35, 2.3, 38, 3.3, 0.9),
  P('radio', 'shelf', 42, 2.2, 45.5, 2.8, 2.0),
  P('radio', 'crate', 35, 7.5, 36.5, 8.7, 1.0),
  P('ventilation', 'tank', 49, 4, 52, 7, 3.0),
  P('ventilation', 'tank', 54, 3, 57, 6, 3.0),
  pillar('machine_hall', 56, 16), pillar('machine_hall', 61, 16), pillar('machine_hall', 66, 16),
  pillar('machine_hall', 56, 21), pillar('machine_hall', 61, 21), pillar('machine_hall', 66, 21),
  P('machine_hall', 'tank', 57.5, 17.5, 59.5, 19.5, 4.0),
  P('machine_hall', 'tank', 62.5, 17.5, 64.5, 19.5, 4.0),
  P('machine_hall', 'tank', 67, 22.5, 69.5, 25, 3.0),
  P('coolant', 'tank', 59, 30, 62, 33, 3.5),
  P('coolant', 'tank', 64, 30, 67, 33, 3.5),
  P('coolant', 'tank', 64, 35, 67, 38, 3.5),
  P('anechoic', 'desk', 30, 40, 31, 41, 1.0),
  P('instrument_store', 'shelf', 36, 34.8, 39, 35.6, 2.0),
  P('instrument_store', 'shelf', 40.5, 34.8, 43.5, 35.6, 2.0),
  P('instrument_store', 'crate', 41, 30, 42.5, 31.2, 1.1),
  P('pump_control', 'tank', 46, 35, 48, 37, 1.8),
  P('pump_control', 'tank', 52, 31, 54, 33, 1.8),
  pillar('flooded_hall', 49.4, 45.4), pillar('flooded_hall', 55.4, 45.4),
  pillar('flooded_hall', 49.4, 50.4), pillar('flooded_hall', 55.4, 50.4),
  P('flooded_hall', 'tank', 58, 47, 61, 51, 2.5),
  P('lockers', 'locker', 11.2, 33, 11.8, 37.5, 2.0),
  P('lockers', 'locker', 18.4, 29.5, 19, 32.5, 2.0),
  P('lockers', 'locker', 13, 33, 17, 33.6, 2.0),
  P('infirmary', 'desk', 24, 30, 25.8, 32, 0.7),
  P('infirmary', 'desk', 24, 34, 25.8, 36, 0.7),
  P('infirmary', 'shelf', 19.2, 36, 19.8, 37.8, 1.9),
  P('supply', 'shelf', 10, 40.5, 14, 41.3, 2.6),
  P('supply', 'shelf', 10, 43.5, 14, 44.3, 2.6),
  P('supply', 'shelf', 19.5, 40.5, 24.5, 41.3, 2.6),
  P('supply', 'shelf', 19.5, 43.5, 24.5, 44.3, 2.6),
  P('supply', 'crate', 16, 42, 17.2, 43.2, 1.2),
];

const H = (id: string, roomId: string, x: number, z: number, kind: HidingSpotDef['kind']): HidingSpotDef => ({ id, roomId, pos: { x, z }, kind });
const hidingSpots: HidingSpotDef[] = [
  H('h_stair', 'stairwell', 3.7, 34, 'alcove'),
  H('h_mess_table', 'mess', 14.2, 21.6, 'under-desk'),
  H('h_cold', 'cold_store', 31.6, 25.3, 'alcove'),
  H('h_dorm_bunk', 'dormitory', 20, 13.7, 'under-desk'),
  H('h_control_desk', 'control', 48, 13.8, 'under-desk'),
  H('h_vent_tank', 'ventilation', 52.7, 5.5, 'behind-tank'),
  H('h_hall_tank', 'machine_hall', 60.2, 18.5, 'behind-tank'),
  H('h_lockers_a', 'lockers', 12.1, 35, 'locker'),
  H('h_lockers_b', 'lockers', 18.1, 31, 'locker'),
  H('h_coolant_tank', 'coolant', 63.4, 31.5, 'behind-tank'),
  H('h_supply_shelf', 'supply', 12, 42.4, 'alcove'),
];

const L = (id: string, roomId: string, x: number, y: number, z: number, color: LedDef['color'], blinkPeriod: number): LedDef => ({ id, roomId, pos: { x, y, z }, color, blinkPeriod });
const leds: LedDef[] = [
  L('led_lift_panel', 'lobby', 3.06, 1.45, 25.2, 'red', 0),
  L('led_spine_mid', 'spine', 33.5, 2.6, 26.06, 'green', 0),
  L('led_spine_east', 'spine', 55.94, 2.4, 28.2, 'amber', 2.0),
  L('led_server', 'server', 36.6, 1.8, 13.9, 'green', 0.7),
  L('led_control', 'control', 49, 1.1, 12.4, 'blue', 0),
  L('led_hall', 'machine_hall', 58.5, 4.05, 18.5, 'red', 1.5),
  L('led_ante', 'antechamber', 32, 2.3, 29.06, 'red', 0),
  L('led_flood', 'flooded_hall', 44.06, 2.2, 42, 'amber', 3.0),
  L('led_ncorr', 'north_corridor', 7, 2.4, 9.06, 'green', 0),
  L('led_radio', 'radio', 36, 1.0, 2.35, 'amber', 0.9),
  L('led_lockers', 'lockers', 15, 2.6, 29.06, 'green', 0),
];

export const LEVEL_M1: LevelDef = {
  id: 'm1',
  name: 'Station Halcyon — Sublevel 3',
  bounds: { x0: 0, z0: 0, x1: 70, z1: 55 },
  rooms,
  doorways,
  props,
  hidingSpots,
  relays: [
    { id: 'relay_north', label: 'Relay A (Hydrophone Lab)', roomId: 'hydrophone_lab', pos: { x: 31.55, z: 3.6 }, facingYaw: Math.PI / 2 },
    { id: 'relay_east', label: 'Relay B (Machine Hall)', roomId: 'machine_hall', pos: { x: 69.55, z: 14.5 }, facingYaw: Math.PI / 2 },
    { id: 'relay_south', label: 'Relay C (Flooded Pump Hall)', roomId: 'flooded_hall', pos: { x: 52, z: 53.55 }, facingYaw: 0 },
  ],
  lift: { carRoomId: 'lift_car', lobbyRoomId: 'lobby', doorwayId: 'd_lift', panelPos: { x: 3.15, z: 25.2 }, travelTime: 45 },
  playerSpawn: { pos: { x: 6, z: 27.5 }, yaw: -Math.PI / 2 },
  hunterSpawns: [{ pos: { x: 68.5, z: 36 }, yaw: Math.PI / 2 }],
  leds,
};
