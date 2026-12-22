/** Tiny DOM helpers (no framework). */
type Attrs = Record<string, string | number | boolean | null | undefined | ((e: Event) => void)>;
type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (typeof v === 'function') el.addEventListener(k.replace(/^on/, ''), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (k === 'text') el.textContent = String(v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export const fmtTime = (t: number): string => {
  const s = Math.max(0, Math.floor(t));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * Inside another site's page (the games hub) the browser refuses, and logs an error for, any focus() made before the
 * player has touched the game's frame. Such a focus is kept and given the moment the frame gets the keyboard.
 */
let wanted: HTMLElement | null = null;
let waiting = false;
function mayFocus(): boolean {
  if (window.top === window || document.hasFocus()) return true;
  return (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive === true;
}
export function focusEl(el: HTMLElement): void {
  if (mayFocus()) { wanted = null; el.focus({ preventScroll: true }); return; }
  wanted = el;
  if (waiting) return;
  waiting = true;
  window.addEventListener('focus', () => {
    waiting = false;
    const w = wanted;
    wanted = null;
    // (unless that screen is gone, or Tab / a click already put the focus somewhere)
    if (w && w.getClientRects().length > 0 && (!document.activeElement || document.activeElement === document.body)) w.focus({ preventScroll: true });
  }, { once: true });
}

/** Focus the container's primary action (else its first visible control) without scrolling. */
export function focusFirst(container: HTMLElement, primaryFirst = true): void {
  const visible = (el: HTMLElement): boolean => el.offsetParent !== null || el.getClientRects().length > 0;
  const pick = (sel: string): HTMLElement | undefined => [...container.querySelectorAll<HTMLElement>(sel)].find(visible);
  const el = (primaryFirst ? pick('[data-primary]:not([disabled])') : undefined) ?? pick('button:not([disabled]), input:not([disabled]), [tabindex="0"]');
  if (el) focusEl(el);
}

/** keyboard-focusable, visible, enabled controls inside `container`, in DOM (= tab) order */
export function focusables(container: HTMLElement): HTMLElement[] {
  const sel = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
  return [...container.querySelectorAll<HTMLElement>(sel)].filter((el) =>
    (el.offsetParent !== null || el.getClientRects().length > 0) && !el.closest('[inert]') && !el.closest('[hidden]'));
}

/** Arrow Up/Down moves focus between the buttons of a vertical menu. */
export function menuKeys(menu: HTMLElement): void {
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...menu.querySelectorAll<HTMLElement>('button:not([disabled])')].filter((b) => b.offsetParent !== null);
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    e.preventDefault();
    items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]!.focus();
  });
}
