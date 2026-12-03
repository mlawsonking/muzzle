# MUZZLE

An original first-person horror shooter for desktop browsers. Total darkness inside an abandoned deep acoustic
research station; your pistol's muzzle flash is the only light, and every shot tells the Auditor — an eyeless,
unkillable hunter that hunts by sound — where you are. Throw three power relays, call the lift, survive the wait.

Status: foundation/skeleton. The simulation core is real; rendering, audio, UI and the hunter brain are thin
provisional stand-ins. Start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Requirements

Node 22+. Dependencies are pinned exactly (`three@0.170.0`, Vite, TypeScript, vitest, tsx).

## Commands

```sh
npm install
npm run dev                          # Vite dev server
npm run build                        # typecheck (incl. sim purity) + static build to dist/ (relative base, host anywhere)
npm run preview                      # serve dist/
npm test                             # vitest suites
npx tsc --noEmit                     # typecheck only
npm run map                          # regenerate docs/level1-map.txt and docs/level1-map.svg
npm run sim -- --runs 50 --bot objective   # headless bot stats (bots: objective, objective-walk, random)
npm run smoke                        # built game in headless Chromium (Playwright) -> docs/screens/*.png
```

## Play

WASD move · Shift run · C crouch · mouse aim · left click fire · R reload · E interact (hold on relays) · Esc pause.
Headphones recommended. URL params: `?seed=N`, `?autostart=1`, `?debug=1` (see ARCHITECTURE.md, "Debug hooks").

## Layout

```
src/sim/     deterministic simulation (pure TS, 60 Hz, seeded RNG) — runs in Node
src/render/  three.js presentation (provisional greybox)
src/audio/   Web Audio presentation (provisional clicks)
src/ui/      DOM screens and HUD (provisional)
src/game/    main loop, input, settings, persistence, debug hooks, presentation contracts
src/bot/     headless bot players + harness
tests/       vitest
scripts/     map dump, sim CLI, Playwright smoke test
```

All art and audio are procedural; there are no third-party assets.
