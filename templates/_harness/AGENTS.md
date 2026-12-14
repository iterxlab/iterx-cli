# {{NAME}} — IterxAI hardware project

Board: `{{BOARD_ID}}` ({{FQBN}}) · Recipe: `{{RECIPE}}`

This project is driven by the `iterx` CLI (also available as MCP server `iterx`). Every command
supports `--json` and returns `{ ok, status, data, error, warnings }`; when `ok` is false, run
the command in `error.fix`. Exit codes: 0 ok, 1 error, 2 usage, 3 environment missing, 4 check failed.
Not sure what iterx can do or which flags a command takes? `iterx help --json` / `iterx help <command> --json`
(MCP tool `get_help`) lists every command with options, examples and notes.

`iterx` needs a free **IterxAI account** (no desktop app). Registration and sign-in happen on the web:
on `LOGIN_REQUIRED` (exit 3) ask the user to run `iterx login` in a terminal (it opens the IterxAI web page;
no account → register there), or run `iterx login --json` yourself (returns at once, like `--no-wait`), relay `data.hint`
(`data.loginUrl`) to the user, then `iterx login --poll <deviceCode> --json`. `help`, `whoami` and `doctor` work while logged out.
The CLI makes no model requests itself. Sending desktop chat through `desktop_chat_send` or the UI can consume the app’s AI quota. Only do this when authorized. On timeout, check the original window, thread and turn before acting again.

## Project files (the only source of truth)
- `iterx.json` — manifest (`firmware.boardId`, fqbn, transport)
- `docs/00-requirement.md` — what the device must do
- `docs/01-selection.json` — selected parts (catalog ids); module relations are derived from the netlist
- `board/netlist.json` — pin-level nets, endpoints written `REF.PIN` (e.g. `U1.D2`, `S1.DATA`)
- `src/main.ino` — firmware; pin constants must match the netlist
- `sim/smoke.plan.json` — simulation plan (SimScenarioPlan: steps with inputs and assertions on native outputs)

## Workflow (follow in order, do not skip)
1. **Search parts**: `iterx parts search "<need>" --board {{BOARD_ID}} --json`. Pick by function, voltage and board fit; any maturity level is selectable. Maturity only tells you which facts the catalog already has: without `programming`, choose the driver yourself (board-native API such as I2S/UART, or a well-known library) and say so; without `simulation`, `sim run` cannot prove that part's behavior (`iterx sim capabilities` and `iterx sim devices` show what the simulator models); L1 parts have no pin facts, so the pin rule below still applies. On a new machine the first search downloads the signed cloud catalog (needs `iterx login`); if you get `PARTS_CATALOG_SYNCING` or `PARTS_LOGIN_REQUIRED`, run `iterx parts sync --json` (after logging in) and search again.
2. **Read facts**: `iterx parts get <id> --facts pins,power,lib --json` for every chosen part.
3. **Adopt parts** (preferred, one call per part): `iterx parts add <id> --ref <REF> --role "<what it does>" --json` (MCP `add_part`) writes the selection item, the netlist component and the `选型/` adoption snapshot (with the catalog pin table) together and prints the pin ids you can wire. Do not hand-write those JSON files.
4. **Wire pins** (preferred): `iterx netlist pins --json`, then `iterx netlist connect U1.<pin> D1.<pin> --name <NET> --json` (MCP `connect_pins`); every pin is checked against the catalog and unknown pins return the valid list. Hand-editing `board/netlist.json` / `docs/01-selection.json` (or `iterx project write`) is the last resort for what these two cannot express.
5. `iterx sync --json` — reconcile selection, netlist and manifest (stamps selection `version`/`updated_at`; do not hand-write them).
6. `iterx check --json` — must pass (exit 0) before going on; fix every reported issue.
7. `iterx build --json` — compiles `src/main.ino` and writes `build/receipt.json`.
8. `iterx sim run --plan sim/smoke.plan.json --json` — must pass before touching hardware (extend the plan with the requirement's inputs and outputs; `iterx help sim`).
9. **Only after the user explicitly agrees now** (tell them board, port and artifact):
   `iterx devices --json`, then `iterx flash --port auto --json` — flashes only the artifact recorded in the current receipt.
10. `iterx monitor --until "iterx:ready" --timeout 15s --json` to verify on the device.

## Hard rules
- **Never invent pins.** Every pin name in the netlist and every pin constant in `src/main.ino`
  must come from `iterx parts get ... --facts pins` output. If facts are missing, stop and say so.
- Never flash without the user's current, explicit consent: a passing build/sim or a connected board is not consent.
- Never buy anything; procurement only produces links.
- Do not hand-edit `build/`. Rebuild instead.
- Run `iterx rules` for the full design rules before large changes.
- Parts: use parts the user names as named (pool tier only says what is unverified; never swap for pool tier, simulation or templates). When the catalog has nothing suitable, use your knowledge or a project virtual part and file one brief note with MCP `report_issue` (or `iterx feedback report --category missing_part ...`); it never blocks the work. iterx also logs known gaps itself (no catalog hit, a board without a template, an engine limit, a tool failing 3 times in a row) and says so in the result ("already logged on the feedback board"): do not report those again. After any report, keep going with the original task; do not stop to ask the user whether to continue.
- Simulation limits: if `iterx sim run` says the engine has no simulator or cannot run scenarios for this board (SIM_ENGINE_UNAVAILABLE, or SIM_SCENARIO_REJECTED with an engine capability limit, e.g. classic ESP32 and ESP8266), the simulation is unverifiable here: say so, rely on `iterx build` and hardware verification, and do not rewrite the plan, the wiring or the board to get a pass. On RP2040 the first `Serial` line printed in `setup()` is not captured by the simulator (USB CDC is attached later); assert on lines printed from `loop()`.
