# MUZZLE — Architecture & Contracts

Read this first. Everything here is checked against the code at the time of writing; if they disagree, the code
(`src/sim/types.ts`, `src/game/contracts.ts`) wins and this file is a bug.

## Directory ownership

| Dir | Owner | Rule |
|---|---|---|
| `src/sim/` | sim core (shared, change by agreement) | Pure TS. No DOM, three, Web Audio, `Math.random`, `Date`, timers. Deterministic 60 Hz. Enforced by `tests/purity.test.ts` and `tsconfig.sim.json` (no DOM lib). |
| `src/sim/hunter/` | hunter AI | Replace `stub.ts` with a real brain; wire it in `hunter/index.ts` (`defaultBrainFactory`). |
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
`npm run sim -- --runs 50 --bot objective` (bots: `objective`, `objective-walk`, `random`; `--seed N --max SECS --verbose`) ·
`npm run smoke` (built game in headless Chromium, writes `docs/screens/*.png`; needs `npm run build` first).

## Sim public API (`src/sim/index.ts`)

World
- `createWorld({ seed, level?, brain?, memory? }): World` — `level` is a `Level` or `LevelDef` (default M1); `brain` is a `HunterBrain` or `(hunterId) => HunterBrain` (default stub); `memory` is fed to `brain.deserialize`.
- `step(world, input): SimEvent[]` — advance one tick, return that tick's events. Frozen (returns `[]`) once `phase !== 'playing'`.
- `makeInput(partial)`, `NEUTRAL_INPUT` — build `Input` structs.
- `teleportPlayer(world, x, z, yaw?)`, `teleportHunter(world, x, z, i?)` — debug/test; return false if the body does not fit.
- `serializeMemory(world)` — first hunter brain's `serialize()`; the game stores it in localStorage.
- `hashWorld(world)`, `snapshot(world)` — deterministic state hash / JSON-safe dump.
- `getLevel(def = LEVEL_M1): Level` — build + memoise the runtime level.

`World` fields (read-only for everyone but the sim): `seed, tick, time, phase ('playing'|'dead'|'won'), level, player, hunters[], brains[] (parallel to hunters), doors[] (DoorState: doorwayId, index, open, locked, openAmount 0..1 animated over 0.6 s), relays[] (id, thrown, progress, thrownAt), lift (phase 'unpowered'|'ready'|'moving'|'open', eta), stats (shots, hunterHits, relays, deathTime, winTime)`.

`PlayerState`: `pos, prevPos, vel, yaw, pitch, prev*, eyeHeight (1.62 stand / 1.05 crouch), radius 0.3, mode ('idle'|'walk'|'run'|'crouch'), crouching, stamina 0..1, bobPhase (+π per footstep: use sin(bobPhase)), noise 0..1, roomId, alive, interact {kind: 'door'|'relay'|'lift-panel'|null, targetId, progress}, weapon (WeaponState: weaponId, mag, reloading, reloadTimer, cooldown, flash = seconds of muzzle flash left, shotsFired)`.

Input (`Input`, one per tick, same for human/bot/debug): `moveX` (−1 left..+1 right), `moveZ` (−1 back..+1 forward), `yawDelta`, `pitchDelta` (radians to add this tick), `run, crouch, fire, reload, interact` (held booleans; fire/reload/doors/lift act on the rising edge, relays need interact held 2 s after a fresh press).

Movement: walk 1.6 m/s, run 4.2 (stamina drains in 9 s, refills in 6 s, needs 0.15 to start), crouch 0.8; accel 14 m/s². Footstep every 0.75 m walk / 1.15 run / 0.55 crouch. Standing still is silent. Running into a closed unlocked door bursts it open (`door-slam`); interacting while running also slams.

Level (`Level`, derived from one `LevelDef` in `src/sim/level/m1.ts`):
- `def` — the authored data: `rooms` (id, name, kind, rect, ceiling, acoustics {volume, reverb 0..1, floor 'concrete'|'grate'|'water'|'tile', damping 0..1}), `doorways` (id, a, b, normalAxis, at, width, height?, door? {initiallyOpen, locked?, heavy?}), `props` (kind pillar|locker|desk|tank|crate|shelf, rect, height), `hidingSpots`, `relays` (pos, facingYaw = the way the panel faces), `lift` (carRoomId, lobbyRoomId, doorwayId, panelPos, travelTime 45), `playerSpawn`, `hunterSpawns`, `leds` (3D pos, color, blinkPeriod; self-lit, not light sources).
- `walls: WallSegment[]` — vertical quads floor→`height` (= room ceiling); `normal` points into `roomId`. Shared edges produce two back-to-back segments (one per room). Doorway gaps are already cut out.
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
| `hunter-hit` | `hunterId, point` | a shot hit a hunter (before the brain reacts). |
| `player-death` | `by` | then phase = `dead`. |
| `win` | `time` | player inside the lift car after it opened; phase = `won`. |

Continuous sources are state, not events: relay hum ⇔ `relays[i].thrown`; lift machinery loop ⇔ `lift.phase === 'moving'` (the sim also emits a `lift-machinery` sound every 2 s for hearing).

## Sound model (`src/sim/sound.ts`, `soundgraph.ts`, numbers in `constants.ts`)

`SoundEvent {id, kind, pos (Vec3), loudness (dB @1 m), time, source 'player'|'hunter'|'world', sourceId, roomId, material?}`.
Base loudness `SOUND_LOUDNESS`: gunshot 125, dry-fire 50, reload mag-out 52 / mag-in 56 / slide 60, door open 56 / close 58 / slam 88 / locked rattle 54 / hunter bash 92, relay-clunk 112, panel-denied 50, lift-call 72, lift-machinery 96, lift-arrive 104, hunter-step 60 (+10·log10(speed/1.5), +5 grate, +10 water), hunter-click 74, breath 44, shriek 108, strike 90, body-fall 78.
Footsteps `FOOTSTEP_LOUDNESS[mode][floor]`: crouch 38/40/46/56, walk 52/54/60/68, run 66/68/74/82 for concrete/tile/grate/water.

`propagate(world, event, listener (Vec3, or Vec2 ⇒ head at 1.6 m), threshold = 25) → Propagation`:
- **direct** if same room or an unobstructed line (walls + closed doors) ⇒ `pathLength` = 3D distance, `apparentPos` = emitter, `occlusion` 0.
- else cheapest path through the portal graph: cost = metres + 2·dB; each portal crossed costs 3 dB open, 20 dB closed (+8 heavy). `apparentPos` = the last portal (in the listener's room) at the emitter height clamped to 0.5..2 m; `reverbRoomId` = emitter's room; damped rooms (anechoic, damping 1) cost a further 10 dB.
- `perceivedLoudness = loudness − 20·log10(max(1, pathLength)) − 0.08·pathLength − portal dB`; `audible = perceived ≥ threshold` (`HEARING_THRESHOLD_DB = 25`); `occlusion = min(1, dB/40)`; also `portals`, `closedDoors`, `listenerRoomId`, `direct`.
- Cost: one LOS raycast + a portal-pair scan; portal all-pairs (Floyd–Warshall) recomputed only when `world.doorsVersion` changes. ~2000 calls < 100 ms (tested).
Examples: walking on concrete is inaudible beyond ~20 m in the open; crouch-walking beyond ~5 m; a gunshot is heard map-wide.

## Hunter contract (`src/sim/types.ts`, `src/sim/hunter/`)

`HunterState {id, kind 'auditor', pos, prevPos, facing, prevFacing, vel, mode 'dormant'|'roam'|'investigate'|'stalk'|'charge'|'staggered'|'search'|'attack', gaitPhase (+π per 1.3 m stride), alert 0..1, targetPos, radius 0.45, height 2.4, roomId, modeTime}` plus world-managed `desiredVel`, `faceTarget`, `strideAccum`.
`HunterBrain { name; step(ctx, dt); onSound(perceived, ctx); onShotHit(shot, ctx); serialize(): JsonValue; deserialize(json) }`.
Per tick: player acts → shot hits call `onShotHit` → all sounds emitted this tick (not made by that hunter) that are audible at the hunter's head (y = 2.2) go to `onSound` → `step` → the world integrates movement.
`HunterContext`: `hunter` (mutate `mode`, `alert`, `targetPos`; mode changes become events automatically), `level`, `time`, `dt`, `random()` (world RNG), `world` (read-only; the Auditor should use only its senses), `touch()` (player distance if ≤ 0.9 m), `findPath(from, to)`, `lineOfSight(a, b)`, `moveToward(target, speed)` (must be called every tick to keep moving; world applies accel 10 m/s², collision, auto-opens unlocked doors in the way with a loud `door-bash`, emits footsteps), `faceToward(p)`, `vocalize('hunter-click'|'hunter-breath'|'hunter-shriek')`, `strike()` (kills iff player within 1.1 m; always makes a `hunter-strike` sound).
The stub (`StubBrain`) walks to the true position of the last sound ≥ 30 dB perceived, staggers 2 s when hit, winds up 0.6 s on touch then strikes, roams to random rooms otherwise. It can be stagger-locked by repeated hits; the real brain must handle that.
There is no body–body collision between player and hunter.

## Bots (`src/bot/`)

`Bot { name; act(obs: BotObservation): Input }`, `runEpisode(bot, {seed, maxSeconds, brain?, memory?})`, `observe(world, events)`.
Fairness rule (enforced structurally: bots never receive the World): own state, level layout, HUD objective state, other sounds as perceived at the bot's head via `propagate`, door states within 2.5 m, and hunters revealed by the flash of the bot's own shot (LOS, ≤ 18 m, 120° cone) on that tick only.
`RandomWalkBot`, `ObjectiveBot` (nearest-first relays → lift → wait → board; shoots at hunter sounds heard directly within 8 m, then flees), `makeBot(name, seed)`.

## Presentation contracts (`src/game/contracts.ts`)

- `createRenderer(canvas, level) → { render(world, alpha, frameEvents), resize(w, h), setSettings(s), setFullbright(on), dispose() }`
- `createAudio() → { resume(): Promise (call from a gesture), update(world, frameEvents), setSettings(s), dispose() }`
- `createUI(root, settings, {onStart, onResume, onRestart, onSettings}) → { show(screen, world?), update(world, frameEvents), setSettings(s) }`, screens `'title'|'playing'|'paused'|'dead'|'won'`.
`frameEvents` = concatenated events of all sim ticks since the previous frame. The muzzle flash should be driven by `player.weapon.flash` (sim time) so it freezes when the sim is paused; `settings.reducedFlash` must dim it.

Game loop (`src/game/game.ts`): rAF, `dt` clamped to 0.25 s, fixed-step accumulator, ≤ 8 ticks/frame, `alpha = acc / DT`. Mouse deltas go to the first tick of a frame. Pointer lock on Start; losing it pauses (Esc). With `?autostart=1` there is no pointer lock and Esc toggles pause.

Persistence (`src/game/persistence.ts`): settings `muzzle.settings.v1` = `{masterVolume 0..1, mouseSensitivity ×0.0022 rad/px, reducedFlash, fov}`; hunter memory `muzzle.memory.v1` = `serializeMemory(world)`, saved on death/win/restart, loaded into each new world.

## Debug hooks (`?debug=1`)

URL params: `?seed=N` (else random), `?autostart=1` (skip title, no pointer lock), `?debug=1` installs `window.__muzzle`:
`world` (live getter), `settings`, `game`, `setInput(partial)` (merged over input **every tick until changed**; `{}` clears; yaw/pitch deltas are per tick), `look(yaw, pitch?)` (absolute), `pulse('fire'|'reload'|'interact')` (true for exactly one tick), `teleport(x, z, yaw?) → bool`, `fullbright(bool)`, `stepPaused` (get/set: stop real-time stepping), `step(n = 1) → SimEvent[]` (works while paused; renders on the next frame), `getState()` (JSON: phase, screen, tick, time, player {x, z, yaw, pitch, room, mode, mag, reloading, flash, stamina}, hunter {x, z, mode, room, alert}, relaysDone, relaysTotal, lift, liftEta, shots, hunterHits), `ready: true`.
Recipe: wait for `__muzzle.ready`; set `stepPaused = true`; drive with `setInput`/`pulse` + `step(n)` for deterministic captures. Note the fire-rate cap: a second `pulse('fire')` within 24 ticks of the last shot is ignored.

## M1 level

30 rooms on 70 × 55 m (`docs/level1-map.txt`, `docs/level1-map.svg`). Start in the Lift Lobby (west); the Auditor starts in the Coolant Plant (east). The Spine is a 45 m east–west corridor. Relays: Hydrophone Lab (north), Machine Hall (east, 18 × 14 m, 6 m ceiling), Flooded Pump Hall (south-east, water floor). The Anechoic Chamber sits south of the Spine behind an antechamber. Dead ends: Lift Car, Stairwell B (collapsed), Cold Store.
