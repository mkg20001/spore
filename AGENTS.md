# Agent notes

Architecture: see [ARCHITECTURE.md](ARCHITECTURE.md). Dev: `nix run .#dev`.

## Skills

- [node-b](.agents/skills/node-b/SKILL.md): run a second Spore instance under `~/spore-b` to test P2P features between two local nodes.
- [e2e](.agents/skills/e2e/SKILL.md): the end-to-end suite (`nix run .#e2e`): two headless instances, a local Freenet testnet and relay, scenarios for radio, chat, search and downloads. Run it after changes to those.
