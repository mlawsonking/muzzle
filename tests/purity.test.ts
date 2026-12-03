import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []; });
}
const FORBIDDEN = [/Math\.random/, /\bDate\b/, /performance\./, /\bwindow\b/, /\bdocument\b/, /from ['"]three/, /AudioContext/, /localStorage/, /\brequire\(/, /setTimeout|setInterval|requestAnimationFrame/];

describe('sim purity', () => {
  for (const dir of ['src/sim', 'src/bot'])
    it(`${dir} has no DOM/three/audio/clock/random`, () => {
      const bad: string[] = [];
      for (const f of files(dir)) {
        const src = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        for (const re of FORBIDDEN) if (re.test(src)) bad.push(`${f}: ${re}`);
      }
      expect(bad).toEqual([]);
    });
});
