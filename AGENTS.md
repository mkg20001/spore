# Agent notes

Architecture: see [ARCHITECTURE.md](ARCHITECTURE.md). Dev: `nix run .#dev`.

## MUST: every feature comes with an e2e scenario

Every new user-facing feature, and every change to one, adds a scenario in `e2e/scenarios/` or extends the one
covering it, in the same PR. The scenario checks the outcome a user would get (what the other instance hears,
reads or receives), not just that the UI changed. A bug fix adds the check that would have caught it. Run
`nix run .#e2e` before opening the PR; the CI job (`.github/workflows/e2e.yml`) must pass. If a feature can't be
covered yet (a missing mock, hardware, an outside service), say so in the PR and in `e2e/README.md`'s
"Not covered" list, with what it would take.

## Skills

- [node-b](.agents/skills/node-b/SKILL.md): run a second Spore instance under `~/spore-b` to test P2P features between two local nodes.
- [e2e](.agents/skills/e2e/SKILL.md): the end-to-end suite (`nix run .#e2e`): two headless instances, a local Freenet testnet and relay, scenarios for radio, chat, search and downloads. Run it after changes to those.
