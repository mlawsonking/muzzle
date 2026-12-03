/**
 * The title's only moving thing: a faint oscilloscope trace, like a hydrophone left recording in an empty room.
 * Mostly a flat hiss; every 8-14 s a slow, distant swell walks across it (footsteps somewhere far off).
 * No flashing: brightness never changes, only the line's shape, and slowly. Static under prefers-reduced-motion.
 */
export class TitleTrace {
  readonly canvas: HTMLCanvasElement;
  private g: CanvasRenderingContext2D | null;
  private raf = 0;
  private running = false;
  private t0 = 0;
  private events: { at: number; x: number; amp: number }[] = [];
  private nextEvent = 3;
  private seed = 7;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'trace';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.g = this.canvas.getContext('2d');
  }

  private rand(): number { this.seed = (this.seed * 16807) % 2147483647; return this.seed / 2147483647; }

  start(): void {
    if (this.running || !this.g) return;
    this.running = true;
    this.t0 = performance.now();
    this.events = [];
    this.nextEvent = 2.5;
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const loop = (now: number): void => {
      if (!this.running) return;
      this.draw((now - this.t0) / 1000);
      if (!reduced) this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }
  stop(): void { this.running = false; cancelAnimationFrame(this.raf); }

  private draw(t: number): void {
    const g = this.g!, c = this.canvas;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(c.clientWidth * dpr)), hgt = Math.max(1, Math.round(c.clientHeight * dpr));
    if (c.width !== w || c.height !== hgt) { c.width = w; c.height = hgt; }
    g.clearRect(0, 0, w, hgt);
    if (t > this.nextEvent) {
      this.events.push({ at: t, x: 0.15 + this.rand() * 0.7, amp: 0.25 + this.rand() * 0.55 });
      this.nextEvent = t + 8 + this.rand() * 6;
      if (this.events.length > 3) this.events.shift();
    }
    const mid = hgt / 2;
    const N = Math.min(600, Math.floor(w / (2 * dpr)));
    g.beginPath();
    for (let i = 0; i <= N; i++) {
      const u = i / N;
      // hiss: sum of slow incommensurate sines (deterministic, smooth, never jumpy)
      let y = 0.035 * Math.sin(u * 211 + t * 3.1) + 0.025 * Math.sin(u * 377 - t * 4.7) + 0.02 * Math.sin(u * 97 + t * 1.3);
      for (const e of this.events) {
        const age = t - e.at;
        if (age < 0 || age > 7) continue;
        // a damped packet that rises and decays over seconds, drifting slightly
        const env = Math.sin(Math.min(1, age / 1.2) * Math.PI / 2) * Math.exp(-age / 2.2);
        const d = (u - e.x - age * 0.006) / 0.05;
        y += e.amp * env * Math.exp(-d * d) * Math.sin(u * 140 - age * 9);
      }
      // taper the ends into silence
      const edge = Math.min(1, u / 0.12, (1 - u) / 0.12);
      const px = u * w, py = mid - y * edge * hgt * 0.42;
      if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.lineWidth = Math.max(1, dpr);
    g.strokeStyle = 'rgba(150, 156, 140, 0.22)';
    g.stroke();
  }
}
