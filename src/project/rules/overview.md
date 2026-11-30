# Project files (written through the IterxAI project transaction)

Single source of truth per fact (never duplicate a fact in another file):
| Fact | Owner file |
|---|---|
| Goals, constraints, acceptance | `docs/00-requirement.md` |
| Members, qty, instance ids, chosen Part/SKU, instance config | `docs/01-selection.json` items[] |
| Who connects to which functional pin | `board/netlist.json` |
| Pin assignment, digital I/O intent, simulationTests, productForm, boardOutline | `design/constraints.json` |
| Executable firmware behaviour | `src/main.ino` |
| Firmware target + exact dependency locks | `iterx.json` firmware (derived; `iterx sync`) |
| Simulation plans | `sim/*.plan.json` (SimScenarioPlan; `iterx sim run --plan`) |
| Board geometry, pads, copper | `board/board.json` (`iterx board generate`) |
| 3D enclosure intent, mounting, mechanical joints, V3 Replicad source | `design/enclosure-intent.json`, `design/mounting.json` (`project write`), `design/mechanical-relations.json` & `cad/**/*.mjs` & `design/structure/*` (host-managed via `iterx assembly generate`) |
| Build/sim/DRC evidence | `build/receipt.json` and other receipts (evidence only, never design input) |

Write these files only with `iterx project write|patch|delete` (one atomic transaction per call, same validation as the desktop AI; MCP `write_project_files`/`patch_project_files`/`delete_project_files`), and commit 3D structure via `iterx assembly generate`. Runtime-owned fields are computed by the transaction (`iterx sync` computes them for files changed outside a transaction): omit them when writing files. After any edit run `iterx check --json` and fix every `error` with its `fix`. Format contracts: `iterx rules selection|netlist|design|firmware|assembly`.
