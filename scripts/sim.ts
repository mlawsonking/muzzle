/**
 * Headless batch runner.
 *   npm run sim -- --runs 100 --bot cautious [--seed 1] [--max 1500] [--brain auditor|stub] [--verbose]
 *   npm run sim -- --runs 50 --bot cautious --nights 10      (each seed plays 10 consecutive nights carrying memory)
 *   npm run sim -- --runs 100 --bot novice --deaths 3        (each seed plays nights carrying memory until it has died
 *                                                             3 times, then one measured night; plus a fresh-memory control)
 * Bots: cautious | cautious-slow | runner | turret | hider | hider:<spotId> | novice | novice-quiet | random | objective | objective-walk
 */
import { makeBot, runEpisode, runNights, type EpisodeResult } from '../src/bot';
import { describeMemory, StubBrain, type JsonValue } from '../src/sim';

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : def;
}
const runs = Number(arg('runs', '20'));
const botName = arg('bot', 'cautious');
const seed0 = Number(arg('seed', '1'));
const maxSeconds = Number(arg('max', '1500'));
const nights = Number(arg('nights', '1'));
const deathsBefore = Number(arg('deaths', '0'));
const brainName = arg('brain', 'auditor');
const verbose = process.argv.includes('--verbose');

const median = (xs: number[]): number => quant(xs, 0.5);
function quant(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo]! + (s[hi]! - s[lo]!) * (i - lo);
}
const fmt = (s: number): string => (Number.isFinite(s) ? `${Math.floor(s / 60)}m${Math.round(s % 60).toString().padStart(2, '0')}s` : 'n/a');
const pct = (a: number, b: number): string => `${b ? ((a / b) * 100).toFixed(1) : '0.0'}% (${a}/${b})`;
const count = (xs: (string | null)[]): string => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x ?? '-', (m.get(x ?? '-') ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || '-';
};

function report(label: string, results: EpisodeResult[]): void {
  const n = results.length;
  const wins = results.filter((r) => r.outcome === 'won');
  const deaths = results.filter((r) => r.outcome === 'dead');
  console.log(`-- ${label}`);
  console.log(`win rate      ${pct(wins.length, n)}   deaths ${deaths.length}   timeouts ${n - wins.length - deaths.length}`);
  const times = results.map((r) => r.time);
  const fh = results.filter((r) => r.firstHeard >= 0).map((r) => r.firstHeard), fc = results.filter((r) => r.firstCharge >= 0).map((r) => r.firstCharge);
  console.log(`survival      p10 ${fmt(quant(times, 0.1))}  median ${fmt(median(times))}  p90 ${fmt(quant(times, 0.9))}   first hunter sound heard: median ${median(fh).toFixed(1)}s   first charge: median ${median(fc).toFixed(1)}s p10 ${quant(fc, 0.1).toFixed(1)}s (${fc.length}/${n} runs)`);
  console.log(`time          all median ${fmt(median(results.map((r) => r.time)))}  p90 ${fmt(quant(results.map((r) => r.time), 0.9))}   wins median ${fmt(median(wins.map((r) => r.time)))}  p90 ${fmt(quant(wins.map((r) => r.time), 0.9))}`);
  if (deaths.length) {
    console.log(`killed from   ${count(deaths.map((r) => r.killMode))}`);
    console.log(`bot was       ${count(deaths.map((r) => r.botState))}`);
    const warn = deaths.map((r) => r.warning);
    console.log(`warning       median ${median(warn).toFixed(1)}s  min ${Math.min(...warn).toFixed(1)}s   last heard before strike: max ${Math.max(...deaths.map((r) => r.lastHeardBeforeDeath)).toFixed(2)}s`);
  }
  console.log(`shots         median ${median(results.map((r) => r.shots))}  hits ${results.reduce((a, r) => a + r.hunterHits, 0)}  staggers ${results.reduce((a, r) => a + r.staggers, 0)}  charges/run ${(results.reduce((a, r) => a + r.charges, 0) / n).toFixed(2)}`);
  const sil = results.flatMap((r) => r.silences), sil10 = results.flatMap((r) => r.silences10);
  console.log(`rhythm        silences >=5 s: median ${median(sil).toFixed(0)}s p90 ${quant(sil, 0.9).toFixed(0)}s (${(sil.length / n).toFixed(1)}/run) | silences >=10 s: median ${median(sil10).toFixed(0)}s p90 ${quant(sil10, 0.9).toFixed(0)}s (${(sil10.length / n).toFixed(1)}/run) | hunter audible ${(median(results.map((r) => r.audibleShare)) * 100).toFixed(0)}% of the time`);
  if (deaths.length) {
    const leads = deaths.map((r) => r.lead), unwarned = deaths.filter((r) => !r.shrieked).map((r) => r.lead);
    console.log(`lead          audible warning before the strike: min ${Math.min(...leads).toFixed(2)}s median ${median(leads).toFixed(1)}s; kills without a shriek in the last 10 s: ${unwarned.length}, their min lead ${unwarned.length ? Math.min(...unwarned).toFixed(2) : '-'}s`);
    const after = deaths.filter((r) => r.firstContact >= 0).map((r) => r.time - r.firstContact);
    console.log(`after contact survival (dead runs, first time within 10 m -> death): median ${median(after).toFixed(1)}s p90 ${quant(after, 0.9).toFixed(1)}s`);
  }
  console.log(`silent+near   stretches >= 5 s silent with it within 15 m: ${(results.reduce((a, r) => a + r.silentNear, 0) / n).toFixed(1)}/run`);
  const fs = results.flatMap((r) => r.foundStates);
  const hidRuns = results.filter((r) => r.foundStates.includes('hiding')).length;
  console.log(`touched while ${count(fs)}   (runs found while hiding: ${hidRuns}/${n})`);
  console.log(`relays        median ${median(results.map((r) => r.relays))}  lift called in ${results.filter((r) => r.liftCalled).length} runs`);
}

const t0 = performance.now();
const mk = (seed: number) => () => makeBot(botName, seed);
if (deathsBefore > 0) {
  // a struggling player: nights carrying memory until it has died `deathsBefore` times, then one measured night
  const measured: EpisodeResult[] = [], control: EpisodeResult[] = [];
  let totalNights = 0;
  for (let i = 0; i < runs; i++) {
    const seed = seed0 + i;
    let memory: JsonValue | undefined, deaths = 0, n = 0;
    while (deaths < deathsBefore && n < deathsBefore * 4) {
      const s = seed + n * 1000;
      const r = runEpisode(makeBot(botName, s), { seed: s, maxSeconds, ...(memory !== undefined ? { memory } : {}) });
      memory = r.memory;
      if (r.outcome === 'dead') deaths++;
      n++;
    }
    totalNights += n;
    const ms = seed + 50_000;
    measured.push(runEpisode(makeBot(botName, ms), { seed: ms, maxSeconds, ...(memory !== undefined ? { memory } : {}) }));
    control.push(runEpisode(makeBot(botName, ms), { seed: ms, maxSeconds }));
  }
  console.log(`bot=${botName} runs=${runs}: measured night after ${deathsBefore} deaths carrying memory (avg ${(totalNights / runs).toFixed(1)} nights before it) (${((performance.now() - t0) / 1000).toFixed(1)}s wall)`);
  report(`after ${deathsBefore} deaths (memory carried)`, measured);
  report('same seeds, fresh memory (control)', control);
} else if (nights <= 1) {
  const results: EpisodeResult[] = [];
  for (let i = 0; i < runs; i++) {
    const seed = seed0 + i;
    const r = runEpisode(mk(seed)(), { seed, maxSeconds, ...(brainName === 'stub' ? { brain: new StubBrain() } : {}) });
    results.push(r);
    if (verbose) console.log(`seed ${seed}: ${r.outcome} at ${r.time.toFixed(1)}s relays=${r.relays} shots=${r.shots} hits=${r.hunterHits} killMode=${r.killMode} bot=${r.botState} warn=${r.warning.toFixed(1)}`);
  }
  console.log(`bot=${botName} brain=${brainName} runs=${runs} seeds=${seed0}..${seed0 + runs - 1} (${((performance.now() - t0) / 1000).toFixed(1)}s wall)`);
  report('fresh memory', results);
} else {
  const perNight: EpisodeResult[][] = Array.from({ length: nights }, () => []);
  let lastMemory: unknown = null;
  for (let i = 0; i < runs; i++) {
    const seed = seed0 + i;
    const rs = runNights((n) => makeBot(botName, seed + n * 1000), { seed, nights, maxSeconds });
    rs.forEach((r, n) => perNight[n]!.push(r));
    lastMemory = rs[rs.length - 1]!.memory;
    if (verbose) console.log(`seed ${seed}: ${rs.map((r) => (r.outcome === 'won' ? 'W' : r.outcome === 'dead' ? 'x' : 't')).join('')}`);
  }
  console.log(`bot=${botName} runs=${runs} x ${nights} nights carrying memory (${((performance.now() - t0) / 1000).toFixed(1)}s wall)`);
  for (let n = 0; n < nights; n++) {
    const w = perNight[n]!.filter((r) => r.outcome === 'won').length;
    console.log(`night ${String(n + 1).padStart(2)}  win ${pct(w, runs)}  median ${fmt(median(perNight[n]!.map((r) => r.time)))}`);
  }
  // control: the last night's seeds and bots again, with a fresh (empty) memory, so the comparison is seed-for-seed
  const control: EpisodeResult[] = [];
  for (let i = 0; i < runs; i++) {
    const seed = seed0 + i + (nights - 1) * 1000;
    control.push(runEpisode(makeBot(botName, seed), { seed, maxSeconds }));
  }
  const wLast = perNight[nights - 1]!.filter((r) => r.outcome === 'won').length, wCtl = control.filter((r) => r.outcome === 'won').length;
  const se = (w: number): string => (100 * Math.sqrt((w / runs) * (1 - w / runs) / runs)).toFixed(1);
  // paired difference (same seeds and bots): standard error from the per-seed differences
  const diffs = perNight[nights - 1]!.map((r, i) => (r.outcome === 'won' ? 1 : 0) - (control[i]!.outcome === 'won' ? 1 : 0));
  const md = diffs.reduce((a, b) => a + b, 0) / runs;
  const sd = runs > 1 ? Math.sqrt(diffs.reduce((a, b) => a + (b - md) ** 2, 0) / (runs - 1) / runs) : 0;
  console.log(`night ${nights} with memory ${pct(wLast, runs)} ±${se(wLast)}  vs  same seeds, fresh memory ${pct(wCtl, runs)} ±${se(wCtl)}   ratio ${wCtl ? (wLast / wCtl).toFixed(2) : 'n/a'}  paired diff ${(md * 100).toFixed(1)} ±${(sd * 100).toFixed(1)} pp`);
  report('night 1', perNight[0]!);
  report(`night ${nights} (memory carried)`, perNight[nights - 1]!);
  report(`night ${nights} seeds, fresh memory (control)`, control);
  console.log('memory after the last night (last seed):');
  for (const l of describeMemory(lastMemory)) console.log(`  ${l}`);
}
