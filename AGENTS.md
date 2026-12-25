# iterx-cli

Agent-friendly hardware toolchain CLI (`@iterx/cli`) for parts selection, project scaffolding, netlist wiring, build/flash/serial, simulation, and MCP.

## Tech Stack & Contracts

- **Node >=22, pure ESM JavaScript** (`.mjs` + JSDoc, `"type": "module"`). **No TypeScript**, no build step; tests use `node:test`.
- Single runtime dependency: `@iterx/builder` (`iterb` for compile/flash/serial/sim).
- **Generated contracts (DO NOT hand-edit)**:
  - `src/generated/` (`cli-core.generated.js`, `*.d.ts`) — rules, schemas, dependency gate, sim translation.
  - `skills/iterx-hardware/references/generated/` (`*.md`) — hardware, simulation, and delivery guides.
  - Exported from desktop repo (`iterxAI`); verify via `npm run check:contracts` (`--desktop=../client` or `ITERX_DESKTOP_REPO`; `--write` to sync).

## Commands

- `npm test` — offline `node:test` suite (`test/*.test.mjs`, never touches `~/.iterx`; `ITERX_DESKTOP_REPO` enables cross-repo parity; `ITERX_E2E=1` enables E2E).
- `npm run check:package` — offline package & public-content gate + `npm pack --dry-run`.
- `npm run check:contracts` — verify `src/generated/` and `skills/iterx-hardware/references/generated/` against desktop repo.
- `npm run check:release` — maintainer release gate (`--release` + `ITERX_DESKTOP_REPO`).

## Architecture & Invariants

- The CLI calls no LLM directly. Desktop chat runs the app’s model and may consume quota. Send once. On timeout, inspect the same window, thread and turn before deciding what to do next.
- Dependency direction: `src/core/` <- domain modules (`parts/`, `project/`, `toolchain/`, `sim/`, `preview/`, `community/`, `feedback/`, `bridge/`) <- `src/commands/` <- `src/mcp/`.
- Commands are non-interactive, support `--json`, and return `{ ok, status, data, error, warnings }` with actionable `error.fix` (exit codes: `0` ok/warn, `1` business, `2` usage, `3` env/auth, `4` validation).
- Safety: `iterx flash` requires sha256-matched artifacts and explicit user consent; never auto-purchase.

<directory>
plugins/      DeepSeek Harness bundle and project MCP template (dsh-plugin-iterx/)
bin/          CLI entrypoint (`iterx.mjs` -> `src/cli.mjs`)
src/          ESM modules (`core/`, `commands/`, `mcp/`, `parts/`, `project/`, `toolchain/`, `sim/`, `bridge/`, `preview/`, `community/`, `feedback/`, `generated/`)
skills/       Packaged `iterx-hardware` skill + `references/` + `references/generated/`
templates/    Project templates (`blink/`, `dht-oled/`, `boards.json`, `_harness/`)
scripts/      `check-package.mjs` (+ `probe-engine-fit.mjs` release probe), `check-contracts.mjs` (not shipped)
test/         `node:test` regressions and fixtures
docs/         `ARCHITECTURE.md`
aliases/      Package alias wrappers
create-iterx/ `npm create iterx` wrapper package
</directory>

[PROTOCOL]: Keep <= 3 KB; update when top-level structure or commands change.
