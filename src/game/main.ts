/** Browser entry point. URL params: ?seed=N  ?debug=1  ?autostart=1  (debug only: ?bot=<name> drives the game with a src/bot bot, ?paused=1 starts with stepPaused) */
import { renderFatal, renderTouchNotice } from '../ui/fatal';
import { installDebug } from './debug';
import { FatalError, Game, type GameOptions } from './game';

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

async function boot(): Promise<void> {
  try {
    // bot driving exists only behind ?debug=1 (dynamic import: not even fetched otherwise)
    let botDriver: GameOptions['botDriver'];
    const botName = debug ? params.get('bot') : null;
    if (botName) {
      const { makeBot, observe } = await import('../bot');
      makeBot(botName, seed); // throws early on an unknown name
      botDriver = () => {
        const bot = makeBot(botName, seed);
        return (world, events) => bot.act(observe(world, events));
      };
    }
    const game = new Game(canvas, ui, { seed, debug, autostart, ...(botDriver ? { botDriver } : {}) });
    if (debug && params.get('paused') === '1') game.stepPaused = true;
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

if (touchOnly() && !autostart) renderTouchNotice(ui, () => void boot());
else void boot();
