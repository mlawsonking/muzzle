/**
 * The Descent, live: drives the BUILT game (run `npm run build` first) in headless Chromium (SwiftShader) with the
 * DescentBot (?debug=1&autostart=1&mode=descent&bot=descent), stepped deterministically, through every beat and on
 * into Night 1, and captures docs/screens/descent-*.png at 1920x1080 (the teaching line over dark and flash
 * frames, the hunter at the bars, the charge, the relay arc, the lift doors, the first Night 1 frame). A second page
 * replays beat 4 and fires at the closest approach (the pass-by in the flash, then the fail fade).
 * It also checks: zero console errors, the meta record (descents 1, nights +1), the hunter memory in localStorage
 * untouched by the Descent and loaded by Night 1, and prints the sim time of each beat.
 * Usage: node scripts/descent-shots.cjs [--quality medium] [--small] [--no-passby]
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
const quality = arg('--quality', 'medium');
const VIEW = args.includes('--small') ? { width: 1280, height: 720 } : { width: 1920, height: 1080 };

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

// a veteran memory blob in storage before the game starts: the Descent must not touch it, Night 1 must load it
const VETERAN = { v: 1, brain: 'auditor', nights: 3, rooms: { spine: 4.2, lobby: 2.1 }, doors: {}, lost: [], found: [], cadence: { rapid: 0, measured: 1, single: 0 } };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const server = await serve();
  const port = server.address().port;
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const errors = [];
  const open = async (extra) => {
    const page = await browser.newPage({ viewport: VIEW });
    page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/AudioContext|toNonIndexed|GPU stall|swiftshader|WebGL-|Automatic fallback|useProgram/i.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.addInitScript((mem) => {
      try {
        localStorage.setItem('muzzle.memory.v1', JSON.stringify(mem));
        localStorage.setItem('muzzle.meta.v1', JSON.stringify({ warningsAck: 1, nightsPlayed: 2, deaths: 2, wins: 0, bestTime: null, onboarded: true, hints: { brief: true, look: true, move: true, fire: true } }));
      } catch { /* ignore */ }
    }, VETERAN);
    await page.goto(`http://127.0.0.1:${port}/?debug=1&autostart=1&paused=1&seed=7&quality=${quality}&mode=descent&bot=descent${extra}`);
    await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
    await page.evaluate(() => { window.__muzzle.stepPaused = true; });
    // the renderer's debug stats box (bottom left) is not part of the game: hide it in these captures
    await page.addStyleTag({ content: 'body > div[style*="monospace"] { display: none !important; }' });
    await page.waitForTimeout(2000); // lazy creature/viewmodel modules
    return page;
  };
  const frames = (page, n = 2) => page.evaluate((n) => new Promise((r) => { let k = 0; const f = () => (++k >= n ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
  const shot = async (page, file, note) => { await frames(page, 2); await page.screenshot({ path: path.join(OUT, file) }); console.log(`  ${file}  ${note ?? ''}`); };
  const status = (page) => page.evaluate(() => { const m = window.__muzzle; const d = m.descent(); const s = m.getState(); return { d, s }; });
  /** step `chunk` ticks at a time until pred(status) (checked in the page), at most maxTicks */
  const until = async (page, predSrc, { chunk = 20, maxTicks = 60 * 120, log = true } = {}) => {
    let last = '';
    for (let n = 0; n < maxTicks; n += chunk) {
      const st = await page.evaluate(({ chunk, predSrc }) => {
        const m = window.__muzzle;
        const pred = new Function('d', 's', 'ev', `return (${predSrc});`);
        let ev = [];
        for (let i = 0; i < chunk; i++) {
          ev = m.step(1);
          const d = m.descent(), s = m.getState();
          if (pred(d, s, ev)) return { hit: true, d, s, ev: ev.map((e) => e.type) };
        }
        return { hit: false, d: m.descent(), s: m.getState() };
      }, { chunk, predSrc });
      if (log && st.d) { const k = `${st.d.beat}/${st.d.sub}/${st.d.line ?? '-'}${st.d.fail ? '/FAIL ' + st.d.fail.line : ''}`; if (k !== last) { last = k; console.log(`    t=${st.s.time.toFixed(1)} ${k}`); } }
      if (st.hit) return st;
      await frames(page, 1);
    }
    throw new Error('until: timed out on ' + predSrc);
  };
  const settle = async (page, ms = 1500) => { await page.waitForTimeout(ms); await frames(page, 2); };
  const fire = (page) => page.evaluate(() => { const m = window.__muzzle; m.pulse('fire'); m.step(1); });
  const flashFrame = async (page, file, note) => { await fire(page); await shot(page, file, note); };

  /** in the car as the doors close: turn back to the doors (the bot walked in facing the back wall) and fire */
  const doorsShot = async (page) => {
    // step until the doors are half shut (they start as it reaches them), facing them
    await page.evaluate(() => { const m = window.__muzzle; const d = () => m.world.doors.find((x) => x.doorwayId === m.world.level.def.lift.doorwayId); for (let i = 0; i < 240 && !(d().openAmount < 0.62 && !d().open); i++) { m.look(-Math.PI / 2, 0.1); m.step(1); } m.look(-Math.PI / 2, 0.1); });
    await settle(page, 300);
    await flashFrame(page, 'descent-7-doors-flash.png', 'beat 7: the doors closing on it, flash');
  };
  const timeline = [];
  if (args.includes('--only-doors')) {
    try {
      const page = await open('&beat=7');
      await until(page, "d && d.sub === 'closing'", { chunk: 20 });
      await doorsShot(page);
      await page.evaluate(() => window.__muzzle.step(12)); await settle(page, 300);
      await shot(page, 'descent-7-doors-memory.png', 'beat 7: the memory of it as the doors shut');
      await page.close();
    } finally { console.log(errors.length ? `console errors (${errors.length}):\n  ${errors.join('\n  ')}` : 'console errors: none'); await browser.close(); server.close(); }
    return;
  }
  try {
    // ------------------------------------------------------------------ the whole Descent, then Night 1
    if (!args.includes('--only-passby')) {
    const page = await open('');
    const s0 = await status(page);
    console.log(`start: mode=${s0.s.mode} beat=${s0.d && s0.d.beat} screen=${s0.s.screen}`);
    // 1 LIGHT
    await until(page, "d && d.line === 'b1_fire'");
    await settle(page); await shot(page, 'descent-1-fire-dark.png', 'beat 1: "Fire." over a black frame');
    await until(page, "d && d.line === 'b1_light'", { chunk: 20 });
    await shot(page, 'descent-1-light-flash.png', 'beat 1: the bot\'s first shot (flash frame), the line fading in');
    await settle(page, 1300);
    await flashFrame(page, 'descent-1-light-flash2.png', 'beat 1: "That is all the light..." over a flash frame');
    await page.evaluate(() => window.__muzzle.step(40)); await settle(page, 300);
    await shot(page, 'descent-1-light-memory.png', 'beat 1: the line over the fading memory');
    // 2 HEARING IT
    let st = await until(page, "d && d.beat === 2 && d.line === 'b2_it'");
    timeline.push(['2', st.s.time]);
    await settle(page); await shot(page, 'descent-2-it-dark.png', 'beat 2: "That sound is it." dark');
    st = await until(page, "d && (d.beat !== 2 || (s.hunter && Math.abs(s.hunter.x - s.player.x) < 3))", { chunk: 20, maxTicks: 1500 });
    if (st.d.beat === 2) await flashFrame(page, 'descent-2-it-flash.png', 'beat 2: flash toward it, through the bars');
    else console.log('  (beat 2 ended before it came abreast: no flash frame)');
    // 3 IT HEARS YOU
    st = await until(page, "d && d.beat === 3 && d.line === 'b3_fire'");
    timeline.push(['3', st.s.time]);
    await settle(page); await shot(page, 'descent-3-fire-dark.png', 'beat 3: "Fire once." dark');
    await until(page, "d && d.sub === 'atbars'", { chunk: 20 });
    await page.evaluate(() => window.__muzzle.step(20)); await settle(page, 900);
    await flashFrame(page, 'descent-3-bars-flash.png', 'beat 3: it, at the bars, in the flash; "Every shot..."');
    await until(page, "d && d.line === 'b3_silent'");
    await settle(page); await shot(page, 'descent-3-silent-dark.png', 'beat 3: "When it goes silent..." dark');
    // 4 LETTING IT PASS
    st = await until(page, "d && d.beat === 4 && d.line === 'b4_wall'");
    timeline.push(['4', st.s.time]);
    await settle(page); await shot(page, 'descent-4-wall-dark.png', 'beat 4: "Against the wall." dark');
    await until(page, "d && d.sub === 'pause'", { chunk: 20 });
    await page.evaluate(() => window.__muzzle.step(60)); await settle(page, 600);
    await shot(page, 'descent-4-passby-dark.png', 'beat 4: it is beside you (dark: you only hear it)');
    // 5 THE SCREAM
    st = await until(page, "d && d.beat === 5", { chunk: 20 });
    timeline.push(['5', st.s.time]);
    await until(page, "d && d.line === 'b5_scream'", { chunk: 20 });
    await settle(page, 1200); await shot(page, 'descent-5-scream-dark.png', 'beat 5: the scream, line over black');
    await until(page, "ev && ev.some((e) => e.type === 'shot')", { chunk: 20 });
    await shot(page, 'descent-5-charge-flash.png', 'beat 5: the charge, in the bot\'s shot');
    await until(page, "d && d.line === 'b5_go'", { chunk: 20 });
    await settle(page, 1200); await shot(page, 'descent-5-go-dark.png', 'beat 5: "It cannot be killed..." dark');
    await until(page, "d && d.line === 'b5_door'");
    await settle(page); await shot(page, 'descent-5-door-dark.png', 'beat 5: "E closes a door." dark');
    // 6 THE RELAY
    st = await until(page, "d && d.beat === 6", { chunk: 20 });
    timeline.push(['6', st.s.time]);
    await settle(page); await flashFrame(page, 'descent-6-hold-flash.png', 'beat 6: "Hold E." flash');
    await until(page, "ev && ev.some((e) => e.type === 'relay')", { chunk: 20 });
    await until(page, "d && d.line === 'b6_loud'", { chunk: 20 });
    await page.evaluate(() => window.__muzzle.step(2));
    await shot(page, 'descent-6-relay-arc.png', 'beat 6: the relay arc');
    await settle(page, 1300); await shot(page, 'descent-6-loud-dark.png', 'beat 6: "Three of these..." dark');
    // 7 THE LIFT
    st = await until(page, "d && d.beat === 7 && d.line === 'b7_white'", { chunk: 20 });
    timeline.push(['7', st.s.time]);
    await settle(page); await shot(page, 'descent-7-white-dark.png', 'beat 7: "White marks the lift." dark');
    await until(page, "d && d.line === 'b7_board'", { chunk: 20 });
    await settle(page, 1200); await shot(page, 'descent-7-board-dark.png', 'beat 7: "Get in."');
    await until(page, "d && d.sub === 'closing'", { chunk: 20 });
    await doorsShot(page);
    st = await until(page, "d && d.done", { chunk: 20 });
    timeline.push(['done', st.s.time]);
    await settle(page, 1400); await shot(page, 'descent-7-down-black.png', 'the lift goes down (black)');
    // NIGHT 1
    st = await until(page, "s.mode === 'night'", { chunk: 20, log: false });
    const meta = await page.evaluate(() => JSON.parse(localStorage.getItem('muzzle.meta.v1')));
    const mem = await page.evaluate(() => localStorage.getItem('muzzle.memory.v1'));
    const nightInfo = await page.evaluate(() => { const w = window.__muzzle.world; return { level: w.level.def.id, mode: w.mode, brain: w.brains[0].name, nights: JSON.parse(JSON.stringify(w.brains[0].serialize())).nights, player: w.player.pos, hunter: w.hunters[0].pos }; });
    console.log('night 1:', JSON.stringify(nightInfo));
    console.log('meta after:', JSON.stringify(meta));
    console.log('memory untouched:', mem === JSON.stringify(VETERAN));
    await page.evaluate(() => window.__muzzle.step(40)); await frames(page, 3);
    await page.waitForFunction(() => { const t = document.querySelector('#ui .teach.on'); return t && /plan/.test(t.textContent); }, null, { timeout: 30000 }).catch(() => null);
    for (let i = 0; i < 10; i++) { const on = await page.evaluate(() => { const t = document.querySelector('#ui .teach.on'); return t && /plan/.test(t.textContent); }); if (on) break; await page.evaluate(() => window.__muzzle.step(15)); await frames(page, 2); }
    await settle(page, 1400); await shot(page, 'descent-night1-plan-dark.png', 'Night 1: first frame with the plan line');
    await page.evaluate(() => { const m = window.__muzzle; const p = m.world.player.pos; m.look(Math.atan2(-(11 - p.x), -(24.6 - p.z)), 0.05); }); // the plan board on the lobby's east wall
    await flashFrame(page, 'descent-night1-plan-flash.png', 'Night 1: the plan line over a flash toward the plan board');
    await page.close();
    }

    // ------------------------------------------------------------------ the pass-by, in a flash (a mistake), and the fail fade
    if (!args.includes('--no-passby') && !args.includes('--only-passby-skip')) {
      const p2 = await open('&beat=4');
      await until(p2, "d && d.sub === 'pause'", { chunk: 20 });
      const dd = await p2.evaluate(() => { const w = window.__muzzle.world; return Math.hypot(w.hunters[0].pos.x - w.player.pos.x, w.hunters[0].pos.z - w.player.pos.z); });
      await p2.evaluate(() => window.__muzzle.step(30));
      // the panicked player turns toward it (turning makes no sound) and fires
      await p2.evaluate(() => { const m = window.__muzzle; const w = m.world, h = w.hunters[0]; m.look(Math.atan2(-(h.pos.x - w.player.pos.x), -(h.pos.z - w.player.pos.z)), 0.12); });
      await settle(p2, 300);
      // software GL takes seconds per frame: hold the (wall-time) fade back for these two frames, which a player sees
      // in the ~1 s before the black comes down
      const hold = await p2.addStyleTag({ content: '#ui .hud > div.curtain { transition: none !important; opacity: 0 !important; }' });
      await flashFrame(p2, 'descent-4-passby-flash.png', `beat 4: closest approach (${dd.toFixed(2)} m), the panicked shot`);
      await p2.evaluate(() => window.__muzzle.step(8));
      await shot(p2, 'descent-4-heard.png', 'beat 4: it turns on you (the memory of the flash)');
      await hold.evaluate((el) => el.remove());
      await until(p2, "d && d.curtain", { chunk: 20, maxTicks: 600 });
      await p2.evaluate(() => window.__muzzle.step(60)); await settle(p2, 2600);
      await shot(p2, 'descent-4-fail-curtain.png', 'beat 4 fail: "It heard you." on black');
      await until(p2, "d && !d.fail && d.beat === 4", { chunk: 20, maxTicks: 600 });
      await settle(p2, 1500);
      const back = await p2.evaluate(() => window.__muzzle.getState());
      console.log(`  restored: beat 4 checkpoint, player (${back.player.x.toFixed(1)}, ${back.player.z.toFixed(1)}) time ${back.time.toFixed(2)}`);
      await p2.close();
    }
    // ------------------------------------------------------------------ the charge, close: a player who waits before firing
    if (!args.includes('--no-charge') && !args.includes('--only-passby')) {
      // the correct bot fires at once; for this frame the player (the no-shoot bot) holds fire until it is close
      const p4 = await (async () => {
        const page = await browser.newPage({ viewport: VIEW });
        page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/AudioContext|toNonIndexed|GPU stall|swiftshader|WebGL-|Automatic fallback|useProgram/i.test(m.text())) errors.push(m.type() + ': ' + m.text()); });
        page.on('pageerror', (e) => errors.push(String(e)));
        await page.goto(`http://127.0.0.1:${port}/?debug=1&autostart=1&paused=1&seed=7&quality=${quality}&mode=descent&beat=5&bot=descent:no-shoot`);
        await page.waitForFunction(() => window.__muzzle && window.__muzzle.ready, null, { timeout: 60000 });
        await page.evaluate(() => { window.__muzzle.stepPaused = true; });
        await page.addStyleTag({ content: 'body > div[style*="monospace"] { display: none !important; }' });
        await page.waitForTimeout(2000);
        return page;
      })();
      await until(p4, "d && d.line === 'b5_scream'", { chunk: 20 });
      const near = await until(p4, "s.hunter && s.hunter.mode === 'charge' && Math.hypot(s.hunter.x - s.player.x, s.hunter.z - s.player.z) < 4.5", { chunk: 20, maxTicks: 600 });
      await p4.evaluate(() => { const m = window.__muzzle; const w = m.world, h = w.hunters[0]; m.look(Math.atan2(-(h.pos.x - w.player.pos.x), -(h.pos.z - w.player.pos.z)), 0.05); });
      await flashFrame(p4, 'descent-5-charge-close-flash.png', `beat 5: the charge at ${Math.hypot(near.s.hunter.x - near.s.player.x, near.s.hunter.z - near.s.player.z).toFixed(1)} m (a player who held fire)`);
      await p4.close();
    }
  } catch (e) {
    console.error('FAILED:', e.message);
    process.exitCode = 1;
  } finally {
    console.log('timeline (sim s at beat start):', timeline.map(([b, t]) => `${b}@${t.toFixed(1)}`).join('  '));
    console.log(errors.length ? `console errors (${errors.length}):\n  ${errors.join('\n  ')}` : 'console errors: none');
    if (errors.length) process.exitCode = 1;
    await browser.close();
    server.close();
  }
})();
