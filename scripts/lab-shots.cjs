/**
 * Renders contact sheets of the creature and the viewmodel from lab.html in headless Chromium.
 * Usage: node scripts/lab-shots.cjs [filter]   (filter = substring of the sheet name)
 * Writes docs/screens/creature-*.png and docs/screens/gun-*.png.
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'screens');
const filter = process.argv[2] || '';

const D = [12, 5, 1.5];
const toCam = undefined;
const modeRows = {
  dormant: { mode: 'dormant', speed: 0, time: 1.5 },
  'roam (low walk)': { mode: 'roam', speed: 1.1, time: 2.2 },
  'listening, tall stop': { mode: 'investigate', posture: 'upright', speed: 0, time: 2.0, alert: 0.5 },
  'listening (stopped)': { mode: 'investigate', speed: 0, time: 2.0, alert: 0.5 },
  'stalk (crawl)': { mode: 'stalk', speed: 1.0, time: 2.3, alert: 0.7 },
  'charge (gallop)': { mode: 'charge', speed: 4.5, time: 1.6, alert: 1 },
  'staggered (recoil +0.12s)': { mode: 'charge', speed: 0, time: 1.32, alert: 1, events: [{ at: 1.2, type: 'stagger' }] },
  'staggered (+0.7s)': { mode: 'charge', speed: 0, time: 1.9, alert: 1, events: [{ at: 1.2, type: 'stagger' }] },
  'attack windup': { mode: 'stalk', speed: 0, time: 1.65, alert: 1, events: [{ at: 1.2, type: 'windup' }] },
  'attack lunge': { mode: 'stalk', speed: 0, time: 2.0, alert: 1, events: [{ at: 1.2, type: 'windup' }] },
};
function modeSheet(names) {
  const cells = [];
  for (const n of names) for (const d of D) {
    const cfg = { ...modeRows[n], dist: d, light: 'flash', moveYaw: toCam, lateral: d > 2 ? 0.3 : 0.15 };
    cells.push({ kind: 'creature', cfg, label: `${n} @ ${d} m` });
  }
  return cells;
}

const SHEETS = {
  'creature-modes-a': () => ({ cols: 3, w: 480, h: 300, cells: modeSheet(['roam (low walk)', 'listening (stopped)', 'listening, tall stop']), title: 'The Auditor under muzzle flash: modes x distance (12 m / 5 m / 1.5 m)' }),
  'creature-modes-b': () => ({ cols: 3, w: 480, h: 300, cells: modeSheet(['stalk (crawl)', 'charge (gallop)', 'staggered (recoil +0.12s)']), title: 'The Auditor under muzzle flash: modes x distance' }),
  'creature-modes-c': () => ({ cols: 3, w: 480, h: 300, cells: modeSheet(['dormant', 'attack windup', 'attack lunge']), title: 'The Auditor under muzzle flash: modes x distance' }),
  'creature-corridor': () => {
    const cells = [];
    for (const d of [10, 20, 30, 45]) cells.push({ kind: 'creature', cfg: { mode: 'stalk', speed: 0, time: 2, dist: d, light: 'flash', alert: 0.9, wallBehind: d + 3, cam: { x: 0, y: 1.62, z: 0, yaw: 0, pitch: -0.02 } }, label: `${d} m, flash` });
    cells.push({ kind: 'creature', cfg: { mode: 'stalk', speed: 0, time: 2, dist: 30, light: 'dark', alert: 0.9, wallBehind: 33, cam: { x: 0, y: 1.62, z: 0, yaw: 0, pitch: -0.02 } }, label: '30 m, darkness (must be black)' });
    cells.push({ kind: 'creature', cfg: { mode: 'roam', speed: 1.1, time: 2.2, dist: 30, light: 'flash', alert: 0.9, wallBehind: 33, moveYaw: -Math.PI / 2, cam: { x: 0, y: 1.62, z: 0, yaw: 0, pitch: -0.02 } }, label: '30 m, flash, crossing (dish turned to you)' });
    return { cols: 3, w: 560, h: 315, cells, title: 'Retro-reflective dish lining down a corridor (spot light, inverse square)' };
  },
  'creature-turntable': () => {
    const cells = [];
    for (const [label, base] of [['low walk (still)', { mode: 'roam', posture: 'low', speed: 0, time: 1.5 }], ['listening', { mode: 'investigate', speed: 0, time: 2, alert: 0.4 }]]) {
      for (let k = 0; k < 4; k++) {
        const yaw = k * Math.PI / 2 + 0.35;
        cells.push({ kind: 'creature', cfg: { ...base, dist: 0, facing: 0, light: 'lit', orbit: { yaw, radius: 4.3, height: 1.35, lookY: 1.1 }, wallBehind: 9, headYaw: 0, fov: 34 }, label: `${label} yaw ${(yaw * 57.3).toFixed(0)}` });
      }
    }
    return { cols: 4, w: 360, h: 420, cells, title: 'Turntable, fully lit (inspection)' };
  },
  'creature-detail': () => {
    const up = { mode: 'roam', posture: 'upright', speed: 0, time: 1.5, dist: 0, facing: 0, light: 'lit', wallBehind: 9, headYaw: 0, fov: 30 };
    const cells = [
      { kind: 'creature', cfg: { ...up, orbit: { yaw: Math.PI - 0.3, radius: 1.6, height: 1.9, lookY: 1.75 } }, label: 'dish, front' },
      { kind: 'creature', cfg: { ...up, orbit: { yaw: Math.PI / 2 + 0.2, radius: 1.6, height: 1.9, lookY: 1.7 } }, label: 'dish, side' },
      { kind: 'creature', cfg: { ...up, orbit: { yaw: 0.6, radius: 1.8, height: 1.7, lookY: 1.5 } }, label: 'back, scapulae' },
      { kind: 'creature', cfg: { mode: 'investigate', speed: 0, time: 2, dist: 0, facing: 0, light: 'lit', wallBehind: 9, headYaw: 0, fov: 30, orbit: { yaw: Math.PI - 0.8, radius: 1.6, height: 0.9, lookY: 0.4 } }, label: 'planted hand' },
    ];
    return { cols: 2, w: 520, h: 420, cells, title: 'Detail, fully lit' };
  },
  'creature-lod': () => {
    const cells = [];
    for (const q of ['low', 'medium', 'high']) cells.push({ kind: 'creature', cfg: { mode: 'investigate', speed: 0, time: 2, dist: 0, facing: 0, light: 'lit', wallBehind: 9, headYaw: 0, fov: 34, quality: q, orbit: { yaw: Math.PI - 0.6, radius: 3.6, height: 1.3, lookY: 0.8 } }, label: 'quality ' + q });
    return { cols: 3, w: 420, h: 360, cells, title: 'LOD tiers (listening, lit)' };
  },
  'creature-gait': () => {
    const cells = [];
    for (const [label, mode, speed] of [['walk', 'roam', 1.2], ['crawl', 'stalk', 1.0], ['gallop', 'charge', 4.5]]) {
      const cycle = 2.6 / speed;
      for (let k = 0; k < 8; k++) {
        cells.push({ kind: 'creature', cfg: { mode, speed, time: 2 + (k / 8) * cycle, dist: 0, moveYaw: -Math.PI / 2, light: 'lit', orbit: { yaw: 0, radius: 5.2, height: 1.2, lookY: 1.0 }, wallBehind: 9, alert: 0.2, fov: 36 }, label: `${label} ${k}/8` });
      }
    }
    return { cols: 8, w: 260, h: 260, cells, title: 'Gait: 8 phases (walk / crawl / gallop), side view, locked to gaitPhase' };
  },
  'creature-shadow': () => {
    const cells = [
      { kind: 'creature', cfg: { mode: 'investigate', speed: 0, time: 2, dist: 1.9, light: 'flash', lateral: -0.7, wallBehind: 4.5, alert: 0.8 }, label: 'listening 1.9 m, wall 4.5 m' },
      { kind: 'creature', cfg: { mode: 'stalk', speed: 0, time: 1.65, dist: 2.2, light: 'flash', lateral: 0.7, wallBehind: 5, events: [{ at: 1.2, type: 'windup' }], alert: 1 }, label: 'windup 2.2 m, wall 5 m' },
      { kind: 'creature', cfg: { mode: 'stalk', speed: 1, time: 2.2, dist: 2.4, light: 'flash', lateral: -0.5, wallBehind: 4.5, alert: 0.8, moveYaw: Math.PI / 2 }, label: 'crawl crossing 2.4 m' },
      { kind: 'creature', cfg: { mode: 'roam', speed: 1.1, time: 2.4, dist: 3, light: 'flash', lateral: 0.6, wallBehind: 6, alert: 0.1, moveYaw: -Math.PI / 2 }, label: 'walk crossing 3 m' },
      { kind: 'creature', cfg: { mode: 'investigate', speed: 0, time: 2, dist: 3.2, light: 'flash', lateral: 0.75, sideWall: 1.45, wallBehind: 12, alert: 0.8, cam: { x: -0.4, y: 1.62, z: 0, yaw: -0.25, pitch: -0.05 } }, label: 'listening by a side wall' },
      { kind: 'creature', cfg: { mode: 'stalk', speed: 0, time: 1.65, dist: 3.5, light: 'flash', lateral: -0.8, sideWall: -1.6, wallBehind: 12, events: [{ at: 1.2, type: 'windup' }], alert: 1, cam: { x: 0.4, y: 1.62, z: 0, yaw: 0.28, pitch: 0.05 } }, label: 'windup by a side wall' },
    ];
    return { cols: 2, w: 640, h: 400, cells, title: 'Shadows under the muzzle light (the light is at the gun: the shadow hides behind the body unless a wall rakes it)' };
  },
  'gun-states': () => {
    const cells = [
      { kind: 'gun', cfg: { light: 'dark' }, label: 'dark: tritium dots only' },
      { kind: 'gun', cfg: { light: 'dark', mode: 'walk', time: 1.6 }, label: 'dark, walking' },
      { kind: 'gun', cfg: { light: 'flash', shotAgo: 0.008 }, label: 'flash (shot +8 ms): flame + gas fill' },
      { kind: 'gun', cfg: { light: 'flash', shotAgo: 0.008, reduced: true }, label: 'flash +8 ms, reducedFlash' },
      { kind: 'gun', cfg: { light: 'flash', shotAgo: 0.035 }, label: 'mid-recoil (+35 ms)' },
      { kind: 'gun', cfg: { light: 'lit', reloadAt: 0.55, mag: 0, time: 2.4 }, label: 'reload: mag out (lit)' },
      { kind: 'gun', cfg: { light: 'lit', reloadAt: 1.0, mag: 0, time: 2.4 }, label: 'reload: mag in (lit)' },
      { kind: 'gun', cfg: { light: 'lit', reloadAt: 1.5, mag: 0, time: 2.4 }, label: 'reload: overhand rack (lit)' },
      { kind: 'gun', cfg: { light: 'flash', shotAgo: 0.06, mag: 0 }, label: 'empty: slide locked (flash)' },
      { kind: 'gun', cfg: { light: 'dark', shotAgo: 0.4, mag: 0 }, label: 'empty in the dark: cue' },
      { kind: 'gun', cfg: { light: 'dark', mode: 'run', time: 1.3 }, label: 'dark, running (lowered)' },
      { kind: 'gun', cfg: { light: 'lit' }, label: 'idle (lit, reference)' },
    ];
    return { cols: 3, w: 480, h: 270, cells, title: 'Viewmodel states (camera view, 75 deg FOV)' };
  },
  'gun-inspect': () => {
    const cells = [
      { kind: 'gun', cfg: { light: 'lit', inspect: { yaw: Math.PI / 2, pitch: 0.05, dist: 0.75 } }, label: 'right side' },
      { kind: 'gun', cfg: { light: 'lit', inspect: { yaw: -Math.PI / 2, pitch: 0.05, dist: 0.75 } }, label: 'left side' },
      { kind: 'gun', cfg: { light: 'lit', inspect: { yaw: 0.9, pitch: 0.45, dist: 0.7 } }, label: 'three-quarter rear' },
      { kind: 'gun', cfg: { light: 'lit', inspect: { yaw: 2.4, pitch: 0.25, dist: 0.7 } }, label: 'three-quarter front' },
    ];
    return { cols: 2, w: 560, h: 380, cells, title: 'Viewmodel inspection (lit, detached third-person camera)' };
  },
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const { createServer } = await import('vite');
  const server = await createServer({ root: ROOT, logLevel: 'error', server: { port: 0, host: '127.0.0.1' } });
  await server.listen();
  const port = server.httpServer.address().port;
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(`http://127.0.0.1:${port}/lab.html?auto=1`);
    await page.waitForFunction(() => window.lab && window.lab.ready, null, { timeout: 120000 });
    for (const [name, make] of Object.entries(SHEETS)) {
      if (filter && !name.includes(filter)) continue;
      const s = make();
      const t0 = Date.now();
      const url = await page.evaluate(({ cells, cols, w, h, title }) => window.lab.sheet(cells, cols, w, h, title), s);
      const file = path.join(OUT, name + '.png');
      fs.writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
      console.log(`wrote ${path.relative(ROOT, file)} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    }
  } finally {
    if (errors.length) console.log('page messages:\n  ' + [...new Set(errors)].slice(0, 20).join('\n  '));
    await browser.close();
    await server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
