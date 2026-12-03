import type { HunterBrain, JsonValue } from '../src/sim';

/** A brain that never moves or acts (for tests that must not be interrupted by the hunter). */
export class InertBrain implements HunterBrain {
  readonly name = 'inert';
  heard = 0;
  hits = 0;
  step(): void {}
  onSound(): void { this.heard++; }
  onShotHit(): void { this.hits++; }
  serialize(): JsonValue { return null; }
  deserialize(): void {}
}
