/**
 * Route wayfinding, placed by rule from the level graph (see routes.ts for the route rules):
 *  - FACING signs: at the start of every route segment (each doorway entry and each turn) a directory sign on the
 *    wall straight ahead of the reader (over the doorway when the wall ahead is a doorway and there is headroom);
 *    when that wall is > 9 m away, the sign hangs across the room 3.5 m ahead instead.
 *  - JUNCTION signs: in every corridor a route uses, a double-sided sign hangs across the corridor at each cluster of
 *    side doorways (the Spine's branches), each face telling a reader coming that way where everything is.
 *  - BLADE signs: beside every doorway on a route, on both sides, a double-sided blade projects from the wall (so it
 *    reads looking ALONG the corridor) with the targets that go through that door and an arrow toward the door.
 *  - RELAY blades: a big yellow retro-reflective blade with the letter beside every relay-room doorway, outside.
 *  - FLOOR lines from the lobby to each relay room: A solid yellow, B dashed white, C double red-orange (pattern
 *    reads without colour), worn and broken in places, the letter and a chevron stencilled every ~6 m.
 * Every arrow comes from routes.nextDoor + routes.arrowFor. Wall signs go through the shared wall-space claim
 * (plates, plan boards, letter boards, each other) and never over a doorway's marker pip. All of it is decals in the
 * existing per-room decal batches plus backing plates in the existing per-room metal buckets: no new draw calls.
 */
import * as THREE from 'three';
import type { Level, RoomDef } from '../sim';
import { arrowFor, doorPoint, intoRoom, room, signDoor, signedRoutes, wayTargets, type Arrow, type P, type TargetKey, type WayTarget } from './routes';
import type { AtlasRegion, DecalAtlas, DecalBatch } from './signs';
import { hashStr, rng } from './util';

export type WallAt = (roomId: string, x: number, z: number, nx: number, nz: number, margin: number) => boolean;
export type Claim = (roomId: string, x: number, z: number, nx: number, nz: number, w: number, y0: number, y1: number, test?: boolean) => boolean;
/** adds a solid box (metres, centred, rotated ry about Y) to a room's merged geometry */
export type AddBox = (roomId: string, mat: 'metalDark' | 'steel', sx: number, sy: number, sz: number, x: number, y: number, z: number, ry: number) => void;

const FONT = '"DIN Condensed","Arial Narrow","Liberation Sans Narrow","Roboto Condensed",Impact,sans-serif';
const TILE_W = 0.42, TILE_H = 0.3; // metres: a letter box 0.22 m tall reads at 8 m in one flash
const TW = TILE_W, TH = TILE_H;
const ARROW_ORDER: Arrow[] = ['left', 'ahead', 'right', 'back'];
const KEY_ORDER: TargetKey[] = ['A', 'B', 'C', 'LIFT'];
export const ROUTE_STYLE: Record<'A' | 'B' | 'C', { color: string; pattern: 'solid' | 'dashed' | 'double'; lane: number; width: number }> = {
  // lanes (metres, applied to x and z alike) keep shared runs apart and off the centre line under the gun
  A: { color: '#d4a21e', pattern: 'solid', lane: -0.35, width: 0.1 },
  B: { color: '#dcd9cc', pattern: 'dashed', lane: 0.3, width: 0.1 },
  C: { color: '#c9521f', pattern: 'double', lane: 0.6, width: 0.17 },
};

// ------------------------------------------------------------------------------------------------ painting
function wear(g: CanvasRenderingContext2D, w: number, h: number, seed: number, n: number, max: number): void {
  const r = rng(seed);
  g.save();
  g.globalCompositeOperation = 'destination-out';
  for (let k = 0; k < n; k++) { g.globalAlpha = r() * 0.7; g.fillRect(r() * w, r() * h, 1 + r() * max, 1 + r() * max * 0.4); }
  g.restore();
}
function grime(g: CanvasRenderingContext2D, w: number, h: number, seed: number, n: number): void {
  const r = rng(seed);
  for (let k = 0; k < n; k++) { g.fillStyle = `rgba(30,24,14,${r() * 0.22})`; g.beginPath(); g.arc(r() * w, r() * h, 2 + r() * 12, 0, Math.PI * 2); g.fill(); }
}
/** the letter box of a target: A solid, B dashed border, C double border (distinguishable without colour) */
function keyBox(g: CanvasRenderingContext2D, x: number, y: number, bw: number, bh: number, key: TargetKey): void {
  g.save();
  if (key === 'LIFT') {
    g.strokeStyle = '#e6e2d6'; g.lineWidth = bh * 0.07; g.strokeRect(x + 3, y + 3, bw - 6, bh - 6);
    g.fillStyle = '#e6e2d6';
    let size = bh * 0.62; g.font = `700 ${size}px ${FONT}`;
    const tw = g.measureText('LIFT').width; if (tw > bw * 0.84) { size *= (bw * 0.84) / tw; g.font = `700 ${size}px ${FONT}`; }
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('LIFT', x + bw / 2, y + bh * 0.54);
    g.restore(); return;
  }
  const st = ROUTE_STYLE[key];
  g.fillStyle = st.color; g.fillRect(x, y, bw, bh);
  g.strokeStyle = '#121212';
  if (st.pattern === 'dashed') { g.lineWidth = bh * 0.07; g.setLineDash([bh * 0.16, bh * 0.1]); g.strokeRect(x + bh * 0.09, y + bh * 0.09, bw - bh * 0.18, bh - bh * 0.18); g.setLineDash([]); }
  if (st.pattern === 'double') { g.lineWidth = bh * 0.045; g.strokeRect(x + bh * 0.06, y + bh * 0.06, bw - bh * 0.12, bh - bh * 0.12); g.strokeRect(x + bh * 0.15, y + bh * 0.15, bw - bh * 0.3, bh - bh * 0.3); }
  g.fillStyle = '#111';
  g.font = `700 ${bh * 0.78}px ${FONT}`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(key, x + bw / 2, y + bh * 0.55);
  g.restore();
}
/** a fat stencil arrow in a box (cx, cy, size s) */
function arrowGlyph(g: CanvasRenderingContext2D, cx: number, cy: number, s: number, a: Arrow): void {
  g.save();
  g.translate(cx, cy);
  g.fillStyle = '#ebe7da'; g.strokeStyle = '#ebe7da';
  if (a === 'back') {
    // U-turn: down the right, round, up the left with the head pointing down-left... reads as "back the way you came"
    g.lineWidth = s * 0.17; g.lineCap = 'butt';
    g.beginPath(); g.moveTo(s * 0.26, s * 0.42); g.lineTo(s * 0.26, -s * 0.08); g.arc(0, -s * 0.08, s * 0.26, 0, Math.PI, true); g.lineTo(-s * 0.26, s * 0.12); g.stroke();
    g.beginPath(); g.moveTo(-s * 0.48, s * 0.1); g.lineTo(-s * 0.04, s * 0.1); g.lineTo(-s * 0.26, s * 0.46); g.closePath(); g.fill();
    g.restore(); return;
  }
  const rot = a === 'left' ? Math.PI : a === 'ahead' ? -Math.PI / 2 : 0;
  g.rotate(rot);
  // right-pointing arrow
  g.beginPath();
  g.moveTo(-s * 0.46, -s * 0.12); g.lineTo(s * 0.06, -s * 0.12); g.lineTo(s * 0.06, -s * 0.36); g.lineTo(s * 0.48, 0);
  g.lineTo(s * 0.06, s * 0.36); g.lineTo(s * 0.06, s * 0.12); g.lineTo(-s * 0.46, s * 0.12); g.closePath(); g.fill();
  g.restore();
}
export function paintRouteTile(g: CanvasRenderingContext2D, w: number, h: number, key: TargetKey, a: Arrow): void {
  g.fillStyle = '#1b1e1c'; g.fillRect(0, 0, w, h);
  g.strokeStyle = 'rgba(200,196,180,0.25)'; g.lineWidth = 3; g.strokeRect(4, 4, w - 8, h - 8);
  const pad = h * 0.1, bh = h - 2 * pad, bw = key === 'LIFT' ? w * 0.56 : bh * 0.86;
  // arrows pointing left sit on the left of the letter, everything else on the right (as real signs do)
  const leftArrow = a === 'left' || a === 'back';
  const bx = leftArrow ? w - pad - bw : pad;
  keyBox(g, bx, pad, bw, bh, key);
  const ax = leftArrow ? (pad + (w - pad - bw)) / 2 : (bx + bw + w) / 2;
  arrowGlyph(g, ax, h / 2, Math.min(bh, (w - bw - pad * 2) * 0.95), a);
  grime(g, w, h, hashStr(key + a), 26);
  wear(g, w, h, hashStr(a + key) + 7, 160, 8);
}
export function paintRelayBlade(g: CanvasRenderingContext2D, w: number, h: number, letter: string): void {
  g.fillStyle = '#d4a51c'; g.fillRect(0, 0, w, h);
  g.strokeStyle = '#111'; g.lineWidth = w * 0.07; g.strokeRect(w * 0.06, w * 0.06, w * 0.88, h - w * 0.12);
  g.fillStyle = '#111'; g.textAlign = 'center'; g.textBaseline = 'middle';
  if (letter) {
    g.font = `700 ${h * 0.11}px ${FONT}`; g.fillText('RELAY', w / 2, h * 0.14);
    g.font = `700 ${h * 0.62}px ${FONT}`; g.fillText(letter, w / 2, h * 0.58);
  } else {
    // a floor with one unlettered relay (The Descent): RELAY, large, read down the blade
    g.save(); g.translate(w / 2, h * 0.47); g.rotate(-Math.PI / 2);
    g.font = `700 ${w * 0.5}px ${FONT}`; g.fillText('RELAY', 0, 0); g.restore();
  }
  // the bolt under the letter
  g.beginPath(); const s = h * 0.09, cx = w / 2, cy = h * 0.9;
  g.moveTo(cx + s * 0.2, cy - s); g.lineTo(cx - s * 0.5, cy + s * 0.1); g.lineTo(cx, cy + s * 0.1); g.lineTo(cx - s * 0.2, cy + s); g.lineTo(cx + s * 0.5, cy - s * 0.1); g.lineTo(cx, cy - s * 0.1); g.closePath(); g.fill();
  grime(g, w, h, hashStr('rb' + letter), 30);
  wear(g, w, h, hashStr('rbw' + letter), 140, 8);
}
/** floor stripe, painted along v (1 m of line per texture) */
export function paintStripe(g: CanvasRenderingContext2D, w: number, h: number, key: 'A' | 'B' | 'C'): void {
  const st = ROUTE_STYLE[key];
  g.clearRect(0, 0, w, h);
  g.fillStyle = st.color; g.globalAlpha = 0.88;
  if (st.pattern === 'solid') g.fillRect(0, 0, w, h);
  if (st.pattern === 'dashed') g.fillRect(0, h * 0.05, w, h * 0.55);
  if (st.pattern === 'double') { g.fillRect(0, 0, w * 0.32, h); g.fillRect(w * 0.68, 0, w * 0.32, h); }
  g.globalAlpha = 1;
  wear(g, w, h, hashStr('stripe' + key), 420, 14);
}
/** floor stencil: chevron (pointing up = the way to the relay) over the letter */
export function paintFloorKey(g: CanvasRenderingContext2D, w: number, h: number, key: 'A' | 'B' | 'C'): void {
  const st = ROUTE_STYLE[key];
  g.clearRect(0, 0, w, h);
  g.fillStyle = st.color; g.globalAlpha = 0.85;
  g.beginPath(); g.moveTo(w * 0.12, h * 0.36); g.lineTo(w * 0.5, h * 0.06); g.lineTo(w * 0.88, h * 0.36); g.lineTo(w * 0.88, h * 0.48); g.lineTo(w * 0.5, h * 0.2); g.lineTo(w * 0.12, h * 0.48); g.closePath(); g.fill();
  g.font = `700 ${h * 0.5}px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(key, w / 2, h * 0.75);
  g.globalAlpha = 1;
  wear(g, w, h, hashStr('fk' + key), 260, 10);
}

// ------------------------------------------------------------------------------------------------ placement
/** Wall space shared by every sign on a floor: where a wall is, and a claim so nothing overlaps. */
export function wallSpace(level: Level): { wallAt: WallAt; claim: Claim } {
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
  // barred openings (DoorwayDef.barred, The Descent's grille) are a view through the wall: nothing is ever placed
  // over them, on either side, floor to above the header
  level.def.doorways.forEach((d) => {
    if (!d.barred) return;
    const nx = d.normalAxis === 'x' ? 1 : 0, nz = d.normalAxis === 'z' ? 1 : 0;
    for (const roomId of [d.a, d.b]) claim(roomId, d.at.x, d.at.z, nx, nz, d.width + 0.1, -1, 99);
  });
  return { wallAt, claim };
}

interface Item { key: TargetKey; arrow: Arrow }
export interface RouteSignReport { facing: number; hanging: number; junction: number; junctionAt: string[]; blades: number; relayBlades: number; stripes: number; unplaced: string[] }

export function buildRouteSigns(level: Level, atlas: DecalAtlas, decals: (roomId: string) => DecalBatch, rdecals: (roomId: string) => DecalBatch,
  wallAt: WallAt, claim: Claim, addBox: AddBox): RouteSignReport {
  const def = level.def;
  const nav = level.nav(0.3);
  const walk = (p: P): boolean => nav.isWalkable(p);
  const routes = signedRoutes(level, walk);
  const targets = wayTargets(level);
  const report: RouteSignReport = { facing: 0, hanging: 0, junction: 0, junctionAt: [], blades: 0, relayBlades: 0, stripes: 0, unplaced: [] };
  const tile = (key: TargetKey, a: Arrow): AtlasRegion => atlas.add(`rt:${key}:${a}`, 256, 184, (g, w, h) => paintRouteTile(g, w, h, key, a));
  const pipY = (di: number, rm: RoomDef): number => Math.min((level.doorFrames.find((f) => f.index === di)?.height ?? 2.2) + 0.22, rm.ceiling - 0.1);

  const doorMemo = new Map<string, number | null>();
  const doorFor = (roomId: string, t: WayTarget): number | null => {
    const k = roomId + '>' + t.key;
    if (!doorMemo.has(k)) doorMemo.set(k, signDoor(level, routes, roomId, t));
    return doorMemo.get(k)!;
  };
  /** what a reader at p (in roomId) facing f is told */
  const itemsFor = (roomId: string, p: P, f: P, only?: (t: WayTarget, door: number) => boolean): Item[] => {
    const out: Item[] = [];
    for (const t of targets) {
      // in the target's own room (a relay hall, the lift lobby): toward the panel itself
      if (t.roomId === roomId) { if (!only) out.push({ key: t.key, arrow: arrowFor(p, f, t.stand) }); continue; }
      const d = doorFor(roomId, t);
      if (d === null || (only && !only(t, d))) continue;
      out.push({ key: t.key, arrow: arrowFor(p, f, doorPoint(def.doorways[d]!)) });
    }
    return out.sort((a, b) => ARROW_ORDER.indexOf(a.arrow) - ARROW_ORDER.indexOf(b.arrow) || KEY_ORDER.indexOf(a.key) - KEY_ORDER.indexOf(b.key));
  };

  /** tiles laid out cols x rows on a surface: centre c, facing n (toward the reader), right = (n.z, -n.x) */
  const tiles = (batch: DecalBatch, items: Item[], cols: number, c: THREE.Vector3, n: THREE.Vector3, k = 1): void => {
    const right = new THREE.Vector3(n.z, 0, -n.x);
    const TILE_W = k * TW, TILE_H = k * TH;
    const rows = Math.ceil(items.length / cols);
    items.forEach((it, i) => {
      const col = i % cols, row = Math.floor(i / cols);
      const inRow = Math.min(cols, items.length - row * cols);
      const dx = (col - (inRow - 1) / 2) * TILE_W, dy = ((rows - 1) / 2 - row) * TILE_H;
      const p = c.clone().addScaledVector(right, dx); p.y += dy;
      batch.quad(p, n, right, TILE_W, TILE_H, tile(it.key, it.arrow));
    });
  };

  // ---------------------------------------------------------------- facing (wall) and hanging signs
  const seen = new Set<string>();
  const hangs: { roomId: string; x: number; z: number; fx: number; fz: number }[] = [];
  const isCorridorAlong = (rm: RoomDef, d: P): boolean => {
    if (rm.kind !== 'corridor') return false;
    const longX = rm.rect.x1 - rm.rect.x0 > rm.rect.z1 - rm.rect.z0;
    return longX ? Math.abs(d.x) > 0.5 : Math.abs(d.z) > 0.5;
  };
  const hangSign = (roomId: string, cx: number, cz: number, faces: { f: P; items: Item[] }[]): boolean => {
    const rm = room(level, roomId);
    const n = Math.max(...faces.map((x) => x.items.length));
    if (!n) return false;
    const across = Math.abs(faces[0]!.f.x) > 0.5 ? rm.rect.z1 - rm.rect.z0 : rm.rect.x1 - rm.rect.x0;
    const cols = n * TILE_W + 0.1 <= across - 0.5 ? n : 2;
    // seen from far down the room, a hanging panel must not cover the doorway marker pips beyond it (pip line
    // ~2.42 m, its top ~2.55 m at 20 m): it hangs with its bottom above 2.56 m; under a lower ceiling the tiles
    // shrink (to 0.75) and it hangs as high as it can
    const rows = Math.ceil(n / cols);
    const k = Math.max(0.75, Math.min(1, (rm.ceiling - 0.06 - 2.56 - 0.06) / (rows * TILE_H)));
    const W = cols * TILE_W * k + 0.06, H = rows * TILE_H * k + 0.06;
    const yc = Math.max(Math.min(rm.ceiling - 0.06 - H / 2, 2.56 + H / 2), Math.min(2.4, rm.ceiling - 0.06 - H / 2));
    const f0 = faces[0]!.f;
    // the panel spans across the reader's view: keep all of it inside the room (a route that runs along a wall, as
    // from a doorway in the side wall, would otherwise hang it half through that wall)
    const halfX = Math.abs(f0.x) > 0.5 ? 0.05 : W / 2 + 0.05, halfZ = Math.abs(f0.x) > 0.5 ? W / 2 + 0.05 : 0.05;
    if (rm.rect.x1 - rm.rect.x0 < 2 * halfX || rm.rect.z1 - rm.rect.z0 < 2 * halfZ) return false;
    cx = Math.min(rm.rect.x1 - halfX, Math.max(rm.rect.x0 + halfX, cx));
    cz = Math.min(rm.rect.z1 - halfZ, Math.max(rm.rect.z0 + halfZ, cz));
    const ry = Math.atan2(f0.x, f0.z);
    addBox(roomId, 'metalDark', W, H, 0.03, cx, yc, cz, ry);
    // two hanger rods to the ceiling
    const rx = f0.z, rz = -f0.x, top = rm.ceiling - (yc + H / 2);
    for (const s of [-1, 1]) addBox(roomId, 'steel', 0.018, top, 0.018, cx + rx * s * (W / 2 - 0.08), yc + H / 2 + top / 2, cz + rz * s * (W / 2 - 0.08), 0);
    for (const face of faces) {
      if (!face.items.length) continue;
      const nrm = new THREE.Vector3(-face.f.x, 0, -face.f.z); // toward the reader
      tiles(decals(roomId), face.items, cols, new THREE.Vector3(cx + nrm.x * 0.017, yc, cz + nrm.z * 0.017), nrm, k);
    }
    hangs.push({ roomId, x: cx, z: cz, fx: f0.x, fz: f0.z });
    return true;
  };
  /** a sign on the wall the reader at p (facing d) looks at; returns false if no free wall within reach */
  const placedWall: { roomId: string; nx: number; nz: number; x: number; z: number; what: string }[] = [];
  const wallSign = (roomId: string, p: P, d: P, items: Item[]): boolean => {
    const rm = room(level, roomId);
    const n = { x: -d.x, z: -d.z };
    const what = items.map((i) => i.key + i.arrow).join(',');
    // the same message on the same wall within 3 m is already there (two routes reach this wall from nearby)
    if (placedWall.some((w) => w.roomId === roomId && w.nx === n.x && w.nz === n.z && w.what === what && Math.hypot(w.x - p.x, w.z - p.z) < 3)) return true;
    placedWall.push({ roomId, nx: n.x, nz: n.z, x: p.x, z: p.z, what });
    const wx = d.x > 0.5 ? rm.rect.x1 : d.x < -0.5 ? rm.rect.x0 : p.x, wz = d.z > 0.5 ? rm.rect.z1 : d.z < -0.5 ? rm.rect.z0 : p.z;
    const along = Math.abs(n.z) > 0.5 ? 'x' : 'z';
    const at = (o: number): P => (along === 'x' ? { x: wx + o, z: wz } : { x: wx, z: wz + o });
    const put = (o: number, cols: number, y0: number): boolean => {
      const rows = Math.ceil(items.length / cols), W = Math.min(cols, items.length) * TILE_W + 0.05, H = rows * TILE_H + 0.05;
      const q = at(o);
      if (!wallAt(roomId, q.x, q.z, n.x, n.z, W / 2 + 0.05)) return false;
      if (y0 + H > rm.ceiling - 0.05) return false;
      if (!claim(roomId, q.x, q.z, n.x, n.z, W, y0, y0 + H)) return false;
      addBox(roomId, 'metalDark', W, H, 0.015, q.x + n.x * 0.008, y0 + H / 2, q.z + n.z * 0.008, Math.atan2(n.x, n.z));
      tiles(decals(roomId), items, cols, new THREE.Vector3(q.x + n.x * 0.017, y0 + H / 2, q.z + n.z * 0.017), new THREE.Vector3(n.x, 0, n.z));
      return true;
    };
    // the wall straight ahead is a doorway: over it, clear of its marker pip, when there is headroom
    const gap = def.doorways.findIndex((dw) => !dw.barred && (dw.a === roomId || dw.b === roomId) && (along === 'x' ? Math.abs(dw.at.z - wz) < 1e-6 && Math.abs(dw.at.x - wx) < dw.width / 2 + 0.05 && dw.normalAxis === 'z' : Math.abs(dw.at.x - wx) < 1e-6 && Math.abs(dw.at.z - wz) < dw.width / 2 + 0.05 && dw.normalAxis === 'x'));
    if (gap >= 0) {
      const dw = def.doorways[gap]!;
      const o = along === 'x' ? dw.at.x - wx : dw.at.z - wz;
      // the gap's own lintel: centre the sign over the door (its pip sits at pipY, a halo ~0.16 m around it)
      const y0 = pipY(gap, rm) + 0.2;
      const W = items.length * TILE_W + 0.05;
      const q = at(o);
      if (y0 + TILE_H + 0.05 <= rm.ceiling - 0.05 && claim(roomId, q.x, q.z, n.x, n.z, W, y0, y0 + TILE_H + 0.05)) {
        addBox(roomId, 'metalDark', W, TILE_H + 0.05, 0.015, q.x + n.x * 0.008, y0 + (TILE_H + 0.05) / 2, q.z + n.z * 0.008, Math.atan2(n.x, n.z));
        tiles(decals(roomId), items, items.length, new THREE.Vector3(q.x + n.x * 0.017, y0 + (TILE_H + 0.05) / 2, q.z + n.z * 0.017), new THREE.Vector3(n.x, 0, n.z));
        return true;
      }
    }
    for (const cols of items.length > 2 ? [items.length, 2] : [items.length]) {
      for (let k = 0; k <= 10; k++) for (const s of k ? [1, -1] : [1]) if (put(s * k * 0.3, cols, 1.74)) return true;
    }
    return false;
  };

  // ---------------------------------------------------------------- corridor junctions (both directions)
  const routeRooms = new Set(routes.flatMap((r) => r.legs.map((l) => l.roomId)));
  for (const rm of def.rooms) {
    if (rm.kind !== 'corridor' || !routeRooms.has(rm.id)) continue;
    const longX = rm.rect.x1 - rm.rect.x0 > rm.rect.z1 - rm.rect.z0;
    const ax = (q: P): number => (longX ? q.x : q.z);
    const mid = longX ? (rm.rect.z0 + rm.rect.z1) / 2 : (rm.rect.x0 + rm.rect.x1) / 2;
    const lo = longX ? rm.rect.x0 : rm.rect.z0, hi = longX ? rm.rect.x1 : rm.rect.z1;
    const side = def.doorways.filter((dw) => !dw.barred && (dw.a === rm.id || dw.b === rm.id) && (longX ? dw.normalAxis === 'z' : dw.normalAxis === 'x')).map((dw) => ax(dw.at)).sort((a, b) => a - b);
    const clusters: number[][] = [];
    for (const c of side) { const last = clusters[clusters.length - 1]; if (last && c - last[last.length - 1]! <= 3.5) last.push(c); else clusters.push([c]); }
    for (const cl of clusters) {
      // one double-sided panel over the junction, but not within 1.2 m of a doorway's centre (its marker pip: in
      // the Spine the panel also hangs above the pip line; in the low North Corridor it cannot quite), moved
      // outward (away from the corridor's middle) when it has to move
      const pt = (u: number): P => (longX ? { x: u, z: mid } : { x: mid, z: u });
      const c0 = (cl[0]! + cl[cl.length - 1]!) / 2;
      const out = c0 < (lo + hi) / 2 ? -1 : 1;
      let c = c0;
      for (let k = 1; k <= 12 && side.some((dx) => Math.abs(c - dx) < 1.2); k++) {
        const a1 = c0 + out * k * 0.25, a2 = c0 - out * k * 0.25;
        c = side.every((dx) => Math.abs(a1 - dx) >= 1.2) ? a1 : side.every((dx) => Math.abs(a2 - dx) >= 1.2) ? a2 : c0;
      }
      c = Math.min(hi - 0.9, Math.max(lo + 0.9, c));
      const fP = longX ? { x: 1, z: 0 } : { x: 0, z: 1 }, fN = { x: -fP.x, z: -fP.z };
      const faces = [
        // read at the panel: its own junction's doors are turns, anything further on is ahead
        { f: fP, items: itemsFor(rm.id, pt(c - 1), fP) },
        { f: fN, items: itemsFor(rm.id, pt(c + 1), fN) },
      ];
      if (hangSign(rm.id, pt(c).x, pt(c).z, faces)) { report.junction++; report.junctionAt.push(`${rm.id}@${c.toFixed(2)}`); }
    }
  }

  // ---------------------------------------------------------------- blade signs at route doorways, relay blades
  const routeDoors = new Set<number>();
  for (const r of routes) for (const l of r.legs) if (l.exit !== null) routeDoors.add(l.exit);
  const relayRoomOf = (id: string): string | null => (def.relays.some((r) => r.roomId === id) ? id : null);
  const blade = (roomId: string, di: number, h: number, proj: number, paintFaces: (n: THREE.Vector3, c: THREE.Vector3, towardWallLeft: boolean) => void, topY: number): boolean => {
    const dw = def.doorways[di]!, rm = room(level, roomId);
    const m = intoRoom(level, dw, roomId); // wall normal on this side
    const tx = dw.normalAxis === 'z' ? 1 : 0, tz = dw.normalAxis === 'x' ? 1 : 0; // along the wall
    const y1 = Math.min(rm.ceiling - 0.08, topY), y0 = y1 - h;
    // a door in the END wall of a corridor: a blade there would be edge-on to everyone looking down the corridor,
    // so the sign goes flat on the end wall beside the door instead, facing them
    const longX = rm.rect.x1 - rm.rect.x0 > rm.rect.z1 - rm.rect.z0;
    if (rm.kind === 'corridor' && (dw.normalAxis === 'x') === longX) {
      for (const s of [1, -1]) for (const extra of [0, 0.3, 0.6]) {
        const off = dw.width / 2 + 0.12 + proj / 2 + extra;
        const jx = dw.at.x + tx * s * off, jz = dw.at.z + tz * s * off;
        if (!wallAt(roomId, jx, jz, m.x, m.z, proj / 2 + 0.03)) continue;
        if (!claim(roomId, jx, jz, m.x, m.z, proj, y0, y1)) continue;
        addBox(roomId, 'metalDark', proj, h, 0.015, jx + m.x * 0.008, (y0 + y1) / 2, jz + m.z * 0.008, Math.atan2(m.x, m.z));
        const n = new THREE.Vector3(m.x, 0, m.z), right = new THREE.Vector3(n.z, 0, -n.x);
        const doorDir = new THREE.Vector3(-tx * s, 0, -tz * s);
        paintFaces(n, new THREE.Vector3(jx + n.x * 0.017, (y0 + y1) / 2, jz + n.z * 0.017), doorDir.dot(right) < 0);
        return true;
      }
      // no wall beside it: a blade after all (read from across the threshold)
    }
    for (const s of [1, -1]) {
      const off = dw.width / 2 + 0.16;
      const jx = dw.at.x + tx * s * off, jz = dw.at.z + tz * s * off;
      if (!wallAt(roomId, jx, jz, m.x, m.z, 0.06)) continue;
      if (!claim(roomId, jx, jz, m.x, m.z, 0.12, y0, y1)) continue;
      const cx = jx + m.x * (proj / 2 + 0.02), cz = jz + m.z * (proj / 2 + 0.02), cy = (y0 + y1) / 2;
      addBox(roomId, 'metalDark', 0.025, h, proj, cx, cy, cz, Math.atan2(m.x, m.z));
      addBox(roomId, 'steel', 0.05, 0.05, 0.06, jx + m.x * 0.03, y1 - 0.06, jz + m.z * 0.03, 0); // bracket
      addBox(roomId, 'steel', 0.05, 0.05, 0.06, jx + m.x * 0.03, y0 + 0.06, jz + m.z * 0.03, 0);
      for (const fs of [1, -1]) {
        const n = new THREE.Vector3(tx * fs, 0, tz * fs);
        // the door is at -s along the wall from the jamb: left or right for a reader looking at this face
        const right = new THREE.Vector3(n.z, 0, -n.x);
        const doorDir = new THREE.Vector3(-tx * s, 0, -tz * s);
        paintFaces(n, new THREE.Vector3(cx + n.x * 0.017, cy, cz + n.z * 0.017), doorDir.dot(right) < 0);
      }
      return true;
    }
    return false;
  };
  for (const r of def.relays) {
    const L = (/Relay\s+([A-Z])\b/i.exec(r.label)?.[1] ?? '').toUpperCase();
    const reg = atlas.add('rblade:' + L, 200, 340, (g, w, h) => paintRelayBlade(g, w, h, L));
    def.doorways.forEach((dw, di) => {
      if (dw.a !== r.roomId && dw.b !== r.roomId) return;
      const outside = dw.a === r.roomId ? dw.b : dw.a;
      const rm = room(level, outside);
      const BW = 0.5, BH = 0.85;
      const ok = blade(outside, di, BH, BW + 0.02, (n, c) => {
        rdecals(outside).quad(c, n, new THREE.Vector3(n.z, 0, -n.x), BW, BH, reg);
      }, Math.min(rm.ceiling - 0.08, 2.95));
      if (ok) report.relayBlades++; else report.unplaced.push(`relay blade ${dw.id}`);
    });
  }

  for (const di of routeDoors) {
    const dw = def.doorways[di]!;
    for (const [here, there] of [[dw.a, dw.b], [dw.b, dw.a]] as const) {
      const rm = room(level, here);
      if (rm.kind === 'anechoic' || rm.kind === 'lift' || !routeRooms.has(here)) continue;
      if (relayRoomOf(there)) continue; // outside a relay room: the relay blade below
      const m = intoRoom(level, dw, here);
      const p = { x: dw.at.x + m.x * 1.0, z: dw.at.z + m.z * 1.0 };
      const its = itemsFor(here, p, m, (_t, d) => d === di).map((it) => it.key);
      if (!its.length) continue;
      const H = its.length * TILE_H + 0.06;
      const ok = blade(here, di, H, TILE_W + 0.04, (n, c, left) => {
        tiles(decals(here), its.map((k) => ({ key: k, arrow: left ? 'left' : 'right' })), 1, c, n);
      }, 2.62);
      if (ok) report.blades++; else report.unplaced.push(`blade ${dw.id}:${here}`);
    }
  }
  // ---------------------------------------------------------------- facing signs last: they take what wall is left
  for (const r of routes) for (const leg of r.legs) {
    const rm = room(level, leg.roomId);
    if (rm.kind === 'anechoic' || rm.kind === 'lift') continue;
    for (let i = 0; i < leg.pts.length - 1; i++) {
      const a = leg.pts[i]!, b = leg.pts[i + 1]!;
      const L = Math.hypot(b.x - a.x, b.z - a.z);
      if (L < 0.5) continue;
      const d = { x: (b.x - a.x) / L, z: (b.z - a.z) / L };
      if (isCorridorAlong(rm, d)) continue; // corridors: the junction signs below
      const p = { x: a.x + d.x * Math.min(0.8, L / 2), z: a.z + d.z * Math.min(0.8, L / 2) };
      const key = `${leg.roomId}|${Math.round(p.x)}|${Math.round(p.z)}|${Math.round(d.x)}|${Math.round(d.z)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const items = itemsFor(leg.roomId, p, d);
      if (!items.length) continue;
      const D = d.x > 0.5 ? rm.rect.x1 - p.x : d.x < -0.5 ? p.x - rm.rect.x0 : d.z > 0.5 ? rm.rect.z1 - p.z : p.z - rm.rect.z0;
      if (D <= 9) {
        if (wallSign(leg.roomId, p, d, items)) report.facing++;
        else report.unplaced.push(`wall ${key}`);
      } else {
        const s = Math.min(3.5, L - 0.5);
        const hx = p.x + d.x * s, hz = p.z + d.z * s;
        if (hangs.some((h) => h.roomId === leg.roomId && Math.hypot(h.x - hx, h.z - hz) < 3 && h.fx * d.x + h.fz * d.z > 0.9)) continue;
        const ri = itemsFor(leg.roomId, { x: hx - d.x * 4, z: hz - d.z * 4 }, d);
        if (hangSign(leg.roomId, hx, hz, [{ f: d, items: ri }])) report.hanging++;
      }
    }
  }

  // ---------------------------------------------------------------- floor lines: lobby -> each relay room
  for (const r of routes) {
    if (r.from !== 'START' || r.to === 'LIFT') continue;
    const key = r.to as 'A' | 'B' | 'C';
    const st = ROUTE_STYLE[key];
    const stripe = atlas.add('stripe:' + key, 64, 256, (g, w, h) => paintStripe(g, w, h, key));
    const fkey = atlas.add('fkey:' + key, 128, 192, (g, w, h) => paintFloorKey(g, w, h, key));
    const rnd = rng(hashStr('route' + key));
    const pts: { p: P; roomId: string }[] = [];
    for (const l of r.legs) for (const p of l.pts) pts.push({ p: { x: p.x + st.lane, z: p.z + st.lane }, roomId: l.roomId });
    let sinceKey = 4.0, skipped = false, total = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!.p, b = pts[i]!.p, roomId = pts[i]!.roomId;
      const L = Math.hypot(b.x - a.x, b.z - a.z);
      if (L < 1e-3) continue;
      const rm = room(level, roomId);
      if (rm.acoustics.floor === 'water') continue; // the flooded hall: under water (the relay blades mark its doors)
      const d = { x: (b.x - a.x) / L, z: (b.z - a.z) / L };
      // run the corner a stripe-width on so the line has no notch
      for (let s = 0; s < L; s += 1) {
        const len = Math.min(1, L - s) + (s + 1 >= L ? st.width / 2 : 0);
        const cx = a.x + d.x * (s + len / 2), cz = a.z + d.z * (s + len / 2);
        const here = def.rooms.find((q) => cx >= q.rect.x0 && cx <= q.rect.x1 && cz >= q.rect.z0 && cz <= q.rect.z1)?.id ?? roomId;
        total += len; sinceKey += len;
        if (sinceKey >= 6 && L - s > 1.2 && s > 0.3) {
          sinceKey = 0;
          decals(here).floor(cx, cz, d.x, d.z, 0.34, 0.5, fkey, 0.0065);
          continue;
        }
        // worn through in places: about one metre in nine, never two in a row
        if (!skipped && total > 3 && rnd() < 0.11) { skipped = true; continue; }
        skipped = false;
        decals(here).floor(cx, cz, d.x, d.z, st.width, len, { ...stripe, v1: stripe.v0 + (stripe.v1 - stripe.v0) * len }, 0.006);
        report.stripes++;
      }
    }
  }
  return report;
}
