/** Renderer entry point used by the game. Swap the implementation here. */
import type { CreateRenderer } from '../game/contracts';
import { createMuzzleRenderer } from './renderer';

export const createRenderer: CreateRenderer = createMuzzleRenderer;
