# MUZZLE — Architecture & Contracts

Read this first. Everything here is checked against the code at the time of writing; if they disagree, the code
(`src/sim/types.ts`, `src/game/contracts.ts`) wins and this file is a bug.

## Directory ownership

| Dir | Owner | Rule |
|---|---|---|
| `src/sim/` | sim core (shared, change by agreement) | Pure TS. No DOM, three, Web Audio, `Math.random`, `Date`, timers. Deterministic 60 Hz. Enforced by `tests/purity.test.ts` and `tsconfig.sim.json` (no DOM lib). |
| `src/sim/hunter/` | hunter AI | `auditor.ts` (default brain, wired in `hunter/index.ts` `defaultBrainFactory`), `memory.ts`; `stub.ts` kept for tests. |
| `src/render/` | rendering/VFX | `greybox.ts` is provisional. Swap the export in `render/index.ts`. Never mutate the world. |
| `src/audio/` | audio | `clicks.ts` is provisional. Swap the export in `audio/index.ts`. |
| `src/ui/` | gun/UI/flow | `ui.ts` is provisional. Swap the export in `ui/index.ts`. |
| `src/game/` | gun/UI/flow (shared glue) | loop, input, settings, persistence, debug hooks, `contracts.ts`. |
| `src/bot/` | sim core | headless bots + harness; same purity rule as sim. |
| `tests/`, `scripts/` | everyone | vitest suites; `map.ts`, `sim.ts`, `smoke.cjs`. |

Presentation layers import only from `src/sim/index.ts` (the public API) and `src/game/contracts.ts`.

## Conventions

- Metres, seconds, radians. **Y up.** Plan is X/Z: **+X = east (map right), +Z = south (map down)**. Floor is `y = 0`.
- **Yaw 0 faces north (−Z). Positive yaw turns LEFT** (CCW from above) — identical to three.js `rotation.y`, so a
  camera with `rotation.order = 'YXZ'`, `rotation.y = yaw`, `rotation.x = pitch` is correct.
  `forwardOf(yaw) = (−sin yaw, −cos yaw)`, `rightOf(yaw) = (cos yaw, −sin yaw)` (in `vmath`).
- Pitch positive looks up, clamped ±1.45. `yawOf(dir)` inverts `forwardOf`.
- One `step()` = exactly `DT = 1/60` s. `world.time = tick / 60`.
- Interpolation: every tick the sim copies `pos/yaw/pitch/eyeHeight → prev*` for the player and `pos/facing → prev*`
  for hunters. Render with `prev + (cur − prev) * alpha`.

## Running

`npm run dev` (Vite) · `npm run build` (typecheck incl. sim purity + `dist/`, relative base) · `npm test` ·
`npx tsc --noEmit` · `npm run map` (writes `docs/level1-map.txt` + `.svg`) ·
`npm run sim -- --runs 100 --bot cautious [--nights 10]` (bots: `cautious`, `runner`, `hider`, `random`, `objective`, `objective-walk`; `--seed N --max SECS --brain stub --verbose`; see Bots) ·
`npm run smoke` (built game in headless Chromium, writes `docs/screens/*.png`; needs `npm run build` first).

## Sim public API (`src/sim/index.ts`)

World
- `createWorld({ seed, level?, brain?, memory?, mode? }): World` — `level` is a `Level` or `LevelDef` (default M1); `brain` is a `HunterBrain` or `(hunterId) => HunterBrain` (default `AuditorBrain`); `memory` is fed to `brain.deserialize` (a corrupt blob means fresh memory); `mode` `'night'` (default) or `'descent'` (no automatic win on boarding: its director ends it).
- `createDescentWorld(seed, beat = 1, attempt = 1): World` — The Descent at the start of a beat (the checkpoint mechanism; see "The Descent"). `descentOf(world)` → its `DescentDirector` or null.
- `step(world, input): SimEvent[]` — advance one tick, return that tick's events. Frozen (returns `[]`) once `phase !== 'playing'`.
- `makeInput(partial)`, `NEUTRAL_INPUT` — build `Input` structs.
- `teleportPlayer(world, x, z, yaw?)`, `teleportHunter(world, x, z, i?)` — debug/test; return false if the body does not fit.
- `serializeMemory(world)` — first hunter brain's `serialize()`; the game stores it in localStorage.
- `hashWorld(world)`, `snapshot(world)` — deterministic state hash / JSON-safe dump.
- `getLevel(def = LEVEL_M1): Level` — build + memoise the runtime level.

`World` fields (read-only for everyone but the sim): `seed, mode ('night'|'descent'), script? (a WorldScript: the Descent's director, run at the end of every step), tick, time, phase ('playing'|'dead'|'won'), level, player, hunters[], brains[] (parallel to hunters), doors[] (DoorState: doorwayId, index, open, locked, openAmount 0..1 animated over 0.6 s), relays[] (id, thrown, progress, thrownAt), lift (phase 'unpowered'|'ready'|'moving'|'open', eta), stats (shots, hunterHits, relays, deathTime, winTime)`.

`PlayerState`: `pos, prevPos, vel, yaw, pitch, prev*, eyeHeight (1.62 stand / 1.05 crouch), radius 0.3, mode ('idle'|'walk'|'run'|'crouch'), crouching, stamina 0..1, bobPhase (+π per footstep: use sin(bobPhase)), noise 0..1, roomId, alive, interact {kind: 'door'|'relay'|'lift-panel'|null, targetId, progress}, weapon (WeaponState: weaponId, mag, reloading, reloadTimer, cooldown, flash = seconds of muzzle flash left, shotsFired)`.

Input (`Input`, one per tick, same for human/bot/debug): `moveX` (−1 left..+1 right), `moveZ` (−1 back..+1 forward), `yawDelta`, `pitchDelta` (radians to add this tick), `run, crouch, fire, reload, interact` (held booleans; fire/reload/doors/lift act on the rising edge, relays need interact held 2 s after a fresh press).

Movement: walk 1.6 m/s, run 4.2 (stamina drains in 9 s, refills in 6 s, needs 0.15 to start), crouch 0.8; accel 14 m/s². Footstep every 0.75 m walk / 1.15 run / 0.55 crouch. Standing still is silent. Running into a closed unlocked door bursts it open (`door-slam`); interacting while running also slams.

Level (`Level`, derived from one `LevelDef` in `src/sim/level/m1.ts`):
- `def` — the authored data: `rooms` (id, name, kind, rect, ceiling, acoustics {volume, reverb 0..1, floor 'concrete'|'grate'|'water'|'tile', damping 0..1}), `doorways` (id, a, b, normalAxis, at, width, height?, door? {initiallyOpen, locked?, heavy?}), `props` (kind pillar|locker|desk|tank|crate|shelf, rect, height), `hidingSpots`, `relays` (pos, facingYaw = the way the panel faces), `lift` (carRoomId, lobbyRoomId, doorwayId, panelPos, travelTime 45), `playerSpawn`, `hunterSpawns`, `leds` (3D pos, color, blinkPeriod; self-lit, not light sources).
- `walls: WallSegment[]` — vertical quads floor→`height` (= room ceiling); `normal` points into `roomId`. Shared edges produce two back-to-back segments (one per room). Doorway gaps are already cut out.
- **Barred openings** (`DoorwayDef.barred`, `DoorFrame.barred`; additive, none on M1): a grille across a doorway. Sound (a normal open portal, and direct when in line of sight), light, line of sight and bullets pass (`raycast`/`lineOfSight` ignore it: the gaps are wider than a round); bodies do not (`collision.bars`: `circleBlocked`, `moveCircle`, `crossesBarrier`, and therefore the nav grid, which never routes through it); `ctx.strike()` never kills through one (`collision.crossesBars`). No door, no egress marker; a wall to the touch (`audio/nav.ts`); drawn as vertical bars + rails (`render/grilles.ts`).
- `lintels` — wall above each doorway (`bottom` = door height 2.2, `top` = that room's ceiling), one per side.
- `doorFrames[i]` — jamb `a`→`b`, `normal` from room a to room b, `height`, `hasDoor`; index = doorway index = `DoorState.index`.
- `floors`, `ceilings` — one rect per room (`material` on floors).
- `collision: CollisionWorld` — `moveCircle(pos, delta, r)` (sliding, substepped, never tunnels), `circleBlocked`, `raycast(origin, dir, maxDist, {props, doors, minPropHeight})` → `RaycastHit {t, point, normal (faces the ray), kind 'wall'|'door'|'prop', index}`, `lineOfSight(a, b)` (walls + closed doors, ignores props). **Door flags inside `collision` are shared by every world using this Level; call `syncDoors(world)` before using it directly** (`step` and `propagate` do).
- `nav(radius): NavGrid` — 0.25 m grid for a circle of that radius, built lazily and cached. `findPath(from, to)` → smoothed waypoints (excluding start) or `null`; `reachable`, `snap`, `clearLine`, `isWalkable`. Doors are treated as passable.
- `soundGraph` — portals = doorways; used by `propagate`.
- `roomAt(level, p)`, `roomById`, `validateLevel(def)` (string errors), `buildLevel(def)`.

Gun: `WEAPONS` table keyed by `WeaponId` (`pistol`: 12 rounds, unlimited reserve, 0.4 s interval, reload 1.8 s with stages mag-out 0.3 s / mag-in 1.05 s / slide 1.6 s, spread 0.012 rad, range 60 m, flash 0.09 s, staggerTime 2 s advisory). `MAX_SHOTS_PER_SECOND = 2.5` in `constants.ts` is the **photosensitivity cap — must never exceed 3**; `effectiveFireInterval()` clamps every weapon to it. Semi-auto: one shot per fire press. `hitscan()` is 3D: walls/doors are full-height, props are boxes of their height, hunters are vertical capsules (r 0.45, h 2.4), plus floor and the origin room's ceiling (approximation).

## Events (`SimEvent`, discriminated by `type`; all have `tick`)

| type | payload | notes |
|---|---|---|
| `sound` | `sound: SoundEvent` | EVERY audible thing (footsteps, shots, reload stages, doors, relays, lift, hunter steps/vocals, strike, body-fall). Audio plays these. |
| `shot` | `shot: ShotInfo {weaponId, time, origin, dir (unit, with spread), hitPoint, hitKind 'wall'|'door'|'prop'|'hunter'|'floor'|'ceiling'|'none', normal, hunterId}` | Muzzle flash starts this tick (`player.weapon.flash`). |
| `reload` | `stage: 'start'|'mag-out'|'mag-in'|'slide'|'done'` | magazine refills at mag-in. |
| `door` | `doorwayId, open, by 'player'|'hunter'|'world', slam` | hunter opens are always slams (`door-bash`). |
| `relay` | `relayId, state 'started'|'aborted'|'thrown'` | |
| `lift` | `phase 'ready'|'moving'|'open'|'denied'` | |
| `objective` | `relaysDone, relaysTotal, lift` | after any objective change. |
| `hunter-mode` | `hunterId, from, to` | emitted by the world on any mode change. |
| `hunter-stagger`, `hunter-attack-windup` | `hunterId` | entering `staggered` / `attack`. |
| `hunter-cue` | `hunterId, cue: HunterCue` | behaviour beats for presentation (see Hunter). |
| `hunter-hit` | `hunterId, point` | a shot hit a hunter (before the brain reacts). |
| `player-death` | `by` | then phase = `dead`. |
| `win` | `time` | player inside the lift car after it opened; phase = `won`. |

Continuous sources are state, not events: relay hum ⇔ `relays[i].thrown`; lift machinery loop ⇔ `lift.phase === 'moving'` (the sim also emits a `lift-machinery` sound every 2 s for hearing).

## Sound model (`src/sim/sound.ts`, `soundgraph.ts`, numbers in `constants.ts`)

`SoundEvent {id, kind, pos (Vec3), loudness (dB @1 m), time, source 'player'|'hunter'|'world', sourceId, roomId, material?}`.
Base loudness `SOUND_LOUDNESS`: gunshot 125, dry-fire 50, reload mag-out 52 / mag-in 56 / slide 60, door open 56 / close 58 / slam 88 / locked rattle 54 / hunter bash 92, relay-clunk 112, panel-denied 50, lift-call 72, lift-machinery 118 (from inside the locked car: muffled but heard almost map-wide), lift-arrive 104, hunter-step 54 (+10·log10(speed/1.5), +5 grate, +10 water, + the brain's `stepDb`), hunter-click 74, breath 44, shriek 108, strike 90, body-fall 78.
Footsteps `FOOTSTEP_LOUDNESS[mode][floor]`: crouch 38/40/46/56, walk 52/54/60/68, run 66/68/74/82 for concrete/tile/grate/water.

`propagate(world, event, listener (Vec3, or Vec2 ⇒ head at 1.6 m), threshold = 25) → Propagation`:
- **direct** if same room or an unobstructed line (walls + closed doors) ⇒ `pathLength` = 3D distance, `apparentPos` = emitter, `occlusion` 0.
- else cheapest path through the portal graph: cost = metres + 2·dB; each portal crossed costs 3 dB open, 20 dB closed (+8 heavy). `apparentPos` = the last portal (in the listener's room) at the emitter height clamped to 0.5..2 m; `reverbRoomId` = emitter's room; damped rooms (anechoic, damping 1) cost a further 10 dB.
- `perceivedLoudness = loudness − 20·log10(max(1, pathLength)) − 0.08·pathLength − portal dB`; `audible = perceived ≥ threshold` (`HEARING_THRESHOLD_DB = 25`); `occlusion = min(1, dB/40)`; also `portals`, `closedDoors`, `listenerRoomId`, `direct`.
- Cost: one LOS raycast + a portal-pair scan; portal all-pairs (Floyd–Warshall) recomputed only when `world.doorsVersion` changes. ~2000 calls < 100 ms (tested).
Examples: walking on concrete is inaudible beyond ~20 m in the open; crouch-walking beyond ~5 m; a gunshot is heard map-wide.

## Hunter contract (`src/sim/types.ts`, `src/sim/hunter/`)

`HunterState {id, kind 'auditor', pos, prevPos, facing, prevFacing, vel, mode 'dormant'|'roam'|'investigate'|'stalk'|'charge'|'staggered'|'search'|'attack', gaitPhase (+π per 1.3 m stride), alert 0..1, targetPos, radius 0.45, height 2.4, roomId, modeTime}` plus world-managed `desiredVel`, `faceTarget`, `strideAccum`.
Optional presentation hints (written every tick by the Auditor; absent/undefined with the stub — always guard):
`headYaw` (world yaw the listening dish points at; it snaps toward sounds up to ±1.9 rad off the body, the body follows ~0.4 s later when standing), `posture` (`HunterPosture`: `'upright'` walking · `'low'` stalking/flanking, head forward · `'listening'` stopped dead, dish raised, slow head sweep · `'recoil'` staggered · `'lunge'` charging, or pushing through a volley while staggered · `'windup'` charge telegraph or attack wind-up), `staggerDir` (unit Vec2 = bullet travel direction while staggered, else null), `moveSpeed` (m/s), `stepDb` (dB the world adds to its footsteps: stalk −12, quiet −6, charge +10).
`HunterBrain { name; step(ctx, dt); onSound(perceived, ctx); onShotHit(shot, ctx); serialize(): JsonValue; deserialize(json) }`.
Per tick: player acts → shot hits call `onShotHit` → all sounds emitted this tick (not made by that hunter) that are audible at the hunter's head (y = 2.2) go to `onSound` → `step` → the world integrates movement.
`HunterContext`: `hunter` (mutate `mode`, `alert`, `targetPos`, the hints above; mode changes become events automatically), `level`, `time`, `dt`, `random()` (world RNG), `world` (read-only; the Auditor reads only door states from it), `touch()` (player distance if ≤ 0.9 m), `findPath(from, to)`, `lineOfSight(a, b)`, `moveToward(target, speed)` (every tick; accel 10 m/s², collision, auto-opens unlocked doors with a loud `door-bash`, never locked ones; the step never exceeds the requested speed), `faceToward(p)`, `vocalize('hunter-click'|'hunter-breath'|'hunter-shriek')`, `strike()` (kills iff player within 1.1 m; always makes a `hunter-strike` sound), `cue?(HunterCue)` (emits a `hunter-cue` event).
Bodies block: neither the player nor the hunter can move into the other (combined radius 0.75 m); being pushed never moves a body further than it meant to go. Contact (touch ≤ 0.9 m) makes the Auditor attack.

**The Auditor** (`hunter/auditor.ts`, default via `defaultBrainFactory`; `StubBrain` stays exported). Senses: `onSound` (perceived loudness, apparentPos, occlusion, pathLength, direct), being shot, `touch()`. It never reads the player from the World (structural test). It keeps a *belief* {pos, radius, age}: a direct gunshot is an exact fix; other direct sounds err by 3–30 % of distance (worse when quiet); occluded sounds give the last doorway, projected ≤ 3 m beyond it, radius 1.5 + 0.45·hidden path + 10·occlusion. Consistent evidence fuses (inverse variance); the radius grows 0.6 m/s with age. It knows the station: a relay clunk means that relay, the lift machinery means the lobby.
Modes (speeds `AUDITOR_SPEED`, cap `AUDITOR_MAX_SPEED` 5.6):
- roam 1.3 m/s: short vocal phases (8–16 s, a click every 6–12 s, steps −6 dB) between long silent phases (90–150 s, no clicks, steps −10 dB); listening stops (3–7 s, cue `listening-stop`/`-resume`) every 8–18 s; prefers far rooms (> 25 m) and rooms learned on previous nights; patrols to learned hiding/kill places and listens there (chance up to 75 % with how often it found the player there); learned route (interception): from the order it *heard* relays thrown on previous nights (`relaySeq`, `predictNextRelay`: count ≥ 0.9 after decay and ≥ 60 % of what followed the same relay) it predicts the next relay; when free (roam, or on hearing a relay clunk instead of going to the hum) it heads silently at `AUDITOR_SPEED.intercept` 2.6 m/s (no clicks, no listening stops; abandoned after 70 s) to a point beside the doorway into that relay's room on the player's way there, outside the room and ≥ `CAMP_RADIUS` + 1.5 m from every relay and the lift panel, and waits there 40–70 s (at most twice per relay per night); lying in wait there, quiet player sounds farther than 6 m do not draw it out for up to 15 s (it lets them come to it), and a clunk from the relay it was listening near sends it to that relay; it also waits 8–16 s beside learned doorways (count ≥ 2, chance 12 % per count, max 60 %). After giving up (search over, or out-waited in silence after a point-blank hit) it goes quiet and avoids that area for `GIVE_UP_LEAVE` 90 s. Clicks while investigating/searching only when closing on a sharp, fresh belief within 16 m (every 2–6 s, faster when closer); otherwise silent.
- investigate: walks to the belief (1.8; 3.0 "hunt" for loud evidence: running, slams, lift call, lift; leads a running target) or sweeps 3 points when vague; within 12 m it slows and steps softly. Sub-uses: hum (relay: listens 5–10 s then leaves, ignores that relay for 90 s), flank (below), distant gunshot (> 15 m or after a recent hit: approach from a different doorway, cue `flank-begin`).
- stalk (fresh belief ≤ 4 m radius within 14 m; quiet evidence): 0.9 m/s, no clicks, steps −12 dB; moves only while it has heard the player in the last 1.2 s, freezes (cue `stalk-freeze`) when they go silent, creeps again on noise (`stalk-creep`); after 6–14 s frozen it searches.
- charge (gunshot in LOS ≤ 15 m, running in LOS ≤ 18 m, slam in LOS ≤ 10 m, any clear player sound in LOS ≤ 3.5 m): `hunter-shriek` + `CHARGE_WINDUP` 0.9 s (sways ≤ 1.2 m/s, never accelerates), then 5.6 m/s with loud steps, leading the target; ends in attack, or search (`lost-player`).
- attack: on touch (or a sharp fix ≤ 1.6 m while charging, or after a volley): `hunter-breath` tell, then strike after `ATTACK_WINDUP_QUIET` 1.0 s when it arrived out of silence, or 0.6 s from a charge / when committed (it lunges after fresh sounds, ≤ 4.5 m/s). A hit interrupts it unless it is committed.
- staggered (round-2 design): an *isolated* hit (≥ `ISOLATION_WINDOW` 4 s since the last hit) staggers max(0.9, learned class stagger × 0.4 if mid-charge). Each follow-up hit inside 4 s halves the previous duration, down to `CHAIN_STAGGER_MIN` 0.2 s, and from the 2nd it pushes forward (posture `lunge`, 2.2 m/s). On the `COMMIT_HITS` = 3rd hit of a chain it roars (`hunter-shriek`, cue `commit`) and commits: further hits only flinch (cue `flinch`, no stagger) until it strikes or loses the player; after the stagger it attacks if the shooter is within 3.5 m, else charges (shriek + wind-up). Standing and firing, or reloading at point blank, is fatal. An isolated hit is followed by a disengage: retreat 3–8 m out of the line of fire, wait 0.8–2.3 s (15–35 s, silent, if the hit was point blank), come back via another doorway (`flank-begin`); while retreating it does not attack on contact (it shoulders past).
- search: learned hiding/kill places within 40 m first (up to 3, ranked by count / distance, approached at 1.8 m/s; a touch or loss next to a level hiding spot is remembered as that spot), then up to 2 level hiding spots (each skipped with 35 % chance), the belief centre and a ring 1.2–2.2 m around it (passes within touch), one wider point; pauses 1.2–2.7 s at each; 30–45 s, then `give-up`. The lift finale sweeps the whole lobby instead.
- No camping: within `CAMP_RADIUS` 8 m of a relay or the lift panel for `CAMP_LIMIT` 24 s without hearing the player it leaves and ignores world sounds for 30 s.
- Never targets the locked lift car or its door; never rattles locked doors.
Events: `hunter-cue` with `cue`: `listening-stop`, `listening-resume`, `stalk-begin`, `stalk-freeze`, `stalk-creep`, `charge-windup`, `charge-go`, `lost-player`, `found-player`, `flank-begin`, `hum-drawn`, `give-up`, `commit`, `flinch`. Doors: it bashes them open (`door-bash`) unless stepping softly (`stepDb` ≤ −6), when it eases them open (`door-open`, `slam: false`).
**Memory v1** (`hunter/memory.ts`, JSON `{v:1, brain:'auditor', nights, rooms, doors, lost[], found[], cadence{rapid,measured,single}, firstRelay, relaySeq}`, < 4 KB; `firstRelay` = which relay it heard thrown first each night; `relaySeq` = `"prev>next"` counts of the order it heard relays thrown (`start` = first of the night, cap 4); both additive, absent in older blobs): rooms/doorways where it *heard* the player (caps 40/25), where it lost (belief) / found (touched) them (≤ 8 spots each), and firing cadence around each hit (rapid < 0.6 s, measured 0.6–1.5 s, single > 1.5 s): class stagger = max(0.9, 2.4 − 0.2·exposure), +1 exposure per hit, other classes −0.25. `deserialize` = new night: everything × 0.6, `nights + 1`; anything invalid → fresh memory. `describeMemory(json)` → a header plus up to 4 specific lines, each printed only when that value, *after the decay the next night applies*, is over the threshold the brain acts on ("It waits near the Hydrophone Lab. You always go there first.", "After the Hydrophone Lab, it goes ahead of you to the Machine Hall.", "When it loses you, it checks the Locker Room first.", "Rapid fire no longer stops it for long.", "It lies in wait at the doorway between …", "It has learned the Spine."); 3–5 lines in all.
Fairness invariants (tests/auditor.test.ts + tests/fairness-check.ts, checked every tick in 28 seeded bot episodes): a hunter sound audible at the player within 3 s before every kill; every kill had ≥ 1.0 s of audible warning (start of the final audible stretch, gaps < 3 s) unless a shriek was audible in the 10 s before; every charge has a shriek on its first tick and does not speed up beyond a walk for 0.8 s; every isolated hit keeps it `staggered` ≥ 0.9 s, every non-flinch follow-up ≥ 0.2 s, an isolated hit is never shrugged off; strikes only after a full uninterrupted 0.6 s wind-up and never in stagger; per-tick displacement ≤ 5.6 m/s; bodies never overlap; never in the locked lift car; never ≥ 40 s within 8 m of a relay/panel without fresh player sound; identical behaviour with a silent player in two different places; memory round-trips, decays, survives corrupt blobs. The referee and the position-independence check also run with a veteran memory (learned relay order).

## Bots (`src/bot/`)

`Bot { name; act(obs: BotObservation): Input; state?(): string }`, `runEpisode(bot, {seed, maxSeconds, brain?, memory?, onTick?}) → EpisodeResult` (outcome, time, shots, hits, staggers, charges, killMode = hunter mode before the fatal wind-up, warning = seconds of continuous audible hunter presence before the kill, lastHeardBeforeDeath, botState, silences between audible episodes, audibleShare, memory), `runNights(makeBot, {seed, nights})` (carries memory night to night), `observe(world, events)`.
Fairness rule (enforced structurally: bots never receive the World): own state, level layout, HUD objective state, other sounds as perceived at the bot's head via `propagate`, door states within 2.5 m, and hunters revealed by the flash of the bot's own shot (LOS, ≤ 18 m, 120° cone) on that tick only. Bots also obey human limits: 0.35 s reaction before the first shot of an engagement, ≤ 0.2 rad/tick aiming turn, aim-by-ear error σ 0.1 rad (runner 0.14), distance guessed from loudness only.
- `CautiousBot` — walks; crouch-walks when the hunter was heard within 30 m in the last 20 s; stops to listen 4–9 s every 12–24 s; freezes (crouched, silent) when it sounds within 10 m; shoots only when charged (after the shriek, at the approaching steps), at point blank on the attack tell, or when it is about to walk into it; then escapes through a doorway out of its line and shuts the door; waits for the lift in the Security Checkpoint and boards quietly.
- `RunnerBot` — runs everywhere, shoots on the run at every hunter sound heard in the open within 20 m (and at shrieks).
- `TurretBot` (`turret`) — once it hears the hunter within 20 m it never moves again and fires at every hunter sound, reloading in place (must die).
- `HiderBot` — objective like Cautious but hides in the nearest (`hider:<spotId>`: always that spot, if within 45 m; `hider-rotate`: a random one of the 3 nearest) hiding spot whenever the hunter comes within 16 m and stays 25 s; fights only point blank.
- Cautious variants (via `CautiousOptions`): `cautious-varied` (random relay order, a random doorway detour on the way to each relay), `cautious-slow` (human pace: never runs, pauses 2–4 s at each doorway, waits out every hunter sound within 25 m until 10 s of quiet, one aimed shot at a time ≥ 4.5 s apart).
- `RandomWalkBot`, `ObjectiveBot` (legacy), `makeBot(name, seed)`.
CLI: `npm run sim -- --bot cautious|runner|hider|random --runs 100 [--nights 10] [--brain stub] [--seed N --max SECS --verbose]` reports win rate, median/p90 times, audible warning lead before kills, survival after first contact (< 10 m), silent-and-near stretches, kill-mode and bot-state breakdowns, warning times, shots/hits/staggers/charges, rhythm (silences between audible episodes), and with `--nights` the per-night win rate plus a same-seed fresh-memory control.

## Presentation contracts (`src/game/contracts.ts`)

- `createRenderer(canvas, level) → { render(world, alpha, frameEvents), resize(w, h), setSettings(s), setFullbright(on), dispose() }`
- `createAudio() → { resume(): Promise (call from a gesture), update(world, frameEvents), setSettings(s), dispose() }`
- `createUI(root, settings, {onStart, onResume, onRestart, onSettings}) → { show(screen, world?), update(world, frameEvents), setSettings(s) }`, screens `'title'|'playing'|'paused'|'dead'|'won'`.
`frameEvents` = concatenated events of all sim ticks since the previous frame. The muzzle flash should be driven by `player.weapon.flash` (sim time) so it freezes when the sim is paused; `settings.reducedFlash` must dim it.

Game loop (`src/game/game.ts`): rAF, `dt` clamped to 0.25 s, fixed-step accumulator, ≤ 8 ticks/frame, `alpha = acc / DT`. Mouse deltas go to the first tick of a frame. Pointer lock on Start; losing it pauses (Esc). With `?autostart=1` there is no pointer lock and Esc toggles pause.

Persistence (`src/game/persistence.ts`): settings `muzzle.settings.v1` = `{masterVolume 0..1, mouseSensitivity ×0.0022 rad/px, reducedFlash, fov}` (+ the additive fields in `settings.ts`); hunter memory `muzzle.memory.v1` = `serializeMemory(world)`, saved on death/win/restart, loaded into each new world; player record `muzzle.meta.v1` (`src/game/meta.ts`) = `{warningsAck, nightsPlayed, deaths, wins, bestTime, onboarded, hints}`, where `hints` holds the onboarding hints already taught (`brief, look, move, fire, hit, reload, door, relay, still` → `true`; a pre-`hints` record with `onboarded: true` migrates to look/move/fire/hit). Settings → Controls → **Replay hints** clears them.

### HUD and onboarding (`src/ui/hud.ts`, `src/ui/coach.ts`)

- Interact prompt (`E open`, `hold E throw relay` + hold-progress arc, `E call the lift`): centred at 73.5 % of the viewport height, between the gun's rear sight (~65 %) and the hands (bottom 25 %), clear of both (`docs/screens/ui-hud-relay.png`, checked in `scripts/ui-flow.cjs`).
- Objective line (top left, transient): intro, relay count, "Power is on. Call the lift"; re-shown for 4 s after every resume. Once the lift is called the countdown stays up for the whole wait, dim, at full strength at the call, at 30/20 s, for the last 10 s and after a resume; then "Board", which stays. The pause screen lists the objective as a checklist (`objectiveItems`).
- Onboarding (`Coach`, pure, `tests/coach.test.ts`): one line at a time, sim time (freezes when paused). Order of a first night: the diegetic brief (2 lines: power cut at three relay panels with red lights; throw all three to power the lift, the plan is on the wall), look, move (walking quiet / running not), fire (the flash is the only light + every shot tells it where you are). Contextual, once each, when relevant: a hit only staggers it (first `hunter-hit`), `R reload. It hears that too.` (magazine ≤ 3), doors (first door in reach), relays (first time near an unthrown one), `Stand still. It hunts by sound.` (a hunter sound audible within 14 m of path). Every line has a min and a hard max display time, a hint is only wanted while relevant (a missed chance expires), urgent ones (still, hit, reload) may cut a calm line after 1.5 s; nothing can stall the sequence. A line counts as taught once it was on screen for its minimum.
- Shell focus: every view is a modal dialog with initial focus (the primary action; on the gate the first control, for reading order), Tab/Shift+Tab trapped inside, Enter on a switch/slider in the gate or brief submits (Continue / Descend), Esc backs out of sub-views (settings, brief, pause settings, reviewed gate) and closes an open "Make it forget" confirmation; it does nothing on the first-visit gate, title, death and win screens. Death screen: fades in 2.5 s after `player-death` (inert until then); win: 1.4 s.

### Audio presentation notes (`src/audio/engine.ts`)

- **Wayfinding beacons** (presentation only: synthesised by the engine, never emitted into the sim, so the hunter cannot hear them; layer `beacons`): each unthrown relay arcs with a slow electrical tick every ~1.4 s (pitch ×0.9 / ×1.0 / ×1.12 per relay), 50 dB @ 1 m from the panel, run through `propagate()` like any world sound (occluded, heard round doorways) and not played below 25 dB perceived: clear at 5 m, faint at 12 m, gone beyond ~15 m of path and behind a closed door. It stops when the relay is thrown (the hum takes over). Once all relays are thrown the lift panel chimes softly (56 dB, every 2.4 s) until the lift is called. Verified by `scripts/audio-render.cjs` (`beacon-*`, `lift-chime` scenes).
- **Navigation by touch and ear** (layer `nav`; presentation only, derived in `src/audio/nav.ts` from the player's position/velocity, `level.walls`, props, door frames and door states; nothing enters the sim): a looped sleeve scuff while the body touches a wall / closed door / prop and moves (panned to its side), one dull bump when walking into one, and within ~2.2 m of an OPEN doorway the room tone of the space beyond (HRTF-placed 1 m past the opening, plus a little of that room's reverb), gone behind a closed door. The player's own footstep reverb send rises with room volume (up to +6 dB). Verified by `scripts/audio-render.cjs` (`nav-*`, `echo-*` scenes).
- **The Auditor's mix** (`mapping.ts`): the Auditor's sounds have their own presentation curve (`hunterOutputDb`) and bus (`hunterBus` -> fatigue LPF -> `hunterDuck`), plus per-sound presentation offsets (`HUNTER_PRESENT_DB`, added to the perceived dB). Sim loudness values (the hunter's hearing, the bots) are untouched. Measured (full range, `node scripts/audio-render.cjs levels levels-own`): own gunshot -2 dBFS peak; click 10 m -22, 20 m -26, 30 m -31, 35 m -33; footfall 10 m -29; shriek 3-10 m -7..-8, 30 m -13; wind-up at contact -10; strike at contact -5; behind one closed door a click at 7 m -40. Its reverb send is lower than the room's and falls with path (`hunterSendDb`), so a far hunter stays placeable.
- **The constant presence** (`presence.ts`, `drivePresence` in `engine.ts`; presentation only, never a sim sound): two loops at the hunter's head (`hunter-presence`: low wet throat, irregular breaths over a continuous rattle; `hunter-presence-detail`: wet ticks, skin, small joint cracks), loudness `PRESENCE.db` 75 @ 1 m through `propagate()` (occluded, through doorways, room reverb) with a steeper curve (`presenceOutputDb`), a distance low-pass (`presenceCutoff`: ~500 Hz at 40 m to 9 kHz close) and the detail layer fading in inside ~18 m (`presenceDetail`); plus joint/skin creaks while it moves (to ~20 m). Peak ~-40 dBFS at 30 m, ~-22 at 10 m, ~-15 at 3 m. **The one rule** (`stepPresence`): it sounds while the hunter moves and fades out over 0.3 s when it listens (posture `listening`, cues `listening-stop` / `stalk-freeze`, or standing still > 0.2 s: stalk freezes, intercept / ambush / search waits); charge / attack / stagger always sound, dormant never. `npx tsx scripts/audio-presence.ts --seeds 1-3` measures it on bot runs with the real AI.
- **Ear fatigue**: a shot ducks the world bus ~8 dB (8.4 under rapid fire, never past ~11) with a 2.6 kHz low-pass, the Auditor's bus ~4 dB with 6 kHz, the body bus ~6 dB; back within ~0.3 s; then the faint ring.
- `playTestSound('hunter')` (gate: "Play: it, ten metres away"): the Auditor's click and presence at the real in-game 10 m level on its real curve, 10 m to the left then the right, through the real master chain. `test-hunter` scene: within 4 dB of the same click in game.
- `playTestSound()` (the gate's / settings' volume check) plays the real gunshot: the same layers (`ownGunshotLayers`), the same perceived level at the shooter's ears (propagated from the muzzle when a world is attached), the same master chain (master → compressor → limiter → clip); only the pause/death `cut` stage is bypassed. `test-sound` scene: within 0.3 dB of an in-game shot.
- Death: hard cut to true silence 0.14 s after `player-death` (loops, lift machinery, relay hum, tinnitus stopped), the sting at +1.04 s; win: 3 s fade under the win sting. A new World resets everything (`death-mid` / `win-mid` scenes end mid-reload with the lift running).

### Seeing in the dark (`src/render/`)

- **Egress markers** (`markers.ts`): one self-lit pip above every doorway on both wall faces (green; amber into relay rooms; white on the lift), a fifth dead and four slow flickers by hash of level data, one instanced draw, depth-tested, drawn only for rooms being drawn, minimum on-screen size. No light sources.
- **Relay rooms and relay throws** (`levelgeo.ts`, `markers.ts`, `renderer.ts`, `fx.ts`): relay-room doorway pips are a larger
  DOUBLE bar that breathes (`relayPulse`, 2.4 s period, 55-100 %), never dead or flickering, and turn steady pale green-white
  once that room's relay is thrown; a big yellow stencilled letter board (A/B/C) sits beside every relay-room door outside
  (chest height), plus the bolt glyph and hazard frame; an unthrown relay's blinking lamp spills a faint red glow on the floor
  at each open threshold. On the panel: the lever follows the hold (the sim keeps hold progress in
  `player.interact.progress`; `RelayState.progress` is only set at the throw), blue pre-arcs and stray sparks at the
  contacts while held, a row of five status lamps that come on one by one after the throw, and the main lamp goes from
  blinking red to steady amber. The throw itself (`relay` event, `thrown`) is a discharge (`arcCurve`: full for 70 ms,
  ~120 ms in all; reduced 30 % with a soft attack): a shadowed spot at the panel pointing into the room (its shadow map is
  only rendered on arc frames: `shadow.autoUpdate = false` on both shadowed lights) plus an unshadowed near glow, 16
  blue-white sparks, burned into the afterimage like a shot, and counted by the flash governor (it waits for a free 1/3 s
  slot; a shot inside 1/3 s after it is merged into its tail at 25 %). HUD beat: `RELAY B RESTORED · 2 OF 3` (4 s, larger),
  then `POWER RESTORED · CALL THE LIFT` and `The lift is under the white light`.
- **Afterimage** (`post.ts`, `curves.ts`): the flash frame is burned with its view depth; every frame an instanced 160x90 grid re-projects it through the current camera (rotation + translation), so the memory stays on the world. `memoryCurve` lasts `MEM_LIFE` 11 s (clear ~2 s, readable ~5 s, ghostly ~10 s); blur, drift, patchy erosion and the phosphene shift grow with age; the hunter is never re-drawn into it, but it is burned in harder at the capture: a creature mask (the skinned hunter
  rendered alone, depth-tested against the flash frame) makes its body near-black, its lit dish pale and adds a thin pale
  fringe outside its outline, so "where it was" stays a legible figure for seconds. The memory is held back while the live
  light is still up (`memVisible = 1 - smoothstep(0.05, 0.6, core)`), and the re-projection grid interpolates the memory uv
  screen-linearly: before, its perspective-correct interpolation and blur painted the lit wall over a thin dark figure in
  8 px blocks in the flash frame itself.
- **Dark adaptation** (`materials.ts` `adaptUniforms`, `curves.ts` `adaptStep`): a grey, noisy, albedo-free term on room surfaces only (walls, lintels, floors, ceilings, frames, doors, decals; props stay dark masses), fading out between 1.0 and 2.1 m; it starts 12 s after the last flash and builds over 10 s; a flash resets it (reduced-flash keeps 40 %). Optional settings field `darkAdaptation` (0..1.5, default 1; no UI). The old near "dark" light now lights only the viewmodel.
- **The hunter's read** (`creature/`): black (~0.6 % albedo) but wet: a broad clearcoat sheen plus a compressed wet edge
  (`cr_rim`) so its form shows at 5-8 m where it is otherwise black on a black corridor; thicker forelimbs, torso and
  shoulder yoke, shallow rib grooves and no pale bone knobs (it read as a "skeleton scorpion"); the dish lining is paler
  and its retro-reflection stronger; the eyeshine sprite now fades in from 5 m (was 8); `lunge` (charge) is lower with the
  dish up at the prey and both forelimbs reaching. Debug: `__muzzleRender.poseHunter = {x, z, facing, posture, speed, mode}`
  draws the creature there in that posture regardless of the sim (`scripts/shots.cjs --only creature|creature-mem`).
- `world.doors` holds only doorways WITH a door: look states up with `doorAt(world.doors, doorwayIndex)` (`util.ts`), never `world.doors[doorwayIndex]`.
- Debug URL params (with `?debug=1`): `adapt=0..1` forces the adaptation level, `adaptk=N` scales its strength, `memreproj=0..1` blends the memory between screen-locked and world-locked. `__muzzleRender` exposes `adapt` and `markers {total, lit}`. `node scripts/shots.cjs --only nav` (or `navmem`) renders the navigation set and `docs/screens/nav-luma.json`.

## Debug hooks (`?debug=1`)

URL params: `?seed=N` (else random), `?autostart=1` (skip title, no pointer lock), `?debug=1` installs `window.__muzzle`; with `?debug=1` only (ignored otherwise, and the bot code is not even loaded):
`?bot=<name>` drives every night with a `src/bot` bot (`makeBot(name, seed)`, same names as `npm run sim -- --bot`; an unknown name fails at start-up with a message) through `observe()`, replacing keyboard and mouse;
`?paused=1` starts with `stepPaused = true` (nothing advances until `__muzzle.step(n)` or `stepPaused = false`).
`world` (live getter), `settings`, `game`, `setInput(partial)` (merged over input **every tick until changed**; `{}` clears; yaw/pitch deltas are per tick), `look(yaw, pitch?)` (absolute), `pulse('fire'|'reload'|'interact')` (true for exactly one tick), `teleport(x, z, yaw?) → bool`, `fullbright(bool)`, `stepPaused` (get/set: stop real-time stepping), `step(n = 1) → SimEvent[]` (works while paused; renders on the next frame), `getState()` (JSON: phase, screen, tick, time, player {x, z, yaw, pitch, room, mode, mag, reloading, flash, stamina}, hunter {x, z, mode, room, alert}, relaysDone, relaysTotal, lift, liftEta, shots, hunterHits), `overlay(text, map?)`, `teleportHunter(x, z)`, `hash()` (= `String(hashWorld(world))`, to compare a live run tick-for-tick with a headless one), `ready: true`. With `?debug=1` the audio engine also exposes `window.__muzzleAudio` (`getDebugInfo()`: voices, sustained loops, reverb slots, threat, beacons played, last sounds).
**Determinism across engines:** a seed reproduces a run exactly within one JS engine (Node ↔ Node, Chromium ↔ Chromium: `hash()` matches tick for tick), but results are **not bit-identical between Node and Chromium**: transcendental `Math` functions (`sin`, `cos`, `atan2`, `exp`, `log`, `pow`…) may differ by 1 ULP between V8 builds/platform libms, and the sim's chaotic dynamics amplify that. Seeds (and recorded inputs) are therefore not portable across engines: compare a browser run with a browser run (`scripts/engine-parity.cjs` shows where they diverge).
Recipe: wait for `__muzzle.ready`; set `stepPaused = true`; drive with `setInput`/`pulse` + `step(n)` for deterministic captures. Note the fire-rate cap: a second `pulse('fire')` within 24 ticks of the last shot is ignored.

## The Descent (the playable prologue)

A ~3 minute scripted first run on its own small level, `LEVEL_DESCENT` (`src/sim/level/descent.ts`: Sublevel 2, a service
annex of 9 rooms east to west: Holding Cage, Grate Walk with a 10 m barred grille onto the Return Passage, Pump Plant, Pipe
Gallery, Long Walk, Relay Room, Lift Lobby, Lift Car; one relay; a 15 s lift), built through the same data path as M1.
- `src/sim/descent/director.ts` — `DescentDirector` (a `WorldScript`): the beat state machine, pure and deterministic.
  Beats: 1 light (fire; walk by memory; green = way out) · 2 hearing it (it walks the passage behind the bars; turn to it) ·
  3 it hears you (fire once: it slams to the bars; be still until it leaves) · 4 letting it pass (against the wall; it walks
  the gallery, stops beside you, listens, passes; any sound you make = fail) · 5 the scream (it follows quietly and waits
  at the end of the gallery behind you; when you are well down the Long Walk it shrieks and charges, 3.6 m/s; a hit, or a
  shot within 0.8 m of it, staggers it 3 s; it then pursues at 1.6 m/s; get through the relay door and shut it; no hit =
  fail, 3 hits = it commits = fail, door left open = fail; reload taught if low) · 6 the relay (hold E; the arc) · 7 the lift (call; it comes from far away timed to
  arrive just after the doors open; get in; the doors close on it). Beats advance only on what the player did. It names
  lines (`DescentLine`, `DescentFail`); the words are in `src/ui/descent-lines.ts`. A fail sets `fail` (and a strike
  kills for real behind the fade); the game waits `DESCENT_FAIL_TICKS` (3.5 s: fade + one line) and re-creates the world
  with `createDescentWorld(seed, beat, attempt)`; a retry (attempt ≥ 2) is gentler where timing beat the player
  (beat 5: charge 3.0 m/s, stagger 3.4 s, pursuit 1.3 m/s; beat 7: it arrives 1.3 s later). The end (doors shut, +2.6 s) sets `done` and phase `won` without a `win` event;
  the lift machinery keeps running while the game holds black for `DESCENT_END_TICKS`, then Night 1 starts.
- `src/sim/hunter/tutorial.ts` — `TutorialBrain`: a scripted puppet (orders `idle`/`hold`/`walk`/`charge`/`pursue`),
  never the Auditor; it may read the player's position; it writes the same presentation hints (posture, headYaw,
  stepDb), so the presence rule and the renderer work unchanged; `serialize()` is null. The Auditor's memory, fairness
  invariants and tests are untouched (they run on nights only).
- Game (`src/game/game.ts`): `mode` 'night' | 'descent'; `startDescent(beat)`, `skipDescent()` (pause, only once
  completed), `toNight()` (the transition: same screen, no title, `recordNightStarted`); no memory saved, no stats,
  no death/win screens in the Descent. It counts as completed (`recordDescentDone`) when the lift goes down, before the
  fade ends. The renderer follows `world.level` and rebuilds its stage when it changes.
- Meta: `muzzle.meta.v1.descents` (count, written only once > 0). Begin runs the Descent while it is 0 (first run, also
  for existing players), then the title offers "The Descent" (replay) and pause offers "Skip The Descent".
  `recordDescentDone()` marks look/move/fire/hit/reload/door/relay/still as taught and queues the `plan` hint: the first
  night after it opens with "The plan is on the wall. Fire to read it. Three relays, then the lift." (`Coach.planMode`).
- HUD: in the Descent the director's line is the only text (`.teach`), plus the interact prompt; fails and the lift ride
  use a black curtain (`UINotice` `curtain`). Teaching lines (Descent and night coach) sit at 77.5 % of the height,
  ~21 px at 1080p (clamp 16-24 px), warm off-white at 86 % alpha with a soft dark halo, 1.1 s in / 1.6 s out.
- Debug: `?debug=1&autostart=1&mode=descent&beat=N` starts at beat N; `&bot=descent[:mistake]` plays it with the
  `DescentBot` (`src/bot/descent.ts`; mistakes `move-on-pass`, `no-shoot`, `turret`, `leave-door`, `stay-out`,
  `fire-in-lift`); `__muzzle.descent()` → status. Headless: `npx tsx scripts/descent.ts [--mistake m] [--from N] [--verbose]`;
  live captures: `node scripts/descent-shots.cjs` (docs/screens/descent-*.png); audio: `node scripts/audio-render.cjs
  descent-bars descent-passby`. Tests: `tests/descent.test.ts`, `tests/descent-meta.test.ts`.
- Bot observations carry `tutorial: {beat, line, fail}` in the Descent only (the line is on the player's screen).

## M1 level

30 rooms on 70 × 55 m (`docs/level1-map.txt`, `docs/level1-map.svg`). Start in the Lift Lobby (west); the Auditor starts in the Coolant Plant (east). The Spine is a 45 m east–west corridor. Relays: Hydrophone Lab (north), Machine Hall (east, 18 × 14 m, 6 m ceiling), Flooded Pump Hall (south-east, water floor). The Anechoic Chamber sits south of the Spine behind an antechamber. Dead ends: Lift Car, Stairwell B (collapsed), Cold Store.
