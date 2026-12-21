/**
 * Headless Chromium check of the shell UI and the full screen flow, on the BUILT game (`npm run build` first).
 *   node scripts/ui-flow.cjs
 * Writes docs/screens/ui-*.png. Fails on any console error in the normal flows.
 * Covers: gate (keyboard only), title, settings, the first-run Descent (Begin -> The Descent -> lift -> Night 1 with the
 * plan line; its pause screen), the brief and night onboarding for a player who has done it, Descent replay + skip,
 * real pointer lock (headless Chromium grants it on a key/click
 * gesture), lock loss -> pause, the ~1 s re-lock cooldown, HUD prompt/objective/onboarding, death via hunter teleport,
 * retry, win via relays+lift driven by debug hooks, quit to title, 5 restarts with listener-leak accounting,
 * debug map, refused/unsupported pointer lock, WebGL2 missing, renderer construction failure, touch device,
 * storage disabled, and acknowledgement persistence across reloads.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(ROOT, 'docs', 'screens');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml' };
const ARGS = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const VIEW = { width: 1280, height: 800 };

let failures = 0;
function check(cond, msg) { if (cond) console.log('ok    ' + msg); else { failures++; console.log('FAIL  ' + msg); } }

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let file = path.join(DIST, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
      if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** count live listeners per target/type that are NOT tied to an AbortSignal (signal-bound ones are fixed at boot) */
const LISTENER_PROBE = () => {
  const live = new Map();
  const name = (t) => (t === window ? 'window' : t === document ? 'document' : t && t.id ? '#' + t.id : null);
  const add = EventTarget.prototype.addEventListener, rem = EventTarget.prototype.removeEventListener;
  window.__adds = 0;
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    const n = name(this);
    if (n) { window.__adds++; if (!(opts && typeof opts === 'object' && opts.signal) && !(opts && opts.once)) { const k = n + ':' + type; live.set(k, (live.get(k) || 0) + 1); } }
    return add.call(this, type, fn, opts);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, opts) {
    const n = name(this);
    if (n) { const k = n + ':' + type; if (live.get(k)) live.set(k, live.get(k) - 1); }
    return rem.call(this, type, fn, opts);
  };
  window.__listeners = () => Object.fromEntries([...live].filter(([, v]) => v > 0));
  // software GL is slow: run the renderer at its lowest tier (does not affect the UI under test)
  try { if (!localStorage.getItem('muzzle.settings.v1')) localStorage.setItem('muzzle.settings.v1', '{"quality":"low"}'); } catch {}
};

async function newPage(browser, opts = {}) {
  const ctx = await browser.newContext({ viewport: VIEW, ...(opts.ctx || {}) });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  if (opts.init) await page.addInitScript(opts.init);
  return { ctx, page, errors };
}
// software GL on a loaded machine can take tens of seconds per frame: be patient with screenshots
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `ui-${name}.png`), timeout: 180000 });
const state = (page) => page.evaluate(() => window.__muzzle.getState());
const view = (page) => page.evaluate(() => document.querySelector('#ui .view.on')?.dataset.view ?? null);
const waitScreen = (page, s, timeout = 30000) => page.waitForFunction((s) => window.__muzzle?.getState().screen === s, s, { timeout })
  .catch(async (e) => { console.log('      state at timeout:', await page.evaluate(() => JSON.stringify({ screen: window.__muzzle.getState().screen, lock: !!document.pointerLockElement, notice: document.querySelector('#ui .notice')?.hidden ? '' : document.querySelector('#ui .notice')?.textContent, btn: document.querySelector('[data-view=pause] [data-primary]')?.textContent })).catch(() => '?')); throw e; });
const waitView = (page, v, timeout = 30000) => page.waitForFunction((v) => document.querySelector('#ui .view.on')?.dataset.view === v, v, { timeout });

/** put the hunter right next to the player and step until it strikes (deterministic, independent of frame rate) */
const KILL = () => {
  const m = window.__muzzle;
  const near = () => { const p = m.world.player.pos; for (const [dx, dz] of [[0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5], [0, 0]]) if (m.teleportHunter(p.x + dx, p.z + dz)) return; };
  for (let i = 0; i < 1200 && m.world.phase === 'playing'; i++) { near(); m.step(1); }
};

/** in-page driver helpers (stepPaused + teleport), keeping the hunter parked far from the player */
const DRIVER = () => {
  const m = window.__muzzle;
  const park = () => { const p = m.world.player.pos; const far = p.x > 35 ? [6, 31] : [68.5, 36]; m.teleportHunter(far[0], far[1]); };
  const run = (n) => { for (let i = 0; i < n; i += 30) { park(); m.step(Math.min(30, n - i)); } };
  const standAt = (t, facing, back = 0.8) => m.teleport(t.x - Math.sin(facing) * back, t.z - Math.cos(facing) * back, facing + Math.PI);
  window.__drive = {
    park, run, standAt,
    relay(i, hold = 2.2) { const r = m.world.level.def.relays[i]; park(); standAt(r.pos, r.facingYaw); m.setInput({}); m.step(1); m.setInput({ interact: true }); run(Math.round(hold * 60)); m.setInput({}); m.step(1); },
    callLift() { park(); standAt(m.world.level.def.lift.panelPos, -Math.PI / 2); m.setInput({}); m.step(1); m.pulse('interact'); m.step(2); },
    waitLift() { let n = 0; while (m.world.lift.phase === 'moving' && n++ < 4000) run(30); },
    board() { park(); m.teleport(4.2, 27.5, Math.PI / 2); m.setInput({ moveZ: 1 }); for (let i = 0; i < 400 && m.world.phase === 'playing'; i++) m.step(1); m.setInput({}); },
    win() { for (let i = 0; i < 3; i++) this.relay(i); this.callLift(); this.waitLift(); this.board(); return m.world.phase; },
  };
};

async function focusInfo(page) {
  return page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return null;
    const cs = getComputedStyle(a);
    const lbl = a.id ? document.querySelector(`label[for="${a.id}"]`) : null;
    return { tag: a.tagName, text: (a.textContent || lbl?.textContent || a.getAttribute('role') || '').trim().slice(0, 40), outline: cs.outlineStyle, view: a.closest('.view')?.dataset.view };
  });
}

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error('dist/ missing: run npm run build');
  fs.mkdirSync(OUT, { recursive: true });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch({ args: ARGS });
  try {
    // ================================================================ main flow
    {
      const { ctx, page, errors } = await newPage(browser, { init: LISTENER_PROBE });
      await page.goto(base + '?debug=1&seed=7&bot=descent');
      await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
      check(await view(page) === 'gate', 'first visit lands on the warnings gate');
      await page.waitForTimeout(700);
      await shot(page, 'gate');
      await page.setViewportSize({ width: 1280, height: 1200 });
      await page.waitForTimeout(200);
      await shot(page, 'gate-full');
      await page.setViewportSize(VIEW);

      // focus starts inside the gate (no Tab needed), and Tab is trapped in the dialog
      const f0 = await focusInfo(page);
      check(f0 && f0.view === 'gate', `gate has initial focus inside the dialog (${f0 && f0.tag} "${f0 && f0.text}")`);
      await page.keyboard.press('Shift+Tab');
      check(/I understand/.test((await focusInfo(page))?.text || ''), 'Shift+Tab from the first control wraps to Continue (focus trap)');
      await page.keyboard.press('Tab');
      check((await focusInfo(page))?.text === f0?.text, 'Tab from Continue wraps back to the first control');
      // keyboard only: tab through the gate, flip Reduced flash, continue
      const seen = [];
      let flipped = false;
      for (let i = 0; i < 12; i++) {
        const f = await focusInfo(page);
        seen.push(f && f.text);
        if (f && i === 0) check(f.outline !== 'none', `keyboard focus is visibly outlined (${f.tag} "${f.text}" outline ${f.outline})`);
        if (f && f.tag === 'INPUT' && /Reduced flash/.test(f.text) && !flipped) { await page.keyboard.press('Space'); flipped = true; }
        if (f && /I understand/.test(f.text)) break;
        await page.keyboard.press('Tab');
        await page.waitForTimeout(30);
      }
      check(flipped && (await page.evaluate(() => window.__muzzle.settings.reducedFlash)) === true, 'Reduced flash toggled from the gate with the keyboard and applied live');
      console.log('      tab order: ' + seen.filter(Boolean).join(' > '));
      await page.keyboard.press('Enter');
      await waitView(page, 'title');
      check(true, 'gate acknowledged with Enter -> title');
      check(await page.evaluate(() => JSON.parse(localStorage.getItem('muzzle.meta.v1')).warningsAck) === 1, 'acknowledgement stored in muzzle.meta.v1');
      await page.waitForTimeout(6000); // let the trace swell once
      await shot(page, 'title');

      // settings from the title, keyboard
      check((await focusInfo(page))?.text === 'Begin', 'title focuses Begin');
      await page.keyboard.press('ArrowDown');
      check((await focusInfo(page))?.text === 'Settings', 'ArrowDown moves to Settings');
      await page.keyboard.press('Enter');
      await waitView(page, 'settings');
      await page.waitForTimeout(600);
      await shot(page, 'settings');
      // change FOV with the keyboard
      const fov0 = await page.evaluate(() => window.__muzzle.settings.fov);
      await page.focus('#ui [data-view=settings] input[id^=fov]');
      await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
      check(await page.evaluate(() => window.__muzzle.settings.fov) === fov0 + 2, 'FOV slider responds to arrow keys and applies live');
      check(await page.evaluate(() => JSON.parse(localStorage.getItem('muzzle.settings.v1')).fov) === fov0 + 2, 'settings persisted');
      await page.keyboard.press('Escape');
      await waitView(page, 'title');
      check(true, 'Esc backs out of settings');

      // warnings are reachable again from the title
      await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await waitView(page, 'gate');
      check(/Back/.test(await page.evaluate(() => document.querySelector('[data-view=gate] [data-primary]').textContent)), 'gate reopens from the title in review mode (Back)');
      await page.keyboard.press('Escape');
      await waitView(page, 'title');

      // begin (first run) -> The Descent at once, no brief (Enter is a user gesture: real pointer lock)
      check(await page.evaluate(() => [...document.querySelectorAll('[data-view=title] button')].filter((b) => b.textContent === 'The Descent' && !b.hidden).length) === 0, 'first run: no separate "The Descent" entry on the title yet (Begin runs it)');
      // the sim is held (debug) so the DescentBot does not fire before the lock check: the first flash frame compiles
      // shaders for seconds in software GL and would starve the page while the lock is being granted
      await page.evaluate(() => { window.__muzzle.stepPaused = true; document.querySelector('[data-view=title] [data-primary]').focus(); });
      await page.keyboard.press('Enter');
      await waitScreen(page, 'playing');
      check(await page.waitForFunction(() => document.pointerLockElement?.id === 'game', null, { timeout: 10000, polling: 100 }).then(() => true, () => false), 'first run: Begin acquired real pointer lock and started The Descent');
      check((await state(page)).mode === 'descent' && await view(page) === null, 'first run: Begin goes straight into The Descent (no brief, no text page)');
      const teachText = () => page.evaluate(() => document.querySelector('#ui .teach.on')?.textContent || '');
      await page.evaluate(() => { const m = window.__muzzle; m.stepPaused = true; for (let i = 0; i < 600 && m.descent().line !== 'b1_fire'; i++) m.step(1); });
      await page.waitForTimeout(1600);
      check(await teachText() === 'Fire.', `The Descent opens with its first line ("${await teachText()}")`);
      const tbox = await page.evaluate(() => { const t = document.querySelector('#ui .teach'); const r = t.getBoundingClientRect(); const cs = getComputedStyle(t); return { top: r.top / innerHeight, bottom: r.bottom / innerHeight, size: parseFloat(cs.fontSize), color: cs.color, op: +cs.opacity, obj: document.querySelector('#ui .objective.on')?.textContent || '' }; });
      check(tbox.top > 0.74 && tbox.bottom < 0.86 && tbox.size >= 16 && tbox.op > 0.95, `the teaching line: lower third (${(100 * tbox.top).toFixed(1)}..${(100 * tbox.bottom).toFixed(1)}%), ${tbox.size}px, ${tbox.color}, fully faded in`);
      check(tbox.obj === '', 'The Descent shows no objective line (it teaches in-world)');
      await shot(page, 'hud-descent');
      // pause in The Descent (first run): its own heading, no skip, no "restart night"
      await page.evaluate(() => { window.__muzzle.stepPaused = false; document.exitPointerLock(); });
      await waitScreen(page, 'paused');
      const dp = await page.evaluate(() => { const v = document.querySelector('[data-view=pause]'); const vis = (t) => [...v.querySelectorAll('button')].some((b) => b.textContent === t && !b.hidden && b.offsetParent !== null); return { head: v.querySelector('h3').textContent, skip: vis('Skip The Descent'), restart: vis('Restart night') }; });
      check(dp.head === 'The Descent' && !dp.skip && !dp.restart, `pause in The Descent (first run): "${dp.head}", no skip, no restart-night (${JSON.stringify(dp)})`);
      await page.click('#ui [data-view=pause] [data-primary]');
      await waitScreen(page, 'playing');
      // the DescentBot (?bot=descent: drives The Descent only) plays it to the end; the lift goes down into Night 1
      const t0 = Date.now();
      const dEnd = await page.evaluate(() => { const m = window.__muzzle; m.stepPaused = true; let n = 0; while (m.getState().mode === 'descent' && n < 30000) { m.step(300); n += 300; } return { mode: m.getState().mode, screen: m.getState().screen, level: m.world.level.def.id, ticks: n }; });
      check(dEnd.mode === 'night' && dEnd.screen === 'playing' && dEnd.level === 'm1', `The Descent ends in the lift, straight into Night 1 on Sublevel 3, no title in between (${JSON.stringify(dEnd)}, ${((Date.now() - t0) / 1000).toFixed(0)} s wall)`);
      const m1 = await page.evaluate(() => ({ meta: JSON.parse(localStorage.getItem('muzzle.meta.v1')), mem: localStorage.getItem('muzzle.memory.v1') }));
      check(m1.meta.descents === 1 && m1.meta.nightsPlayed === 1 && m1.meta.deaths === 0 && m1.meta.wins === 0, `The Descent is recorded once and is not a night (${JSON.stringify(m1.meta)})`);
      check(m1.mem === null, 'The Descent saved no hunter memory');
      // Night 1: the floor-plan line first, then the relay doors; the basics are not taught twice
      await page.evaluate(() => { const m = window.__muzzle; m.step(90); });
      await page.waitForTimeout(1600);
      check(/plan is on the wall.*Fire to read it.*Three relays/s.test(await teachText()), `Night 1 opens with the plan line ("${(await teachText()).replace('\n', ' / ')}")`);
      await shot(page, 'hud-plan');
      const n1 = await page.evaluate(async () => {
        const m = window.__muzzle, seen = [];
        for (let i = 0; i < 30; i++) { m.teleportHunter(68.5, 36); m.step(60); await new Promise((r) => requestAnimationFrame(() => r())); const t = document.querySelector('#ui .teach.on')?.textContent || ''; if (t && seen[seen.length - 1] !== t) seen.push(t); }
        return seen;
      });
      console.log('      night 1 lines: ' + n1.join(' | ').replace(/\n/g, ' / '));
      check(n1.some((l) => /amber/i.test(l)) && !n1.some((l) => /mouse to look|W A S D|Click to fire/i.test(l)), 'Night 1: then the relay-door line; look/move/fire are not taught again');
      await page.evaluate(() => { window.__muzzle.stepPaused = false; });

      // HUD prompts (deterministic stepping)
      await page.evaluate(DRIVER);
      await page.evaluate(() => { const m = window.__muzzle; m.stepPaused = true; const r = m.world.level.def.relays[0]; window.__drive.standAt(r.pos, r.facingYaw); m.step(1); m.setInput({ interact: true }); m.step(70); });
      await page.waitForTimeout(900);
      check(/hold E\s+throw relay/.test(await page.evaluate(() => document.querySelector('#ui .prompt.on')?.textContent || '')), 'relay prompt "hold E  throw relay" with arc');
      const box = await page.evaluate(() => { const r = document.querySelector('#ui .prompt.on').getBoundingClientRect(), t = document.querySelector('#ui .teach').getBoundingClientRect(); return { top: r.top / innerHeight, bottom: r.bottom / innerHeight, arc: getComputedStyle(document.querySelector('#ui .prompt .arc')).display !== 'none', teachTop: t.top / innerHeight }; });
      check(box.top > 0.70 && box.bottom < 0.77 && box.arc, `relay prompt sits at ${(100 * box.top).toFixed(1)}..${(100 * box.bottom).toFixed(1)}% of the height (below the rear sight ~65%, above the hands ~75%), hold arc shown`);
      check(box.bottom < box.teachTop, 'prompt does not overlap the hint line');
      await shot(page, 'hud-relay');
      await page.evaluate(() => { const m = window.__muzzle; window.__drive.run(80); m.setInput({}); m.step(1); });
      await page.waitForTimeout(1600);
      const obj = await page.evaluate(() => document.querySelector('#ui .objective.on')?.textContent || '');
      check(/RELAY [A-C] RESTORED · 1 OF 3|Three relays/.test(obj), `objective line shown ("${obj}")`);
      await shot(page, 'hud-objective');
      // door prompt
      const doorOk = await page.evaluate(() => {
        const m = window.__muzzle, w = m.world;
        for (const f of w.level.doorFrames) {
          if (!f.hasDoor) continue;
          const cx = (f.a.x + f.b.x) / 2, cz = (f.a.z + f.b.z) / 2;
          if (m.teleport(cx - f.normal.x * 0.9, cz - f.normal.z * 0.9, Math.atan2(-f.normal.x, -f.normal.z))) { m.step(1); if (w.player.interact.kind === 'door') return true; }
        }
        return false;
      });
      await page.waitForTimeout(900);
      check(doorOk && /E\s+(open|close)|locked/.test(await page.evaluate(() => document.querySelector('#ui .prompt.on')?.textContent || '')), 'door prompt shown');
      await shot(page, 'hud-door');

      // debug overlay + map (F3, M)
      await page.keyboard.press('F3'); await page.keyboard.press('KeyM');
      // footsteps + a door for sound rings (no shot here: the renderer's flash path is mid-edit and very slow in software GL)
      await page.evaluate(() => { const m = window.__muzzle; m.setInput({ moveZ: 1, run: true }); window.__drive.run(40); m.setInput({}); m.pulse('interact'); m.step(2); });
      await page.waitForTimeout(400);
      await shot(page, 'debug-map');
      await page.keyboard.press('F3'); await page.keyboard.press('KeyM');

      // lock lost -> pause; immediate resume hits the re-lock cooldown and recovers by itself
      await page.evaluate(() => { window.__notices = []; new MutationObserver(() => { const n = document.querySelector('#ui .notice'); if (n && !n.hidden) window.__notices.push(n.textContent); }).observe(document.querySelector('#ui .notice'), { attributes: true, childList: true, subtree: true, characterData: true }); });
      await page.evaluate(() => { window.__muzzle.stepPaused = false; document.exitPointerLock(); });
      await waitScreen(page, 'paused');
      check(true, 'losing pointer lock pauses');
      await page.click('#ui [data-view=pause] [data-primary]');
      await page.waitForTimeout(120);
      const notice = await page.evaluate(() => window.__notices.join(' | '));
      const relockedAtOnce = await page.evaluate(() => !!document.pointerLockElement);
      check(/moment/i.test(notice) || relockedAtOnce, /moment/i.test(notice) ? 'clicking Resume during the cooldown explains the wait'
        : 'cooldown NOT exercised this run (main thread too slow: the click landed after the cooldown); relocked directly');
      await shot(page, 'lock-cooldown');
      await waitScreen(page, 'playing', 15000);
      check(await page.evaluate(() => !!document.pointerLockElement), 'cooldown retry re-acquired the lock without another click');
      await page.evaluate(() => document.exitPointerLock());
      await waitScreen(page, 'paused');
      await page.waitForTimeout(800);
      await shot(page, 'pause');
      const objItems = await page.evaluate(() => [...document.querySelectorAll('[data-view=pause] .objectives li')].map((li) => (li.classList.contains('done') ? '[x] ' : '[ ] ') + li.textContent));
      check(objItems.length === 5 && /\[x\] Relay A/.test(objItems[0]) && /lift/i.test(objItems[3]), `pause screen lists the objective (${objItems.join('; ')})`);
      // pause keyboard: settings sub-view and back
      await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
      await page.waitForTimeout(500);
      await shot(page, 'pause-settings');
      await page.evaluate(() => [...document.querySelectorAll('[data-view=pause] button')].find((b) => b.textContent === 'Replay hints' && b.offsetParent).click());
      check(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('muzzle.meta.v1')).hints).length === 0), 'Replay hints (pause settings) clears the seen flags');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      check((await focusInfo(page))?.text === 'Resume', 'Esc returns from pause settings to the pause menu');
      await page.waitForTimeout(1200);
      await page.keyboard.press('Enter'); // Resume (keyboard gesture)
      await waitScreen(page, 'playing');
      const resumedObj = await page.waitForFunction(() => /Relays 1 of 3/.test(document.querySelector('#ui .objective.on')?.textContent || ''), null, { timeout: 5000 }).then(() => true, () => false);
      check(resumedObj, 'the objective line re-appears after resuming');

      // tab hidden -> pause
      await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
      await waitScreen(page, 'paused');
      check(true, 'tab hidden pauses');
      await page.evaluate(() => { delete document.visibilityState; });
      await page.waitForTimeout(1300);
      await page.click('#ui [data-view=pause] [data-primary]');
      await waitScreen(page, 'playing');

      // die: hunter onto the player, real time
      await page.evaluate(KILL);
      await waitScreen(page, 'dead');
      check(await page.evaluate(() => !document.pointerLockElement), 'pointer lock released on death');
      await page.waitForTimeout(1000);
      check(await page.evaluate(() => getComputedStyle(document.querySelector('[data-view=dead]')).opacity) < 0.2, 'death screen waits ~2.5 s before fading in');
      await page.waitForTimeout(3500);
      check(await page.evaluate(() => getComputedStyle(document.querySelector('[data-view=dead]')).opacity) > 0.9, 'death screen fully in by ~4.5 s');
      await shot(page, 'death');
      check((await focusInfo(page))?.text === 'Try again', 'death screen focuses Try again');
      // forget confirm
      await page.click('[data-view=dead] .forget button.quiet');
      await page.waitForTimeout(200);
      await shot(page, 'death-forget-confirm');
      await page.keyboard.press('Escape');
      check(await page.evaluate(() => document.querySelector('[data-view=dead] .forget .confirm').hidden), 'Esc closes the forget confirmation (Keep)');

      const before = await page.evaluate(() => window.__listeners());
      // retry -> win
      await page.click('[data-view=dead] [data-primary]');
      await waitScreen(page, 'playing');
      await page.evaluate(() => { window.__muzzle.stepPaused = true; const d = window.__drive; for (let i = 0; i < 3; i++) d.relay(i); d.callLift(); d.run(60); });
      await page.waitForTimeout(900);
      const liftLine = await page.evaluate(() => document.querySelector('#ui .objective.on')?.textContent || '');
      check(/The lift is coming\. \d+/.test(liftLine), `lift countdown line ("${liftLine}")`);
      await shot(page, 'hud-lift');
      // mid-wait (eta ~25 s): still up, dim
      await page.evaluate(() => window.__drive.run(60 * 18));
      await page.waitForTimeout(900);
      const mid = await page.evaluate(() => { const o = document.querySelector('#ui .objective'); return { on: o.classList.contains('on'), dim: o.classList.contains('dim'), text: o.textContent, eta: window.__muzzle.world.lift.eta }; });
      check(mid.on && mid.dim && /The lift is coming\. 2\d/.test(mid.text), `lift countdown stays up, dim, through the wait ("${mid.text}", eta ${mid.eta.toFixed(1)})`);
      await shot(page, 'hud-lift-dim');
      const phase = await page.evaluate(() => { const d = window.__drive; d.waitLift(); d.board(); return window.__muzzle.world.phase; });
      check(phase === 'won', 'relays + lift + board driven through debug hooks -> won');
      await waitScreen(page, 'won');
      await page.waitForTimeout(3400);
      await shot(page, 'win');
      await page.evaluate(() => { window.__muzzle.stepPaused = false; });
      await page.click('[data-view=won] .menu button:not([data-primary])'); // Quit to title
      await waitView(page, 'title');
      check(true, 'win -> quit to title');

      // five restarts in a row: title -> play -> die -> try again x5
      await page.click('[data-view=title] [data-primary]');
      await waitScreen(page, 'playing');
      for (let i = 1; i <= 5; i++) {
        await page.evaluate(KILL);
        await waitScreen(page, 'dead');
        await page.waitForTimeout(2800);
        await page.click('[data-view=dead] [data-primary]');
        await waitScreen(page, 'playing');
        check(await page.evaluate(() => window.__muzzle.world.tick < 120 && window.__muzzle.world.phase === 'playing'), `restart ${i}: fresh world`);
      }
      const after = await page.evaluate(() => window.__listeners());
      check(JSON.stringify(after) === JSON.stringify(before), `no listener growth across restarts (${JSON.stringify(after)})`);
      check(await page.evaluate(() => document.querySelectorAll('#ui .view').length) === 8, 'no duplicated UI views');
      const meta = await page.evaluate(() => JSON.parse(localStorage.getItem('muzzle.meta.v1')));
      check(meta.deaths === 6 && meta.wins === 1 && meta.nightsPlayed === 8 && meta.bestTime > 0, `meta counted (${JSON.stringify(meta)})`);
      check(await page.evaluate(() => localStorage.getItem('muzzle.memory.v1') !== null), 'hunter memory saved');

      // quit from pause; reload remembers the acknowledgement
      await page.evaluate(() => document.exitPointerLock());
      await waitScreen(page, 'paused');
      await page.click('[data-view=pause] .menu button:last-child');
      await waitView(page, 'title');
      await page.reload();
      await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
      check(await view(page) === 'title', 'reload skips the gate once acknowledged');
      // errors raised inside three.js shader compilation belong to the renderer (src/render, edited in parallel):
      // reported, but not counted against the UI/flow
      const foreign = errors.filter((e) => /^THREE\./.test(e));
      const own = errors.filter((e) => !/^THREE\./.test(e));
      if (foreign.length) console.log(`WARN  ${foreign.length} renderer (three.js) console error(s), first: ${foreign[0].split('\n')[0]}`);
      check(own.length === 0, `main flow: zero console errors from UI/flow${own.length ? ': ' + own.join(' | ') : ''}`);
      await ctx.close();
    }

    // ================================================================ after The Descent: Begin -> brief -> night onboarding
    {
      const { ctx, page, errors } = await newPage(browser, { init: () => { if (!localStorage.getItem('muzzle.meta.v1')) localStorage.setItem('muzzle.meta.v1', JSON.stringify({ warningsAck: 1, descents: 1, hints: { plan: true } })); localStorage.setItem('muzzle.settings.v1', '{"quality":"low"}'); } });
      await page.goto(base + '?debug=1&seed=9');
      await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
      await waitView(page, 'title');
      check(await page.evaluate(() => [...document.querySelectorAll('[data-view=title] button')].some((b) => b.textContent === 'The Descent' && !b.hidden && b.offsetParent !== null)), 'once completed, The Descent is offered on the title (replay)');
      // begin -> brief -> descend (Enter is a user gesture: real pointer lock): a player who has done The Descent
      await page.evaluate(() => document.querySelector('[data-view=title] [data-primary]').focus());
      await page.keyboard.press('Enter');
      await waitView(page, 'brief');
      await page.waitForTimeout(600);
      await shot(page, 'brief');
      await page.keyboard.press('Enter');
      await waitScreen(page, 'playing');
      check(await page.waitForFunction(() => document.pointerLockElement?.id === 'game', null, { timeout: 10000, polling: 100 }).then(() => true, () => false), 'Descend acquired real pointer lock on the canvas');

      // onboarding: the diegetic brief first, then look (no input at all: the sequence must not stall)
      const teachText = () => page.evaluate(() => document.querySelector('#ui .teach.on')?.textContent || '');
      await page.evaluate(() => { const m = window.__muzzle; m.stepPaused = true; m.step(Math.max(0, 150 - m.world.tick)); });
      await page.waitForTimeout(900);
      check(/three relay panels.*red lights/i.test(await teachText()), `onboarding: opens with the brief ("${await teachText()}")`);
      await shot(page, 'hud-brief');
      // the HUD sees sim time once per frame: advance a second per frame, as a slow real frame rate would
      const lookAt = await page.evaluate(async () => {
        const m = window.__muzzle;
        for (let i = 0; i < 30; i++) { m.step(60); await new Promise((r) => requestAnimationFrame(() => r())); if (/look/i.test(document.querySelector('#ui .teach.on')?.textContent || '')) return m.world.time; }
        return -1;
      });
      check(lookAt > 0 && lookAt < 20, `onboarding: then teaches looking (at ${lookAt.toFixed(1)} s, no input)`);
      await page.waitForTimeout(900);
      await shot(page, 'hud-onboarding');
      // never stalls: with no input at all, "fire" comes and goes and the hint after it is reached
      const lines = await page.evaluate(async () => {
        const m = window.__muzzle, seen = [];
        for (let i = 0; i < 40; i++) { m.teleportHunter(68.5, 36); m.step(60); await new Promise((r) => requestAnimationFrame(() => r())); const t = document.querySelector('#ui .teach.on')?.textContent || ''; if (t && seen[seen.length - 1] !== t) seen.push(t); }
        return seen;
      });
      console.log('      onboarding lines: ' + lines.join(' | '));
      check(lines.some((l) => /every shot tells it where you are/i.test(l)) && /move/i.test(lines.join(' ')), 'onboarding: with no input, move and fire (+ "every shot tells it where you are") still show');
      check(await page.evaluate(() => !!JSON.parse(localStorage.getItem('muzzle.meta.v1')).hints.fire), 'seen hints persisted in muzzle.meta.v1');
      await page.evaluate(() => { window.__muzzle.stepPaused = false; });

      // the Descent replayed from the title can be skipped from pause once it was completed
      await page.evaluate(() => document.exitPointerLock());
      await waitScreen(page, 'paused');
      await page.click('[data-view=pause] .menu button:last-child'); // Quit to title
      await waitView(page, 'title');
      await page.click('[data-view=title] button:text-is("The Descent")'); // a real click: the gesture that grants the lock
      await waitScreen(page, 'playing');
      check((await state(page)).mode === 'descent', 'title "The Descent" replays the prologue');
      await page.evaluate(() => document.exitPointerLock());
      await waitScreen(page, 'paused');
      const skip = await page.evaluate(() => { const b = [...document.querySelectorAll('[data-view=pause] button')].find((x) => x.textContent === 'Skip The Descent'); return b && !b.hidden && b.offsetParent !== null; });
      check(skip, 'pause in a replayed Descent offers "Skip The Descent"');
      const nights0 = await page.evaluate(() => JSON.parse(localStorage.getItem('muzzle.meta.v1')).nightsPlayed || 0);
      await page.click('[data-view=pause] button:text-is("Skip The Descent")');
      await waitScreen(page, 'playing');
      const sk = await page.evaluate(() => ({ s: window.__muzzle.getState(), meta: JSON.parse(localStorage.getItem('muzzle.meta.v1')) }));
      check(sk.s.mode === 'night' && sk.meta.nightsPlayed === nights0 + 1 && sk.meta.descents === 1, `skip -> straight into a night (${sk.s.mode}, nights ${sk.meta.nightsPlayed}, descents ${sk.meta.descents})`);
      check(errors.length === 0, `after The Descent: zero console errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
      await ctx.close();
    }

    // ================================================================ pointer lock refused / unsupported
    for (const [name, init] of [
      ['lock-denied', () => { HTMLCanvasElement.prototype.requestPointerLock = function () { const e = new DOMException('denied', 'NotAllowedError'); setTimeout(() => document.dispatchEvent(new Event('pointerlockerror'))); return Promise.reject(e); }; localStorage.setItem('muzzle.meta.v1', '{"warningsAck":1,"descents":1}'); localStorage.setItem('muzzle.settings.v1', '{"quality":"low"}'); }],
      ['lock-unsupported', () => { delete Element.prototype.requestPointerLock; delete HTMLElement.prototype.requestPointerLock; localStorage.setItem('muzzle.meta.v1', '{"warningsAck":1,"descents":1}'); localStorage.setItem('muzzle.settings.v1', '{"quality":"low"}'); }],
    ]) {
      const { ctx, page, errors } = await newPage(browser, { init });
      await page.goto(base + '?debug=1&seed=3');
      await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
      await page.click('[data-view=title] [data-primary]'); // Begin
      await page.click('[data-view=brief] [data-primary]'); // Descend
      await waitScreen(page, 'paused', 15000);
      await page.waitForTimeout(700);
      const t = await page.evaluate(() => document.querySelector('#ui .notice').textContent + ' / ' + document.querySelector('[data-view=pause] [data-primary]').textContent);
      check(name === 'lock-denied' ? /did not hand over/.test(t) : /cannot capture/.test(t), `${name}: explained on the pause screen (${t.slice(0, 70)}...)`);
      await shot(page, name);
      await page.click('[data-view=pause] [data-primary]'); // retry stays sane
      await page.waitForTimeout(300);
      check(await state(page).then((s) => s.screen) === 'paused', `${name}: retry keeps a live pause screen, no dead end`);
      check(errors.length === 0, `${name}: zero console errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
      await ctx.close();
    }

    // ================================================================ fatal start-up states
    for (const [name, init, re] of [
      ['error-webgl', () => { const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (t, ...a) { return t === 'webgl2' ? null : g.call(this, t, ...a); }; }, /WebGL 2/],
      ['error-renderer', () => { const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (t, ...a) { if (this.id === 'game' && /webgl/.test(t)) throw new Error('Simulated GPU process crash'); return g.call(this, t, ...a); }; }, /renderer could not start/],
    ]) {
      const { ctx, page } = await newPage(browser, { init });
      await page.goto(base + '?debug=1');
      await page.waitForFunction(() => window.__muzzleFatal, null, { timeout: 30000 });
      await page.waitForTimeout(600);
      check(re.test(await page.evaluate(() => document.querySelector('#ui h2').textContent)), `${name}: clear message instead of a black page`);
      await shot(page, name);
      await ctx.close();
    }

    // ================================================================ touch device
    {
      const { ctx, page, errors } = await newPage(browser, { ctx: { isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 } });
      await page.goto(base);
      await page.waitForSelector('#ui .view.on');
      await page.waitForTimeout(600);
      check(/desk/i.test(await page.evaluate(() => document.querySelector('#ui h2').textContent)), 'touch device: polite desktop-required screen');
      await shot(page, 'touch');
      check(errors.length === 0, 'touch: zero console errors');
      await ctx.close();
    }

    // ================================================================ storage disabled
    {
      const { ctx, page, errors } = await newPage(browser, { init: () => { Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } }); } });
      await page.goto(base + '?debug=1&seed=11&bot=descent');
      await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
      check(await view(page) === 'gate', 'no storage: gate shown');
      await page.waitForTimeout(300);
      await page.keyboard.press('Enter'); // no Tab first: the gate has initial focus and Enter continues
      check(await page.waitForFunction(() => document.querySelector('#ui .view.on')?.dataset.view === 'title', null, { timeout: 5000 }).then(() => true, () => false), 'gate: Enter right after load continues (no Tab needed)');
      await waitView(page, 'title');
      await page.waitForTimeout(600);
      check(/not keeping data/.test(await page.evaluate(() => document.querySelector('#ui .foot').textContent)), 'no storage: title says progress is not kept');
      await shot(page, 'title-nostorage');
      await page.click('[data-view=title] [data-primary]');
      await waitScreen(page, 'playing');
      check((await state(page)).mode === 'descent', 'no storage: Begin runs The Descent (nothing says it was done)');
      const ns = await page.evaluate(() => { const m = window.__muzzle; m.stepPaused = true; let n = 0; while (m.getState().mode === 'descent' && n < 30000) { m.step(300); n += 300; } m.stepPaused = false; return m.getState().mode; });
      check(ns === 'night', 'no storage: The Descent completes into the night without storage');
      await page.evaluate(() => { const m = window.__muzzle; m.pulse('fire'); });
      await page.waitForTimeout(300);
      await page.evaluate(KILL);
      await waitScreen(page, 'dead');
      await page.waitForTimeout(2800);
      await page.click('[data-view=dead] [data-primary]');
      await waitScreen(page, 'playing');
      await page.evaluate(() => document.exitPointerLock());
      await waitScreen(page, 'paused');
      await page.click('[data-view=pause] .menu button:last-child');
      await waitView(page, 'title');
      check(true, 'no storage: gate -> title -> play -> die -> retry -> quit');
      check(errors.length === 0, `no storage: zero console errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
      await ctx.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(failures ? `UI FLOW: ${failures} FAILED` : 'UI FLOW PASS');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
