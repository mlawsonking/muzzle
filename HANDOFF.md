# MUZZLE: handoff

Read this, then `docs/ARCHITECTURE.md` (the code contract). Together they replace the session that built M1.

## What this is

An original first-person horror shooter for desktop browsers, built for Michael (owner, sole player for now).
Total darkness; the muzzle flash is the only light; every shot tells the one unkillable hunter, the Auditor,
where you are. It hunts by sound and learns the player across nights (localStorage).
Setting: Station Halcyon, Sublevel 3, an abandoned deep acoustic research station.

Owner's brief, verbatim: "be ambitious. this is a time where you get to flex what you can do graphically and
with visual ambiance and dread." "it should be legitimately intense to play." Hunted, not a power fantasy.
Content can go dark. It must be original (no other game's characters, levels, look or audio).

## State: M1 built, awaiting Michael's play-through (HARD STOP)

M1 = one floor, gun and flash, spatial sound, the hunter with sound-driven hunting and learning v1.
Do not start M2 until Michael has played M1 and given his judgment.

Nobody has played it with human hands, eyes or ears. Everything was verified headless (software WebGL,
offline audio analysis, bots). See "Unverified" below; be honest with him about it.

## Run

```
npm ci
npm run dev            # play locally
npm run build          # typecheck + dist/ (static, relative base, ~960 kB without maps)
npm test               # vitest, 160 tests
npm run sim -- --runs 60 --bot cautious [--nights 10]   # headless bot stats
node scripts/playtest.cjs      # bot drives the live game in headless Chromium
node scripts/shots.cjs         # screenshot sets into docs/screens/
node scripts/audio-render.cjs  # offline audio scenes + analysis into docs/audio/
```
Debug: `?debug=1` (F3 overlay, M map), `&autostart=1`, `&seed=N`, `&bot=cautious`. See ARCHITECTURE.md.

## Architecture in five lines

- `src/sim/` pure deterministic 60 Hz simulation (level, sound propagation through a room/portal graph,
  player, gun, hunter brain, memory). No DOM. Runs in Node. `src/bot/` bots play it under a fairness rule.
- `src/render/` three.js 0.170.0: flash light + shadows, afterimage buffer, haze, procedural surfaces,
  creature (`creature/`), gun (`viewmodel/`), wayfinding signs and floor plans.
- `src/audio/` Web Audio: HRTF, every world sound routed through the sim's `propagate()`, procedural room
  impulse responses, all sounds synthesised (no samples).
- `src/ui/`, `src/game/` shell, onboarding, settings, persistence, loop, input, debug hooks.
- One Level data file (`src/sim/level/m1.ts`) drives collision, nav, sound graph and all geometry.

## Decisions made (and why)

- Fire rate capped at 2.5 shots/s in `MAX_SHOTS_PER_SECOND` (photosensitivity; must never exceed 3).
  Reduced-flash mode peaks at about a tenth of normal luminance with a soft attack.
- The hunter never reads the player's true position; it keeps a belief built from perceived sounds.
  Fairness invariants are tests (warning before every kill, shriek + wind-up before a charge, no camping,
  speed caps). Never weaken them.
- Stagger rule (changed deliberately during M1): a hit after 4 s without hits staggers at least 0.9 s;
  hits inside the window halve; the third makes it commit and push through. Standing and firing is fatal.
- No HUD except the gun's tritium sights, a dim interact prompt and objective line.
- Wayfinding is in-world: floor-plan boards, stencilled signs, red LEDs and an audible tick on unthrown relays.
- Sim results are deterministic per JS engine, not bit-identical between Node and Chromium (trig functions
  differ by 1 ULP). Seeds are not portable across engines. Fix later with a deterministic math layer if
  shared seeds or replays ever matter.

## Numbers at end of M1 (bots, headless)

Fresh memory: cautious 55% wins (median win ~4m50s), cautious-slow 37.5% (~6m50s), runner 2.5%, turret 0%,
random 0%. Night 10 with memory vs same-seed control: cautious 37.5% vs 50.8%; same-spot hider 19% vs 52%.
Hunter audible to the player ~40% of a run. Flash frame on medium: ~355 draw calls, ~115k triangles.

## Tuning pass after Michael's first play (branch `tune/next`, rendering/HUD side)

His reports: a relay throw did nothing he could see; relay rooms looked like every other door; he could not tell what
the hunter was ("looked like a skeleton scorpion"; "it appears to be a flash").
- Relay throw: a ~120 ms blue-white discharge lit FROM the panel (shadowed spot + near glow, sparks), burned into the
  afterimage, counted by the 3/s flash governor; lever follows the hold with pre-arcs; status lamps light; red blink ->
  steady amber; that room's doorway pips turn steady pale green-white; HUD `RELAY B RESTORED · 2 OF 3`, then
  `POWER RESTORED · CALL THE LIFT`. Found and fixed: the lever never moved (the sim keeps hold progress on the player).
- Relay rooms: larger double amber pips that breathe at 0.42 Hz, never dead; retro-reflective hazard frames and a big
  yellow letter board beside each door (they return the flash at 15-20 m); red floor spill at open thresholds; the brief's
  2nd line says what relay doors look like.
- Hunter: found that the afterimage composite painted the lit wall over thin dark limbs in 8 px blocks IN THE FLASH FRAME
  (perspective-correct uv in the re-projection grid + max() blending); fixed. Body: wet sheen + wet edge so its form shows
  at 5-8 m, thicker limbs/torso, no pale bone knobs, shallow ribs, paler dish, lower charge pose reaching forward; the
  memory burns it in as a black figure with a pale dish and fringe for seconds.
- Verify: `node scripts/shots.cjs --only creature|creature-mem|relay|relaydoor|routes` (see the script header).

## Known weak spots / unverified

- Never run on a real GPU: frame rate unknown. Quality tiers exist (low/medium/high).
- Never heard by a human: HRTF front/back, whether the shriek frightens, ear-fatigue duck, mix levels.
  Expected most synthetic: breath, hunter vocals, door creaks, casing tinkle.
- Run length: bots win in 5-7 minutes; the brief asked for 12-20. A human in the dark will be slower;
  unknown by how much. One floor may be too small.
- Dish glint at 25 m is subtle. The hunter at 8 m straight down a long dark corridor is still mostly a wet glint and the
  dish: there is nothing lit behind it to make a silhouette.
- Varying routes does not protect the player as much as intended; the patient player sits on the
  half-of-fresh floor at night 10.
- Pointer lock, fullscreen and raw mouse input only partly testable headless.
- Bundle is one ~870 kB chunk (254 kB gzip).

## Delivery (undecided: Michael chooses)

- Repo: `mlawsonking/muzzle` (private), branch `main`. All M1 work is pushed there. Push after every
  commit; the build container is ephemeral.
- Published as a PRIVATE Artifact at Michael's request: https://claude.ai/artifact/AR6i46cSDChgduGu41hZ6H
  (page = dist/index.html body without the html/head wrapper, plus dist/assets/*.js and *.css as files; no
  source maps). To update, rebuild and publish to that URL. Whether the live Artifact frame holds pointer
  lock and runs WebGL2 was not confirmed by a human at publish time; if it fails, fall back to the hub.
- His games live at games.michaelking.systems (repo `mlawsonking/games_hub`, private, owned by a separate
  games-manager session; its HANDOFF.md explains adding a game). Do NOT publish there or deploy anywhere
  until Michael says where. Nothing may ever be linked from or mentioned on michaelking.systems.

## Proposed next milestones (each ends in a stop for Michael)

- M2: act on his M1 play-through first (tuning, audio by ear, performance). Then the five-night structure:
  night progression, what carries over, a between-nights screen showing what it learned.
- M3: second and third floors with different acoustics and layouts; story told in images glimpsed in flashes.
- M4: weapons that trade sight for safety differently (shotgun, suppressed pistol, flare); a second hunter
  with a different sense.

## Working rules

Orchestrator designs, reviews and decides; builds go to subagents (Opus build, Sonnet test/ops, Haiku bulk).
Never weaken a check to pass. Report done / skipped / unverified separately. Update and push this file in the
same turn any milestone finishes.

## After M1: Michael's first play sessions (trial build)

He played M1 and likes the concept, but as a first-time player he was killed within seconds, could not
navigate without firing, could not hear the hunter at all, and could not tell what he was seeing. He wants
to be worked WITH on changes (propose and discuss; do not just run with a remark), without ruining what works.

- `main` and the original Artifact (AR6i46cSDChgduGu41hZ6H) are unchanged M1.
- Branch `tune/next` = trial build, published privately at https://claude.ai/artifact/ALinYJAwzXevV5DXbmE5kL
  (publish from scratchpad copy of dist; see Delivery). It merges `tune/first-night` (140 s opening grace,
  shots escalate by distance, learning waits for competence, corridor pass-by) and `tune/dark-nav` (doorway
  marker pips, world-anchored 11 s memory, dark adaptation that a flash resets, wall scuff/doorway air cues),
  plus: hunter audible (own mix bus, constant presence that goes silent only when it listens, new
  shriek/strike), relay arc and relay-room markings, creature readability, a "it, ten metres away" volume test.
- Agreed direction: constant audible presence with a distance gradient; silence = it is listening.
- Built (this branch): The Descent, the playable tutorial (see the section below). Not yet played by him.
- Built (merged from `tune/wayfinding`): route wayfinding on M1, see "Route wayfinding" below. Also from that branch:
  the `night` audio range is a compressed copy of `full` (a hunter click at 10 m sits ~14 dB under the gunshot, was 9;
  `src/audio/mapping.ts`, checked in tests/audio.test.ts and `scripts/audio-render.cjs`).
- Gun smoke no longer hides the corridor ahead in the flash frame (`src/render/fx.ts`): it is thrown forward less far,
  bursts open in its first 0.2 s, and toward the frame centre each puff is half as dense while the puffs stacked on
  the line of sight share one budget (`smokeAxisK`), so the centre's total cover stays under ~0.15
  (tests/smoke.test.ts). Off-axis and at the muzzle it looks as before; the next flash still lights old smoke.
- Known gaps on the trial: hunter hard to read at 8 m+ in dark corridors; quiet novice bot still dies at ~2m30s;
  nothing verified on a real GPU beyond his own play; nobody has played with the route signage yet.
- Merge `tune/next` to main only when he says the trial is the better game.

## Route wayfinding (M1, merged into `tune/next` from `tune/wayfinding`)

Why: he could not find relays B and C. What: signage placed BY RULE from the level graph (it stays right if the floor
changes): every route (lobby to each relay, relay to relay, relay to the lift) is the shortest walk through unlocked,
unbarred doorways. Directory signs on the wall facing each route turn (hanging 3.5 m ahead when that wall is > 9 m
away); double-sided hanging signs at each cluster of side doors in the Spine and North Corridor; blade signs beside
route doorways; yellow RELAY blades with the letter beside every relay-room door; painted floor lines from the lobby
to each relay (A solid yellow, B dashed white, C double red-orange: readable without colour) with a chevron and letter
every ~6 m; a third floor plan at the east end of the North Corridor; relay doorway double pips read as two at 20 m.
All of it is decals and plates in the existing per-room batches: no new draw calls.
- Code: `src/render/routes.ts` (pure route rules, tests/routes.test.ts), `src/render/routesigns.ts` (placement and
  painting, plus `wallSpace`: the shared wall claim; barred openings are pre-claimed so nothing goes on them),
  `src/render/levelgeo.ts` (M1: authored signage + route signs; any other floor: route signs only),
  `src/render/markers.ts` (relay pips). `root.userData.routeSigns` holds the placement report.
- On The Descent the rule yields two plain RELAY blades (outside the relay room's two doors) and nothing else: every
  route there runs through doors the director unlocks later, so no route exists when the floor is built. Tested
  (tests/routes.test.ts): both floors build, nothing on or across bars, nothing outside its room or above its ceiling.
- Verify: `node scripts/shots.cjs --only wayfind [--filter regex]` (way-*.png: lobby exit, every junction of each
  route, relay doors from 15 m, plan boards, dark pips).
- Screens kept: docs/screens/way-B2-lobby-exit, way-A4/A5 (North Corridor), way-B4/B5 and way-C5 (Spine), way-C6
  (Pump Hall), way-door-B-15m (all flash frames, 1280x720).
- Draw calls (medium, flash frame, headless): Spine 335 calls / 117k triangles (`shots.cjs --stats`); busiest
  Descent flash frame 156 calls / 109k triangles (beat 2, facing west).

## The Descent (playable tutorial, branch `tune/next`)

Why: his words after several nights, "i don't have any idea what i'm doing at the beginning", and he never noticed the
old hint lines. What: a ~3 minute scripted prologue on its own small floor (Sublevel 2, a 9-room service annex) that
ends with the lift going down into Night 1 on M1. It runs on Begin until completed once (also for existing saves), then
the title offers "The Descent" (replay) and pause offers "Skip The Descent". Nobody dies for good: a failed beat fades
to black with one line and restarts that beat from a checkpoint. Seven beats, one rule each (light; hearing it behind
bars; it hears you; letting it pass; the scream and the stagger; the relay; the lift). Night 1 then opens with "The plan
is on the wall. Fire to read it. Three relays, then the lift." Teaching lines (Descent and night coach) were made
readable: 77.5 % height, ~21 px at 1080p, warm off-white with a soft dark halo.
- Code: `src/sim/level/descent.ts` (level), `src/sim/descent/director.ts` (beats, checkpoints), `src/sim/hunter/tutorial.ts`
  (scripted TutorialBrain, never the Auditor: memory and fairness untouched), `src/ui/descent-lines.ts` (all the words),
  `src/game/game.ts` (mode, fades, transition), `src/bot/descent.ts` (DescentBot + wrong-move variants). Barred openings
  are a general level feature (`DoorwayDef.barred`). Contract details: ARCHITECTURE.md "The Descent".
- Jump to a beat: `?debug=1&autostart=1&mode=descent&beat=N` (add `&bot=descent` to watch the bot play it).
- Verify: `npx vitest run tests/descent.test.ts tests/descent-meta.test.ts`; `npx tsx scripts/descent.ts [--mistake m]`;
  `node scripts/descent-shots.cjs` (live, docs/screens/descent-*.png, ~30 min in software GL);
  `node scripts/audio-render.cjs descent-bars descent-passby` (overwrites docs/audio/report.json with only those scenes:
  restore it with git or run the full set).
- Measured (bots, headless): instant DescentBot 158 s; a human-paced bot (reads each line 2 s, walks at 70 %, pauses
  in the dark) 201 s, no fails. 105 words of teaching lines + 25 words of fail lines (src/ui/descent-lines.ts).
- Deviations from the orchestrator's design: Begin runs it (the title sits between the gate and it, as the pointer-lock
  gesture); the cage is a dark concrete cell, not barred; bullets pass the bars; the scream comes from behind, once the
  player is well down the Long Walk (fixed distance), with a 3.6 m/s charge, and a shot within 0.8 m of it counts as a
  hit (the lesson is "shoot it"); retries of beats 5 and 7 are gentler; extra lines "Turn toward it." (only if they do
  not), "White marks the lift.", "Get in."; five fail lines. The Descent ends without a 'win' event or stats.
- Unverified: a human playing it. Whether the pass-by and the charge frighten, whether 3-4 minutes feels right, whether
  the lines are read in time, whether the fail lines feel fair; any of it on a real GPU.
- Weak spots: the interact prompt (12 px, 46 % alpha, 73.5 %) still disappears against the lit gun in flash frames at
  1080p (descent-6-hold-flash.png); the lift door leaves slide on the car side, so from inside the car the closing doors
  read poorly; the bars are near-white in a point-blank flash; beat 4 relies on the player finding a wall (it releases
  the hunter after 15 s anyway); the UI flow's "death screen fully in by ~4.5 s" check failed once in five runs in
  software GL (timing), as did the sim's 2000-propagations-in-100 ms check once under parallel load.

## Hosting (added 21 Dec 2026, at Michael's request relayed from his other chat)

- Vercel project `muzzle` (team `mlawsonkings-projects`), git-linked to this repo. Site: https://muzzle-alpha.vercel.app/
- `vercel.json` (on `tune/next`): static build to `dist/`, source maps deleted after build, CSP
  `frame-ancestors 'self' https://games.michaelking.systems`, noindex. `.vercelignore` drops `docs/`.
- CAUTION: the project's production branch is `main`, but the live production deployment was made explicitly
  from `tune/next` (the trial build). A push to `main` would redeploy production from main, which is still
  original M1 and has no `vercel.json`. Either merge `tune/next` into `main` first (needs Michael's say) or
  redeploy from `tune/next` explicitly. Pushes to `tune/next` only make preview deployments.
- Hub entry lives in `mlawsonking/games_hub` (`games.json`, slug `muzzle`); follow that repo's HANDOFF.md.
- Plain curl to the site gets Vercel's bot checkpoint (403); verify with a real browser (Playwright).

## Hostile QA pass 1 (22 Dec 2026, branch `qa/hostile-pass-1` from `tune/next`, not merged)

Defect fixes only; no balance, content or feature change. The reference DescentBot runs end in the same world hash as before.
- The Descent could dead-end for good (and a first run cannot be skipped): relay thrown while the hunter was still at the
  door (beat 5), or the lift called within 6 s of the relay. Also: "Fire once." with an empty pistol never named R, and
  "Do not move." obeyed outside the gallery never ended. Tests: `tests/descent-softlocks.test.ts`.
- Browser faults: the crash message was covered by the pause menu; double presses counted extra nights; a mouse refused after
  a skip or restart showed the old pause screen; a late capture hid the cursor on the title; a lost WebGL context did not
  pause; taps shorter than a frame were lost; fast mice at low sensitivity could not turn quickly.
  Tests: `tests/game-faults.test.ts`.
- Unverified: vitest, the project's own typecheck and a real browser were not run in that session (dependencies absent).
- Open, needs Michael's choice: outside fullscreen, Ctrl (crouch) + W closes the tab; browsers do not let a page stop it.

## Hostile QA pass 2 (22 Dec 2026, branch `qa/hostile-pass-2` from `tune/next` 3a29869; merged and live, see Live state)

Defect fixes only; the night sim is untouched. One script change in The Descent's last beat (below).
- The Descent, lift: walking back out as the doors shut still counted as leaving, with the player in the lobby; now the lift
  waits and it charges, as when they never board. Stopping in the doorway stalled with no line; "Get in." comes back.
  `tests/descent-softlocks.test.ts`.
- Input: Win/Super cleared held keys on Windows/Linux; keys held through a retry/Night 1/Try again were dropped (Shift + W
  stopped); Chromium's cursor jump at capture could start the player looking at the ceiling (seen headless only).
- Flow: a capture landing after the WebGL context was lost, or on a hidden tab, started play. Quitting or reloading in the
  Descent's last fade owed the whole Descent again. A full disk reverted the hunter's memory to the older stored one.
  `tests/game-faults.test.ts`.
- Hub frame: the console error "Permissions policy violation: focus-without-user-activation" came from focusing a menu
  before the frame had been touched; `focusEl` (src/ui/dom.ts) waits for the frame's focus. `tests/focus.test.ts`.
- Short windows (under ~560 px): the title foot lay over the menu and swallowed clicks. Narrow ones: hints ran off both
  edges. Sound woken just before the tab was hidden played on unseen. `node scripts/qa-browser.cjs` (needs a build).
- Open: Vercel's bot checkpoint answered 403 inside the live hub frame for headless Chromium (twice), so the live game in
  the hub is UNVERIFIED. Check by hand that a real browser gets the game there, not a checkpoint page.
- Unverified: real GPU, real mouse capture, real tab switching (simulated), macOS, Firefox, Safari, anything by ear.

## Live state (24 Dec 2026): pass 1 + pass 2 are LIVE
- muzzle-alpha.vercel.app = `tune/next` @ aad5e7c (code identical to 89a1235), production deployment
  `dpl_72XELt5ctVTzpYWeSoyAH6X7WFYw`. Previous: 3a29869, `dpl_8vvp3Dei6xAoznDqbHJZHBumGs7i`.
- Checked before: typecheck, 189/189 tests, build, smoke, `scripts/qa-browser.cjs`. Checked live in headless Chromium at
  1280x560: bundle `index-CeZb5YD7.js` matches a local build, Begin captures the mouse and starts, no console errors.
- The first attempt (23 Dec) was refused by Vercel's free limit of 100 deployments a day on the account.
- Unverified: the game inside the live hub frame (Vercel's bot checkpoint blocks headless Chromium there).
