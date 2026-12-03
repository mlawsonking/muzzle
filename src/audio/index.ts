/** Audio entry point used by the game. Swap the implementation here. */
import type { CreateAudio } from '../game/contracts';
import { createMuzzleAudio } from './engine';

export const createAudio: CreateAudio = () => createMuzzleAudio();
export { createMuzzleAudio };
export type { MuzzleAudio, AudioDebugInfo, MuzzleAudioOptions } from './engine';
