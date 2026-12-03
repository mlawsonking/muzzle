/**
 * Canvas-painted signage and environmental story decals, packed into one atlas and drawn as a
 * single merged mesh of quads (one draw call). Only a flash can make them readable.
 */
import * as THREE from 'three';
import { rng } from './util';

export interface AtlasRegion { u0: number; v0: number; u1: number; v1: number }

export class DecalAtlas {
  readonly canvas: HTMLCanvasElement;
  readonly g: CanvasRenderingContext2D;
  private readonly shelves: { y: number; h: number; x: number }[] = [];
  private bottom = 0;
  readonly regions = new Map<string, AtlasRegion>();
  constructor(readonly size: number) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = size; this.canvas.height = size * 2; // tall: shelves grow downward
    this.g = this.canvas.getContext('2d')!;
    this.g.clearRect(0, 0, size, size * 2);
  }
  /** allocate w x h logical px (scaled for the atlas size), shelf-packed, and paint it */
  add(key: string, w: number, h: number, paint: (g: CanvasRenderingContext2D, w: number, h: number) => void): AtlasRegion {
    const ex = this.regions.get(key);
    if (ex) return ex;
    const k = this.size / 2048;
    const pw = Math.round(w * k), ph = Math.round(h * k);
    let shelf = this.shelves.filter((s) => s.h >= ph && s.x + pw + 2 <= this.size).sort((a, b) => a.h - b.h)[0];
    if (!shelf) {
      if (this.bottom + ph > this.size * 2) throw new Error('decal atlas full: ' + key + ' ' + JSON.stringify(this.shelves));
      shelf = { y: this.bottom, h: ph, x: 0 };
      this.shelves.push(shelf);
      this.bottom += ph + 2;
    }
    const x = shelf.x, y = shelf.y;
    shelf.x += pw + 2;
    const g = this.g;
    g.save();
    g.translate(x, y);
    g.beginPath(); g.rect(0, 0, pw, ph); g.clip();
    g.scale(k, k);
    paint(g, w, h);
    g.restore();
    const H = this.size * 2;
    const r: AtlasRegion = { u0: x / this.size, v0: 1 - (y + ph) / H, u1: (x + pw) / this.size, v1: 1 - y / H };
    this.regions.set(key, r);
    return r;
  }
  texture(): THREE.CanvasTexture {
    const t = new THREE.CanvasTexture(this.canvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    return t;
  }
}

const STENCIL_FONT = '"DIN Condensed","Arial Narrow","Liberation Sans Narrow","Roboto Condensed",Impact,"Helvetica Neue",Arial,sans-serif';
const HAND_FONT = '"Comic Neue","Segoe Print","Bradley Hand","Marker Felt","Liberation Mono",monospace';

/** Spray-stencil text: letters with stencil bridges, overspray speckle and the odd drip. */
export function paintStencil(g: CanvasRenderingContext2D, w: number, h: number, text: string, color: string, seed: number, bold = true): void {
  const r = rng(seed);
  g.clearRect(0, 0, w, h);
  let size = h * 0.78;
  g.font = `${bold ? '700' : '400'} ${size}px ${STENCIL_FONT}`;
  const tw = g.measureText(text).width;
  if (tw > w * 0.94) { size *= (w * 0.94) / tw; g.font = `${bold ? '700' : '400'} ${size}px ${STENCIL_FONT}`; }
  g.textAlign = 'center'; g.textBaseline = 'middle';
  // overspray halo
  g.save();
  g.filter = `blur(${Math.max(1, size * 0.04)}px)`;
  g.globalAlpha = 0.25; g.fillStyle = color;
  g.fillText(text, w / 2, h / 2);
  g.restore();
  g.fillStyle = color; g.globalAlpha = 0.92;
  g.fillText(text, w / 2, h / 2);
  g.globalAlpha = 1;
  // stencil bridges: erase thin vertical gaps through each letter's middle band
  g.save();
  g.globalCompositeOperation = 'destination-out';
  const tw2 = g.measureText(text).width;
  const x0 = w / 2 - tw2 / 2, n = text.length;
  for (let i = 0; i < n; i++) {
    if (text[i] === ' ') continue;
    const cx = x0 + (i + 0.5) * (tw2 / n);
    g.fillRect(cx - size * 0.025, h / 2 - size * 0.08, size * 0.05, size * 0.16);
  }
  // paint wear: random erased flecks
  for (let k = 0; k < 220; k++) { g.globalAlpha = r() * 0.8; g.fillRect(r() * w, r() * h, 1 + r() * size * 0.05, 1 + r() * size * 0.03); }
  g.restore();
  // drips
  g.fillStyle = color;
  for (let k = 0; k < 5; k++) {
    const x = x0 + r() * tw2, y = h / 2 + size * 0.3;
    g.globalAlpha = 0.6; g.fillRect(x, y, Math.max(1.5, size * 0.02), r() * size * 0.5);
  }
  g.globalAlpha = 1;
}

/** Engraved/printed door plate: dark plate, white text, room code. */
export function paintPlate(g: CanvasRenderingContext2D, w: number, h: number, code: string, name: string): void {
  g.fillStyle = '#1d2a2c'; g.fillRect(0, 0, w, h);
  g.strokeStyle = '#7d8a86'; g.lineWidth = 5; g.strokeRect(6, 6, w - 12, h - 12);
  g.fillStyle = '#d8d5c8';
  g.textBaseline = 'middle'; g.textAlign = 'left';
  g.font = `700 ${h * 0.26}px ${STENCIL_FONT}`;
  g.fillText(code, 22, h * 0.3);
  let size = h * 0.4;
  g.font = `700 ${size}px ${STENCIL_FONT}`;
  const tw = g.measureText(name).width;
  if (tw > w - 44) { size *= (w - 44) / tw; g.font = `700 ${size}px ${STENCIL_FONT}`; }
  g.fillText(name, 22, h * 0.68);
  // screws
  g.fillStyle = '#8a8f8a';
  for (const [x, y] of [[16, 16], [w - 16, 16], [16, h - 16], [w - 16, h - 16]] as const) { g.beginPath(); g.arc(x, y, 4, 0, Math.PI * 2); g.fill(); }
  // grime
  const r = rng(name.length * 31 + code.length);
  for (let k = 0; k < 60; k++) { g.fillStyle = `rgba(20,16,10,${r() * 0.3})`; g.beginPath(); g.arc(r() * w, r() * h, r() * 14, 0, Math.PI * 2); g.fill(); }
}

/** Warning placard: yellow, black border and text lines. */
export function paintWarning(g: CanvasRenderingContext2D, w: number, h: number, lines: string[], seed: number): void {
  const r = rng(seed);
  g.fillStyle = '#c9a019'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#111'; g.fillRect(0, 0, w, h * 0.06); g.fillRect(0, h * 0.94, w, h * 0.06);
  g.textAlign = 'center'; g.textBaseline = 'middle';
  const lh = (h * 0.8) / lines.length;
  lines.forEach((l, i) => {
    let size = lh * (i === 0 ? 0.75 : 0.55);
    g.font = `700 ${size}px ${STENCIL_FONT}`;
    const tw = g.measureText(l).width;
    if (tw > w * 0.9) { size *= (w * 0.9) / tw; g.font = `700 ${size}px ${STENCIL_FONT}`; }
    g.fillText(l, w / 2, h * 0.1 + lh * (i + 0.5));
  });
  // weathering
  for (let k = 0; k < 400; k++) { g.fillStyle = `rgba(40,30,10,${r() * 0.25})`; g.fillRect(r() * w, r() * h, r() * 8, r() * 8); }
  g.globalCompositeOperation = 'destination-out';
  for (let k = 0; k < 40; k++) { g.globalAlpha = r() * 0.6; g.beginPath(); g.arc(r() * w, r() * h, r() * 10, 0, Math.PI * 2); g.fill(); }
  g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
}

/** Handwriting in marker: jittered glyphs, uneven pressure. */
export function paintHand(g: CanvasRenderingContext2D, w: number, h: number, lines: string[], color: string, seed: number): void {
  const r = rng(seed);
  g.clearRect(0, 0, w, h);
  g.fillStyle = color; g.strokeStyle = color;
  g.textBaseline = 'middle';
  const lh = h / lines.length;
  lines.forEach((l, li) => {
    let x = w * 0.04 + r() * 10;
    const size = lh * 0.62;
    for (const ch of l) {
      g.save();
      g.font = `700 ${size * (0.9 + r() * 0.2)}px ${HAND_FONT}`;
      g.translate(x, lh * (li + 0.5) + (r() - 0.5) * size * 0.12 + li * 3);
      g.rotate((r() - 0.5) * 0.12 - 0.03);
      g.globalAlpha = 0.75 + r() * 0.25;
      g.fillText(ch, 0, 0);
      g.restore();
      x += g.measureText(ch).width * 1.02 + size * 0.04;
      if (x > w * 0.98) break;
    }
  });
  g.globalAlpha = 1;
}

/** Scratched tally marks (bright scratches through paint). */
export function paintTally(g: CanvasRenderingContext2D, w: number, h: number, count: number, seed: number): void {
  const r = rng(seed);
  g.clearRect(0, 0, w, h);
  g.strokeStyle = 'rgba(28,24,20,0.85)'; g.lineCap = 'round';
  let x = 14, row = 0;
  for (let i = 0; i < count; i++) {
    const gi = i % 5;
    const y0 = 12 + row * (h / 3), y1 = y0 + h / 3 - 24;
    g.lineWidth = 5 + r() * 3;
    if (gi < 4) { g.beginPath(); g.moveTo(x + (r() - 0.5) * 4, y0 + r() * 5); g.lineTo(x + (r() - 0.5) * 6, y1 - r() * 5); g.stroke(); x += 16 + r() * 4; }
    else { g.beginPath(); g.moveTo(x - 60, y1 - 8); g.lineTo(x + 4, y0 + 10); g.stroke(); x += 22; }
    if (x > w - 30 && gi === 4) { x = 14; row++; }
  }
}

/** Dried drag marks: two long smears, darker at the start, fading, broken. Dark brown, not red. */
export function paintDrag(g: CanvasRenderingContext2D, w: number, h: number, seed: number): void {
  const r = rng(seed);
  g.clearRect(0, 0, w, h);
  for (const lane of [0.36, 0.64]) {
    for (let k = 0; k < 900; k++) {
      const t = k / 900;
      const y = t * h;
      const x = lane * w + Math.sin(t * 9 + lane * 10) * w * 0.05 + (r() - 0.5) * w * 0.05;
      const a = (0.06 + 0.12 * (1 - t)) * (r() < 0.1 ? 0.2 : 1);
      g.fillStyle = `rgba(${38 + r() * 12},${20 + r() * 6},${14},${a})`;
      g.fillRect(x - w * 0.07, y, w * (0.08 + r() * 0.06), 3 + r() * 6);
    }
  }
  // a smudged hand-shaped blot partway
  g.fillStyle = 'rgba(30,16,10,0.35)';
  g.beginPath(); g.ellipse(w * 0.3, h * 0.72, w * 0.08, h * 0.02, 0.3, 0, Math.PI * 2); g.fill();
}

export function paintHandprint(g: CanvasRenderingContext2D, w: number, h: number, seed: number): void {
  const r = rng(seed);
  g.clearRect(0, 0, w, h);
  g.fillStyle = 'rgba(36,18,12,0.75)';
  g.beginPath(); g.ellipse(w * 0.5, h * 0.62, w * 0.22, h * 0.2, 0, 0, Math.PI * 2); g.fill();
  const fingers = [[-0.2, 0.3, 0.28], [-0.07, 0.22, 0.34], [0.07, 0.22, 0.34], [0.19, 0.3, 0.27], [0.3, 0.58, 0.2]] as const;
  for (const [dx, y, len] of fingers) {
    g.save(); g.translate(w * (0.5 + dx), h * y + h * 0.15); g.rotate(dx * 1.4);
    g.beginPath(); g.ellipse(0, -h * len * 0.4, w * 0.055, h * len * 0.5, 0, 0, Math.PI * 2); g.fill(); g.restore();
  }
  // downward smear: the hand slid
  for (let k = 0; k < 160; k++) { g.fillStyle = `rgba(36,18,12,${0.03 + r() * 0.05})`; g.fillRect(w * (0.3 + r() * 0.4), h * 0.6 + r() * h * 0.4, 3, 6 + r() * 20); }
}

export function paintArrow(g: CanvasRenderingContext2D, w: number, h: number, color: string, label: string, left: boolean, seed: number): void {
  paintStencil(g, w, h, left ? `◀ ${label}` : `${label} ▶`, color, seed);
}

export function paintFloorLine(g: CanvasRenderingContext2D, w: number, h: number, seed: number): void {
  const r = rng(seed);
  g.clearRect(0, 0, w, h);
  g.fillStyle = 'rgba(196,150,30,0.85)';
  g.fillRect(0, h * 0.2, w, h * 0.6);
  g.globalCompositeOperation = 'destination-out';
  for (let k = 0; k < 900; k++) { g.globalAlpha = r(); g.fillRect(r() * w, r() * h, 2 + r() * 20, 1 + r() * 4); }
  g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
}

export function paintStain(g: CanvasRenderingContext2D, w: number, h: number, seed: number): void {
  const r = rng(seed);
  g.clearRect(0, 0, w, h);
  // water stain running down from the top edge with tide lines
  for (let ring = 0; ring < 4; ring++) {
    g.strokeStyle = `rgba(60,40,20,${0.25 - ring * 0.04})`;
    g.lineWidth = 2 + r() * 2;
    g.beginPath();
    const cx = w / 2, rad = w * (0.2 + ring * 0.08);
    for (let a = 0; a <= Math.PI; a += 0.08) {
      const rr = rad * (1 + (r() - 0.5) * 0.15);
      g.lineTo(cx + Math.cos(a) * rr, Math.sin(a) * rr * (h / w) * 2.4);
    }
    g.stroke();
  }
  const grd = g.createLinearGradient(0, 0, 0, h);
  grd.addColorStop(0, 'rgba(40,28,16,0.45)'); grd.addColorStop(1, 'rgba(40,28,16,0)');
  g.fillStyle = grd;
  for (let k = 0; k < 14; k++) { const x = w * 0.2 + r() * w * 0.6; g.fillRect(x, 0, 3 + r() * 10, h * (0.3 + r() * 0.7)); }
}

/** Collects decal quads and merges them into one mesh. */
export class DecalBatch {
  private readonly pos: number[] = []; private readonly nor: number[] = []; private readonly uv: number[] = [];
  /**
   * Quad centred at c, facing n (unit), with `right` along the surface (unit, perpendicular to n),
   * size w x h metres, textured with region r.
   */
  quad(c: THREE.Vector3, n: THREE.Vector3, right: THREE.Vector3, w: number, h: number, r: AtlasRegion, lift = 0.004): void {
    const up = new THREE.Vector3().crossVectors(n, right).normalize();
    const o = c.clone().addScaledVector(n, lift);
    const hw = w / 2, hh = h / 2;
    const p = (sx: number, sy: number): THREE.Vector3 => o.clone().addScaledVector(right, sx * hw).addScaledVector(up, sy * hh);
    const v = [p(-1, -1), p(1, -1), p(1, 1), p(-1, 1)];
    const uvs = [[r.u0, r.v0], [r.u1, r.v0], [r.u1, r.v1], [r.u0, r.v1]];
    for (const k of [0, 1, 2, 0, 2, 3]) {
      this.pos.push(v[k]!.x, v[k]!.y, v[k]!.z);
      this.nor.push(n.x, n.y, n.z);
      this.uv.push(uvs[k]![0]!, uvs[k]![1]!);
    }
  }
  /** wall decal: n is the horizontal wall normal (x, z); right is derived so text reads correctly */
  wall(x: number, y: number, z: number, nx: number, nz: number, w: number, h: number, r: AtlasRegion): void {
    this.quad(new THREE.Vector3(x, y, z), new THREE.Vector3(nx, 0, nz), new THREE.Vector3(nz, 0, -nx), w, h, r);
  }
  /** floor decal; `along` = direction (x, z) the top of the texture points to */
  floor(x: number, z: number, ax: number, az: number, w: number, h: number, r: AtlasRegion, y = 0): void {
    const l = Math.hypot(ax, az);
    const up = new THREE.Vector3(ax / l, 0, az / l);
    const n = new THREE.Vector3(0, 1, 0);
    const right = new THREE.Vector3().crossVectors(up, n).normalize();
    this.quad(new THREE.Vector3(x, y, z), n, right, w, h, r, 0.006);
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    return g;
  }
  get empty(): boolean { return this.pos.length === 0; }
}
