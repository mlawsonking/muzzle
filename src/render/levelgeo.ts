/**
 * Builds the station from Level data: walls, lintels, door frames, doors, floors, ceilings with
 * pipes / ducts / cable trays / dead light fittings, props by kind, relays, the lift, LEDs,
 * signage and the few traces of what happened here. Geometry is merged per room per material so a
 * room costs a handful of draw calls; rooms are culled by distance from the camera.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { vmath, type DoorFrame, type Level, type PropDef, type Rect, type RoomDef, type World } from '../sim';
import { injectAdapt, injectRetro, type MatKey, type MatLib } from './materials';
import { addGrille } from './grilles';
import * as S from './signs';
import { doorAt, hashStr, rng, smoothstep } from './util';

/** self-lit beads and halos are also on this layer: the dark-frame floor reflection renders only them */
export const SELF_LIT_LAYER = 2;
const WALL_UV = 3; // metres per texture repeat on walls/floors
const PIT = 1.4;   // depth of the wedge pit under the anechoic chamber's catwalk

type Rand = () => number;

/** Strip a geometry down to position/normal/uv, non-indexed, for merging. */
function prep(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const n = g.index ? g.toNonIndexed() : g;
  for (const k of Object.keys(n.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'uv') n.deleteAttribute(k);
  n.clearGroups();
  if (n !== g) g.dispose();
  return n;
}

/** Box with UVs scaled to world metres (uvScale) or 0..1 per face (uvScale = 0). */
function boxGeo(sx: number, sy: number, sz: number, uvScale: number, uvOff = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(sx, sy, sz);
  if (uvScale > 0) {
    const uv = g.attributes.uv as THREE.BufferAttribute;
    const dims = [[sz, sy], [sz, sy], [sx, sz], [sx, sz], [sx, sy], [sx, sy]];
    for (let f = 0; f < 6; f++) for (let k = 0; k < 4; k++) {
      const i = f * 4 + k;
      uv.setXY(i, uv.getX(i) * dims[f]![0]! / uvScale + uvOff, uv.getY(i) * dims[f]![1]! / uvScale + uvOff * 0.37);
    }
  }
  return g;
}
function cylGeo(r: number, h: number, seg: number, uvScale: number, rTop = r, open = false): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(rTop, r, h, seg, 1, open);
  if (uvScale > 0) {
    const uv = g.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * (2 * Math.PI * r) / uvScale, uv.getY(i) * h / uvScale);
  }
  return g;
}
const M4 = new THREE.Matrix4(), Q = new THREE.Quaternion(), E = new THREE.Euler(), V = new THREE.Vector3(), SC = new THREE.Vector3(1, 1, 1);
function place(g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  Q.setFromEuler(E.set(rx, ry, rz, 'YXZ'));
  M4.compose(V.set(x, y, z), Q, SC);
  g.applyMatrix4(M4);
  return g;
}

/** Vertical wall quad a->b, y0..y1, facing n; UVs continuous in world space. */
function wallQuad(ax: number, az: number, bx: number, bz: number, y0: number, y1: number, nx: number, nz: number, uvScale = WALL_UV): THREE.BufferGeometry {
  const rx = nz, rz = -nx; // "right" when looking at the wall
  const ua = (ax * rx + az * rz) / uvScale, ub = (bx * rx + bz * rz) / uvScale;
  // order so that the triangle winding faces n
  const flip = ub < ua;
  const P = flip ? [[bx, bz, ub], [ax, az, ua]] : [[ax, az, ua], [bx, bz, ub]];
  const [p0, p1] = P as [[number, number, number], [number, number, number]];
  const pos = [p0[0], y0, p0[1], p1[0], y0, p1[1], p1[0], y1, p1[1], p0[0], y0, p0[1], p1[0], y1, p1[1], p0[0], y1, p0[1]];
  const uv = [p0[2], y0 / uvScale, p1[2], y0 / uvScale, p1[2], y1 / uvScale, p0[2], y0 / uvScale, p1[2], y1 / uvScale, p0[2], y1 / uvScale];
  const nor: number[] = [];
  for (let i = 0; i < 6; i++) nor.push(nx, 0, nz);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}
/** Horizontal rect at y facing up (or down). */
function flatQuad(r: Rect, y: number, up: boolean, uvScale = WALL_UV): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(r.x1 - r.x0, r.z1 - r.z0);
  g.rotateX(up ? -Math.PI / 2 : Math.PI / 2);
  g.translate((r.x0 + r.x1) / 2, y, (r.z0 + r.z1) / 2);
  const p = g.attributes.position as THREE.BufferAttribute, uv = g.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / uvScale, -p.getZ(i) / uvScale);
  return g;
}

class Buckets {
  private readonly m = new Map<MatKey, THREE.BufferGeometry[]>();
  /** room surfaces (walls, floors, ceilings, frames) get the dark-adaptation variant of their material */
  constructor(private readonly adapted = false) {}
  add(k: MatKey, g: THREE.BufferGeometry): void { let a = this.m.get(k); if (!a) this.m.set(k, (a = [])); a.push(prep(g)); }
  build(lib: MatLib, out: THREE.Group, disposables: { dispose(): void }[], tag?: (m: THREE.Mesh, k: MatKey) => void): void {
    for (const [k, gs] of this.m) {
      const g = mergeGeometries(gs, false);
      for (const x of gs) x.dispose();
      if (!g) continue;
      g.computeBoundingSphere();
      disposables.push(g);
      const mesh = new THREE.Mesh(g, this.adapted ? lib.getAdapted(k) : lib.get(k));
      mesh.castShadow = true; mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      tag?.(mesh, k);
      out.add(mesh);
    }
    this.m.clear();
  }
}

export interface RoomView { id: string; rect: Rect; group: THREE.Group; ceiling: number; kind: RoomDef['kind'] }
export interface RelayPanelView { id: string; roomId: string; contact: THREE.Vector3; normal: THREE.Vector3 }
export interface LedView { roomId: string; pos: THREE.Vector3; color: THREE.Color; period: number; bead: THREE.MeshBasicMaterial; halo: THREE.Sprite; phase: number; level: number }
export interface LevelView {
  root: THREE.Group;
  rooms: RoomView[];
  /** extra self-lit points (relay lamps, lift panel) for the LED light pool */
  leds: LedView[];
  /** meshes lying on y = 0 (hidden in the reflection pass) */
  floorMeshes: THREE.Object3D[];
  /** door frames + leaves, one group per doorway (visible if either room is) */
  doorGroups: { a: string; b: string; index: number; group: THREE.Group }[];
  /** relay panels: the lever's contact point (where the arc jumps) and the panel's outward normal (into the room) */
  relays: RelayPanelView[];
  update(world: World, time: number): void;
  dispose(): void;
}

const LED_HEX = { red: 0xff2414, green: 0x2cff5a, amber: 0xffa018, blue: 0x2f7dff } as const;

function roomWallMat(r: RoomDef): MatKey {
  switch (r.kind) {
    case 'corridor': return r.id === 'lower_corridor' ? 'concreteDark' : 'panelCorridor';
    case 'lobby': return 'panelCorridor';
    case 'office': case 'control': case 'dormitory': case 'server': return 'panelOffice';
    case 'lab': case 'medical': case 'galley': case 'mess': case 'closet': case 'lockers': return r.kind === 'medical' || r.kind === 'lab' ? 'tileMint' : 'tile';
    case 'lift': return 'panelLift';
    case 'anechoic': return 'foam';
    case 'stairwell': case 'flooded': return 'concreteDark';
    default: return 'concrete';
  }
}
function roomFloorMat(r: RoomDef): MatKey {
  switch (r.acoustics.floor) {
    case 'tile': return r.kind === 'lab' || r.kind === 'medical' ? 'floorTileLab' : 'floorTile';
    case 'grate': return r.kind === 'anechoic' ? 'grateOpen' : 'grate';
    case 'water': return 'floorWet';
    default: return r.kind === 'utility' || r.kind === 'corridor' || r.kind === 'stairwell' || r.kind === 'storage' ? 'floorWet' : 'floorConcrete';
  }
}
function roomCeilMat(r: RoomDef): MatKey {
  if (r.kind === 'anechoic') return 'foam';
  if (r.kind === 'office' || r.kind === 'control' || r.kind === 'medical' || r.kind === 'lab' || r.kind === 'mess' || r.kind === 'dormitory') return 'ceilTiles';
  return 'ceilConcrete';
}

/** Room code for door plates: S3-NN in level order. */
const roomCode = (level: Level, id: string): string => `S3-${String((level.roomIndex[id] ?? 0) + 1).padStart(2, '0')}`;

export function buildLevel(level: Level, lib: MatLib, quality: 'low' | 'medium' | 'high', haloTex: THREE.Texture): LevelView {
  const root = new THREE.Group();
  root.name = 'level';
  const disposables: { dispose(): void }[] = [];
  const rooms: RoomView[] = [];
  const roomGroups = new Map<string, THREE.Group>();
  const floorMeshes: THREE.Object3D[] = [];
  const atlas = new S.DecalAtlas(quality === 'low' ? 1024 : 2048);
  const decalsByRoom = new Map<string, S.DecalBatch>();
  const decals = (roomId: string): S.DecalBatch => { let d = decalsByRoom.get(roomId); if (!d) decalsByRoom.set(roomId, (d = new S.DecalBatch())); return d; };
  const def = level.def;
  const detail = quality === 'low' ? 0.5 : 1;

  for (const r of def.rooms) {
    const g = new THREE.Group(); g.name = 'room:' + r.id;
    root.add(g); roomGroups.set(r.id, g);
    rooms.push({ id: r.id, rect: r.rect, group: g, ceiling: r.ceiling, kind: r.kind });
  }
  const buckets = new Map<string, Buckets>();
  const B = (roomId: string): Buckets => { let b = buckets.get(roomId); if (!b) buckets.set(roomId, (b = new Buckets())); return b; };
  /** room surfaces: the only things the dark-adapted eye can separate from black */
  const sbuckets = new Map<string, Buckets>();
  const SB = (roomId: string): Buckets => { let b = sbuckets.get(roomId); if (!b) sbuckets.set(roomId, (b = new Buckets(true))); return b; };

  // ------------------------------------------------------------------ walls, lintels, skirting
  for (const w of level.walls) {
    const room = def.rooms[level.roomIndex[w.roomId]!]!;
    const mat = roomWallMat(room);
    const b = B(w.roomId);
    const y0 = room.kind === 'anechoic' ? -PIT : room.kind === 'flooded' ? -0.3 : 0;
    SB(w.roomId).add(mat, wallQuad(w.a.x, w.a.z, w.b.x, w.b.z, y0, w.height, w.normal.x, w.normal.z));
    const len = Math.hypot(w.b.x - w.a.x, w.b.z - w.a.z);
    if (room.kind !== 'anechoic' && room.kind !== 'flooded' && len > 0.05) {
      const cx = (w.a.x + w.b.x) / 2 + w.normal.x * 0.012, cz = (w.a.z + w.b.z) / 2 + w.normal.z * 0.012;
      const along = Math.abs(w.a.x - w.b.x) > 1e-6;
      b.add('metalDark', place(boxGeo(along ? len : 0.025, 0.14, along ? 0.025 : len, 1), cx, 0.07, cz));
    }
  }
  // anechoic pit walls under the doorways (wall segments skip doorway gaps)
  for (const room of def.rooms) if (room.kind === 'anechoic') {
    const r = room.rect;
    for (const [ax, az, bx, bz, nx, nz] of [[r.x0, r.z0, r.x1, r.z0, 0, 1], [r.x0, r.z1, r.x1, r.z1, 0, -1], [r.x0, r.z0, r.x0, r.z1, 1, 0], [r.x1, r.z0, r.x1, r.z1, -1, 0]] as const)
      SB(room.id).add('foam', wallQuad(ax, az, bx, bz, -PIT, 0, nx, nz));
  }
  for (const l of level.lintels) {
    const room = def.rooms[level.roomIndex[l.roomId]!]!;
    SB(l.roomId).add(roomWallMat(room), wallQuad(l.a.x, l.a.z, l.b.x, l.b.z, l.bottom, l.top, l.normal.x, l.normal.z));
  }

  // ------------------------------------------------------------------ floors and ceilings
  for (const f of level.floors) {
    const room = def.rooms[level.roomIndex[f.roomId]!]!;
    if (f.material === 'water') continue; // water.ts owns the flooded hall's surface
    const k = roomFloorMat(room);
    const fb = new Buckets(true);
    fb.add(k, flatQuad(f.rect, f.y, true));
    fb.build(lib, roomGroups.get(f.roomId)!, disposables, (m) => { m.castShadow = false; m.userData.floor = true; floorMeshes.push(m); });
    if (room.kind === 'anechoic') SB(room.id).add('foam', flatQuad(f.rect, -PIT, true));
  }
  for (const c of level.ceilings) {
    const room = def.rooms[level.roomIndex[c.roomId]!]!;
    SB(c.roomId).add(roomCeilMat(room), flatQuad(c.rect, c.y, false));
  }

  // ------------------------------------------------------------------ door frames
  const doorGroups: { a: string; b: string; index: number; group: THREE.Group }[] = [];
  const doorObjs: { frame: DoorFrame; pivots: THREE.Object3D[]; kind: 'swing' | 'slide'; base: number[]; sign: number; width: number }[] = [];
  const doorGeoCache = new Map<string, { panel: THREE.BufferGeometry; glass: THREE.BufferGeometry | null; trim: THREE.BufferGeometry }>();
  for (const f of level.doorFrames) {
    const d = def.doorways[f.index]!;
    const heavy = !!d.door?.heavy;
    const isLift = d.id === def.lift.doorwayId;
    const w = Math.hypot(f.b.x - f.a.x, f.b.z - f.a.z);
    const ux = (f.b.x - f.a.x) / w, uz = (f.b.z - f.a.z) / w;
    const yaw = Math.atan2(-uz, ux); // local +x along the opening
    // relay rooms are marked at every entrance: hazard-striped frames (plus a glyph, see buildSigns)
    const relayDoor = def.relays.some((r) => r.roomId === d.a || r.roomId === d.b);
    const frameMat: MatKey = relayDoor ? 'hazardRetro' : heavy || isLift ? 'hazard' : 'metalDark';
    const depth = 0.24, jw = 0.1;
    const fb = new Buckets(true);
    const dg = new THREE.Group(); dg.name = 'door:' + d.id;
    root.add(dg);
    doorGroups.push({ a: d.a, b: d.b, index: f.index, group: dg });
    for (const [px, pz] of [[f.a.x, f.a.z], [f.b.x, f.b.z]] as const)
      fb.add(frameMat, place(boxGeo(jw, f.height, depth, 0), px, f.height / 2, pz, 0, yaw));
    fb.add(frameMat, place(boxGeo(w + jw, 0.12, depth, 0), (f.a.x + f.b.x) / 2, f.height + 0.06, (f.a.z + f.b.z) / 2, 0, yaw));
    // threshold plate
    fb.add(frameMat, place(boxGeo(w, 0.012, depth, 1), (f.a.x + f.b.x) / 2, 0.006, (f.a.z + f.b.z) / 2, 0, yaw));
    if (f.barred) addGrille(f, (k, g) => fb.add(k, g));
    fb.build(lib, dg, disposables);
    if (!f.hasDoor) continue;
    const key = `${heavy ? 'h' : 'n'}${isLift ? 'L' : ''}${w.toFixed(2)}`;
    const dw = isLift ? w / 2 - 0.02 : w - jw - 0.02, dh = f.height - 0.03, th = heavy ? 0.09 : 0.05;
    if (!doorGeoCache.has(key)) {
      const parts: THREE.BufferGeometry[] = [], trim: THREE.BufferGeometry[] = [];
      parts.push(place(boxGeo(dw, dh, th, 0), dw / 2, dh / 2, 0));
      let glass: THREE.BufferGeometry | null = null;
      if (!heavy && !isLift) {
        glass = place(boxGeo(0.18, 0.5, th + 0.006, 0), dw * 0.5, 1.55, 0);
        trim.push(place(boxGeo(0.12, 0.03, th + 0.06, 1), dw - 0.12, 1.0, 0)); // handle
        trim.push(place(boxGeo(dw - 0.04, 0.22, th + 0.008, 1), dw / 2, 0.13, 0)); // kick plate
      } else {
        for (const y of [0.35, 1.05, 1.75]) trim.push(place(boxGeo(dw - 0.06, 0.08, th + 0.04, 1), dw / 2, y, 0)); // ribs
        if (!isLift) {
          trim.push(place(cylGeo(0.012, 0.36, 8, 1), dw - 0.16, 1.05, th / 2 + 0.06, Math.PI / 2, 0, 0));
          trim.push(place(boxGeo(0.06, 0.4, 0.04, 1), dw - 0.16, 1.05, th / 2 + 0.03));
        }
      }
      doorGeoCache.set(key, { panel: mergeGeometries(parts.map(prep))!, glass: glass ? prep(glass) : null, trim: mergeGeometries(trim.map(prep))! });
    }
    const gset = doorGeoCache.get(key)!;
    const doorMat = lib.getAdapted(isLift ? 'panelLift' : heavy ? 'metalGreen' : (hashStr(d.id) % 3 === 0 ? 'metalBlue' : 'metalGrey'));
    const mkLeaf = (): THREE.Group => {
      const leaf = new THREE.Group();
      const p = new THREE.Mesh(gset.panel, isLift ? lib.getAdapted('steel') : doorMat); p.castShadow = p.receiveShadow = true; leaf.add(p);
      const t = new THREE.Mesh(gset.trim, lib.getAdapted(isLift ? 'hazard' : 'steel')); t.castShadow = t.receiveShadow = true; leaf.add(t);
      if (gset.glass) { const gl = new THREE.Mesh(gset.glass, lib.getAdapted('glass')); leaf.add(gl); }
      return leaf;
    };
    if (isLift) {
      const leaves = [mkLeaf(), mkLeaf()];
      const base: number[] = [];
      leaves.forEach((leaf, i) => {
        const pivot = new THREE.Group();
        pivot.position.set(i === 0 ? f.a.x : f.b.x, 0, i === 0 ? f.a.z : f.b.z);
        pivot.rotation.y = yaw + (i === 0 ? 0 : Math.PI);
        leaf.position.z = 0.02;
        pivot.add(leaf);
        dg.add(pivot);
        base.push(0);
      });
      doorObjs.push({ frame: f, pivots: leaves, kind: 'slide', base, sign: 1, width: w });
    } else {
      const pivot = new THREE.Group();
      pivot.position.set(f.a.x + ux * jw / 2, 0, f.a.z + uz * jw / 2);
      pivot.rotation.y = yaw;
      const swingDir = ux * f.normal.z - uz * f.normal.x;
      pivot.add(mkLeaf());
      dg.add(pivot);
      doorObjs.push({ frame: f, pivots: [pivot], kind: 'swing', base: [yaw], sign: swingDir > 0 ? -1 : 1, width: w });
    }
  }
  for (const g of doorGeoCache.values()) { disposables.push(g.panel, g.trim); if (g.glass) disposables.push(g.glass); }

  // ------------------------------------------------------------------ ceiling + wall clutter
  for (const room of def.rooms) {
    const rand = rng(hashStr(room.id));
    if (room.kind === 'anechoic' || room.kind === 'lift') continue;
    ceilingClutter(room, B(room.id), rand, detail);
  }
  for (const w of level.walls) {
    const room = def.rooms[level.roomIndex[w.roomId]!]!;
    if (room.kind === 'anechoic' || room.kind === 'lift') continue;
    const len = Math.hypot(w.b.x - w.a.x, w.b.z - w.a.z);
    const rand = rng(hashStr(w.roomId) + w.id * 7);
    // keep the floor-plan boards clear
    const nearBoard = BOARD_SPOTS.some((b) => b.roomId === w.roomId && Math.abs((w.a.x + w.b.x) / 2 - b.x) < (Math.abs(w.a.x - w.b.x) / 2 + 1.5) && Math.abs((w.a.z + w.b.z) / 2 - b.z) < (Math.abs(w.a.z - w.b.z) / 2 + 1.5));
    if (len > 3 && !nearBoard && rand() < 0.45 * detail) {
      const t = 0.15 + rand() * 0.7;
      const x = w.a.x + (w.b.x - w.a.x) * t + w.normal.x * 0.05, z = w.a.z + (w.b.z - w.a.z) * t + w.normal.z * 0.05;
      const yaw = Math.atan2(w.normal.x, w.normal.z);
      const b = B(w.roomId);
      const top = w.height, boxY = 1.3 + rand() * 0.3;
      b.add('steel', place(cylGeo(0.018, top - boxY, 6, 1), x, (top + boxY) / 2, z));
      b.add('metalGrey', place(boxGeo(0.26, 0.32, 0.1, 0.5), x, boxY, z + 0, 0, yaw));
      if (rand() < 0.5) b.add('steel', place(cylGeo(0.012, top - 0.3, 6, 1), x + (w.normal.z !== 0 ? 0.12 : 0), (top - 0.3) / 2 + 0.3, z + (w.normal.x !== 0 ? 0.12 : 0)));
    }
  }

  // ------------------------------------------------------------------ set dressing for the big halls
  for (const room of def.rooms) {
    const r = room.rect, b = B(room.id), rand = rng(hashStr(room.id) + 99);
    if (room.kind === 'machine-hall') {
      // a maintenance catwalk along the north wall, 3.2 m up, with railing and brackets
      const y = 3.2, z0 = r.z0, depth = 1.1, x0 = r.x0 + 0.6, x1 = r.x1 - 0.6;
      b.add('grate', place(boxGeo(x1 - x0, 0.05, depth, 1.5), (x0 + x1) / 2, y, z0 + depth / 2));
      for (let x = x0; x <= x1 + 1e-6; x += 1.5) {
        b.add('steel', place(boxGeo(0.04, 1.05, 0.04, 1), x, y + 0.55, z0 + depth));
        b.add('metalDark', place(boxGeo(0.06, 0.06, depth * 1.35, 1), x, y - 0.4, z0 + depth * 0.62, -0.62, 0, 0));
      }
      for (const yy of [0.55, 1.05]) b.add('steel', place(cylGeo(0.02, x1 - x0, 6, 1), (x0 + x1) / 2, y + yy, z0 + depth, 0, 0, Math.PI / 2));
      b.add('metalDark', place(boxGeo(x1 - x0, 0.12, 0.04, 1), (x0 + x1) / 2, y - 0.03, z0 + depth));
      // hanging chains with hooks: still, waiting
      for (let k = 0; k < 7; k++) {
        const x = r.x0 + 2 + rand() * (r.x1 - r.x0 - 4), z = r.z0 + 2.5 + rand() * (r.z1 - r.z0 - 4);
        const len = 1.2 + rand() * 2.6;
        for (let i = 0; i < len / 0.09; i++) b.add('steel', place(new THREE.TorusGeometry(0.035, 0.009, 3, 6), x, room.ceiling - 0.35 - i * 0.09, z, 0, (i % 2) * Math.PI / 2, 0));
        b.add('metalDark', place(new THREE.TorusGeometry(0.09, 0.022, 6, 12, Math.PI * 1.4), x, room.ceiling - 0.35 - len - 0.1, z, 0, rand() * 3, Math.PI / 2));
      }
    }
    if (room.kind === 'flooded') {
      // big pipes along the walls, half drowned
      b.add('tank', place(cylGeo(0.32, r.x1 - r.x0 - 0.8, 16, 2), (r.x0 + r.x1) / 2, 0.15, r.z1 - 0.55, 0, 0, Math.PI / 2));
      b.add('metalGreen', place(cylGeo(0.18, r.z1 - r.z0 - 0.8, 12, 2), r.x1 - 0.4, 0.6, (r.z0 + r.z1) / 2, Math.PI / 2, 0, 0));
      for (let x = r.x0 + 1.5; x < r.x1 - 1; x += 3) b.add('metalDark', place(boxGeo(0.12, 0.9, 0.7, 1), x, 0.2, r.z1 - 0.45));
    }
  }

  // ------------------------------------------------------------------ props
  for (const p of def.props) buildProp(p, def.rooms[level.roomIndex[p.roomId]!]!, B(p.roomId), rng(hashStr(p.id)));

  // ------------------------------------------------------------------ anechoic chamber: wedges everywhere
  const wedgeMeshes: THREE.InstancedMesh[] = [];
  for (const room of def.rooms) if (room.kind === 'anechoic') {
    const im = buildWedges(level, room, lib, detail);
    roomGroups.get(room.id)!.add(im);
    wedgeMeshes.push(im);
    disposables.push(im.geometry);
    // a test stand chair, tipped over, facing the corner
    const b = B(room.id);
    const cx = 31.6, cz = 41.2;
    b.add('metalDark', place(boxGeo(0.45, 0.04, 0.45, 1), cx, 0.25, cz, 0, 0.6, Math.PI / 2 - 0.1));
    b.add('metalDark', place(boxGeo(0.45, 0.45, 0.04, 1), cx - 0.25, 0.25, cz - 0.15, 0, 0.6, Math.PI / 2 - 0.1));
    b.add('steel', place(cylGeo(0.012, 1.6, 6, 1), 29.4, 0.8, 39.2));
    b.add('steel', place(cylGeo(0.2, 0.02, 12, 1), 29.4, 0.01, 39.2));
    b.add('metalDark', place(cylGeo(0.03, 0.14, 8, 1), 29.4, 1.62, 39.2 + 0.05, Math.PI / 2.4, 0, 0));
    // a cable snaking across the catwalk
    for (let k = 0; k < 14; k++) b.add('rubber', place(cylGeo(0.012, 0.5, 5, 1), 29.4 + k * 0.17, 0.014, 39.3 + Math.sin(k * 0.8) * 0.25 + k * 0.08, Math.PI / 2, Math.sin(k) * 0.6 + 1.2, 0));
  }

  // ------------------------------------------------------------------ lift car interior + call panel
  {
    const car = def.rooms[level.roomIndex[def.lift.carRoomId]!]!;
    const b = B(car.id);
    const r = car.rect;
    b.add('steel', place(boxGeo(0.04, 0.04, r.z1 - r.z0 - 0.3, 1), r.x0 + 0.08, 1.0, (r.z0 + r.z1) / 2));
    b.add('metalDark', place(boxGeo(r.x1 - r.x0, 0.1, r.z1 - r.z0, 1), (r.x0 + r.x1) / 2, car.ceiling - 0.05, (r.z0 + r.z1) / 2));
    const lp = def.lift.panelPos;
    const lb = B(def.lift.lobbyRoomId);
    lb.add('metalDark', place(boxGeo(0.06, 0.5, 0.3, 0), 3.03, 1.3, lp.z));
    lb.add('steel', place(cylGeo(0.035, 0.03, 12, 1), 3.075, 1.25, lp.z, 0, 0, Math.PI / 2));
  }

  // ------------------------------------------------------------------ relays (animated parts kept separate)
  const doorGroupsPending: { index: number; obj: THREE.Object3D }[] = [];
  const relayViews = new Map<string, { lever: THREE.Object3D; lamp: THREE.MeshBasicMaterial; halo: THREE.Sprite; led: LedView; row: THREE.MeshBasicMaterial[]; preArc: THREE.Sprite; spill: { mat: THREE.MeshBasicMaterial; index: number }[] }>();
  const relayPanels: RelayPanelView[] = [];
  const leds: LedView[] = [];
  const mkHalo = (color: THREE.Color, size: number): THREE.Sprite => {
    const m = new THREE.SpriteMaterial({ map: haloTex, color, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, toneMapped: false });
    disposables.push(m);
    const s = new THREE.Sprite(m); s.scale.setScalar(size); s.renderOrder = 5;
    return s;
  };
  const beadGeo = new THREE.SphereGeometry(0.012, 8, 6); disposables.push(beadGeo);
  for (const rd of def.relays) {
    const room = def.rooms[level.roomIndex[rd.roomId]!]!;
    const f = vmath.forwardOf(rd.facingYaw);
    const r = room.rect;
    const dist = f.x < -0.5 ? r.x1 - rd.pos.x : f.x > 0.5 ? rd.pos.x - r.x0 : f.z < -0.5 ? r.z1 - rd.pos.z : rd.pos.z - r.z0;
    const wx = rd.pos.x - f.x * dist, wz = rd.pos.z - f.z * dist;
    const b = B(rd.roomId);
    const yaw = rd.facingYaw + Math.PI; // box local +z faces the room
    const cx = wx + f.x * 0.11, cz = wz + f.z * 0.11;
    b.add('metalRed', place(boxGeo(0.55, 0.85, 0.22, 0), cx, 1.35, cz, 0, yaw));
    b.add('steel', place(boxGeo(0.5, 0.06, 0.05, 1), cx + f.x * 0.12, 1.6, cz + f.z * 0.12, 0, yaw));
    b.add('steel', place(cylGeo(0.05, 1.3, 8, 1), wx + f.x * 0.06, 2.2 + 0.65, wz + f.z * 0.06)); // conduit up
    // hazard plate behind
    b.add('hazard', place(boxGeo(0.8, 1.1, 0.01, 0), wx + f.x * 0.005, 1.35, wz + f.z * 0.005, 0, yaw));
    // lever
    const pivot = new THREE.Group();
    pivot.position.set(cx + f.x * 0.12, 1.25, cz + f.z * 0.12);
    pivot.rotation.order = 'YXZ';
    pivot.rotation.y = rd.facingYaw;
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.34, 8), lib.get('steel'));
    arm.geometry.translate(0, 0.17, 0); arm.castShadow = true;
    const knob = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 8), lib.get('rubber'));
    knob.position.y = 0.34; knob.castShadow = true;
    disposables.push(arm.geometry, knob.geometry);
    const leverArm = new THREE.Group(); leverArm.add(arm, knob);
    pivot.add(leverArm);
    roomGroups.get(rd.roomId)!.add(pivot);
    const lampMat = new THREE.MeshBasicMaterial({ color: 0xff2000, toneMapped: false }); disposables.push(lampMat);
    const lamp = new THREE.Mesh(beadGeo, lampMat); lamp.scale.setScalar(2.2);
    lamp.position.set(cx + f.x * 0.115 + f.z * 0.18, 1.68, cz + f.z * 0.115 - f.x * 0.18);
    roomGroups.get(rd.roomId)!.add(lamp);
    lamp.layers.enable(SELF_LIT_LAYER);
    const halo = mkHalo(new THREE.Color(0xff2000), 0.36); halo.position.copy(lamp.position).add(new THREE.Vector3(f.x * 0.02, 0, f.z * 0.02));
    roomGroups.get(rd.roomId)!.add(halo);
    halo.layers.enable(SELF_LIT_LAYER);
    const led: LedView = { roomId: rd.roomId, pos: lamp.position.clone().add(new THREE.Vector3(f.x * 0.1, 0, f.z * 0.1)), color: new THREE.Color(0xff2000), period: 0, bead: lampMat, halo, phase: 0, level: 1 };
    leds.push(led);
    // a row of five small status lamps under the main lamp: dark until the relay is thrown, then they come on
    // one after another (green), so the panel visibly reports "restored"
    const row: THREE.MeshBasicMaterial[] = [];
    const rx = f.z, rz = -f.x; // along the panel face (panel-right)
    for (let k = 0; k < 5; k++) {
      const m = new THREE.MeshBasicMaterial({ color: 0x050505, toneMapped: false }); disposables.push(m);
      const b2 = new THREE.Mesh(beadGeo, m); b2.scale.setScalar(1.25);
      const o = (k - 2) * 0.07 - 0.05;
      b2.position.set(cx + f.x * 0.115 + rx * o, 1.05, cz + f.z * 0.115 + rz * o);
      b2.layers.enable(SELF_LIT_LAYER);
      roomGroups.get(rd.roomId)!.add(b2);
      row.push(m);
    }
    b.add('metalDark', place(boxGeo(0.4, 0.06, 0.02, 0), cx + f.x * 0.11 - rx * 0.05, 1.05, cz + f.z * 0.11 - rz * 0.05, 0, yaw));
    // the contacts behind the lever: small blue pre-arcs while it is being pulled
    const contact = new THREE.Vector3(cx + f.x * 0.13, 1.25, cz + f.z * 0.13);
    const preArc = mkHalo(new THREE.Color(0), 0.09); preArc.position.copy(contact).addScaledVector(new THREE.Vector3(f.x, 0, f.z), 0.02);
    preArc.layers.enable(SELF_LIT_LAYER);
    roomGroups.get(rd.roomId)!.add(preArc);
    relayPanels.push({ id: rd.id, roomId: rd.roomId, contact, normal: new THREE.Vector3(f.x, 0, f.z) });
    // the blinking red lamp spills a faint red glow onto the floor at each threshold into this room (when the door is
    // open), so an open relay-room doorway reads from the corridor; gone once the relay is thrown
    const spill: { mat: THREE.MeshBasicMaterial; index: number }[] = [];
    for (const fr of level.doorFrames) {
      const dw = def.doorways[fr.index]!;
      if (dw.a !== rd.roomId && dw.b !== rd.roomId) continue;
      const sgn = dw.b === rd.roomId ? 1 : -1; // frame normal points a -> b
      const ox = fr.normal.x * sgn, oz = fr.normal.z * sgn;
      const wdt = Math.hypot(fr.b.x - fr.a.x, fr.b.z - fr.a.z);
      const m = new THREE.MeshBasicMaterial({ map: haloTex, color: 0x000000, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
      disposables.push(m);
      const gq = new THREE.PlaneGeometry(1, 1); gq.rotateX(-Math.PI / 2); disposables.push(gq);
      const q = new THREE.Mesh(gq, m);
      const along = Math.abs(fr.normal.x) > 0.5; // opening runs along z
      q.scale.set(along ? 2.2 : wdt + 1.2, 1, along ? wdt + 1.2 : 2.2);
      q.position.set((fr.a.x + fr.b.x) / 2 + ox * 0.35, 0.012, (fr.a.z + fr.b.z) / 2 + oz * 0.35);
      q.renderOrder = 4;
      doorGroupsPending.push({ index: fr.index, obj: q });
      spill.push({ mat: m, index: fr.index });
    }
    relayViews.set(rd.id, { lever: leverArm, lamp: lampMat, halo, led, row, preArc, spill });
  }
  for (const p of doorGroupsPending) doorGroups.find((d) => d.index === p.index)?.group.add(p.obj);
  // lift status lamp
  const liftLampMat = new THREE.MeshBasicMaterial({ color: 0x000000, toneMapped: false }); disposables.push(liftLampMat);
  const liftLamp = new THREE.Mesh(beadGeo, liftLampMat); liftLamp.scale.setScalar(1.8);
  liftLamp.position.set(3.065, 1.15, def.lift.panelPos.z);
  roomGroups.get(def.lift.lobbyRoomId)!.add(liftLamp);
  liftLamp.layers.enable(SELF_LIT_LAYER);
  const liftHalo = mkHalo(new THREE.Color(0), 0.16); liftHalo.position.set(3.08, 1.15, def.lift.panelPos.z);
  roomGroups.get(def.lift.lobbyRoomId)!.add(liftHalo);
  liftHalo.layers.enable(SELF_LIT_LAYER);
  const liftLed: LedView = { roomId: def.lift.lobbyRoomId, pos: new THREE.Vector3(3.2, 1.15, def.lift.panelPos.z), color: new THREE.Color(0), period: 0, bead: liftLampMat, halo: liftHalo, phase: 0, level: 0 };
  leds.push(liftLed);

  // ------------------------------------------------------------------ level LEDs
  for (const l of def.leds) {
    const room = def.rooms[level.roomIndex[l.roomId]!]!;
    const r = room.rect;
    // nearest wall to mount on
    const cands: [number, number, number][] = [[l.pos.x - r.x0, 1, 0], [r.x1 - l.pos.x, -1, 0], [l.pos.z - r.z0, 0, 1], [r.z1 - l.pos.z, 0, -1]];
    let best = cands[0]!;
    for (const c of cands) if (c[0] < best[0]) best = c;
    const nx = best[1], nz = best[2];
    const wx = l.pos.x - nx * best[0], wz = l.pos.z - nz * best[0];
    const b = B(l.roomId);
    b.add('metalDark', place(boxGeo(0.07, 0.05, 0.03, 0), wx + nx * 0.015, l.pos.y, wz + nz * 0.015, 0, Math.atan2(nx, nz)));
    const col = new THREE.Color(LED_HEX[l.color]);
    const bead = new THREE.MeshBasicMaterial({ color: col.clone().multiplyScalar(4), toneMapped: false }); disposables.push(bead);
    const m = new THREE.Mesh(beadGeo, bead);
    m.position.set(wx + nx * 0.035, l.pos.y, wz + nz * 0.035);
    roomGroups.get(l.roomId)!.add(m);
    m.layers.enable(SELF_LIT_LAYER);
    const halo = mkHalo(col.clone().multiplyScalar(0.6), 0.2);
    halo.position.set(wx + nx * 0.05, l.pos.y, wz + nz * 0.05);
    roomGroups.get(l.roomId)!.add(halo);
    halo.layers.enable(SELF_LIT_LAYER);
    leds.push({ roomId: l.roomId, pos: new THREE.Vector3(wx + nx * 0.12, l.pos.y, wz + nz * 0.12), color: col, period: l.blinkPeriod, bead, halo, phase: (hashStr(l.id) % 1000) / 1000, level: 1 });
  }

  // ------------------------------------------------------------------ signage + story decals
  // retro-reflective decals (relay letter boards and glyphs): their own batch and material
  const rdecalsByRoom = new Map<string, S.DecalBatch>();
  const rdecals = (roomId: string): S.DecalBatch => { let d = rdecalsByRoom.get(roomId); if (!d) rdecalsByRoom.set(roomId, (d = new S.DecalBatch())); return d; };
  // the signage is authored for M1's rooms (Sublevel 3); other floors (The Descent's annex) go without it
  if (def.id === 'm1') buildSigns(level, atlas, decals, rdecals);
  for (const b of buildBoards(level, disposables)) roomGroups.get(b.roomId)!.add(b.mesh);
  const atlasTex = atlas.texture(); disposables.push(atlasTex);
  const decalMat = new THREE.MeshStandardMaterial({ map: atlasTex, transparent: true, depthWrite: false, roughness: 0.75, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  // decals sit on walls: they take the same grey as the wall, or the dark-adapted eye would read the signs
  decalMat.onBeforeCompile = (sh) => injectAdapt(sh);
  decalMat.customProgramCacheKey = () => 'decal|adapt';
  disposables.push(decalMat);
  const decalRetroMat = decalMat.clone();
  decalRetroMat.onBeforeCompile = (sh) => { injectAdapt(sh); injectRetro(sh); };
  decalRetroMat.customProgramCacheKey = () => 'decal|adapt|retro';
  disposables.push(decalRetroMat);
  for (const [roomId, batch] of rdecalsByRoom) {
    if (batch.empty) continue;
    const g = batch.geometry(); disposables.push(g);
    const mesh = new THREE.Mesh(g, decalRetroMat);
    mesh.receiveShadow = true; mesh.renderOrder = 1; mesh.matrixAutoUpdate = false;
    roomGroups.get(roomId)!.add(mesh);
  }
  for (const [roomId, batch] of decalsByRoom) {
    if (batch.empty) continue;
    const g = batch.geometry(); disposables.push(g);
    const mesh = new THREE.Mesh(g, decalMat);
    mesh.receiveShadow = true; mesh.renderOrder = 1; mesh.matrixAutoUpdate = false;
    roomGroups.get(roomId)!.add(mesh);
  }

  for (const [roomId, b] of buckets) b.build(lib, roomGroups.get(roomId)!, disposables);
  for (const [roomId, b] of sbuckets) b.build(lib, roomGroups.get(roomId)!, disposables);
  root.updateMatrixWorld(true);

  const DOOR_SWING = (Math.PI / 2) * 0.95;
  return {
    root, rooms, leds, floorMeshes, doorGroups, relays: relayPanels,
    update(world: World, time: number): void {
      for (const d of doorObjs) {
        const st = doorAt(world.doors, d.frame.index);
        const o = st ? st.openAmount : 0;
        if (d.kind === 'swing') d.pivots[0]!.rotation.y = d.base[0]! + d.sign * smoothstep(0, 1, o) * DOOR_SWING;
        else d.pivots.forEach((leaf) => { leaf.position.x = -smoothstep(0, 1, o) * (d.width / 2 - 0.05); });
      }
      for (const rs0 of world.relays) {
        const v = relayViews.get(rs0.id);
        if (!v) continue;
        // the sim keeps the hold progress on the player (RelayState.progress only becomes 1 at the throw)
        const it = world.player.interact;
        const rs = { ...rs0, progress: rs0.thrown ? 1 : it.kind === 'relay' && it.targetId === rs0.id ? it.progress : rs0.progress };
        const t = rs.thrown ? 1 : rs.progress * 0.85;
        v.lever.rotation.x = 1.0 - t * 2.0; // up -> down
        let c: number, k: number;
        // unthrown: small slow-blinking red (soft edges, 0.4 Hz); being thrown: amber pulse; thrown: steady amber
        if (rs.thrown) { c = 0xffa018; k = 2.0; }
        else if (rs.progress > 0) { c = 0xffa010; k = 1.0 + rs.progress * 1.2; }
        else { const ph = (time / 2.4) % 1; c = 0xff2a10; k = 0.12 + 1.6 * smoothstep(0, 0.08, ph) * (1 - smoothstep(0.45, 0.53, ph)); }
        v.lamp.color.setHex(c).multiplyScalar(k);
        (v.halo.material as THREE.SpriteMaterial).color.setHex(c).multiplyScalar(k * 0.25);
        v.led.color.setHex(c); v.led.level = k * 0.5;
        // status row: each lamp comes on 0.18 s after the previous one, with a 0.12 s ramp (no blinking)
        const since = rs.thrown ? world.time - rs.thrownAt : -1;
        v.row.forEach((m, j) => {
          const on = since < 0 ? 0 : smoothstep(0.25 + j * 0.18, 0.37 + j * 0.18, since);
          m.color.setRGB(0.02 + on * 0.12, 0.02 + on * 0.9, 0.02 + on * 0.3);
        });
        // pre-arcs at the contacts while the lever is pulled: a small cold glow that grows with the pull and
        // shimmers (two incommensurate sines; a tiny source, never a frame-level flash)
        const pre = !rs.thrown && rs.progress > 0.05 ? rs.progress : 0;
        const shimmer = 0.65 + 0.2 * Math.sin(time * 31.0) + 0.15 * Math.sin(time * 47.3 + 1.1);
        (v.preArc.material as THREE.SpriteMaterial).color.setRGB(1.0 * pre * shimmer, 1.4 * pre * shimmer, 3.0 * pre * shimmer);
        v.preArc.scale.setScalar(0.08 + 0.2 * pre);
        // red spill at the thresholds: follows the lamp's slow blink, scaled by how far the door is open
        for (const sp of v.spill) {
          const fr = level.doorFrames[sp.index]!;
          const st = fr.hasDoor ? doorAt(world.doors, sp.index) : null;
          const open = fr.hasDoor ? (st ? smoothstep(0.05, 0.6, st.openAmount) : 0) : 1;
          const lvl = rs.thrown ? 0 : (rs.progress > 0 ? 0.35 : k / 1.72) * open;
          sp.mat.color.setRGB(0.16 * lvl, 0.012 * lvl, 0.004 * lvl);
        }
      }
      // lift panel lamp
      const lp = world.lift.phase;
      let lc = 0x000000, lk = 0;
      if (lp === 'ready') { lc = 0xffa018; lk = 1.0 + 0.4 * Math.sin(time * 2.4); }
      else if (lp === 'moving') { lc = 0x2cff5a; lk = (time % 1.2) < 0.6 ? 1.6 : 0.25; }
      else if (lp === 'open') { lc = 0x2cff5a; lk = 2; }
      liftLampMat.color.setHex(lc).multiplyScalar(lk);
      (liftHalo.material as THREE.SpriteMaterial).color.setHex(lc).multiplyScalar(lk * 0.25);
      liftLed.color.setHex(lc); liftLed.level = lk * 0.5;
      // blinking LEDs: soft edges (no hard strobe), tiny
      for (const l of leds) {
        if (l.period <= 0 || l.bead === liftLampMat || relayViewsHas(l)) continue;
        const ph = ((time / l.period + l.phase) % 1 + 1) % 1;
        const on = smoothstep(0, 0.06, ph) * (1 - smoothstep(0.5, 0.56, ph));
        l.level = 0.08 + on * 0.92;
        l.bead.color.copy(l.color).multiplyScalar(4 * l.level);
        (l.halo.material as THREE.SpriteMaterial).color.copy(l.color).multiplyScalar(0.6 * l.level);
      }
    },
    dispose(): void { for (const d of disposables) d.dispose(); },
  };
  function relayViewsHas(l: LedView): boolean { for (const v of relayViews.values()) if (v.led === l) return true; return false; }
}

// ================================================================================================
function ceilingClutter(room: RoomDef, b: Buckets, rand: Rand, detail: number): void {
  const r = room.rect, h = room.ceiling;
  const w = r.x1 - r.x0, d = r.z1 - r.z0;
  const alongX = w >= d;
  const L = alongX ? w : d, Wd = alongX ? d : w;
  const big = (w * d > 100 && Wd > 6) || h >= 4;
  const corridor = room.kind === 'corridor' || L / Wd > 2.6;
  // helpers in room-local (along, across) coords
  const at = (s: number, c: number): [number, number] => alongX ? [r.x0 + s, r.z0 + c] : [r.x0 + c, r.z0 + s];
  const runY = (y: number, across: number, rad: number, mat: MatKey): void => {
    const [x, z] = at(L / 2, across);
    b.add(mat, place(cylGeo(rad, L, 8, 1), x, y, z, alongX ? 0 : Math.PI / 2, 0, alongX ? Math.PI / 2 : 0));
    // brackets
    for (let s = 1; s < L; s += 2.5) {
      const [bx, bz] = at(s, across);
      b.add('metalDark', place(boxGeo(0.04, h - y, 0.04, 1), bx, (h + y) / 2, bz));
    }
  };
  const minY = Math.max(2.3, h - 0.45);
  // pipes along a long wall
  const nPipes = big ? 3 : corridor ? 2 : 1;
  for (let i = 0; i < nPipes; i++) {
    const rad = 0.04 + rand() * (big ? 0.12 : 0.05);
    const y = Math.max(minY + rad, h - 0.15 - i * 0.12 - rand() * 0.1);
    runY(y, 0.25 + i * 0.22 + rad, rad, i === 0 && rand() < 0.5 ? 'metalRed' : rand() < 0.5 ? 'steel' : 'metalGreen');
  }
  // cable tray on the opposite side
  if (corridor || big) {
    const [x, z] = at(L / 2, Wd - 0.4);
    const y = Math.max(minY, h - 0.3);
    const sx = alongX ? L : 0.35, sz = alongX ? 0.35 : L;
    b.add('steel', place(boxGeo(sx, 0.015, sz, 1), x, y, z));
    for (let k = 0; k < 4 * detail + 1; k++) {
      const off = -0.12 + k * 0.06;
      const [cx, cz] = at(L / 2, Wd - 0.4 + off);
      b.add('rubber', place(cylGeo(0.012 + rand() * 0.01, L, 5, 1), cx, y + 0.02, cz, alongX ? 0 : Math.PI / 2, 0, alongX ? Math.PI / 2 : 0));
    }
    // a cable bundle sagging out of the tray
    if (rand() < 0.7) {
      const s0 = 1 + rand() * (L - 3);
      for (let k = 0; k < 8; k++) {
        const t = k / 7, sag = Math.sin(t * Math.PI) * (0.3 + rand() * 0.2);
        const [cx, cz] = at(s0 + t * 1.6, Wd - 0.4);
        b.add('rubber', place(boxGeo(0.03, 0.03, 0.24, 1), cx, y - sag, cz, 0, alongX ? Math.PI / 2 : 0));
      }
    }
  }
  if (big) {
    // I-beams across the short axis
    for (let s = 1.5; s < L; s += 3) {
      const [x, z] = at(s, Wd / 2);
      const sx = alongX ? 0.18 : Wd, sz = alongX ? Wd : 0.18;
      b.add('metalDark', place(boxGeo(sx, 0.02, sz, 1), x, h - 0.02, z));
      b.add('metalDark', place(boxGeo(alongX ? 0.02 : Wd, 0.3, alongX ? Wd : 0.02, 1), x, h - 0.17, z));
      b.add('metalDark', place(boxGeo(sx, 0.02, sz, 1), x, h - 0.33, z));
    }
    // a big duct
    const [dx, dz] = at(L / 2, Wd * 0.62);
    const dy = h - 0.75;
    b.add('steel', place(boxGeo(alongX ? L : 0.8, 0.55, alongX ? 0.8 : L, 1.5), dx, dy, dz));
    for (let s = 0.75; s < L; s += 1.5) {
      const [fx, fz] = at(s, Wd * 0.62);
      b.add('metalDark', place(boxGeo(alongX ? 0.05 : 0.88, 0.63, alongX ? 0.88 : 0.05, 1), fx, dy, fz));
    }
  }
  // dead light fittings
  const spacing = corridor ? 4 : 3;
  const rowsAcross = corridor ? [Wd / 2] : Wd > 6 ? [Wd * 0.3, Wd * 0.7] : [Wd / 2];
  for (let s = spacing / 2; s < L; s += spacing) for (const c of rowsAcross) {
    if (rand() > 0.85 * detail + 0.15) continue;
    const [x, z] = at(s, c);
    const yaw = alongX ? 0 : Math.PI / 2;
    const hang = big ? 1.0 + rand() * 0.6 : 0.05;
    const y = h - hang;
    if (rand() < 0.12) {
      // hanging from one chain, swung down at an angle
      const tilt = 0.5 + rand() * 0.4;
      b.add('metalBeige', place(boxGeo(1.2, 0.08, 0.22, 1), x + (alongX ? 0.6 - Math.cos(tilt) * 0.6 : 0), y - Math.sin(tilt) * 0.6, z + (alongX ? 0 : 0.6 - Math.cos(tilt) * 0.6), 0, yaw, -tilt));
      b.add('steel', place(cylGeo(0.006, hang + 0.05, 4, 1), x + (alongX ? 0.6 : 0), h - hang / 2, z + (alongX ? 0 : 0.6)));
      continue;
    }
    b.add('metalBeige', place(boxGeo(1.2, 0.08, 0.22, 1), x, y, z, 0, yaw));
    b.add('glass', place(boxGeo(1.12, 0.01, 0.16, 1), x, y - 0.045, z, 0, yaw));
    if (hang > 0.2) for (const o of [-0.5, 0.5]) b.add('steel', place(cylGeo(0.006, hang, 4, 1), x + (alongX ? o : 0), h - hang / 2, z + (alongX ? 0 : o)));
  }
}

// ================================================================================================
function buildProp(p: PropDef, room: RoomDef, b: Buckets, rand: Rand): void {
  const r = p.rect;
  const cx = (r.x0 + r.x1) / 2, cz = (r.z0 + r.z1) / 2;
  const w = r.x1 - r.x0, d = r.z1 - r.z0, h = p.height;
  const rc = { x: (room.rect.x0 + room.rect.x1) / 2, z: (room.rect.z0 + room.rect.z1) / 2 };
  // front direction: along the thin axis, toward the room centre
  const thinX = w < d;
  const front = thinX ? { x: Math.sign(rc.x - cx) || 1, z: 0 } : { x: 0, z: Math.sign(rc.z - cz) || 1 };
  const frontYaw = Math.atan2(front.x, front.z);
  const L = thinX ? d : w, T = thinX ? w : d;
  const along = (s: number): [number, number] => thinX ? [cx, r.z0 + s] : [r.x0 + s, cz];
  switch (p.kind) {
    case 'pillar': {
      b.add('pillar', place(boxGeo(w, h, d, WALL_UV, cx * 0.1), cx, h / 2, cz));
      b.add('hazard', place(boxGeo(w + 0.02, 1.0, d + 0.02, 0), cx, 0.5, cz));
      b.add('metalDark', place(boxGeo(w + 0.1, 0.3, d + 0.1, 1), cx, room.ceiling - 0.15, cz));
      break;
    }
    case 'locker': {
      const n = Math.max(1, Math.round(L / 0.45));
      const uw = L / n;
      b.add('metalBlue', place(boxGeo(w, h, d, 1), cx, h / 2, cz));
      for (let i = 0; i < n; i++) {
        const [x, z] = along((i + 0.5) * uw);
        const ajar = rand() < 0.12;
        const fx = x + front.x * (T / 2 + 0.006), fz = z + front.z * (T / 2 + 0.006);
        if (ajar) {
          const hx = x + front.x * (T / 2) + (thinX ? 0 : -uw / 2), hz = z + front.z * (T / 2) + (thinX ? -uw / 2 : 0);
          const a = 0.6 + rand() * 0.8;
          const g = place(boxGeo(uw - 0.02, h - 0.1, 0.02, 0), (uw - 0.02) / 2, 0, 0);
          b.add('locker', place(g, hx, h / 2, hz, 0, frontYaw + Math.PI / 2 * (thinX ? 1 : -1) * 0 - a * (thinX ? -1 : 1)));
          b.add('metalDark', place(boxGeo(thinX ? 0.01 : uw - 0.04, h - 0.12, thinX ? uw - 0.04 : 0.01, 1), fx - front.x * 0.02, h / 2, fz - front.z * 0.02));
        } else b.add('locker', place(boxGeo(uw - 0.02, h - 0.1, 0.012, 0), fx, h / 2, fz, 0, frontYaw));
      }
      // bench in front
      const [bx, bz] = along(L / 2);
      b.add('laminate', place(boxGeo(thinX ? 0.3 : L * 0.8, 0.04, thinX ? L * 0.8 : 0.3, 1), bx + front.x * (T / 2 + 0.55), 0.45, bz + front.z * (T / 2 + 0.55)));
      for (const s of [0.15, 0.85]) { const [lx, lz] = along(L * s); b.add('steel', place(boxGeo(0.04, 0.45, 0.04, 1), lx + front.x * (T / 2 + 0.55), 0.225, lz + front.z * (T / 2 + 0.55))); }
      break;
    }
    case 'desk': {
      const top = Math.min(h, 0.78);
      b.add('laminate', place(boxGeo(w, 0.035, d, 1.2), cx, top - 0.018, cz));
      for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const)
        b.add('steel', place(boxGeo(0.04, top - 0.035, 0.04, 1), cx + sx * (w / 2 - 0.05), (top - 0.035) / 2, cz + sz * (d / 2 - 0.05)));
      // drawer pedestal
      const pw = Math.min(0.42, w * 0.35);
      b.add('metalGrey', place(boxGeo(thinX ? T - 0.1 : pw, top - 0.1, thinX ? pw : T - 0.1, 1), thinX ? cx : r.x1 - pw / 2 - 0.05, (top - 0.1) / 2 + 0.05, thinX ? r.z1 - pw / 2 - 0.05 : cz));
      // things on it
      if (room.kind === 'control' || room.kind === 'office' || room.kind === 'lab' || room.kind === 'anechoic') {
        const n = Math.max(1, Math.floor(L / 1.2));
        for (let i = 0; i < n; i++) {
          const [x, z] = along((i + 0.5) * (L / n) + (rand() - 0.5) * 0.2);
          const yaw = frontYaw + Math.PI + (rand() - 0.5) * 0.4;
          if (rand() < 0.7) {
            // CRT monitor / instrument box
            b.add('metalBeige', place(boxGeo(0.42, 0.36, 0.4, 0.6), x - front.x * 0.05, top + 0.18, z - front.z * 0.05, 0, yaw));
            b.add('glass', place(boxGeo(0.34, 0.27, 0.01, 1), x + front.x * 0.155 + Math.sin(yaw) * 0, top + 0.19, z + front.z * 0.155, 0, yaw));
          }
          for (let k = 0; k < 3; k++) b.add('paper', place(boxGeo(0.21, 0.003, 0.297, 1), x + (rand() - 0.5) * 0.5, top + 0.002 + k * 0.003, z + (rand() - 0.5) * 0.3, 0, rand() * Math.PI));
        }
      } else if (room.kind === 'medical') {
        // examination couch: mattress + pillow
        b.add('rubber', place(boxGeo(w - 0.1, 0.08, d - 0.1, 1), cx, top + 0.04, cz));
        b.add('paper', place(boxGeo(thinX ? w - 0.2 : 0.4, 0.07, thinX ? 0.4 : d - 0.2, 1), cx + (thinX ? 0 : -w / 2 + 0.35), top + 0.1, cz + (thinX ? -d / 2 + 0.35 : 0)));
      } else {
        for (let k = 0; k < 2; k++) b.add('steel', place(cylGeo(0.04, 0.1, 8, 1), cx + (rand() - 0.5) * w * 0.7, top + 0.05, cz + (rand() - 0.5) * d * 0.6));
        // chairs
        for (let k = 0; k < Math.floor(L / 0.9); k++) {
          if (rand() < 0.4) continue;
          const [x, z] = along((k + 0.5) * 0.9);
          const side = rand() < 0.5 ? 1 : -1;
          const ox = x + (thinX ? 0 : 0) + front.x * side * (T / 2 + 0.3), oz = z + front.z * side * (T / 2 + 0.3);
          const tipped = rand() < 0.15;
          b.add('metalDark', place(boxGeo(0.42, 0.03, 0.42, 1), ox, tipped ? 0.22 : 0.45, oz, 0, rand() * 0.5, tipped ? Math.PI / 2 : 0));
          if (!tipped) for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) b.add('steel', place(boxGeo(0.025, 0.45, 0.025, 1), ox + sx * 0.18, 0.225, oz + sz * 0.18));
        }
      }
      break;
    }
    case 'tank': {
      const horizontal = Math.max(w, d) / Math.min(w, d) > 1.25;
      if (horizontal) {
        const rad = Math.min(T / 2, h / 2) * 0.95;
        const len = L - 0.1;
        b.add('tank', place(cylGeo(rad, len, 20, 2), cx, rad + 0.25, cz, thinX ? Math.PI / 2 : 0, 0, thinX ? 0 : Math.PI / 2));
        for (const s of [-1, 1]) {
          b.add('tank', place(new THREE.SphereGeometry(rad, 20, 8, 0, Math.PI * 2, 0, Math.PI / 2), cx + (thinX ? 0 : s * len / 2), rad + 0.25, cz + (thinX ? s * len / 2 : 0), thinX ? s * Math.PI / 2 : 0, 0, thinX ? 0 : -s * Math.PI / 2));
          const [sx, sz] = along(L / 2 + s * L * 0.3);
          b.add('metalDark', place(boxGeo(thinX ? T : 0.15, 0.35, thinX ? 0.15 : T, 1), sx, 0.175, sz));
        }
      } else {
        const rad = Math.min(w, d) / 2 * 0.94;
        const bodyH = h - rad * 0.5 - 0.1;
        b.add('tank', place(cylGeo(rad, bodyH, 24, 2), cx, 0.1 + bodyH / 2, cz));
        b.add('tank', place(new THREE.SphereGeometry(rad, 24, 8, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, 0.5, 1), cx, 0.1 + bodyH, cz));
        b.add('metalDark', place(boxGeo(w, 0.1, d, 1), cx, 0.05, cz));
        for (const t of [0.25, 0.7]) b.add('metalDark', place(cylGeo(rad + 0.02, 0.06, 24, 1, rad + 0.02, true), cx, 0.1 + bodyH * t, cz));
        // pipe to the ceiling, gauge, valve wheel
        if (room.ceiling > h + 0.3) b.add('steel', place(cylGeo(0.07, room.ceiling - h + 0.2, 10, 1), cx + rad * 0.4, (room.ceiling + h) / 2, cz));
        const gx = cx + front.x * (rad + 0.04), gz = cz + front.z * (rad + 0.04);
        b.add('steel', place(cylGeo(0.08, 0.05, 14, 1), gx, 1.4, gz, Math.PI / 2, frontYaw, 0));
        b.add('glass', place(cylGeo(0.065, 0.052, 14, 1), gx + front.x * 0.002, 1.4, gz + front.z * 0.002, Math.PI / 2, frontYaw, 0));
        b.add('metalRed', place(new THREE.TorusGeometry(0.14, 0.015, 6, 16), gx + front.x * 0.12, 0.8, gz + front.z * 0.12, 0, frontYaw, 0));
        b.add('steel', place(cylGeo(0.04, 0.12, 8, 1), gx + front.x * 0.06, 0.8, gz + front.z * 0.06, Math.PI / 2, frontYaw, 0));
        if (h > 2.5) {
          // ladder
          const lx = cx - front.x * 0 + (thinX ? 0 : 0), lz = cz;
          const sideX = -front.z, sideZ = front.x;
          const ox = lx + sideX * (rad + 0.12), oz = lz + sideZ * (rad + 0.12);
          for (const o of [-0.2, 0.2]) b.add('steel', place(boxGeo(0.03, h, 0.03, 1), ox + front.x * o, h / 2, oz + front.z * o));
          for (let y = 0.3; y < h; y += 0.3) b.add('steel', place(cylGeo(0.012, 0.4, 5, 1), ox, y, oz, 0, frontYaw, Math.PI / 2));
        }
      }
      break;
    }
    case 'crate': {
      if (room.kind === 'stairwell') { rubble(p, room, b, rand); break; }
      let y = 0;
      const layers = h > 1.4 ? 2 : 1;
      for (let l = 0; l < layers; l++) {
        const lh = h / layers;
        const shrink = l === 0 ? 1 : 0.75 + rand() * 0.15;
        b.add(rand() < 0.7 ? 'wood' : 'metalGreen', place(boxGeo(w * shrink, lh, d * shrink, 0), cx + (rand() - 0.5) * 0.1 * l, y + lh / 2, cz + (rand() - 0.5) * 0.1 * l, 0, (rand() - 0.5) * 0.15 * l));
        y += lh;
      }
      break;
    }
    case 'shelf': {
      if (room.kind === 'server') {
        b.add('metalDark', place(boxGeo(w, h, d, 1), cx, h / 2, cz));
        const n = Math.max(1, Math.round(L / 0.6));
        for (let i = 0; i < n; i++) {
          const [x, z] = along((i + 0.5) * (L / n));
          for (const s of [-1, 1]) b.add('rack', place(boxGeo(L / n - 0.03, h - 0.1, 0.01, 0), x + (thinX ? s * (T / 2 + 0.006) : 0), h / 2, z + (thinX ? 0 : s * (T / 2 + 0.006)), 0, thinX ? s * Math.PI / 2 : (s > 0 ? 0 : Math.PI)));
        }
        break;
      }
      const posts = Math.max(2, Math.round(L / 1.0) + 1);
      for (let i = 0; i < posts; i++) for (const s of [-1, 1]) {
        const [x, z] = along(0.02 + (i / (posts - 1)) * (L - 0.04));
        b.add('metalGrey', place(boxGeo(0.035, h, 0.035, 1), x + (thinX ? s * (T / 2 - 0.02) : 0), h / 2, z + (thinX ? 0 : s * (T / 2 - 0.02))));
      }
      const levels = Math.max(3, Math.round(h / 0.45));
      for (let k = 0; k < levels; k++) {
        const y = 0.1 + (k / (levels - 1)) * (h - 0.15);
        b.add('metalGrey', place(boxGeo(w, 0.025, d, 1), cx, y, cz));
        if (k === levels - 1) continue;
        // contents
        let s = 0.05;
        while (s < L - 0.2) {
          const bw = 0.15 + rand() * 0.45;
          if (s + bw > L - 0.05) break;
          if (rand() < 0.72) {
            const bh = Math.min(0.12 + rand() * 0.3, (h - 0.15) / (levels - 1) - 0.06);
            const [x, z] = along(s + bw / 2);
            const mat: MatKey = room.kind === 'office' ? (rand() < 0.5 ? 'paper' : 'metalBlue') : rand() < 0.6 ? 'cardboard' : rand() < 0.5 ? 'metalGreen' : 'paper';
            b.add(mat, place(boxGeo(thinX ? T * 0.8 : bw * 0.95, bh, thinX ? bw * 0.95 : T * 0.8, 0.5), x, y + 0.012 + bh / 2, z, 0, (rand() - 0.5) * 0.15));
          }
          s += bw;
        }
      }
      break;
    }
  }
}

function rubble(p: PropDef, room: RoomDef, b: Buckets, rand: Rand): void {
  const r = p.rect;
  const w = r.x1 - r.x0, d = r.z1 - r.z0;
  const n = Math.round(w * d * 5);
  for (let i = 0; i < n; i++) {
    const s = 0.15 + rand() * 0.6;
    const x = r.x0 + rand() * w, z = r.z0 + rand() * d;
    // pile is higher toward its centre
    const cxn = 1 - Math.abs((x - r.x0) / w - 0.5) * 2, czn = 1 - Math.abs((z - r.z0) / d - 0.5) * 2;
    const y = rand() * p.height * Math.min(1, (cxn + czn) * 0.7);
    const g = new THREE.IcosahedronGeometry(s, 0);
    const pos = g.attributes.position as THREE.BufferAttribute;
    for (let k = 0; k < pos.count; k++) pos.setXYZ(k, pos.getX(k) * (0.7 + rand() * 0.6), pos.getY(k) * (0.5 + rand() * 0.5), pos.getZ(k) * (0.7 + rand() * 0.6));
    g.computeVertexNormals();
    const uv = new Float32Array(pos.count * 2);
    for (let k = 0; k < pos.count; k++) { uv[k * 2] = pos.getX(k) + pos.getZ(k); uv[k * 2 + 1] = pos.getY(k); }
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    b.add('concreteDark', place(g, x, y, z, rand() * 3, rand() * 3, rand() * 3));
  }
  // the broken stair flight, rising toward the collapsed landing
  if (p.height > 1.5) {
    for (let k = 0; k < 14; k++) {
      const y = 1.8 + k * 0.18;
      b.add('concreteDark', place(boxGeo(1.1, 0.18, 0.3, 1), r.x0 + 0.6, y, r.z1 - 0.2 - k * 0.28, 0, 0, k > 10 ? 0.2 : 0));
    }
    // dangling rebar
    for (let k = 0; k < 6; k++) b.add('steel', place(cylGeo(0.008, 0.8 + rand() * 0.8, 4, 1), r.x0 + 0.2 + rand() * 0.9, 4.0 - rand() * 0.3, r.z1 - 4.1, rand() * 0.8, 0, rand() * 0.6 - 0.3));
  }
  void room;
}

// ================================================================================================
function buildWedges(level: Level, room: RoomDef, lib: MatLib, detail: number): THREE.InstancedMesh {
  // one 0.6 m module: three wedges, 0.45 m deep, apex ridge along local Y; base on z = 0 plane, pointing +z
  const M = 0.6, depth = 0.45, n = 3, ww = M / n;
  const pos: number[] = [];
  const tri = (a: number[], b2: number[], c: number[]): void => { pos.push(...a, ...b2, ...c); };
  for (let i = 0; i < n; i++) {
    const x0 = -M / 2 + i * ww, x1 = x0 + ww, xm = (x0 + x1) / 2;
    const y0 = -M / 2, y1 = M / 2;
    const A = [x0, y0, 0], Bq = [x1, y0, 0], C = [xm, y0, depth], D = [x0, y1, 0], Eq = [x1, y1, 0], F = [xm, y1, depth];
    tri(A, C, F); tri(A, F, D);     // left slope
    tri(Bq, Eq, F); tri(Bq, F, C);  // right slope
    tri(A, Bq, C); tri(D, F, Eq);   // end caps
  }
  let g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  const p = g.attributes.position as THREE.BufferAttribute;
  const uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) { uv[i * 2] = p.getX(i) * 1.7 + p.getZ(i) * 1.3; uv[i * 2 + 1] = p.getY(i) * 1.7 + p.getZ(i) * 0.9; }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));


  const r = room.rect;
  const mats: THREE.Matrix4[] = [];
  const rand = rng(4711);
  const q = new THREE.Quaternion(), pp = new THREE.Vector3(), sc = new THREE.Vector3(1, 1, 1);
  const doorHoles = level.def.doorways.filter((d) => d.a === room.id || d.b === room.id);
  const blocked = (x: number, y: number, z: number): boolean => {
    for (const d of doorHoles) {
      const dx = Math.abs(x - d.at.x), dz = Math.abs(z - d.at.z);
      const along = d.normalAxis === 'z' ? dx : dz, perp = d.normalAxis === 'z' ? dz : dx;
      if (perp < 0.6 && along < d.width / 2 + 0.45 && y < 2.6 && y > -0.05) return true;
    }
    return false;
  };
  // torn-out streak on the east wall: a diagonal band of missing modules (something went through it)
  const torn = (wallId: string, s: number, y: number): boolean => wallId === 'e' && Math.abs((s - 3.5) * 0.7 - (y - 0.8)) < 0.45 && s > 2 && s < 8;
  const add = (x: number, y: number, z: number, nx: number, ny: number, nz: number, k: number): void => {
    // orient +z to the normal; alternate ridge direction per module (classic checkerboard)
    const m = new THREE.Matrix4();
    const zAxis = new THREE.Vector3(nx, ny, nz);
    const up = Math.abs(ny) > 0.5 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
    const xAxis = new THREE.Vector3().crossVectors(up, zAxis).normalize();
    const yAxis = new THREE.Vector3().crossVectors(zAxis, xAxis);
    m.makeBasis(xAxis, yAxis, zAxis);
    q.setFromRotationMatrix(m);
    if (k % 2) q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2));
    const s = 0.96 + rand() * 0.08;
    mats.push(new THREE.Matrix4().compose(pp.set(x, y, z), q.clone(), sc.set(s, s, 1 - rand() * 0.12)));
  };
  const step = M;
  const yb = -PIT, yt = room.ceiling;
  const walls: [string, number, number, number, number, number, number][] = [
    ['n', r.x0, r.z0, r.x1, r.z0, 0, 1], ['s', r.x0, r.z1, r.x1, r.z1, 0, -1], ['w', r.x0, r.z0, r.x0, r.z1, 1, 0], ['e', r.x1, r.z0, r.x1, r.z1, -1, 0],
  ];
  for (const [id, ax, az, bx, bz, nx, nz] of walls) {
    const len = Math.hypot(bx - ax, bz - az);
    const cols = Math.floor(len / step), rows = Math.floor((yt - yb) / step);
    for (let c = 0; c < cols; c++) for (let rr = 0; rr < rows; rr++) {
      const s = (c + 0.5) * (len / cols), y = yb + (rr + 0.5) * ((yt - yb) / rows);
      const x = ax + (bx - ax) * (s / len), z = az + (bz - az) * (s / len);
      if (blocked(x, y, z) || torn(id, s, y)) continue;
      if (detail < 1 && (c + rr) % 2 && y > 3) continue;
      add(x, y, z, nx, 0, nz, c + rr);
    }
  }
  for (const [y, ny] of [[yt, -1], [yb, 1]] as const) {
    const cx = Math.floor((r.x1 - r.x0) / step), cz = Math.floor((r.z1 - r.z0) / step);
    for (let i = 0; i < cx; i++) for (let j = 0; j < cz; j++)
      add(r.x0 + (i + 0.5) * ((r.x1 - r.x0) / cx), y, r.z0 + (j + 0.5) * ((r.z1 - r.z0) / cz), 0, ny, 0, i + j);
  }
  // torn modules lying on the catwalk
  for (let k = 0; k < 5; k++) {
    const m = new THREE.Matrix4().compose(pp.set(r.x1 - 1.2 - rand() * 2.5, 0.02, r.z0 + 3 + rand() * 4), new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2 + (rand() - 0.5) * 0.6, rand() * 6, 0)), sc.set(0.9, 0.9, 0.9));
    mats.push(m);
  }
  const im = new THREE.InstancedMesh(g, lib.get('foam'), mats.length);
  mats.forEach((m, i) => im.setMatrixAt(i, m));
  im.instanceMatrix.needsUpdate = true;
  im.castShadow = true; im.receiveShadow = true;
  im.computeBoundingSphere();
  return im;
}

// ================================================================================================
function buildSigns(level: Level, atlas: S.DecalAtlas, decals: (roomId: string) => S.DecalBatch, rdecals: (roomId: string) => S.DecalBatch = decals): void {
  const def = level.def;
  const room = (id: string): RoomDef => def.rooms[level.roomIndex[id]!]!;
  const NAMES: Record<string, string> = { flooded_hall: 'PUMP HALL', lower_corridor: 'DRAINAGE WALK', stairwell: 'STAIRWELL B' };
  const nameOf = (id: string): string => (NAMES[id] ?? room(id).name).toUpperCase();
  // a wall segment of `roomId` that contains the point (x,z) with margin
  const wallAt = (roomId: string, x: number, z: number, nx: number, nz: number, margin: number): boolean =>
    level.walls.some((w) => w.roomId === roomId && w.normal.x === nx && w.normal.z === nz &&
      (Math.abs(w.a.x - w.b.x) > 1e-6
        ? Math.abs(w.a.z - z) < 1e-6 && x > Math.min(w.a.x, w.b.x) + margin && x < Math.max(w.a.x, w.b.x) - margin
        : Math.abs(w.a.x - x) < 1e-6 && z > Math.min(w.a.z, w.b.z) + margin && z < Math.max(w.a.z, w.b.z) - margin));

  // wall occupancy, so plates, direction signs and the plan boards never overlap
  const occ: { roomId: string; along: 'x' | 'z'; line: number; a0: number; a1: number; y0: number; y1: number }[] = [];
  const claim = (roomId: string, x: number, z: number, _nx: number, nz: number, w: number, y0: number, y1: number, test = false): boolean => {
    const along: 'x' | 'z' = nz !== 0 ? 'x' : 'z';
    const line = along === 'x' ? z : x, c = along === 'x' ? x : z;
    const a0 = c - w / 2 - 0.05, a1 = c + w / 2 + 0.05;
    const hit = occ.some((o) => o.roomId === roomId && o.along === along && Math.abs(o.line - line) < 1e-3 && o.a0 < a1 && a0 < o.a1 && o.y0 < y1 && y0 < o.y1);
    if (!hit && !test) occ.push({ roomId, along, line, a0, a1, y0, y1 });
    return !hit;
  };
  for (const b of BOARD_SPOTS) claim(b.roomId, b.x, b.z, b.nx, b.nz, BOARD_W + 0.2, b.y - BOARD_H / 2 - 0.1, b.y + BOARD_H / 2 + 0.1);

  // door plates: on each side, naming the room behind the door
  for (const d of def.doorways) {
    for (const [here, there] of [[d.a, d.b], [d.b, d.a]] as const) {
      const hr = room(here);
      if (hr.kind === 'anechoic' || hr.kind === 'lift') continue;
      const reg = atlas.add('plate:' + there, 384, 96, (g, w, h) => S.paintPlate(g, w, h, roomCode(level, there), nameOf(there)));
      // wall normal pointing into `here`
      const rc = { x: (hr.rect.x0 + hr.rect.x1) / 2, z: (hr.rect.z0 + hr.rect.z1) / 2 };
      const nx = d.normalAxis === 'x' ? Math.sign(rc.x - d.at.x) : 0, nz = d.normalAxis === 'z' ? Math.sign(rc.z - d.at.z) : 0;
      for (const side of [1, -1]) {
        const off = d.width / 2 + 0.45;
        const x = d.normalAxis === 'z' ? d.at.x + side * off : d.at.x, z = d.normalAxis === 'x' ? d.at.z + side * off : d.at.z;
        if (wallAt(here, x, z, nx, nz, 0.3) && claim(here, x, z, nx, nz, 0.5, 1.58, 1.72)) { decals(here).wall(x, 1.65, z, nx, nz, 0.5, 0.125, reg); break; }
      }
    }
  }

  wayfinding(level, atlas, decals, wallAt, claim, rdecals);

  // big spray stencils on the longest wall of large rooms
  const big: [string, string, string][] = [
    ['machine_hall', 'MACHINE HALL 3', '#d8d2c0'], ['coolant', 'COOLANT', '#d8d2c0'], ['flooded_hall', 'PUMP HALL', '#d8d2c0'],
    ['ventilation', 'VENT PLANT', '#d8d2c0'], ['supply', 'SUPPLY DEPOT', '#d8d2c0'], ['lobby', 'SUBLEVEL 3', '#d8d2c0'],
    ['pump_control', 'PUMP CONTROL', '#d8d2c0'], ['antechamber', 'SILENCE BEYOND THIS POINT', '#b81f14'],
  ];
  for (const [id, text, color] of big) {
    const rr = room(id);
    let best: (typeof level.walls)[number] | null = null, bl = 0;
    for (const w of level.walls) if (w.roomId === id) { const l = Math.hypot(w.b.x - w.a.x, w.b.z - w.a.z); if (l > bl) { bl = l; best = w; } }
    if (!best) continue;
    const reg = atlas.add('big:' + text, 640, 120, (g, w, h) => S.paintStencil(g, w, h, text, color, hashStr(text)));
    const ww = Math.min(bl - 0.6, text.length > 14 ? 4.2 : 3.4), hh = ww * (120 / 640);
    const y = Math.min(rr.ceiling - hh / 2 - 0.25, id === 'antechamber' ? 1.95 : 2.6);
    decals(id).wall((best.a.x + best.b.x) / 2, y, (best.a.z + best.b.z) / 2, best.normal.x, best.normal.z, ww, hh, reg);
  }

  // the Spine: centre line, direction stencils
  const sp = room('spine');
  const line = atlas.add('floorline', 256, 24, (g, w, h) => S.paintFloorLine(g, w, h, 5));
  for (let x = sp.rect.x0 + 0.5; x < sp.rect.x1 - 2; x += 3) decals('spine').floor(x + 1.4, 27.5, 0, 1, 2.8, 0.1, line);
  const lift = atlas.add('arrow:lift', 512, 108, (g, w, h) => S.paintArrow(g, w, h, '#c99a1d', 'LIFT', true, 77));
  const hall = atlas.add('arrow:hall', 512, 108, (g, w, h) => S.paintArrow(g, w, h, '#c99a1d', 'MACHINE HALL', false, 78));
  const pump = atlas.add('arrow:pump', 512, 108, (g, w, h) => S.paintArrow(g, w, h, '#c99a1d', 'PUMP HALL', false, 79));
  decals('spine').wall(20, 2.2, 26, 0, 1, 1.6, 0.33, lift);
  decals('spine').wall(41.5, 2.2, 26, 0, 1, 2.0, 0.4, hall);
  decals('spine').wall(44.5, 2.2, 29, 0, -1, 1.8, 0.37, pump);
  decals('spine').wall(27, 2.2, 29, 0, -1, 1.6, 0.33, lift);
  const s3 = atlas.add('floor:s3', 256, 128, (g, w, h) => S.paintStencil(g, w, h, 'S3', '#c99a1d', 9));
  decals('lobby').floor(7.5, 27.5, -1, 0, 2.2, 1.1, s3);

  // warnings
  const deep = atlas.add('warn:deep', 384, 288, (g, w, h) => S.paintWarning(g, w, h, ['DANGER', 'DEEP WATER', 'NO LONE WORKING'], 3));
  decals('pump_control').wall(51.6, 1.6, 40, 0, -1, 0.6, 0.45, deep);
  const ear = atlas.add('warn:ear', 384, 288, (g, w, h) => S.paintWarning(g, w, h, ['WARNING', 'HEARING PROTECTION', 'MUST BE WORN'], 4));
  decals('machine_hall').wall(52, 1.7, 14.2, 1, 0, 0.6, 0.45, ear);
  decals('ventilation').wall(46, 1.7, 7.5, 1, 0, 0.6, 0.45, ear);
  const quiet = atlas.add('warn:quiet', 384, 288, (g, w, h) => S.paintWarning(g, w, h, ['TEST IN PROGRESS', 'NO TALKING', 'NO FOOTWEAR ON MESH'], 5));
  decals('antechamber').wall(33.4, 1.6, 36, 0, -1, 0.6, 0.45, quiet);

  // ---- what happened here (restrained; seen only in flashes)
  // painted lengthwise along u; a floor quad with along = +x puts u (its "right") on +z
  const drag = atlas.add('drag', 640, 128, (g, w, h) => { g.save(); g.translate(w, 0); g.rotate(Math.PI / 2); S.paintDrag(g, h, w, 12); g.restore(); });
  decals('spine').floor(32, 27.9, 1, 0, 1.9, 0.9, drag);
  decals('antechamber').floor(32.05, 32.4, 1, 0, 6.6, 0.9, drag);
  const hand = atlas.add('hand', 128, 160, (g, w, h) => S.paintHandprint(g, w, h, 3));
  decals('antechamber').wall(31.05, 0.85, 36, 0, -1, 0.2, 0.25, hand);
  const tally = atlas.add('tally', 384, 192, (g, w, h) => S.paintTally(g, w, h, 37, 8));
  decals('galley').wall(29, 1.3, 21.0, -1, 0, 1.0, 0.5, tally);
  const lifeNote = atlas.add('note:45', 768, 120, (g, w, h) => S.paintHand(g, w, h, ['45 SECONDS IS A LONG TIME'], '#16130f', 45));
  decals('lobby').wall(3, 1.75, 24.2, 1, 0, 1.3, 0.2, lifeNote);
  const run = atlas.add('note:run', 384, 120, (g, w, h) => S.paintHand(g, w, h, ["DON'T RUN"], '#1a1612', 46));
  decals('lockers').wall(15.4, 1.5, 33.62, 0, 1, 0.55, 0.17, run);
  const rem = atlas.add('note:rem', 640, 180, (g, w, h) => S.paintHand(g, w, h, ['IT REMEMBERS', 'WHERE YOU HID'], '#17130f', 47));
  decals('dormitory').wall(24.3, 1.4, 19, 0, -1, 1.0, 0.28, rem);
  // water stains near ceilings
  const stain = atlas.add('stain', 256, 256, (g, w, h) => S.paintStain(g, w, h, 6));
  const sr = rng(606);
  for (const w of level.walls) {
    const rr = room(w.roomId);
    if (rr.kind === 'anechoic' || rr.kind === 'lift') continue;
    const len = Math.hypot(w.b.x - w.a.x, w.b.z - w.a.z);
    if (len < 2.5 || sr() > 0.25) continue;
    const t = 0.2 + sr() * 0.6, sz = 1.0 + sr() * 1.2;
    decals(w.roomId).wall(w.a.x + (w.b.x - w.a.x) * t, w.height - sz / 2, w.a.z + (w.b.z - w.a.z) * t, w.normal.x, w.normal.z, sz, sz, stain);
  }
  // flooded hall tideline
  const tide = atlas.add('tide', 256, 64, (g, w, h) => {
    const grd = g.createLinearGradient(0, 0, 0, h);
    grd.addColorStop(0, 'rgba(20,24,16,0)'); grd.addColorStop(0.55, 'rgba(26,30,18,0.55)'); grd.addColorStop(0.62, 'rgba(40,38,22,0.8)'); grd.addColorStop(1, 'rgba(10,12,8,0.9)');
    g.fillStyle = grd; g.fillRect(0, 0, w, h);
  });
  for (const w of level.walls) if (w.roomId === 'flooded_hall') {
    const len = Math.hypot(w.b.x - w.a.x, w.b.z - w.a.z);
    for (let s = 0; s < len; s += 2) {
      const t = (s + 1) / len;
      if (t > 1) break;
      decals('flooded_hall').wall(w.a.x + (w.b.x - w.a.x) * t, 0.35, w.a.z + (w.b.z - w.a.z) * t, w.normal.x, w.normal.z, 2.02, 0.7, tide);
    }
  }
}

// ================================================================================================
// Wayfinding: what a real facility would have on its walls.
// ================================================================================================
const BOARD_W = 1.8, BOARD_H = 1.3;
const BOARD_SPOTS = [
  { roomId: 'lobby', x: 11, z: 24.6, nx: -1, nz: 0, y: 1.72 },
  { roomId: 'spine', x: 31.0, z: 26, nx: 0, nz: 1, y: 1.6 },
];
const relayLetter = (label: string): string => (/Relay\s+([A-Z])/i.exec(label)?.[1] ?? '?').toUpperCase();

/** Next doorway (index) from `from` toward room `to`, by BFS over the doorway graph. */
function routeTable(level: Level): (from: string, to: string) => number | null {
  const def = level.def;
  const adj = new Map<string, { to: string; d: number }[]>();
  def.doorways.forEach((d, i) => {
    for (const [a, b] of [[d.a, d.b], [d.b, d.a]] as const) { let l = adj.get(a); if (!l) adj.set(a, (l = [])); l.push({ to: b, d: i }); }
  });
  const dist = new Map<string, Map<string, number>>();
  for (const r of def.rooms) {
    const m = new Map<string, number>([[r.id, 0]]);
    const q = [r.id];
    while (q.length) { const c = q.shift()!; for (const e of adj.get(c) ?? []) if (!m.has(e.to)) { m.set(e.to, m.get(c)! + 1); q.push(e.to); } }
    dist.set(r.id, m);
  }
  return (from, to) => {
    if (from === to) return null;
    const dt = dist.get(to)!;
    let best: { d: number; k: number } | null = null;
    for (const e of adj.get(from) ?? []) { const k = dt.get(e.to) ?? 1e9; if (!best || k < best.k) best = { d: e.d, k }; }
    return best ? best.d : null;
  };
}

/** Direction stencils beside doorways in corridors and junction rooms; relay glyphs over relay-room doors. */
function wayfinding(level: Level, atlas: S.DecalAtlas, decals: (roomId: string) => S.DecalBatch, wallAt: (roomId: string, x: number, z: number, nx: number, nz: number, margin: number) => boolean,
  claim: (roomId: string, x: number, z: number, nx: number, nz: number, w: number, y0: number, y1: number, test?: boolean) => boolean, rdecals: (roomId: string) => S.DecalBatch = decals): void {
  const def = level.def;
  const next = routeTable(level);
  const targets = [
    ...def.relays.map((r) => ({ room: r.roomId, label: 'RELAY ' + relayLetter(r.label) })),
    { room: def.lift.lobbyRoomId, label: 'LIFT' },
  ];
  const doorCount = new Map<string, number>();
  for (const d of def.doorways) for (const r of [d.a, d.b]) doorCount.set(r, (doorCount.get(r) ?? 0) + 1);
  for (const room of def.rooms) {
    const junction = room.kind === 'corridor' || room.kind === 'lobby' || (doorCount.get(room.id) ?? 0) >= 4;
    if (!junction) continue;
    const byDoor = new Map<number, string[]>();
    for (const t of targets) { const d = next(room.id, t.room); if (d !== null) { let l = byDoor.get(d); if (!l) byDoor.set(d, (l = [])); l.push(t.label); } }
    for (const [di, labels] of byDoor) {
      const d = def.doorways[di]!;
      const rc = { x: (room.rect.x0 + room.rect.x1) / 2, z: (room.rect.z0 + room.rect.z1) / 2 };
      const nx = d.normalAxis === 'x' ? Math.sign(rc.x - d.at.x) : 0, nz = d.normalAxis === 'z' ? Math.sign(rc.z - d.at.z) : 0;
      // the door plate takes side +1 when it can: signs prefer side -1, then step further out
      const yTop = 2.15, yBot = 2.05 - (labels.length - 1) * 0.24 - 0.11;
      let placed = false;
      for (const extra of [0, 1.1]) for (const side of [-1, 1]) {
        if (placed) break;
        const off = d.width / 2 + 0.62 + extra;
        const x = d.normalAxis === 'z' ? d.at.x + side * off : d.at.x, z = d.normalAxis === 'x' ? d.at.z + side * off : d.at.z;
        if (!wallAt(room.id, x, z, nx, nz, 0.5)) continue;
        if (!claim(room.id, x, z, nx, nz, 0.95, yBot, yTop)) continue;
        placed = true;
        // arrow points at the door, in the viewer's screen space (right = (nz, -nx))
        const toDoor = (d.at.x - x) * nz + (d.at.z - z) * -nx;
        const left = toDoor < 0;
        labels.sort().forEach((label, i) => {
          const reg = atlas.add(`way:${label}:${left ? 'l' : 'r'}`, 512, 100, (g, w, h) => { S.paintArrow(g, w, h, '#d6a422', label, left, hashStr(label)); g.globalCompositeOperation = 'destination-over'; g.fillStyle = 'rgba(18,18,16,0.92)'; g.fillRect(0, h * 0.06, w, h * 0.88); g.globalCompositeOperation = 'source-over'; });
          decals(room.id).wall(x, 2.05 - i * 0.24, z, nx, nz, 0.95, 0.19, reg);
        });
      }
    }
  }
  // relay glyph over (or beside) each entrance to a relay room, on the outside
  for (const r of def.relays) {
    const L = relayLetter(r.label);
    const reg = atlas.add('glyph:' + L, 256, 256, (g, w, h) => paintRelayGlyph(g, w, h, L));
    for (const d of def.doorways) {
      if (d.a !== r.roomId && d.b !== r.roomId) continue;
      const outside = d.a === r.roomId ? d.b : d.a;
      const or = def.rooms[level.roomIndex[outside]!]!;
      const rc = { x: (or.rect.x0 + or.rect.x1) / 2, z: (or.rect.z0 + or.rect.z1) / 2 };
      const nx = d.normalAxis === 'x' ? Math.sign(rc.x - d.at.x) : 0, nz = d.normalAxis === 'z' ? Math.sign(rc.z - d.at.z) : 0;
      if (or.ceiling >= 2.75) rdecals(outside).wall(d.at.x, Math.min(or.ceiling - 0.22, 2.55), d.at.z, nx, nz, 0.34, 0.34, reg);
      else {
        const x = d.normalAxis === 'z' ? d.at.x - (d.width / 2 + 0.35) : d.at.x, z = d.normalAxis === 'x' ? d.at.z - (d.width / 2 + 0.35) : d.at.z;
        if (wallAt(outside, x, z, nx, nz, 0.2)) rdecals(outside).wall(x, 1.3, z, nx, nz, 0.3, 0.3, reg);
      }
      // a big stencilled letter beside the door, chest height: hazard yellow with a black letter, the one shape on
      // that wall that reads in a single flash from 15 m ("this is relay A")
      const big = atlas.add('bigletter:' + L, 256, 320, (g, w, h) => paintRelayLetter(g, w, h, L));
      const BW = 0.62, BH = 0.78, y0 = 0.62, y1 = y0 + BH;
      let placedBig = false;
      for (const extra of [0, 0.5, 1.0]) for (const side of [1, -1]) {
        if (placedBig) break;
        const off = d.width / 2 + 0.2 + BW / 2 + extra;
        const x = d.normalAxis === 'z' ? d.at.x + side * off : d.at.x, z = d.normalAxis === 'x' ? d.at.z + side * off : d.at.z;
        if (!wallAt(outside, x, z, nx, nz, BW / 2 + 0.05)) continue;
        if (!claim(outside, x, z, nx, nz, BW, y0, y1)) continue;
        rdecals(outside).wall(x, (y0 + y1) / 2, z, nx, nz, BW, BH, big);
        placedBig = true;
      }
    }
  }
}

function paintRelayLetter(g: CanvasRenderingContext2D, w: number, h: number, letter: string): void {
  // worn hazard-yellow board, black border band, huge black stencil letter, a small bolt and RELAY underneath
  g.fillStyle = '#d2a41c'; g.fillRect(0, 0, w, h);
  const r = rng(hashStr('bl' + letter));
  g.fillStyle = 'rgba(40,30,10,0.35)';
  for (let k = 0; k < 140; k++) g.fillRect(r() * w, r() * h, 2 + r() * 14, 1 + r() * 5);
  g.strokeStyle = '#121212'; g.lineWidth = w * 0.05; g.strokeRect(w * 0.04, h * 0.03, w * 0.92, h * 0.94);
  g.fillStyle = '#121212';
  g.font = `700 ${h * 0.68}px "DIN Condensed","Arial Narrow",Impact,sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(letter, w * 0.5, h * 0.44);
  g.font = `700 ${h * 0.12}px "DIN Condensed","Arial Narrow",Impact,sans-serif`;
  g.fillText('RELAY', w * 0.5, h * 0.86);
}

function paintRelayGlyph(g: CanvasRenderingContext2D, w: number, h: number, letter: string): void {
  g.fillStyle = '#c9a019'; g.fillRect(0, 0, w, h);
  g.strokeStyle = '#111'; g.lineWidth = w * 0.06; g.strokeRect(w * 0.05, h * 0.05, w * 0.9, h * 0.9);
  // lightning bolt
  g.fillStyle = '#111';
  g.beginPath();
  g.moveTo(w * 0.58, h * 0.12); g.lineTo(w * 0.3, h * 0.55); g.lineTo(w * 0.48, h * 0.55); g.lineTo(w * 0.38, h * 0.88); g.lineTo(w * 0.72, h * 0.42); g.lineTo(w * 0.53, h * 0.42); g.closePath(); g.fill();
  g.font = `700 ${h * 0.3}px "DIN Condensed","Arial Narrow",Impact,sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(letter, w * 0.78, h * 0.76);
}

/** Wall-mounted floor plans drawn from Level data, oriented to the viewer ("forward is up"). */
function buildBoards(level: Level, disposables: { dispose(): void }[]): { roomId: string; mesh: THREE.Group }[] {
  const boards = BOARD_SPOTS.filter((b) => level.roomIndex[b.roomId] !== undefined);
  const out: { roomId: string; mesh: THREE.Group }[] = [];
  const W = BOARD_W, H = BOARD_H;
  for (const b of boards) {
    const c = document.createElement('canvas');
    c.width = 2048; c.height = Math.round(2048 * (H / W));
    paintPlan(c.getContext('2d')!, c.width, c.height, level, { x: -b.nx, z: -b.nz }, { x: b.x + b.nx * 1.2, z: b.z + b.nz * 1.2 });
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
    // printed sheet under scratched perspex: a mid-grey albedo so one flash at 2-3 m reads, not clips
    const mat = new THREE.MeshLambertMaterial({ map: tex, color: 0x9a9a9a }); // matte: no hotspot
    const frameMat = new THREE.MeshStandardMaterial({ color: 0x2b2d2f, roughness: 0.5, metalness: 0.7 });
    const plane = new THREE.PlaneGeometry(W, H);
    const frame = new THREE.BoxGeometry(W + 0.08, H + 0.08, 0.03);
    disposables.push(tex, mat, frameMat, plane, frame);
    const grp = new THREE.Group();
    const fm = new THREE.Mesh(frame, frameMat); fm.position.z = 0.012; fm.castShadow = fm.receiveShadow = true;
    const pm = new THREE.Mesh(plane, mat); pm.position.z = 0.03; pm.receiveShadow = true;
    grp.add(fm, pm);
    grp.position.set(b.x, b.y, b.z);
    grp.rotation.y = Math.atan2(b.nx, b.nz);
    grp.updateMatrixWorld(true);
    out.push({ roomId: b.roomId, mesh: grp });
  }
  return out;
}

function paintPlan(g: CanvasRenderingContext2D, w: number, h: number, level: Level, fwd: { x: number; z: number }, here: { x: number; z: number }): void {
  // drawn for a 90 ms read: heavy outlines, bold fills for what matters, a dozen big names
  const def = level.def;
  const F = '"DIN Condensed","Arial Narrow","Liberation Sans Narrow",Arial,sans-serif';
  const r = { x: -fwd.z, z: fwd.x };
  const P = (x: number, z: number): [number, number] => [x * r.x + z * r.z, -(x * fwd.x + z * fwd.z)];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const room of def.rooms) for (const [x, z] of [[room.rect.x0, room.rect.z0], [room.rect.x1, room.rect.z1], [room.rect.x0, room.rect.z1], [room.rect.x1, room.rect.z0]] as const) {
    const [u, v] = P(x, z); x0 = Math.min(x0, u); x1 = Math.max(x1, u); y0 = Math.min(y0, v); y1 = Math.max(y1, v);
  }
  const top = h * 0.1, bottom = h * 0.08, side = w * 0.03;
  const sc = Math.min((w - 2 * side) / (x1 - x0), (h - top - bottom) / (y1 - y0));
  const ox = side + ((w - 2 * side) - (x1 - x0) * sc) / 2 - x0 * sc, oy = top + ((h - top - bottom) - (y1 - y0) * sc) / 2 - y0 * sc;
  const T = (x: number, z: number): [number, number] => { const [u, v] = P(x, z); return [ox + u * sc, oy + v * sc]; };
  const box = (room: RoomDef): [number, number, number, number] => {
    const a = T(room.rect.x0, room.rect.z0), b = T(room.rect.x1, room.rect.z1);
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])];
  };
  const hatch = (rx: number, ry: number, rw: number, rh: number, col: string, gap: number): void => {
    g.save(); g.beginPath(); g.rect(rx, ry, rw, rh); g.clip();
    g.strokeStyle = col; g.lineWidth = gap * 0.35;
    for (let k = -rh; k < rw + rh; k += gap) { g.beginPath(); g.moveTo(rx + k, ry); g.lineTo(rx + k - rh, ry + rh); g.stroke(); }
    g.restore();
  };
  g.fillStyle = '#d2cec2'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#141516'; g.fillRect(0, 0, w, top * 0.8);
  g.fillStyle = '#ece8dc'; g.textBaseline = 'middle'; g.textAlign = 'left';
  g.font = `700 ${top * 0.46}px ${F}`;
  g.fillText('SUBLEVEL 3  \u2014  FLOOR PLAN', w * 0.03, top * 0.42);
  const relayRooms = new Map(def.relays.map((rl) => [rl.roomId, relayLetter(rl.label)] as const));
  const corridors = new Set(def.rooms.filter((rm) => rm.kind === 'corridor').map((rm) => rm.id));
  for (const room of def.rooms) {
    const [rx, ry, rw, rh] = box(room);
    if (relayRooms.has(room.id)) { g.fillStyle = '#c9a019'; g.fillRect(rx, ry, rw, rh); hatch(rx, ry, rw, rh, 'rgba(20,20,20,0.5)', 34); }
    else if (corridors.has(room.id)) { g.fillStyle = '#7d7b75'; g.fillRect(rx, ry, rw, rh); }
    else if (room.id === def.lift.carRoomId) { g.fillStyle = '#2a6a30'; g.fillRect(rx, ry, rw, rh); }
  }
  g.strokeStyle = '#111'; g.lineWidth = 12;
  for (const room of def.rooms) { const [rx, ry, rw, rh] = box(room); g.strokeRect(rx, ry, rw, rh); }
  g.strokeStyle = '#d2cec2'; g.lineWidth = 16;
  for (const d of def.doorways) {
    const half = d.width / 2;
    const [ax, ay] = d.normalAxis === 'x' ? T(d.at.x, d.at.z - half) : T(d.at.x - half, d.at.z);
    const [bx, by] = d.normalAxis === 'x' ? T(d.at.x, d.at.z + half) : T(d.at.x + half, d.at.z);
    g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx, by); g.stroke();
  }
  // the dozen names that matter, large
  const big: Record<string, string> = { spine: 'THE SPINE', machine_hall: 'MACHINE HALL', flooded_hall: 'PUMP HALL', hydrophone_lab: 'HYDROPHONE LAB', lobby: 'LIFT LOBBY', north_corridor: 'NORTH CORRIDOR', anechoic: 'ANECHOIC', coolant: 'COOLANT', lower_corridor: 'DRAINAGE WALK', control: 'CONTROL', lockers: 'LOCKERS', mess: 'MESS' };
  g.textAlign = 'center';
  for (const room of def.rooms) {
    const name = big[room.id]; if (!name) continue;
    const [rx, ry, rw, rh] = box(room);
    const vertical = rh > rw * 1.8;
    let fs = Math.min(66, (vertical ? rw : rh) * 0.42);
    g.font = `700 ${fs}px ${F}`;
    const span = (vertical ? rh : rw) * 0.9, tw = g.measureText(name).width;
    if (tw > span) { fs *= span / tw; g.font = `700 ${fs}px ${F}`; }
    g.fillStyle = corridors.has(room.id) ? '#f2eee2' : '#111';
    g.save(); g.translate(rx + rw / 2, ry + (relayRooms.has(room.id) ? rh * 0.2 : rh / 2));
    if (vertical) g.rotate(-Math.PI / 2);
    g.fillText(name, 0, 0); g.restore();
  }
  // relay discs, large
  for (const rl of def.relays) {
    const room = def.rooms[level.roomIndex[rl.roomId]!]!;
    const [rx, ry, rw, rh] = box(room);
    const cx = rx + rw / 2, cy = ry + rh * 0.6, rad = Math.min(95, Math.min(rw, rh) * 0.34);
    g.fillStyle = '#a8140a'; g.strokeStyle = '#111'; g.lineWidth = 9;
    g.beginPath(); g.arc(cx, cy, rad, 0, Math.PI * 2); g.fill(); g.stroke();
    g.fillStyle = '#fff'; g.font = `700 ${rad * 1.35}px ${F}`; g.textBaseline = 'middle';
    g.fillText(relayLetter(rl.label), cx, cy + rad * 0.06);
  }
  // lift
  {
    const car = def.rooms[level.roomIndex[def.lift.carRoomId]!]!;
    const [rx, ry, rw, rh] = box(car);
    g.fillStyle = '#1d5a22'; g.font = `700 64px ${F}`;
    const lx = rx + rw / 2, ly = ry - 46 > top ? ry - 46 : ry + rh + 46;
    g.fillText('LIFT', lx, ly);
  }
  // you are here
  {
    const [cx, cy] = T(here.x, here.z);
    g.fillStyle = '#e0180c'; g.strokeStyle = '#111'; g.lineWidth = 6;
    g.beginPath(); g.arc(cx, cy, 34, 0, Math.PI * 2); g.fill(); g.stroke();
    g.strokeStyle = '#e0180c'; g.lineWidth = 10; g.beginPath(); g.arc(cx, cy, 62, 0, Math.PI * 2); g.stroke();
    g.font = `700 76px ${F}`; g.textAlign = 'left';
    const label = 'YOU ARE HERE';
    const tw = g.measureText(label).width;
    const tx = cx + 84 + tw > w - side ? cx - 84 - tw : cx + 84, ty = Math.min(h - bottom - 50, Math.max(top + 50, cy));
    g.fillStyle = '#f2eee2'; g.fillRect(tx - 12, ty - 46, tw + 24, 92);
    g.fillStyle = '#e0180c'; g.fillText(label, tx, ty);
  }
  g.textAlign = 'left'; g.fillStyle = '#111';
  g.font = `700 ${bottom * 0.55}px ${F}`;
  g.fillText('RESTORE RELAYS A, B, C  \u2192  CALL THE LIFT', w * 0.03, h - bottom * 0.5);
}
