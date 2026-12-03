/**
 * Headless batch runner: npm run sim -- --runs 50 --bot objective [--seed 1] [--max 1500]
 */
import { makeBot, runEpisode, type EpisodeResult } from '../src/bot';

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : def;
}
const runs = Number(arg('runs', '20'));
const botName = arg('bot', 'objective');
const seed0 = Number(arg('seed', '1'));
const maxSeconds = Number(arg('max', '1500'));

const results: EpisodeResult[] = [];
const t0 = performance.now();
for (let i = 0; i < runs; i++) {
  const seed = seed0 + i;
  const r = runEpisode(makeBot(botName, seed), { seed, maxSeconds });
  results.push(r);
  if (process.argv.includes('--verbose')) console.log(`seed ${seed}: ${r.outcome} at ${r.time.toFixed(1)}s relays=${r.relays} shots=${r.shots} hits=${r.hunterHits}`);
}
const ms = performance.now() - t0;
const median = (xs: number[]): number => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const wins = results.filter((r) => r.outcome === 'won');
const deaths = results.filter((r) => r.outcome === 'dead');
const fmt = (s: number): string => (Number.isFinite(s) ? `${Math.floor(s / 60)}m${(s % 60).toFixed(0).padStart(2, '0')}s` : 'n/a');
console.log(`bot=${botName} runs=${runs} seeds=${seed0}..${seed0 + runs - 1} (${(ms / 1000).toFixed(1)}s wall)`);
console.log(`win rate      ${((wins.length / runs) * 100).toFixed(1)}% (${wins.length}/${runs})`);
console.log(`deaths        ${deaths.length}   timeouts ${runs - wins.length - deaths.length}`);
console.log(`median time   all ${fmt(median(results.map((r) => r.time)))}   wins ${fmt(median(wins.map((r) => r.time)))}`);
console.log(`shots         total ${results.reduce((a, r) => a + r.shots, 0)}  median ${median(results.map((r) => r.shots))}  hunter hits ${results.reduce((a, r) => a + r.hunterHits, 0)}`);
console.log(`relays        median ${median(results.map((r) => r.relays))}  lift called in ${results.filter((r) => r.liftCalled).length} runs`);
