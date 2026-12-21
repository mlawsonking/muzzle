/**
 * Offline audio verification. Bundles scripts/audio-harness.ts (the REAL engine + sim) with
 * esbuild, renders scripted scenes in headless Chromium through an OfflineAudioContext, writes
 * stereo WAVs and spectrogram PNGs to docs/audio/, analyses them and asserts:
 *   no clipping / no NaN, gunshot-to-footstep ratio band, ILD tracks azimuth, occlusion removes
 *   HF, reverb tail ordering anechoic < small < spine < machine hall, anechoic noise-floor drop,
 *   night mode quieter, no voice leak; navigation cues (wall scuff on the touching side, one bump per
 *   collision, the air of an open doorway lateralised to its side and absent behind a closed door) and
 *   the player's own footstep echo growing with room size.
 * Usage: node scripts/audio-render.cjs [--no-files] [scene ...]
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const esbuild = require('esbuild');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'audio');
const args = process.argv.slice(2);
const NO_FILES = args.includes('--no-files');
const only = args.filter((a) => !a.startsWith('--'));

// ------------------------------------------------------------------ dsp helpers
function decode(b64) { const b = Buffer.from(b64, 'base64'); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); }
const db = (x) => 10 * Math.log10(Math.max(x, 1e-20));
function peakOf(...chs) { let m = 0; for (const c of chs) for (let i = 0; i < c.length; i++) { const v = Math.abs(c[i]); if (v > m) m = v; } return m; }
function hasNaN(...chs) { for (const c of chs) for (let i = 0; i < c.length; i++) if (!Number.isFinite(c[i])) return true; return false; }
function energy(c, a, b) { let s = 0; for (let i = Math.max(0, a); i < Math.min(c.length, b); i++) s += c[i] * c[i]; return s; }
function maxAbs(c, a, b) { let m = 0; for (let i = Math.max(0, a); i < Math.min(c.length, b); i++) { const v = Math.abs(c[i]); if (v > m) m = v; } return m; }
function biquadLP(x, sr, f, q = 0.707) {
  const w = 2 * Math.PI * f / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * q);
  const a0 = 1 + al, b0 = (1 - cw) / 2 / a0, b1 = (1 - cw) / a0, b2 = b0, a1 = -2 * cw / a0, a2 = (1 - al) / a0;
  const y = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; }
  return y;
}
function biquadHP(x, sr, f, q = 0.707) {
  const w = 2 * Math.PI * f / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * q);
  const a0 = 1 + al, b0 = (1 + cw) / 2 / a0, b1 = -(1 + cw) / a0, b2 = b0, a1 = -2 * cw / a0, a2 = (1 - al) / a0;
  const y = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; }
  return y;
}
/** time from the energy maximum (10 ms windows) until it stays below `drop` dB under it, within [a,b) */
function decayAfter(L0, R0, sr, a, b, drop = 40) {
  // measured in the 300 Hz..3 kHz band (like RT measurements; also keeps the post-shot tinnitus out)
  const band = (x) => biquadLP(biquadLP(biquadHP(x, sr, 300), sr, 2500), sr, 2500);
  const L = band(L0), R = band(R0);
  const win = Math.floor(sr * 0.01); const env = [];
  for (let i = a; i + win <= b; i += win) env.push(energy(L, i, i + win) + energy(R, i, i + win));
  let mi = 0; for (let k = 1; k < env.length; k++) if (env[k] > env[mi]) mi = k;
  const lim = env[mi] * Math.pow(10, -drop / 10); let last = mi;
  for (let k = mi; k < env.length; k++) if (env[k] > lim) last = k;
  return (last - mi) * 0.01;
}
function windowRmsDb(L, R, sr, a, b, win = 0.05) {
  const n = Math.floor(sr * win), out = [];
  for (let i = Math.floor(a * sr); i + n <= Math.floor(b * sr); i += n) out.push(db((energy(L, i, i + n) + energy(R, i, i + n)) / (2 * n)));
  return out;
}
/** scenes whose point is that (almost) nothing is heard */
const MAY_BE_SILENT = new Set(['beacon-25m', 'beacon-door-closed', 'nav-free', 'nav-door-closed']);
const pct = (arr, p) => { const s = [...arr].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
function corr(a, b) { const n = a.length, ma = a.reduce((s, v) => s + v, 0) / n, mb = b.reduce((s, v) => s + v, 0) / n; let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; } return sab / Math.sqrt(saa * sbb); }

// ------------------------------------------------------------------ files
function writeWav(file, L, R, sr) {
  const n = L.length, buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767))), 44 + i * 4);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767))), 46 + i * 4);
  }
  fs.writeFileSync(file, buf);
}
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function writePng(file, w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]));
}
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < len / 2; k++) { const a = i + k, b = a + len / 2; const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr; re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti; const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr; } }
  }
}
const STOPS = [[0, 0, 0, 4], [0.25, 60, 10, 100], [0.5, 180, 50, 90], [0.75, 245, 130, 20], [1, 252, 250, 160]];
function cmap(v) { v = Math.max(0, Math.min(1, v)); for (let i = 1; i < STOPS.length; i++) if (v <= STOPS[i][0]) { const a = STOPS[i - 1], b = STOPS[i], t = (v - a[0]) / (b[0] - a[0]); return [a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t]; } return [252, 250, 160]; }
/** log-frequency spectrogram (30 Hz .. 20 kHz), 0..-90 dBFS, with faint lines at 100 Hz, 1 kHz, 10 kHz */
function spectrogram(file, L, R, sr, t0, t1, N = 2048, W = 1000, H = 320) {
  const a = Math.floor(t0 * sr), b = Math.floor(t1 * sr), hop = Math.max(1, Math.floor((b - a) / W));
  const win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
  // normalised to the loudest bin in the image, 80 dB range
  const rgb = Buffer.alloc(W * H * 3); const cols = [];
  let top = 1e-12;
  for (let x = 0; x < W; x++) {
    const re = new Float64Array(N), im = new Float64Array(N); const c = a + x * hop - N / 2;
    for (let i = 0; i < N; i++) { const j = c + i; re[i] = j >= 0 && j < L.length ? 0.5 * (L[j] + R[j]) * win[i] : 0; }
    fft(re, im);
    const col = new Float64Array(H);
    for (let y = 0; y < H; y++) { const f = 30 * Math.pow(20000 / 30, (H - 1 - y) / (H - 1)); const k = Math.min(N / 2 - 1, Math.round(f / (sr / N))); col[y] = Math.hypot(re[k], im[k]); if (col[y] > top) top = col[y]; }
    cols.push(col);
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      const v = (20 * Math.log10(cols[x][y] / top + 1e-12) + 80) / 80;
      let [r, g, bb] = cmap(v);
      if ([100, 1000, 10000].some((lf) => Math.abs(y - (H - 1) * (1 - Math.log(lf / 30) / Math.log(20000 / 30))) < 0.5)) { r = r * 0.6 + 40; g = g * 0.6 + 40; bb = bb * 0.6 + 40; }
      const o = (y * W + x) * 3; rgb[o] = r; rgb[o + 1] = g; rgb[o + 2] = bb;
    }
  }
  writePng(file, W, H, rgb);
}

// ------------------------------------------------------------------ main
(async () => {
  const bundle = await esbuild.build({ entryPoints: [path.join(__dirname, 'audio-harness.ts')], bundle: true, format: 'iife', write: false, target: 'es2022', logLevel: 'silent' });
  const code = bundle.outputFiles[0].text;
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const consoleErrors = [];
  const newPage = async () => {
    const page = await browser.newPage();
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => consoleErrors.push(String(e)));
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.addScriptTag({ content: code });
    return page;
  };
  const p0 = await newPage();
  const all = await p0.evaluate(() => window.__harness.scenes);
  await p0.close();
  const scenes = only.length ? all.filter((s) => only.includes(s)) : all;
  const R = {};
  for (const name of scenes) {
    const t0 = Date.now();
    let r = null;
    for (let attempt = 0; attempt < 3 && !r; attempt++) {
      const page = await newPage(); // fresh page per scene: each engine synthesises ~70 MB of buffers
      r = await Promise.race([page.evaluate((n) => window.__harness.render(n), name), new Promise((res) => setTimeout(() => res(null), 300000))]);
      await page.close().catch(() => {});
      if (!r) console.log(`   ${name}: offline render stalled, retrying`);
    }
    if (!r) throw new Error('scene failed to render: ' + name);
    r.Ld = decode(r.L); r.Rd = decode(r.R); delete r.L; delete r.R;
    r.ms = Date.now() - t0;
    R[name] = r;
    console.log(`rendered ${name.padEnd(20)} ${(r.Ld.length / r.sampleRate).toFixed(1)} s in ${r.ms} ms  peak ${(20 * Math.log10(peakOf(r.Ld, r.Rd) + 1e-12)).toFixed(1)} dBFS  voices@end ${r.voicesEnd.voices}/${r.voicesEnd.headVoices} peak ${r.voicesEnd.peak}${r.errors.length ? '  ERRORS ' + r.errors.length : ''}`);
    for (const e of r.errors.slice(0, 3)) console.log('   ' + e.split('\n').slice(0, 3).join(' | '));
    if (args.includes('--dump')) for (const d of r.debug) console.log('   ', JSON.stringify(d));
    if (r.probes.length && args.includes('--probes')) console.log('    probes', JSON.stringify(r.probes.slice(0, 6)));
  }
  await browser.close();

  // ------------------------------------------------------------ analysis
  const report = { generated: new Date().toISOString(), scenes: {}, checks: [] };
  let failed = 0;
  const check = (ok, msg, value) => { report.checks.push({ ok: !!ok, msg, value }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}${value !== undefined ? '  = ' + JSON.stringify(value) : ''}`); if (!ok) failed++; };
  const sr = 44100;
  for (const [name, r] of Object.entries(R)) {
    const pk = 20 * Math.log10(peakOf(r.Ld, r.Rd) + 1e-12);
    report.scenes[name] = { seconds: r.Ld.length / r.sampleRate, peakDbfs: +pk.toFixed(2), renderMs: r.ms, voicesEnd: r.voicesEnd, marks: r.marks, errors: r.errors.length };
    if (MAY_BE_SILENT.has(name)) check(pk < 0, `${name}: peak below 0 dBFS`, +pk.toFixed(2));
    else check(pk < 0 && pk > -60, `${name}: peak below 0 dBFS (and not silent)`, +pk.toFixed(2));
    check(!hasNaN(r.Ld, r.Rd), `${name}: no NaN/Inf samples`);
    check(r.errors.length === 0, `${name}: no engine exceptions`, r.errors.length);
  }
  // ---------------------------------------------------------- wayfinding beacons (presentation only)
  const probe = (r, k) => (r.probes.find((p) => p[0] === k) || [])[1];
  const lvl = (r, a = 0.2, b) => { const i0 = Math.floor(a * sr), i1 = Math.floor((b ?? r.Ld.length / sr) * sr); const pkv = Math.max(maxAbs(r.Ld, i0, i1), maxAbs(r.Rd, i0, i1)); return 20 * Math.log10(pkv + 1e-12); };
  const B = {};
  for (const n of ['beacon-5m', 'beacon-12m', 'beacon-25m', 'beacon-door-open', 'beacon-door-closed']) if (R[n]) B[n] = { peakDb: +lvl(R[n]).toFixed(1), path: +(+probe(R[n], 'path')).toFixed(1) };
  if (B['beacon-5m'] && B['beacon-12m'] && B['beacon-25m']) {
    report.beacons = B;
    console.log('   beacons', JSON.stringify(B));
    check(B['beacon-5m'].peakDb > -50, 'beacon: clearly audible at 5 m (peak > -50 dBFS)', B['beacon-5m']);
    check(B['beacon-12m'].peakDb > -75 && B['beacon-12m'].peakDb < B['beacon-5m'].peakDb - 5, 'beacon: faint at 12 m (audible, > 5 dB under 5 m)', B['beacon-12m']);
    check(B['beacon-25m'].path > 22 && B['beacon-25m'].peakDb < -100, 'beacon: gone at ~25 m of path', B['beacon-25m']);
    const n5 = probe(R['beacon-5m'], 'beacons');
    check(n5 >= 2 && n5 <= 4, 'beacon: a slow tick (~1.4 s): 2..4 ticks in 4.3 s', n5);
  }
  if (B['beacon-door-open'] && B['beacon-door-closed']) {
    check(B['beacon-door-open'].peakDb > -70 && B['beacon-door-closed'].peakDb < B['beacon-door-open'].peakDb - 10, 'beacon: comes through an open doorway, much quieter (or gone) through the closed door', { open: B['beacon-door-open'], closed: B['beacon-door-closed'] });
    const hfo = (() => { const r = R['beacon-door-open']; const h = biquadHP(r.Ld, sr, 3000), hr = biquadHP(r.Rd, sr, 3000); return (energy(h, 0, r.Ld.length) + energy(hr, 0, r.Ld.length)) / (energy(r.Ld, 0, r.Ld.length) + energy(r.Rd, 0, r.Ld.length)); })();
    report.beacons.doorOpenHfShare = +hfo.toFixed(4);
  }
  if (R['beacon-throw']) {
    const r = R['beacon-throw'], a = probe(r, 'beaconsAtThrow'), b = probe(r, 'beaconsEnd');
    check(a >= 2 && b === a, 'beacon: stops the moment its relay is thrown', { atThrow: a, end: b });
  }
  if (R['lift-chime']) {
    const r = R['lift-chime'], m = Object.fromEntries(r.marks), a = probe(r, 'chimesAtCall'), b = probe(r, 'chimesEnd');
    const before = lvl(r, 0.2, m.called), after = lvl(r, m.called + 1.6, r.Ld.length / sr);
    check(a >= 2 && b === a, 'lift panel chimes while powered and stops once the lift is called', { atCall: a, end: b });
    check(before > -55, 'lift chime audible in the lobby (peak > -55 dBFS)', +before.toFixed(1));
    check(probe(r, 'voicesEnd') === 0, 'lift-chime: no voice left playing after the cues stop', probe(r, 'voicesEnd'));
    report.liftChime = { peakDb: +before.toFixed(1), afterCallPeakDb: +after.toFixed(1), chimes: a };
  }
  // ---------------------------------------------------------- navigation by touch and ear (presentation only)
  const navOf = (r) => r.probes.filter((p) => p[0] === 'nav').map((p) => p[1]);
  const band = (x, lo, hi) => biquadLP(biquadHP(x, sr, lo), sr, hi);
  const rmsDb = (r, a, b, lo = 0, hi = 0) => {
    const i0 = Math.floor(a * sr), i1 = Math.floor(b * sr);
    const L = lo ? band(r.Ld, lo, hi) : r.Ld, Rr = lo ? band(r.Rd, lo, hi) : r.Rd;
    return { L: db(energy(L, i0, i1) / Math.max(1, i1 - i0)), R: db(energy(Rr, i0, i1) / Math.max(1, i1 - i0)), both: db((energy(L, i0, i1) + energy(Rr, i0, i1)) / (2 * Math.max(1, i1 - i0))) };
  };
  report.nav = {};
  if (R['nav-wall-slide'] && R['nav-free']) {
    const r = R['nav-wall-slide'], n = navOf(r), last = n[n.length - 1];
    const slide = n.filter((p) => p.t > 2.4 && p.t < 5.8);
    const touchShare = slide.filter((p) => p.touching && p.scuff > 0).length / Math.max(1, slide.length);
    const s0 = rmsDb(r, 2.5, 5.8, 500, 4000), f0 = rmsDb(R['nav-free'], 1.0, 3.8, 500, 4000), stillAfter = rmsDb(r, 6.4, 7.4);
    report.nav.wallSlide = { touchShare: +touchShare.toFixed(2), bumps: last.bumps, slideDb: +s0.both.toFixed(1), freeDb: +f0.both.toFixed(1), ildRminusL: +(s0.R - s0.L).toFixed(1), afterStopDb: +stillAfter.both.toFixed(1) };
    check(touchShare > 0.9, 'wall-slide: the body is detected touching the wall while sliding along it', report.nav.wallSlide.touchShare);
    check(s0.both > f0.both + 15 && s0.both > -75, 'wall-slide: an audible scuff (500-4000 Hz) > 15 dB over walking free in the middle of the corridor', { slide: report.nav.wallSlide.slideDb, free: report.nav.wallSlide.freeDb });
    check(s0.L > s0.R + 3, 'wall-slide: the scuff is on the side of the wall (left ear louder by > 3 dB)', report.nav.wallSlide.ildRminusL);
    check(last.bumps === 1, 'wall-slide: exactly one bump (stepping into the wall), none while sliding', last.bumps);
    check(stillAfter.both < s0.both - 20, 'wall-slide: the scuff stops when the body stops', report.nav.wallSlide.afterStopDb);
  }
  if (R['nav-bump']) {
    const r = R['nav-bump'], n = navOf(r), last = n[n.length - 1];
    const hit = n.find((p) => p.bumps > 0);
    const pk = lvl(r, 0.5, 1.8), before = lvl(r, 0.05, 0.5), pushing = rmsDb(r, 1.9, 3.4);
    report.nav.bump = { bumps: last.bumps, at: hit ? hit.t : null, peakDb: +pk.toFixed(1), beforeDb: +before.toFixed(1), pushingRmsDb: +pushing.both.toFixed(1) };
    check(last.bumps === 1 && pk > -55 && before < -90, 'bump: walking into a wall makes one small dull bump (peak > -55 dBFS), nothing before', report.nav.bump);
    check(pushing.both < -80, 'bump: no scuff while pushing head-on into the wall', report.nav.bump.pushingRmsDb);
  }
  if (R['nav-free']) {
    const n = navOf(R['nav-free']);
    check(n.every((p) => !p.touching && p.bumps === 0 && p.portals.length === 0), 'nav-free: walking the middle of the corridor: no contact, no bump, no doorway cue');
  }
  if (R['nav-door-open'] && R['nav-door-closed']) {
    const ro = R['nav-door-open'], rc = R['nav-door-closed'], no = navOf(ro), nc = navOf(rc);
    const near = no.filter((p) => Math.abs(p.x - 40) < 1.2), far = no.filter((p) => Math.abs(p.x - 40) > 3.2);
    const t0 = near[0].t, t1 = near[near.length - 1].t;
    const o = rmsDb(ro, t0, t1), ob = rmsDb(ro, t0, t1, 300, 4000), c = rmsDb(rc, t0, t1), farDb = far.length ? rmsDb(ro, Math.max(0.2, far[0].t), far[0].t + 0.6).both : -200;
    const sides = near.flatMap((p) => p.portals.filter((q) => q.id === 'd_spine_instr').map((q) => q.side));
    report.nav.doorway = { window: [+t0.toFixed(2), +t1.toFixed(2)], openDb: +o.both.toFixed(1), closedDb: +c.both.toFixed(1), farDb: +farDb.toFixed(1), ildRminusL: +(o.R - o.L).toFixed(1), ildBandRminusL: +(ob.R - ob.L).toFixed(1), meanSide: +(sides.reduce((a, b) => a + b, 0) / Math.max(1, sides.length)).toFixed(2), beyond: near[0].portals[0] && near[0].portals[0].beyond, doorOpen: probe(ro, 'door'), doorClosed: probe(rc, 'door') };
    check(sides.length > 0 && near.every((p) => p.portals.some((q) => q.id === 'd_spine_instr' && q.beyond === 'instrument_store')), 'doorway: passing the open Instrument Store door, its air is present', report.nav.doorway.beyond);
    check(o.both > -72 && o.both > c.both + 20, 'doorway: clearly audible at the open doorway (> 20 dB over the same walk past it closed)', { open: report.nav.doorway.openDb, closed: report.nav.doorway.closedDb });
    check(o.R > o.L + 3 && ob.R > ob.L + 6 && report.nav.doorway.meanSide > 0.3, 'doorway: lateralised to the doorway\'s side (right ear louder: > 3 dB broadband, > 6 dB in 300-4000 Hz)', { ild: report.nav.doorway.ildRminusL, ildBand: report.nav.doorway.ildBandRminusL, side: report.nav.doorway.meanSide });
    check(nc.every((p) => !p.portals.some((q) => q.id === 'd_spine_instr')), 'doorway: the closed door leaks nothing (no cue from it on the whole walk)');
    check(farDb < o.both - 12, 'doorway: local (> 3 m from the opening it is > 12 dB down)', { near: report.nav.doorway.openDb, far: report.nav.doorway.farDb });
  }
  {
    const E = {};
    for (const room of ['records', 'spine', 'machine_hall']) {
      const r = R['echo-' + room]; if (!r) continue;
      const L = band(r.Ld, 300, 3000), Rr = band(r.Rd, 300, 3000), win = Math.floor(sr * 0.01);
      let mi = 0, me = 0; for (let i = Math.floor(0.3 * sr); i + win < Math.floor(1.3 * sr); i += win) { const e = energy(L, i, i + win) + energy(Rr, i, i + win); if (e > me) { me = e; mi = i; } }
      const late = (energy(L, mi + Math.floor(0.12 * sr), mi + Math.floor(0.5 * sr)) + energy(Rr, mi + Math.floor(0.12 * sr), mi + Math.floor(0.5 * sr))) / (0.38 * sr);
      const direct = (energy(L, mi, mi + Math.floor(0.03 * sr)) + energy(Rr, mi, mi + Math.floor(0.03 * sr))) / (0.03 * sr);
      E[room] = { lateToDirectDb: +(db(late) - db(direct)).toFixed(1), tail30: +decayAfter(r.Ld, r.Rd, sr, mi - win, Math.floor(2.5 * sr), 30).toFixed(2), room: probe(r, 'room') };
    }
    if (Object.keys(E).length === 3) {
      report.nav.stepEcho = E;
      console.log('   step echo', JSON.stringify(E));
      check(E.records.lateToDirectDb < E.spine.lateToDirectDb && E.spine.lateToDirectDb < E.machine_hall.lateToDirectDb, 'own footstep echo (late/direct energy) grows: small office < corridor < hall', E);
      check(E.machine_hall.lateToDirectDb - E.spine.lateToDirectDb > 4.5 && E.spine.lateToDirectDb - E.records.lateToDirectDb > 4.5, 'own footstep echo: > 4.5 dB apart between office, corridor and hall', E);
      check(E.records.tail30 < E.spine.tail30 && E.spine.tail30 < E.machine_hall.tail30, 'own footstep echo: tail (-30 dB) longer in bigger rooms', E);
    }
  }
  for (const n of ['nav-wall-slide', 'nav-bump', 'nav-door-open', 'nav-door-closed', 'nav-free']) if (R[n]) check(R[n].voicesEnd.voices === 0 && R[n].voicesEnd.headVoices === 0, `${n}: no voice left playing at the end`, R[n].voicesEnd);

  if (R['test-sound']) {
    const r = R['test-sound'], m = Object.fromEntries(r.marks);
    const shot = lvl(r, m.shot, m.shot + 0.5), test = lvl(r, m.test, m.test + 0.5);
    const rms = (a) => Math.max(...windowRmsDb(r.Ld, r.Rd, sr, a, a + 0.4, 0.1));
    report.testSound = { shotPeakDb: +shot.toFixed(1), testPeakDb: +test.toFixed(1), shotRmsDb: +rms(m.shot).toFixed(1), testRmsDb: +rms(m.test).toFixed(1) };
    check(Math.abs(shot - test) < 1.5 && Math.abs(rms(m.shot) - rms(m.test)) < 1.5, 'playTestSound = the real gunshot level (peak and 100 ms RMS within 1.5 dB)', report.testSound);
  }
  for (const end of ['death', 'win']) {
    const r = R[`${end}-mid`]; if (!r) continue;
    const m = Object.fromEntries(r.marks);
    const ok0 = probe(r, 'reloadingAtEnd') === true && probe(r, 'sustainedAtEnd') >= 2;
    check(ok0, `${end}-mid: the night ended mid-reload with the lift machinery and a relay hum running`, { reloading: probe(r, 'reloadingAtEnd'), sustained: probe(r, 'sustainedAtEnd') });
    check(probe(r, 'sustainedAfter') === 0, `${end}-mid: no loop left running after the end`, probe(r, 'sustainedAfter'));
    if (end === 'death') {
      const gap = pct(windowRmsDb(r.Ld, r.Rd, sr, m.end + 0.2, m.end + 0.95, 0.05), 0.9);
      const sting = lvl(r, m.end + 1.0, m.end + 3);
      check(gap < -70 && sting > -40, 'death-mid: true silence (p90 of 50 ms RMS < -70 dBFS), then the sting', { silence: +gap.toFixed(1), sting: +sting.toFixed(1) });
    } else {
      // the world (cut) fades over 3 s while the sting (after the cut) swells; the lift loop and hum are gone (above)
      check(lvl(r, m.end + 0.4, m.end + 3) > -40, 'win-mid: the win sting plays', +lvl(r, m.end + 0.4, m.end + 3).toFixed(1));
    }
    check(probe(r, 'sustainedRestart') === 0 && lvl(r, m.restart + 0.5) > -80, `${end}-mid: a new night starts clean (no stuck loops) and audible again`, { sustained: probe(r, 'sustainedRestart'), peak: +lvl(r, m.restart + 0.5).toFixed(1) });
  }

  const tails = {};
  for (const room of ['anechoic', 'records', 'spine', 'flooded_hall', 'machine_hall']) {
    const r = R['gun-' + room]; if (!r) continue;
    tails[room] = +decayAfter(r.Ld, r.Rd, sr, Math.floor(0.28 * sr), r.Ld.length, 40).toFixed(2);
    check(r.voicesEnd.voices === 0 && r.voicesEnd.headVoices === 0, `gun-${room}: voices return to 0 after the shot (no leak)`, r.voicesEnd);
    report.scenes['gun-' + room].tail40 = tails[room];
    const pr = (r.probes.find((p) => p[0] === 'room') || [])[1];
    check(pr && pr[0] === pr[1], `gun-${room}: the shot was fired in the intended room`, pr);
  }
  if (Object.keys(tails).length === 5) {
    check(tails.anechoic < 0.45 && tails.anechoic < tails.records && tails.records < tails.spine && tails.spine < tails.machine_hall,
      'gunshot -40 dB tail: anechoic(~dry) < small tiled < spine < machine hall', tails);
  }
  if (R['gun-records'] && R['gun-records-night']) {
    const full = 20 * Math.log10(peakOf(R['gun-records'].Ld, R['gun-records'].Rd)), night = 20 * Math.log10(peakOf(R['gun-records-night'].Ld, R['gun-records-night'].Rd));
    check(night < full - 4, 'night dynamic range: gunshot peak at least 4 dB lower', { full: +full.toFixed(1), night: +night.toFixed(1) });
  }
  if (R.footsteps) {
    const r = R.footsteps, m = Object.fromEntries(r.marks);
    const stepPk = maxAbs(r.Ld, 0.25 * sr, 1.8 * sr) || 1e-9, stepPkR = maxAbs(r.Rd, 0.25 * sr, 1.8 * sr);
    const gunPk = Math.max(maxAbs(r.Ld, m.shot * sr, (m.shot + 0.4) * sr), maxAbs(r.Rd, m.shot * sr, (m.shot + 0.4) * sr));
    const ratio = 20 * Math.log10(gunPk / Math.max(stepPk, stepPkR));
    // loudness (100 ms RMS) ratio too, which is closer to what the ear reports
    const stepRms = Math.max(...windowRmsDb(r.Ld, r.Rd, sr, 0.25, 1.8, 0.1)), gunRms = Math.max(...windowRmsDb(r.Ld, r.Rd, sr, m.shot, m.shot + 0.4, 0.1));
    check(ratio > 24 && ratio < 44, 'own gunshot vs own walking footstep (concrete) peak ratio within 24..44 dB', +ratio.toFixed(1));
    check(gunRms - stepRms > 24, 'gunshot vs footstep short-term loudness (100 ms RMS) > 24 dB', +(gunRms - stepRms).toFixed(1));
    report.scenes.footsteps.gunToStepPeakDb = +ratio.toFixed(1); report.scenes.footsteps.gunToStepRmsDb = +(gunRms - stepRms).toFixed(1);
  }
  if (R['click-circle']) {
    const r = R['click-circle'];
    const az = [], ild = [];
    for (const [k, v] of r.probes) if (k === 'click') {
      const a = Math.floor(v.t * sr), b = a + Math.floor(0.04 * sr);
      az.push(v.az); ild.push(db(energy(r.Rd, a, b)) - db(energy(r.Ld, a, b)));
    }
    const c = corr(az, ild);
    const agree = az.filter((a, i) => Math.abs(a) > 0.3).filter((a, i, arr) => true).length;
    let same = 0, n = 0; for (let i = 0; i < az.length; i++) if (Math.abs(az[i]) > 0.3) { n++; if (Math.sign(az[i]) === Math.sign(ild[i])) same++; }
    check(c > 0.8, 'ILD (R-L dB) correlates with sin(azimuth) while circling at 6 m', +c.toFixed(3));
    check(same / n > 0.9, 'louder ear matches the side of the hunter (|sin az| > 0.3)', `${same}/${n}`);
    const maxIld = Math.max(...ild.map(Math.abs));
    report.scenes['click-circle'].ild = { corr: +c.toFixed(3), maxAbsDb: +maxIld.toFixed(1), sideAgree: `${same}/${n}`, samples: az.map((a, i) => [+a.toFixed(2), +ild[i].toFixed(1)]) };
    void agree;
  }
  if (R['door-closed'] && R['door-open']) {
    const hf = (r) => { const a = Math.floor(0.3 * sr), b = Math.floor(7.5 * sr); const hl = biquadHP(r.Ld, sr, 3000), hr = biquadHP(r.Rd, sr, 3000); return (energy(hl, a, b) + energy(hr, a, b)) / (energy(r.Ld, a, b) + energy(r.Rd, a, b)); };
    const lvl = (r) => db((energy(r.Ld, 0.3 * sr, 7.5 * sr) + energy(r.Rd, 0.3 * sr, 7.5 * sr)) / (14.4 * sr));
    const hc = hf(R['door-closed']), ho = hf(R['door-open']);
    check(hc < ho * 0.6, 'occluded (closed door) has clearly less >3 kHz energy share than open', { closed: +hc.toFixed(4), open: +ho.toFixed(4) });
    check(lvl(R['door-closed']) < lvl(R['door-open']) - 3, 'occluded is quieter overall', { closed: +lvl(R['door-closed']).toFixed(1), open: +lvl(R['door-open']).toFixed(1) });
    report.scenes['door-closed'].hfShare = +hc.toFixed(4); report.scenes['door-open'].hfShare = +ho.toFixed(4);
  }
  if (R.anechoic) {
    const r = R.anechoic, m = Object.fromEntries(r.marks);
    const body = (x) => [pct(windowRmsDb(x.Ld, x.Rd, sr, 0.2, 1.45), 0.5), pct(windowRmsDb(x.Ld, x.Rd, sr, m.inside + 1.5, m.inside + 4), 0.5)];
    const [bo, bi] = body(r);
    report.scenes.anechoic.medianDb = { outside: +bo.toFixed(1), inside: +bi.toFixed(1) };
    const q = R['anechoic-nobody'];
    if (q) {
      const outside = pct(windowRmsDb(q.Ld, q.Rd, sr, 0.2, 1.45), 0.5), inside = pct(windowRmsDb(q.Ld, q.Rd, sr, m.inside + 1.5, m.inside + 4), 0.5);
      check(outside - inside > 15, 'anechoic: world noise floor (body layer off) drops > 15 dB inside the chamber', { outside: +outside.toFixed(1), inside: +inside.toFixed(1) });
      report.scenes.anechoic.worldFloorDb = { outside: +outside.toFixed(1), inside: +inside.toFixed(1) };
    }
  }
  if (R.charge) {
    const r = R.charge, m = Object.fromEntries(r.marks);
    const deathCut = pct(windowRmsDb(r.Ld, r.Rd, sr, m.strike + 0.25, m.strike + 0.95, 0.05), 0.9);
    check(deathCut < -70, 'charge: hard cut to silence after the strike (before the sting)', +deathCut.toFixed(1));
    console.log('   charge marks', JSON.stringify(m));
    // the near-silence: after the shriek's room tail, before it comes. Median of 50 ms windows vs the stalk's median.
    const drop = pct(windowRmsDb(r.Ld, r.Rd, sr, m.shriek + 2.0, m['charge-run'], 0.05), 0.5);
    const before = pct(windowRmsDb(r.Ld, r.Rd, sr, 3, 6, 0.05), 0.5);
    report.scenes.charge.levels = { stalkFloorDb: +before.toFixed(1), chargeFloorDb: +drop.toFixed(1), deathCutP90: +deathCut.toFixed(1) };
    check(drop < -58 && drop < before - 6, 'charge: near-silence after the shriek: median 50 ms RMS < -58 dBFS and > 6 dB below the stalk', { stalk: +before.toFixed(1), charge: +drop.toFixed(1) });
  }
  for (const n of ['charge', 'anechoic', 'footsteps', 'reload', 'world']) if (R[n]) {
    const maxV = Math.max(...R[n].debug.map((d) => d.voices + d.headVoices));
    check(maxV <= 64, `${n}: voice count bounded (max ${maxV})`, maxV);
  }
  // ---------------------------------------------------------- the level table (relative to the own gunshot)
  const levelTable = (r) => {
    const m = r.marks, rows = {};
    const slotMarks = m.filter(([l]) => l.startsWith('slot:'));
    slotMarks.forEach(([l, t], i) => {
      const [, pos, snd] = l.split(':');
      const t1 = i + 1 < slotMarks.length ? slotMarks[i + 1][1] : m.find(([x]) => x === 'own-steps')[1];
      // clicks: three per slot, the median peak (a click's peak varies by variant)
      const pk = snd === 'click' ? pct([lvl(r, t + 0.2, t + 0.95), lvl(r, t + 1.0, t + 1.75), lvl(r, t + 1.8, t1)], 0.5) : lvl(r, t, t1);
      const rms = Math.max(...windowRmsDb(r.Ld, r.Rd, sr, t, t1, 0.1));
      (rows[snd] = rows[snd] || {})[pos] = { peak: +pk.toFixed(1), rms: +rms.toFixed(1) };
    });
    const own = R[r === R['levels-night'] ? 'levels-own-night' : 'levels-own'], mm = Object.fromEntries(own ? own.marks : []);
    const step = own ? lvl(own, mm['own-steps'] + 0.3, mm['own-steps'] + 3.6) : NaN, shot = own ? lvl(own, mm['own-shot'], mm['own-shot'] + 0.6) : NaN;
    const paths = r.probes.filter((p) => p[0] === 'path').map((p) => p[1]);
    return { rows, ownStep: +step.toFixed(1), ownShot: +shot.toFixed(1), paths: Object.fromEntries(paths.map((p) => [p.key, p])) };
  };
  const printTable = (name, T) => {
    const cols = Object.keys(T.rows.click);
    console.log(`   ${name}: peak dBFS (100 ms RMS) | own gunshot peak ${T.ownShot}, own walking step peak ${T.ownStep}`);
    console.log('   ' + 'sound'.padEnd(8) + cols.map((c) => c.padStart(15)).join(''));
    for (const [snd, row] of Object.entries(T.rows)) console.log('   ' + snd.padEnd(8) + cols.map((c) => (row[c] ? `${row[c].peak} (${row[c].rms})` : '-').padStart(15)).join(''));
    console.log('   paths ' + JSON.stringify(T.paths));
  };
  for (const n of ['levels', 'levels-night']) if (R[n]) { const T = levelTable(R[n]); report[n] = T; printTable(n, T); }
  // the mix a human can play by (full range): targets relative to the own gunshot (~-2 dBFS peak)
  if (report.levels && Number.isFinite(report.levels.ownShot)) {
    const T = report.levels, P = (snd, pos) => T.rows[snd][pos].peak, gun = T.ownShot;
    const d25 = (P('click', 'd20') + P('click', 'd30')) / 2;
    check(P('click', 'd10') >= -25 && P('click', 'd10') <= -19, 'levels: hunter click at 10 m direct -25..-19 dBFS peak (median of 3)', P('click', 'd10'));
    check(d25 >= -33 && d25 <= -26, 'levels: hunter click at ~25 m about -30 (-33..-26)', +d25.toFixed(1));
    check(P('click', 'd35') > -38, 'levels: hunter click still clearly present at 35 m of path (> -38 dBFS)', P('click', 'd35'));
    check(P('step', 'd10') >= -31 && P('step', 'd10') <= -25, 'levels: hunter footfall at 10 m about -28 (-31..-25)', P('step', 'd10'));
    const others10 = ['click', 'step', 'breath', 'windup', 'strike'].map((k) => P(k, 'd10'));
    check(['d3', 'd10'].every((d) => P('shriek', d) >= -11 && P('shriek', d) <= -6.5) && P('shriek', 'd10') > Math.max(...others10) + 3 && P('shriek', 'd10') < gun - 4,
      'levels: shriek within 15 m -11..-6.5 dBFS, the loudest hunter sound there, and under the gunshot', { d3: P('shriek', 'd3'), d10: P('shriek', 'd10'), open15: P('shriek', 'open15'), gun });
    check(P('shriek', 'd30') > -16 && P('shriek', 'd30') > P('click', 'd3'), 'levels: shriek unmistakable from 30 m (> -16 dBFS, louder than a click at 3 m)', P('shriek', 'd30'));
    check(P('windup', 'd1') >= -14 && P('windup', 'd1') <= -8, 'levels: attack wind-up tell at contact about -12 (-14..-8)', P('windup', 'd1'));
    const allHunter = Object.values(T.rows).flatMap((row) => Object.values(row).map((v) => v.peak));
    check(Math.max(...allHunter) < gun - 1, 'levels: the own gunshot stays the loudest sound (every hunter peak > 1 dB under it)', { maxHunter: Math.max(...allHunter), gun });
    check(gun < -1, 'levels: own gunshot peak under -1 dBFS', gun);
    const order = ['d1', 'd3', 'd10', 'd20', 'd30'];
    const mono = Object.entries(T.rows).every(([, row]) => order.every((d, i) => i === 0 || !row[d] || !row[order[i - 1]] || row[d].peak <= row[order[i - 1]].peak + 1.5));
    check(mono, 'levels: every hunter sound gets quieter with distance (1.5 dB tolerance)');
    check(P('click', 'closed15') < P('click', 'open15') - 12 && P('step', 'closed15') < P('step', 'open15') - 12, 'levels: through a closed door everything drops clearly (> 12 dB vs the open doorway at 15 m)', { open: P('click', 'open15'), closed: P('click', 'closed15') });
    check(P('click', 'closed8') > -46 && T.paths.closed8.closed === 1 && T.paths.closed8.path < 9, 'levels: a click ~8 m behind a closed door stays audible (> -46 dBFS)', { peak: P('click', 'closed8'), path: T.paths.closed8.path });
    check(P('click', 'd10') > T.ownStep + 10, 'levels: a click at 10 m is well above the own walking footstep', { click: P('click', 'd10'), ownStep: T.ownStep });
  }
  if (report['levels-night'] && Number.isFinite(report['levels-night'].ownShot)) {
    const T = report['levels-night'], all = Object.values(T.rows).flatMap((row) => Object.values(row).map((v) => v.peak));
    check(Math.max(...all) < T.ownShot, 'levels-night: the own gunshot stays the loudest sound', { maxHunter: Math.max(...all), gun: T.ownShot });
    check(report.levels && T.ownShot < report.levels.ownShot - 4, 'levels-night: the gunshot is quieter than on full (narrower range)', { night: T.ownShot, full: report.levels && report.levels.ownShot });
    check(T.rows.click.d1.peak >= T.rows.click.d30.peak && T.rows.shriek.d3.peak >= T.rows.shriek.closed15.peak, 'levels-night: distance and doors still order the levels');
    // night = a compressed copy of full: the same ordering, gaps that still read (the old night mix put the click at
    // 10 m 9 dB and the strike 0.6 dB under the gunshot)
    const N = (snd, pos) => T.rows[snd][pos].peak, g = T.ownShot;
    check(g - N('click', 'd10') >= 12 && g - N('click', 'd10') <= 15.5, 'levels-night: hunter click at 10 m 12-15.5 dB under the gunshot peak', +(g - N('click', 'd10')).toFixed(1));
    check(Math.max(...all) < g - 1.2, 'levels-night: every hunter peak > 1.2 dB under the gunshot', { maxHunter: Math.max(...all), gun: g });
    check(N('shriek', 'd3') < g - 2 && N('shriek', 'd10') > Math.max(...['click', 'step', 'breath', 'windup', 'strike'].map((k) => N(k, 'd10'))),
      'levels-night: shriek second (> 2 dB under the gunshot at 3 m, the loudest hunter sound at 10 m)', { d3: N('shriek', 'd3'), d10: N('shriek', 'd10'), gun: g });
    const ordN = ['d1', 'd3', 'd10', 'd20', 'd30'];
    check(Object.values(T.rows).every((row) => ordN.every((d, i) => i === 0 || !row[d] || !row[ordN[i - 1]] || row[d].peak <= row[ordN[i - 1]].peak + 1.5)), 'levels-night: every hunter sound gets quieter with distance (1.5 dB tolerance)');
    check(N('click', 'd10') - N('click', 'd35') >= 6, 'levels-night: distance still audible (click 10 m vs 35 m >= 6 dB)', +(N('click', 'd10') - N('click', 'd35')).toFixed(1));
  }

  // ---------------------------------------------------------- the constant presence
  const pathAt = (r) => r.probes.filter((p) => p[0] === 'path').map((p) => p[1]);
  const presenceCurve = (r) => pathAt(r).filter((p, i) => i % 5 === 0).map((p) => ({ t: +p.t.toFixed(1), path: +p.path.toFixed(1), peak: +lvl(r, Math.max(0, p.t - 1), p.t + 1).toFixed(1), rms: +pct(windowRmsDb(r.Ld, r.Rd, sr, Math.max(0, p.t - 1), p.t + 1, 0.1), 0.9).toFixed(1) }));
  if (args.includes('--probes')) for (const n of ['approach-open', 'approach-door']) if (R[n]) console.log(n, pathAt(R[n]).filter((p, i) => i % 10 === 0).map((p) => `${p.t.toFixed(0)}s ${p.path.toFixed(0)}m ${p.db} ${p.on ? '' : 'OFF'}`).join(' | '));
  for (const n of ['approach-open', 'approach-door']) if (R[n]) {
    const r = R[n], cv = presenceCurve(r), probes = pathAt(r).filter((p) => p.on);
    report[n] = cv;
    console.log(`   ${n} (path peak/p90 rms): ` + cv.map((x) => `${x.path}m ${x.peak}/${x.rms}`).join(' | '));
    // level by path bins: energy over the whole time the hunter spent in each bin
    const bins = [[35, 28], [28, 21], [21, 14], [14, 7], [7, 2]].map(([hi, lo]) => {
      const ts = probes.filter((p) => p.path <= hi + 0.01 && p.path > lo).map((p) => p.t);
      if (!ts.length) return null;
      const a = Math.floor(Math.min(...ts) * sr), b = Math.floor((Math.max(...ts) + 0.1) * sr);
      return { bin: `${hi}-${lo}`, rmsDb: +db((energy(r.Ld, a, b) + energy(r.Rd, a, b)) / (2 * Math.max(1, b - a))).toFixed(1) };
    }).filter(Boolean);
    const rising = bins.every((x, i) => i === 0 || x.rmsDb > bins[i - 1].rmsDb + 1.5);
    check(bins.length === 5 && rising, `${n}: the presence rises steadily as it closes (RMS by path bin 35-28-21-14-7-2 m, each > 1.5 dB over the last)`, bins);
    const at = (m) => { const p = probes.find((x) => x.path <= m); return p ? lvl(r, Math.max(0, p.t - 1), p.t + 1) : -240; };
    check(at(30) > -45, `${n}: presence above -45 dBFS (peak, 2 s) by 30 m of path`, +at(30).toFixed(1));
    check(at(10) > -26, `${n}: presence above -26 dBFS (peak, 2 s) by 10 m of path`, +at(10).toFixed(1));
    check(at(30) < at(10) - 8, `${n}: far is clearly fainter than near (30 m > 8 dB under 10 m)`, { at30: +at(30).toFixed(1), at10: +at(10).toFixed(1) });
    check(r.voicesEnd.voices === 0 && r.voicesEnd.headVoices === 0, `${n}: no voice left playing`, r.voicesEnd);
  }
  if (R['presence-listen']) {
    const r = R['presence-listen'], m = Object.fromEntries(r.marks);
    const W = (a, b) => windowRmsDb(r.Ld, r.Rd, sr, a, b, 0.05);
    const before = pct(W(1, m.listen), 0.5), silent = Math.max(...W(m.listen + 0.5, m.resume - 0.05)), after = pct(W(m.resume + 1, m.resume + 3.5), 0.5);
    if (args.includes('--probes')) console.log('   silence windows', W(m.listen, m.resume).map((x) => x.toFixed(0)).join(' '));
    const states = r.probes.filter((p) => p[0] === 'presence').map((p) => p[1]);
    report.presenceListen = { beforeMedianDb: +before.toFixed(1), silentMaxDb: +silent.toFixed(1), afterMedianDb: +after.toFixed(1) };
    check(silent < -70, 'presence: drops below -70 dBFS (every 50 ms window) within 0.5 s of listening-stop, and stays there while it listens', report.presenceListen);
    check(before > -60 && after > -60 && Math.abs(after - before) < 10, 'presence: audible while it walks, and returns when it moves again', report.presenceListen);
    check(states.filter((x) => x.t > m.listen + 0.05 && x.t < m.resume).every((x) => !x.on) && states.filter((x) => x.t > m.resume + 0.2).every((x) => x.on), 'presence: the gate follows the rule (off while listening, on once moving)');
  }
  if (R['presence-circle']) {
    const r = R['presence-circle'], az = [], ild = [];
    for (const [k, v] of r.probes) if (k === 'az' && v.t > 1) { const a = Math.floor((v.t - 0.25) * sr), b = a + Math.floor(0.5 * sr); az.push(v.az); ild.push(db(energy(band(r.Rd, 300, 6000), a, b)) - db(energy(band(r.Ld, 300, 6000), a, b))); }
    const c = corr(az, ild);
    let same = 0, n = 0; for (let i = 0; i < az.length; i++) if (Math.abs(az[i]) > 0.5) { n++; if (Math.sign(az[i]) === Math.sign(ild[i])) same++; }
    report.presenceIld = { corr: +c.toFixed(3), maxAbsDb: +Math.max(...ild.map(Math.abs)).toFixed(1), sideAgree: `${same}/${n}` };
    check(c > 0.8 && same / n > 0.9, 'presence loop: ILD (300-6000 Hz, R-L) tracks sin(azimuth) circling at 8 m (corr > 0.8, side right > 90%)', report.presenceIld);
  }
  if (R.fatigue) {
    const r = R.fatigue, m = r.marks.filter(([l]) => l === 'shot').map(([, t]) => t), d = r.probes.filter((p) => p[0] === 'duck').map((p) => p[1]);
    if (args.includes("--probes")) console.log("   ducks", d.filter((x) => x.t > 5.4 && x.t < 6.2).map((x) => `${x.t.toFixed(2)}:${x.world}/${x.hunter}`).join(" "));
    const per = m.map((t0) => {
      const win = d.filter((x) => x.t >= t0 && x.t < t0 + 2);
      const deepW = Math.min(...win.map((x) => x.world)), deepH = Math.min(...win.map((x) => x.hunter));
      const under1 = win.filter((x) => x.world < -1).map((x) => x.t);
      return { world: deepW, hunter: deepH, longSec: under1.length ? +(Math.max(...under1) - Math.min(...under1) + 1 / 60).toFixed(2) : 0, lpHz: Math.min(...win.map((x) => x.worldLP)) };
    });
    report.fatigue = per;
    check(per.length === 4 && per.every((x) => x.world <= -6 && x.world >= -10), 'ear fatigue: each shot (2.5 s apart) ducks the world 6..10 dB (no deafening build-up)', per.map((x) => x.world));
    check(per.every((x) => x.hunter > x.world * 0.6), 'ear fatigue: the hunter bus is ducked clearly less than the world', per.map((x) => [x.world, x.hunter]));
    check(per.every((x) => x.longSec <= 0.5), 'ear fatigue: the duck (deeper than 1 dB) lasts at most 0.5 s', per.map((x) => x.longSec));
    check(d.every((x, i) => i === 0 || x.world >= d[i - 1].world - 9.5), 'ear fatigue: no glitch (the duck never jumps deeper than its own ramp in one frame)');
  }
  if (R['test-hunter']) {
    const r = R['test-hunter'], m = Object.fromEntries(r.marks);
    const pL = lvl(r, m.test, m.test + 2.1), pR = lvl(r, m.test + 2.2, m.test + 4.4);
    const bR = band(r.Rd, 1000, 8000), bL = band(r.Ld, 1000, 8000);
    const ild = (a, b) => db(energy(bR, a * sr, b * sr)) - db(energy(bL, a * sr, b * sr));
    const iL = ild(m.test, m.test + 2.15), iR = ild(m.test + 2.2, m.test + 4.4);
    report.testHunter = { peakLeftPhase: +pL.toFixed(1), peakRightPhase: +pR.toFixed(1), ildLeftPhase: +iL.toFixed(1), ildRightPhase: +iR.toFixed(1) };
    check(iL < -3 && iR > 3, 'test "it, ten metres away": left first, then right (ILD 1-8 kHz > 3 dB each way)', report.testHunter);
    const pGame = lvl(r, m.game, m.game + 2.5);
    report.testHunter.gamePeak = +pGame.toFixed(1);
    check(Math.abs(pL - pGame) < 4, 'test "it, ten metres away": as loud as the Auditor clicking 10 m to the side in game (peaks within 4 dB)', { test: +pL.toFixed(1), game: +pGame.toFixed(1) });
    check(r.voicesEnd.voices === 0, 'test-hunter: no voice leak', r.voicesEnd);
  }
  if (R.world) {
    const r = R.world, m = Object.fromEntries(r.marks);
    const hfArc = rmsDb(r, m.relay + 0.15, m.relay + 0.9, 3000, 9000).both, hfAfter = rmsDb(r, m.relay + 1.6, m.relay + 2.4, 3000, 9000).both;
    const hum = rmsDb(r, m.relay + 1.5, m.relay + 2.4, 80, 450).both;
    report.relay = { arcHfDb: +hfArc.toFixed(1), afterHfDb: +hfAfter.toFixed(1), humDb: +hum.toFixed(1) };
    check(hfArc > -58 && hfArc > hfAfter + 10, 'relay thrown: an arcing crackle for about a second after the clunk (3-9 kHz, > 10 dB over after it)', report.relay);
    check(hum > -50, 'relay thrown: the hum is clearly audible in the room afterwards (80-450 Hz RMS > -50 dBFS)', report.relay.humDb);
  }

  // ---------------------------------------------------------- The Descent: the presence under its scripted hunter
  const descentPresence = (name, loud, quiet, back) => {
    const r = R[name]; if (!r) return;
    const P = r.probes.filter((p) => p[0] === 'presence').map((p) => p[1]);
    const marks = Object.fromEntries(r.marks);
    const phase = (sub) => P.filter((x) => x.sub === sub);
    const qStart = marks[quiet]; const bStart = marks[back];
    const loudP = phase(loud).filter((x) => x.on);
    const quietP = P.filter((x) => x.sub === quiet && x.t > qStart + 0.5);
    const backP = P.filter((x) => x.sub === back && x.t > bStart + 0.6 && x.t < bStart + 4);
    const W = (a2, b2) => windowRmsDb(r.Ld, r.Rd, sr, a2, b2, 0.05);
    const out = {
      loudMaxDb: +Math.max(-200, ...loudP.map((x) => x.db)).toFixed(1), loudMinDist: +Math.min(99, ...loudP.map((x) => x.dist)).toFixed(2),
      quietSeconds: +(quietP.length * 0.1).toFixed(1), quietAllOff: quietP.length > 0 && quietP.every((x) => !x.on),
      backOn: backP.length > 0 && backP.every((x) => x.on), backDb: +(backP.length ? Math.max(...backP.map((x) => x.db)) : -200).toFixed(1),
      quietBufferMaxDb: quietP.length ? +Math.max(...W(qStart + 0.5, qStart + 0.5 + quietP.length * 0.1)).toFixed(1) : null,
    };
    report[name] = out;
    console.log(`   ${name}`, JSON.stringify(out));
    check(out.loudMaxDb > -35, `${name}: its presence is loud as it comes (${loud})`, out.loudMaxDb);
    check(out.quietAllOff && out.quietSeconds >= 2, `${name}: silent while it listens (${quiet}), every probe off after 0.5 s`, { s: out.quietSeconds, allOff: out.quietAllOff });
    check(out.backOn, `${name}: the presence returns when it moves on (${back})`, out.backDb);
    if (name === 'descent-passby') {
      // behind the closed plant door it is muffled; through the open door and down the gallery it grows as it closes
      // (the presence curve tops out at ~-13 dBFS inside ~5 m)
      const all = phase('approach').filter((x) => x.on);
      if (args.includes('--probes')) console.log('   approach', all.map((x) => `${x.dist.toFixed(1)}:${x.db.toFixed(0)}`).join(' '));
      const i0 = all.findIndex((x) => x.db > -35);
      const behind = all.slice(0, Math.max(0, i0));
      const gal = all.slice(Math.max(0, i0)).filter((x) => x.dist > 5);
      const c = corr(gal.map((x) => -x.dist), gal.map((x) => x.db));
      const rise = gal.length ? gal[gal.length - 1].db - gal[0].db : 0;
      report[name].behindDoorDb = +(behind.length ? Math.max(...behind.map((x) => x.db)) : -200).toFixed(1);
      report[name].galleryCorr = +c.toFixed(3); report[name].galleryRiseDb = +rise.toFixed(1);
      check(behind.length > 10 && report[name].behindDoorDb < -40, 'descent-passby: behind the closed door it is muffled (< -40 dBFS)', report[name].behindDoorDb);
      check(gal.length > 20 && c > 0.9 && rise > 6, 'descent-passby: down the gallery the presence grows as it closes (corr > 0.9, > 6 dB from 12 m to 5 m)', { corr: +c.toFixed(3), rise: +rise.toFixed(1) });
    }
  };
  descentPresence('descent-bars', 'atbars', 'listen', 'leave');
  descentPresence('descent-passby', 'approach', 'pause', 'pass');

  check(consoleErrors.length === 0, 'no console errors/warnings in the harness page', consoleErrors.slice(0, 5));

  // ------------------------------------------------------------ files
  if (!NO_FILES) {
    fs.mkdirSync(OUT, { recursive: true });
    const cat = (names) => { const parts = names.filter((n) => R[n]); const len = parts.reduce((s, n) => s + R[n].Ld.length, 0); const L = new Float32Array(len), Rr = new Float32Array(len); let o = 0; for (const n of parts) { L.set(R[n].Ld, o); Rr.set(R[n].Rd, o); o += R[n].Ld.length; } return [L, Rr]; };
    const outs = {
      'gunshots-by-room.wav': cat(['gun-anechoic', 'gun-records', 'gun-spine', 'gun-flooded_hall', 'gun-machine_hall']),
      'footsteps.wav': cat(['footsteps']), 'click-circle.wav': cat(['click-circle']), 'door-closed-vs-open.wav': cat(['door-closed', 'door-open']),
      'anechoic.wav': cat(['anechoic']), 'charge.wav': cat(['charge']), 'reload.wav': cat(['reload']), 'world.wav': cat(['world']),
      'beacons.wav': cat(['beacon-5m', 'beacon-12m', 'beacon-25m', 'beacon-door-open', 'beacon-door-closed', 'beacon-throw', 'lift-chime']),
      'death-win-mid.wav': cat(['death-mid', 'win-mid']),
      'hunter-approach-open.wav': cat(['approach-open-mix']), 'hunter-approach-presence-open.wav': cat(['approach-open']), 'hunter-approach-presence-doorway.wav': cat(['approach-door']),
      'hunter-presence-listening.wav': cat(['presence-listen']), 'hunter-levels.wav': cat(['levels']), 'test-it-ten-metres.wav': cat(['test-hunter']), 'ear-fatigue.wav': cat(['fatigue']),
      'nav-touch.wav': cat(['nav-wall-slide', 'nav-bump', 'nav-free']),
      'nav-doorway-open-vs-closed.wav': cat(['nav-door-open', 'nav-door-closed']),
      'step-echo-by-room.wav': cat(['echo-records', 'echo-spine', 'echo-machine_hall']),
      'descent-bars.wav': cat(['descent-bars']), 'descent-passby.wav': cat(['descent-passby']),
    };
    for (const [f, [L, Rr]] of Object.entries(outs)) if (L.length) writeWav(path.join(OUT, f), L, Rr, sr);
    const spec = (f, n, a, b, N) => { if (R[n]) spectrogram(path.join(OUT, f), R[n].Ld, R[n].Rd, sr, a, b, N); };
    spec('spec-gunshot-spine.png', 'gun-spine', 0.25, 2.2);
    spec('spec-gunshot-machine-hall.png', 'gun-machine_hall', 0.25, 3.5);
    spec('spec-gunshot-anechoic.png', 'gun-anechoic', 0.25, 1.2, 1024);
    spec('spec-hunter-click.png', 'click-circle', 0.38, 0.52, 256);
    if (R.charge) { const m = Object.fromEntries(R.charge.marks); spec('spec-shriek.png', 'charge', m.shriek - 0.1, m.shriek + 1.6); spec('spec-charge-sequence.png', 'charge', 0, 15); }
    spec('spec-footsteps.png', 'footsteps', 0, 17);
    spec('spec-approach-open.png', 'approach-open-mix', 0, R['approach-open-mix'] ? R['approach-open-mix'].Ld.length / sr : 1);
    spec('spec-presence-listening.png', 'presence-listen', 0, 12);
    if (R.charge) { const m = Object.fromEntries(R.charge.marks); spec('spec-kill.png', 'charge', m.windup - 0.2, m.strike + 0.5, 1024); }
    if (R.world) { const m = Object.fromEntries(R.world.marks); spec('spec-relay-thrown.png', 'world', m.relay - 0.1, m.relay + 3); }
    if (R.charge) { const m = Object.fromEntries(R.charge.marks); for (const [f, a, b] of [['hunter-shriek.wav', m.shriek - 0.2, m.shriek + 2], ['hunter-kill.wav', m.windup - 1.5, m.strike + 2.5]]) { const i0 = Math.floor(a * sr), i1 = Math.floor(b * sr); writeWav(path.join(OUT, f), R.charge.Ld.slice(i0, i1), R.charge.Rd.slice(i0, i1), sr); } }
    if (R.world) { const m = Object.fromEntries(R.world.marks); const i0 = Math.floor((m.relay - 0.2) * sr), i1 = Math.floor((m.relay + 4) * sr); writeWav(path.join(OUT, 'relay-thrown.wav'), R.world.Ld.slice(i0, i1), R.world.Rd.slice(i0, i1), sr); }
    spec('spec-reload.png', 'reload', 0, 9);
    spec('spec-descent-bars.png', 'descent-bars', 0, 26);
    spec('spec-descent-passby.png', 'descent-passby', 0, 44);
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
    console.log('wrote', OUT);
  }
  console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nall audio checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
