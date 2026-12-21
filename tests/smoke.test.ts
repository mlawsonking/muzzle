/** Gun smoke veils the line of sight, never hides it (src/render/fx.ts smokeAxisK + the smoke shader's centre budget). */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { smokeAxisK, type Smoke } from '../src/render/fx';

const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.05, 100);
cam.position.set(0, 1.6, 0); cam.lookAt(0, 1.6, -10); cam.updateMatrixWorld(); cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
const puff = (x: number, z: number, age = 0.2): Smoke => ({ x, y: 1.6, z, vx: 0, vy: 0, vz: 0, size: 0.2, age, life: 5, seed: 0.5, kind: 0 });

describe('smoke on the line of sight', () => {
  it('one puff keeps its own density; a stack shares one budget, so the centre cover is bounded', () => {
    expect(smokeAxisK([puff(0, -1)], cam)).toBe(1);
    const stack = Array.from({ length: 18 }, (_, i) => puff(0, -0.6 - i * 0.1));
    const k = smokeAxisK(stack, cam);
    expect(k).toBeLessThan(0.15);
    // the centre's total cover: per-puff alpha <= 0.16 (shader cap) x 0.5 (on-axis) x k, over every puff
    const cover = 1 - Math.pow(1 - 0.16 * 0.5 * k, stack.length);
    expect(cover).toBeLessThan(0.15);
  });
  it('puffs off to the side (the muzzle, the corners) do not count against the centre', () => {
    expect(smokeAxisK(Array.from({ length: 12 }, () => puff(3, -1.5)), cam)).toBe(1);
  });
});
