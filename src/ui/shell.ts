/**
 * MUZZLE shell UI: warnings gate, title, settings, briefing, pause, death and win screens, notices, and the HUD.
 * DOM/CSS only. Implements the UI contract in src/game/contracts.ts (plus the optional notify/dispose).
 *
 * The game's Screen ('title' | 'playing' | 'paused' | 'dead' | 'won') maps onto internal views; the gate,
 * settings and briefing are sub-views of the title, and pause has its own settings sub-view.
 */
import './shell.css';
import type { CreateUI, Screen, UI, UINotice } from '../game/contracts';
import { acknowledgeWarnings, loadMeta, warningsAcknowledged } from '../game/meta';
import { storageAvailable } from '../game/persistence';
import type { Settings } from '../game/settings';
import * as sim from '../sim';
import type { SimEvent, World } from '../sim';
import { forgetControl, rangeField, settingsPanel, toggleField } from './controls';
import { fmtTime, focusFirst, h, menuKeys } from './dom';
import { Hud } from './hud';
import { playStereoCheck, playTestShot } from './sound-check';
import { TitleTrace } from './title-trace';

type View = 'gate' | 'title' | 'settings' | 'brief' | 'pause' | 'pause-settings' | 'dead' | 'won' | 'fatal' | null;

const CONTROLS: [string, string][] = [
  ['Move', '<kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd>'],
  ['Look', 'Mouse'],
  ['Run', '<kbd>Shift</kbd> loud'],
  ['Crouch', '<kbd>C</kbd> or <kbd>Ctrl</kbd> quiet'],
  ['Fire', 'Left click'],
  ['Reload', '<kbd>R</kbd>'],
  ['Interact', '<kbd>E</kbd> hold for relays'],
  ['Pause', '<kbd>Esc</kbd>'],
  ['Fullscreen', '<kbd>F</kbd>'],
];

function controlsList(crouchToggle: () => boolean): { el: HTMLElement; refresh(): void } {
  const dl = h('dl', { class: 'keys' });
  const refresh = (): void => {
    dl.innerHTML = '';
    for (const [k, v] of CONTROLS) {
      const dd = h('dd');
      dd.innerHTML = k === 'Crouch' && crouchToggle() ? v.replace(' quiet', ' toggles, quiet') : v;
      dl.append(h('dt', { text: k }), dd);
    }
  };
  refresh();
  return { el: dl, refresh };
}

/** Lines from the hunter AI's optional describeMemory(json) helper; [] if it does not exist (yet) or fails. */
function learnedLines(world: World): string[] {
  try {
    const fn = (sim as unknown as Record<string, unknown>)['describeMemory'];
    if (typeof fn !== 'function') return [];
    const out = (fn as (j: unknown) => unknown)(sim.serializeMemory(world));
    return Array.isArray(out) ? out.filter((s): s is string => typeof s === 'string' && s.trim() !== '').slice(0, 3) : [];
  } catch (e) {
    console.warn('[muzzle] describeMemory failed', e);
    return [];
  }
}

export const createShellUI: CreateUI = (root, initial, handlers): UI => {
  let settings: Settings = { ...initial };
  let screen: Screen = 'title';
  let view: View = null;
  let gateRequired = true;
  let briefedThisLoad = false;
  let delayTimer = 0;
  const storageOk = storageAvailable();
  const ac = new AbortController();

  root.innerHTML = '';
  const hud = new Hud();
  const views = new Map<Exclude<View, null>, HTMLElement>();
  const mkView = (name: Exclude<View, null>, cls: string, ...children: HTMLElement[]): HTMLElement => {
    const el = h('div', { class: `view ${cls}`, 'data-view': name, role: 'dialog', 'aria-modal': 'true' }, ...children);
    views.set(name, el);
    return el;
  };
  const btn = (text: string, onClick: () => void, primary = false): HTMLButtonElement => {
    const b = h('button', { type: 'button', text, 'data-primary': primary || null });
    b.addEventListener('click', onClick);
    return b;
  };
  const menu = (...buttons: HTMLElement[]): HTMLElement => { const m = h('nav', { class: 'menu' }, ...buttons); menuKeys(m); return m; };

  const change = (patch: Partial<Settings>): void => {
    settings = { ...settings, ...patch };
    syncAll();
    handlers.onSettings({ ...settings });
  };
  const testSound = (): void => { if (!handlers.onTestSound?.()) playTestShot(settings.masterVolume); };
  const stereoCheck = (b: HTMLButtonElement, ears?: [HTMLElement, HTMLElement]): void => {
    const label = b.textContent;
    const ok = playStereoCheck(settings.masterVolume, (side) => {
      b.textContent = side === 'left' ? 'Left ear…' : side === 'right' ? 'Right ear…' : label;
      ears?.[0].classList.toggle('on', side === 'left');
      ears?.[1].classList.toggle('on', side === 'right');
    });
    if (!ok) b.textContent = 'Web Audio unavailable';
  };

  // ------------------------------------------------------------ gate
  const gateFlash = toggleField('Reduced flash', 'reducedFlash', change, 'Dims and softens every muzzle flash.');
  const gateVol = rangeField('Volume', 'masterVolume', 0.01, (v) => `${Math.round(v * 100)}%`, change);
  const earL = h('span', { class: 'ear', text: 'LEFT' }), earR = h('span', { class: 'ear', text: 'RIGHT' });
  const lrBtn = h('button', { class: 'small', type: 'button', text: 'Left / right check' });
  lrBtn.addEventListener('click', () => stereoCheck(lrBtn, [earL, earR]));
  const shotBtn = h('button', { class: 'small', type: 'button', text: 'Play gunshot level' });
  shotBtn.addEventListener('click', testSound);
  const gateGo = btn('I understand. Continue', () => {
    if (gateRequired) acknowledgeWarnings();
    setView('title');
  }, true);
  mkView('gate', 'gate', h('div', { class: 'page' },
    h('p', { class: 'kicker', text: 'Before you go down' }),
    h('section', {},
      h('h3', { text: 'Content' }),
      h('p', { text: 'MUZZLE is a horror game. It contains intense horror and sustained dread, sudden loud sounds, gunfire, violence and death, and long stretches of near-total darkness.' })),
    h('section', { class: 'warn' },
      h('h3', { text: 'Photosensitivity' }),
      h('p', { text: 'The game uses bright muzzle flashes in darkness. Flashes are capped below three per second. If bright flashes in a dark room could affect you, turn on Reduced flash.' }),
      gateFlash.el),
    h('section', {},
      h('h3', { text: 'Headphones' }),
      h('p', { text: 'MUZZLE is played by ear. Stereo headphones are strongly recommended: you will need to tell left from right, near from far.' }),
      h('div', { class: 'lr' }, lrBtn, earL, earR)),
    h('section', {},
      h('h3', { text: 'Volume' }),
      h('p', { text: 'Set a safe level now, before the first shot. The test is as loud as your own gunshot, the loudest sound in the game.' }),
      gateVol.el,
      h('div', { class: 'row' }, shotBtn)),
    menu(gateGo)));

  // ------------------------------------------------------------ title
  const trace = new TitleTrace();
  const footLeft = h('span'), footRight = h('span', { text: 'Headphones on.' });
  mkView('title', '', h('div', { class: 'title-wrap' },
    h('h1', { class: 'wordmark', text: 'MUZZLE' }),
    trace.canvas,
    h('p', { class: 'sub', text: 'Station Halcyon  ·  Sublevel 3' }),
    (() => {
      const m = menu(
        btn('Begin', () => { if (!briefedThisLoad) setView('brief'); else handlers.onStart(); }, true),
        btn('Settings', () => setView('settings')),
        btn('Warnings & sound check', () => { gateRequired = false; setView('gate'); }));
      m.classList.add('center');
      return m;
    })()),
    h('div', { class: 'foot' }, footLeft, footRight));

  // ------------------------------------------------------------ settings (from title)
  const titlePanel = settingsPanel(settings, (s) => change(s), {
    context: 'title', onTestSound: testSound, onStereoCheck: (b) => stereoCheck(b), storageOk,
    onForget: () => handlers.onForgetMemory?.(),
  });
  mkView('settings', '', h('div', { class: 'page wide' },
    h('div', { class: 'head' }, h('h2', { text: 'Settings' }), menu(btn('Back', () => setView('title'), true))),
    titlePanel.el));

  // ------------------------------------------------------------ brief (first Begin of a page load)
  const briefKeys = controlsList(() => settings.crouchToggle);
  mkView('brief', 'brief', h('div', { class: 'page' },
    h('p', { class: 'kicker', text: 'Station Halcyon  ·  Sublevel 3' }),
    h('p', { class: 'lead', text: 'The power is out down here. Throw the three relays, call the lift, and get in. The lift takes forty-five seconds to come, and it is loud.' }),
    briefKeys.el,
    menu(btn('Descend', () => { briefedThisLoad = true; handlers.onStart(); }, true), btn('Back', () => setView('title'))),
    h('p', { class: 'hint', style: 'margin-top:18px', text: 'Your mouse will be captured. Esc gives it back and pauses.' })));

  // ------------------------------------------------------------ pause
  const noticeText = h('p');
  const newTab = h('button', { class: 'small', type: 'button', text: 'Open in its own tab' });
  newTab.addEventListener('click', () => { try { window.open(location.href, '_blank', 'noopener'); } catch { /* blocked */ } });
  const notice = h('div', { class: 'notice', role: 'alert', hidden: true }, noticeText, h('div', { class: 'row' }, newTab));
  const resumeBtn = btn('Resume', () => handlers.onResume(), true);
  const pauseKeys = controlsList(() => settings.crouchToggle);
  const pauseMain = h('div', { class: 'page wide' }, h('div', { class: 'pause-grid' },
    h('div', {},
      h('p', { class: 'kicker', text: 'Paused' }),
      notice,
      menu(resumeBtn, btn('Settings', () => setView('pause-settings')), btn('Restart night', () => handlers.onRestart()), btn('Quit to title', () => handlers.onQuit?.()))),
    h('div', {}, h('h3', { text: 'Controls' }), pauseKeys.el)));
  const pausePanel = settingsPanel(settings, (s) => change(s), { context: 'pause', onTestSound: testSound, onStereoCheck: (b) => stereoCheck(b), storageOk });
  const pauseSettings = h('div', { class: 'page wide', hidden: true },
    h('div', { class: 'head' }, h('h2', { text: 'Settings' }), menu(btn('Back', () => setView('pause'), true))),
    pausePanel.el);
  const pause = mkView('pause', 'scrim', pauseMain, pauseSettings);
  views.set('pause-settings', pause);

  // ------------------------------------------------------------ death / win
  const endScreen = (name: 'dead' | 'won', heading: string, again: string): { el: HTMLElement; fill(world: World): void } => {
    const kicker = h('p', { class: 'kicker' });
    const stats = h('dl', { class: 'stats' });
    const learned = h('div', { class: 'learned' });
    const forget = forgetControl(() => handlers.onForgetMemory?.());
    const el = mkView(name, name === 'dead' ? 'scrim' : '', h('div', { class: 'page end' },
      kicker, h('h2', { text: heading }), stats, learned,
      menu(btn(again, () => handlers.onRestart(), true), btn('Quit to title', () => handlers.onQuit?.())),
      forget));
    return {
      el,
      fill(world) {
        const meta = loadMeta();
        kicker.textContent = `Night ${Math.max(1, meta.nightsPlayed)}`;
        const s = world.stats;
        const t = name === 'dead' ? (s.deathTime || world.time) : (s.winTime || world.time);
        const rows: [string, string][] = [
          [name === 'dead' ? 'Time survived' : 'Time', fmtTime(t)],
          ['Relays thrown', `${s.relays} of ${world.relays.length}`],
          ['Shots fired', String(s.shots)],
        ];
        if (name === 'won' && meta.bestTime !== null) rows.push(['Best', fmtTime(meta.bestTime)]);
        stats.replaceChildren(...rows.map(([k, v]) => h('div', {}, h('dt', { text: k }), h('dd', { text: v }))));
        const lines = learnedLines(world);
        learned.replaceChildren(...(lines.length ? [h('h3', { text: 'What it learned tonight' }), ...lines.map((l) => h('p', { text: l }))] : []));
        (forget as HTMLElement & { reset?: () => void }).reset?.();
      },
    };
  };
  const dead = endScreen('dead', 'It heard you.', 'Try again');
  const won = endScreen('won', 'The doors close. The lift climbs.', 'Go down again');

  // ------------------------------------------------------------ fatal (runtime)
  const fatalTitle = h('h2'), fatalDetail = h('p');
  mkView('fatal', 'fatal', h('div', { class: 'page' }, h('p', { class: 'kicker', text: 'MUZZLE' }), fatalTitle, fatalDetail,
    h('div', { style: 'margin-top:30px' }, menu(btn('Reload', () => location.reload(), true)))));

  root.append(hud.el, ...new Set(views.values()));

  // ------------------------------------------------------------ view switching
  const syncAll = (): void => {
    gateFlash.sync(settings); gateVol.sync(settings);
    titlePanel.sync(settings); pausePanel.sync(settings);
    briefKeys.refresh(); pauseKeys.refresh();
  };
  const setView = (v: View, slow: '' | 'slow' | 'slowish' = ''): void => {
    clearTimeout(delayTimer);
    view = v;
    const active = v ? views.get(v) : undefined;
    for (const el of new Set(views.values())) {
      const on = el === active;
      el.classList.toggle('on', on);
      el.classList.remove('slow', 'slowish');
      el.toggleAttribute('inert', false);
    }
    if (v === 'pause' || v === 'pause-settings') { pauseMain.hidden = v !== 'pause'; pauseSettings.hidden = v !== 'pause-settings'; }
    if (v === 'gate') gateGo.textContent = gateRequired ? 'I understand. Continue' : 'Back';
    if (v === 'title') {
      const m = loadMeta();
      footLeft.textContent = !storageOk ? 'This browser is not keeping data for this page.'
        : m.nightsPlayed > 0 ? `${m.nightsPlayed} night${m.nightsPlayed === 1 ? '' : 's'} below  ·  ${m.wins} out` : '';
      trace.start();
    } else trace.stop();
    hud.el.classList.toggle('on', screen === 'playing');
    if (!active) return;
    active.scrollTop = 0;
    if (slow) {
      // fade in after the kill/escape has played; keep it unfocusable until visible
      active.classList.add(slow);
      active.toggleAttribute('inert', true);
      delayTimer = window.setTimeout(() => { active.toggleAttribute('inert', false); focusFirst(active); }, slow === 'slow' ? 2600 : 1500);
    } else {
      const target = v === 'pause-settings' ? pauseSettings : v === 'pause' ? pauseMain : active;
      // the gate is read top to bottom: start on its first control (Reduced flash), not on Continue
      focusFirst(target, v !== 'gate');
    }
  };

  // Esc backs out of sub-views (and stops the automation-mode Esc from resuming the game)
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const back: Partial<Record<Exclude<View, null>, () => void>> = {
      settings: () => setView('title'),
      brief: () => setView('title'),
      'pause-settings': () => setView('pause'),
      gate: () => { if (!gateRequired) setView('title'); },
    };
    const fn = view ? back[view] : undefined;
    if (fn) { e.preventDefault(); fn(); }
  }, { signal: ac.signal });

  const ui: UI & { dispose(): void } = {
    show(s: Screen, world?: World): void {
      screen = s;
      if (s === 'title') { gateRequired = !warningsAcknowledged(); setView(gateRequired ? 'gate' : 'title'); }
      else if (s === 'playing') setView(null);
      else if (s === 'paused') { notice.hidden = true; resumeBtn.textContent = 'Resume'; resumeBtn.disabled = false; setView('pause'); }
      else if (s === 'dead') { if (world) dead.fill(world); setView('dead', 'slow'); }
      else if (s === 'won') { if (world) won.fill(world); setView('won', 'slowish'); }
    },
    update(world: World, events: readonly SimEvent[]): void {
      if (screen === 'playing') hud.update(world, events);
    },
    setSettings(s: Settings): void { settings = { ...s }; syncAll(); },
    notify(n: UINotice): void {
      if (n.kind === 'fatal') {
        fatalTitle.textContent = n.title; fatalDetail.textContent = n.detail;
        hud.el.classList.remove('on');
        setView('fatal');
        return;
      }
      if (n.kind !== 'lock-failed' || screen !== 'paused') return;
      notice.hidden = false;
      newTab.hidden = n.reason !== 'unsupported';
      resumeBtn.disabled = false;
      if (n.reason === 'cooldown') {
        noticeText.textContent = 'One moment. The browser waits a second before it gives the mouse back.';
        resumeBtn.textContent = 'Click to capture';
      } else if (n.reason === 'unsupported') {
        noticeText.textContent = 'This page cannot capture the mouse here, so you cannot look around. If MUZZLE is embedded in another page, open it in its own tab.';
        resumeBtn.textContent = 'Try again';
      } else {
        noticeText.textContent = 'The browser did not hand over the mouse. Click below to capture it.';
        resumeBtn.textContent = 'Click to capture';
      }
      if (view === 'pause') resumeBtn.focus({ preventScroll: true });
    },
    dispose(): void { ac.abort(); trace.stop(); clearTimeout(delayTimer); root.innerHTML = ''; },
  };
  syncAll();
  return ui;
};
