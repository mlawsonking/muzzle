/**
 * The near-empty HUD: an interact prompt (with a thin hold arc for relays), a transient objective line,
 * and the first-minute onboarding lines. No ammo counter, no crosshair, no map: the gun's tritium sights are the HUD.
 * Everything is small, dim and slow-fading so it never works as a light source.
 */
import { recordOnboarded, loadMeta } from '../game/meta';
import type { SimEvent, World } from '../sim';
import { h } from './dom';

const ARC_R = 7;
const ARC_LEN = 2 * Math.PI * ARC_R;

interface Line { text: string; dur: number; start: number }

/** Onboarding steps, taught in order as the player does things. */
type Step = { text: string; done: (w: World, o: Onboarding) => boolean; minShow: number; maxShow?: number };
interface Onboarding { look: number; startX: number; startZ: number; fired: boolean; hit: boolean; lastYaw: number; lastPitch: number }

const STEPS: Step[] = [
  { text: 'Move the mouse to look.', minShow: 2.5, done: (_w, o) => o.look > 1.2 },
  { text: 'W A S D to move.   Shift runs. C crouches. Quiet is slow.', minShow: 3, done: (w, o) => Math.hypot(w.player.pos.x - o.startX, w.player.pos.z - o.startZ) > 2.5 },
  { text: 'You are not alone down here. It hears you.', minShow: 5, maxShow: 5, done: () => true },
  { text: 'Click to fire. The flash is the only light you have.', minShow: 3, done: (_w, o) => o.fired },
  { text: 'Every shot tells it where you are. A hit only stops it for a moment.', minShow: 6, maxShow: 6, done: () => true },
];

export class Hud {
  readonly el: HTMLElement;
  private prompt: HTMLElement;
  private promptText: HTMLElement;
  private arc: SVGCircleElement;
  private arcWrap: SVGSVGElement;
  private objective: HTMLElement;
  private teach: HTMLElement;
  private lastPrompt = '';
  private lastArc = -1;
  private objLines: Line[] = [];
  private objShown = '';
  private teachShown = '';
  private teaching = false;
  private stepIdx = 0;
  private stepStart = 0;
  private ob: Onboarding = { look: 0, startX: 0, startZ: 0, fired: false, hit: false, lastYaw: 0, lastPitch: 0 };
  private introShown = false;
  private worldRef: World | null = null;

  constructor() {
    const NS = 'http://www.w3.org/2000/svg';
    this.arcWrap = document.createElementNS(NS, 'svg');
    this.arcWrap.setAttribute('viewBox', '0 0 20 20');
    this.arcWrap.setAttribute('class', 'arc');
    this.arcWrap.setAttribute('aria-hidden', 'true');
    const track = document.createElementNS(NS, 'circle');
    this.arc = document.createElementNS(NS, 'circle');
    for (const c of [track, this.arc]) { c.setAttribute('cx', '10'); c.setAttribute('cy', '10'); c.setAttribute('r', String(ARC_R)); }
    track.setAttribute('class', 'track');
    this.arc.setAttribute('class', 'fill');
    this.arc.setAttribute('stroke-dasharray', `${ARC_LEN} ${ARC_LEN}`);
    this.arcWrap.append(track, this.arc);
    this.promptText = h('span');
    this.prompt = h('div', { class: 'prompt' }, this.arcWrap, this.promptText);
    this.objective = h('div', { class: 'objective', role: 'status', 'aria-live': 'polite' });
    this.teach = h('div', { class: 'teach', role: 'status', 'aria-live': 'polite' });
    this.el = h('div', { class: 'hud' }, this.objective, this.prompt, this.teach);
  }

  /** a new night (world replaced) */
  begin(world: World): void {
    this.worldRef = world;
    this.objLines = [];
    this.introShown = false;
    this.teaching = !loadMeta().onboarded;
    this.stepIdx = 0;
    this.stepStart = world.time;
    const p = world.player;
    this.ob = { look: 0, startX: p.pos.x, startZ: p.pos.z, fired: false, hit: false, lastYaw: p.yaw, lastPitch: p.pitch };
    this.setText(this.objective, '', 'objShown');
    this.setText(this.teach, '', 'teachShown');
    this.setPrompt('', -1);
  }

  /** queue an objective line; lines play one after another, the queue never grows past three */
  private say(text: string, seconds: number): void {
    if (this.objLines.length >= 3) this.objLines.splice(1, 1);
    this.objLines.push({ text, dur: seconds, start: -1 });
  }

  update(world: World, events: readonly SimEvent[]): void {
    if (world !== this.worldRef) this.begin(world);
    const now = world.time;
    const total = world.relays.length;

    // ---- objective line (event driven)
    if (!this.introShown && now > 3.5) { this.introShown = true; this.say('Three relays. Then the lift.', 5); }
    for (const e of events) {
      if (e.type === 'relay' && e.state === 'thrown') {
        const done = world.relays.filter((r) => r.thrown).length;
        this.say(`Relay ${done} of ${total}`, 4);
        if (done === total) this.say('Call the lift', 5);
      } else if (e.type === 'lift' && e.phase === 'denied') {
        const left = total - world.relays.filter((r) => r.thrown).length;
        this.say(`No power. ${left} relay${left === 1 ? '' : 's'} left.`, 3.5);
      } else if (e.type === 'lift' && e.phase === 'open') {
        this.objLines = [];
        this.say('Board', 6);
      } else if (e.type === 'shot') this.ob.fired = true;
      else if (e.type === 'hunter-hit') this.ob.hit = true;
    }
    let objText = '';
    if (world.lift.phase === 'moving') {
      // countdown: visible at the call, at 30 and 20, then continuously for the last 10 s
      const eta = Math.max(0, Math.ceil(world.lift.eta));
      const sinceCall = now - world.lift.calledAt;
      if (sinceCall < 5 || (eta <= 30 && eta > 27) || (eta <= 20 && eta > 17) || eta <= 10) objText = `The lift is coming. ${eta}`;
    }
    if (!objText) {
      let cur = this.objLines[0];
      if (cur && cur.start < 0) cur.start = now;
      // 1 s of darkness between lines so each one reads as new
      while (cur && now - cur.start >= cur.dur) { this.objLines.shift(); cur = this.objLines[0]; if (cur) cur.start = now + 1; }
      objText = cur && now >= cur.start ? cur.text : '';
    }
    this.setText(this.objective, objText, 'objShown');

    // ---- onboarding
    const p = world.player;
    this.ob.look += Math.abs(angleDiff(p.yaw, this.ob.lastYaw)) + Math.abs(p.pitch - this.ob.lastPitch);
    this.ob.lastYaw = p.yaw; this.ob.lastPitch = p.pitch;
    let teachText = '';
    if (this.teaching && now > 1.5) {
      const step = STEPS[this.stepIdx];
      if (step) {
        const shown = now - Math.max(this.stepStart, 1.5);
        const finished = shown >= step.minShow && step.done(world, this.ob);
        if (finished || (step.maxShow !== undefined && shown >= step.maxShow)) {
          this.stepIdx++;
          this.stepStart = now + 1.2; // a breath between lines
          if (this.stepIdx >= STEPS.length) { this.teaching = false; recordOnboarded(); }
        } else teachText = step.text;
        if (now < this.stepStart) teachText = '';
      }
    }
    this.setText(this.teach, teachText, 'teachShown');

    // ---- interact prompt
    const it = p.interact;
    let label = '';
    let arc = -1;
    if (p.alive && world.phase === 'playing') {
      if (it.kind === 'door') {
        const d = world.doors.find((x) => x.doorwayId === it.targetId);
        label = d?.locked ? 'locked' : d?.open ? 'E  close' : 'E  open';
      } else if (it.kind === 'relay') {
        label = 'hold E  throw relay';
        arc = it.progress;
      } else if (it.kind === 'lift-panel') {
        label = world.lift.phase === 'moving' ? 'the lift is coming' : world.lift.phase === 'open' ? '' : 'E  call the lift';
      }
    }
    this.setPrompt(label, arc);
  }

  private setText(el: HTMLElement, text: string, key: 'objShown' | 'teachShown'): void {
    if (this[key] === text) return;
    this[key] = text;
    if (text) { el.textContent = text; el.classList.add('on'); } else el.classList.remove('on'); // keep the old text while it fades
  }

  private setPrompt(label: string, arc: number): void {
    if (label !== this.lastPrompt) {
      this.lastPrompt = label;
      if (label) { this.promptText.textContent = label; this.prompt.classList.add('on'); } else this.prompt.classList.remove('on');
    }
    const a = arc < 0 ? -1 : Math.round(arc * 100) / 100;
    if (a !== this.lastArc) {
      this.lastArc = a;
      this.arcWrap.style.display = a < 0 ? 'none' : '';
      this.arc.setAttribute('stroke-dashoffset', String(ARC_LEN * (1 - Math.max(0, a))));
    }
  }
}

function angleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}
