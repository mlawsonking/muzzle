/**
 * The constant presence under the real AI: plays headless bot episodes with the Auditor and applies the engine's own
 * presence rule (src/audio/presence.ts) and level curve (src/audio/mapping.ts) at the player's head every tick.
 * Reports, per run and overall: how much of the night the presence is sounding, how much of it is audible
 * (sounding and loud enough), and the silences it makes when the hunter is near (it stopped to listen).
 *   npx tsx scripts/audio-presence.ts [--bot cautious] [--seeds 1-4] [--max 600] [--json out.json]
 */
import { makeBot, runEpisode } from '../src/bot';
import { presenceOutputDb, PRESENCE } from '../src/audio/mapping';
import { newPresenceGate, presenceCue, stepPresence, type PresenceHunter } from '../src/audio/presence';
import { DT, propagate, type SoundEvent } from '../src/sim';
import { writeFileSync } from 'node:fs';

const arg = (n: string, d: string): string => { const i = process.argv.indexOf(`--${n}`); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : d; };
const seeds = arg('seeds', '1-4').split(',').flatMap((t) => { const [a, b] = t.split('-').map(Number); return Array.from({ length: (b ?? a!) - a! + 1 }, (_, i) => a! + i); });
const botName = arg('bot', 'cautious');
const maxSeconds = Number(arg('max', '600'));
/** a presence above this output level (dBFS, before master volume) counts as audible */
const AUDIBLE_DBFS = -55;
/** a silence matters when the hunter is within this path length */
const NEAR_M = 25;

const q = (xs: number[], p: number): number => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; };
const r1 = (x: number): number => Math.round(x * 10) / 10;

interface RunStats { seed: number; outcome: string; seconds: number; soundingShare: number; audibleShare: number; within40Share: number; nearShare: number; nearAudibleShare: number; silencesNear: number[] }
const runs: RunStats[] = [];
for (const seed of seeds) {
  const gate = newPresenceGate();
  let ticks = 0, sounding = 0, audible = 0, within40 = 0, near = 0, nearAudible = 0;
  let path = 99, silentNearFor = 0;
  const silences: number[] = [];
  const res = runEpisode(makeBot(botName, seed), {
    seed, maxSeconds,
    onTick(world, events) {
      if (world.phase !== 'playing') return;
      const h = world.hunters[0]!;
      for (const e of events) if (e.type === 'hunter-cue') presenceCue(gate, e.cue);
      const on = stepPresence(gate, h as unknown as PresenceHunter, DT);
      if (world.tick % 6 === 0) {
        const p = world.player;
        const ev: SoundEvent = { id: -1, kind: 'hunter-breath', pos: { x: h.pos.x, y: h.height - 0.3, z: h.pos.z }, loudness: PRESENCE.db, time: world.time, source: 'hunter', sourceId: h.id, roomId: h.roomId };
        const pr = propagate(world, ev, { x: p.pos.x, y: p.eyeHeight, z: p.pos.z }, -Infinity);
        path = pr.pathLength;
        (gate as unknown as { db: number }).db = Number.isFinite(pr.perceivedLoudness) ? presenceOutputDb(pr.perceivedLoudness) : -200;
      }
      const db = (gate as unknown as { db?: number }).db ?? -200;
      ticks++;
      if (on) sounding++;
      if (on && db >= AUDIBLE_DBFS) audible++;
      if (path <= 40) within40++;
      if (path <= NEAR_M) { near++; if (on) nearAudible++; }
      // silences while it is near: they are the meaningful ones (it stopped to listen)
      if (path <= NEAR_M && !on && h.mode !== 'dormant') silentNearFor += DT;
      else if (silentNearFor > 0) { silences.push(silentNearFor); silentNearFor = 0; }
    },
  });
  if (silentNearFor > 0) silences.push(silentNearFor);
  const st: RunStats = {
    seed, outcome: res.outcome, seconds: r1(res.time), soundingShare: sounding / ticks, audibleShare: audible / ticks, within40Share: within40 / ticks,
    nearShare: near / ticks, nearAudibleShare: near ? nearAudible / near : NaN, silencesNear: silences.map(r1),
  };
  runs.push(st);
  console.log(`seed ${seed} ${st.outcome} ${st.seconds}s: presence sounding ${(st.soundingShare * 100).toFixed(0)}% of the night, audible ${(st.audibleShare * 100).toFixed(0)}% (hunter within 40 m of path ${(st.within40Share * 100).toFixed(0)}%); within ${NEAR_M} m (${(st.nearShare * 100).toFixed(0)}% of the night) it sounds ${(st.nearAudibleShare * 100).toFixed(0)}%; silences near: n=${silences.length} median ${r1(q(silences, 0.5))} s, p90 ${r1(q(silences, 0.9))} s, max ${r1(Math.max(0, ...silences))} s`);
}
const all = runs.flatMap((r) => r.silencesNear);
const mean = (k: keyof RunStats): number => runs.reduce((s, r) => s + (r[k] as number), 0) / runs.length;
const summary = {
  bot: botName, seeds, audibleDbfs: AUDIBLE_DBFS, nearM: NEAR_M,
  soundingShare: r1(mean('soundingShare') * 100), audibleShare: r1(mean('audibleShare') * 100), within40Share: r1(mean('within40Share') * 100),
  nearAudibleShare: r1(mean('nearAudibleShare') * 100),
  silencesNear: { n: all.length, median: r1(q(all, 0.5)), p90: r1(q(all, 0.9)), max: r1(Math.max(0, ...all)), over10s: all.filter((x) => x > 10).length },
  runs,
};
console.log('summary', JSON.stringify({ ...summary, runs: undefined }));
const out = arg('json', '');
if (out) writeFileSync(out, JSON.stringify(summary, null, 1));
