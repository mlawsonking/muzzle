/**
 * Browser regression checks from hostile QA pass 2 that need real layout, a real cross-origin frame or real Web Audio
 * (the rest is in tests/game-faults.test.ts and tests/focus.test.ts). On the BUILT game:
 *   npm run build && node scripts/qa-browser.cjs [--dist dir]
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const di = process.argv.indexOf('--dist');
const DIST = path.resolve(di >= 0 ? process.argv[di + 1] : path.join(__dirname, '..', 'dist'));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
let failures = 0;
const check = (ok, msg) => { if (!ok) failures++; console.log((ok ? 'ok    ' : 'FAIL  ') + msg); };

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/hub') { // framed as the games hub does it; localhost and 127.0.0.1 are different origins
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><body style="margin:0"><button id="b">hub</button><iframe id="g" style="width:100%;height:500px;border:0" src="http://127.0.0.1:${server.address().port}/?debug=1" sandbox="allow-scripts allow-same-origin allow-pointer-lock" allow="fullscreen"></iframe>`);
    return;
  }
  const file = path.join(DIST, u.pathname === '/' ? 'index.html' : u.pathname);
  if (!file.startsWith(DIST) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const meta = { warningsAck: 1, nightsPlayed: 3, deaths: 1, wins: 0, bestTime: null, onboarded: true, hints: {}, descents: 1 };
  const open = async (url, viewport) => {
    const ctx = await browser.newContext({ viewport });
    const errors = [];
    await ctx.addInitScript((m) => { try { localStorage.setItem('muzzle.meta.v1', m); localStorage.setItem('muzzle.settings.v1', '{"quality":"low"}'); } catch { /* the hub page */ } }, JSON.stringify(meta));
    const page = await ctx.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(url);
    let f = page.mainFrame();
    if (url.includes('/hub')) for (let i = 0; i < 100; i++) { f = page.frames().find((x) => x.url().startsWith('http://127.0.0.1')) ?? f; if (f !== page.mainFrame()) break; await page.waitForTimeout(100); }
    await f.waitForFunction(() => window.__muzzle?.ready, null, { timeout: 60000 });
    return { ctx, page, f, errors };
  };
  try {
    // ---- a short window: every title button can be clicked, the foot is not over the menu
    for (const [width, height] of [[640, 360], [1280, 480], [1280, 560], [1280, 625]]) {
      const { ctx, f, errors } = await open(`http://127.0.0.1:${port}/?debug=1`, { width, height });
      const covered = await f.evaluate(() => [...document.querySelectorAll('[data-view=title] button')].filter((b) => {
        b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect();
        return b.offsetParent && !b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }).map((b) => b.textContent));
      check(!covered.length && !errors.length, `title at ${width}x${height}: every button can be clicked (covered: ${covered.join(', ') || 'none'})`);
      await ctx.close();
    }
    // ---- a narrow window: hint and objective lines wrap instead of running off the edges
    for (const [width, height] of [[640, 360], [400, 700], [1280, 720]]) {
      const { ctx, f } = await open(`http://127.0.0.1:${port}/?debug=1`, { width, height });
      const out = await f.evaluate(() => {
        document.querySelector('#ui .hud').classList.add('on');
        const box = (sel, text) => { const e = document.querySelector(sel); e.textContent = text; if (sel.includes('objective')) e.style.fontSize = '15px'; return e.getBoundingClientRect(); };
        const bs = [box('#ui .teach', 'Click to fire. The flash is the only light you have, and every shot tells it where you are.'),
          box('#ui .teach', 'Throw all three to power the lift. Relay doors: two amber lights, a yellow letter.'), box('#ui .objective', 'POWER RESTORED · CALL THE LIFT')];
        const two = box('#ui .teach', 'That is all the light there is.\nWalk by what you remember.');
        return { off: bs.filter((r) => r.left < 0 || r.right > innerWidth || r.bottom > innerHeight).length, lines: Math.round(two.height / parseFloat(getComputedStyle(document.querySelector('#ui .teach')).lineHeight)) };
      });
      check(out.off === 0 && out.lines === 2, `HUD lines at ${width}x${height}: none runs off the window (${out.off} did), a two-line text is still two lines (${out.lines})`);
      await ctx.close();
    }
    // ---- in the hub's frame: no focus error, and the keyboard still works
    {
      const { ctx, page, f, errors } = await open(`http://localhost:${port}/hub`, { width: 1000, height: 640 });
      await page.waitForTimeout(500);
      check(!errors.length, `hub frame: nothing in the console on load (${errors.join(' | ') || 'clean'})`);
      await page.evaluate(() => document.getElementById('g').focus());
      await page.waitForTimeout(200);
      check(await f.evaluate(() => document.hasFocus() && document.activeElement?.textContent === 'Begin'), 'hub frame: Begin has the focus once the frame does');
      await page.click('#b'); await page.keyboard.press('Tab'); await page.waitForTimeout(200);
      check(await f.evaluate(() => document.hasFocus() && document.querySelector('[data-view=title]').contains(document.activeElement)), 'hub frame: Tab from the hub lands on a title button');
      check(!errors.length, `hub frame: still nothing in the console (${errors.join(' | ') || 'clean'})`);
      await ctx.close();
    }
    // ---- the tab hidden while the sound is still waking up: it must not run on unseen
    {
      const { ctx, page, f } = await open(`http://127.0.0.1:${port}/?debug=1`, { width: 900, height: 620 });
      await f.evaluate(() => {
        let v = 'visible';
        Object.defineProperty(document, 'visibilityState', { get: () => v }); Object.defineProperty(document, 'hidden', { get: () => v === 'hidden' });
        window.__vis = (x) => { v = x; document.dispatchEvent(new Event('visibilitychange')); };
      });
      await page.mouse.click(450, 20);
      await f.evaluate(() => window.__muzzle.game.audio.resume());
      await page.waitForTimeout(800);
      let ran = 0;
      for (let i = 0; i < 6; i++) {
        await f.evaluate(() => window.__vis('hidden')); await page.waitForTimeout(500);
        await f.evaluate(() => window.__vis('visible')); await page.waitForTimeout(600);
        await page.mouse.click(450, 20); // a press wakes the sound ...
        await f.evaluate(() => window.__vis('hidden')); // ... and the tab is gone before the device has started
        await page.waitForTimeout(700);
        if (await f.evaluate(() => window.__muzzleAudio.context.state) === 'running') ran++;
        await f.evaluate(() => window.__vis('visible'));
      }
      check(ran === 0, `sound woken and the tab hidden at once: running unseen in ${ran} of 6 tries`);
      await ctx.close();
    }
  } finally { await browser.close(); server.close(); }
  console.log(failures ? `${failures} FAILED` : 'all ok');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
