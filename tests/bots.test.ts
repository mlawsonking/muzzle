import { describe, expect, it } from 'vitest';
import { ObjectiveBot, RandomWalkBot, runEpisode } from '../src/bot';

describe('bots', () => {
  it('ObjectiveBot can sometimes win against the stub', () => {
    const results = Array.from({ length: 10 }, (_, i) => runEpisode(new ObjectiveBot(i + 1), { seed: i + 1, maxSeconds: 900 }));
    expect(results.filter((r) => r.outcome === 'won').length).toBeGreaterThanOrEqual(1);
    expect(results.every((r) => r.relays >= 1)).toBe(true);
  });
  it('RandomWalkBot runs without errors', () => {
    const r = runEpisode(new RandomWalkBot(3), { seed: 3, maxSeconds: 120 });
    expect(['won', 'dead', 'timeout']).toContain(r.outcome);
  });
});
