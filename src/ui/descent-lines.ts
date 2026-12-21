/**
 * The words of The Descent. The director (src/sim/descent/director.ts) only names its lines; this is everything the
 * player reads in the prologue. Two lines at most ('\n'), short, in the voice of the place, no UI vocabulary
 * beyond the three keys it must name. `descentWordCount()` is checked by tests/descent.test.ts.
 */
import type { DescentFail, DescentLine } from '../sim';

export const DESCENT_TEXT: Readonly<Record<DescentLine, string>> = {
  b1_fire: 'Fire.',
  b1_light: 'That is all the light there is.\nWalk by what you remember.',
  b1_green: 'Green marks a way out.',
  b2_it: 'That sound is it.\nLouder is closer.',
  b2_turn: 'Turn toward it.',
  b3_fire: 'Fire once.',
  b3_tells: 'Every shot tells it where you are.\nSo does running.',
  b3_still: 'Now be still.',
  b3_silent: 'When it goes silent, it is listening.',
  b4_wall: 'Against the wall.\nDo not move.',
  b5_scream: 'That scream means it is coming.\nShoot it.',
  b5_go: 'It cannot be killed. A hit buys seconds.\nGo. Shift runs.',
  b5_door: 'E closes a door.\nDoors muffle you.',
  b5_reload: 'R reloads. It hears that too.',
  b6_hold: 'Hold E.',
  b6_loud: 'Three of these power the lift.\nThey are loud.',
  b7_white: 'White marks the lift.',
  b7_board: 'Get in.',
};

/** shown alone on black, after a failed beat, before it starts again */
export const DESCENT_FAIL_TEXT: Readonly<Record<DescentFail, string>> = {
  f_heard: 'It heard you.',
  f_cannot: 'You cannot stop it. Only slow it.',
  f_shoot: 'Shoot it when it screams.',
  f_door: 'Shut the door behind you.',
  f_board: 'Get in when it opens.',
};

const words = (s: string): number => s.split(/\s+/).filter((w) => /[A-Za-z]/.test(w)).length;
/** words of instruction: the teaching lines, and separately the fail lines */
export function descentWordCount(): { lines: number; fails: number } {
  return {
    lines: Object.values(DESCENT_TEXT).reduce((n, s) => n + words(s), 0),
    fails: Object.values(DESCENT_FAIL_TEXT).reduce((n, s) => n + words(s), 0),
  };
}
