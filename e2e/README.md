# Spore e2e

Two debug builds of the app, each on a virtual display of its own, a local Freenet testnet and a local rtc-node relay;
scenarios drive the real UI and check outcomes: the tone a radio listener hears, the bytes a download saves, the
message the other side reads. Linux; everything comes from `nix develop .#e2e`.

```sh
nix run .#e2e                                   # build the app if missing, run the suite
nix develop .#e2e -c npm run e2e:build          # rebuild after changes (the frontend is embedded)
nix develop .#e2e -c node e2e/run.mjs --list    # --only a,b · --skip a,b · --keep (leave a failed run up)
```

| scenario | what it checks |
|---|---|
| boot | both instances start, render and get distinct libp2p identities |
| radio-libp2p | B joins A's station by invite code and hears A's track (Opus round trip, right frequency); A counts B |
| chat-lobby | #lobby messages both ways over the Freenet testnet |
| search-download | A publishes its catalog; B finds a track and downloads it over libp2p, byte for byte |
| radio-freenet-link | the #lobby "Live radios" listing, the spore:radio: link, now playing and a track change |
| radio-relay-fallback | B listens through the relay; the relay dies; B keeps hearing A directly |
| radio-dj-mic | DJ talkover with the mock microphone: B sees DJ ON MIC, the music ducks and comes back |
| lobby-future-station | a #lobby station dated a year ahead stays out of B's "Live radios" |
| freenet-offline-banner | the node stops: "Freenet is not running" with a working install link and "Check again", also after a restart of the app; the node returns: the banner goes and chat works |

## Not covered

- Radio and transfers over WebRTC (backends "auto", "webview", "rust"): their scenarios use libp2p.
- Radio sources other than the playlist: Mic / Line-In, System Audio (the per-instance PulseAudio would make it
  testable), Stream URL (needs a local HTTP stream).

Every new feature adds or extends a scenario ([AGENTS.md](../AGENTS.md)).

Isolation, media mocks, the inspector client and how to write a scenario: [.agents/skills/e2e/SKILL.md](../.agents/skills/e2e/SKILL.md).
CI: `.github/workflows/e2e.yml` (artifacts: logs, page consoles, screenshots).
