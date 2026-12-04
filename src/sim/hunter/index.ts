/**
 * Hunter wiring. The brain is injectable: createWorld({ brain }) accepts a HunterBrain
 * instance or a factory. `defaultBrainFactory` is what the game uses when none is given;
 * the hunter-AI engineer swaps it to their brain here.
 */
import { HUNTER_HEIGHT, HUNTER_RADIUS } from '../constants';
import type { HunterBrain, HunterState, SpawnDef } from '../types';
import { AuditorBrain } from './auditor';
import { StubBrain } from './stub';

export type BrainFactory = (hunterId: string) => HunterBrain;

/** The real brain. `new StubBrain()` stays available for tests / comparison. */
export const defaultBrainFactory: BrainFactory = () => new AuditorBrain();

export function createHunterState(id: string, spawn: SpawnDef, roomId: string | null): HunterState {
  return {
    id, kind: 'auditor',
    pos: { ...spawn.pos }, prevPos: { ...spawn.pos },
    facing: spawn.yaw, prevFacing: spawn.yaw,
    vel: { x: 0, z: 0 },
    mode: 'dormant', gaitPhase: 0, alert: 0, targetPos: null,
    radius: HUNTER_RADIUS, height: HUNTER_HEIGHT, roomId, modeTime: 0,
    desiredVel: { x: 0, z: 0 }, faceTarget: null, strideAccum: 0,
    headYaw: spawn.yaw, posture: 'upright', staggerDir: null, moveSpeed: 0, stepDb: 0,
  };
}

export { StubBrain, AuditorBrain };
export { AUDITOR_SPEED, AUDITOR_MAX_SPEED, CHARGE_WINDUP, CHARGE_GUNSHOT_RANGE, ISOLATION_WINDOW, CHAIN_STAGGER_MIN, COMMIT_HITS, ATTACK_WINDUP_QUIET, ATTACK_WINDUP, CAMP_RADIUS, CAMP_LIMIT, STEP_DB,
  OPENING_GRACE, CHARGE_LONE_RANGE, FAR_SHOT_PATH, INCIDENTAL_TOUCH, BRUSH_TIME } from './auditor';
export { describeMemory, parseMemory, MEMORY_VERSION, STAGGER_FLOOR, STAGGER_FRESH, classifyCadence, competence, effectiveMemory, learnWeight, nightScore, type MemoryData, type CadenceClass } from './memory';
