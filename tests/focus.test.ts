/**
 * Keyboard focus inside another site's page (src/ui/dom.ts): a focus() before the player touches the frame is refused by
 * the browser with a console error ("Permissions policy violation: focus-without-user-activation"), so it waits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const g = globalThis as unknown as Record<string, unknown>;
const KEYS = ['window', 'document', 'navigator'];
let saved: Record<string, PropertyDescriptor | undefined> = {};
let win: EventTarget & { top?: unknown };
let doc: { hasFocus(): boolean; activeElement: unknown; body: object };
let focused = false, active = false;
let focusEl: (el: HTMLElement) => void;
const control = (): HTMLElement & { calls: number } => {
  const el = { calls: 0, shown: true, focus() { el.calls++; doc.activeElement = el; }, getClientRects: () => (el.shown ? [1] : []) };
  return el as unknown as HTMLElement & { calls: number };
};

beforeEach(async () => {
  saved = Object.fromEntries(KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  focused = active = false;
  win = new EventTarget(); win.top = {};
  const body = {};
  doc = { hasFocus: () => focused, activeElement: body, body };
  const put = (k: string, value: unknown): void => { Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }); };
  put('window', win); put('document', doc); put('navigator', { userActivation: { get isActive() { return active; } } });
  vi.resetModules();
  ({ focusEl } = await import('../src/ui/dom'));
});
afterEach(() => { for (const k of KEYS) { const d = saved[k]; if (d) Object.defineProperty(globalThis, k, d); else delete g[k]; } });

describe('focus in an embedded page', () => {
  it('waits for the frame to be focused, then goes to the latest control asked for, once', () => {
    const a = control(), b = control();
    focusEl(a); focusEl(b);
    expect([a.calls, b.calls]).toEqual([0, 0]);
    focused = true; win.dispatchEvent(new Event('focus'));
    expect([a.calls, b.calls]).toEqual([0, 1]);
    doc.activeElement = doc.body; win.dispatchEvent(new Event('focus'));
    expect(b.calls).toBe(1);
  });
  it('never takes the focus from where Tab or a click put it, nor gives it to a hidden screen', () => {
    const a = control(), other = control();
    focusEl(a); doc.activeElement = other; focused = true; win.dispatchEvent(new Event('focus'));
    expect(a.calls).toBe(0);
    focused = false; doc.activeElement = doc.body;
    focusEl(a); (a as unknown as { shown: boolean }).shown = false; win.dispatchEvent(new Event('focus'));
    expect(a.calls).toBe(0);
  });
  it('is immediate on its own page, in a focused frame, and right after a click or key', () => {
    const a = control();
    win.top = win; focusEl(a);
    win.top = {}; focused = true; focusEl(a);
    focused = false; active = true; focusEl(a);
    expect(a.calls).toBe(3);
  });
});
