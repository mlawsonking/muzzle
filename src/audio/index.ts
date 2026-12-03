/** Audio entry point used by the game. Swap the implementation here. */
import type { CreateAudio } from '../game/contracts';
import { createClickAudio } from './clicks';

export const createAudio: CreateAudio = createClickAudio;
