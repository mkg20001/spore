---
name: e2e
description: Run, debug and extend Spore's end-to-end suite (e2e/): two app instances on virtual displays of their own, a local Freenet testnet and rtc-node relay, scenarios that drive the real UI and check what a listener hears or a download saves. Triggers on: run the e2e tests, e2e scenario fails, add an e2e scenario, test radio end to end, test between two instances headless, CI e2e job.
---

# Spore e2e

```sh
nix run .#e2e                                   # build the debug app if missing, run every scenario
nix develop .#e2e -c npm run e2e:build          # rebuild after frontend or Rust changes (the dist is embedded)
nix develop .#e2e -c node e2e/run.mjs --list    # scenarios; --only a,b / --skip a,b / --keep
```

Output: `.e2e/runs/<suite>/<scenario>/` (`harness.log`, per instance `app.log` and `console.log` (the page's
console), `shots/`), `summary.md` and `summary.json`. `.e2e/cache/` keeps freenet and rtc-node.

## What a run is (e2e/lib/harness.mjs)

- Each instance: its own Xvfb display, HOME, XDG dirs and rtc-node state, no D-Bus (so the single-instance
  plugin doesn't hand B to A), a private PulseAudio with null sinks only (real-time playback, never a sound
  card; ALSA's null device behind it), WebKit's mock microphone (`SPORE_E2E=1`, debug builds), links logged by an
  `xdg-open` shim. Never your display, audio or Spore profile.
- `freenet: true`: `freenet local` on a free port (pinned in `e2e/freenet-tools.json`), both instances on it.
- `relay: true`: a local rtc-node relay, the instances' only bootstrap. Without one they get an unreachable
  bootstrap: runs never join the public libp2p network (the relay too).
- Pages are driven through WebKit's inspector (`e2e/lib/inspector.mjs`): `inst.page.eval/evalAsync/waitFor`,
  `inst.ui.click/fill/waitText` (text, aria-label, title or placeholder; `css:…`, `exact:…`).
- `inst.ui.realClick(…)` is an X click: needed wherever audio starts (WebKit runs an AudioContext only after a
  real user gesture). It checks nothing covers the element and clicks the main window by title (tooltips are
  windows of their own).
- `window.__sporeE2E.libp2p` (harness mode only): what the UI doesn't show, e.g. the radio player's context.

## Writing a scenario

Required for every new or changed feature (AGENTS.md): add a scenario or extend the one that covers it.

A file `e2e/scenarios/NN-name.mjs` exporting `{ description, freenet?, relay?, instances?, timeoutMs?, run(run) }`;
shared steps are in `e2e/lib/spore.mjs` (`setup`, `tab`, `scanMusic`, `startBroadcast`, `listenByLink`,
`joinByInvite`, `onAir`, `waitHears`). Check outcomes, not that the UI moved: what B hears (`waitHears`: a tone's
frequency), the bytes B saved, the other side's view. Test music is pure tones (`e2e/lib/fixtures.mjs`), each track
its own frequency.

## Traps

- `instance.configure({...})` sets localStorage and reloads; the old page can overwrite values while it goes, so it
  re-checks them.
- The listener's buffer holds a second or two: poll in short windows (`hears(inst, 500)`) when a level must drop.
- A scenario that passes in a few seconds may check nothing: look at its screenshots and `console.log` once.
