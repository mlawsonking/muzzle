/**
 * The Auditor: a procedurally modelled (SDF -> surface nets), procedurally skinned and procedurally
 * animated hunter. See body.ts (anatomy, rig), animator.ts (motion), material.ts (oil-black skin).
 *
 * Contract: createCreature({quality}) -> { object, update(h, alpha, dt, events, cameraPos), dispose() }.
 * `object` sits at the hunter's floor position, rotated by its facing (yaw convention as three.js).
 */
import * as THREE from 'three';
import type { HunterState, SimEvent } from '../../sim/index';
import { buildCreatureGeometry, type Quality } from './body';
import { createCreatureMaterial } from './material';
import { Animator, type AnimatorDebug } from './animator';

export interface Creature {
  object: THREE.Object3D;
  update(h: HunterState, alpha: number, dt: number, events: SimEvent[], cameraPos: THREE.Vector3): void;
  dispose(): void;
}

export function createCreature(opts: { quality: 'low' | 'medium' | 'high' }): Creature & { readonly debug: AnimatorDebug; readonly triangles: number; readonly boneCount: number } {
  const quality: Quality = opts.quality;
  const { geometry, rig, triangles } = buildCreatureGeometry(quality);
  const { material, uniforms } = createCreatureMaterial(quality);

  const object = new THREE.Group();
  object.name = 'auditor';
  const bones: THREE.Bone[] = rig.bones.map((b) => {
    const bone = new THREE.Bone();
    bone.name = b.name;
    return bone;
  });
  rig.bones.forEach((b, i) => {
    const bone = bones[i]!;
    if (b.parent >= 0) {
      const pp = rig.bones[b.parent]!.pos;
      bone.position.set(b.pos[0] - pp[0], b.pos[1] - pp[1], b.pos[2] - pp[2]);
      bones[b.parent]!.add(bone);
    } else bone.position.set(b.pos[0], b.pos[1], b.pos[2]);
  });
  const mesh = new THREE.SkinnedMesh(geometry, material);
  mesh.name = 'auditor-body';
  mesh.add(bones[0]!);
  mesh.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton(bones);
  mesh.bind(skeleton, new THREE.Matrix4());
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false; // procedural poses reach far outside the bind bounds
  object.add(mesh);

  const animator = new Animator(rig, bones);
  let time = 0;

  return {
    object,
    get debug() { return animator.debug; },
    triangles,
    boneCount: bones.length,
    update(h, alpha, dt, events, cameraPos) {
      time += dt;
      animator.update(h, alpha, Math.min(dt, 0.25), events, cameraPos, object);
      uniforms.uTime.value = time;
      uniforms.uFlutter.value += (animator.flutter - uniforms.uFlutter.value) * Math.min(1, dt * 4);
      if (events.some((e) => e.type === 'shot')) uniforms.uFlutterSeed.value = (uniforms.uFlutterSeed.value + 2.39) % 100;
    },
    dispose() {
      object.removeFromParent();
      material.dispose();
      skeleton.dispose();
      // geometry is cached and shared between instances of the same quality; keep it.
    },
  };
}
