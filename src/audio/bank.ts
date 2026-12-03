/**
 * Sound bank: renders recipe variants into AudioBuffers lazily (first use builds one variant,
 * the rest follow in idle slices) and picks variants without immediate repeats.
 */
import { hashString, Rand } from './dsp';
import { RECIPES } from './synth';

interface Entry { bufs: AudioBuffer[]; total: number }

export class SoundBank {
  private readonly cache = new Map<string, Entry>();
  private readonly lastPick = new Map<string, number>();
  private readonly queue: string[];
  /** total milliseconds spent synthesising (debug) */
  buildMs = 0;

  constructor(private readonly ctx: BaseAudioContext, private readonly pickRand: Rand) {
    this.queue = Object.keys(RECIPES);
  }

  has(name: string): boolean { return name in RECIPES; }

  private entry(name: string): Entry {
    let e = this.cache.get(name);
    if (!e) {
      const def = RECIPES[name] ?? RECIPES['generic']!;
      e = { bufs: [], total: def.variants };
      this.cache.set(name, e);
    }
    return e;
  }

  /** build the next missing variant of `name`; false if it was already complete */
  private buildOne(name: string): boolean {
    const e = this.entry(name);
    if (e.bufs.length >= e.total) return false;
    const def = RECIPES[name] ?? RECIPES['generic']!;
    const key = name in RECIPES ? name : 'generic';
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    const sr = this.ctx.sampleRate;
    const data = def.make(sr, new Rand(hashString(`${key}#${e.bufs.length}`)));
    const buf = this.ctx.createBuffer(1, data.length, sr);
    buf.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
    e.bufs.push(buf);
    if (typeof performance !== 'undefined') this.buildMs += performance.now() - t0;
    return true;
  }

  /** all variants (builds them now) */
  get(name: string): AudioBuffer[] {
    while (this.buildOne(name)) { /* build */ }
    return this.entry(name).bufs;
  }

  /** a variant, never the same one twice in a row (builds at least one) */
  pick(name: string): AudioBuffer {
    const e = this.entry(name);
    if (e.bufs.length === 0) this.buildOne(name);
    const list = e.bufs;
    if (list.length === 1) return list[0]!;
    const last = this.lastPick.get(name) ?? -1;
    let i = Math.floor(this.pickRand.next() * list.length);
    if (i === last) i = (i + 1 + Math.floor(this.pickRand.next() * (list.length - 1))) % list.length;
    this.lastPick.set(name, i);
    return list[i]!;
  }

  /** build variants until `budgetMs` is spent; returns true when everything is built */
  warmSome(budgetMs: number): boolean {
    const start = typeof performance !== 'undefined' ? performance.now() : 0;
    while (this.queue.length) {
      const n = this.queue[0]!;
      if (!this.buildOne(n)) { this.queue.shift(); continue; }
      if (typeof performance !== 'undefined' && performance.now() - start > budgetMs) break;
    }
    return this.queue.length === 0;
  }

  warmAll(): void { while (!this.warmSome(1e9)) { /* loop */ } }

  get builtCount(): number { let n = 0; for (const e of this.cache.values()) n += e.bufs.length; return n; }
}
