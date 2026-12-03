/** Renderer entry point used by the game. Swap the implementation here. */
import type { CreateRenderer } from '../game/contracts';
import { createGreyboxRenderer } from './greybox';

export const createRenderer: CreateRenderer = createGreyboxRenderer;
