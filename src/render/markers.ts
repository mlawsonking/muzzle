/**
 * Emergency egress markers: one tiny self-lit standby pip above every doorway, on both faces of the wall.
 * In total darkness they form a sparse constellation that says "there are openings there, there and there"
 * and nothing else: they light nothing (no light sources; a faint halo only), they sit at lintel height where
 * they cannot outline a wall or a prop, and they are drawn depth-tested so walls and closed doors hide them.
 *
 * Rules (from level data, deterministic): green; amber on any doorway into a relay room; white on the lift door.
 * About a fifth are dead (never the lift's, never a relay room's) and four flicker slowly (a soft dip every
 * 2.6-4.4 s: well under 1 Hz, no hard edges, so no strobing). One instanced draw call for all of them; a minimum
 * on-screen size keeps a marker readable as a point at 25 m.
 * Relay-room doorways are the ones a player is looking for: their pip is a DOUBLE bar (two bars with a bar-wide
 * dark gap, >= 30 px overall so it reads as two at 20-25 m), larger, and breathes
 * slowly (RELAY_PULSE_PERIOD 2.4 s, a sine between 55 % and 100 %: 0.42 Hz, no edges). Once that room's relay is
 * thrown it turns a steady pale green-white ("done") and stops breathing.
 */
import * as THREE from 'three';
import type { Level } from '../sim';
import { hashStr, smoothstep } from './util';

export type MarkerColor = 'green' | 'amber' | 'white';
export interface MarkerDef {
  doorwayId: string;
  /** doorway index (= DoorState index) */
  index: number;
  /** the room whose wall face carries this pip */
  roomId: string;
  x: number; y: number; z: number;
  /** horizontal normal of the wall face (points into roomId) */
  nx: number; nz: number;
  color: MarkerColor;
  dead: boolean;
  flicker: { period: number; phase: number } | null;
  /** the relay room this doorway leads into (or out of), else null: drawn as a larger double bar */
  relayRoom: string | null;
}

/** slow breathing of relay-room markers (s): 0.42 Hz, far below anything that reads as a flash */
export const RELAY_PULSE_PERIOD = 2.4;
/** brightness 0.55..1 of an unthrown relay room's marker: a sine, never a step */
export function relayPulse(t: number): number { return 0.775 + 0.225 * Math.cos((2 * Math.PI * t) / RELAY_PULSE_PERIOD); }

/** Marker placement and state rules from level data (pure: tested in tests/markers.test.ts). */
export function markerDefs(level: Level): MarkerDef[] {
  const def = level.def;
  const relayRooms = new Set(def.relays.map((r) => r.roomId));
  const out: MarkerDef[] = [];
  for (const f of level.doorFrames) {
    const d = def.doorways[f.index]!;
    if (d.barred) continue; // bars are not a way out
    const mx = (f.a.x + f.b.x) / 2, mz = (f.a.z + f.b.z) / 2;
    const color: MarkerColor = d.id === def.lift.doorwayId ? 'white' : relayRooms.has(d.a) || relayRooms.has(d.b) ? 'amber' : 'green';
    const relayRoom = color === 'amber' ? (relayRooms.has(d.a) ? d.a : d.b) : null;
    for (const side of [0, 1] as const) {
      const roomId = side === 0 ? d.a : d.b;
      const s = side === 0 ? -1 : 1; // frame normal points a -> b: room a's face is on the -n side
      const nx = f.normal.x * s, nz = f.normal.z * s;
      const room = def.rooms[level.roomIndex[roomId]!]!;
      // on the lintel face, just above the frame's header (header top = height + 0.12)
      const y = Math.min(f.height + 0.22, room.ceiling - 0.1);
      out.push({ doorwayId: d.id, index: f.index, roomId, x: mx + nx * 0.02, y, z: mz + nz * 0.02, nx, nz, color, dead: false, flicker: null, relayRoom });
    }
  }
  // a fifth dead, four flickering: chosen by a stable hash of doorway + side, never the lift's or a relay room's
  const key = (m: MarkerDef): number => hashStr(`${m.doorwayId}:${m.roomId}:egress`);
  const cand = out.filter((m) => m.color === 'green').sort((a, b) => key(a) - key(b));
  const nDead = Math.round(out.length / 5);
  cand.slice(0, nDead).forEach((m) => { m.dead = true; });
  cand.slice(nDead, nDead + 4).forEach((m) => { const h = key(m); m.flicker = { period: 2.6 + ((h >>> 8) % 1000) / 1000 * 1.8, phase: (h % 997) / 997 }; });
  return out;
}

/** Brightness 0..1 of a marker at time t (sim time). Flicker: a soft dip, fundamental <= 0.4 Hz, ramps >= 0.3 s. */
export function markerLevel(m: MarkerDef, t: number): number {
  if (m.dead) return 0;
  if (!m.flicker) return 1;
  const ph = (((t / m.flicker.period + m.flicker.phase) % 1) + 1) % 1;
  const dip = smoothstep(0.0, 0.12, ph) * (1 - smoothstep(0.32, 0.46, ph));
  return 1 - 0.82 * dip;
}

const HEX: Record<MarkerColor, number> = { green: 0x30ff6a, amber: 0xffa424, white: 0xdfe9ff };
/** a relay room whose relay is thrown: steady pale green-white ("done") */
const DONE_HEX = 0xc8ffd8;
const DONE_GAIN = 1.5;
/** HDR core intensity per colour (white reads brighter to the eye: kept a little lower) */
const GAIN: Record<MarkerColor, number> = { green: 2.0, amber: 2.6, white: 1.6 };

const VS = /* glsl */ `
attribute vec3 aCenter; attribute vec2 aNormal; attribute vec3 aColor; attribute float aLevel; attribute float aDouble;
uniform float uPxPerTan;
varying vec2 vLocal; varying vec2 vCore; varying float vHalo; varying vec3 vCol; varying float vDouble;
void main() {
  vec4 cv = viewMatrix * vec4(aCenter, 1.0);
  float d = -cv.z;
  vec2 toCam = cameraPosition.xz - aCenter.xz;
  float face = smoothstep(-0.03, 0.1, dot(toCam / max(length(toCam), 1e-4), aNormal));
  if (aLevel * face <= 0.002 || d < 0.1) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vCol = vec3(0.0); return; }
  float px = d * uPxPerTan;                                  // metres per pixel at this distance
  // a 10 x 2.4 cm bar, never under ~4 x 2 px; relay rooms: two bars side by side with a dark gap as wide as a bar
  // (60 x 6 cm overall), never under ~30 x 6 px, so the pair still reads as TWO at 20-25 m (the old 20 px pair
  // with a 3 px soft gap merged into one bar beyond 15 m)
  vec2 core = aDouble > 0.5 ? max(vec2(0.3, 0.03), vec2(15.0, 3.0) * px) : max(vec2(0.05, 0.012), vec2(2.0, 1.1) * px);
  float area = aDouble > 0.5 ? (0.3 * 0.03) / (core.x * core.y) : (0.05 * 0.012) / (core.x * core.y);
  // the pair's halo hugs each bar (FS) and stays small, or it would fill the gap
  float halo = aDouble > 0.5 ? max(0.06, 2.0 * px) : max(0.09, 5.0 * px);
  vDouble = aDouble;
  vec2 ext = core + halo;
  // every corner at the centre's depth, nudged toward the eye: the halo is never cut by its own wall,
  // while walls and doors in front still hide the whole marker
  vec3 cn = cv.xyz * ((d - 0.05) / d);
  // seen at a grazing angle down a corridor, a billboard inflated to its minimum on-screen size reaches back INTO
  // its own wall and half of it is hidden (that is what turned the relay pair into one bar beyond ~15 m): slide it
  // sideways on screen, off the wall, by up to its half-width the more grazing the view is
  vec3 nvw = mat3(viewMatrix) * vec3(aNormal.x, 0.0, aNormal.y);
  float graze = 1.0 - smoothstep(0.15, 0.5, dot(toCam / max(length(toCam), 1e-4), aNormal));
  vec2 shift = vec2((nvw.x >= 0.0 ? 1.0 : -1.0) * ext.x * graze, 0.0);
  gl_Position = projectionMatrix * vec4(cn.xy + shift + position.xy * ext, cn.z, 1.0);
  vLocal = position.xy * ext; vCore = core; vHalo = halo;
  vCol = aColor * aLevel * face * clamp(pow(area, 0.45), 0.3, 1.0);
}`;
const FS = /* glsl */ `
varying vec2 vLocal; varying vec2 vCore; varying float vHalo; varying vec3 vCol; varying float vDouble;
uniform float uHalo;
void main() {
  vec2 q = abs(vLocal) / vCore;
  float core = 1.0 - smoothstep(0.55, 1.0, max(q.x, q.y));
  vec2 dq = abs(vLocal) - vCore;
  if (vDouble > 0.5) {
    // the double bar: two bars, each 34 % of the width, centred at +-0.66; the middle 32 % is dark
    vec2 bl = vec2(abs(abs(vLocal.x) - 0.66 * vCore.x), abs(vLocal.y));
    vec2 bh = vec2(0.34 * vCore.x, vCore.y);
    vec2 qb = bl / bh;
    core = 1.0 - smoothstep(0.7, 1.0, max(qb.x, qb.y));
    dq = bl - bh;
  }
  float r = length(max(dq, 0.0)) / vHalo;
  float halo = exp(-r * r * 5.0) * (1.0 - smoothstep(0.8, 1.0, r));
  gl_FragColor = vec4(vCol * (core + halo * uHalo), 1.0);
}`;

export class EgressMarkers {
  readonly defs: MarkerDef[];
  readonly mesh: THREE.Mesh;
  private readonly level: THREE.InstancedBufferAttribute;
  private readonly color: THREE.InstancedBufferAttribute;
  private readonly base: Float32Array;
  private readonly mat: THREE.ShaderMaterial;
  /** markers currently lit and in a drawn room (for the dark-frame reflection pass) */
  litCount = 0;

  constructor(levelData: Level, selfLitLayer: number) {
    this.defs = markerDefs(levelData);
    const n = this.defs.length;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const c = new Float32Array(n * 3), nm = new Float32Array(n * 2), col = new Float32Array(n * 3), dbl = new Float32Array(n);
    const tmp = new THREE.Color();
    this.defs.forEach((m, i) => {
      c.set([m.x, m.y, m.z], i * 3); nm.set([m.nx, m.nz], i * 2);
      tmp.setHex(HEX[m.color]).multiplyScalar(GAIN[m.color]);
      col.set([tmp.r, tmp.g, tmp.b], i * 3);
      dbl[i] = m.relayRoom ? 1 : 0;
    });
    this.base = col.slice();
    g.setAttribute('aCenter', new THREE.InstancedBufferAttribute(c, 3));
    g.setAttribute('aNormal', new THREE.InstancedBufferAttribute(nm, 2));
    this.color = new THREE.InstancedBufferAttribute(col, 3);
    this.color.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aColor', this.color);
    g.setAttribute('aDouble', new THREE.InstancedBufferAttribute(dbl, 1));
    this.level = new THREE.InstancedBufferAttribute(new Float32Array(n), 1);
    this.level.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aLevel', this.level);
    g.instanceCount = n;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VS, fragmentShader: FS,
      uniforms: { uPxPerTan: { value: 0.002 }, uHalo: { value: 0.1 } },
      blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true, transparent: true, toneMapped: false,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.name = 'egress-markers';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.mesh.castShadow = false; this.mesh.receiveShadow = false;
    this.mesh.layers.set(0);
    this.mesh.layers.enable(selfLitLayer);
  }

  /**
   * per frame: flicker, and only markers in rooms that are being drawn (so nothing shows through culled walls).
   * `relayDone(roomId)`: that relay room's relay is thrown (its markers turn steady pale green-white).
   */
  update(t: number, visible: (roomId: string) => boolean, cam: THREE.Vector3, fov: number, targetHeight: number, relayDone: (roomId: string) => boolean = () => false): void {
    const a = this.level.array as Float32Array;
    const col = this.color.array as Float32Array;
    let lit = 0, colChanged = false;
    const doneCol = new THREE.Color(DONE_HEX).multiplyScalar(DONE_GAIN);
    this.defs.forEach((m, i) => {
      const dist = Math.hypot(m.x - cam.x, m.z - cam.z);
      let lv = markerLevel(m, t);
      if (m.relayRoom) {
        const done = relayDone(m.relayRoom);
        if (!done) lv *= relayPulse(t);
        const r = done ? doneCol.r : this.base[i * 3]!, gg = done ? doneCol.g : this.base[i * 3 + 1]!, b = done ? doneCol.b : this.base[i * 3 + 2]!;
        if (col[i * 3] !== r || col[i * 3 + 1] !== gg || col[i * 3 + 2] !== b) { col[i * 3] = r; col[i * 3 + 1] = gg; col[i * 3 + 2] = b; colChanged = true; }
      }
      const v = visible(m.roomId) ? lv * (1 - smoothstep(40, 46, dist)) : 0;
      a[i] = v;
      if (v > 0.01) lit++;
    });
    this.litCount = lit;
    this.level.needsUpdate = true;
    if (colChanged) this.color.needsUpdate = true;
    this.mat.uniforms.uPxPerTan!.value = (2 * Math.tan((fov * Math.PI) / 360)) / Math.max(1, targetHeight);
  }

  dispose(): void { this.mesh.geometry.dispose(); this.mat.dispose(); }
}
