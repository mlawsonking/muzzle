/** Browser entry point. URL params: ?seed=N  ?debug=1  ?autostart=1 */
import { renderFatal, renderTouchNotice } from '../ui/fatal';
import { installDebug } from './debug';
import { FatalError, Game } from './game';

const params = new URLSearchParams(location.search);
const seedParam = Number(params.get('seed'));
const seed = Number.isFinite(seedParam) && params.has('seed') ? seedParam >>> 0 : (Math.random() * 2 ** 32) >>> 0;
const debug = params.get('debug') === '1';
const autostart = params.get('autostart') === '1';

const canvas = document.getElementById('game') as HTMLCanvasElement;
const ui = document.getElementById('ui') as HTMLElement;

/** phones/tablets: no fine pointer anywhere */
function touchOnly(): boolean {
  try {
    if (typeof matchMedia !== 'function') return false;
    const fine = matchMedia('(any-pointer: fine)').matches;
    const coarse = matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
    return coarse && !fine;
  } catch { return false; }
}

function boot(): void {
  try {
    const game = new Game(canvas, ui, { seed, debug, autostart });
    if (debug) {
      installDebug(game);
      console.info(`[muzzle] debug hooks installed (seed ${seed})`);
    }
  } catch (e) {
    const f = e instanceof FatalError ? e : new FatalError('MUZZLE could not start', e instanceof Error ? e.message : String(e), e);
    console.error('[muzzle]', f.message, f.cause ?? '');
    (window as unknown as { __muzzleFatal?: { title: string; detail: string } }).__muzzleFatal = { title: f.title, detail: f.detail };
    renderFatal(ui, f.title, f.detail);
  }
}

if (touchOnly() && !autostart) renderTouchNotice(ui, boot);
else boot();
