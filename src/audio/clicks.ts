/**
 * PROVISIONAL audio: a filtered noise click per audible sound event, panned toward the
 * sound's apparent position and scaled by propagated loudness. The audio engineer replaces
 * this (HRTF panning, reverb per room, loops for relay hum / lift machinery).
 */
import type { AudioEngine } from '../game/contracts';
import type { Settings } from '../game/settings';
import { propagate, vmath, type SimEvent, type SoundKind, type World } from '../sim';

const DUR: Partial<Record<SoundKind, number>> = { gunshot: 0.25, 'relay-clunk': 0.4, 'lift-machinery': 0.6, 'lift-arrive': 0.8, 'door-slam': 0.3, 'door-bash': 0.35, 'hunter-shriek': 0.7 };

export function createClickAudio(): AudioEngine {
  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let noise: AudioBuffer | null = null;
  let volume = 0.8;

  const play = (kind: SoundKind, gain: number, pan: number): void => {
    if (!ctx || !master || !noise) return;
    const dur = DUR[kind] ?? 0.05;
    const src = ctx.createBufferSource();
    src.buffer = noise;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = kind === 'gunshot' ? 6000 : kind.startsWith('hunter') ? 500 : 2200;
    const g = ctx.createGain();
    const t = ctx.currentTime;
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    src.connect(filter).connect(g).connect(p).connect(master);
    src.start(t, Math.random() * 0.5, dur + 0.02);
  };

  return {
    async resume(): Promise<void> {
      if (!ctx) {
        ctx = new AudioContext();
        master = ctx.createGain();
        master.gain.value = volume;
        master.connect(ctx.destination);
        noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
        const d = noise.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      }
      if (ctx.state !== 'running') await ctx.resume();
    },
    update(world: World, frameEvents: readonly SimEvent[]): void {
      if (!ctx || ctx.state !== 'running') return;
      const p = world.player;
      const head = { x: p.pos.x, y: p.eyeHeight, z: p.pos.z };
      for (const e of frameEvents) {
        if (e.type !== 'sound') continue;
        const pr = propagate(world, e.sound, head, -Infinity);
        const gain = Math.min(1, Math.pow(10, (pr.perceivedLoudness - 110) / 20));
        if (gain < 0.001) continue;
        const to = vmath.norm({ x: pr.apparentPos.x - head.x, z: pr.apparentPos.z - head.z });
        const pan = e.sound.source === 'player' ? 0 : vmath.dot(to, vmath.rightOf(p.yaw));
        play(e.sound.kind, gain, Math.max(-1, Math.min(1, pan)));
      }
    },
    setSettings(s: Settings): void {
      volume = s.masterVolume;
      if (master) master.gain.value = volume;
    },
    dispose(): void { void ctx?.close(); ctx = null; },
  };
}
