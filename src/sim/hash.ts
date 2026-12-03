import type { World } from './types';

/** FNV-1a 32-bit over a string. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** JSON-safe snapshot of all dynamic sim state (excludes the static level and brain internals). */
export function snapshot(world: World): unknown {
  return {
    seed: world.seed, tick: world.tick, phase: world.phase, rng: world.rngState,
    player: world.player, hunters: world.hunters, doors: world.doors, relays: world.relays,
    lift: world.lift, nextSoundId: world.nextSoundId, stats: world.stats, doorsVersion: world.doorsVersion,
    memory: world.brains.map((b) => b.serialize()),
  };
}

/** Deterministic hash of the dynamic world state. Same seed + same inputs => same hash. */
export function hashWorld(world: World): string {
  return fnv1a(JSON.stringify(snapshot(world)));
}
