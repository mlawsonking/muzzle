/**
 * Hosting check of the BUILT game: serves dist/ from a sub-path (default /games/muzzle/) with a strict static server
 * (404 for anything outside it, no SPA fallback), loads it in headless Chromium, and reports bundle sizes (raw / gzip),
 * every request with status, absolute-path or cross-origin requests, 404s, console errors and load timings.
 *   node scripts/hosting-check.cjs [--dist dist] [--sub /games/muzzle/]
 * Exits 1 on a 404, a request outside the sub-path or origin, or a console error.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { chromium } = require('playwright');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const DIST = path.resolve(__dirname, '..', arg('dist', 'dist'));
const SUB = arg('sub', '/games/muzzle/');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
let fail = 0;
const check = (c, m) => { if (c) console.log('ok    ' + m); else { fail++; console.log('FAIL  ' + m); } };

(async () => {
  console.log('bundle (excluding .map):');
  let raw = 0, gz = 0;
  for (const f of walk(DIST).filter((f) => !f.endsWith('.map'))) {
    const b = fs.readFileSync(f), g = zlib.gzipSync(b, { level: 9 }).length;
    raw += b.length; gz += g;
    console.log(`  ${path.relative(DIST, f).padEnd(34)} ${(b.length / 1024).toFixed(1).padStart(8)} kB  gzip ${(g / 1024).toFixed(1).padStart(7)} kB`);
  }
  console.log(`  TOTAL ${(raw / 1024).toFixed(0)} kB raw, ${(gz / 1024).toFixed(0)} kB gzip`);
  const hits = [];
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    let status = 404, file = null;
    if (url.startsWith(SUB)) { file = path.join(DIST, url.slice(SUB.length) || 'index.html'); if (file.startsWith(DIST) && fs.existsSync(file) && fs.statSync(file).isFile()) status = 200; }
    hits.push({ url, status });
    if (status !== 200) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  for (const q of ['', '?debug=1&autostart=1&seed=5']) {
    hits.length = 0;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await ctx.newPage();
    const errors = [], reqs = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('request', (r) => reqs.push(r.url()));
    const t0 = Date.now();
    await page.goto(origin + SUB + q, { waitUntil: 'load' });
    const tLoad = Date.now() - t0;
    if (q) await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 90000 });
    else await page.waitForFunction(() => document.querySelector('#ui .view.on'), null, { timeout: 90000 });
    const tReady = Date.now() - t0;
    await page.waitForTimeout(1500);
    const nav = await page.evaluate(() => { const n = performance.getEntriesByType('navigation')[0]; return { dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), transfer: performance.getEntriesByType('resource').reduce((a, r) => a + (r.transferSize || 0), 0) }; });
    console.log(`\n[${q || '(plain)'}] load event ${tLoad} ms, interactive UI ${tReady} ms (software GL, localhost, no throttling); DCL ${nav.dcl} ms; transferred ${(nav.transfer / 1024).toFixed(0)} kB`);
    const bad = hits.filter((h) => h.status !== 200);
    check(bad.length === 0, `no 404s${bad.length ? ': ' + bad.map((b) => b.url).join(', ') : ''}`);
    const foreign = reqs.filter((u) => !u.startsWith(origin + SUB) && !u.startsWith('data:') && !u.startsWith('blob:'));
    check(foreign.length === 0, `every request stays inside ${SUB} on the page origin (${reqs.length} requests)${foreign.length ? ': ' + foreign.join(', ') : ''}`);
    check(errors.length === 0, `no console errors${errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''}`);
    console.log('  requested: ' + [...new Set(hits.map((h) => h.url.replace(SUB, '')))].join(', '));
    await ctx.close();
  }
  // absolute-path references inside the built html/js/css (href="/x", url(/x), import("/x"))
  const abs = [];
  for (const f of walk(DIST).filter((f) => /\.(html|css|js)$/.test(f))) {
    const t = fs.readFileSync(f, 'utf8');
    for (const m of t.matchAll(/(?:src|href)=["']\/(?!\/)[^"']*["']|url\(\s*["']?\/(?!\/)[^)]*\)|import\(\s*["']\/[^"']*["']\)/g)) abs.push(`${path.relative(DIST, f)}: ${m[0].slice(0, 60)}`);
  }
  check(abs.length === 0, `no absolute-path references in the build${abs.length ? ': ' + abs.slice(0, 4).join(' | ') : ''}`);
  await browser.close(); server.close();
  console.log(fail ? `\n${fail} FAILED` : '\nall ok');
  process.exit(fail ? 1 : 0);
})();
