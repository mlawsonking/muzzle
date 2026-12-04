/** Fixed simulation rate. One world step advances exactly DT seconds. */
export const TICK_RATE = 60;
export const DT = 1 / TICK_RATE;

// ---- player
export const PLAYER_RADIUS = 0.3;
export const WALK_SPEED = 1.6;
export const RUN_SPEED = 4.2;
export const CROUCH_SPEED = 0.8;
/** m/s^2 toward target velocity */
export const PLAYER_ACCEL = 14;
export const EYE_HEIGHT_STAND = 1.62;
export const EYE_HEIGHT_CROUCH = 1.05;
/** metres per footstep */
export const STRIDE_WALK = 0.75;
export const STRIDE_RUN = 1.15;
export const STRIDE_CROUCH = 0.55;
/** stamina drain/regain per second; run is unavailable below STAMINA_MIN_TO_RUN */
export const STAMINA_DRAIN = 1 / 9;
export const STAMINA_REGEN = 1 / 6;
export const STAMINA_MIN_TO_RUN = 0.15;
export const PITCH_LIMIT = 1.45;

// ---- interaction
export const INTERACT_RANGE = 1.6;
/** cos of max angle between facing and the interactable */
export const INTERACT_COS = 0.34;
export const RELAY_HOLD_TIME = 2.0;
export const DOOR_SWING_TIME = 0.6;
export const DOORWAY_HEIGHT = 2.2;

// ---- weapons
/**
 * PHOTOSENSITIVITY SAFETY CAP. Every shot produces a full-screen flash in total darkness.
 * This value MUST NEVER EXCEED 3 shots per second (WCAG 2.3.1 general flash threshold).
 * All weapons are clamped to it in the sim regardless of their own stats.
 */
export const MAX_SHOTS_PER_SECOND = 2.5;

// ---- hunter
export const HUNTER_RADIUS = 0.45;
export const HUNTER_HEIGHT = 2.4;
export const HUNTER_ACCEL = 10;
export const HUNTER_STRIDE = 1.3;
/** touch sense: brains learn the player's distance when closer than this */
export const TOUCH_RANGE = 0.9;
/** a crouched player is low and small: the hunter's legs brush it only closer than this (bodies block at 0.75) */
export const TOUCH_RANGE_CROUCH = 0.8;
/** ctx.strike() kills only if the player is within this distance (centre to centre) */
export const STRIKE_REACH = 1.1;
/** hunter turn rate rad/s */
export const HUNTER_TURN_RATE = 6;

// ---- sound
/** below this perceived dB a sound is inaudible (hunter and bots use it) */
export const HEARING_THRESHOLD_DB = 25;
/** dB lost per metre of path (air + diffuse loss), on top of 20*log10(distance) */
export const AIR_LOSS_DB_PER_M = 0.08;
/** dB lost per open portal (doorway/open door) crossed on an indirect path */
export const PORTAL_LOSS_DB = 3;
/** dB lost per closed door crossed */
export const CLOSED_DOOR_LOSS_DB = 20;
/** path-selection metres added per dB of portal loss (cost = length + this * dB) */
export const DB_TO_METRES = 2;
/** dB lost by a sound born in a room with damping 1, on indirect paths */
export const DAMPING_LOSS_DB = 10;
