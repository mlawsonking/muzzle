/**
 * Hunter wiring. The brain is injectable: createWorld({ brain }) accepts a HunterBrain
 * instance or a factory. `defaultBrainFactory` is what the game uses when none is given;
 * the hunter-AI engineer swaps it to their brain here.
 */
import { HUNTER_HEIGHT, HUNTER_RADIUS } from '../constants';
import type { HunterBrain, HunterState, SpawnDef } from '../types';
import { StubBrain } from './stub';

export type BrainFactory = (hunterId: string) => HunterBrain;

export const defaultBrainFactory: BrainFactory = () => new StubBrain();

export function createHunterState(id: string, spawn: SpawnDef, roomId: string | null): HunterState {
  return {
    id, kind: 'auditor',
    pos: { ...spawn.pos }, prevPos: { ...spawn.pos },
    facing: spawn.yaw, prevFacing: spawn.yaw,
    vel: { x: 0, z: 0 },
    mode: 'dormant', gaitPhase: 0, alert: 0, targetPos: null,
    radius: HUNTER_RADIUS, height: HUNTER_HEIGHT, roomId, modeTime: 0,
    desiredVel: { x: 0, z: 0 }, faceTarget: null, strideAccum: 0,
  };
}

export { StubBrain };
