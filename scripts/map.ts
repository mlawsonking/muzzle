/**
 * Dumps the M1 level as ASCII (docs/level1-map.txt) and SVG (docs/level1-map.svg).
 * Usage: npm run map
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { getLevel, LEVEL_M1, type FloorMaterial, type PropKind } from '../src/sim';

const level = getLevel(LEVEL_M1);
const def = level.def;
const C = 0.5; // metres per cell
const cols = Math.ceil((def.bounds.x1 - def.bounds.x0) / C), rows = Math.ceil((def.bounds.z1 - def.bounds.z0) / C);
const grid: string[][] = Array.from({ length: rows }, () => Array(cols).fill(' '));
const put = (x: number, z: number, ch: string): void => {
  const c = Math.floor((x - def.bounds.x0) / C), r = Math.floor((z - def.bounds.z0) / C);
  if (r >= 0 && r < rows && c >= 0 && c < cols) grid[r]![c] = ch;
};
const FLOOR: Record<FloorMaterial, string> = { concrete: '.', tile: ',', grate: ':', water: '~' };
const PROP: Record<PropKind, string> = { pillar: 'O', tank: 'T', crate: 'x', shelf: '=', locker: '=', desk: 'd' };

for (const r of level.rooms)
  for (let z = r.rect.z0 + C / 2; z < r.rect.z1; z += C) for (let x = r.rect.x0 + C / 2; x < r.rect.x1; x += C) put(x, z, FLOOR[r.acoustics.floor]);
for (const p of def.props)
  for (let z = p.rect.z0 + 0.01; z < p.rect.z1; z += C / 2) for (let x = p.rect.x0 + 0.01; x < p.rect.x1; x += C / 2) put(x, z, PROP[p.kind]);
const line = (a: { x: number; z: number }, b: { x: number; z: number }, ch: string, inset = 0): void => {
  const L = Math.hypot(b.x - a.x, b.z - a.z);
  for (let t = inset; t <= L - inset; t += C / 4) {
    const k = L ? t / L : 0;
    // walls on the far (max) edge of a room are drawn in the first cell outside it; nudge back inside
    put(a.x + (b.x - a.x) * k - 1e-6, a.z + (b.z - a.z) * k - 1e-6, ch);
  }
};
for (const w of level.walls) line(w.a, w.b, '#');
for (const f of level.doorFrames) {
  const st = def.doorways[f.index]!.door;
  const ch = !st ? ' ' : st.locked ? 'L' : st.initiallyOpen ? '/' : '+';
  line(f.a, f.b, ch, 0.1);
}
for (const h of def.hidingSpots) put(h.pos.x, h.pos.z, 'h');
for (const l of def.leds) put(l.pos.x, l.pos.z, '*');
for (const r of def.relays) put(r.pos.x, r.pos.z, 'R');
put(def.lift.panelPos.x, def.lift.panelPos.z, 'P');
put(def.playerSpawn.pos.x, def.playerSpawn.pos.z, '@');
for (const h of def.hunterSpawns) put(h.pos.x, h.pos.z, 'H');
level.rooms.forEach((r, i) => {
  const label = String(i + 1).padStart(2, '0');
  const cx = (r.rect.x0 + r.rect.x1) / 2 - C, cz = (r.rect.z0 + r.rect.z1) / 2;
  put(cx, cz, label[0]!); put(cx + C, cz, label[1]!);
});

const header = `MUZZLE — ${def.name}  (${def.bounds.x1 - def.bounds.x0} x ${def.bounds.z1 - def.bounds.z0} m; 1 char = ${C} m; +X east ->, +Z south v)`;
const ruler = Array.from({ length: cols }, (_, c) => (c % 20 === 0 ? String((c * C) / 10 % 10) : c % 10 === 0 ? '|' : ' ')).join('');
const body = grid.map((row, r) => `${String(r * C).padStart(5)} ${row.join('')}`).join('\n');
const legend = [
  'Legend: # wall   + closed door   / open door   L locked door   (gap) open arch',
  '        . concrete   , tile   : grate   ~ water (loud)',
  '        O pillar  T tank  x crate  = shelf/locker  d desk   h hiding spot   * LED landmark',
  '        R relay   P lift call panel   @ player spawn   H hunter spawn',
  '',
  'Rooms:',
  ...level.rooms.map((r, i) => {
    const exits = def.doorways.filter((d) => d.a === r.id || d.b === r.id).length;
    const w = r.rect.x1 - r.rect.x0, h = r.rect.z1 - r.rect.z0;
    return `  ${String(i + 1).padStart(2, '0')} ${r.name.padEnd(26)} ${r.id.padEnd(17)} ${r.kind.padEnd(13)} ${`${w}x${h}m`.padEnd(9)} ceil ${r.ceiling}m  floor ${r.acoustics.floor.padEnd(8)} reverb ${r.acoustics.reverb}  exits ${exits}`;
  }),
  '',
  'Relays:', ...def.relays.map((r) => `  ${r.label} at (${r.pos.x}, ${r.pos.z})`),
].join('\n');

mkdirSync('docs', { recursive: true });
writeFileSync('docs/level1-map.txt', `${header}\n      ${ruler}\n${body}\n\n${legend}\n`);

// ---- SVG
const S = 12; // px per metre
const W = (def.bounds.x1 - def.bounds.x0) * S, H = (def.bounds.z1 - def.bounds.z0) * S;
const FILL: Record<FloorMaterial, string> = { concrete: '#3a3a3a', tile: '#45474d', grate: '#33383a', water: '#1f3442' };
const svg: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="-10 -10 ${W + 20} ${H + 20}" width="${W + 20}" height="${H + 20}" font-family="monospace">`,
  `<rect x="-10" y="-10" width="${W + 20}" height="${H + 20}" fill="#111"/>`];
for (const r of level.rooms)
  svg.push(`<rect x="${r.rect.x0 * S}" y="${r.rect.z0 * S}" width="${(r.rect.x1 - r.rect.x0) * S}" height="${(r.rect.z1 - r.rect.z0) * S}" fill="${FILL[r.acoustics.floor]}"/>`);
for (const p of def.props)
  svg.push(`<rect x="${p.rect.x0 * S}" y="${p.rect.z0 * S}" width="${(p.rect.x1 - p.rect.x0) * S}" height="${(p.rect.z1 - p.rect.z0) * S}" fill="#6b6255"/>`);
for (const w of level.walls) svg.push(`<line x1="${w.a.x * S}" y1="${w.a.z * S}" x2="${w.b.x * S}" y2="${w.b.z * S}" stroke="#ddd" stroke-width="2"/>`);
for (const f of level.doorFrames) {
  const st = def.doorways[f.index]!.door;
  const col = !st ? '#4caf50' : st.locked ? '#e53935' : st.initiallyOpen ? '#8bc34a' : '#ffb300';
  svg.push(`<line x1="${f.a.x * S}" y1="${f.a.z * S}" x2="${f.b.x * S}" y2="${f.b.z * S}" stroke="${col}" stroke-width="4"/>`);
}
level.rooms.forEach((r) => {
  const cx = ((r.rect.x0 + r.rect.x1) / 2) * S, cz = ((r.rect.z0 + r.rect.z1) / 2) * S;
  svg.push(`<text x="${cx}" y="${cz}" fill="#ccc" font-size="9" text-anchor="middle">${r.name.replace('&', '&amp;')}</text>`);
});
for (const r of def.relays) svg.push(`<circle cx="${r.pos.x * S}" cy="${r.pos.z * S}" r="6" fill="#ff9800"/><text x="${r.pos.x * S}" y="${r.pos.z * S - 8}" fill="#ff9800" font-size="9" text-anchor="middle">RELAY</text>`);
for (const l of def.leds) svg.push(`<circle cx="${l.pos.x * S}" cy="${l.pos.z * S}" r="2.5" fill="${{ red: '#f44', green: '#4f4', amber: '#fb0', blue: '#48f' }[l.color]}"/>`);
for (const h of def.hidingSpots) svg.push(`<circle cx="${h.pos.x * S}" cy="${h.pos.z * S}" r="3" fill="none" stroke="#9c27b0" stroke-width="1.5"/>`);
svg.push(`<rect x="${def.lift.panelPos.x * S - 3}" y="${def.lift.panelPos.z * S - 3}" width="6" height="6" fill="#e53935"/>`);
svg.push(`<circle cx="${def.playerSpawn.pos.x * S}" cy="${def.playerSpawn.pos.z * S}" r="5" fill="#29b6f6"/><text x="${def.playerSpawn.pos.x * S}" y="${def.playerSpawn.pos.z * S + 16}" fill="#29b6f6" font-size="9" text-anchor="middle">START</text>`);
for (const h of def.hunterSpawns) svg.push(`<circle cx="${h.pos.x * S}" cy="${h.pos.z * S}" r="5" fill="#d50000"/><text x="${h.pos.x * S}" y="${h.pos.z * S + 16}" fill="#d50000" font-size="9" text-anchor="middle">AUDITOR</text>`);
svg.push(`<text x="0" y="${H + 6}" fill="#888" font-size="9">${def.name} — 1 m = ${S}px. Doors: green arch, light-green open, amber closed, red locked. Purple rings: hiding spots.</text>`);
svg.push('</svg>');
writeFileSync('docs/level1-map.svg', svg.join('\n'));
console.log(`wrote docs/level1-map.txt (${cols}x${rows}) and docs/level1-map.svg`);
