/**
 * Bot contract.
 *
 * FAIRNESS RULE: a bot only receives a BotObservation, never the World. It may know what a
 * human player could plausibly know:
 *  - the level layout (the Level object: rooms, doorways, props, relays, lift, nav grids)
 *  - its own state (position, facing, ammo, stamina, interact prompt)
 *  - the objective/HUD state (relays thrown, lift phase)
 *  - sounds made by others, as heard at its own head via propagate() (apparent position,
 *    loudness, directness) — never the true emitter position unless heard directly
 *  - door states within arm's reach (NEARBY_DOOR_RANGE)
 *  - hunters lit by the muzzle flash of its OWN shot, on the tick it fires (in line of sight,
 *    within FLASH_REVEAL_RANGE, inside a 120° cone)
 */
import type { Input, InteractState, Level, LiftPhase, MoveMode, PerceivedSound, Vec2 } from '../sim';

export const NEARBY_DOOR_RANGE = 2.5;
export const FLASH_REVEAL_RANGE = 18;

export interface BotObservation {
  tick: number;
  time: number;
  dt: number;
  level: Level;
  self: {
    pos: Vec2; yaw: number; pitch: number; eyeHeight: number; vel: Vec2; mode: MoveMode;
    stamina: number; crouching: boolean; roomId: string | null;
    mag: number; magSize: number; reloading: boolean; canFire: boolean;
    interact: InteractState;
  };
  objective: { relaysThrown: string[]; relaysTotal: number; lift: LiftPhase };
  /** sounds made this tick by anything other than the player, as perceived by the player */
  heard: PerceivedSound[];
  nearbyDoors: { doorwayId: string; index: number; open: boolean; locked: boolean; mid: Vec2 }[];
  /** non-null only on a tick where the bot fired: hunters revealed by the flash */
  flash: { hunters: { pos: Vec2; distance: number }[] } | null;
  /** the Descent only: what is on the player's screen (the teaching line) and where they are in it; absent on nights */
  tutorial?: { beat: number; line: string | null; fail: string | null } | null;
}

export interface Bot {
  readonly name: string;
  act(obs: BotObservation): Input;
  /** optional: what the bot is doing right now (recorded at death, e.g. 'hiding', 'freeze') */
  state?(): string;
}
