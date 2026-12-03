import { describe, expect, it } from 'vitest';
import { CautiousBot, HiderBot, ObjectiveBot, RandomWalkBot, RunnerBot, runEpisode, runNights } from '../src/bot';
import { StubBrain } from '../src/sim';

describe('bots', () => {
  it('ObjectiveBot can sometimes win against the stub', () => {
    const results = Array.from({ length: 10 }, (_, i) => runEpisode(new ObjectiveBot(i + 1), { seed: i + 1, maxSeconds: 900, brain: new StubBrain() }));
    expect(results.filter((r) => r.outcome === 'won').length).toBeGreaterThanOrEqual(1);
    expect(results.every((r) => r.relays >= 1)).toBe(true);
  });
  it('Cautious, Runner and Hider bots play full episodes against the Auditor; memory carries across nights', () => {
    for (const b of [new CautiousBot(1), new RunnerBot(1), new HiderBot(1)]) {
      const r = runEpisode(b, { seed: 1, maxSeconds: 600 });
      expect(['won', 'dead', 'timeout']).toContain(r.outcome);
      expect(r.relays).toBeGreaterThanOrEqual(1);
    }
    const nights = runNights(() => new RunnerBot(2), { seed: 2, nights: 3, maxSeconds: 300 });
    expect(nights.length).toBe(3);
    expect((nights[2]!.memory as { nights: number }).nights).toBe(2);
  });
  it('RandomWalkBot runs without errors', () => {
    const r = runEpisode(new RandomWalkBot(3), { seed: 3, maxSeconds: 120 });
    expect(['won', 'dead', 'timeout']).toContain(r.outcome);
  });
});
