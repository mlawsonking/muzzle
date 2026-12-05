/**
 * In-game audio smoke test: builds the game with vite into a scratch dir (does not touch dist/),
 * serves it, runs ?debug=1&autostart=1 in headless Chromium (autoplay allowed) for ~60 s of
 * scripted real-time play, samples window.__muzzleAudio.getDebugInfo() and fails on console
 * errors, a non-running context, unbounded or leaking voice counts, or pause handling issues.
 * Usage: node scripts/audio-smoke.cjs [--seconds 60] [--out DIR]
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const SECONDS = Number(opt('--seconds', 60));
const OUT = path.resolve(opt('--out', path.join(os.tmpdir(), 'muzzle-audio-smoke')));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

function check(c, m) { if (!c) { console.log('FAIL ' + m); process.exitCode = 1; } else console.log('ok   ' + m); }

(async () => {
  execSync(`npx vite build --outDir "${OUT}" --emptyOutDir --logLevel warn`, { cwd: ROOT, stdio: 'inherit' });
  const server = http.createServer((req, res) => {
    let f = path.join(OUT, decodeURIComponent(req.url.split('?')[0]));
    if (!f.startsWith(OUT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(OUT, 'index.html');
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); if (m.text().includes('[audio]')) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/?debug=1&autostart=1&seed=11`);
    await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready && window.__muzzleAudio, null, { timeout: 20000 });
    const info = () => page.evaluate(() => window.__muzzleAudio.getDebugInfo());
    await page.waitForTimeout(500);
    let d = await info();
    check(d.state.startsWith('running'), `audio context running (${d.state})`);
    // scripted play: wander the station, run, crouch, fire, reload, use doors
    const plan = [
      [{ moveZ: 1 }, 3000], [{ moveZ: 1, yawDelta: -0.02 }, 1500], [{ moveZ: 1, run: true }, 2500], ['fire'], [{}, 600], ['fire'], [{}, 600], ['fire'],
      [{ moveZ: 1, crouch: true }, 2500], [{ crouch: true }, 4000], ['reload'], [{}, 2200], [{ moveZ: 1, yawDelta: 0.03 }, 3000], ['interact'], [{ moveZ: 1 }, 3000],
      [{ moveX: 1, run: true }, 2500], ['fire'], [{ yawDelta: 0.05 }, 2000], [{ moveZ: -1 }, 2500], ['interact'], [{ moveZ: 1, run: true }, 3000],
    ];
    const samples = [];
    const t0 = Date.now();
    let i = 0;
    while (Date.now() - t0 < (SECONDS - 6) * 1000) {
      const [a, ms] = plan[i++ % plan.length];
      if (typeof a === 'string') await page.evaluate((k) => window.__muzzle.pulse(k), a);
      else await page.evaluate((x) => window.__muzzle.setInput(x), a);
      const end = Date.now() + (ms || 150);
      while (Date.now() < end) { await page.waitForTimeout(Math.min(1000, end - Date.now())); samples.push(await info()); }
      const st = await page.evaluate(() => window.__muzzle.getState());
      if (st.phase !== 'playing') { console.log(`   (${st.phase} at ${((Date.now() - t0) / 1000).toFixed(0)} s: restarting)`); await page.evaluate(() => window.__muzzle.game.restart()); }
    }
    // stand still and let everything ring out
    await page.evaluate(() => window.__muzzle.setInput({}));
    await page.waitForTimeout(4000);
    d = await info();
    const maxV = Math.max(...samples.map((s) => s.voices)), maxH = Math.max(...samples.map((s) => s.headVoices));
    console.log(`   ${samples.length} samples over ${((Date.now() - t0) / 1000).toFixed(0)} s; max spatial voices ${maxV}, max head voices ${maxH}, peak ${d.peakVoices}; end: ${d.voices} spatial / ${d.headVoices} head; slots ${d.reverbSlots}; buffers ${d.buffersBuilt} (${d.buildMs} ms synth); room ${d.listenerRoom}`);
    console.log('   last sounds:', d.last.slice(-6).map((s) => `${s.kind}@${s.db}dB->${s.outDb}dBFS`).join(', '));
    const pres = samples.flatMap((s) => s.presence || []);
    console.log(`   presence (live): ${pres.length} samples, sounding ${pres.filter((p) => p.on).length}, path ${pres.length ? Math.min(...pres.map((p) => p.dist)).toFixed(1) + '..' + Math.max(...pres.map((p) => p.dist)).toFixed(1) : '-'} m, level ${pres.length ? Math.max(...pres.map((p) => p.db)).toFixed(1) : '-'} dBFS max`);
    check(samples.every((s) => Array.isArray(s.presence) && s.ducks && Number.isFinite(s.ducks.world)), 'debug info carries the presence and the ear-fatigue ducks');
    check(samples.every((s) => s.ducks.world >= -12 && s.ducks.hunter >= -8), 'ear fatigue never ducks past ~11 dB (world) / ~7 dB (hunter) in live play');
    check(maxV <= 40 && maxH <= 24, 'voice counts stay within the pools');
    check(d.voices <= 4 && d.headVoices <= 4, 'voices return to (near) baseline after 4 s of stillness');
    check(d.reverbSlots <= 6, 'reverb slots bounded');
    // pause/resume
    await page.evaluate(() => window.__muzzle.game.pause());
    await page.waitForTimeout(800);
    d = await info();
    check(d.state.includes('paused'), `pause reaches the audio engine (${d.state})`);
    await page.evaluate(() => window.__muzzle.game.resume());
    await page.waitForTimeout(800);
    d = await info();
    check(!d.state.includes('paused'), `resume reaches the audio engine (${d.state})`);
    check(errors.length === 0, `no console errors (${errors.length})`);
    for (const e of errors.slice(0, 8)) console.log('   ' + e);
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(2); });
