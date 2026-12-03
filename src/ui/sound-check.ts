/**
 * Pre-play sound checks with a private, lazily created AudioContext:
 *  - a left/right tone check (one ear, then the other)
 *  - a gunshot-level test burst, so the player sets a safe volume before the first real shot.
 * The game's audio engine may provide a faithful test shot (AudioEngine.playTestSound); this is the fallback.
 */
let ctx: AudioContext | null = null;
let idleTimer = 0;

function audio(): AudioContext | null {
  try {
    if (!ctx) {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
    }
    if (ctx.state !== 'running') void ctx.resume().catch(() => {});
    clearTimeout(idleTimer);
    // let the OS audio device sleep again once checks are over
    idleTimer = window.setTimeout(() => { void ctx?.suspend().catch(() => {}); }, 4000);
    return ctx;
  } catch { return null; }
}

export const soundCheckAvailable = (): boolean => typeof window !== 'undefined' && !!(window.AudioContext ?? (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext);

/**
 * Plays a soft tone in the left ear, then the right. `onSide` is called with 'left' | 'right' | null as each plays.
 * Returns false if Web Audio is unavailable.
 */
export function playStereoCheck(volume: number, onSide: (side: 'left' | 'right' | null) => void): boolean {
  const ac = audio();
  if (!ac) return false;
  const t0 = ac.currentTime + 0.05;
  const level = 0.18 * Math.max(0.05, volume);
  const tone = (start: number, pan: number, freq: number): void => {
    const o = ac.createOscillator();
    const g = ac.createGain();
    const p = ac.createStereoPanner();
    o.type = 'sine';
    o.frequency.value = freq;
    p.pan.value = pan;
    g.gain.setValueAtTime(0, start);
    g.gain.linearRampToValueAtTime(level, start + 0.04);
    g.gain.setValueAtTime(level, start + 0.55);
    g.gain.linearRampToValueAtTime(0, start + 0.65);
    o.connect(g).connect(p).connect(ac.destination);
    o.start(start);
    o.stop(start + 0.7);
  };
  tone(t0, -1, 392);
  tone(t0 + 1.0, 1, 392);
  onSide('left');
  window.setTimeout(() => onSide('right'), 1000);
  window.setTimeout(() => onSide(null), 1750);
  return true;
}

/**
 * A synthetic pistol report at the level the game's own gunshot reaches at the shooter's ears
 * (the loudest sound in the game: full scale times master volume).
 */
export function playTestShot(volume: number): boolean {
  const ac = audio();
  if (!ac) return false;
  const t = ac.currentTime + 0.03;
  const peak = 0.95 * Math.max(0, Math.min(1, volume));
  const len = Math.floor(ac.sampleRate * 0.9);
  const buf = ac.createBuffer(2, len, ac.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let seed = 1234567 + ch * 7919;
    for (let i = 0; i < len; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      const n = (seed / 4294967296) * 2 - 1;
      const tt = i / ac.sampleRate;
      // sharp crack (fast decay) + room tail (slow decay)
      d[i] = n * (0.85 * Math.exp(-tt / 0.012) + 0.22 * Math.exp(-tt / 0.18));
    }
  }
  const src = ac.createBufferSource();
  src.buffer = buf;
  const lp = ac.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(9000, t);
  lp.frequency.exponentialRampToValueAtTime(1800, t + 0.4);
  const g = ac.createGain();
  g.gain.value = peak;
  src.connect(lp).connect(g).connect(ac.destination);
  // low body
  const o = ac.createOscillator();
  const og = ac.createGain();
  o.frequency.setValueAtTime(140, t);
  o.frequency.exponentialRampToValueAtTime(48, t + 0.15);
  og.gain.setValueAtTime(peak * 0.7, t);
  og.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
  o.connect(og).connect(ac.destination);
  src.start(t);
  o.start(t);
  o.stop(t + 0.25);
  return true;
}
