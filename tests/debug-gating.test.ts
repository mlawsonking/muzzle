import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('bot driving of the live game is debug-only', () => {
  it('game.ts never imports src/bot (the driver is injected)', () => {
    expect(read('src/game/game.ts')).not.toMatch(/from ['"]\.\.\/bot/);
  });
  it('the driver is only applied when opts.debug is set', () => {
    expect(read('src/game/game.ts')).toMatch(/this\.opts\.debug && this\.opts\.botDriver/);
  });
  it('main.ts reads ?bot only behind debug and loads src/bot with a dynamic import', () => {
    const m = read('src/game/main.ts');
    expect(m).toMatch(/const botName = debug \? params\.get\('bot'\) : null/);
    expect(m).toMatch(/await import\('\.\.\/bot'\)/);
    expect(m).not.toMatch(/^import .* from '\.\.\/bot/m);
    expect(m).toMatch(/debug && params\.get\('paused'\) === '1'/);
  });
});
