/**
 * Rendering screenshots of the BUILT game (run `npm run build` or `npx vite build` first).
 * Headless Chromium (SwiftShader), ?debug=1&autostart=1, sim stepped deterministically.
 * For each location: a dark frame, the flash frame, then +3, +10, +30, +90 ticks of afterimage.
 * Also: second shot through the first shot's smoke, reduced-flash mode, an afterimage under a
 * camera turn, the death sequence, and per-tier draw-call/triangle counts of a flash frame.
 * Usage: node scripts/shots.cjs [--only name] [--quality low|medium|high] [--stats]
 *                               [--extra "&memreproj=0"] [--prefix tag-]
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(ROOT, 'docs', 'screens');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml' };
const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const only = arg('--only', null);
const quality = arg('--quality', 'medium');
const statsOnly = args.includes('--stats');
const extraQ = arg('--extra', '');
const prefix = arg('--prefix', '');

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url.split('?')[0]);
      let file = path.join(DIST, url === '/' ? 'index.html' : url.slice(1));
      if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const LOCATIONS = [
  { name: 'spine', x: 12.6, z: 27.5, yaw: -Math.PI / 2, pitch: -0.03, hunter: [37.6, 26.7] },
  { name: 'spine-8m', x: 12.6, z: 27.5, yaw: -Math.PI / 2, pitch: -0.03, hunter: [20.6, 26.6] },
  { name: 'spine-2m', x: 12.6, z: 27.5, yaw: -Math.PI / 2, pitch: 0.05, hunter: [14.6, 27.5] },
  { name: 'machine-hall', x: 53.2, z: 24.6, yaw: -0.85, pitch: 0.06, hunter: [55.4, 19.5] },
  { name: 'anechoic', x: 27.4, z: 37.4, yaw: -2.25, pitch: 0.02 },
  { name: 'flooded', x: 45.2, z: 41.0, yaw: -2.2, pitch: -0.1 },
  { name: 'galley-door', x: 24.6, z: 23.2, yaw: -Math.PI / 2 + 0.12, pitch: -0.02 },
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const server = await serve();
  const port = server.address().port;
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const errors = [];
  const open = async (extra = '') => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/AudioContext|toNonIndexed|GPU stall|swiftshader|WebGL-|Automatic fallback|useProgram/i.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`http://127.0.0.1:${port}/?debug=1&autostart=1&seed=7&quality=${quality}${extra}`);
    await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
    await page.evaluate(() => { window.__muzzle.stepPaused = true; });
    await page.waitForTimeout(1500); // lazy creature/viewmodel modules
    return page;
  };
  const frames = (page, n = 2) => page.evaluate((n) => new Promise((r) => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
  const shot = async (page, file) => { file = prefix + file; await frames(page, 2); await page.screenshot({ path: path.join(OUT, file) }); if (!file.includes('seq-tmp')) console.log('  ' + file); };
  const lum = async (page, file) => page.evaluate(async (b64) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data; let s = 0, mx = 0;
    for (let i = 0; i < d.length; i += 4) { const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; s += l; if (l > mx) mx = l; }
    return { mean: s / (d.length / 4), max: mx };
  }, fs.readFileSync(path.join(OUT, prefix + file)).toString('base64'));
  const place = (page, L) => page.evaluate((L) => {
    const m = window.__muzzle;
    if (m.getState().phase !== 'playing') { m.game.restart(); m.stepPaused = true; }
    m.setInput({});
    m.teleport(L.x, L.z, L.yaw); m.look(L.yaw, L.pitch);
    if (L.hunter) m.teleportHunter(L.hunter[0], L.hunter[1]); else m.teleportHunter(68.5, 36);
    const h = m.world.hunters[0];
    if (h && L.hunter) { const f = Math.atan2(-(L.x - h.pos.x), -(L.z - h.pos.z)); h.facing = h.prevFacing = f; }
    m.step(1);
    m.look(L.yaw, L.pitch);
  }, L);

  try {
    if (args.includes('--seq')) {
      // photosensitivity check: mean luma of every tick after a shot (normal, then reduced)
      const page = await open(extraQ);
      for (const reduced of [false, true]) {
        await page.evaluate((r) => { const g = window.__muzzle.game; g.applySettings({ ...g.settings, reducedFlash: r }); }, reduced);
        await place(page, LOCATIONS[0]);
        await page.evaluate(() => { const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(280); });
        await shot(page, 'seq-tmp.png');
        const seq = [(await lum(page, 'seq-tmp.png')).mean.toFixed(1)];
        await page.evaluate(() => { const m = window.__muzzle; m.pulse('fire'); m.step(1); });
        for (let i = 0; i < 40; i++) {
          await shot(page, 'seq-tmp.png');
          seq.push((await lum(page, 'seq-tmp.png')).mean.toFixed(1));
          await page.evaluate(() => window.__muzzle.step(1));
        }
        console.log(`${reduced ? 'reduced' : 'normal '} mean luma per tick (pre, +0..+39): ${seq.join(' ')}`);
      }
      fs.unlinkSync(path.join(OUT, prefix + 'seq-tmp.png'));
      await page.close();
    } else if (statsOnly) {
      const page = await open(extraQ);
      for (const L of LOCATIONS) {
        await place(page, L);
        await page.evaluate(() => { window.__muzzle.step(60); });
        await frames(page, 3);
        const d = await page.evaluate(() => window.__muzzleRender.stats);
        await page.evaluate(() => { window.__muzzle.pulse('fire'); window.__muzzle.step(1); });
        await frames(page, 3);
        const s = await page.evaluate(() => window.__muzzleRender.flashStats);
        console.log(`[${quality}] ${L.name}: dark calls ${d.calls} tris ${d.triangles} | flash ${JSON.stringify(s)}`);
      }
      await page.close();
    } else {
      const page = await open(extraQ);
      for (const L of LOCATIONS) {
        if (only && only !== L.name) continue;
        console.log(L.name);
        await place(page, L);
        await page.evaluate(() => window.__muzzle.step(280));
        await place(page, L);
        await shot(page, `${L.name}-dark.png`);
        await page.evaluate(() => { window.__muzzle.pulse('fire'); window.__muzzle.step(1); });
        await shot(page, `${L.name}-0-flash.png`);
        const hs = await page.evaluate(() => window.__muzzle.getState().hunter);
        if (L.hunter) console.log(`  hunter at ${hs.x.toFixed(1)}, ${hs.z.toFixed(1)} (${hs.mode})`);
        // it moves on (and must not kill the camera): the afterimage keeps it where it was
        if (L.hunter) await page.evaluate(() => window.__muzzle.teleportHunter(68.5, 36));
        let t = 0;
        for (const n of [3, 10, 30, 90]) {
          await page.evaluate((k) => window.__muzzle.step(k), n - t); t = n;
          await shot(page, `${L.name}-${n}.png`);
        }
      }
      if (!only || only === 'smoke') {
        console.log('second shot through the first shot\'s smoke');
        await place(page, { x: 26.0, z: 7.8, yaw: -Math.PI / 2 - 0.35, pitch: 0.02 }); // hydrophone lab, looking east
        await page.evaluate(() => { const m = window.__muzzle; m.step(280); m.pulse('fire'); m.step(1); });
        await frames(page, 2);
        await page.evaluate(() => { const m = window.__muzzle; m.step(5); });
        await frames(page, 2);
        await page.evaluate(() => { const m = window.__muzzle; m.step(34); m.pulse('fire'); m.step(1); });
        await shot(page, 'smoke-second-shot.png');
        await page.evaluate(() => window.__muzzle.step(10));
        await shot(page, 'smoke-second-shot-10.png');
      }
      if (!only || only === 'turn') {
        console.log('afterimage under a camera turn');
        const L = LOCATIONS[1];
        await place(page, L);
        await page.evaluate(() => { const m = window.__muzzle; m.step(280); m.pulse('fire'); m.step(1); });
        await frames(page, 2);
        await page.evaluate((L) => { const m = window.__muzzle; m.step(12); m.look(L.yaw + 0.35, L.pitch); }, L);
        await shot(page, 'turn-afterimage.png');
      }
      if (!only || only === 'reduced') {
        console.log('reduced flash');
        await page.evaluate(() => { const g = window.__muzzle.game; g.applySettings({ ...g.settings, reducedFlash: true }); });
        const L = LOCATIONS[0];
        await place(page, L);
        await page.evaluate(() => { const m = window.__muzzle; m.step(280); m.pulse('fire'); m.step(1); });
        await shot(page, 'reduced-0.png');
        let t = 0;
        for (const n of [2, 4, 10, 30, 90]) { await page.evaluate((k) => window.__muzzle.step(k), n - t); t = n; await shot(page, `reduced-${n}.png`); }
        await page.evaluate(() => { const g = window.__muzzle.game; g.applySettings({ ...g.settings, reducedFlash: false }); });
        const r = [];
        for (const f of ['reduced-0.png', 'reduced-2.png', 'reduced-4.png']) r.push(await lum(page, f));
        const a = fs.existsSync(path.join(OUT, prefix + 'spine-0-flash.png')) ? await lum(page, 'spine-0-flash.png') : null;
        console.log(`  mean luma: normal flash ${a ? a.mean.toFixed(1) : '?'}; reduced +0 ${r[0].mean.toFixed(1)}, +2 ${r[1].mean.toFixed(1)}, +4 ${r[2].mean.toFixed(1)}`);
      }
      if (!only || only === 'death') {
        // live kills from different relative positions: the sim's hunter strikes, nothing is injected
        const cases = [
          { name: 'front', p: [20, 27.5, -Math.PI / 2], h: [20.7, 27.5] },
          { name: 'behind', p: [20, 27.5, -Math.PI / 2], h: [19.0, 27.6] },
          { name: 'beside', p: [20, 27.6, -Math.PI / 2], h: [20.05, 26.9] },
          { name: 'doorway', p: [17, 26.95, -Math.PI / 2 + 0.4], h: [17.0, 26.2] },
          { name: 'reload-just-fired', p: [20, 27.5, -Math.PI / 2], h: [21.0, 27.4], fire: true },
        ];
        const until = async (src, label) => {
          // check after every rendered frame, inside the page, and freeze the death clock there
          await page.evaluate((src) => new Promise((resolve) => {
            const p = new Function('d', 'return ' + src);
            const R = window.__muzzleRender;
            R.freezeDeath = false;
            let n = 0;
            const f = () => { if (p(R.death) || ++n > 400) { R.freezeDeath = true; resolve(); } else requestAnimationFrame(f); };
            requestAnimationFrame(f);
          }), src);
          // the UI's death screen fades in on wall time and SwiftShader is slow: hide it for the capture
          await page.evaluate(() => { const u = document.getElementById('ui'); if (u) u.style.visibility = 'hidden'; });
          await page.screenshot({ path: path.join(OUT, `${prefix}death-${label}.png`) });
          await page.evaluate(() => { const u = document.getElementById('ui'); if (u) u.style.visibility = ''; });
          console.log(`  ${prefix}death-${label}.png`);
        };
        for (const c of cases) {
          await page.evaluate(() => { const m = window.__muzzle; if (m.getState().phase !== 'playing') { m.game.restart(); m.stepPaused = true; } window.__muzzleRender.freezeDeath = false; });
          await frames(page, 2);
          const dead = await page.evaluate((c) => {
            const m = window.__muzzle;
            m.teleportHunter(68.5, 36); m.teleport(c.p[0], c.p[1], c.p[2]); m.look(c.p[2], 0); m.step(240);
            // a shot wakes it (all but the last case then wait so no flash is in flight at death)
            m.look(c.p[2], -1.3); m.pulse('fire'); m.step(1); m.look(c.p[2], 0); m.step(c.fire ? 0 : 39);
            if (c.fire) { m.pulse('reload'); m.step(2); }
            m.teleportHunter(c.h[0], c.h[1]);
            for (let i = 0; i < 600 && m.getState().phase === 'playing'; i++) { m.step(1); if (i % 60 === 59) m.teleportHunter(c.h[0], c.h[1]); }
            return m.getState().phase;
          }, c);
          console.log(`  ${c.name}: ${dead}`);
          if (dead !== 'dead') continue;
          await until('d.deathAt >= 0 && d.dnow - d.deathAt >= 130', `${c.name}-wrench`);
          await until('d.deathFlashUsed && d.core > 0.25', `${c.name}-flash`);
          await until('d.deathAt >= 0 && d.dnow - d.deathAt >= 1200', `${c.name}-after`);
          await page.evaluate(() => { window.__muzzleRender.freezeDeath = false; });
        }
      }
      if (!only || only === 'wayfinding') {
        console.log('wayfinding');
        const flashAt = async (L, name, after = []) => {
          await place(page, L);
          await page.evaluate(() => { const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(280); m.pulse('fire'); m.step(1); });
          await shot(page, `${name}.png`);
          let t = 0;
          for (const n of after) { await page.evaluate((k) => window.__muzzle.step(k), n - t); t = n; await shot(page, `${name}-${n}.png`); }
        };
        await flashAt({ x: 6, z: 27.5, yaw: -Math.PI / 2, pitch: 0.0 }, 'way-plan-from-spawn', [10, 30]);
        await flashAt({ x: 8.8, z: 24.6, yaw: -Math.PI / 2, pitch: 0.05 }, 'way-lobby-plan', [10, 30]);
        await flashAt({ x: 31.0, z: 28.4, yaw: 0, pitch: 0.05 }, 'way-spine-plan', [10]);
        const J = [
          ['spine-w', 12.4, 28.6, -Math.PI / 2 + 0.35], ['spine-mid', 40.5, 26.4, -Math.PI / 2 - 0.35], ['ncorr-w', 9, 10.5, -Math.PI / 2 + 0.3],
          ['ncorr-e', 33, 10.5, -Math.PI / 2 - 0.3], ['drain', 13, 47.2, -Math.PI / 2 + 0.3], ['lobby', 6.5, 30.5, -Math.PI / 2 + 0.2],
        ];
        for (const [n, x, z, yaw] of J) await flashAt({ x, z, yaw, pitch: 0.05 }, `way-junction-${n}`);
      }
      const st = await page.evaluate(() => window.__muzzleRender);
      console.log(`last flash frame stats [${quality}]: ${JSON.stringify(st.flashStats)}`);
      await page.close();
    }
    if (errors.length) console.log('console:\n  ' + errors.slice(0, 20).join('\n  '));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
