/**
 * Headless Descent runs: `npx tsx scripts/descent.ts [--seed N] [--mistake name] [--from beat] [--verbose]`
 * Prints the beat timeline, fails, the lines shown and the total time.
 */
import { DescentBot, runDescent, type DescentMistake } from '../src/bot';
import { descentOf } from '../src/sim';

const args = process.argv.slice(2);
const arg = (k: string): string | undefined => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const seed = Number(arg('--seed') ?? 1);
const mistake = (arg('--mistake') ?? null) as DescentMistake | null;
const from = Number(arg('--from') ?? 1);
const verbose = args.includes('--verbose');
let lastSub = '';
const r = runDescent(new DescentBot(mistake), {
  seed, fromBeat: from, maxSeconds: 900,
  onTick: (w) => {
    const d = descentOf(w)!; const s = `${d.beat}/${d.sub}/${d.line ?? '-'}`;
    if (verbose && s !== lastSub) { lastSub = s; const h = w.hunters[0]!; console.log(`t=${w.time.toFixed(1)} ${s} player=(${w.player.pos.x.toFixed(1)},${w.player.pos.z.toFixed(1)}) hunter=(${h.pos.x.toFixed(1)},${h.pos.z.toFixed(1)} ${h.mode}/${h.posture})`); }
  },
  onRestore: (_w, beat) => { if (verbose) console.log(`-- restored at beat ${beat}`); },
});
console.log(JSON.stringify({ outcome: r.outcome, time: +r.time.toFixed(1), fails: r.fails, beatStarts: r.beatStarts, shots: r.shots, lines: r.lines }, null, 1));
