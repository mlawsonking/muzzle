/** Settings form widgets and the settings panel, shared by the gate, the title and the pause menu. */
import { SETTINGS_LIMITS, type Settings } from '../game/settings';
import { h } from './dom';

export interface Field { el: HTMLElement; sync(s: Settings): void }
type Upd = (patch: Partial<Settings>) => void;

let uid = 0;
const nextId = (p: string): string => `${p}-${++uid}`;

export function rangeField(label: string, key: 'masterVolume' | 'mouseSensitivity' | 'fov' | 'gamma', step: number,
  fmt: (v: number) => string, update: Upd, hint?: string): Field {
  const id = nextId(key);
  const [min, max] = SETTINGS_LIMITS[key];
  const out = h('output', { class: 'val', for: id });
  const input = h('input', { id, type: 'range', min, max, step, 'aria-describedby': hint ? `${id}-h` : null });
  input.addEventListener('input', () => { const v = Number(input.value); out.textContent = fmt(v); update({ [key]: v }); });
  const el = h('div', { class: 'field' },
    h('label', { for: id, text: label }),
    h('div', { class: 'ctl' }, input, out),
    hint ? h('p', { class: 'hint', id: `${id}-h`, text: hint }) : null);
  return { el, sync(s) { input.value = String(s[key]); out.textContent = fmt(s[key]); } };
}

export function toggleField(label: string, key: 'invertY' | 'reducedFlash' | 'headBob' | 'fullscreenOnStart' | 'crouchToggle',
  update: Upd, hint?: string): Field {
  const id = nextId(key);
  const input = h('input', { id, type: 'checkbox', role: 'switch', class: 'switch', 'aria-describedby': hint ? `${id}-h` : null });
  const state = h('span', { class: 'val' });
  input.addEventListener('change', () => { state.textContent = input.checked ? 'On' : 'Off'; update({ [key]: input.checked }); });
  const el = h('div', { class: 'field' },
    h('label', { for: id, text: label }),
    h('div', { class: 'ctl' }, input, state),
    hint ? h('p', { class: 'hint', id: `${id}-h`, text: hint }) : null);
  return { el, sync(s) { input.checked = s[key]; state.textContent = s[key] ? 'On' : 'Off'; } };
}

export function choiceField<K extends 'quality' | 'dynamicRange'>(label: string, key: K, options: [Settings[K], string][], update: Upd, hint?: string): Field {
  const name = nextId(key);
  const inputs = options.map(([value, text]) => {
    const input = h('input', { type: 'radio', name, value: String(value), id: `${name}-${value}` });
    input.addEventListener('change', () => { if (input.checked) update({ [key]: value } as Partial<Settings>); });
    return { input, label: h('label', { for: `${name}-${value}`, text }) };
  });
  const el = h('div', { class: 'field' },
    h('span', { class: 'lbl', id: `${name}-l`, text: label }),
    h('div', { class: 'ctl seg', role: 'radiogroup', 'aria-labelledby': `${name}-l` }, ...inputs.flatMap((i) => [i.input, i.label])),
    hint ? h('p', { class: 'hint', text: hint }) : null);
  return { el, sync(s) { for (const i of inputs) i.input.checked = i.input.value === s[key]; } };
}

/** Gamma calibration mark: two near-black symbols; the player raises brightness until the left one is barely visible. */
function gammaSwatch(): Field {
  const a = h('span', { class: 'mark' }), b = h('span', { class: 'mark' });
  const el = h('div', { class: 'swatch', 'aria-hidden': 'true' }, a, b);
  const level = (lin: number, g: number): string => { const v = Math.round(255 * Math.pow(lin, 1 / (2.2 * g)) * 0.9); return `rgb(${v},${v},${v})`; };
  return { el, sync(s) { a.style.background = level(0.0009, s.gamma); b.style.background = level(0.006, s.gamma); } };
}

export interface SettingsPanelOptions {
  /** 'title' shows the data section (Make it forget) */
  context: 'title' | 'pause';
  onTestSound(): void;
  onStereoCheck(button: HTMLButtonElement): void;
  onForget?(): void;
  /** "Replay hints": clear the taught-hint flags (muzzle.meta.v1) */
  onReplayHints?(): void;
  storageOk: boolean;
}

export function settingsPanel(initial: Settings, onChange: (s: Settings) => void, opts: SettingsPanelOptions): Field & { root: HTMLElement } {
  let s = { ...initial };
  const update: Upd = (patch) => { s = { ...s, ...patch }; for (const f of fields) f.sync(s); onChange({ ...s }); };
  const pct = (v: number): string => `${Math.round(v * 100)}%`;
  const fields: Field[] = [];
  const add = (f: Field): HTMLElement => { fields.push(f); return f.el; };

  const testBtn = h('button', { class: 'small', type: 'button', text: 'Play gunshot level' });
  testBtn.addEventListener('click', () => opts.onTestSound());
  const lrBtn = h('button', { class: 'small', type: 'button', text: 'Left / right check' });
  lrBtn.addEventListener('click', () => opts.onStereoCheck(lrBtn));

  const forget = opts.context === 'title' && opts.onForget ? forgetControl(opts.onForget) : null;

  let replay: HTMLElement | null = null;
  if (opts.onReplayHints) {
    const replayBtn = h('button', { class: 'small', type: 'button', text: 'Replay hints' });
    const replayMsg = h('span', { class: 'hint', role: 'status', 'aria-live': 'polite' });
    replayBtn.addEventListener('click', () => {
      opts.onReplayHints?.();
      replayMsg.textContent = opts.context === 'pause' ? 'The hints will be taught again.' : 'The hints will be taught again next night.';
    });
    replay = h('div', { class: 'field' },
      h('span', { class: 'lbl', text: 'Hints' }),
      h('div', { class: 'ctl' }, replayBtn),
      h('p', { class: 'hint', text: 'Each hint is shown once. Replay them from the start.' }),
      replayMsg);
  }

  const root = h('div', { class: 'settings' },
    h('section', {},
      h('h3', { text: 'Sound' }),
      add(rangeField('Volume', 'masterVolume', 0.01, pct, update)),
      h('div', { class: 'field' }, h('span', { class: 'lbl' }), h('div', { class: 'ctl row' }, testBtn, lrBtn)),
      add(choiceField('Dynamic range', 'dynamicRange', [['full', 'Full'], ['night', 'Night']], update,
        'Night narrows the gap between quiet and loud, for low volume.'))),
    h('section', {},
      h('h3', { text: 'Picture' }),
      add(rangeField('Brightness', 'gamma', 0.02, (v) => v.toFixed(2), update, 'Raise until the left mark is barely visible.')),
      add(gammaSwatch()),
      add(rangeField('Field of view', 'fov', 1, (v) => `${v}°`, update)),
      add(choiceField('Quality', 'quality', [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']], update)),
      add(toggleField('Reduced flash', 'reducedFlash', update, 'Dims and softens the muzzle flash.')),
      add(toggleField('Head bob', 'headBob', update)),
      add(toggleField('Fullscreen on start', 'fullscreenOnStart', update, 'F toggles fullscreen at any time.'))),
    h('section', {},
      h('h3', { text: 'Controls' }),
      add(rangeField('Mouse sensitivity', 'mouseSensitivity', 0.05, (v) => `${v.toFixed(2)}×`, update)),
      add(toggleField('Invert Y', 'invertY', update)),
      add(toggleField('Crouch toggles', 'crouchToggle', update, 'Off: hold C or Ctrl. On: press to crouch, press again to stand.')),
      replay),
    forget || !opts.storageOk ? h('section', { class: 'mem' },
      h('h3', { text: 'Memory' }),
      opts.storageOk ? null : h('p', { class: 'hint', text: 'This browser is not keeping data for this page: settings and what it learns last only until you close it.' }),
      forget) : null,
  );
  for (const f of fields) f.sync(s);
  return { el: root, root, sync(next) { s = { ...next }; for (const f of fields) f.sync(s); } };
}

/** "Make it forget" with an inline confirm step. */
export function forgetControl(onForget: () => void): HTMLElement {
  const wrap = h('div', { class: 'forget' });
  const ask = h('button', { class: 'small quiet', type: 'button', text: 'Make it forget' });
  const msg = h('p', { class: 'hint', role: 'status', 'aria-live': 'polite' });
  const yes = h('button', { class: 'small danger', type: 'button', text: 'Forget everything' });
  const no = h('button', { class: 'small', type: 'button', text: 'Keep' });
  const confirm = h('div', { class: 'confirm', hidden: true },
    h('p', { class: 'hint', text: 'It will forget everything it has learned about you. This cannot be undone.' }), h('div', { class: 'row' }, yes, no));
  const reset = (): void => { confirm.hidden = true; ask.hidden = false; };
  ask.addEventListener('click', () => { ask.hidden = true; confirm.hidden = false; msg.textContent = ''; no.focus(); });
  no.addEventListener('click', () => { reset(); ask.focus(); });
  yes.addEventListener('click', () => { onForget(); reset(); msg.textContent = 'It has forgotten you.'; ask.focus(); });
  wrap.append(ask, confirm, msg);
  (wrap as HTMLElement & { reset?: () => void }).reset = () => { reset(); msg.textContent = ''; };
  return wrap;
}
