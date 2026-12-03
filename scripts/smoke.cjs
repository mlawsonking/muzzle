/**
 * Headless Chromium smoke test of the BUILT game (run `npm run build` first).
 * Serves dist/ under a sub-path, loads ?debug=1&autostart=1, drives input through
 * window.__muzzle, fails on console errors, and saves screenshots to docs/screens/.
 * Usage: npm run smoke
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(ROOT, 'docs', 'screens');
const SUB = '/some/sub/path/'; // proves base: './' works under any sub-path
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml' };

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url.split('?')[0]);
      if (!url.startsWith(SUB)) { res.writeHead(404); res.end(); return; }
      let file = path.join(DIST, url.slice(SUB.length) || 'index.html');
      if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function check(cond, msg) { if (!cond) throw new Error('SMOKE FAIL: ' + msg); console.log('ok  ' + msg); }

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error('dist/ missing: run npm run build');
  fs.mkdirSync(OUT, { recursive: true });
  const server = await serve();
  const port = server.address().port;
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('requestfailed', (r) => errors.push('request failed: ' + r.url()));
  try {
    await page.goto(`http://127.0.0.1:${port}${SUB}?debug=1&autostart=1&seed=7`);
    await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 15000 });
    const s0 = await page.evaluate(() => window.__muzzle.getState());
    check(s0.screen === 'playing' && s0.phase === 'playing', `autostarted into play (screen=${s0.screen})`);
    check(s0.player.room === 'lobby', 'player spawns in the lift lobby');

    // real-time movement: walk forward (east, toward the spine) for ~2 s
    await page.evaluate(() => window.__muzzle.setInput({ moveZ: 1 }));
    await page.waitForTimeout(2000);
    await page.evaluate(() => window.__muzzle.setInput({}));
    const s1 = await page.evaluate(() => window.__muzzle.getState());
    check(s1.tick > s0.tick + 30, `sim advanced in real time (${s0.tick} -> ${s1.tick} ticks)`);
    check(s1.player.x - s0.player.x > 1.0, `player walked east ${(s1.player.x - s0.player.x).toFixed(2)} m`);

    // a shot via pulse
    await page.evaluate(() => window.__muzzle.pulse('fire'));
    await page.waitForFunction(() => window.__muzzle.getState().shots >= 1, null, { timeout: 5000 });
    const s2 = await page.evaluate(() => window.__muzzle.getState());
    check(s2.player.mag === 11, 'one shot fired, magazine 11');

    // deterministic stepping for screenshots
    await page.evaluate(() => { window.__muzzle.stepPaused = true; });

    // 1) fullbright overview of the machine hall
    await page.evaluate(() => { const m = window.__muzzle; m.teleport(53.2, 25.0); m.look(-0.78, -0.12); m.fullbright(true); m.step(40); });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT, 'fullbright-machine-hall.png') });

    // 2) the same view in the dark, then during a muzzle flash (sim paused mid-flash)
    await page.evaluate(() => { const m = window.__muzzle; m.fullbright(false); m.teleport(13, 27.5); m.look(-Math.PI / 2, 0); m.step(1); });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT, 'dark-spine.png') });
    await page.evaluate(() => { const m = window.__muzzle; m.pulse('fire'); m.step(1); });
    const s3 = await page.evaluate(() => window.__muzzle.getState());
    check(s3.player.flash > 0.08, `muzzle flash active (${s3.player.flash.toFixed(3)} s left)`);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT, 'muzzle-flash-spine.png') });

    // brightness check: flash frame must be much brighter than the dark frame
    const lum = async (file) => page.evaluate(async (b64) => {
      const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data; let s = 0;
      for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
      return s / (d.length / 4) / 3;
    }, fs.readFileSync(file).toString('base64'));
    const dark = await lum(path.join(OUT, 'dark-spine.png'));
    const lit = await lum(path.join(OUT, 'muzzle-flash-spine.png'));
    check(lit > dark + 10, `flash frame brighter than dark frame (mean luma ${dark.toFixed(1)} -> ${lit.toFixed(1)})`);

    // let the flash expire
    await page.evaluate(() => window.__muzzle.step(10));
    const s4 = await page.evaluate(() => window.__muzzle.getState());
    check(s4.player.flash === 0, 'flash ends within ~90 ms of sim time');

    check(errors.length === 0, `no console errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
    console.log('SMOKE PASS');
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
