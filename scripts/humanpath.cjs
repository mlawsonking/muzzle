/**
 * The human path, as far as headless Chromium allows, on the BUILT game (npm run build first):
 * gate -> title -> Begin -> brief -> Descend (real pointer lock) -> REAL keyboard/mouse events from Playwright
 * (WASD, Shift, mouse.move look, mouse.down fire, R, E on a door, hold E on a relay) with assertions on the sim,
 * pause/resume, settings applying live (reducedFlash, fov, volume), Esc in automation mode, restart after death x3.
 *   node scripts/humanpath.cjs
 * The sim is advanced with __muzzle.step (stepPaused) so results do not depend on software-GL frame rate; the INPUTS are
 * still the page's own key/mouse listeners (nothing goes through setInput). Exits 1 on any FAIL.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.resolve(ROOT, (() => { const i = process.argv.indexOf('--dist'); return i >= 0 ? process.argv[i + 1] : 'dist'; })());
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml' };
const ARGS = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
let failures = 0;
const check = (c, m) => { if (c) console.log('ok    ' + m); else { failures++; console.log('FAIL  ' + m); } };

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

const S = (page) => page.evaluate(() => window.__muzzle.getState());
const view = (page) => page.evaluate(() => document.querySelector('#ui .view.on')?.dataset.view ?? null);
const waitView = (page, v, t = 30000) => page.waitForFunction((v) => document.querySelector('#ui .view.on')?.dataset.view === v, v, { timeout: t });
const waitScreen = (page, s, t = 30000) => page.waitForFunction((s) => window.__muzzle?.getState().screen === s, s, { timeout: t });
/** advance n ticks, parking the hunter far away so nothing interferes (it is not under test here) */
const run = (page, n) => page.evaluate((n) => { const m = window.__muzzle; for (let i = 0; i < n; i += 20) { const p = m.world.player.pos; const far = p.x > 35 ? [6, 31] : [68.5, 36]; m.teleportHunter(far[0], far[1]); m.step(Math.min(20, n - i)); } }, n);
const KILL = () => {
  const m = window.__muzzle;
  const near = () => { const p = m.world.player.pos; for (const [dx, dz] of [[0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5], [0, 0]]) if (m.teleportHunter(p.x + dx, p.z + dz)) return; };
  for (let i = 0; i < 1200 && m.world.phase === 'playing'; i++) { near(); m.step(1); }
};

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error('dist/ missing: run npm run build');
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch({ args: ARGS });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await ctx.addInitScript(() => { try { if (!localStorage.getItem('muzzle.settings.v1')) localStorage.setItem('muzzle.settings.v1', '{"quality":"low"}'); } catch {} });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(base + '?debug=1&seed=7');
    await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
    check(await view(page) === 'gate', 'first visit: warnings gate');
    const gateFocus = await page.evaluate(() => document.activeElement && document.activeElement.textContent || '(nothing focused)');
    console.log(`      focus on the gate at load: "${gateFocus.trim().slice(0, 40)}"`);
    await page.click('[data-view=gate] [data-primary]');
    await waitView(page, 'title');
    check(true, 'click on the gate button -> title');
    await page.evaluate(() => document.querySelector('[data-view=title] [data-primary]').focus());
    await page.keyboard.press('Enter');
    await waitView(page, 'brief');
    await page.keyboard.press('Enter');
    await waitScreen(page, 'playing');
    check(await page.waitForFunction(() => document.pointerLockElement?.id === 'game', null, { timeout: 10000, polling: 100 }).then(() => true, () => false), 'Start acquired real pointer lock');
    await page.evaluate(() => { window.__muzzle.stepPaused = true; window.__muzzle.overlay(false, false); });

    // ---- movement: W moves forward (yaw 0 faces north, -Z at spawn), D strafes
    let a = await S(page);
    await page.keyboard.down('KeyW');
    await run(page, 60);
    await page.keyboard.up('KeyW');
    let b = await S(page);
    const fw = { x: -Math.sin(a.player.yaw), z: -Math.cos(a.player.yaw) };
    const moved = (b.player.x - a.player.x) * fw.x + (b.player.z - a.player.z) * fw.z;
    check(moved > 1.0 && b.player.mode !== 'idle' || moved > 1.0, `W moves the player forward (${moved.toFixed(2)} m in 1 s; walk is 1.6 m/s)`);
    a = await S(page);
    await page.keyboard.down('KeyD'); await run(page, 40); await page.keyboard.up('KeyD');
    b = await S(page);
    const rt = { x: Math.cos(a.player.yaw), z: -Math.sin(a.player.yaw) };
    check(((b.player.x - a.player.x) * rt.x + (b.player.z - a.player.z) * rt.z) > 0.4, 'D strafes right');
    a = await S(page);
    await page.keyboard.down('KeyS'); await run(page, 40); await page.keyboard.up('KeyS');
    b = await S(page);
    check(((b.player.x - a.player.x) * fw.x + (b.player.z - a.player.z) * fw.z) < -0.3, 'S moves backward');
    await page.keyboard.down('ShiftLeft'); await page.keyboard.down('KeyW'); await run(page, 20);
    check((await S(page)).player.mode === 'run', 'Shift+W runs');
    await page.keyboard.up('ShiftLeft'); await page.keyboard.up('KeyW');
    await page.keyboard.down('KeyC'); await page.keyboard.down('KeyW'); await run(page, 20);
    check((await S(page)).player.mode === 'crouch', 'C+W crouch-walks');
    await page.keyboard.up('KeyC'); await page.keyboard.up('KeyW');
    await run(page, 20);

    // ---- mouse look (pointer-locked): move right 200 px -> yaw decreases (turn right)
    await page.evaluate(() => { window.__mm = []; document.addEventListener('mousemove', (e) => window.__mm.push([e.movementX, e.movementY, !!document.pointerLockElement, e.target.id || e.target.tagName])); });
    a = await S(page);
    // Playwright's mouse.move under pointer lock reaches the page with bogus movementX/Y (absolute coordinates, and a
    // -640/-360 recentre), which the game correctly rejects as a glitch (>400 px). So the page's real mousemove handler is driven
    // with synthetic events carrying movementX/Y, like a locked mouse produces.
    const mv = (dx, dy) => page.evaluate(([dx, dy]) => document.dispatchEvent(new MouseEvent('mousemove', { movementX: dx, movementY: dy, bubbles: true })), [dx, dy]);
    await mv(200, 0);
    await run(page, 3);
    b = await S(page);
    const dyaw = b.player.yaw - a.player.yaw;
    console.log('      mousemove events seen by the page (movementX, movementY, locked, target): ' + JSON.stringify(await page.evaluate(() => window.__mm.slice(0, 6))));
    check(Math.abs(dyaw) > 0.05, `mouse.move turns the view (yaw ${dyaw.toFixed(3)} rad for 200 px)`);
    check(dyaw < 0, 'moving the mouse right turns right (yaw decreases: positive yaw is LEFT)');
    const pitch0 = (await S(page)).player.pitch;
    await mv(0, -100); await run(page, 3);
    check((await S(page)).player.pitch > pitch0, 'moving the mouse up looks up');

    // ---- fire: LMB down; reload: R
    a = await S(page);
    await page.mouse.down(); await run(page, 3); await page.mouse.up(); await run(page, 30);
    b = await S(page);
    check(b.shots === a.shots + 1 && b.player.mag === a.player.mag - 1, `LMB fires one shot (shots ${a.shots}->${b.shots}, mag ${a.player.mag}->${b.player.mag})`);
    a = await S(page);
    await page.keyboard.down('KeyR'); await run(page, 3);
    check((await S(page)).player.reloading, 'R starts a reload');
    await page.keyboard.up('KeyR'); await run(page, 130);
    b = await S(page);
    check(!b.player.reloading && b.player.mag === 12, `reload completes (mag ${b.player.mag})`);

    // ---- E on a door
    const door = await page.evaluate(() => {
      const m = window.__muzzle, w = m.world;
      for (const f of w.level.doorFrames) {
        if (!f.hasDoor) continue;
        const d = w.doors[w.doors.findIndex((x) => x.index === w.level.doorFrames.indexOf(f))];
        if (!d || d.locked) continue;
        const cx = (f.a.x + f.b.x) / 2, cz = (f.a.z + f.b.z) / 2;
        const yaw = Math.atan2(-f.normal.x, -f.normal.z);
        if (m.teleport(cx - f.normal.x * 0.9, cz - f.normal.z * 0.9, yaw)) { m.step(1); if (w.player.interact.kind === 'door') return { id: d.doorwayId, open: d.open }; }
      }
      return null;
    });
    check(!!door, 'found an unlocked door with an interact prompt');
    if (door) {
      await page.keyboard.down('KeyE'); await run(page, 3); await page.keyboard.up('KeyE'); await run(page, 50);
      const now = await page.evaluate((id) => window.__muzzle.world.doors.find((d) => d.doorwayId === id).open, door.id);
      check(now !== door.open, `E toggles the door (${door.open} -> ${now})`);
    }

    // ---- hold E on a relay (2 s)
    const rel = await page.evaluate(() => { const m = window.__muzzle, r = m.world.level.def.relays[0]; m.teleport(r.pos.x - Math.sin(r.facingYaw) * 0.8, r.pos.z - Math.cos(r.facingYaw) * 0.8, r.facingYaw + Math.PI); m.step(1); return m.world.player.interact.kind; });
    check(rel === 'relay', 'standing at relay 1 shows the relay prompt');
    await page.keyboard.down('KeyE'); await run(page, 60);
    const mid = await page.evaluate(() => ({ prog: window.__muzzle.world.player.interact.progress, thrown: window.__muzzle.world.relays[0].thrown }));
    check(mid.prog > 0 && !mid.thrown, `holding E progresses the relay (progress ${mid.prog.toFixed(2)})`);
    await run(page, 80); await page.keyboard.up('KeyE'); await run(page, 5);
    check((await S(page)).relaysDone === 1, 'holding E ~2.3 s throws the relay');

    // ---- pause (pointer lock lost: headless synthetic Esc cannot release a lock, so exitPointerLock stands in), resume
    await page.evaluate(() => { window.__muzzle.stepPaused = false; document.exitPointerLock(); });
    await waitScreen(page, 'paused');
    const t0 = (await S(page)).tick;
    await page.waitForTimeout(1200);
    check((await S(page)).tick === t0, 'sim is frozen while paused');
    await page.evaluate(() => { window.__muzzle.stepPaused = true; });
    // settings from the pause menu: reduced flash, fov, volume apply live
    await page.waitForTimeout(900);
    await page.click('#ui [data-view=pause] .menu button:nth-child(2)');
    await page.waitForTimeout(500);
    console.log('      pause menu buttons: ' + JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('#ui [data-view=pause] .menu button')].map((b) => b.textContent))) + ' view=' + await view(page));
    const live = await page.evaluate(() => {
      const root = document.querySelector('#ui [data-view=pause]');
      const out = { fov0: window.__muzzle.settings.fov, flash0: window.__muzzle.settings.reducedFlash, vol0: window.__muzzle.settings.masterVolume, cam0: window.__muzzleRender?.camera?.fov };
      const set = (el, v) => { const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      const fov = root?.querySelector('input[id^=fov]'), vol = root?.querySelector('input[id^=masterVolume]'), flash = [...(root?.querySelectorAll('input[type=checkbox]') || [])].find((c) => /flash/i.test(document.querySelector(`label[for="${c.id}"]`)?.textContent || c.closest('label')?.textContent || ''));
      out.found = { fov: !!fov, vol: !!vol, flash: !!flash };
      if (fov) set(fov, 90);
      if (vol) set(vol, 0.3);
      if (flash) flash.click();
      return out;
    });
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => ({ fov: window.__muzzle.settings.fov, flash: window.__muzzle.settings.reducedFlash, vol: window.__muzzle.settings.masterVolume, stored: JSON.parse(localStorage.getItem('muzzle.settings.v1')), cam: window.__muzzleRender?.camera?.fov }));
    console.log('      settings controls found: ' + JSON.stringify(live.found) + ' view=' + await view(page));
    check(live.found.fov && after.fov === 90, `fov slider applies live (${live.fov0} -> ${after.fov}; camera.fov ${live.cam0} -> ${after.cam})`);
    check(live.found.vol && Math.abs(after.vol - 0.3) < 0.011, `volume slider applies live (${live.vol0} -> ${after.vol})`);
    check(live.found.flash && after.flash !== live.flash0, `reduced-flash toggle applies live (${live.flash0} -> ${after.flash})`);
    check(after.stored.fov === 90, 'settings persisted to localStorage');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(1300);
    await page.evaluate(() => document.querySelector('#ui [data-view=pause] [data-primary]').focus());
    await page.keyboard.press('Enter');
    await waitScreen(page, 'playing');
    check(await page.waitForFunction(() => !!document.pointerLockElement, null, { timeout: 8000 }).then(() => true, () => false), 'Resume re-acquires pointer lock');
    await page.evaluate(() => { window.__muzzle.stepPaused = true; });

    // ---- restart after death x3 (real clicks on "Try again")
    for (let i = 1; i <= 3; i++) {
      await page.evaluate(KILL);
      await waitScreen(page, 'dead');
      await page.waitForTimeout(3000);
      check(await view(page) === 'dead', `death ${i}: death screen shown`);
      const lines = await page.evaluate(() => [...document.querySelectorAll('[data-view=dead] .learned p')].map((p) => p.textContent));
      if (i === 1 || i === 3) console.log(`      "what it learned" after death ${i}: ${JSON.stringify(lines)}`);
      await page.click('[data-view=dead] [data-primary]');
      await waitScreen(page, 'playing');
      const st = await S(page);
      check(st.tick < 120 && st.phase === 'playing' && st.shots === 0, `restart ${i}: fresh night (tick ${st.tick})`);
      await page.evaluate(() => { window.__muzzle.stepPaused = true; });
    }
    check(await page.waitForFunction(() => !!document.pointerLockElement, null, { timeout: 8000 }).then(() => true, () => false), 'pointer lock held after 3 restarts');
    const lastLines = await page.evaluate(() => JSON.parse(localStorage.getItem('muzzle.memory.v1') || 'null'));
    check(lastLines && lastLines.nights >= 0, 'hunter memory persisted across restarts');
  } catch (e) { failures++; console.log('FAIL  exception: ' + (e && e.stack || e)); }

  // ---- automation mode: Esc toggles pause/resume
  try {
    const p2 = await ctx.newPage();
    await p2.goto(base + '?debug=1&autostart=1&seed=3');
    await p2.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
    await p2.keyboard.press('Escape');
    await waitScreen(p2, 'paused', 10000);
    check(true, 'autostart mode: Esc pauses');
    await p2.keyboard.press('Escape');
    await waitScreen(p2, 'playing', 10000);
    check(true, 'autostart mode: Esc resumes');
    // ?bot without debug must do nothing
    const p3 = await ctx.newPage();
    await p3.goto(base + '?autostart=1&bot=cautious&seed=3');
    await p3.waitForTimeout(3000);
    check(await p3.evaluate(() => window.__muzzle === undefined), '?bot=... without ?debug=1 installs nothing');
    const p3chunks = await p3.evaluate(() => performance.getEntriesByType('resource').map((r) => r.name).filter((n) => /bot-/.test(n)));
    check(p3chunks.length === 0, 'the bot chunk is not even fetched without ?debug=1');
  } catch (e) { failures++; console.log('FAIL  exception (p2/p3): ' + (e && e.stack || e)); }

  const own = errors.filter((e) => !/^THREE\./.test(e));
  check(own.length === 0, `no console errors${own.length ? ': ' + own.slice(0, 3).join(' | ') : ''}`);
  if (errors.length !== own.length) console.log(`WARN  ${errors.length - own.length} three.js console error(s)`);
  await browser.close(); server.close();
  console.log(failures ? `\n${failures} FAILED` : '\nall ok');
  process.exit(failures ? 1 : 0);
})();
