/**
 * ?debug=1 only (Game constructs this only when opts.debug is set; nothing else references it).
 *  F3 (or `)  text overlay: fps / frame ms, sim tick, player room, hunter mode/distance/alert, objective, plus
 *              the optional getDebugInfo() of the renderer and audio engine.
 *  M           top-down map: rooms, doors, props, relays, lift panel, player, hunter (+ target), recent sounds.
 */
import type { Renderer, AudioEngine } from '../game/contracts';
import type { SimEvent, SoundSource, World } from '../sim';

export interface DebugOverlay {
  update(world: World, events: readonly SimEvent[], now: number): void;
  readonly textOn: boolean;
  readonly mapOn: boolean;
  setText(on: boolean): void;
  setMap(on: boolean): void;
  dispose(): void;
}

interface GameLike { renderer: Renderer; audio: AudioEngine; screen: string; stepPaused: boolean }
interface Ping { x: number; z: number; loud: number; src: SoundSource; kind: string; t: number }

const SOUND_COLOR: Record<SoundSource, string> = { player: '230,180,90', hunter: '240,80,70', world: '110,160,230' };
const PING_LIFE = 3; // seconds (wall clock)

function fmtInfo(v: unknown): string {
  // keep each section to a dozen short lines so one chatty engine cannot bury the rest
  const clip = (t: string): string => t.split('\n').slice(0, 14).map((l) => (l.length > 96 ? l.slice(0, 95) + '…' : l)).join('\n');
  return clip(fmtRaw(v));
}
function fmtRaw(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  try {
    return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k}: ${typeof x === 'number' ? (Number.isInteger(x) ? x : x.toFixed(2)) : typeof x === 'object' ? JSON.stringify(x) : String(x)}`).join('\n');
  } catch { return String(v); }
}

export function createDebugOverlay(game: GameLike): DebugOverlay {
  const ac = new AbortController();
  const panel = document.createElement('pre');
  panel.setAttribute('aria-hidden', 'true');
  panel.style.cssText = 'position:fixed;top:8px;right:8px;margin:0;padding:8px 10px;max-width:420px;max-height:calc(100vh - 16px);overflow:hidden;'
    + 'background:rgba(0,0,0,.72);color:#9fd59f;font:11px/1.35 ui-monospace,Menlo,Consolas,monospace;z-index:20;pointer-events:none;white-space:pre-wrap;display:none';
  const map = document.createElement('canvas');
  map.setAttribute('aria-hidden', 'true');
  map.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:19;pointer-events:none;display:none;background:rgba(0,0,0,.8);border:1px solid #333';
  document.body.append(panel, map);

  let textOn = false; // hidden until F3, so automated screenshots stay clean
  let mapOn = false;
  const frames: number[] = [];
  let lastFrame = -1;
  let lastText = -1;
  const pings: Ping[] = [];

  const apply = (): void => { panel.style.display = textOn ? 'block' : 'none'; map.style.display = mapOn ? 'block' : 'none'; };
  apply();
  window.addEventListener('keydown', (e) => {
    if (e.code === 'F3' || e.code === 'Backquote') { e.preventDefault(); textOn = !textOn; apply(); }
    else if (e.code === 'KeyM' && !e.ctrlKey && !e.metaKey && !e.altKey) { mapOn = !mapOn; apply(); }
  }, { signal: ac.signal });

  function drawMap(world: World, nowS: number): void {
    const lvl = world.level, b = lvl.def.bounds;
    const maxW = Math.min(window.innerWidth * 0.55, 760), maxH = window.innerHeight * 0.62;
    const s = Math.min(maxW / (b.x1 - b.x0), maxH / (b.z1 - b.z0));
    const W = Math.round((b.x1 - b.x0) * s), H = Math.round((b.z1 - b.z0) * s);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (map.width !== W * dpr || map.height !== H * dpr) { map.width = W * dpr; map.height = H * dpr; map.style.width = `${W}px`; map.style.height = `${H}px`; }
    const g = map.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const X = (x: number): number => (x - b.x0) * s, Z = (z: number): number => (z - b.z0) * s;
    g.font = '9px ui-monospace,monospace';
    // rooms
    for (const r of lvl.def.rooms) {
      const here = r.id === world.player.roomId;
      g.fillStyle = r.acoustics.floor === 'water' ? 'rgba(40,70,110,.35)' : here ? 'rgba(80,80,60,.35)' : 'rgba(255,255,255,.035)';
      g.fillRect(X(r.rect.x0), Z(r.rect.z0), (r.rect.x1 - r.rect.x0) * s, (r.rect.z1 - r.rect.z0) * s);
      if ((r.rect.x1 - r.rect.x0) * s > g.measureText(r.name).width + 6) { g.fillStyle = 'rgba(200,200,200,.35)'; g.fillText(r.name, X(r.rect.x0) + 3, Z(r.rect.z0) + 10); }
    }
    // walls
    g.strokeStyle = 'rgba(200,200,200,.55)'; g.lineWidth = 1; g.beginPath();
    for (const w of lvl.walls) { g.moveTo(X(w.a.x), Z(w.a.z)); g.lineTo(X(w.b.x), Z(w.b.z)); }
    g.stroke();
    // props
    g.fillStyle = 'rgba(160,150,130,.35)';
    for (const p of lvl.def.props) g.fillRect(X(p.rect.x0), Z(p.rect.z0), (p.rect.x1 - p.rect.x0) * s, (p.rect.z1 - p.rect.z0) * s);
    // doors
    for (const d of world.doors) {
      const f = lvl.doorFrames[d.index];
      if (!f || !f.hasDoor) continue;
      g.strokeStyle = d.locked ? 'rgb(220,70,60)' : d.open ? 'rgba(120,200,120,.5)' : 'rgb(230,200,90)';
      g.lineWidth = d.open ? 1 : 3;
      g.setLineDash(d.open ? [2, 3] : []);
      g.beginPath(); g.moveTo(X(f.a.x), Z(f.a.z)); g.lineTo(X(f.b.x), Z(f.b.z)); g.stroke();
    }
    g.setLineDash([]);
    // relays + lift panel
    lvl.def.relays.forEach((r, i) => {
      const st = world.relays[i];
      g.fillStyle = st?.thrown ? 'rgb(110,220,120)' : 'rgb(230,170,60)';
      g.fillRect(X(r.pos.x) - 4, Z(r.pos.z) - 4, 8, 8);
      g.fillText(r.label ?? r.id, X(r.pos.x) + 6, Z(r.pos.z) + 3);
    });
    const lp = lvl.def.lift.panelPos;
    g.strokeStyle = world.lift.phase === 'unpowered' ? 'rgb(150,150,150)' : 'rgb(110,220,120)';
    g.lineWidth = 2; g.strokeRect(X(lp.x) - 4, Z(lp.z) - 4, 8, 8);
    // sounds
    for (let i = pings.length - 1; i >= 0; i--) {
      const p = pings[i]!;
      const age = nowS - p.t;
      if (age > PING_LIFE) { pings.splice(i, 1); continue; }
      const k = age / PING_LIFE;
      // radius ~ distance at which it falls to ~40 dB in the open (rough, visual only)
      const reach = Math.min(70, Math.pow(10, (p.loud - 40) / 20));
      g.strokeStyle = `rgba(${SOUND_COLOR[p.src]},${(1 - k) * 0.8})`;
      g.lineWidth = 1;
      g.beginPath(); g.arc(X(p.x), Z(p.z), Math.max(2, reach * s * (0.25 + 0.75 * k)), 0, Math.PI * 2); g.stroke();
      if (age < 1.2) { g.fillStyle = `rgba(${SOUND_COLOR[p.src]},${1 - age / 1.2})`; g.fillText(p.kind, X(p.x) + 4, Z(p.z) - 4); }
    }
    // hunters
    for (const hu of world.hunters) {
      const hx = X(hu.pos.x), hz = Z(hu.pos.z);
      if (hu.targetPos) {
        g.strokeStyle = 'rgba(240,80,70,.5)'; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(hx, hz); g.lineTo(X(hu.targetPos.x), Z(hu.targetPos.z)); g.stroke(); g.setLineDash([]);
        g.beginPath(); g.moveTo(X(hu.targetPos.x) - 4, Z(hu.targetPos.z) - 4); g.lineTo(X(hu.targetPos.x) + 4, Z(hu.targetPos.z) + 4);
        g.moveTo(X(hu.targetPos.x) + 4, Z(hu.targetPos.z) - 4); g.lineTo(X(hu.targetPos.x) - 4, Z(hu.targetPos.z) + 4); g.stroke();
      }
      g.fillStyle = 'rgb(240,80,70)';
      g.beginPath(); g.arc(hx, hz, Math.max(3, hu.radius * s), 0, Math.PI * 2); g.fill();
      g.strokeStyle = 'rgb(240,80,70)'; g.lineWidth = 2; g.beginPath(); g.moveTo(hx, hz);
      g.lineTo(hx - Math.sin(hu.facing) * 10, hz - Math.cos(hu.facing) * 10); g.stroke();
      g.fillText(`${hu.mode} ${hu.alert.toFixed(2)}`, hx + 7, hz + 12);
    }
    // player
    const p = world.player, px = X(p.pos.x), pz = Z(p.pos.z);
    g.fillStyle = 'rgb(240,240,220)';
    g.beginPath(); g.arc(px, pz, 3.5, 0, Math.PI * 2); g.fill();
    g.strokeStyle = 'rgb(240,240,220)'; g.lineWidth = 2; g.beginPath(); g.moveTo(px, pz);
    g.lineTo(px - Math.sin(p.yaw) * 12, pz - Math.cos(p.yaw) * 12); g.stroke();
    g.fillStyle = 'rgba(200,200,200,.6)';
    g.fillText('M: map   F3: text', W - 92, H - 6);
  }

  return {
    get textOn() { return textOn; },
    get mapOn() { return mapOn; },
    setText(on) { textOn = on; apply(); },
    setMap(on) { mapOn = on; apply(); },
    update(world, events, now) {
      if (lastFrame >= 0) { frames.push(now - lastFrame); if (frames.length > 60) frames.shift(); }
      lastFrame = now;
      const nowS = now / 1000;
      for (const e of events) if (e.type === 'sound') pings.push({ x: e.sound.pos.x, z: e.sound.pos.z, loud: e.sound.loudness, src: e.sound.source, kind: e.sound.kind, t: nowS });
      if (pings.length > 200) pings.splice(0, pings.length - 200);
      if (mapOn) drawMap(world, nowS);
      if (!textOn || now - lastText < 250) return;
      lastText = now;
      const avg = frames.length ? frames.reduce((a, b) => a + b, 0) / frames.length : 0;
      const worst = frames.length ? Math.max(...frames) : 0;
      const p = world.player, hu = world.hunters[0];
      const lines = [
        `fps ${avg > 0 ? (1000 / avg).toFixed(0) : '-'}   frame ${avg.toFixed(1)} ms (worst ${worst.toFixed(1)})`,
        `screen ${game.screen}${game.stepPaused ? ' [stepPaused]' : ''}   phase ${world.phase}   seed ${world.seed}`,
        `tick ${world.tick}   t ${world.time.toFixed(2)} s`,
        `player ${p.pos.x.toFixed(2)}, ${p.pos.z.toFixed(2)}  room ${p.roomId ?? '-'}  ${p.mode}  noise ${p.noise.toFixed(2)}  stam ${p.stamina.toFixed(2)}`,
        `gun mag ${p.weapon.mag}${p.weapon.reloading ? ' reloading' : ''}  shots ${world.stats.shots}  hits ${world.stats.hunterHits}`,
        hu ? `hunter ${hu.mode}  dist ${Math.hypot(hu.pos.x - p.pos.x, hu.pos.z - p.pos.z).toFixed(1)} m  alert ${hu.alert.toFixed(2)}  room ${hu.roomId ?? '-'}` : 'hunter -',
        hu ? `brain ${world.brains[0]?.name ?? '?'}` : '',
        `objective relays ${world.relays.filter((r) => r.thrown).length}/${world.relays.length}  lift ${world.lift.phase}${world.lift.phase === 'moving' ? ` eta ${world.lift.eta.toFixed(1)}` : ''}`,
      ];
      try { const r = fmtInfo(game.renderer.getDebugInfo?.()); if (r) lines.push('', '[renderer]', r); } catch (e) { lines.push('', `[renderer] getDebugInfo threw: ${String(e)}`); }
      try { const a = fmtInfo(game.audio.getDebugInfo?.()); if (a) lines.push('', '[audio]', a); } catch (e) { lines.push('', `[audio] getDebugInfo threw: ${String(e)}`); }
      lines.push('', 'F3 text   M map');
      panel.textContent = lines.filter((l, i) => l !== '' || i > 0).join('\n');
    },
    dispose() { ac.abort(); panel.remove(); map.remove(); },
  };
}
