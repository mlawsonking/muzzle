/**
 * The near-empty HUD: an interact prompt (with a thin hold arc for relays), a transient objective line
 * (a dim lift countdown that stays up for the whole wait), and the onboarding lines (src/ui/coach.ts).
 * No ammo counter, no crosshair, no map: the gun's tritium sights are the HUD.
 * Everything is small, dim and slow-fading so it never works as a light source.
 */
import { HINT_IDS, loadMeta, recordHintSeen, type HintId } from '../game/meta';
import { descentOf, type SimEvent, type World } from '../sim';
import { Coach, objectiveLine } from './coach';
import { DESCENT_TEXT } from './descent-lines';
import { h } from './dom';

const ARC_R = 7;
const ARC_LEN = 2 * Math.PI * ARC_R;

interface Line { text: string; dur: number; start: number; beat?: boolean }

/** 'Relay B (Machine Hall)', 2, 3 -> 'RELAY B RESTORED · 2 OF 3' */
export function relayRestoredLine(label: string, done: number, total: number): string {
  const letter = /Relay\s+([A-Z])/i.exec(label)?.[1]?.toUpperCase();
  return `${letter ? `RELAY ${letter}` : 'RELAY'} RESTORED · ${done} OF ${total}`;
}

const seenHints = (): HintId[] => { const m = loadMeta(); return HINT_IDS.filter((id) => m.hints[id]); };

export class Hud {
  readonly el: HTMLElement;
  private prompt: HTMLElement;
  private promptText: HTMLElement;
  private arc: SVGCircleElement;
  private arcWrap: SVGSVGElement;
  private objective: HTMLElement;
  private teach: HTMLElement;
  /** full-screen black for The Descent's fades (a failed beat, the lift going down), with at most one line */
  private curtain: HTMLElement;
  private curtainText: HTMLElement;
  private lastPrompt = '';
  private lastArc = -1;
  private objLines: Line[] = [];
  private objShown = '';
  private objDim = false;
  private objBeat = false;
  private teachShown = '';
  private introShown = false;
  /** sim time until which the lift countdown is drawn at full (not dim) strength */
  private countdownLoudUntil = -1;
  private worldRef: World | null = null;
  readonly coach: Coach;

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
    this.curtainText = h('p');
    this.curtain = h('div', { class: 'curtain', 'aria-live': 'assertive' }, this.curtainText);
    this.el = h('div', { class: 'hud' }, this.objective, this.prompt, this.teach, this.curtain);
    this.coach = new Coach(seenHints(), (id) => { recordHintSeen(id); });
  }

  /** a new night (world replaced) */
  begin(world: World): void {
    this.worldRef = world;
    this.objLines = [];
    this.introShown = false;
    this.countdownLoudUntil = -1;
    this.coach.resetSeen(seenHints());
    this.coach.planMode = (loadMeta().descents ?? 0) > 0;
    this.coach.begin(world);
    this.setText(this.objective, '', 'objShown');
    this.setText(this.teach, '', 'teachShown');
    this.setPrompt('', -1);
  }

  /** fade to black (The Descent), with one line over the black or none */
  curtainOn(text = ''): void {
    this.curtainText.textContent = text;
    this.curtain.classList.add('on');
  }
  /** lift the black (a checkpoint restored, or Night 1 begins) */
  curtainOff(): void { this.curtain.classList.remove('on'); }
  get curtainShown(): boolean { return this.curtain.classList.contains('on'); }

  /** "Replay hints" from the pause settings: teach again from the next line on */
  replayHints(): void { this.coach.resetSeen([]); }

  /** back from the pause screen: remind the player what they are doing */
  resumed(world: World): void {
    if (world !== this.worldRef || world.phase !== 'playing') return;
    if (world.lift.phase === 'moving') { this.countdownLoudUntil = world.time + 3; return; }
    this.objLines = [];
    this.say(objectiveLine(world), 4);
  }

  /** queue an objective line; lines play one after another, the queue never grows past three */
  private say(text: string, seconds: number, beat = false): void {
    if (this.objLines.length >= 3) this.objLines.splice(1, 1);
    this.objLines.push({ text, dur: seconds, start: -1, beat });
  }

  update(world: World, events: readonly SimEvent[]): void {
    if (world !== this.worldRef) this.begin(world);
    const dir = descentOf(world);
    if (dir) {
      // The Descent: the director's line is the only text (no objective line, no coach: it teaches in-world)
      this.setText(this.objective, '', 'objShown');
      this.setText(this.teach, dir.line ? DESCENT_TEXT[dir.line] : '', 'teachShown');
      this.updatePrompt(world);
      return;
    }
    const now = world.time;
    const total = world.relays.length;

    // ---- objective line (event driven)
    if (!this.introShown && now > 3.5) { this.introShown = true; this.say('Three relays. Then the lift.', 5); }
    for (const e of events) {
      if (e.type === 'relay' && e.state === 'thrown') {
        // the beat that says "that worked": which relay, how many of how many; then where to go
        const done = world.relays.filter((r) => r.thrown).length;
        const def = world.level.def.relays.find((r) => r.id === e.relayId);
        this.objLines = [];
        this.say(relayRestoredLine(def?.label ?? '', done, total), 4, true);
        if (done === total) { this.say('POWER RESTORED · CALL THE LIFT', 5, true); this.say('The lift is under the white light', 4); }
      } else if (e.type === 'lift' && e.phase === 'denied') {
        const left = total - world.relays.filter((r) => r.thrown).length;
        this.say(`No power. ${left} relay${left === 1 ? '' : 's'} left.`, 3.5);
      } else if (e.type === 'lift' && e.phase === 'moving') {
        this.objLines = [];
        this.countdownLoudUntil = now + 5;
      } else if (e.type === 'lift' && e.phase === 'open') {
        this.objLines = [];
        this.countdownLoudUntil = now + 6;
      }
    }
    let objText = '';
    let dim = false;
    let beat = false;
    if (world.lift.phase === 'moving' || world.lift.phase === 'open') {
      // once called, the countdown stays up (dim) for the whole wait; full strength at the call, at 30 and 20,
      // for the last 10 s and briefly after a resume. Then "Board", which stays too.
      const eta = Math.max(0, Math.ceil(world.lift.eta));
      objText = world.lift.phase === 'open' ? 'Board' : `The lift is coming. ${eta}`;
      const loud = now < this.countdownLoudUntil || (world.lift.phase === 'moving' && ((eta <= 30 && eta > 27) || (eta <= 20 && eta > 17) || eta <= 10));
      dim = !loud;
    } else {
      let cur = this.objLines[0];
      if (cur && cur.start < 0) cur.start = now;
      // 1 s of darkness between lines so each one reads as new
      while (cur && now - cur.start >= cur.dur) { this.objLines.shift(); cur = this.objLines[0]; if (cur) cur.start = now + 1; }
      objText = cur && now >= cur.start ? cur.text : '';
      beat = !!(objText && cur?.beat);
    }
    this.setText(this.objective, objText, 'objShown');
    if (dim !== this.objDim) { this.objDim = dim; this.objective.classList.toggle('dim', dim); }
    // a relay restored is the one beat that is allowed to be a little larger and brighter (still small, still text)
    if (beat !== this.objBeat) {
      this.objBeat = beat;
      if (beat) { this.objective.style.fontSize = '15px'; this.objective.style.color = 'rgba(228, 222, 206, 0.95)'; }
      else if (objText) { this.objective.style.fontSize = ''; this.objective.style.color = ''; }
      else this.objBeat = true; // keep the beat's look while it fades out
    }

    // ---- onboarding
    this.setText(this.teach, this.coach.update(world, events), 'teachShown');
    this.updatePrompt(world);
  }

  private updatePrompt(world: World): void {
    // ---- interact prompt
    const p = world.player;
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
