/** Screens shown when the game cannot run here: a start-up failure, or a touch-only device. */
import './shell.css';
import { h } from './dom';

export function renderFatal(root: HTMLElement, title: string, detail: string): void {
  root.innerHTML = '';
  const reload = h('button', { 'data-primary': true, type: 'button', text: 'Reload' });
  reload.addEventListener('click', () => location.reload());
  const view = h('div', { class: 'view on fatal', role: 'alertdialog', 'aria-labelledby': 'mz-fatal-t' },
    h('div', { class: 'page' },
      h('p', { class: 'kicker', text: 'MUZZLE' }),
      h('h2', { id: 'mz-fatal-t', text: title }),
      h('p', { text: detail }),
      h('pre', { text: `${navigator.userAgent}` }),
      h('div', { class: 'menu' }, reload)));
  root.append(view);
  reload.focus({ preventScroll: true });
}

export function renderTouchNotice(root: HTMLElement, onContinue: () => void): void {
  root.innerHTML = '';
  const go = h('button', { type: 'button', text: 'Continue anyway' });
  const view = h('div', { class: 'view on fatal' },
    h('div', { class: 'page' },
      h('p', { class: 'kicker', text: 'MUZZLE' }),
      h('h2', { text: 'This one needs a desk.' }),
      h('p', { text: 'MUZZLE is played on a computer with a mouse, a keyboard and stereo headphones. It does not work with touch controls.' }),
      h('p', { text: 'Come back on a desktop or laptop browser.' }),
      h('div', { class: 'menu', style: 'margin-top:36px' }, go)));
  go.addEventListener('click', () => { root.innerHTML = ''; onContinue(); });
  root.append(view);
}
