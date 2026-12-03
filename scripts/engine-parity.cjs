/**
 * Is a live-vs-headless difference the PRESENTATION or the JS ENGINE? Runs the headless harness (src/bot runEpisode, no
 * renderer/audio/UI/game glue) INSIDE headless Chromium, and in Node, for the same seeds, and prints both.
 *   node scripts/engine-parity.cjs [--seeds 1-8] [--bot cautious]
 * Finding (2026-12): Node 22 and Chromium 158 give different bits for Math.sin/cos/tan/atan/atan2/exp/log/pow (only sqrt and
 * hypot agree), so the same seed diverges after a few ticks across engines; Chromium-harness == Chromium-live exactly.
 */
const path = require('node:path');
const fs = require('node:fs');
const cp = require('node:child_process');
const { chromium } = require('playwright');
const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const [a, b] = arg('seeds', '1-8').split('-').map(Number);
const BOT = arg('bot', 'cautious');
(async () => {
  const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));
  const entry = path.join(require('node:os').tmpdir(), 'muzzle-parity-entry.ts');
  fs.writeFileSync(entry, `import { makeBot, runEpisode } from ${JSON.stringify(path.join(ROOT, 'src/bot'))};
(window as any).runSeed = (seed: number, bot: string) => { const r = runEpisode(makeBot(bot, seed), { seed, maxSeconds: 900 }); return { seed, outcome: r.outcome, time: +r.time.toFixed(1), shots: r.shots, hits: r.hunterHits, relays: r.relays }; };`);
  const out = await esbuild.build({ entryPoints: [entry], bundle: true, write: false, format: 'iife', target: 'es2022' });
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.addScriptTag({ content: out.outputFiles[0].text });
  const node = cp.execFileSync('npx', ['tsx', 'scripts/sim.ts', '--runs', String(b - a + 1), '--seed', String(a), '--bot', BOT, '--verbose'], { cwd: ROOT, encoding: 'utf8' });
  console.log('seed | chromium harness (no presentation) | node harness');
  for (let s = a; s <= b; s++) {
    const r = await page.evaluate(([s, bot]) => window.runSeed(s, bot), [s, BOT]);
    const m = new RegExp(`^seed ${s}: (\\w+) at ([\\d.]+)s relays=(\\d+) shots=(\\d+) hits=(\\d+)`, 'm').exec(node);
    console.log(`${s} | ${r.outcome} ${r.time}s shots ${r.shots} hits ${r.hits} relays ${r.relays} | ${m ? `${m[1]} ${m[2]}s shots ${m[4]} hits ${m[5]} relays ${m[3]}` : '?'}`);
  }
  await browser.close();
})();
