/**
 * PROVISIONAL DOM UI: title (Start + settings), pause, HUD, death and win screens.
 * The UI engineer replaces this; keep the UI contract in src/game/contracts.ts.
 */
import './ui.css';
import type { CreateUI, Screen, UI } from '../game/contracts';
import type { Settings } from '../game/settings';
import type { SimEvent, World } from '../sim';

const html = (s: string): HTMLElement => { const t = document.createElement('template'); t.innerHTML = s.trim(); return t.content.firstElementChild as HTMLElement; };
const fmt = (t: number): string => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

export const createDomUI: CreateUI = (root, initial, handlers): UI => {
  let settings = { ...initial };
  root.innerHTML = '';
  const title = html(`<div class="screen" data-s="title">
    <h1>MUZZLE</h1>
    <p>Total darkness. Your muzzle flash is the only light, and every shot tells it where you are.<br>Throw the three relays. Call the lift. Get out.</p>
    <p>WASD move · Shift run · C crouch · Mouse aim · LMB fire · R reload · E interact · Esc pause<br>Headphones strongly recommended.</p>
    <div class="settings">
      <label for="s-vol">Volume</label><input id="s-vol" type="range" min="0" max="1" step="0.05">
      <label for="s-sens">Mouse sensitivity</label><input id="s-sens" type="range" min="0.2" max="3" step="0.05">
      <label for="s-fov">Field of view</label><input id="s-fov" type="range" min="60" max="100" step="1">
      <label for="s-flash">Reduced flash</label><input id="s-flash" type="checkbox">
    </div>
    <button data-a="start">START</button>
  </div>`);
  const pause = html(`<div class="screen" data-s="paused"><h1>PAUSED</h1><button data-a="resume">RESUME</button><button data-a="restart">RESTART</button></div>`);
  const dead = html(`<div class="screen" data-s="dead"><h1>HEARD</h1><p class="stats"></p><button data-a="restart">TRY AGAIN</button></div>`);
  const won = html(`<div class="screen" data-s="won"><h1>OUT</h1><p class="stats"></p><button data-a="restart">AGAIN</button></div>`);
  const hud = html(`<div class="hud"><div class="crosshair"></div><div class="objective"></div><div class="ammo"></div><div class="prompt"><span></span><div class="bar"><i></i></div></div></div>`);
  for (const el of [hud, title, pause, dead, won]) root.appendChild(el);
  root.addEventListener('click', (e) => {
    const a = (e.target as HTMLElement).dataset?.a;
    if (a === 'start') handlers.onStart();
    else if (a === 'resume') handlers.onResume();
    else if (a === 'restart') handlers.onRestart();
  });
  const vol = title.querySelector<HTMLInputElement>('#s-vol')!, sens = title.querySelector<HTMLInputElement>('#s-sens')!;
  const fov = title.querySelector<HTMLInputElement>('#s-fov')!, flash = title.querySelector<HTMLInputElement>('#s-flash')!;
  const sync = (): void => { vol.value = String(settings.masterVolume); sens.value = String(settings.mouseSensitivity); fov.value = String(settings.fov); flash.checked = settings.reducedFlash; };
  sync();
  const changed = (): void => {
    settings = { masterVolume: Number(vol.value), mouseSensitivity: Number(sens.value), fov: Number(fov.value), reducedFlash: flash.checked };
    handlers.onSettings(settings);
  };
  for (const el of [vol, sens, fov, flash]) el.addEventListener('input', changed);

  const objective = hud.querySelector<HTMLElement>('.objective')!, ammo = hud.querySelector<HTMLElement>('.ammo')!;
  const prompt = hud.querySelector<HTMLElement>('.prompt')!, promptText = prompt.querySelector('span')!, bar = prompt.querySelector<HTMLElement>('.bar')!, barFill = prompt.querySelector<HTMLElement>('.bar > i')!;

  return {
    show(screen: Screen, world?: World): void {
      for (const el of [title, pause, dead, won]) el.classList.toggle('on', el.dataset.s === screen);
      hud.classList.toggle('on', screen === 'playing');
      if (world && (screen === 'dead' || screen === 'won')) {
        const s = world.stats;
        (screen === 'dead' ? dead : won).querySelector('.stats')!.textContent =
          `Time ${fmt(world.time)} · relays ${s.relays}/${world.relays.length} · shots ${s.shots} · hits ${s.hunterHits}`;
      }
    },
    update(world: World, _events: readonly SimEvent[]): void {
      const done = world.relays.filter((r) => r.thrown).length;
      const lift = world.lift;
      objective.textContent = done < world.relays.length ? `Relays ${done}/${world.relays.length}`
        : lift.phase === 'ready' ? 'Call the lift' : lift.phase === 'moving' ? `Lift arriving… ${Math.ceil(lift.eta)}s` : 'Board the lift';
      const w = world.player.weapon;
      ammo.textContent = w.reloading ? 'reloading' : `${w.mag} / ∞`;
      const it = world.player.interact;
      const label = it.kind === 'door' ? (world.doors.find((d) => d.doorwayId === it.targetId)?.open ? 'Close door' : 'Open door')
        : it.kind === 'relay' ? 'Hold to throw relay' : it.kind === 'lift-panel' ? 'Call lift' : '';
      prompt.style.display = label ? 'block' : 'none';
      promptText.textContent = label ? `[E] ${label}` : '';
      bar.style.display = it.kind === 'relay' ? 'block' : 'none';
      barFill.style.width = `${Math.round(it.progress * 100)}%`;
    },
    setSettings(s: Settings): void { settings = { ...s }; sync(); },
  };
};
