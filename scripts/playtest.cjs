/**
 * Integrated play-test: a bot from src/bot drives the LIVE built game (?debug=1&autostart=1&bot=...), in headless
 * Chromium with software GL, to win / death / limit. Records outcome, sim time, shots, relays, console problems,
 * audio + renderer debug info, JS heap, and captures evidence screenshots at the interesting moments.
 *
 *   npm run build && node scripts/playtest.cjs [--seeds 1-6] [--bot cautious] [--max 900] [--par 3] [--chunk 120]
 *                                              [--snap dir (run the headless comparison from this source snapshot)] [--shots] [--dist dir (serve a snapshot of dist/)] [--quality low|medium|high] [--out docs/screens]
 * Also compares each live result with the headless sim for the same seed (npx tsx scripts/sim.ts --verbose):
 * they must be identical, otherwise presentation code is leaking into the sim (determinism break).
 * Writes scripts/playtest-result.json. Screens (with --shots): docs/screens/play-*.png, first seed to produce each.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.resolve(ROOT, (() => { const i = process.argv.indexOf('--dist'); return i >= 0 ? process.argv[i + 1] : 'dist'; })());
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml' };
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
/** "1-6" or "4,8,11" */
const SEEDS = arg('seeds', '1-6').split(',').flatMap((t) => { const [a, b] = t.split('-').map(Number); return Array.from({ length: (b ?? a) - a + 1 }, (_, i) => a + i); });
const BOT = arg('bot', 'cautious');
const MAX_S = Number(arg('max', '900'));
const PAR = Number(arg('par', '3'));
const CHUNK = Number(arg('chunk', '120'));
const SHOTS = argv.includes('--shots');
const QUALITY = arg('quality', '');
const SNAP = arg('snap', '');
const OUT = path.resolve(ROOT, arg('out', 'docs/screens'));
const SUB = '/games/muzzle/';
const ARGS = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-precise-memory-info', '--js-flags=--expose-gc', '--autoplay-policy=no-user-gesture-required'];

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url.split('?')[0]);
      if (!url.startsWith(SUB)) { res.writeHead(404); res.end(); return; }
      let file = path.join(DIST, url.slice(SUB.length) || 'index.html');
      if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** in-page stepping helper: advance up to n ticks one at a time, stop at the first wanted trigger */
const INSTALL = () => {
  const m = window.__muzzle;
  const seen = new Set();
  try { m.overlay(false, false); } catch {}
  // the renderer's own debug stats box (bottom-left, z-index 50) is not part of the game picture
  const st = document.createElement('style'); st.textContent = 'body > div[style*="monospace"]{display:none!important}'; document.head.appendChild(st);
  window.__pt = {
    run(n, want) {
      const out = { ticks: 0, trig: null, info: null };
      for (let i = 0; i < n && m.world.phase === 'playing'; i++) {
        const w = m.world, p = w.player, h = w.hunters[0];
        const evs = m.step(1);
        out.ticks++;
        const hit = (name, info) => { if (!out.trig && want.includes(name) && !seen.has(name)) { seen.add(name); out.trig = name; out.info = info || null; } };
        for (const e of evs) {
          if (e.type === 'shot') {
            hit('first-shot');
            if (h) {
              const dx = h.pos.x - p.pos.x, dz = h.pos.z - p.pos.z, d = Math.hypot(dx, dz);
              const fx = -Math.sin(p.yaw), fz = -Math.cos(p.yaw);
              if (d < 10 && (d < 1 || (dx * fx + dz * fz) / d > 0.6) && w.level.collision.lineOfSight(p.pos, h.pos)) hit('shot-near', { d });
            }
          } else if (e.type === 'hunter-mode' && e.to === 'charge') hit('charge');
          else if (e.type === 'hunter-stagger') hit('stagger');
          else if (e.type === 'lift' && e.phase === 'moving') hit('lift-called');
          else if (e.type === 'lift' && e.phase === 'open') hit('lift-open');
          else if (e.type === 'player-death') hit('death');
          else if (e.type === 'win') hit('win');
        }
        if (!out.trig && p.interact.kind === 'relay' && p.interact.progress > 0.9) hit('relay-hold');
        if (out.trig) break;
      }
      return out;
    },
    snap() {
      const s = m.getState();
      const a = window.__muzzleAudio && window.__muzzleAudio.getDebugInfo ? window.__muzzleAudio.getDebugInfo() : null;
      const r = window.__muzzleRender ? { calls: window.__muzzleRender.stats.calls, tris: window.__muzzleRender.stats.triangles, cpuMs: window.__muzzleRender.stats.cpuMs, frameMs: window.__muzzleRender.stats.frameMs, quality: window.__muzzleRender.quality } : null;
      return { s, a: a ? { state: a.state, voices: a.voices, headVoices: a.headVoices, peakVoices: a.peakVoices, sustained: a.sustained, reverbSlots: a.reverbSlots, buffersBuilt: a.buffersBuilt } : null, r };
    },
    heap() { try { if (window.gc) window.gc(); return performance.memory ? performance.memory.usedJSHeapSize : null; } catch { return null; } },
  };
};

const frame = (page, n = 1) => page.evaluate((n) => new Promise((res) => { let k = 0; const f = () => (++k >= n ? res() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);

const captured = new Set();
const WANT_SHOTS = ['first-shot', 'shot-near', 'charge', 'stagger', 'relay-hold', 'lift-open', 'death', 'win'];
const shotPath = (name) => path.join(OUT, `play-${name}.png`);

async function playSeed(browser, base, seed) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  if (QUALITY) await ctx.addInitScript((q) => { try { localStorage.setItem('muzzle.settings.v1', JSON.stringify({ quality: q })); } catch {} }, QUALITY);
  const page = await ctx.newPage();
  const problems = [], exceptions = [], netOut = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => exceptions.push(String(e)));
  page.on('request', (r) => { try { if (new URL(r.url()).origin !== new URL(base).origin && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) netOut.push(r.url()); } catch {} });
  const t0 = Date.now();
  await page.goto(`${base}?debug=1&autostart=1&paused=1&bot=${BOT}&seed=${seed}`);
  await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 90000 });
  await page.evaluate(INSTALL);
  const botOk = await page.evaluate(() => window.__muzzle.game.opts.botDriver !== undefined);
  const heap0 = await page.evaluate(() => window.__pt.heap());
  const samples = [];
  const maxTicks = Math.round(MAX_S * 60);
  const captureNames = [];
  let outcome = 'timeout';
  let lastSample = -1e9;
  while (true) {
    const want = SHOTS ? WANT_SHOTS.filter((n) => !captured.has(n)) : [];
    const r = await page.evaluate(([n, want]) => window.__pt.run(n, want), [CHUNK, want]);
    const snap = await page.evaluate(() => window.__pt.snap());
    if (snap.s.time - lastSample >= 10) {
      lastSample = snap.s.time;
      samples.push({ t: +snap.s.time.toFixed(1), heap: await page.evaluate(() => window.__pt.heap()), audio: snap.a, render: snap.r });
    }
    if (r.trig && SHOTS) {
      captured.add(r.trig);
      if (r.trig === 'death') {
        // the renderer's death clock advances at most 1/30 s per rendered frame (software GL: seconds per frame), so freeze
        // it at the wanted moments, UI hidden for the sequence, then show the real death screen
        await page.evaluate(() => { document.getElementById('ui').style.visibility = 'hidden'; });
        for (const [label, ms] of [['150ms', 150], ['700ms', 700], ['1600ms', 1600]]) {
          await page.evaluate((ms) => new Promise((resolve) => {
            const R = window.__muzzleRender; R.freezeDeath = false; let n = 0;
            const f = () => { if (R.death.dnow - R.death.deathAt >= ms / 1000 || ++n > 600) { R.freezeDeath = true; resolve(); } else requestAnimationFrame(f); };
            requestAnimationFrame(f);
          }), ms);
          await frame(page, 2);
          await page.screenshot({ path: shotPath(`death-${label}`) });
        }
        await page.evaluate(() => { window.__muzzleRender.freezeDeath = false; document.getElementById('ui').style.visibility = ''; });
        await page.waitForTimeout(6000);
        await frame(page, 2);
        await page.screenshot({ path: shotPath('death-screen') });
        captureNames.push('death-150ms/700ms/1600ms', 'death-screen');
      } else if (r.trig === 'win') {
        await page.waitForTimeout(3000);
        await frame(page, 2);
        await page.screenshot({ path: shotPath('win-screen') });
        captureNames.push('win-screen');
      } else {
        await frame(page, 2);
        await page.screenshot({ path: shotPath(r.trig) });
        captureNames.push(r.trig);
      }
    }
    if (snap.s.phase !== 'playing') { outcome = snap.s.phase === 'won' ? 'won' : 'dead'; break; }
    if (snap.s.tick >= maxTicks) break;
    if (!r.trig) await frame(page, 1);
  }
  const fin = await page.evaluate(() => ({ s: window.__muzzle.getState(), st: window.__muzzle.world.stats, screen: window.__muzzle.getState().screen, heap: window.__pt.heap() }));
  await ctx.close();
  return {
    seed, outcome, time: +fin.s.time.toFixed(1), shots: fin.st.shots, hits: fin.st.hunterHits, relays: fin.st.relays, botDriven: botOk,
    wallS: Math.round((Date.now() - t0) / 1000), heap0, heapEnd: fin.heap, samples, captured: captureNames,
    problems: [...new Set(problems)].slice(0, 8), problemCount: problems.length, exceptions, netOut,
  };
}

function headless() {
  const out = cp.execFileSync('npx', ['tsx', 'scripts/sim.ts', '--runs', String(Math.max(...SEEDS) - Math.min(...SEEDS) + 1), '--seed', String(Math.min(...SEEDS)), '--bot', BOT, '--max', String(MAX_S), '--verbose'], { cwd: SNAP ? path.resolve(SNAP) : ROOT, encoding: 'utf8' });
  const m = {};
  for (const l of out.split('\n')) {
    const x = /^seed (\d+): (\w+) at ([\d.]+)s relays=(\d+) shots=(\d+) hits=(\d+)/.exec(l);
    if (x) m[x[1]] = { outcome: x[2], time: +x[3], relays: +x[4], shots: +x[5], hits: +x[6] };
  }
  return m;
}

/** the same headless harness, but inside Chromium: isolates presentation from the JS engine (Node and Chromium differ in Math.sin/atan2/pow bits) */
async function chromiumHarness(browser) {
  const root = SNAP ? path.resolve(SNAP) : ROOT;
  const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));
  const entry = path.join(require('node:os').tmpdir(), 'muzzle-parity-entry.ts');
  fs.writeFileSync(entry, `import { makeBot, runEpisode } from ${JSON.stringify(path.join(root, 'src/bot'))};
(window as any).runSeed = (seed: number, bot: string, max: number) => { const r = runEpisode(makeBot(bot, seed), { seed, maxSeconds: max }); return { outcome: r.outcome, time: +r.time.toFixed(1), shots: r.shots, hits: r.hunterHits, relays: r.relays }; };`);
  const out = await esbuild.build({ entryPoints: [entry], bundle: true, write: false, format: 'iife', target: 'es2022' });
  const page = await browser.newPage();
  await page.addScriptTag({ content: out.outputFiles[0].text });
  const res = {};
  for (const sd of SEEDS) res[sd] = await page.evaluate(([sd, b, m]) => window.runSeed(sd, b, m), [sd, BOT, MAX_S]);
  await page.close();
  return res;
}

(async () => {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error('dist/ missing: run npm run build');
  fs.mkdirSync(OUT, { recursive: true });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}${SUB}`;
  const browser = await chromium.launch({ args: ARGS });
  const results = [];
  const queue = [...SEEDS];
  const worker = async () => {
    for (let seed; (seed = queue.shift()) !== undefined;) {
      try { const r = await playSeed(browser, base, seed); results.push(r); console.log(`seed ${seed}: ${r.outcome} t=${r.time}s shots=${r.shots} relays=${r.relays} wall=${r.wallS}s problems=${r.problemCount} exceptions=${r.exceptions.length}`); }
      catch (e) { console.log(`seed ${seed}: HARNESS ERROR ${e && e.message}`); results.push({ seed, outcome: 'harness-error', error: String(e && e.message) }); }
      if (SHOTS) await new Promise((r) => setTimeout(r, 0));
    }
  };
  await Promise.all(Array.from({ length: Math.min(PAR, SEEDS.length) }, worker));
  await browser.close();
  server.close();
  results.sort((a, b) => a.seed - b.seed);

  const hl = headless();
  const b2 = await chromium.launch();
  const ch = await chromiumHarness(b2);
  await b2.close();
  let mismatches = 0, nodeMismatch = 0;
  console.log('\nseed | live outcome t shots hits relays | chromium harness (no presentation) | match | node harness | heap MB start->end | voices max (peak) | draws | probs');
  for (const r of results) {
    const h = ch[r.seed], nh = hl[r.seed];
    const same = (x) => x && r.outcome === x.outcome && Math.abs(r.time - x.time) < 0.06 && r.shots === x.shots && r.hits === x.hits && r.relays === x.relays;
    const match = same(h);
    if (!match) mismatches++;
    if (!same(nh)) nodeMismatch++;
    r.headless = h; r.nodeHeadless = nh; r.match = !!match; r.nodeMatch = !!same(nh);
    const vmax = Math.max(0, ...(r.samples || []).map((s) => (s.audio ? s.audio.voices : 0)));
    const pk = Math.max(0, ...(r.samples || []).map((s) => (s.audio ? s.audio.peakVoices : 0)));
    const calls = Math.max(0, ...(r.samples || []).map((s) => (s.render ? s.render.calls : 0)));
    console.log(`${r.seed} | ${r.outcome} ${r.time}s ${r.shots} ${r.hits} ${r.relays} | ${h ? `${h.outcome} ${h.time}s ${h.shots} ${h.hits} ${h.relays}` : 'n/a'} | ${match ? 'YES' : 'NO'} | ${nh ? `${nh.outcome} ${nh.time}s ${nh.shots}` : 'n/a'}${r.nodeMatch ? '' : ' (differs)'} | ${r.heap0 ? (r.heap0 / 1e6).toFixed(0) : '?'}->${r.heapEnd ? (r.heapEnd / 1e6).toFixed(0) : '?'} | ${vmax} (${pk}) | ${calls} | ${r.problemCount}/${r.exceptions.length}/${(r.netOut || []).length}`);
  }
  console.log(mismatches ? `\nDETERMINISM MISMATCH live vs same-engine headless in ${mismatches} seed(s): presentation code is affecting the sim` : '\nlive == same-engine headless harness for every seed (presentation does not touch the sim)');
  console.log(`vs Node headless: ${SEEDS.length - nodeMismatch}/${SEEDS.length} identical; the rest are JS-engine Math differences (see scripts/engine-parity.cjs), not presentation`);
  fs.writeFileSync(path.join(__dirname, 'playtest-result.json'), JSON.stringify(results, null, 1));
  process.exit(mismatches ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
