/** Browser entry point. URL params: ?seed=N  ?debug=1  ?autostart=1 */
import { installDebug } from './debug';
import { Game } from './game';

const params = new URLSearchParams(location.search);
const seedParam = Number(params.get('seed'));
const seed = Number.isFinite(seedParam) && params.has('seed') ? seedParam >>> 0 : (Math.random() * 2 ** 32) >>> 0;
const debug = params.get('debug') === '1';
const autostart = params.get('autostart') === '1';

const canvas = document.getElementById('game') as HTMLCanvasElement;
const ui = document.getElementById('ui') as HTMLElement;
const game = new Game(canvas, ui, { seed, debug, autostart });
if (debug) {
  installDebug(game);
  console.info(`[muzzle] debug hooks installed (seed ${seed})`);
}
