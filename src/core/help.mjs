/**
 * [INPUT]: 依赖命令注册表的命令名称与用法约定。
 * [OUTPUT]: 提供命令分组、参数说明、示例和帮助渲染。
 * [POS]: core 的帮助内容入口；CLI 与 MCP 共用同一份命令说明。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/**
 * core/help：`iterx help [command]` / `iterx --help` / `iterx <cmd> --help` 的内容与渲染。
 * 语法（usage/summary）仍以各命令模块的 `command` 为准；这里补分组、参数说明、示例与提示，
 * 人类可读输出与 `--json`（给 agent）共用同一份数据。test/help.test.mjs 保证每个注册命令都有条目。
 */

export const TAGLINE = 'IterxAI hardware toolchain for AI agents (LLM-free; needs a free IterxAI account — run `iterx login` to register or sign in on the web; no desktop app needed)';

/** 顶层分组：顺序即 `iterx help` 的展示顺序。 */
export const GROUPS = [
  { id: 'account', title: 'Account (required: register or sign in on the web with iterx login)', commands: ['login', 'whoami', 'logout'] },
  { id: 'start', title: 'Get started', commands: ['create', 'init', 'setup', 'doctor', 'toolchain'] },
  { id: 'design', title: 'Parts & rules', commands: ['parts', 'rules'] },
  { id: 'project', title: 'Project', commands: ['status', 'project', 'netlist', 'sync', 'check'] },
  { id: 'verify', title: 'Build, simulate, verify & preview', commands: ['build', 'sim', 'verify', 'dev-verify', 'render', 'preview', 'runtime'] },
  { id: 'make', title: 'PCB, 3D enclosure & final delivery gate (desktop engine, no desktop window needed)', commands: ['board', 'assembly', 'deliver'] },
  { id: 'share', title: 'Community', commands: ['pull', 'publish', 'work'] },
  { id: 'feedback', title: 'Feedback board', commands: ['feedback'] },
  { id: 'hardware', title: 'Real hardware (flash needs the user\'s explicit OK)', commands: ['devices', 'flash', 'monitor'] },
  { id: 'agents', title: 'AI agents', commands: ['mcp'] },
  { id: 'desktop', title: 'IterxAI desktop app (optional)', commands: ['open', 'record', 'bridge', 'tool'] },
];

export const GLOBAL_FLAGS = [
  ['--json', 'print one JSON envelope {ok,status,data,error,warnings} (use this from agents and scripts)'],
  ['--cwd <dir>', 'run as if started in <dir> (project root is found by walking up to iterx.json)'],
  ['--help, -h', 'show help for iterx or for a command'],
  ['--version, -v', 'print the iterx version'],
  ['--verbose', 'include stack traces in internal errors'],
];

export const EXIT_CODES = [
  [0, 'ok (warnings included)'],
  [1, 'business error: read error.code / error.fix, fix the project, retry'],
  [2, 'usage error: see `iterx help <command>`'],
  [3, 'environment missing (toolchain, simulator, network, desktop app, LOGIN_REQUIRED: run iterx login): follow error.fix'],
  [4, 'verification failed (check errors, sim assertion failed or unverifiable, monitor --until not matched)'],
];

export const ENV_VARS = [
  ['ITERX_HOME', 'runtime, cache and credentials root (default ~/.iterx)'],
  ['ITERX_API_BASE', 'IterxAI backend (default https://api.iterx.ai)'],
  ['ITERX_NO_BROWSER=1', 'iterx login never opens a browser (device code)'],
  ['ITERX_OFFLINE=1', 'toolchain, doctor and sim never touch the network'],
  ['ITERX_NO_BRIDGE=1', 'never use the desktop app bridge'],
  ['ITERX_PARTS_SOURCE', 'auto|api|local parts source; ITERX_PARTS_DIR=<dir> for an offline part library'],
  ['ITERX_CATALOG_V5_BUNDLE', 'parts read this unpacked, verified catalog version directory instead of the cloud (same rule as the desktop app); remote or unset = cloud; off|none|0|false = cloud off'],
  ['ITERB_HOME', 'iterb toolchain/library/simulator store (default $ITERX_HOME/runtime/iterb; same rule as the IterxAI runtime)'],
  ['ITERX_COMMUNITY_API_BASE', 'community API for iterx publish / iterx work (default: derived from ITERX_API_BASE; ITERX_COMMUNITY_WEB_BASE for links)'],
  ['ITERX_TOKEN', 'CI-only access token (agents must not set or print it)'],
];

export const QUICK_START = [
  'npm i -g github:iterxlab/iterx-cli',
  'iterx create my-lamp --board uno      # project + config/skill for Codex, Claude Code, Trae, WorkBuddy',
  'cd my-lamp && iterx doctor             # what is installed / missing, with fixes',
  'iterx check && iterx build && iterx sim run',
  'then ask your agent: "use iterx to build a lamp that turns on in the dark, simulate it first"',
];

/**
 * 每个命令的补充帮助：options = [flag, 说明][]，examples = [命令, 说明][]，notes = string[]。
 * @type {Record<string, {options?: [string,string][], examples: [string,string][], notes?: string[], related?: string[]}>}
 */
export const COMMAND_HELP = {
  create: {
    options: [
      ['<dir>', 'new project directory (must not exist or be empty unless --force)'],
      ['--board <id>', 'uno | nano | mega | esp32-devkit | esp32-s3 | esp32-c3 | esp8266 (NodeMCU, blink only) | rp2040-pico (blink only); default arduino-uno'],
      ['--recipe <id>', 'starter: blink (default) | dht-oled'],
      ['--harness <list>', 'agents to configure: codex,claude,trae,workbuddy (default: all)'],
      ['--name <name>', 'project display name (default: directory name)'],
      ['--force', 'write into a non-empty directory, overwriting scaffold files'],
      ['--dry-run', 'show the files that would be written'],
    ],
    examples: [
      ['iterx create my-lamp --board uno', 'Arduino Uno blink project with configs for every agent'],
      ['iterx create weather --board esp32-devkit --recipe dht-oled', 'ESP32 + DHT sensor + OLED starter'],
      ['iterx create bot --board esp32-c3 --harness claude', 'only write Claude Code files'],
    ],
    related: ['init', 'setup', 'status'],
  },
  init: {
    options: [
      ['[dir]', 'existing directory to turn into a project (default: current directory)'],
      ['--board <id>', 'uno | nano | mega | esp32-devkit | esp32-s3 | esp32-c3 | esp8266 (NodeMCU, blink only) | rp2040-pico (blink only)'],
      ['--recipe <id>', 'starter files: blink | dht-oled'],
      ['--harness <list>', 'agents to configure: codex,claude,trae,workbuddy'],
      ['--force', 'overwrite existing scaffold files'],
      ['--dry-run', 'show the plan only'],
    ],
    examples: [
      ['iterx init --board esp32-devkit', 'make the current folder an ESP32 project'],
      ['iterx init ./old-sketch --board uno --dry-run', 'preview what would be added'],
    ],
    related: ['create', 'setup'],
  },
  setup: {
    options: [
      ['<harness>', 'codex | claude | trae | workbuddy | all (comma-separated)'],
      ['--force', 'overwrite files iterx wrote before'],
      ['--dry-run', 'show the files that would be written'],
    ],
    examples: [
      ['iterx setup claude', 'CLAUDE.md, .claude/skills/iterx-hardware and .mcp.json'],
      ['iterx setup codex', 'AGENTS.md, .agents/skills/iterx-hardware and .codex/config.toml'],
      ['iterx setup all --dry-run', 'preview files for every agent'],
    ],
    notes: ['Use a global install (npm i -g github:iterxlab/iterx-cli): generated MCP configs point at the installed iterx.'],
    related: ['create', 'mcp'],
  },
  doctor: {
    options: [
      ['--board <id>', 'also check the toolchain and iterb simulation capabilities for this board (default: project board)'],
      ['--offline', 'skip network probes'],
    ],
    examples: [
      ['iterx doctor', 'one-shot health report; every failing line has a fix'],
      ['iterx doctor --board esp32-devkit --json', 'machine-readable report for one board'],
    ],
    related: ['toolchain'],
  },
  toolchain: {
    examples: [
      ['iterx toolchain ensure', 'install everything the current project board needs (idempotent)'],
      ['iterx toolchain ensure --board esp32-devkit', 'esp32 platform + compiler + uploader (iterb) + the project locked libraries; reports the iterb simulator'],
      ['iterx toolchain ensure --board uno --check', 'report what is missing, download nothing'],
    ],
    notes: ['Everything lives under $ITERX_HOME/runtime/iterb; your global Arduino setup is never touched.', 'Libraries are the exact registry locks in iterx.json firmware.dependencies (dependency closure included); iterx sync writes them from #include.', 'Simulator binaries are part of iterb and download on the first iterx sim run.', 'Progress goes to stderr as NDJSON with --json; stdout carries only the final envelope.'],
    related: ['doctor', 'build', 'sim'],
  },
  parts: {
    options: [
      ['search <query>', 'free-text search (Chinese or English): function, model, interface'],
      ['get <id>', 'facts for a model id from search or a SKU id from procurement details'],
      ['add <id|model>', 'adopt a part into the current project in ONE step: selection item (with default SKU and controller firmware_board_id) + netlist component + 选型/ snapshot with its pin table (preferred over hand-writing JSON)'],
      ['remove <REF>', 'remove a component from docs/01-selection.json and board/netlist.json (including its endpoints); design/constraints.json references to it are reported by iterx check'],
      ['--ref <REF>', '(add) reference designator, e.g. D1 (default: next free by kind: S1, D1, ...)'],
      ['--role <text>', '(add) one sentence: what this instance does in the project'],
      ['--replace', '(add) swap an existing component at --ref instead of failing with REF_IN_USE; wired pins and design/constraints.json pin references move to the new part by same pin id, else unique pin function, or it fails with PART_REPLACE_PIN_UNMAPPED and writes nothing'],
      ['--no-sku', '(add) adopt only the canonical Part without binding its default SKU'],
      ['sync', 'download/refresh the signed cloud catalog (~10 MB, needs login; run first on slow links)'],
      ['--board <id|fqbn>', 'only parts usable with this board'],
      ['--kind <category>', 'category hint (MCU, SENSOR, DISPLAY, ...; case-insensitive): parts of that category rank higher, same rule as the desktop AI; other categories are not removed'],
      ['--limit <n>', 'max results (default 10)'],
      ['--facts <list>', 'pins,power,lib,interfaces,sim,specs,evidence,procurement or all'],
      ['--full', 'do not trim long fields'],
      ['--source auto|api|local', 'online catalog (default, falls back offline) or local part library'],
      ['--refresh', 'rebuild the local index/cache'],
      ['--status', '(sync) only report cache progress'],
    ],
    examples: [
      ['iterx parts search "温湿度 传感器" --board uno', 'find temperature/humidity sensors for Uno'],
      ['iterx parts search "OLED 0.96" --limit 5', 'top 5 OLED displays'],
      ['iterx parts get <id> --facts pins,power,lib', 'pin ids, supply range and Arduino libraries'],
      ['iterx parts get <id> --facts procurement', 'purchase links and SKU candidates; use a SKU id for one variant'],
      ['iterx parts add ssd1306-b5ac51d2 --ref D1', 'put the OLED into the project (selection + netlist + 选型/ snapshot); then wire it with iterx netlist connect'],
      ['iterx parts sync', 'download the cloud parts catalog once'],
    ],
    notes: ['Copy part ids and pin ids verbatim into docs/01-selection.json and board/netlist.json.', 'maturity L1 identity → L2 pins → L3 programmable → L4 simulatable → L5 purchasable (canonical Part ladder).', 'pool tier 1-4 (with facts/missing) is the catalog-index pool, a soft preference only: tier 1 first when unnamed and common; user-named or niche parts are chosen by need; lower tiers stay usable, tell the user what pool.missing says is unverified. maturity and pool are independent; nothing is filtered.'],
    related: ['netlist', 'rules', 'check'],
  },
  netlist: {
    options: [
      ['connect <REF.PIN> <REF.PIN>...', 'create a net (or extend the net a pin / the --name already belongs to); every pin is validated against the part pin table first'],
      ['disconnect <REF.PIN>...', 'remove endpoints; a net left with fewer than 2 endpoints is deleted'],
      ['pins [REF]', 'list the wireable pin ids of every component (or one)'],
      ['--name <NET>', '(connect) net name, e.g. I2C_SDA, 3V3, GND; same name again adds pins to that net'],
      ['--kind power|ground|bus|signal', '(connect) default inferred from the pins'],
    ],
    examples: [
      ['iterx netlist pins', 'pin ids of U1, S1, D1 ... before wiring'],
      ['iterx netlist connect U1.GP4 D1.SDA --name I2C_SDA', 'wire the I2C data line (pin names are case-insensitive; unknown pins list the valid ones)'],
      ['iterx netlist connect U1.3V3_OUT S1.VIN D1.VCC', 'one power net with three pins'],
    ],
    notes: ['Preferred over hand-editing board/netlist.json: it writes v2 endpoints with the right ids. Add parts first with iterx parts add. Components without a pin table are connected unverified (NETLIST_PIN_UNVERIFIED warning).'],
    related: ['parts', 'check'],
  },
  rules: {
    options: [['[topic]', 'overview (default; shared rules + file owners) | hardware-design | firmware-simulation | project-delivery | board-delivery (shared with the desktop app) | selection | netlist | firmware | design | assembly (file & V3 CAD format contracts)']],
    examples: [
      ['iterx rules', 'project layout and which file holds what'],
      ['iterx rules selection', 'docs/01-selection.json contract'],
      ['iterx rules netlist', 'board/netlist.json contract (REF.PIN endpoints)'],
      ['iterx rules design', 'design/constraints.json contract (pinAssignment, digitalInputs/Outputs, simulationTests, productForm, boardOutline)'],
      ['iterx rules assembly', 'V3 Replicad cad/**/*.mjs, mounting, mechanical-relations and iterx assembly contract'],
      ['iterx rules firmware', 'supported boards, ids, aliases and FQBNs'],
    ],
    related: ['parts', 'check', 'assembly'],
  },
  status: {
    examples: [
      ['iterx status', 'board, parts, nets, file health and whether the build is stale'],
      ['iterx status --cwd ~/projects/my-lamp --json', 'status of another project'],
    ],
    related: ['check', 'build'],
  },
  project: {
    options: [
      ['write|patch|delete|mutate', 'one atomic project transaction (1–32 operations); same entry schema and pre-processing as the desktop AI write_project_files / patch_project_files / delete_project_files'],
      ["--args '<json>' | --args-file <file> | --file <file> | --args -", 'the JSON payload: write {files,pin_assignment?}, patch {patches}, delete {paths}, mutate {files?,patches?,deletes?,pin_assignment?}'],
      ['--put <rel>=<local file>', 'write: add one whole file from a local file (repeatable; no JSON escaping)'],
      ['--project <dir>', 'project directory (default: the project containing the cwd)'],
      ['--request-id <id>', 'idempotency key: same id + same payload replays the same result, a different payload is refused'],
    ],
    examples: [
      ['iterx project write --args-file delivery.json --json', 'commit requirement, selection, main.ino, netlist and constraints as one transaction'],
      ['iterx project write --put src/main.ino=./main.ino --json', 'replace src/main.ino with a local file'],
      ['iterx project patch --args-file fix.json --json', 'json_edits / exact text replacement'],
      ['iterx project delete docs/old.md --json', 'delete one project file'],
    ],
    notes: [
      'status=error means nothing was written: fix the reported path/field (error.details) and resubmit the whole transaction.',
      'warnings mean the files were written; record them and continue.',
      'Desktop app online with bridge feature project.mutate → the desktop applies it (open windows refresh); otherwise the IterxAI runtime applies it headless. iterx never writes canonical files itself.',
      'Derived fields (selection version/updated_at, netlist source.selectionDigest, iterx.json firmware/updatedAt) are owned by the transaction: do not compute or submit them.',
    ],
    related: ['check', 'sync', 'board'],
  },
  verify: {
    options: [
      ['<target>', 'firmware | simulation | connection | selection | requirements | prototype | board | procurement | pin-consistency | assembly | project (whole-project consistency, same as iterx check)'],
      ['--require-simulation-change <bool>', 'simulation: omitted/true = behaviour verification; false = run-only (at most partial)'],
      ['--trial', 'simulation only: non-receipt trial run (treatment vs control) via project:trial-simulation; writes no official receipt and does not touch .iterx/verification-repeat-failures.json'],
      ['--test-ids <id,...>', 'simulation --trial only: comma-separated simulationTests IDs to run (1–64 unique IDs)'],
      ['--project <dir>', 'project directory (default: the project containing the cwd)'],
      ['--timeout <d>', 'wait limit (default 21m: the host allows verification 20 minutes); when it runs out the host cancels the verification'],
    ],
    examples: [
      ['iterx verify firmware --json', 'consistency + real compile, the stage receipt for firmware'],
      ['iterx verify simulation --json', 'compile + interactive simulation against the requirement (behaviour evidence)'],
      ['iterx verify simulation --trial --test-ids increment-count --json', 'non-receipt trial run for selected simulationTests IDs (no repeat-failure penalty)'],
      ['iterx verify board --json', 'board consistency + DRC'],
      ['iterx verify project --json', 'whole-project consistency check (same as iterx check)'],
    ],
    notes: [
      'Exit 0 = passed (or trial completed); 4 = failed / blocked / partial / unverifiable (error.code PROJECT_VERIFICATION_*; data.report is the full desktop receipt). unverifiable is not a pass and not a failure: tell the user which checks cannot be verified and why.',
      'Runs headless in the desktop engine (same implementation and receipts as the desktop AI verify_iterx_project, including assembly): desktop app open with bridge feature project.verify-report → the desktop; desktop closed → the IterxAI runtime (IPC project:verify, installed/started on demand; per-check progress on stderr).',
      '--trial routes through desktop/runtime workspace IPC (project:trial-simulation), writes no receipt, and never mutates the repeat-failure ledger; cannot be combined with --require-simulation-change.',
      '--timeout cancels the verification on the host (VERIFY_TIMEOUT, exit 3).',
    ],
    related: ['sim', 'check', 'board', 'assembly'],
  },
  'dev-verify': {
    options: [
      ['[path]', 'project directory (default: current directory)'],
      ['--board <id>', 'override the project board for build and sim'],
      ['--plan <file>', 'SimScenarioPlan JSON path for sim (default: sim/smoke.plan.json if present, else 2s free run)'],
      ['--skip-sim', 'skip the simulation stage'],
      ['--with-board', 'also run read-only board space plan summary'],
      ['--with-assembly', 'also run read-only assembly inspect summary'],
      ['--local', 'force local iterb build and sim (skip desktop bridge)'],
    ],
    examples: [
      ['iterx dev-verify --json', 'run check -> build -> sim in one shot and return stage timings'],
      ['iterx dev-verify --with-board --with-assembly --local --json', 'include read-only board plan and assembly summary'],
    ],
    notes: ['Development convenience pipeline; does not replace official `iterx verify <target>`.'],
    related: ['check', 'build', 'sim', 'verify'],
  },
  sync: {
    options: [['--dry-run', 'show the derived-field changes without writing']],
    examples: [['iterx sync', 'refresh selection version/updated_at, netlist selectionDigest and manifest firmware after editing']],
    notes: ['Run after editing docs/01-selection.json or board/netlist.json, before check.'],
    related: ['check'],
  },
  check: {
    options: [
      ['--project <dir>', 'project directory (default: the project containing the cwd)'],
      ['--timeout <d>', 'wait limit (default 21m; cancelled on host when exceeded)'],
    ],
    examples: [
      ['iterx check', 'whole-project consistency check by the IterxAI engine (= iterx verify project)'],
      ['iterx check --project ./my-lamp --json', 'validate another project directory'],
    ],
    notes: [
      'Same as `iterx verify project`: runs headless in the desktop app (bridge project.verify-report) or the IterxAI runtime (IPC project:verify). Legacy --local and --no-parts flags were removed (exit 2).',
      'Exit 4 = errors found (fix the paths named in data.report.checks[], then rerun); exit 3 = desktop/runtime unavailable.',
      'check proves structural consistency only, not electrical safety or runtime behaviour; build receipt freshness is reported by `iterx status`.',
    ],
    related: ['verify', 'sync', 'build'],
  },
  build: {
    options: [
      ['--board <id>', 'override the project board for this build'],
      ['--local', 'compile locally even if the desktop app is running'],
    ],
    examples: [
      ['iterx build', 'compile src/main.ino (plus companion src/* sources/headers) and write build/receipt.json'],
      ['iterx build --local --json', 'force the local iterb build (skip the desktop bridge)'],
    ],
    notes: ['Exit 3 = toolchain missing → `iterx toolchain ensure`.', 'data.licenses reports the board core and linked user library licenses (non-blocking reminder; GPL libraries compile normally).'],
    related: ['toolchain', 'sim', 'flash'],
  },
  sim: {
    options: [
      ['run [--plan <file> | --scenario <file>]', 'build and simulate from power-on (default 5s free run when neither is given)'],
      ['preview-tests', 'read-only validation of a simulationTests draft via project:preview-simulation-tests (writes nothing, runs no simulation)'],
      ['facts', 'query observable outputs, inputs, displays and channels for the project via project:simulation-facts (read-only)'],
      ['devices [--type <text>]', 'iterb device model catalogue (types, pins, actions, params, observable paths)'],
      ['capabilities [--board <id>]', 'board simulator engine, controlled clock, circuit support, device types, power/EEPROM lifecycle'],
      ['--plan <file>', '(run) SimScenarioPlan JSON inside the project'],
      ['--scenario <file>', '(run) legacy YAML/JSON scenario converted to a SimScenarioPlan'],
      ['--duration <d>', '(run) free run length without --plan (default 5s)'],
      ['--local', '(run) force local iterb simulation even when the desktop app is online'],
      ["--args '<json>' | --args-file <file> | --file <file> | --args -", '(preview-tests) simulationTests JSON or {simulationTests, constraintsVersion} wrapper'],
      ['--constraints-version <sha256:...|missing>', '(preview-tests) override design/constraints.json digest (default: hashed from disk)'],
      ['--project <dir>', '(preview-tests, facts) project directory (default: current project)'],
    ],
    examples: [
      ['iterx sim run --plan sim/smoke.plan.json', 'run a SimScenarioPlan: inputs per step, assertions on native outputs (hardware unit test)'],
      ['iterx sim run', '5 s free run from power-on: serial lines and every output at the end'],
      ['iterx sim preview-tests --args-file tests.json --json', 'validate a simulationTests draft read-only before writing design/constraints.json'],
      ['iterx sim facts --json', 'list observable outputs, inputs and channels for authoring simulationTests'],
      ['iterx sim run --scenario sim/old.yaml', 'legacy YAML scenario, converted to a SimScenarioPlan (unconvertible steps are refused)'],
      ['iterx sim capabilities --board esp32-s3-generic', 'engine, controlled clock, circuit support, device types, power/EEPROM lifecycle'],
      ['iterx sim devices --type ssd1306', 'iterb device models (types, pins, actions, params)'],
    ],
    notes: [
      'Plan step: {"action":"press","component_ref":"SW1","duration_ms":300,"expect":[{"ref":"OLED1","path":"display_text","contains":"1"}]}; actions wait (supports until_serial)|press|release|set|serial|power-off|power-on|http-request|channel|repeat; top-level supports long_run (extended/deep-sleep budget), serial_expect, eeprom, peers.',
      'Assertions: equals|contains|near|between|runs|changes (supports changes.anchor)|observe; assert a board pin with {"ref":"<core board ref>","path":"pins.D13","equals":true}. serial_expect [{"text","count"}] only adds conditions. Observe-only plans emit judged:false and do not mutate or clear the repeat-failure ledger.',
      'data.scenario is the desktop SimScenarioResult (verdict passed|failed|blocked, steps[].assertions expected vs actual, serial); data.run has the iterb engine, clock, firmware fingerprint, boot and screen-text facts.',
      'Same engine and translation as the desktop app (iterb + shared rules); the desktop app is not needed. With the desktop online (bridge feature sim.scenario) --plan runs there windowless; --local forces this machine.',
      'Repeated failures: the same assertion failing the same way 2 times stops (SIM_SCENARIO_REPEATED_FAILURE_STOP, data.repeatedFailure.honest_report); further runs are refused until the assertion or docs/00-requirement.md changes (same ledger file as the desktop).',
    ],
    related: ['verify', 'build', 'toolchain'],
  },
  render: {
    options: [
      ['--out, -o <file>', 'SVG output path'],
      ['--view <name>', 'wiring (default)'],
    ],
    examples: [['iterx render --out wiring.svg', 'deterministic wiring diagram to attach or compare']],
    related: ['preview'],
  },
  board: {
    options: [
      ['--mode <m>', 'plan (read-only outline/placement comparison) | prototype (adopt the first-version layout) | layout (place + autoroute, no manufacturing files) | board | generate (default: layout + autoroute + DRC + Gerber/drill/JLC) | reroute (re-route the saved placement)'],
      ['--prototype-placement <p>', 'prototype: preserve (default) | search (re-place parts) | adjust (keep shape & relative layout, moving only what must move)'],
      ['--outline-scale <k>', 'prototype + adjust only: uniform scale factor (0.2..3) for the adopted board outline'],
      ['--layout-placement <p>', 'layout|board|generate: optimize (default) | adjust (route adopted placement without whole-board re-layout)'],
      ['--resume-manufacturing [true]', 'only rebuild Gerber/JLC files from the saved board (after layout reached quality complete, or a manufacturing blocker was fixed); --handoff-only is the same'],
      ['--outlines <json> | --outlines-file <file>', 'plan: up to 8 candidate outlines [{id, outline}]'],
      ['--outline-scales <json>', 'plan: uniform scale candidates (0.2..3), e.g. "[1.05,1.1,1.2]"'],
      ['--planning-placement <p>', 'plan: preserve (default) | search | adjust'],
      ['--process <p>', 'double (default) | single-top: copper layers the router may use'],
      ['--double-sided', 'allow components on both sides'],
    ],
    examples: [
      ['iterx board generate --mode plan --outlines-file outlines.json --planning-placement search', 'compare candidate outlines read-only (nothing written)'],
      ['iterx board generate --mode plan --planning-placement adjust --outline-scales "[1.05,1.1,1.2]"', 'compare uniform outline scale candidates read-only'],
      ['iterx board generate --mode prototype --prototype-placement search', 'adopt (or re-place) the prototype board (required once before final generation)'],
      ['iterx board generate --mode prototype --prototype-placement adjust --outline-scale 1.1', 'scale adopted outline while preserving relative layout'],
      ['iterx board generate --mode layout --layout-placement adjust --json', 'autoroute the adopted placement without whole-board re-layout'],
      ['iterx board generate --mode board --resume-manufacturing true --json', 'only write the manufacturing files for the saved routed board'],
      ['iterx board generate --json', 'route the board and write board/board.json, board/gerber/*, board/jlc/iterxai-jlc-ready.zip'],
    ],
    notes: [
      'Runs the desktop board engine (same code as the desktop 成板 button) in the IterxAI desktop app if it is open, otherwise in the IterxAI runtime (no desktop window needed).',
      'Preserves full desktop receipt facts: prototype details (nominalGeometryRefs/Edits, ercErrors, exposedPortGaps, padRuleConflicts, pinChanges), boardMounting, qualityHandoff, webGeometryConfirmation, unverifiedPadAcceptance, manufacturingContinuation, blockingIssues, and warnings.',
      'Firmware verification evidence is reported as non-blocking FIRMWARE_EVIDENCE facts (warnings), never blocking board generation or manufacturing.',
      'Design/manufacturing gate failures exit 4 and keep the saved board; error.fix names the next step.',
      'iterx does not hold its own project lock here: the host write queue takes the same .iterx/project.lock (PROJECT_LOCKED, exit 3, if another writer holds it too long).',
    ],
    related: ['check', 'preview', 'assembly'],
  },
  assembly: {
    options: [
      ['prepare', 'check CAD runtime status and read contextHandle, cadFactsDigest, modules and mounting/intent facts'],
      ['read', 'read the current saved 3D assembly state and structure parts'],
      ['inspect', 'run exact 3D interference and clearance inspection on the saved assembly'],
      ['simulate', 'run read-only mechanical assembly simulations (gravity tip-over, travel checks)'],
      ['generate', 'evaluate V3 Replicad CAD code and preview or commit design/structure/*'],
      ['undo', 'revert the last committed 3D assembly change'],
      ['candidates', 'list saved 3D assembly design candidates and the currently chosen candidate'],
      ['preview-candidate', 'preview a specific candidate by --candidate-id without overwriting the committed assembly'],
      ['installation-choices', 'read current installation choices (mechanical relations choices and staleness)'],
      ['inspect-installation', 'run installation/fastener inspection on the saved assembly (auto-reads current version when --expected-version is omitted)'],
      ['standard-parts', 'search the standard parts library or inspect one family with fastener holeSpec and set-screw guidance'],
      ["--args '<json>' | --args-file <file> | --file <file>", '(generate) JSON payload: {contextHandle?, design, codeFiles?}'],
      ['--preview', '(generate) evaluate and check interferences without writing design/structure/*'],
      ['--prepare-source', '(generate) force product-cad:prepare-source before generating'],
      ['--candidate-id <id>', '(preview-candidate) candidate id to preview (alias: --candidate)'],
      ['--expected-version <ver|null>', '(inspect-installation) expected assembly version (default: auto-read from assembly read)'],
      ['--choice-ids <id,id>', '(inspect-installation) 1–64 comma-separated installation choice IDs to inspect'],
      ['--id <family-id>', '(standard-parts) inspect one standard part family with dims, lengths and fastener holeSpec (alias: --family)'],
      ['--query <text>', '(standard-parts) free-text search across standard part families'],
      ['--category <cat>', '(standard-parts) screw | nut | washer | insert | standoff | extrusion | bracket | other'],
      ['--shape <shape>', '(standard-parts) filter by geometry shape (e.g. socket-head-screw, heat-insert)'],
      ['--include-unplaceable', '(standard-parts) include families without a placeable 3D shape'],
      ['--limit <1..200>', '(standard-parts) max returned families (default 12)'],
      ['--project <dir>', 'project directory (default: the project containing the cwd)'],
    ],
    examples: [
      ['iterx assembly prepare --json', 'inspect CAD runtime readiness, contextHandle and cadFactsDigest'],
      ['iterx assembly standard-parts --category screw --query M3 --json', 'search M3 enclosure screws (ranks enclosure screws above set-screws)'],
      ['iterx assembly standard-parts --id iso-4762 --json', 'inspect nominal dims, lengths and fastener holeSpec for ISO 4762'],
      ['iterx assembly generate --args-file draft.json --preview --json', 'evaluate V3 Replicad shell and check interferences without committing'],
      ['iterx assembly generate --args-file draft.json --json', 'commit the verified 3D enclosure into design/structure/*'],
      ['iterx assembly candidates --json', 'list saved assembly candidates'],
      ['iterx assembly preview-candidate --candidate-id cand-1 --json', 'preview a saved candidate without committing'],
      ['iterx assembly installation-choices --json', 'read current installation choices'],
      ['iterx assembly inspect-installation --json', 'inspect fastener and joint installation on the saved assembly'],
      ['iterx assembly inspect --json', 'run exact solid interference checks on the saved assembly'],
      ['iterx assembly simulate --json', 'run mechanical simulations on the saved assembly'],
      ['iterx assembly undo --json', 'revert the last committed assembly change'],
    ],
    notes: [
      'Runs headless in the IterxAI desktop app if open, otherwise in the IterxAI runtime (no desktop window needed).',
      'When design.codePackage lacks factsDigest (or codeFiles / --prepare-source is given), iterx freezes the CAD code closure via product-cad:prepare-source before calling product-assembly:generate.',
      'Failed interference or shell-fit conflicts exit 4 (ASSEMBLY_CHECK_FAILED) with details in error.details.conflicts.',
      'Read `iterx rules assembly` before authoring V3 Replicad cad/**/*.mjs or mechanical relations.',
    ],
    related: ['board', 'verify', 'preview', 'rules'],
  },
  deliver: {
    options: [
      ['check', 'run the strict final pre-delivery dual-track check (Group A 7-domain checklist + Group B web-geometry/unverified-pads/network-design-risk with human/ai verdict, evidence count, staleness and fingerprints); exits 0 ONLY when all 7 pass, exits 4 on any blocker or failure'],
      ['ai-prepare', 'read-only: prepare AI inspection context for one target (--target <...>) or all 10 targets (--all), returning exact fingerprint, canVerify, findings, pinOrientationAudit, boardContext, researchRef (online), availableAssets (SKU photos, board/3D/sim renders, docs, URLs) and localFiles absolute paths'],
      ['confirm', 'human-only: record explicit user confirmation (confirmedBy: cli-user) for one confirmable checklist item bound to the current design fingerprint (never exposed to MCP; hard failures cannot be confirmed away)'],
      ['ai-verify', 'submit a controlled AI verification verdict (passed|failed, verifiedBy: cli-ai) for Group A checklist:<id> or Group B web-geometry|unverified-pads|network-design-risk with mandatory evidence and fingerprint validation'],
      ['reset', 'revoke confirmations / AI verifications for one target (--target <...> or legacy --item <id>) or all checklist items, optionally scoped by --track <human|ai|all> (default all)'],
      ['--target <target>', '(ai-prepare, ai-verify, reset) checklist:<id> | web-geometry | unverified-pads | network-design-risk'],
      ['--all', '(ai-prepare) batch-prepare all 10 Group A + Group B targets with deduplicated shared assets (mutually exclusive with --target)'],
      ['--item <id>', '(confirm, legacy reset) pin-orientation | pin-connections | board-manufacturing | model-structure | physical-simulation | assembleability | structural-integrity'],
      ['--track <human|ai|all>', '(reset) verification track to clear: human, ai, or all (default all)'],
      ['--note <text>', '(confirm) mandatory non-empty verification evidence (at least 4 characters)'],
      ['--verdict <passed|failed>', '(ai-verify) honest AI verdict after inspecting images/documents/sources'],
      ['--model <id>', '(ai-verify) identifier of the inspecting AI model'],
      ['--summary <text>', '(ai-verify) concrete inspection conclusion and rationale (8..1200 characters)'],
      ['--evidence-json <json>', '(ai-verify) JSON array of >=1 evidence items: [{kind:"image"|"document"|"web"|"tool", ref, title?, summary, sha256?}]'],
      ['--evidence <kind:ref:summary>', '(ai-verify) repeatable shorthand for one evidence item (combinable with --evidence-json)'],
      ['--concerns-json <json>', '(ai-verify) optional JSON array of failure reasons or residual risks'],
      ['--fingerprint <fp>', '(confirm, ai-verify) expected target fingerprint from `iterx deliver check` or `iterx deliver ai-prepare`'],
      ['--pin <REF>=<style>', '(confirm / ai-verify passed on pin-orientation) required repeatable per-module pin orientation covering EVERY pinned module (straight-down | straight-up | right-angle | unsoldered-header | wire-lead | rework-planned)'],
      ['--project <dir>', 'project directory (default: the project containing the cwd)'],
      ['--offline', 'evaluate and persist local files directly without desktop/runtime IPC (live 3D OCCT checks remain blocked when assembly exists)'],
    ],
    examples: [
      ['iterx deliver check --json', 'run the full dual-track final pre-delivery check (Group A + Group B)'],
      ['iterx deliver ai-prepare --all --json', 'prepare fingerprints, findings, and local image/doc/URL evidence for all 10 targets before AI inspection'],
      ['iterx deliver ai-prepare --target checklist:pin-orientation --json', 'inspect pinOrientationAudit and SKU photos/URLs for pin-orientation before calling ai-verify'],
      ['iterx deliver confirm --item pin-orientation --pin BTN1=rework-planned --pin RTC1=straight-down --note "verified product photos; will swap bent headers on BTN1" --json', 'human confirmation of physical pin header orientation'],
      ['iterx deliver ai-verify --target checklist:pin-orientation --verdict passed --model claude-sonnet-4-6 --summary "inspected SKU photos and board headers" --evidence image:选型/btn/photo.jpg:"90-deg bent header confirmed, rework planned" --pin BTN1=rework-planned --pin RTC1=straight-down --json', 'controlled AI verification with concrete evidence'],
      ['iterx deliver ai-verify --target network-design-risk --verdict failed --model claude-sonnet-4-6 --summary "stale GND net diverges from routed board" --evidence document:board/netlist.json:"GND net added RTC1.1 after board routing" --json', 'record a blocking failed AI verification for Group B network-design-risk'],
      ['iterx deliver reset --target checklist:pin-orientation --track ai --json', 'revoke only the AI verification track while keeping human confirmation'],
    ],
    notes: [
      'Only gates final delivery (never blocks early design/layout/simulation iteration).',
      'Recommended AI workflow: run `iterx deliver ai-prepare --all --json` (or `--target <...>`), actually inspect localFiles images/docs and web links, then call `iterx deliver ai-verify` with concrete evidence and the exact fingerprint.',
      'Dual-track rule: valid human confirmation takes priority; otherwise valid AI verdict=passed with >=1 evidence passes the item, while AI verdict=failed is persisted for visibility and keeps delivery blocked (exit 4).',
      'Hard failures (DRC errors, gender mismatch, 3D collisions, disconnected/falling-apart structure, gravity tipping) and superseded pads cannot be bypassed by either human or AI.',
      'Any upstream design edit changes the fingerprint and automatically invalidates both human confirmations and AI verifications.',
      'MCP exposes read-only delivery_check, read-only delivery_ai_prepare, and controlled delivery_ai_verify (verifiedBy: cli-ai only); human `iterx deliver confirm` and `deliver reset` are never exposed to MCP.',
    ],
    related: ['board', 'assembly', 'verify', 'preview'],
  },
  pull: {
    options: [
      ['<link|id>', 'community work link, work id or version id (required)'],
      ['[dir]', 'new project directory (default: ./<work title>; must not exist or be empty)'],
      ['--version <label>', 'version label of a work (default: the latest published version)'],
      ['--name <name>', 'project name written to iterx.json (default: the directory name if given, else the original name)'],
    ],
    examples: [
      ['iterx pull https://iterxmaker.com/#/work/<id> my-lamp --json', 'pull the latest published version into ./my-lamp'],
      ['iterx pull <work id> --version 1.0.0', 'a specific version'],
      ['iterx pull <version id> ./fork', 'exactly this version'],
    ],
    notes: [
      'Same as the desktop "import from community": a new project (new iterx.json id, so a later publish creates your own work) with docs/community-source.json recording the direct source version; iterx publish then marks the new work as forked from it.',
      'The download is verified against the version SHA-256 and checked like the desktop import (safe paths, core files, size limits); a failed pull leaves no directory behind.',
      'Snapshots carry no build output: run iterx build (and sim/verify) in the new project before iterx publish.',
    ],
    related: ['publish', 'work', 'build'],
  },
  publish: {
    options: [
      ['--category <name>', 'community work category (required; run `iterx work categories` to list valid names, e.g. 工具, 智能家居, 机器人)'],
      ['--title <text>', 'work title (default: iterx.json name)'],
      ['--body <file>', 'markdown description inside the project (default: README.md; relative .png/.jpg/.webp images are uploaded and rewritten automatically)'],
      ['--tags <a,b>', 'up to 10 tags'],
      ['--cover <image>', 'cover .png/.jpg/.webp inside the project (first publish or while still a draft; later: iterx work edit --cover)'],
      ['--images <a,b>', 'gallery .png/.jpg/.webp files inside the project, up to 6 (first publish or while still a draft; deduplicated by SHA-256 with --cover and inline images)'],
      ['--attach <file>', 'repeatable: add a file to this version as-is for download (firmware .bin, installer, built web front-end .zip); up to 9, each ≤ 100 MB, path relative to the current directory'],
      ['--label <version>', 'version label (default: iterx.json version); versions are immutable'],
      ['--notes <text>', 'version notes (default: iterx.json description)'],
      ['--license <spdx>', 'project license (default: CC-BY-4.0)'],
      ['--dry-run', 'build the snapshot and show what would be sent (including data.images and data.inlineImages), without network writes'],
    ],
    examples: [
      ['iterx work categories --json', 'discover valid work category names before publishing'],
      ['iterx publish --category 工具 --tags Evan,Uno --cover docs/cover.png --images docs/cover.png,docs/shot2.jpg --dry-run', 'check the snapshot, gallery and inline markdown images first'],
      ['iterx publish --category 工具 --tags Evan,Uno --cover docs/cover.png --images docs/cover.png,docs/shot2.jpg', 'publish (first run creates the work with cover + gallery, later runs add a version)'],
      ['iterx publish --category 工具 --label 1.1.0 --attach build/firmware.bin --attach dist/web.zip --dry-run', 'a version with the project plus a firmware binary and a web front-end zip'],
    ],
    notes: [
      'Only verified projects are published: the build receipt must be fresh (iterx build).',
      'If design/structure/assembly.json exists without design/community-preview.json, publish emits COMMUNITY_PREVIEW_MISSING warning; re-run `iterx assembly generate --json` (online desktop/runtime) to export the interactive 3D exhibition preview.',
      'The snapshot holds the public text files (iterx.json, docs, board, src, sim); hidden dirs, build/ and board/cam|gerber|jlc are left out.',
      'Relative in-project .png/.jpg/.webp links in --body (e.g. ![wiring](docs/wiring.png)) are validated locally, uploaded once by SHA-256, and rewritten to community /api/v1/assets/<id> URLs in the submitted work body without modifying your local README.md.',
      'The work id is kept in .iterx/community.json; publishing the same label twice fails with VERSION_EXISTS. INVALID_CATEGORY includes valid category names and slugs in error.fix and error.details.categories.',
      'The project itself always goes as the generated snapshot (opens in IterxAI, 3D preview); other build products go with --attach and are downloaded as-is. Images are cover/gallery/inline markdown, not attachments; zip directories first.',
      'Attachments are checked locally before any network call (ATTACHMENT_INVALID, ATTACHMENT_TOO_LARGE, TOO_MANY_ATTACHMENTS, exit 2). Versions are sent as files:[snapshot, ...attachments]: the community server must support version files.',
      'Publishing is an outward-facing action: agents publish only when the user asked for it.',
      'Once submitted, publish only adds versions: change the title, description, tags, cover or gallery with iterx work edit.',
    ],
    related: ['work', 'build', 'check'],
  },
  work: {
    options: [
      ['show | edit | delete | categories', 'show (default): state, cover, gallery and versions; edit: change showcase without adding a version; delete: soft-delete a work (needs --yes); categories: list public community categories'],
      ['--kind work|topic|all', '(categories) category kind to list; default work'],
      ['--work <id|url>', 'the work id or its community URL (default: the work recorded in .iterx/community.json by iterx publish)'],
      ['--title <text>', 'new title'],
      ['--body <file>', 'new markdown description from a file (relative .png/.jpg/.webp images are uploaded and rewritten automatically)'],
      ['--category <name>', 'new work category (run `iterx work categories` to list valid names)'],
      ['--tags <a,b>', 'replace the tags (up to 10)'],
      ['--cover <image|assetId|none>', 'new cover: a .png/.jpg/.webp file, an image asset id already on the work, or none'],
      ['--images <a,b|none>', 'replace the gallery: files and/or asset ids in display order (up to 6), or none'],
      ['--add-images <a,b>', 'append files and/or asset ids to the gallery'],
      ['--yes', '(delete) confirm deleting the community work'],
      ['--dry-run', 'read the work and preview the edit or delete (including data.inlineImages on edit) without uploading or writing'],
    ],
    examples: [
      ['iterx work categories --json', 'list valid community work categories (name + slug)'],
      ['iterx work show', 'current cover, gallery (asset ids) and versions of this project\'s work'],
      ['iterx work edit --add-images photo.jpg,poster.png --cover poster.png --dry-run', 'preview: add two photos, make the poster the cover'],
      ['iterx work edit --body README.md --cover poster.png', 'update description (auto-uploading relative markdown images) and cover'],
      ['iterx work edit --work https://iterxmaker.com/#/work/<id> --images <id2>,<id1>', 'reorder the gallery of a work outside a project'],
      ['iterx work delete --yes', 'delete this project\'s community work and clear its local record so publish can start fresh'],
    ],
    notes: [
      'Versions are immutable: work edit never touches them; add a version with iterx publish.',
      'Relative in-project .png/.jpg/.webp images in --body are deduplicated by SHA-256 with --cover/--images, uploaded to /api/v1/assets, and rewritten in the submitted body without touching the local markdown file.',
      'A submitted work is edited the same way as "撤回修改" on the community website: files are read and uploaded first, then the work is withdrawn, updated and resubmitted; while the review runs the work and its discussion are hidden (WORK_PENDING_REVIEW).',
      'If the update is refused, the work is resubmitted unchanged before the error is reported, so it is never left withdrawn by a failed edit.',
      'Deleting a work (iterx work delete --yes) soft-deletes it and its discussion on the community and clears its recorded id from .iterx/community.json so a subsequent iterx publish creates a fresh work.',
      'Editing or deleting a community work is an outward-facing action: agents run it only when the user asked for it.',
    ],
    related: ['publish'],
  },
  runtime: {
    options: [],
    examples: [
      ['iterx runtime install --json', 'download the IterxAI runtime ahead of time (first preview does it automatically)'],
      ['iterx runtime status', 'is the runtime running, which version, how many browser sessions'],
      ['iterx runtime stop', 'stop it now instead of waiting for the idle exit'],
    ],
    notes: [
      'ITERX_RUNTIME_DIR=<dir> uses a locally built runtime (desktop repo apps/desktop/dist-node-host); ITERX_RUNTIME_VERSION pins a version or dist-tag; ITERX_RUNTIME_PACKAGE installs from a tarball path or URL.',
      'The runtime has no AI and no system dialogs; it uses the CLI login and keeps it in memory only.',
    ],
    related: ['preview'],
  },
  preview: {
    options: [
      ['--stage <id>', 'need | select | code | sim (default, alias: connection -> #/stage/connection) | board | structure | make | parts (parts library)'],
      ['--open', 'also open the URL in the system browser'],
      ['--desktop', 'launch the IterxAI desktop app instead of the IterxAI runtime when the app is not running'],
      ['--no-launch', 'only use an already running desktop app; never start the app or the runtime'],
      ['--wait-timeout <ms>', 'with --desktop: how long to wait for the desktop bridge after launching (default 30000)'],
    ],
    examples: [
      ['iterx preview --open', 'the project in the IterxAI workspace UI (simulation stage) in your browser'],
      ['iterx preview --stage code --json', 'URL of the code stage; open it in the agent IDE browser (e.g. TRAE)'],
      ['iterx preview ./blink --open', 'a specific project from anywhere'],
    ],
    notes: [
      'Not long-running: returns a local URL and exits. Both `--stage sim` (default) and `--stage connection` open `#/stage/connection` (the live wiring & simulation page; `#/stage/sim` does not exist). A running desktop app serves it; otherwise the IterxAI runtime (the same desktop services and UI without a window, npm package @iterx/runtime) is installed once on demand and serves it. The runtime exits after 10 idle minutes.',
      'Outside a project (and without a path) it opens the workspace home instead: recent projects, new project, parts library, with a NO_PROJECT warning. An explicit path that is not a project is still NOT_A_PROJECT.',
      'For a static wiring diagram without the desktop app use `iterx render`.',
    ],
    related: ['render', 'open'],
  },
  devices: {
    options: [['--board <id>', 'match ports against this board instead of the project board']],
    examples: [['iterx devices', 'serial ports, detected boards and whether they match the project']],
    related: ['flash', 'monitor'],
  },
  flash: {
    options: [
      ['--port auto|<address>', 'serial port (default auto when exactly one matching board)'],
      ['--board <id>', 'override the project board'],
      ['--local', 'upload locally even if the desktop app is running'],
      ['--force-board', 'allow a board mismatch (only when the user explicitly asks)'],
    ],
    examples: [
      ['iterx flash', 'upload the build whose sha256 matches build/receipt.json'],
      ['iterx flash --port /dev/cu.usbserial-0001', 'explicit port'],
    ],
    notes: ['Agents: never flash without the user\'s explicit OK for this upload (board, port, artifact).', 'RECEIPT_STALE → rebuild with `iterx build`; never edit the receipt.'],
    related: ['devices', 'monitor', 'build'],
  },
  monitor: {
    options: [
      ['--port auto|<address>', 'serial port (default auto)'],
      ['--baud <n>', 'baud rate; match Serial.begin (default: board default, else 9600)'],
      ['--until <regex>', 'stop with success when a line matches (exit 4 if never matched)'],
      ['--timeout <dur>', 'stop after this long, e.g. 15s (default 15s)'],
      ['--follow', 'stream until Ctrl-C (humans only)'],
    ],
    examples: [
      ['iterx monitor --until "ready" --timeout 15s', 'wait for the firmware to print ready'],
      ['iterx monitor --baud 115200 --follow', 'watch the serial port live'],
    ],
    related: ['flash'],
  },
  mcp: {
    options: [
      ['--cwd <project>', 'default project for tools that take projectPath'],
      ['--list-tools', 'print the tool list and exit (no server)'],
    ],
    examples: [
      ['iterx mcp', 'stdio MCP server (started by your agent, not by hand)'],
      ['iterx mcp --list-tools', 'see which tools agents get'],
      ['claude mcp add iterx -- iterx mcp', 'register with Claude Code'],
    ],
    notes: ['flash and monitor are CLI-only on purpose, so an agent has to ask the user first.'],
    related: ['setup'],
  },
  open: {
    options: [
      ['[path]', 'project to open (default: current project)'],
      ['--wait-for-bridge', 'wait until the desktop bridge is reachable'],
      ['--wait-timeout <ms>', 'how long to wait'],
      ['--no-launch', 'do not start the app if it is not running'],
    ],
    examples: [['iterx open', 'open this project in the IterxAI desktop app']],
    related: ['record', 'bridge'],
  },
  record: {
    options: [
      ['start | stop | status', 'start window recording, stop and finalize the video file, or inspect current recording status'],
      ['--out, -o <file>', '(start) output .mp4 or .webm path (relative to cwd or absolute; defaults to <project>/exports/recordings/ inside a project)'],
      ['--project <dir>', '(start) IterxAI project whose desktop window should be recorded (default: current project when cwd is inside one and --window is omitted)'],
      ['--window <id>', '(start) explicit desktop window id (>= 1)'],
      ['--fps <10-60>', '(start) frame rate (integer 10–60)'],
      ['--crf <0-35>', '(start) Constant Rate Factor quality (integer 0–35; lower = higher quality)'],
      ['--bitrate <str>', '(start) target video bitrate, e.g. 8M or 5000k'],
      ['--width <160-3840>', '(start) output width in pixels (integer 160–3840)'],
      ['--height <160-2160>', '(start) output height in pixels (integer 160–2160)'],
      ['--crop <selector>', '(start) CSS selector inside the window to crop the recorded region'],
      ['--no-launch', '(start) do not auto-launch the IterxAI desktop app if it is not running'],
      ['--wait-timeout <ms>', '(start) how long to wait for the desktop bridge after launching (default 20000)'],
    ],
    examples: [
      ['iterx record start --out demo.mp4 --fps 30', 'start recording the project window to demo.mp4 at 30 fps'],
      ['iterx record status --json', 'check active recording frames and elapsed time'],
      ['iterx record stop --json', 'stop recording and return the saved video path, resolution and file size'],
    ],
    notes: [
      'Records IterxAI desktop windows directly from compositor frames via ffmpeg (MP4/WebM) without OS screen-capture permission prompts.',
      'Requires an IterxAI desktop version that advertises bridge feature window.record (older versions return DESKTOP_TOO_OLD, exit 3).',
      'Inside an IterxAI project (when neither --project nor --window is passed), start automatically targets that project window and saves under <project>/exports/recordings/ unless --out is set.',
    ],
    related: ['open', 'bridge'],
  },
  bridge: {
    examples: [['iterx bridge status', 'is the desktop app reachable, and which features it offers']],
    notes: ['The bridge is optional: with the app running, commands share its project lock; without it they run locally.'],
    related: ['open', 'tool'],
  },
  tool: {
    options: [
      ['list', 'tools registered by the desktop app (only bridgeRunnable:true can run; others carry standalone equivalents)'],
      ['run <name>', 'run one desktop tool'],
      ['--args <json>', 'tool arguments as a JSON object (`-` reads it from stdin)'],
      ['--args-file <file>', 'read the JSON object from a file (use on Windows: cmd/PowerShell strip quotes from inline JSON)'],
      ['--project <dir>', 'project for the tool'],
      ['--timeout <ms>', 'call timeout'],
    ],
    examples: [
      ['iterx tool list', 'list desktop tools'],
      ['iterx tool run <name> --args \'{"key":"value"}\'', 'run a desktop tool whose bridgeRunnable is true'],
      ['iterx tool run <name> --args-file args.json', 'same, with the arguments in a JSON file'],
    ],
    notes: [
      'verify_iterx_project is refused locally (TOOL_ROUTE_UNAVAILABLE, exit 2): always use `iterx verify <target> --json` so verdict and exit code come from the verification report.',
      'Chat-thread-only tools return TOOL_ROUTE_UNAVAILABLE with error.fix pointing to their standalone iterx command.',
    ],
    related: ['bridge', 'verify'],
  },
  feedback: {
    options: [
      ['report', 'leave one short note on the feedback board (default subcommand)'],
      ['--category <c>', 'missing_part | data_error | sim_bug | tool_failure | ux_friction | capability_gap | other'],
      ['--title <text>', 'one line, at most 120 characters (longer is cut)'],
      ['--detail <text>', 'optional, at most 2000 characters; no user design content or private data'],
      ['--subject <ref>', 'optional part model, tool name or file the note is about'],
      ['--severity <s>', 'low | medium (default) | high'],
      ['--tag a,b', 'optional tags, at most 8'],
      ['flush', 'resend notes that were queued while offline'],
    ],
    examples: [['iterx feedback report --category missing_part --title "No part for INA226 current sensor" --subject INA226', 'record a missing part']],
    notes: [
      'Never fails the workflow: when the network or backend is unavailable the note is queued in $ITERX_HOME/feedback-queue.json (at most 50) and resent on the next report.',
      'iterx also leaves notes by itself on known gaps (search with no hit or PARTIAL_MATCH, a board/recipe without a template, simulation engine limits, a tool failing 3 times in a row; at most once per signature per process) and says so in the result (AUTO_FEEDBACK warning). Turn it off with ITERX_AUTO_FEEDBACK=0 or {"autoFeedback": false} in $ITERX_HOME/config.json.',
      'After reporting, keep going with the original task; there is nothing to wait for.',
      'Report once per problem, briefly, and without the user\'s design content or personal data.',
    ],
    related: ['whoami'],
  },
  whoami: {
    options: [['--offline', 'only report the local token (no network)']],
    examples: [['iterx whoami', 'signed-in account; logged out shows a LOGIN_REQUIRED warning']],
    related: ['login', 'logout'],
  },
  login: {
    options: [
      ['(no flags)', 'one-time code sign-in (OAuth device code): opens the IterxAI community page with the code filled in, prints the link and the code, and waits until you approve it'],
      ['--no-wait', 'print the code and link and return at once (agents); finish with --poll/--continue. Default with --json or when stdout is not a terminal'],
      ['--wait', 'block until the code is approved even with --json / without a terminal'],
      ['--poll <device_code>', 'finish a --no-wait login'],
      ['--continue', 'resume waiting for the pending code (after --no-wait, Ctrl+C, a timeout or a closed terminal) until it expires'],
      ['--no-open / --open', 'never open a browser (open the printed link on any device) / always try to open it and wait (also with --json)'],
      ['--timeout <sec>', 'stop waiting after <sec> (default: until the code expires, ~10 min); the code is kept for --continue'],
      ['--token <token> [--verify]', 'store an existing token (CI)'],
    ],
    examples: [
      ['iterx login', 'sign in: approve the code on the page that opens'],
      ['iterx login --continue', 'pick up the same code after Ctrl+C or a closed terminal'],
      ['iterx login --no-wait --json', 'agent flow: show data.hint to the user, then `iterx login --continue`'],
    ],
    notes: [
      'iterx requires an IterxAI account. All sign-ins happen on the IterxAI community website; no account? Register on the page that iterx login opens (no desktop app needed).',
      'Works over SSH, in CI and on machines without a browser: open the printed link on any device (phone, laptop) and approve the code.',
      'Ctrl+C (exit 130) or --timeout only stops waiting: the code stays valid until it expires and `iterx login --continue` resumes it; once it has expired run `iterx login` again.',
      'Only help, login, logout, whoami, doctor and the MCP get_help/whoami/doctor tools work while logged out; everything else returns LOGIN_REQUIRED (exit 3).',
      'The login is re-checked online every 12 hours; offline, iterx keeps working for 7 days after the last successful check.',
      'iterx is a tool for AI agents: it has no AI features of its own, never calls an LLM and uses no AI quota.',
    ],
    related: ['logout', 'whoami'],
  },
  logout: {
    options: [['--local', 'only delete local credentials (do not revoke server-side)']],
    examples: [['iterx logout', 'revoke this CLI session and delete local credentials']],
    related: ['login'],
  },
};

/** 编辑距离（"did you mean"）。 */
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

/** 输错命令时的候选（距离 ≤ 2 或前缀匹配），最多 3 个。 */
export function suggest(name, names) {
  const n = String(name).toLowerCase();
  return names
    .map((c) => ({ c, d: c.startsWith(n) || n.startsWith(c) ? 0 : distance(n, c) }))
    .filter((x) => x.d <= 2)
    .sort((x, y) => x.d - y.d || x.c.localeCompare(y.c))
    .slice(0, 3)
    .map((x) => x.c);
}

export function groupOf(name) {
  return GROUPS.find((g) => g.commands.includes(name))?.id ?? null;
}

/** 单个命令的完整帮助数据（--json 与文本共用）。 */
export function commandHelpData(name, command) {
  const h = COMMAND_HELP[name] ?? { examples: [] };
  return {
    name,
    summary: command?.summary ?? '',
    usage: command?.usage ?? '',
    group: groupOf(name),
    subcommands: command?.subcommands ?? [],
    options: (h.options ?? []).map(([flag, description]) => ({ flag, description })),
    examples: h.examples.map(([cmd, description]) => ({ command: cmd, description })),
    notes: h.notes ?? [],
    related: h.related ?? [],
  };
}

const col = (rows, indent = '  ', width) => {
  const w = width ?? Math.min(Math.max(...rows.map(([a]) => String(a).length)), 30);
  return rows.map(([a, b]) => `${indent}${String(a).padEnd(w)}  ${b}`);
};

export function renderCommandHelp(d) {
  const lines = [`iterx ${d.name} — ${d.summary}`, '', 'Usage:'];
  for (const u of d.usage.split('\n')) lines.push(`  ${u}`);
  if (d.options.length) lines.push('', 'Options:', ...col(d.options.map((o) => [o.flag, o.description])));
  if (d.examples.length) {
    lines.push('', 'Examples:');
    for (const e of d.examples) lines.push(`  $ ${e.command}`, `      ${e.description}`);
  }
  if (d.notes.length) lines.push('', 'Notes:', ...d.notes.map((n) => `  • ${n}`));
  if (d.related.length) lines.push('', `See also: ${d.related.map((r) => `iterx help ${r}`).join(', ')}`);
  lines.push('', 'Global: --json --cwd <dir> --help --version --verbose   (iterx help for exit codes and env vars)');
  return lines.join('\n') + '\n';
}

/** 顶层帮助数据。commands = [{name, summary, usage}]。 */
export function overviewData(version, commands) {
  const by = Object.fromEntries(commands.map((c) => [c.name, c]));
  const grouped = new Set(GROUPS.flatMap((g) => g.commands));
  const groups = GROUPS.map((g) => ({ id: g.id, title: g.title, commands: g.commands.filter((n) => by[n]) }));
  const rest = commands.map((c) => c.name).filter((n) => !grouped.has(n));
  if (rest.length) groups.push({ id: 'other', title: 'Other', commands: rest });
  return {
    version,
    tagline: TAGLINE,
    quickStart: QUICK_START,
    groups,
    commands: commands.map((c) => ({ ...c, group: groupOf(c.name) ?? 'other' })),
    global: GLOBAL_FLAGS.map(([flag]) => flag.split(',')[0]),
    globalFlags: GLOBAL_FLAGS.map(([flag, description]) => ({ flag, description })),
    exitCodes: EXIT_CODES.map(([code, meaning]) => ({ code, meaning })),
    env: ENV_VARS.map(([name, description]) => ({ name, description })),
    envelope: '{"ok":bool,"status":"ok|warn|error","data":{},"error":{"code","message","fix"}|null,"warnings":[]}',
  };
}

export function renderOverview(d) {
  const by = Object.fromEntries(d.commands.map((c) => [c.name, c]));
  const lines = [`iterx ${d.version} — ${d.tagline}`, '', 'Quick start:', ...d.quickStart.map((q) => `  ${q.startsWith('then') ? '' : '$ '}${q}`)];
  const w = Math.max(...d.commands.map((c) => c.name.length));
  for (const g of d.groups) {
    lines.push('', `${g.title}:`, ...col(g.commands.map((n) => [n, by[n]?.summary ?? '']), '  ', w));
  }
  lines.push('', 'Global flags:', ...col(d.globalFlags.map((f) => [f.flag, f.description])));
  lines.push('', 'Exit codes:', ...col(d.exitCodes.map((e) => [e.code, e.meaning])));
  lines.push('', 'Environment:', ...col(d.env.map((e) => [e.name, e.description])));
  lines.push(
    '',
    'Commands:  every command is non-interactive; failures carry error.fix with the next step.',
    'More:      iterx help <command>   ·   iterx <command> --help --json   ·   iterx rules',
  );
  return lines.join('\n') + '\n';
}
