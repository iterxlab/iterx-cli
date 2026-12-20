/**
 * [INPUT]: 无外部运行时依赖；与 src/commands/*.mjs 各命令导出的 `command` 保持逐字段一致（由 test/usage-hints.test.mjs 守卫）。
 * [OUTPUT]: 对外提供 COMMAND_META（命令名 → { name, summary, usage, subcommands? } 只读元数据表）。
 * [POS]: commands 的零依赖元数据快表：供 CLI `--help` / `help <cmd>` 与 MCP `get_help` 在不加载命令实现与重依赖（cli-core、@iterx/builder）的情况下即时响应。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
export const COMMAND_META = Object.freeze({
  "parts": {
    "name": "parts",
    "summary": "Search the IterxAI parts catalog and fetch part facts (pins, power, libraries, maturity L1-L5)",
    "usage": "iterx parts search <query> [--board <id|fqbn>] [--kind <category>] [--limit 10] [--full] [--json]\niterx parts batch-search <q1> <q2> ... [--queries <json> | --queries-file <file>] [--board <id|fqbn>] [--kind <category>] [--limit 10] [--full] [--json]\niterx parts get <id> [--facts pins,power,lib,interfaces,sim,specs,evidence,procurement|all] [--full] [--json]\niterx parts batch-get <id1> <id2> ... [--ids <json> | --ids-file <file>] [--facts pins,power,lib,interfaces,sim,specs,evidence,procurement|all] [--full] [--json]\niterx parts add <catalog id|model> [--ref <REF>] [--role <text>] [--board <id>] [--replace] [--no-sku] [--json]   (adopt a part into the project: selection item + netlist component + 选型/ snapshot with its pin table, one step; e.g. --ref U2; --replace rewires the old part's netlist pins and design/constraints.json references by same pin id, else unique pin function, or fails PART_REPLACE_PIN_UNMAPPED without writing)\niterx parts remove <REF> [--json]   (remove a component from selection + netlist with its endpoints; design/constraints.json references are reported by iterx check)\niterx parts sync [--refresh] [--status] [--json]   (download/refresh the signed cloud catalog, ~10 MB; same catalog as the desktop app)\ncommon: --source auto|api|local  --refresh",
    "subcommands": [
      "search",
      "batch-search",
      "get",
      "batch-get",
      "add",
      "remove",
      "sync"
    ]
  },
  "rules": {
    "name": "rules",
    "summary": "Print the IterxAI rules (shared with the desktop app) and project file contracts for agents",
    "usage": "iterx rules [overview|selection|netlist|firmware|design|assembly|hardware-design|firmware-simulation|project-delivery|board-delivery|acceptance] [--json]"
  },
  "init": {
    "name": "init",
    "summary": "Initialize an IterxAI project in an existing directory",
    "usage": "iterx init [dir] [--board <id>] [--recipe <id>] [--harness codex,claude,trae,workbuddy,deepseek] [--force] [--dry-run] [--json]"
  },
  "setup": {
    "name": "setup",
    "summary": "Install agent harness files (codex, claude, trae, workbuddy, deepseek)",
    "usage": "iterx setup <codex|claude|trae|workbuddy|deepseek|all>[,...] [--force] [--dry-run] [--json]"
  },
  "create": {
    "name": "create",
    "summary": "Scaffold a new hardware project (+ agent harness files)",
    "usage": "iterx create <dir> [--board uno|nano|mega|esp32-devkit|esp32-s3|esp32-c3|esp8266|rp2040-pico] [--recipe blink|dht-oled] [--harness codex,claude,trae,workbuddy,deepseek] [--name <n>] [--force] [--dry-run] [--json]"
  },
  "check": {
    "name": "check",
    "summary": "Whole-project consistency check by the IterxAI engine (= iterx verify project): every project file from one stable snapshot, all machine-provable cross-file relations",
    "usage": "iterx check [--project <dir>] [--timeout 5m] [--json]   (same as iterx verify project; exit 0 passed, 4 not passed, 3 engine unavailable)"
  },
  "project": {
    "name": "project",
    "summary": "Write / patch / delete canonical project files through the IterxAI project transaction (same validation as the desktop AI; desktop app or headless runtime)",
    "usage": "iterx project write [--args '<json>' | --args-file <file> | --file <file> | --args -] [--put <rel>=<local file>]... [--project <dir>] [--request-id <id>] [--json]\niterx project patch [--args '<json>' | --args-file <file> | --file <file> | --args -] [--project <dir>] [--request-id <id>] [--json]\niterx project delete <rel path>... | [--args '<json>' | --args-file <file> | --file <file> | --args -] [--project <dir>] [--json]\niterx project mutate [--args '<json>' | --args-file <file> | --file <file> | --args -] [--project <dir>] [--json]\n  write   {\"files\":[{\"path\":\"docs/01-selection.json\",\"content\":{...}|\"text\"}],\"pin_assignment\"?:{...}}  (whole files; .json content may be an object)\n  patch   {\"patches\":[{\"path\":\"x.json\",\"json_edits\":[{\"op\":\"set|merge|remove\",\"pointer\":\"/a\",\"value\":1}]} | {\"path\":\"src/main.ino\",\"oldText\":\"...\",\"newText\":\"...\",\"allowMultiple\"?:false}]}\n  delete  {\"paths\":[\"docs/old.md\"]}  (or the paths as arguments)\n  mutate  {\"files\"?,\"patches\"?,\"deletes\"?,\"pin_assignment\"?}  one atomic transaction mixing all four (files → patches → deletes → pin_assignment)\n  every call is ONE atomic transaction of 1–32 operations; status=error means nothing was written\n  --put       write: add {\"path\":<rel>,\"content\":<text of local file>} (repeatable; avoids JSON-escaping source code)\n  --request-id    idempotency key: the same id with the same payload replays the same result\nrouting: desktop app online with bridge feature project.mutate → desktop; desktop closed → IterxAI runtime (installed/started on demand)",
    "subcommands": [
      "write",
      "patch",
      "delete",
      "mutate"
    ]
  },
  "netlist": {
    "name": "netlist",
    "summary": "Wire pins in board/netlist.json with pin validation (preferred over hand-writing netlist JSON)",
    "usage": "iterx netlist connect <REF.PIN> <REF.PIN> [<REF.PIN>...] [--name NET] [--kind power|ground|bus|signal] [--json]\niterx netlist disconnect <REF.PIN> [<REF.PIN>...] [--json]\niterx netlist pins [<REF>] [--json]",
    "subcommands": [
      "connect",
      "disconnect",
      "pins"
    ]
  },
  "sync": {
    "name": "sync",
    "summary": "Recompute derived fields (netlist selectionDigest, manifest firmware)",
    "usage": "iterx sync [--dry-run] [--json]"
  },
  "status": {
    "name": "status",
    "summary": "Project summary, PCB readiness (prototype-only/routed/jlc-ready), and build receipt freshness",
    "usage": "iterx status [--json]"
  },
  "toolchain": {
    "name": "toolchain",
    "summary": "Install (or check) a verified, isolated toolchain: board platform, compiler, uploader and the project's locked libraries (iterb)",
    "usage": "iterx toolchain ensure [--board <id>] [--source auto|firmware] [--check] [--offline] [--json]\n  --source  auto (default): firmware toolchain + locked libraries, plus a report of the board's iterb simulation capabilities\n            firmware: only the build/flash toolchain and libraries\n  --check   report what is missing without downloading anything\n  --offline never touch the network (fails with the missing list if something is not installed yet)\nenv: ITERX_HOME (default ~/.iterx; toolchain in $ITERX_HOME/runtime/iterb), ITERB_HOME (overrides that directory)",
    "subcommands": [
      "ensure"
    ]
  },
  "doctor": {
    "name": "doctor",
    "summary": "One-shot environment report (node, toolchain, cores, iterb simulator, network, bridge, login) with fixes",
    "usage": "iterx doctor [--board <id>] [--offline] [--json]\n  --offline  skip the network probes"
  },
  "build": {
    "name": "build",
    "summary": "Compile firmware (desktop bridge if running, else local iterb) and write build/receipt.json",
    "usage": "iterx build [--board <id>] [--local] [--with-sim] [--json]"
  },
  "devices": {
    "name": "devices",
    "summary": "List connected boards/serial ports and whether they match the project board",
    "usage": "iterx devices [--board <id>] [--json]"
  },
  "flash": {
    "name": "flash",
    "summary": "Upload the verified build (build/receipt.json) to the connected board",
    "usage": "iterx flash [--port auto|<address>] [--board <id>] [--local] [--force-board] [--json]"
  },
  "monitor": {
    "name": "monitor",
    "summary": "Read serial output for a bounded time, optionally until a regex matches",
    "usage": "iterx monitor [--port auto|<address>] [--baud 9600] [--until <regex>] [--timeout 15s] [--follow] [--json]"
  },
  "sim": {
    "name": "sim",
    "summary": "Simulate the project with iterb: run a SimScenarioPlan (assertions on native outputs), preview simulationTests drafts, inspect observable simulation facts, list device models, show board capabilities",
    "usage": "iterx sim run [--plan sim/smoke.plan.json | --scenario sim/x.yaml] [--duration 5s] [--local] [--json]\niterx sim preview-tests [--args '<json>' | --args-file <file> | --file <file> | --args -] [--constraints-version <sha256:...|missing>] [--project <dir>] [--json]\niterx sim facts [--project <dir>] [--json]\niterx sim devices [--type <substring of device type or chip>] [--json]\niterx sim capabilities [--board <id>] [--json]\n  run           build once, then simulate from power-on with the project circuit (board/netlist.json + 选型 snapshots)\n  --plan        SimScenarioPlan JSON (same contract as the desktop run_project_simulation_scenario): steps[{action, duration_ms, expect[]}], serial_expect, eeprom;\n                with the desktop app online (bridge feature sim.scenario) the desktop runs it windowless and records the outcome\n  --local       run here even when the desktop app is online (same iterb, same shared translation, same repeated-failure ledger)\n  --scenario    legacy YAML/JSON scenario (steps {at, input, expect:{serial, gpio, within}}), converted to a SimScenarioPlan\n  --duration    free run length without a plan (default 5s), or the legacy scenario length\n  preview-tests read-only validation of a simulationTests draft via project:preview-simulation-tests (writes nothing, runs no simulation)\n  facts         query project observable/input simulation facts via project:simulation-facts (read-only)\n  devices       iterb device model catalogue (types, pins, actions, params, observable paths); --type sht|ssd1306|dht filters it (the full list is very large)\n  capabilities  the board's simulator: engine, controlled clock, circuit support, device types, lifecycle (power/EEPROM)\nexit codes: 0 passed, 1 project error, 2 usage/plan error, 3 no simulator / engine limit, 4 assertion failed or unverifiable",
    "subcommands": [
      "run",
      "preview-tests",
      "facts",
      "devices",
      "capabilities"
    ]
  },
  "verify": {
    "name": "verify",
    "summary": "Formal stage verification (or full-chain `verify all` + visual pack + delivery gate) by the IterxAI desktop engine (verify_iterx_project): consistency, compile, simulation, DRC, assembly, visuals, delivery",
    "usage": "iterx verify <target> [--require-simulation-change true|false] [--trial] [--test-ids <id,...>] [--render-visuals true|false] [--project <dir>] [--timeout 20m] [--json]\n  target   all (requirements -> selection -> connection -> project -> firmware -> pin-consistency -> simulation -> board -> assembly -> procurement -> render all-verify -> deliver check) | firmware | simulation | connection | selection | requirements | prototype | board | procurement | pin-consistency | assembly | project (whole-project consistency, same as iterx check)\n  --require-simulation-change  simulation: omitted/true = behaviour verification; false = run-only check (result at most partial)\n  --trial           simulation only: non-receipt trial run (treatment vs control) via project:trial-simulation; does not overwrite official receipt or trigger repeat-failure lockouts\n  --test-ids        simulation --trial only: comma-separated simulationTests IDs to run (1–64 unique IDs)\n  --render-visuals  all only: true (default) runs `iterx render --view all-verify` before `deliver check`; false skips visual rendering\nexit codes: 0 passed / trial completed, 2 bad target or arguments, 3 desktop/runtime not available, 4 not passed (failed / blocked / partial / unverifiable)\nrouting: formal verify → desktop app online (bridge project.verify-report) or IterxAI runtime (IPC project:verify), writing .iterx/verification/<target>.json; --trial → desktop/runtime workspace IPC (project:trial-simulation), writing no receipt"
  },
  "dev-verify": {
    "name": "dev-verify",
    "summary": "One-shot project verification pipeline: check -> build -> sim (plus optional board/assembly summary checks, or --strict full acceptance chain)",
    "usage": "iterx dev-verify [path] [--board <id>] [--plan <file>] [--skip-sim] [--with-board] [--with-assembly] [--strict] [--local] [--json]"
  },
  "preview": {
    "name": "preview",
    "summary": "Open the project in the IterxAI workspace UI in a browser (same stages, build and simulation as the desktop app; no desktop install needed); outside a project it opens the workspace home",
    "usage": "iterx preview [path] [--stage need|select|code|sim|connection|board|structure|make|parts] [--open] [--desktop|--no-launch] [--wait-timeout <ms>] [--json]"
  },
  "runtime": {
    "name": "runtime",
    "summary": "IterxAI runtime used by preview when the desktop app is not running (status / install / stop)",
    "usage": "iterx runtime status|install|stop [--json]",
    "subcommands": [
      "status",
      "install",
      "stop"
    ]
  },
  "render": {
    "name": "render",
    "summary": "Render deterministic verification visuals (wiring/PCB SVG or raster PNG, lossless simulation frame PNGs, and host 3D renders) with SHA-256 visual-manifest.json",
    "usage": "iterx render --out wiring.svg|wiring.png [--view wiring] [--format svg|png] [--json]\niterx render --view <wiring|pcb-top|pcb-bottom|pcb-drill|pcb-pinmap|sim-frames|assembly-pack|community-preview|all-verify> [--format svg|png|both] [--out-dir exports/verify] [--project <dir>] [--json]"
  },
  "board": {
    "name": "board",
    "summary": "Generate the PCB with the desktop engine: prototype → layout → autoroute → DRC → Gerber/drill/JLC package (same code as the desktop \"成板\")",
    "usage": "iterx board generate [path] [--mode prototype|layout|board|generate|reroute] [--prototype-placement preserve|search|adjust] [--outline-scale <0.2..3>] [--layout-placement optimize|adjust] [--process double|single-top] [--double-sided] [--resume-manufacturing [true]] [--json]\niterx board generate [path] --mode plan [--outlines '<json>' | --outlines-file <file>] [--outline-scales '<json>'] [--planning-placement preserve|search|adjust] [--json]   (read-only outline/placement comparison; nothing is written)",
    "subcommands": [
      "generate"
    ]
  },
  "assembly": {
    "name": "assembly",
    "summary": "Prepare, generate, inspect, simulate, manage candidates/installations and query standard parts via the IterxAI desktop/runtime CAD engine",
    "usage": "iterx assembly prepare [path] [--project <dir>] [--json]\niterx assembly read [path] [--project <dir>] [--json]\niterx assembly inspect [path] [--project <dir>] [--json]\niterx assembly simulate [path] [--project <dir>] [--json]\niterx assembly generate [path] [--args-file <file> | --args '<json>'] [--preview] [--prepare-source] [--project <dir>] [--json]\niterx assembly undo [path] [--project <dir>] [--json]\niterx assembly candidates [path] [--project <dir>] [--json]\niterx assembly preview-candidate [path] --candidate-id <id> [--project <dir>] [--json]\niterx assembly installation-choices [path] [--project <dir>] [--json]\niterx assembly inspect-installation [path] [--expected-version <ver|null>] [--choice-ids <id,id>] [--project <dir>] [--json]\niterx assembly standard-parts [path] [--id <family-id> | --motor-selection '<json>' | --motor-selection-file <file> | [--query <text>] [--category <screw|nut|washer|insert|standoff|extrusion|bracket|bearing|transmission|actuator|piping|electrical|spring|hardware|other>] [--shape <shape>] [--include-unplaceable] [--limit <1..200>]] [--project <dir>] [--json]",
    "subcommands": [
      "prepare",
      "read",
      "inspect",
      "simulate",
      "generate",
      "undo",
      "candidates",
      "preview-candidate",
      "installation-choices",
      "inspect-installation",
      "standard-parts"
    ]
  },
  "deliver": {
    "name": "deliver",
    "summary": "Final pre-delivery dual-track blocking gate (Group A 7-domain checklist + Group B web-geometry/unverified-pads/network-design-risk) — any unresolved issue blocks exit 4",
    "usage": "iterx deliver check [--project <dir>] [--offline] [--json]\niterx deliver ai-prepare (--target <checklist:<pin-orientation|pin-connections|board-manufacturing|model-structure|physical-simulation|assembleability|structural-integrity> | web-geometry | unverified-pads | network-design-risk> | --all) [--project <dir>] [--offline] [--json]\niterx deliver confirm --item <pin-orientation|pin-connections|board-manufacturing|model-structure|physical-simulation|assembleability|structural-integrity> --note \"<verification evidence>\" [--fingerprint <fnv1a64:...>] [--pin <REF>=<style>]... [--project <dir>] [--offline] [--json]\niterx deliver ai-verify --target <checklist:<pin-orientation|pin-connections|board-manufacturing|model-structure|physical-simulation|assembleability|structural-integrity> | web-geometry | unverified-pads | network-design-risk> --verdict <passed|failed> --model <id> --summary \"<conclusion>\" (--evidence-json '<json>' | --evidence <kind:ref:summary>...) [--fingerprint <fp>] [--concerns-json '<json>'] [--pin <REF>=<style>]... [--project <dir>] [--offline] [--json]\niterx deliver reset [--target <checklist:<pin-orientation|pin-connections|board-manufacturing|model-structure|physical-simulation|assembleability|structural-integrity> | web-geometry | unverified-pads | network-design-risk> | --item <pin-orientation|pin-connections|board-manufacturing|model-structure|physical-simulation|assembleability|structural-integrity>] [--track <human|ai|all>] [--project <dir>] [--offline] [--json]\n  --pin <REF>=<style>   required for EVERY pinned module when confirming or AI-passing pin-orientation (styles: straight-down | straight-up | right-angle | unsoldered-header | wire-lead | rework-planned)\n  --offline             evaluate and persist local files directly without desktop/runtime IPC (live OCCT 3D checks and unprovable verification freshness remain blocked)\nexit codes: 0 all 7 delivery gates passed, 2 usage error, 4 blocked or failed (delivery forbidden)",
    "subcommands": [
      "check",
      "ai-prepare",
      "confirm",
      "ai-verify",
      "reset"
    ]
  },
  "publish": {
    "name": "publish",
    "summary": "Publish the verified project to the IterxAI community (first run creates the work, later runs add a version)",
    "usage": "iterx publish --category <name> [--title <t>] [--body README.md] [--tags a,b] [--theme editorial|blueprint|gallery|studio] [--cover cover.png] [--images a.png,b.jpg] [--attach <file>]... [--label <ver>] [--notes <text>] [--license CC-BY-4.0] [--dry-run] [--json]"
  },
  "pull": {
    "name": "pull",
    "summary": "Pull a community project (work URL, work id or version id) into a new local project for further development",
    "usage": "iterx pull <community link | work id | version id> [dir] [--version <label>] [--name <name>] [--json]"
  },
  "work": {
    "name": "work",
    "summary": "List categories, or show/edit/delete your community work without adding a version",
    "usage": "iterx work show|edit|delete|categories [--kind work|topic|all] [--work <id|url>] [--title <t>] [--body <file>] [--category <c>] [--tags a,b] [--cover <image|assetId|none>] [--images <a,b|none>] [--add-images <a,b>] [--yes] [--dry-run] [--json]",
    "subcommands": [
      "show",
      "edit",
      "delete",
      "categories"
    ]
  },
  "feedback": {
    "name": "feedback",
    "summary": "Leave a short note on the IterxAI feedback board (missing part, wrong data, sim bug, tool failure, friction, capability gap)",
    "usage": "iterx feedback report --category <missing_part|data_error|sim_bug|tool_failure|ux_friction|capability_gap|other> --title <text> [--detail <text>] [--subject <part/tool/file>] [--severity <low|medium|high>] [--tag a,b] [--json]\niterx feedback flush [--json]   (send the notes queued while offline)",
    "subcommands": [
      "report",
      "flush"
    ]
  },
  "open": {
    "name": "open",
    "summary": "Open a project in the IterxAI desktop app (launches it if needed)",
    "usage": "iterx open [path] [--wait-for-bridge] [--wait-timeout <ms>] [--no-launch] [--json]"
  },
  "ui": {
    "name": "ui",
    "summary": "Inspect and control a running IterxAI desktop window, including real in-app chats that may use model credits",
    "usage": "iterx ui control <action> [--args '<json>' | --args-file <file> | --args -] [--window <id>] [--timeout 30s] [--json]",
    "subcommands": ["control"]
  },
  "record": {
    "name": "record",
    "summary": "Record an IterxAI desktop window to HD MP4/WebM without OS screen-capture prompts",
    "usage": "iterx record start [--out <file>] [--project <dir>] [--window <id>] [--fps <10-60>] [--crf <0-35>] [--bitrate <str>] [--width <160-3840>] [--height <160-2160>] [--crop <selector>] [--no-launch] [--wait-timeout <ms>] [--json]\niterx record stop [--json]\niterx record status [--json]",
    "subcommands": [
      "start",
      "stop",
      "status"
    ]
  },
  "bridge": {
    "name": "bridge",
    "summary": "Desktop bridge status (is the IterxAI desktop app reachable?)",
    "usage": "iterx bridge status [--json]",
    "subcommands": [
      "status"
    ]
  },
  "tool": {
    "name": "tool",
    "summary": "List / run tools registered in the IterxAI desktop app (via bridge)",
    "usage": "iterx tool list | iterx tool run <name> [--args '<json>' | --args-file <file> | --args -] [--project <dir>] [--timeout <ms>] [--json]",
    "subcommands": [
      "list",
      "run"
    ]
  },
  "mcp": {
    "name": "mcp",
    "summary": "Run the iterx stdio MCP server: help, create, status, parts, rules, check, sync, build, sim, toolchain, doctor, devices, render, desktop control, whoami (flash/monitor stay CLI-only; every tool except get_help/whoami/doctor needs a signed-in IterxAI account)",
    "usage": "iterx mcp [--cwd <project>] [--list-tools] [--json]"
  },
  "login": {
    "name": "login",
    "summary": "Sign in on the IterxAI community website with a one-time code (opens the page when it can) or store a token with --token",
    "usage": "iterx login [--wait|--no-wait] [--no-open|--open] [--timeout <sec>] | iterx login --poll <device_code> [--no-wait] | iterx login --continue [--no-wait] | iterx login --token <token> [--verify] | iterx logout [--local] [--json]"
  },
  "logout": {
    "name": "logout",
    "summary": "Sign out: revoke the CLI session server-side and delete local credentials",
    "usage": "iterx logout [--local] [--json]"
  },
  "whoami": {
    "name": "whoami",
    "summary": "Show the signed-in IterxAI account (iterx requires one: register/sign in on the web via iterx login)",
    "usage": "iterx whoami [--offline] [--json]"
  }
});
