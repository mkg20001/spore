---
name: node-b
description: Start a second Spore dev instance ("node B") next to the main one, with its own home under ~/spore-b, to test P2P features (radio, chat, transfers) between two nodes on one machine. Triggers on: start node b, second node, second instance, run two Spores, test between two peers locally.
---

# Node B: a second Spore dev instance

Node A is the usual `nix run .#dev` (Vite on 1420, identifier `dev.scobru.spore`). Node B runs the
same checkout with a separate home, Vite port and app identifier:

```sh
HOME=~/spore-b/home CARGO_HOME=~/.cargo RUSTUP_HOME=~/.rustup \
  nix run .#dev -- --config '{"identifier":"dev.scobru.spore-b","build":{"devUrl":"http://localhost:1520","beforeDevCommand":"npm run dev -- --port 1520"}}' \
  > ~/spore-b/dev.log 2>&1
```

- `HOME=~/spore-b/home` gives B its own config, library, downloads and keys.
- `CARGO_HOME`/`RUSTUP_HOME` point back at the real ones, or cargo re-downloads every crate into B's home.
- `identifier` must differ from A's: GTK apps with the same id hand off to the running one, so B
  otherwise exits with status 0 and no message right after `Running target/debug/spore`.
- Vite gets port 1520 (`devUrl` has to match), because A holds 1420.

## Running it from an agent

- Start it as a tracked background task (e.g. `run_in_background`), not `nohup … &`: a detached job
  is killed with the shell that started it.
- Rotate the log first if it is worth keeping: `mv ~/spore-b/dev.log ~/spore-b/dev.log.old`.
- B is up once two processes exist: `pgrep -c -x spore` returns 2 (or 1 if A isn't running).
  Wait for that with an until-loop, not fixed sleeps.
- B shares `src-tauri/target` with A: Rust changes rebuild for both, and A's build lock can make B wait.
- Stop B by closing its window; the dev server exits with it.
