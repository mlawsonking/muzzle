/**
 * Rendering screenshots of the BUILT game (run `npm run build` or `npx vite build` first).
 * Headless Chromium (SwiftShader), ?debug=1&autostart=1, sim stepped deterministically.
 * For each location: a dark frame, the flash frame, then +3, +10, +30, +90 ticks of afterimage.
 * Also: second shot through the first shot's smoke, reduced-flash mode, an afterimage under a
 * camera turn, the death sequence, and per-tier draw-call/triangle counts of a flash frame.
 * Navigation in the dark (--only nav): the egress-marker constellation in dark frames (Lift Lobby, mid-Spine,
 * Machine Hall), the same views after 25 s of darkness (dark adaptation) plus contrast-STRETCHED copies, the flash
 * frame, a flash then a 90-degree turn and 3 m walk with the memory at +1/+3/+6/+10 s (+ a fullbright reference),
 * and the mean-luminance table (written to docs/screens/nav-luma.json).
 * Hunter read (--only creature [--filter regex], creature-mem): posed at 3/5/8 m in the Spine, Machine Hall and Hydrophone
 * Lab, roam/stalk/charge/wind-up, flash frame (+ memory at +1 s/+3 s). Relays (--only relay): the throw (hold, arc, +0.5 s,
 * +3 s) by the thrower, from 3 m and from the doorway, plus a per-tick luminance check of the arc; --only relaydoor: relay
 * doors from 15-25 m, dark and flash, before/after; --only routes: six flashes along the walk from the lobby to each relay;
 * --only wayfind [--filter regex]: route signage, a flash at the lobby exit and at each junction of each route, the Spine
 * from both ends, relay doors from ~15 m (+ the memory), plan boards, dark frames of the relay doors' double pips.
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
const filterRe = arg('--filter', null) ? new RegExp(arg('--filter', null)) : null;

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
        // the afterimage now lasts ~11 s: clear it with rendered sim time (the renderer sees at most 3 s per frame)
        for (let i = 0; i < 7; i++) { await page.evaluate(() => { const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(120); }); await frames(page, 1); }
        await shot(page, 'seq-tmp.png');
        const seq = [(await lum(page, 'seq-tmp.png')).mean.toFixed(1)];
        await page.evaluate(() => { const m = window.__muzzle; m.pulse('fire'); m.step(1); });
        for (let i = 0; i < 40; i++) {
          await shot(page, 'seq-tmp.png');
          seq.push((await lum(page, 'seq-tmp.png')).mean.toFixed(1));
          await page.evaluate(() => window.__muzzle.step(1));
        }
        console.log(`${reduced ? 'reduced' : 'normal '} mean luma per tick (pre, +0..+39): ${seq.join(' ')}`);
        // a "luminance flash" = a rise of > 10 % of the frame's mean luma (and > 2 levels) from one tick to the next
        const rises = seq.map(Number).filter((v, i, a) => i > 0 && v - a[i - 1] > Math.max(2, 0.1 * a[i - 1])).length;
        console.log(`  luminance rises after the pre frame: ${rises} (the shot itself is the only one allowed)`);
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
      if (only === 'nav' || only === 'navmem') {
        // sim time only reaches the renderer through rendered frames (it clamps a frame's step to 3 s): advance in
        // rendered chunks, keeping the hunter away so the long waits stay undisturbed
        const advance = async (sec, hunterAt) => {
          let n = Math.round(sec * 60);
          while (n > 0) { const k = Math.min(n, 120); await page.evaluate(({ k, h }) => { const m = window.__muzzle; m.teleportHunter(h[0], h[1]); m.step(k); }, { k, h: hunterAt }); await frames(page, 1); n -= k; }
        };
        const R = () => page.evaluate(() => ({ adapt: window.__muzzleRender.adapt, mem: window.__muzzleRender.memAge, markers: window.__muzzleRender.markers, stats: { ...window.__muzzleRender.stats } }));
        // contrast-stretched copy: x gain in linear-ish 8-bit, clearly named
        const stretch = async (file, gain) => {
          const out = file.replace('.png', `-STRETCHED-x${gain}.png`);
          const b64 = await page.evaluate(async ({ b64, gain }) => {
            const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
            const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
            const g = c.getContext('2d'); g.drawImage(img, 0, 0);
            const d = g.getImageData(0, 0, c.width, c.height);
            for (let i = 0; i < d.data.length; i += 4) for (let k = 0; k < 3; k++) d.data[i + k] = Math.min(255, d.data[i + k] * gain);
            g.putImageData(d, 0, 0);
            return c.toDataURL('image/png').split(',')[1];
          }, { b64: fs.readFileSync(path.join(OUT, prefix + file)).toString('base64'), gain });
          fs.writeFileSync(path.join(OUT, prefix + out), Buffer.from(b64, 'base64'));
          console.log('  ' + prefix + out);
        };
        // luminance of the 3D view only: hide the debug overlay and the HUD text for this section
        await page.evaluate(() => { for (const d of document.querySelectorAll('body > div')) if (d.style.cssText.includes('monospace')) d.style.display = 'none'; const u = document.getElementById('ui'); if (u) u.style.visibility = 'hidden'; });
        const table = {};
        const NAV = [
          { name: 'lobby', x: 4.6, z: 31.4, yaw: -0.95, pitch: 0.06, away: [68.5, 36] },
          { name: 'spine', x: 31.0, z: 27.5, yaw: -Math.PI / 2, pitch: 0.04, away: [1.5, 27.5] },
          { name: 'machine-hall', x: 53.4, z: 25.0, yaw: -0.8, pitch: 0.1, away: [1.5, 27.5] },
          // close to a wall / door frame: where dark adaptation can show anything at all (it ends at ~2 m)
          { name: 'lobby-near', x: 9.7, z: 25.6, yaw: -Math.PI / 2 - 0.3, pitch: -0.12, away: [68.5, 36] },
          { name: 'spine-near', x: 33.2, z: 27.9, yaw: Math.PI - 0.35, pitch: -0.12, away: [1.5, 27.5] },
          { name: 'machine-hall-near', x: 68.9, z: 15.3, yaw: -Math.PI / 2 + 0.3, pitch: -0.1, away: [1.5, 27.5] },
        ];
        for (const L of only === 'navmem' ? [] : NAV) {
          console.log('nav ' + L.name);
          await place(page, { ...L, hunter: null });
          await page.evaluate(() => { window.__muzzle.world.player.weapon.mag = 12; }); // a full magazine: no dry fire in this long sequence
          // a flash (at the floor, behind), then darkness: at +11.6 s the memory is gone and the eyes not yet adapted
          await page.evaluate((L) => { const m = window.__muzzle; m.look(L.yaw + Math.PI, -1.2); m.pulse('fire'); m.step(1); }, L);
          await frames(page, 2);
          await page.evaluate((L) => window.__muzzle.look(L.yaw, L.pitch), L);
          await advance(11.6, L.away);
          await page.evaluate((h) => window.__muzzle.teleportHunter(h[0], h[1]), L.away);
          await shot(page, `nav-${L.name}-dark.png`);
          const dark = { ...(await lum(page, `nav-${L.name}-dark.png`)), ...(await R()) };
          await advance(25 - 11.6, L.away);
          await shot(page, `nav-${L.name}-adapted-25s.png`);
          const adapted = { ...(await lum(page, `nav-${L.name}-adapted-25s.png`)), ...(await R()) };
          await stretch(`nav-${L.name}-dark.png`, 8);
          await stretch(`nav-${L.name}-adapted-25s.png`, 8);
          await page.evaluate(() => { const m = window.__muzzle; m.pulse('fire'); m.step(1); });
          await shot(page, `nav-${L.name}-flash.png`);
          const flash = { ...(await lum(page, `nav-${L.name}-flash.png`)), ...(await R()) };
          await advance(11.8, L.away);
          await shot(page, `nav-${L.name}-after-flash-11.8s.png`);
          const after = { ...(await lum(page, `nav-${L.name}-after-flash-11.8s.png`)), ...(await R()) };
          table[L.name] = { dark, adapted, flash, afterFlash: after, adaptedOverFlash: +(adapted.mean / flash.mean).toFixed(4) };
          console.log(`  mean luma: dark ${dark.mean.toFixed(2)} (adapt ${dark.adapt.toFixed(2)}, markers lit ${dark.markers.lit}/${dark.markers.total}) | adapted 25 s ${adapted.mean.toFixed(2)} (adapt ${adapted.adapt.toFixed(2)}) | flash ${flash.mean.toFixed(2)} (adapt ${flash.adapt}) | +11.8 s after it ${after.mean.toFixed(2)} (adapt ${after.adapt.toFixed(2)})`);
          console.log(`  draw calls/tris: dark ${dark.stats.calls}/${dark.stats.triangles}  flash ${flash.stats.calls}/${flash.stats.triangles}`);
        }
        // the memory stays on the world: flash, turn 90 degrees left, walk 3 m; the hunter seen in the flash is gone
        console.log('nav memory: flash, 90-degree turn, 3 m walk');
        const M = { x: 54.5, z: 23.6, yaw: -Math.PI / 2, pitch: 0.03, hunter: [60.5, 23.9] };
        await place(page, M);
        await advance(2, M.hunter);
        await place(page, M);
        await page.evaluate(() => { const m = window.__muzzle; m.world.player.weapon.mag = 12; m.pulse('fire'); m.step(1); });
        await shot(page, 'nav-memory-0-flash.png');
        await page.evaluate(() => window.__muzzle.teleportHunter(68.5, 36));
        const t0 = await page.evaluate(() => window.__muzzle.world.time);
        // turn left 90 degrees over 0.4 s, then walk 3 m (north into the Cable Vault doorway's direction)
        await page.evaluate(() => { const m = window.__muzzle; m.setInput({ yawDelta: (Math.PI / 2) / 24 }); m.step(24); m.setInput({}); });
        await frames(page, 1);
        const start = await page.evaluate(() => ({ ...window.__muzzle.world.player.pos }));
        let walked = 0, shotAt1 = false;
        while (walked < 3) {
          await page.evaluate(() => { const m = window.__muzzle; m.setInput({ moveZ: 1 }); m.step(6); m.teleportHunter(68.5, 36); });
          await frames(page, 1);
          const p = await page.evaluate(() => ({ ...window.__muzzle.world.player.pos, t: window.__muzzle.world.time }));
          walked = Math.hypot(p.x - start.x, p.z - start.z);
          if (!shotAt1 && p.t - t0 >= 1) { shotAt1 = true; await page.evaluate(() => window.__muzzle.setInput({})); await shot(page, 'nav-memory-1s.png'); }
          if (p.t - t0 > 6) break;
        }
        await page.evaluate(() => window.__muzzle.setInput({}));
        const end = await page.evaluate(() => ({ ...window.__muzzle.world.player.pos, yaw: window.__muzzle.world.player.yaw, t: window.__muzzle.world.time }));
        console.log(`  walked ${walked.toFixed(2)} m, yaw ${(end.yaw * 180 / Math.PI).toFixed(0)} deg, at +${(end.t - t0).toFixed(2)} s`);
        const memLum = {};
        const memAt = async (T, name) => {
          const now = await page.evaluate(() => window.__muzzle.world.time);
          await advance(Math.max(0, t0 + T - now), [68.5, 36]);
          await shot(page, name);
          memLum[T] = (await lum(page, name)).mean;
        };
        await memAt(3, 'nav-memory-3s.png');
        // then turn back toward the remembered view: from 3 m away it must still sit on the same world
        await page.evaluate(() => { const m = window.__muzzle; m.setInput({ yawDelta: -(Math.PI / 2) / 24 }); m.step(24); m.setInput({}); });
        await frames(page, 1);
        await memAt(3.6, 'nav-memory-3.6s-turned-back.png');
        await memAt(6, 'nav-memory-6s-turned-back.png');
        await memAt(10, 'nav-memory-10s-turned-back.png');
        memLum[1] = (await lum(page, 'nav-memory-1s.png')).mean;
        await page.evaluate(() => window.__muzzle.fullbright(true));
        await shot(page, 'nav-memory-REFERENCE-fullbright-turned-back.png');
        await page.evaluate(() => window.__muzzle.fullbright(false));
        table.memory = { walked: +walked.toFixed(2), endYawDeg: +(end.yaw * 180 / Math.PI).toFixed(1), meanLuma: memLum };
        // alignment: flash in the Spine, then step 1.6 m on and 0.8 m aside and turn 18 degrees; the memory at +0.5 s
        // over the true geometry (red = fullbright reference, green = the memory)
        console.log('nav memory alignment after moving');
        await place(page, { x: 12.6, z: 27.5, yaw: -Math.PI / 2, pitch: 0.02, hunter: null });
        await page.evaluate(() => { const m = window.__muzzle; m.world.player.weapon.mag = 12; m.pulse('fire'); m.step(1); });
        await shot(page, 'nav-memory-align-flash.png');
        await page.evaluate(() => { const m = window.__muzzle; m.teleport(14.2, 28.3, -1.25); m.look(-1.25, 0.02); m.step(30); });
        await shot(page, 'nav-memory-align-moved-0.5s.png');
        await page.evaluate(() => window.__muzzle.fullbright(true));
        await shot(page, 'nav-memory-align-REFERENCE-fullbright.png');
        await page.evaluate(() => window.__muzzle.fullbright(false));
        {
          const b64 = await page.evaluate(async ({ a, b }) => {
            const load = async (x) => { const img = new Image(); img.src = 'data:image/png;base64,' + x; await img.decode(); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 0, c.width, c.height); };
            const m = await load(a), r = await load(b);
            const c = document.createElement('canvas'); c.width = m.width; c.height = m.height; const g = c.getContext('2d'); const o = g.createImageData(m.width, m.height);
            const L = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
            for (let i = 0; i < o.data.length; i += 4) { o.data[i] = L(r.data, i); o.data[i + 1] = Math.min(255, 3 * L(m.data, i)); o.data[i + 2] = 0; o.data[i + 3] = 255; }
            g.putImageData(o, 0, 0); return c.toDataURL('image/png').split(',')[1];
          }, { a: fs.readFileSync(path.join(OUT, prefix + 'nav-memory-align-moved-0.5s.png')).toString('base64'), b: fs.readFileSync(path.join(OUT, prefix + 'nav-memory-align-REFERENCE-fullbright.png')).toString('base64') });
          fs.writeFileSync(path.join(OUT, prefix + 'nav-memory-align-OVERLAY-red-reference-green-memory.png'), Buffer.from(b64, 'base64'));
          console.log('  ' + prefix + 'nav-memory-align-OVERLAY-red-reference-green-memory.png');
        }
        if (only === 'nav') fs.writeFileSync(path.join(OUT, prefix + 'nav-luma.json'), JSON.stringify(table, null, 1));
        console.log('  wrote nav-luma.json');
      }
      if (only === 'creature' || only === 'creature-mem') {
        // the hunter's read: posed at 3 / 5 / 8 m from the player's eye in three rooms, in each gait it shows in play,
        // flash frame (+ memory at +1 s and +3 s for a subset). The pose is drawn by the renderer's debug proxy at a
        // fixed place (__muzzleRender.poseHunter) while the sim's hunter is parked far away: bullets never touch it.
        console.log('creature read');
        await page.evaluate(() => { for (const d of document.querySelectorAll('body > div')) if (d.style.cssText.includes('monospace')) d.style.display = 'none'; const u = document.getElementById('ui'); if (u) u.style.visibility = 'hidden'; });
        const ROOMS = [
          { name: 'spine', x: 12.6, z: 27.5, yaw: -Math.PI / 2 },
          { name: 'hall', x: 54.0, z: 25.3, yaw: 0 },
          { name: 'lab', x: 20.8, z: 7.5, yaw: -Math.PI / 2 },
        ];
        const POSES = [
          { name: 'roam', posture: 'upright', speed: 1.3, mode: 'roam', turn: 0.9 },
          { name: 'stalk', posture: 'low', speed: 0.9, mode: 'stalk', turn: 0 },
          { name: 'charge', posture: 'lunge', speed: 5.6, mode: 'charge', turn: 0 },
          { name: 'windup', posture: 'windup', speed: 0.4, mode: 'charge', turn: 0 },
        ];
        const memSet = only === 'creature-mem';
        for (const R of ROOMS) for (const P of POSES) for (const d of [3, 5, 8]) {
          if (memSet && !(d === 5 && (P.name === 'stalk' || P.name === 'charge'))) continue;
          if (filterRe && !filterRe.test(`${R.name}-${P.name}-${d}m`)) continue;
          const f = { x: -Math.sin(R.yaw), z: -Math.cos(R.yaw) };
          const hx = R.x + f.x * d, hz = R.z + f.z * d;
          // facing the player (yaw convention: forwardOf(yaw) = (-sin, -cos)), turned by P.turn for the roaming one
          const face = Math.atan2(-(R.x - hx), -(R.z - hz)) + P.turn;
          await place(page, { x: R.x, z: R.z, yaw: R.yaw, pitch: 0.0, hunter: null });
          // earlier shots' smoke would pile up in front of the camera (one shot per pose from the same spot): clear it
          await page.evaluate((o) => { const m = window.__muzzle; m.world.player.weapon.mag = 12; window.__muzzleRender.fx.reset(); window.__muzzleRender.poseHunter = o; }, { x: hx, z: hz, facing: face, posture: P.posture, speed: P.speed, mode: P.mode });
          for (let i = 0; i < 10; i++) { await page.evaluate(() => { const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(6); }); await frames(page, 1); }
          // memory on a clean slate: let any earlier afterimage die first
          if (memSet) for (let i = 0; i < 5; i++) { await page.evaluate(() => { const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(120); }); await frames(page, 1); }
          // aimed the way a player aims: at its chest (~1.2 m), so the gun covers the body, not the head
          await page.evaluate(({ R, p }) => { const m = window.__muzzle; m.look(R.yaw, p); m.pulse('fire'); m.step(1); }, { R, p: Math.atan2(1.2 - 1.62, d) });
          const tag = `cr-${R.name}-${P.name}-${d}m`;
          await shot(page, `${tag}-flash.png`);
          if (memSet) {
            await page.evaluate(() => { window.__muzzleRender.poseHunter = null; const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(59); });
            await shot(page, `${tag}-mem1s.png`);
            await page.evaluate(() => { const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(120); });
            await shot(page, `${tag}-mem3s.png`);
          }
          await page.evaluate(() => { window.__muzzleRender.poseHunter = null; });
        }
      }
      if (only === 'relay') {
        // throwing a relay: the lever held (pre-arcs), the arc frame, +0.5 s and +3 s (lamp row, HUD beat, the doorway
        // markers turning pale green-white), seen by the thrower, from 3 m and from the doorway. Relay A, Hydrophone Lab.
        console.log('relay throw');
        await page.evaluate(() => { for (const d of document.querySelectorAll('body > div')) if (d.style.cssText.includes('monospace')) d.style.display = 'none'; });
        const VIEWS = [
          { name: 'thrower', at: null },
          { name: '3m', at: { x: 28.6, z: 3.0, yaw: -Math.PI / 2 + 0.15, pitch: 0.02 } },
          { name: 'door', at: { x: 26.0, z: 8.55, yaw: -0.83, pitch: 0.04 } },
        ];
        for (const V of VIEWS) {
          await page.evaluate(() => { const m = window.__muzzle; m.game.restart(); m.stepPaused = true; m.setInput({}); });
          await frames(page, 3);
          // dark eyes: no flash in the last seconds, hunter far
          await page.evaluate(() => { const m = window.__muzzle; const r = m.world.level.def.relays[0]; m.teleportHunter(68.5, 36); m.teleport(r.pos.x - Math.sin(r.facingYaw) * 0.8, r.pos.z - Math.cos(r.facingYaw) * 0.8, r.facingYaw + Math.PI); m.look(r.facingYaw + Math.PI, -0.12); m.step(1); m.setInput({ interact: true }); });
          let prog = 0;
          for (let n = 0; n < 20 && prog < 0.6; n++) { prog = await page.evaluate(() => { const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(6); return m.world.player.interact.progress; }); await frames(page, 1); }
          if (V.name === 'thrower') await shot(page, `relay-${V.name}-hold-${Math.round(prog * 100)}.png`);
          // tick until thrown; then (for the other views) move the eye before the frame is drawn
          for (let i = 0; i < 200; i++) {
            const thrown = await page.evaluate((at) => { const m = window.__muzzle; m.step(1); const t = m.world.relays[0].thrown; if (t && at) { m.setInput({}); m.teleport(at.x, at.z, at.yaw); m.look(at.yaw, at.pitch); } return t; }, V.at);
            if (thrown) break;
          }
          await page.evaluate(() => window.__muzzle.setInput({}));
          await shot(page, `relay-${V.name}-arc.png`);
          const arc = await page.evaluate(() => window.__muzzleRender.arc);
          console.log(`  arc ${JSON.stringify(arc)}`);
          await page.evaluate(() => { const m = window.__muzzle; m.step(30); });
          await shot(page, `relay-${V.name}-0.5s.png`);
          await page.evaluate(() => { const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(150); });
          await shot(page, `relay-${V.name}-3s.png`);
        }
        // photosensitivity: mean luma every tick around the arc (seen from 3 m), normal and reduced
        for (const reduced of [false, true]) {
          await page.evaluate((r) => { const m = window.__muzzle; m.game.restart(); m.stepPaused = true; const g = m.game; g.applySettings({ ...g.settings, reducedFlash: r }); m.setInput({}); }, reduced);
          await frames(page, 2);
          await page.evaluate(() => { const m = window.__muzzle; const r = m.world.level.def.relays[0]; m.teleportHunter(68.5, 36); m.teleport(r.pos.x - Math.sin(r.facingYaw) * 0.8, r.pos.z - Math.cos(r.facingYaw) * 0.8, r.facingYaw + Math.PI); m.look(r.facingYaw + Math.PI, -0.1); m.step(1); m.setInput({ interact: true }); m.step(110); });
          await frames(page, 1);
          const seq = [];
          for (let i = 0; i < 40; i++) {
            await page.evaluate(() => window.__muzzle.step(1));
            await shot(page, 'seq-tmp.png');
            seq.push((await lum(page, 'seq-tmp.png')).mean);
          }
          await page.evaluate(() => window.__muzzle.setInput({}));
          const rises = seq.filter((v, i, a) => i > 0 && v - a[i - 1] > Math.max(2, 0.1 * a[i - 1])).length;
          console.log(`  ${reduced ? 'reduced' : 'normal '} relay-arc mean luma per tick: ${seq.map((v) => v.toFixed(1)).join(' ')}`);
          console.log(`  luminance rises: ${rises} (the arc itself is the only one allowed)`);
        }
        await page.evaluate(() => { const g = window.__muzzle.game; g.applySettings({ ...g.settings, reducedFlash: false }); });
        fs.unlinkSync(path.join(OUT, prefix + 'seq-tmp.png'));
      }
      if (only === 'relaydoor') {
        // the Machine Hall (Relay B) doorway from 15 m down the Spine: dark and flash, before and after it is thrown
        console.log('relay door from the Spine');
        await page.evaluate(() => { for (const d of document.querySelectorAll('body > div')) if (d.style.cssText.includes('monospace')) d.style.display = 'none'; const u = document.getElementById('ui'); if (u) u.style.visibility = 'hidden'; });
        const SP = [
          { name: 'B-15m', x: 39.5, z: 27.9, yaw: -Math.PI / 2 + 0.22, pitch: 0.03 },
          { name: 'B-25m', x: 29.5, z: 27.9, yaw: -Math.PI / 2 + 0.12, pitch: 0.03 },
          { name: 'C-from-spine', x: 38.0, z: 27.0, yaw: -Math.PI / 2 - 0.18, pitch: 0.0 },
          { name: 'A-from-ncorr-15m', x: 11.5, z: 10.3, yaw: -Math.PI / 2, pitch: 0.03 },
        ];
        for (const state of ['before', 'after']) {
          await page.evaluate((st) => { const m = window.__muzzle; m.game.restart(); m.stepPaused = true; m.setInput({}); if (st === 'after') for (const r of m.world.relays) { r.thrown = true; r.thrownAt = m.world.time - 5; } }, state);
          await frames(page, 2);
          for (const L of SP) {
            await place(page, { ...L, hunter: null });
            await page.evaluate(() => { const m = window.__muzzle; m.world.player.weapon.mag = 12; window.__muzzleRender.fx.reset(); });
            for (let i = 0; i < 6; i++) { await page.evaluate(() => { const m = window.__muzzle; m.teleportHunter(68.5, 36); m.step(120); }); await frames(page, 1); }
            await shot(page, `door-${L.name}-${state}-dark.png`);
            await page.evaluate(() => { const m = window.__muzzle; m.pulse('fire'); m.step(1); });
            await shot(page, `door-${L.name}-${state}-flash.png`);
          }
        }
      }
      if (only === 'routes') {
        // the way from the Lift Lobby to each relay: six points along the walking path, a flash looking along it
        console.log('routes to the relays');
        await page.evaluate(() => { for (const d of document.querySelectorAll('body > div')) if (d.style.cssText.includes('monospace')) d.style.display = 'none'; const u = document.getElementById('ui'); if (u) u.style.visibility = 'hidden'; });
        for (let ri = 0; ri < 3; ri++) {
          const pts = await page.evaluate((ri) => {
            const m = window.__muzzle, w = m.world, lv = w.level, r = lv.def.relays[ri];
            const from = lv.def.playerSpawn.pos, to = { x: r.pos.x + Math.sin(r.facingYaw) * -1.0, z: r.pos.z + Math.cos(r.facingYaw) * -1.0 };
            const path = [{ x: from.x, z: from.z }, ...(lv.nav(0.3).findPath(from, to) || [])];
            const seg = []; let total = 0;
            for (let i = 1; i < path.length; i++) { const l = Math.hypot(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z); seg.push(l); total += l; }
            const out = [];
            for (let k = 0; k < 6; k++) {
              let d = total * (0.04 + 0.9 * k / 5), i = 0;
              while (i < seg.length - 1 && d > seg[i]) { d -= seg[i]; i++; }
              const a = path[i], b = path[i + 1], t = Math.min(1, d / seg[i]);
              const x = a.x + (b.x - a.x) * t, z = a.z + (b.z - a.z) * t;
              // look 4 m further along the path
              let dd = d + 4, j = i; while (j < seg.length - 1 && dd > seg[j]) { dd -= seg[j]; j++; }
              const c = path[j], e = path[j + 1], u = Math.min(1, dd / seg[j]);
              const lx = c.x + (e.x - c.x) * u, lz = c.z + (e.z - c.z) * u;
              out.push({ x, z, yaw: Math.atan2(-(lx - x), -(lz - z)) });
            }
            return { label: r.label, total, out };
          }, ri);
          console.log(`  ${pts.label}: path ${pts.total.toFixed(1)} m`);
          for (let k = 0; k < pts.out.length; k++) {
            const P = pts.out[k];
            await place(page, { x: P.x, z: P.z, yaw: P.yaw, pitch: 0.04, hunter: null });
            await page.evaluate(() => { const m = window.__muzzle; m.world.player.weapon.mag = 12; window.__muzzleRender.fx.reset(); m.teleportHunter(68.5, 36); m.step(40); m.pulse('fire'); m.step(1); });
            await shot(page, `route-${'ABC'[ri]}-${k + 1}.png`);
          }
        }
      }
      if (only === 'wayfind') {
        // route signage: for each route from the lobby, a flash frame at the lobby exit and at every junction on it,
        // facing the way of travel; both ends of the Spine; each relay room's door from ~15 m along its corridor;
        // the plan boards. Junction frames stand ~4 m before that junction's hanging sign (the reading distance: from
        // ~6 m on, anything straight ahead sits in the lit muzzle smoke of the flash frame). Files way-*.png (the
        // verdicts are written down by a person looking at them).
        console.log('wayfinding: junction flashes');
        await page.evaluate(() => { for (const d of document.querySelectorAll('body > div')) if (d.style.cssText.includes('monospace')) d.style.display = 'none'; const u = document.getElementById('ui'); if (u) u.style.visibility = 'hidden'; });
        const E = -Math.PI / 2, W = Math.PI / 2, N = 0, S = Math.PI; // yaw: 0 faces north (-z), +pi/2 faces west
        const V = [
          ['A1-spawn', 6, 27.5, E], ['A2-lobby-to-checkpoint', 7, 25.6, N], ['A3-checkpoint', 7, 20.6, N], ['A4-ncorr-entry', 7, 11.4, N],
          ['A5-ncorr-west', 8.5, 10.5, E], ['A6-ncorr-to-hydro', 22.5, 10.5, E], ['A7-hydro-entry', 26, 8.2, N],
          ['B1-spawn', 6, 27.5, E], ['B2-lobby-exit', 9.2, 27.5, E], ['B3-spine-west', 20, 27.5, E], ['B4-spine-mid', 33, 27.5, E],
          ['B5-spine-east', 44.5, 27.5, E], ['B6-spine-hall-turn', 50.8, 27.5, E], ['B7-hall-entry', 54, 25, N], ['B8-hall-turn', 54.3, 14.4, E],
          ['C1-spawn', 6, 27.5, E], ['C2-lobby-exit', 9.2, 27.5, E], ['C3-spine-west', 20, 27.5, E], ['C4-spine-mid', 33, 27.5, E],
          ['C5-spine-east', 44.5, 27.5, E], ['C6-pump-entry', 50, 30.2, S], ['C7-pump-to-flood', 50, 36.5, S],
          ['end-spine-from-west', 11.8, 27.5, E], ['end-spine-from-east', 55.4, 27.5, W],
          ['door-A-15m', 11, 10.5, E], ['door-A-15m-side', 11, 11.4, E], ['door-B-15m', 39, 27.5, E], ['door-B-15m-side', 39, 28.4, E], ['door-C-pump-10m', 50, 29.4, S], ['door-C-drain-15m', 29, 47.25, E],
          ['plan-lobby', 7, 26.5, E + 0.35], ['plan-spine', 31, 28.6, N], ['plan-ncorr', 41.3, 9.6, S],
          ['dark-pips-B-20m', 34, 27.5, E], ['dark-pips-B-3m', 53.2, 28.5, N], ['dark-pips-A-20m', 6.2, 10.5, E],
          ['AB-ncorr-east', 40, 10.5, E], ['BC-hall-to-coolant', 63, 22, S], ['CA-pump-north', 50, 31, N],
        ];
        const pick = filterRe ? V.filter((v) => filterRe.test(v[0])) : V;
        for (const [name, x, z, yaw] of pick) {
          await place(page, { x, z, yaw, pitch: 0.06, hunter: null });
          const dark = name.startsWith('dark-');
          await page.evaluate((dark) => { const m = window.__muzzle; m.world.player.weapon.mag = 12; window.__muzzleRender.fx.reset(); m.teleportHunter(68.5, 36); m.step(dark ? 700 : 40); if (!dark) { m.pulse('fire'); m.step(1); } }, dark);
          await shot(page, `way-${name}.png`);
          if (name.startsWith('door-')) { await page.evaluate(() => window.__muzzle.step(12)); await shot(page, `way-${name}-mem.png`); } // +0.2 s: the memory
        }
        const rs = await page.evaluate(() => { const c = window.__muzzleRender.camera; let s = c; while (s.parent) s = s.parent; let r = null; s.traverse((o) => { if (o.userData && o.userData.routeSigns) r = o.userData.routeSigns; }); return r; });
        console.log('route signs:', JSON.stringify(rs));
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
