import { describe, expect, it } from 'vitest';
import { createWorld, hashWorld, makeInput, Rng, step, type Input } from '../src/sim';

function scripted(seed: number, n: number): Input[] {
  const r = new Rng(seed);
  const out: Input[] = [];
  let cur = makeInput();
  for (let i = 0; i < n; i++) {
    if (i % 40 === 0) cur = makeInput({ moveX: r.range(-1, 1), moveZ: r.range(-0.5, 1), yawDelta: r.range(-0.05, 0.05), run: r.next() < 0.3, crouch: r.next() < 0.1 });
    out.push({ ...cur, fire: r.next() < 0.02, reload: r.next() < 0.003, interact: r.next() < 0.05 });
  }
  return out;
}

describe('determinism', () => {
  it('same seed + same inputs => identical state hash after 10k steps', () => {
    const inputs = scripted(42, 10_000);
    const run = (): string => { const w = createWorld({ seed: 7 }); for (const i of inputs) step(w, i); return `${hashWorld(w)}:${w.tick}:${w.phase}`; };
    const a = run(), b = run();
    expect(a).toBe(b);
  });
  it('different seeds diverge', () => {
    const inputs = scripted(1, 600).map((i, k) => ({ ...i, fire: k % 60 === 0 }));
    const run = (seed: number): string => { const w = createWorld({ seed }); for (const i of inputs) step(w, i); return hashWorld(w); };
    expect(run(1)).not.toBe(run(2));
  });
});
