/**
 * [INPUT]: 依赖 commands/index 的 loadCommand/registry、core/capabilities 的登录关卡、core/help、feedback/report 与 feedback/auto、project/load 的项目根探测、core/usage 的 USAGE fix 校正、generated/cli-core 的 DELIVERY_CHECKLIST_ITEM_IDS，以及 ./assembly-tools.mjs 的三维装配与标准件工具定义。
 * [OUTPUT]: 对外提供 TOOLS（51 个 MCP 工具定义，含只读 delivery_check、只读查证准备 delivery_ai_prepare、受控 AI 交付验证 delivery_ai_verify（绝不暴露人类 deliver confirm/reset）、元件移除/网表断线、仿真试跑/预检/事实、成板、11 个三维装配与标准件库工具及窗口无弹窗录屏）、REPORT_ISSUE_DESCRIPTION、validateArgs、toResult、listTools 与 callTool(name, args, opts)。
 * [POS]: mcp 的工具投影层：把 CLI 命令投影为 stdio MCP tools，参数统一将用户值置于 `--` 之后或 `--opt=value` 防止注入，自身不调用任何 LLM。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { stripText } from '../core/output.mjs';
import { requireLogin, TIER, PUBLIC_MCP_TOOLS } from '../core/capabilities.mjs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findProjectRoot } from '../project/load.mjs';
import { loadCommand as defaultLoad, registry } from '../commands/index.mjs';
import { scopeUsageEnvelope } from '../core/usage.mjs';
import { overviewData, commandHelpData, suggest } from '../core/help.mjs';
import { CATEGORIES, SEVERITIES, CONTINUE_NOTE, submitReport } from '../feedback/report.mjs';
import { observeOutcome } from '../feedback/auto.mjs';
import { DELIVERY_CHECKLIST_ITEM_IDS } from '../generated/cli-core.generated.js';
import { createAssemblyTools } from './assembly-tools.mjs';

const projectPath = { type: 'string', description: 'Absolute path to the IterxAI project directory (contains iterx.json). Defaults to the server cwd.' };

export const REPORT_ISSUE_DESCRIPTION = 'IterxAI feedback board: whenever something hurts the experience, report it briefly with this tool, without waiting for the user to ask. Report: a missing part (put the model or need in the title), wrong catalog/part data, a simulation bug, an unexpected tool failure, a user who is clearly stuck or unhappy, or a capability gap. Report each problem once per turn. Never include the user\'s design content or personal data. Never blocks your work: the receipt is a short acknowledgement, and if the network is down the note is queued locally and sent later. After reporting, continue the original task immediately; do not stop to ask the user whether to continue. iterx already logs known gaps itself (no catalog hit, a board without a template, an engine limit, a tool failing 3 times in a row) and says so in the result (AUTO_FEEDBACK): do not report those again.';

/** @typedef {{name:string, description:string, example?:object, inputSchema:object, command?:string, toArgv?:(a:any)=>string[], post?:(env:any, ctx:any)=>Promise<any>, handler?:(a:any, opts:any)=>Promise<any>}} ToolDef */

/** @type {ToolDef[]} */
export const TOOLS = [
  {
    name: 'search_parts',
    description: 'Search the IterxAI parts catalog (boards, sensors, actuators). Returns matching parts with ids for get_part. Each row carries recommendation and pool (tier 1-4 with facts/missing): pool is a soft preference only — prefer tier 1 when the user did not name a part and the scheme is common, tier 2-4 parts remain usable (tell the user what is unverified per pool.missing), user-named parts and niche schemes are chosen by need; nothing is filtered. Nothing suitable in the catalog: use web search or your own knowledge, or a project virtual part. maturity (L1-L5, canonical Part ladder) and pool (catalog index facts) are independent.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Free-text query, e.g. "temperature sensor" or "ESP32".' },
        board: { type: 'string', description: 'Optional boardId to filter for compatibility.' },
        kind: { type: 'string', description: 'Optional part category/kind filter (e.g. sensor, actuator, display, controller, power).' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max results (1–200; default decided by CLI).' },
        full: { type: 'boolean', description: 'Return full catalog rows instead of compact summaries.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    command: 'parts',
    toArgv: (a) => ['search', ...opt('--board', a.board), ...opt('--kind', a.kind), ...opt('--limit', a.limit), ...(a.full ? ['--full'] : []), '--', a.query],
  },
  {
    name: 'get_part',
    description: 'Get full facts for one part by id (pins, power, libraries).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Part id from search_parts.' },
        facts: { type: 'array', items: { type: 'string', enum: ['pins', 'power', 'lib', 'interfaces', 'sim', 'specs', 'evidence', 'procurement', 'all'] }, description: 'Optional subset of facts to return.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    command: 'parts',
    toArgv: (a) => ['get', ...opt('--facts', Array.isArray(a.facts) && a.facts.length ? a.facts.join(',') : undefined), '--', a.id],
  },
  {
    name: 'sync_parts_catalog',
    description: 'Download (or refresh) the signed IterxAI cloud parts catalog (~10 MB, the same catalog the desktop app uses). Call it when search_parts/get_part fail with PARTS_CATALOG_SYNCING or warn PARTS_CATALOG_STALE; it may take a few minutes on a slow link. Needs a signed-in IterxAI account like every iterx tool.',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: 'Force a full re-download even if the cache is current.' } }, additionalProperties: false },
    command: 'parts',
    toArgv: (a) => ['sync', ...(a.refresh ? ['--refresh'] : [])],
  },
  {
    name: 'report_issue',
    description: REPORT_ISSUE_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: [...CATEGORIES], description: 'missing_part: a part/model the catalog lacks (put the model or need in title); data_error: wrong catalog or part data; sim_bug: simulation misbehaves; tool_failure: an iterx tool failed unexpectedly; ux_friction: the user is visibly stuck or unhappy; capability_gap: something the user needs that iterx cannot do; other.' },
        severity: { type: 'string', enum: [...SEVERITIES], description: 'How much it blocks the user (default medium).' },
        title: { type: 'string', maxLength: 120, description: 'One short line, e.g. "No part for INA226 current sensor".' },
        detail: { type: 'string', maxLength: 2000, description: 'Optional facts: what was tried and what went wrong. No user design content or personal data.' },
        subject_ref: { type: 'string', maxLength: 200, description: 'Optional part model, tool name or file the note is about.' },
        tags: { type: 'array', maxItems: 8, items: { type: 'string' }, description: 'Optional short tags.' },
      },
      required: ['category', 'title'],
      additionalProperties: false,
    },
    handler: async (a, opts) => {
      const p = submitReport(a, { env: opts.env, client: { surface: 'mcp', version: PKG_VERSION }, fetch: opts.fetch });
      // 不阻塞：最多等 600 ms 拿回执，慢的继续在后台发送（失败会进本地队列）。
      const r = await Promise.race([p, new Promise((res) => setTimeout(() => res(null), 600).unref?.())]);
      return { ok: true, status: 'ok', data: { text: `${r?.receipt ?? '已暂存'}。${CONTINUE_NOTE}`, receipt: r?.receipt ?? '已暂存', status: r?.status ?? 'pending', next: CONTINUE_NOTE }, error: null, warnings: [] };
    },
  },
  {
    name: 'get_help',
    description: 'iterx CLI help as data: without `command`, every command grouped with exit codes, env vars and the JSON envelope; with `command`, its usage, options, examples and notes. Use it to discover CLI-only features (flash, monitor, preview).',
    inputSchema: { type: 'object', properties: { command: { type: 'string', description: 'Optional command name, e.g. "sim" or "parts".' } }, additionalProperties: false },
    handler: async (a, { load }) => {
      if (!a.command) {
        const commands = [];
        for (const n of Object.keys(registry)) {
          const m = await load(n).catch(() => null);
          commands.push({ name: n, summary: m?.command?.summary ?? '', usage: m?.command?.usage ?? '' });
        }
        return { ok: true, status: 'ok', data: overviewData(PKG_VERSION, commands), error: null, warnings: [] };
      }
      const m = registry[a.command] ? await load(a.command).catch(() => null) : null;
      if (!m) {
        const near = suggest(a.command, Object.keys(registry));
        return { ok: false, status: 'error', data: null, error: { code: 'UNKNOWN_COMMAND', message: `unknown command: ${a.command}`, fix: near.length ? `get_help {"command":"${near[0]}"}` : 'get_help {}' }, warnings: [] };
      }
      return { ok: true, status: 'ok', data: commandHelpData(a.command, m.command), error: null, warnings: [] };
    },
  },
  {
    name: 'create_project',
    description: 'Scaffold a new IterxAI hardware project (iterx.json, selection, netlist, src/main.ino, sim smoke scenario) plus agent config files. Use when the user has no project yet.',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'New project directory (absolute, or relative to the server cwd).' },
        board: { type: 'string', description: 'Board id or alias, e.g. uno, nano, mega, esp32-devkit, esp32-s3, esp32-c3, esp8266, rp2040-pico (see get_rules topic "firmware"). Default arduino-uno. Only starter-template boards are accepted here; if the user named another main board (e.g. arduino-leonardo), scaffold with any starter board, then swap the core board in docs/01-selection.json and run sync. Never replace the user\'s board just because it has no template.' },
        recipe: { type: 'string', enum: ['blink', 'dht-oled'], description: 'Starter recipe (default blink).' },
        harness: { type: 'string', description: 'Comma-separated agents to configure: codex,claude,trae,workbuddy (default all).' },
        name: { type: 'string', description: 'Project display name.' },
        dryRun: { type: 'boolean', description: 'Only report the files that would be written.' },
      },
      required: ['dir'],
      additionalProperties: false,
    },
    command: 'create',
    toArgv: (a) => [...opt('--board', a.board), ...opt('--recipe', a.recipe), ...opt('--harness', a.harness), ...opt('--name', a.name), ...(a.dryRun ? ['--dry-run'] : []), '--', a.dir],
  },
  {
    name: 'add_part',
    description: 'PREFERRED way to put a catalog part into the project: ONE call writes the selection item (docs/01-selection.json), the netlist component (board/netlist.json keeps only the instance reference) and the adopted-part snapshot with its catalog pin table (选型/<part>/part.json), exactly like the desktop app adopting a part, and recomputes the derived fields. Do not hand-write these JSON files. part = a catalog id from search_parts, or a model/chip name that resolves to exactly one part. ref = reference designator (default by kind: sensor S1, display D1, ...). Reply lists the pin ids to wire with connect_pins; missing:["part_pins"] means the catalog has no pin table for it (keep the part, wire by module silkscreen, tell the user). Re-running with the same ref and part refreshes it.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        part: { type: 'string', description: 'Catalog id (from search_parts) or a model/chip name, e.g. "ssd1306-b5ac51d2" or "SHT45".' },
        id: { type: 'string', description: 'Alias of part (the id from search_parts).' },
        ref: { type: 'string', description: 'Reference designator, e.g. "D1". Default: next free one for the part kind.' },
        role: { type: 'string', description: 'One short sentence: what this instance does in this project (written to selection notes and netlist notes).' },
        replace: { type: 'boolean', description: 'Replace an existing component at `ref` instead of failing with REF_IN_USE. Its wired pins and design/constraints.json pin references are rewritten to the new part by same pin id, else the one pin with the same function; if any pin cannot be mapped the call fails with PART_REPLACE_PIN_UNMAPPED and writes nothing.' },
        noSku: { type: 'boolean', description: 'Adopt only the canonical Part without binding its default SKU.' },
      },
      additionalProperties: false,
    },
    example: { projectPath: '/abs/path/to/project', part: 'ssd1306-b5ac51d2', ref: 'D1', role: 'shows the readings' },
    command: 'parts',
    toArgv: (a) => ['add', ...opt('--ref', a.ref), ...opt('--role', a.role), ...(a.replace ? ['--replace'] : []), ...(a.noSku ? ['--no-sku'] : []), '--', ...(a.part ?? a.id ? [a.part ?? a.id] : [])],
  },
  {
    name: 'remove_part',
    description: 'Remove a component from docs/01-selection.json and board/netlist.json (including its wired endpoints; nets left with fewer than 2 endpoints are deleted) inside the project write lock. Does not edit design/constraints.json; call check_project afterwards to catch any remaining pin references.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        ref: { type: 'string', description: 'Component reference designator to remove, e.g. "S1" or "D1".' },
      },
      required: ['ref'],
      additionalProperties: false,
    },
    example: { projectPath: '/abs/path/to/project', ref: 'S1' },
    command: 'parts',
    toArgv: (a) => ['remove', '--', a.ref],
  },
  {
    name: 'connect_pins',
    description: 'PREFERRED way to wire pins in board/netlist.json: creates a net (or extends the net a pin already belongs to / the net with the same name) from two or more "REF.PIN" endpoints, validating every pin against the part\'s pin table (from its 选型/ adoption snapshot, else the catalog) first — an unknown pin returns the component\'s full pin list and a closest match, nothing is written. Pin names are matched case-insensitively and by signal name (e.g. U2.SDA). kind and name are inferred (power / ground / bus / signal; names like GND, 3V3, I2C_SDA) unless given. Call list_pins first to see the pin ids. Use patch_project_files only for edits this cannot express.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        pins: { type: 'array', items: { type: 'string' }, description: 'Two or more endpoints "REF.PIN", e.g. ["U1.GP4","D1.SDA"]. All of them become one electrical net.' },
        from: { type: 'string', description: 'Alternative to pins for a two-pin net: first endpoint "REF.PIN".' },
        to: { type: 'string', description: 'Alternative to pins for a two-pin net: second endpoint "REF.PIN".' },
        name: { type: 'string', description: 'Net name, e.g. "I2C_SDA", "3V3", "GND". Same name again = add more pins to that net.' },
        kind: { type: 'string', enum: ['power', 'ground', 'bus', 'signal'], description: 'Net kind (default inferred from the pins).' },
      },
      additionalProperties: false,
    },
    example: { projectPath: '/abs/path/to/project', pins: ['U1.GP4', 'D1.SDA'], name: 'I2C_SDA' },
    command: 'netlist',
    toArgv: (a) => ['connect', ...opt('--name', a.name), ...opt('--kind', a.kind), '--', ...(a.pins ?? [a.from, a.to].filter(Boolean))],
  },
  {
    name: 'disconnect_pins',
    description: 'Remove one or more "REF.PIN" endpoints from board/netlist.json inside the project write lock (any net left with fewer than 2 endpoints is deleted).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        pins: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'One or more endpoints "REF.PIN" to disconnect, e.g. ["U1.GP4", "D1.SDA"].' },
      },
      required: ['pins'],
      additionalProperties: false,
    },
    example: { projectPath: '/abs/path/to/project', pins: ['U1.GP4', 'D1.SDA'] },
    command: 'netlist',
    toArgv: (a) => ['disconnect', '--', ...a.pins],
  },
  {
    name: 'list_pins',
    description: 'List the wireable pin ids of every netlist component (or one ref): id, name and signal functions from the catalog pin table. Use it before connect_pins; a component without a table says so (wire it by the module silkscreen).',
    inputSchema: { type: 'object', properties: { projectPath, ref: { type: 'string', description: 'Only this component, e.g. "U1".' } }, additionalProperties: false },
    command: 'netlist',
    toArgv: (a) => ['pins', '--', ...(a.ref ? [a.ref] : [])],
  },
  {
    name: 'pull_community_project',
    description: 'Pull a project from the IterxAI community into a NEW local directory for further development (same as the desktop "import from community"). Accepts a community work link, work id or version id; records the upstream version so a later publish is marked as forked from it. Then build/sim/verify as usual (snapshots carry no build output). Read-only toward the community; only writes the new directory.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Community work link, work id or version id.' },
        dir: { type: 'string', description: 'New project directory (absolute, or relative to the server cwd); must not exist or be empty. Default ./<work title>.' },
        version: { type: 'string', description: 'Version label of the work (default: latest published). Not with a version id.' },
        name: { type: 'string', description: 'Project name written to iterx.json.' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    command: 'pull',
    toArgv: (a) => [...opt('--version', a.version), ...opt('--name', a.name), '--', a.source, ...(a.dir ? [a.dir] : [])],
  },
  {
    name: 'project_status',
    description: 'Project summary: board, selected parts, netlist size, file health, and whether build/receipt.json is fresh or stale. Call first to orient in a project.',
    inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
    command: 'status',
    toArgv: () => [],
  },
  {
    name: 'get_rules',
    description: 'Get IterxAI project authoring rules (file layout, wiring, firmware conventions). Read before editing a project.',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string', enum: ['overview', 'selection', 'netlist', 'firmware', 'design', 'assembly', 'hardware-design', 'firmware-simulation', 'project-delivery', 'board-delivery'], description: 'Optional rules topic: shared IterxAI rules (overview, hardware-design, firmware-simulation, project-delivery, board-delivery) or a file format contract (selection, netlist, firmware, design, assembly).' }, projectPath },
      additionalProperties: false,
    },
    command: 'rules',
    toArgv: (a) => (a.topic ? ['--', a.topic] : []),
  },
  {
    name: 'check_project',
    description: 'Whole-project consistency check by the IterxAI engine (same as verify_project target=project): all project files from one stable snapshot and every machine-provable cross-file relation. ok = passed; otherwise PROJECT_VERIFICATION_* (exit 4) with the full report in data.report. Needs the desktop app or the IterxAI runtime (exit 3 when neither is available).',
    inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
    command: 'check',
    toArgv: () => [],
  },
  {
    name: 'sync_project',
    description: 'Sync derived project files (selection/netlist/firmware stubs) after edits.',
    inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
    command: 'sync',
    toArgv: () => [],
  },
  {
    name: 'build_project',
    description: 'Compile the project firmware and write build/receipt.json. data.licenses lists the board core and every linked library with version, license, class (permissive/lgpl/gpl/unknown) and the distribution obligation per class. Licenses are the user\'s choice: GPL libraries compile like any other; this is a reminder, never a gate. Mention the GPL obligation to the user if a GPL library is used.',
    inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
    command: 'build',
    toArgv: () => [],
  },
  {
    name: 'sim_run',
    description: 'Simulate the project with iterb (same engine and translation as the desktop app). With plan: run a SimScenarioPlan JSON file (steps with inputs and assertions on native outputs; result data.scenario is the desktop SimScenarioResult, failures exit 4). Plan assertions need an output assertion per scenario (serial_expect alone is not one): controller pin level {ref:"U1",path:"pins.GP15",equals:true,ever:true}, controller serial text {ref:"U1",path:"serial.text",contains:"..."} (the path is serial.text, not serial), other outputs on the part that drives them. Serial input to the firmware: {action:"serial",duration_ms:100,bytes:[114]} (byte array, no ref). Without: a free run reporting serial and outputs. scenario: a legacy YAML scenario, converted to a plan.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        plan: { type: 'string', description: 'SimScenarioPlan JSON file path (e.g. sim/smoke.plan.json), relative to the project.' },
        duration: { type: 'string', description: 'Free-run or legacy-scenario length, e.g. "5s" or "2000ms" (not with plan).' },
        scenario: { type: 'string', description: 'Legacy scenario file path (sim/*.yaml|*.json), converted to a SimScenarioPlan.' },
      },
      additionalProperties: false,
    },
    command: 'sim',
    toArgv: (a) => ['run', ...opt('--plan', a.plan), ...opt('--duration', a.duration), ...opt('--scenario', a.scenario)],
  },
  {
    name: 'ensure_toolchain',
    description: 'Install (or with check:true only report) a verified standalone toolchain: board platform, compiler, uploader and the project locked libraries (iterb), plus a report of the board iterb simulator. Idempotent; works without the desktop app.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        board: { type: 'string', description: 'Board id (e.g. arduino-uno, esp32-devkit, esp32-c3-generic); defaults to the project board.' },
        source: { type: 'string', enum: ['auto', 'firmware'], description: 'auto (default: toolchain + libraries + simulator capability report) or firmware (compile/upload toolchain and project libraries only).' },
        check: { type: 'boolean', description: 'Only report what is missing; download nothing.' },
      },
      additionalProperties: false,
    },
    command: 'toolchain',
    toArgv: (a) => ['ensure', ...opt('--board', a.board), ...opt('--source', a.source), ...(a.check ? ['--check'] : [])],
  },
  {
    name: 'doctor',
    description: 'One-shot environment report: node, iterb toolchain and installed boards, iterb runtime identity and board simulation capabilities, network, desktop bridge, login — each problem with a fix command.',
    inputSchema: { type: 'object', properties: { projectPath, board: { type: 'string', description: 'Optional board id to check.' } }, additionalProperties: false },
    command: 'doctor',
    toArgv: (a) => [...opt('--board', a.board)],
  },
  {
    name: 'list_devices',
    description: 'List connected serial devices/boards available for flashing.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    command: 'devices',
    toArgv: () => [],
  },
  {
    name: 'render_wiring',
    description: 'Render the project wiring diagram and return it as SVG text.',
    inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
    command: 'render',
    toArgv: (a, ctx) => opt('--out', ctx.outFile),
    post: async (env, ctx) => {
      if (!env?.ok) return null;
      const inline = env.data && (env.data.svg || env.data.content);
      if (typeof inline === 'string' && inline.includes('<svg')) return inline;
      const file = (env.data && (env.data.out || env.data.path || env.data.file)) || ctx.outFile;
      try { return await readFile(resolve(ctx.cwd, file), 'utf8'); } catch { return null; }
    },
  },
  {
    name: 'write_project_files',
    description: 'LAST RESORT for parts and wiring (use add_part and connect_pins first; they write the selection, netlist and adoption snapshots correctly). Write whole canonical project files (docs/00-requirement.md, docs/01-selection.json, board/netlist.json, design/constraints.json, src/main.ino, iterx.json…) as ONE atomic IterxAI project transaction — same entry schema, pre-processing and validation as the desktop AI write_project_files. Never write these files any other way. .json content may be an object. ok with warnings = written; error = nothing written (fix error.details and resubmit the whole batch). Runs in the desktop app when it is open (bridge feature project.mutate), otherwise headless in the IterxAI runtime.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        files: { type: 'array', items: { type: 'object' }, description: '[{path, content}] — project-relative path; content is the full text (or a JSON object for .json files). 0–32 entries.' },
        pin_assignment: { type: 'object', description: 'Optional: solve pins on constraints already on disk (files=[]), joint routing or optimistic versions; usually omitted (the host solves pins automatically).' },
        requestId: { type: 'string', description: 'Idempotency key: same id + same payload replays the same result.' },
      },
      required: ['files'],
      additionalProperties: false,
    },
    command: 'project',
    toArgv: (a) => ['write', `--args=${JSON.stringify({ files: a.files, ...(a.pin_assignment ? { pin_assignment: a.pin_assignment } : {}) })}`, ...opt('--request-id', a.requestId)],
  },
  {
    name: 'patch_project_files',
    description: 'Edit canonical project files in ONE atomic IterxAI project transaction (same schema as the desktop AI patch_project_files): JSON files with {path, json_edits:[{op:"set"|"merge"|"remove", pointer, value?}]}, text files with {path, oldText, newText, allowMultiple?}. error = nothing written.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        patches: { type: 'array', items: { type: 'object' }, description: '1–32 patches: {path, json_edits} for .json, {path, oldText, newText} for text.' },
        requestId: { type: 'string', description: 'Idempotency key.' },
      },
      required: ['patches'],
      additionalProperties: false,
    },
    command: 'project',
    toArgv: (a) => ['patch', `--args=${JSON.stringify({ patches: a.patches })}`, ...opt('--request-id', a.requestId)],
  },
  {
    name: 'delete_project_files',
    description: 'Delete project files in ONE atomic IterxAI project transaction (same rules as the desktop AI delete_project_files; iterx.json cannot be deleted). Only delete when really needed.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        paths: { type: 'array', items: { type: 'string' }, description: '1–32 project-relative file paths.' },
        requestId: { type: 'string', description: 'Idempotency key.' },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    command: 'project',
    toArgv: (a) => ['delete', `--args=${JSON.stringify({ paths: a.paths })}`, ...opt('--request-id', a.requestId)],
  },
  {
    name: 'sim_devices',
    description: 'The iterb simulator device model catalogue: device types, pins, actions, params and observable paths usable in a SimScenarioPlan. The full list is huge: pass type (a substring of the device type or chip, e.g. "sht", "ssd1306", "dht") to get only the matching models.',
    inputSchema: { type: 'object', properties: { type: { type: 'string', description: 'Case-insensitive substring of the device type or chip name.' } }, additionalProperties: false },
    command: 'sim',
    toArgv: (a) => ['devices', ...opt('--type', a.type)],
  },
  {
    name: 'sim_capabilities',
    description: "The board's simulator: engine, controlled clock, circuit support, device types and lifecycle (power/EEPROM). Read it before writing a plan, and when a result reports an engine limit.",
    inputSchema: { type: 'object', properties: { projectPath, board: { type: 'string', description: 'Board id; defaults to the project board.' } }, additionalProperties: false },
    command: 'sim',
    toArgv: (a) => ['capabilities', ...opt('--board', a.board)],
  },
  {
    name: 'sim_preview_tests',
    description: 'Read-only validation of a draft simulationTests object via project:preview-simulation-tests: checks schema, observables, inputs and constraintsVersion without writing design/constraints.json or running simulation.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        simulationTests: { type: 'object', description: 'Draft simulationTests object to validate before writing design/constraints.json.' },
        constraintsVersion: { type: 'string', description: 'Optional expected design/constraints.json version ("sha256:<64 hex>" or "missing"). Omit to auto-hash design/constraints.json on disk.' },
      },
      required: ['simulationTests'],
      additionalProperties: false,
    },
    command: 'sim',
    toArgv: (a) => ['preview-tests', `--args=${JSON.stringify({ simulationTests: a.simulationTests })}`, ...opt('--constraints-version', a.constraintsVersion)],
  },
  {
    name: 'sim_facts',
    description: 'Query read-only project simulation facts via project:simulation-facts: controller ref, peers, injectable inputs, observable paths and forms, displays, channels and unverifiable items. Call before authoring simulationTests or SimScenarioPlan assertions.',
    inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
    command: 'sim',
    toArgv: () => ['facts'],
  },
  {
    name: 'verify_project',
    description: 'Formal stage verification (or non-receipt simulation trial) by the IterxAI desktop/runtime engine (verify_iterx_project): target firmware (consistency + real compile), simulation (compile + interactive simulation against the requirement), board (consistency + DRC), connection, selection, requirements, prototype, procurement, pin-consistency, assembly, project (whole-project consistency). Formal runs write the official report to .iterx/verification/<target>.json and update the repeated-failure ledger; verdict, exit code and next step come only from cli-core verificationDecision (ok = passed; error PROJECT_VERIFICATION_FAILED/BLOCKED/PARTIAL/UNVERIFIABLE exit 4 carries data.report — unverifiable is neither pass nor failure). With trial:true (target="simulation" only, optional test_ids subset), runs a non-receipt trial via project:trial-simulation that writes no official receipt and does not touch .iterx/verification-repeat-failures.json. Runs headless when the desktop app is closed (including OCCT assembly checks; raster review stays in pendingChecks). Pass a progressToken for per-check progress; on timeout the host cancels it (VERIFY_TIMEOUT).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        target: { type: 'string', description: 'Verification target, e.g. firmware, simulation, board, assembly, project.' },
        requireSimulationChange: { type: 'boolean', description: 'Formal simulation only: omit/true = behaviour verification; false = run-only (at most partial). Not allowed with trial:true.' },
        trial: { type: 'boolean', description: 'simulation only: run a non-receipt trial via project:trial-simulation without overwriting the official receipt or touching the repeated-failure ledger.' },
        test_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64, description: 'simulation + trial:true only: 1–64 unique simulationTests IDs to run.' },
        timeout: { type: 'string', description: 'Wait limit, e.g. "20m" (default 21m: the host allows one verification 20 minutes). When it runs out the verification is cancelled on the host and VERIFY_TIMEOUT is returned.' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    command: 'verify',
    toArgv: (a) => [
      ...opt('--require-simulation-change', a.requireSimulationChange === undefined ? undefined : String(a.requireSimulationChange)),
      ...(a.trial ? ['--trial'] : []),
      ...opt('--test-ids', Array.isArray(a.test_ids) && a.test_ids.length ? a.test_ids.join(',') : undefined),
      ...opt('--timeout', a.timeout),
      '--',
      a.target,
    ],
  },
  {
    name: 'tool_list',
    description: 'List the product tools registered in the running IterxAI desktop app (needs the desktop app). Only tools with bridgeRunnable:true can be run with tool_run; the others carry a standalone iterx equivalent.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    command: 'tool',
    toArgv: () => ['list'],
  },
  {
    name: 'tool_run',
    description: 'Run one desktop product tool that the desktop marks bridgeRunnable (read-only queries, software simulation) — e.g. get_project_issues, control_project_simulation. verify_iterx_project is refused here (use verify_project). Tools that write files, flash or need user approval are refused (TOOL_ROUTE_UNAVAILABLE) without running. Needs the desktop app; project tools open the project in a desktop window.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        name: { type: 'string', description: 'Tool name from tool_list (bridgeRunnable:true).' },
        args: { type: 'object', description: 'The tool arguments (its inputSchema from tool_list).' },
        timeout: { type: 'string', description: 'Wait limit, e.g. "120s" or "2m" (default 2 min).' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    command: 'tool',
    handler: async (a, opts) => runBridgeTool(a, opts),
  },
  {
    name: 'generate_board',
    description: 'Generate the PCB with the IterxAI desktop board engine (same code as the desktop app and its generate_board tool; runs headless in the IterxAI runtime when the desktop is closed). mode: plan is a read-only outline/placement comparison (outlines, outlineScales, planningPlacement; nothing written), prototype adopts the first-version board (prototypePlacement "preserve" | "search" | "adjust" with optional outlineScale), layout places and autoroutes (optional layoutPlacement; no manufacturing files), generate (default) / board write the routed board plus Gerber/drill/JLC package, reroute re-routes the saved placement. resumeManufacturing only rebuilds the manufacturing files from the saved board. Preserves desktop receipt fields (prototype, boardMounting, qualityHandoff, webGeometryConfirmation, unverifiedPadAcceptance, manufacturingContinuation, blockingIssues) and reports firmware evidence as non-blocking FIRMWARE_EVIDENCE warnings. Gate failures (e.g. PROTOTYPE_REQUIRED, PLACEMENT_CONSTRAINTS_INFEASIBLE, web-pad-geometry-unconfirmed) keep the saved board and return error.fix with the next step.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        mode: { type: 'string', enum: ['plan', 'prototype', 'layout', 'board', 'generate', 'reroute'], description: 'Default generate.' },
        prototypePlacement: { type: 'string', enum: ['preserve', 'search', 'adjust'], description: 'prototype: preserve | search (re-place parts) | adjust (keep adopted shape & relative layout, moving only what must move).' },
        outlineScale: { type: 'number', minimum: 0.2, maximum: 3, description: 'prototype + prototypePlacement="adjust" only: uniform scale factor (0.2..3) applied to the adopted board outline.' },
        layoutPlacement: { type: 'string', enum: ['optimize', 'adjust'], description: 'layout/board/generate only: optimize (default) or adjust (keep adopted placement).' },
        resumeManufacturing: { type: 'boolean', description: 'Only rebuild Gerber/JLC files from the saved board (after layout reached quality complete, or a manufacturing blocker was fixed).' },
        outlines: { type: 'array', items: { type: 'object' }, description: 'plan only: up to 8 candidate outlines [{id, outline}].' },
        outlineScales: { type: 'array', items: { type: 'number', minimum: 0.2, maximum: 3 }, minItems: 1, maxItems: 8, description: 'plan only: uniform scale candidates (0.2..3) for the adopted outline.' },
        planningPlacement: { type: 'string', enum: ['preserve', 'search', 'adjust'], description: 'plan only: preserve | search | adjust (minimal-change placement check).' },
        process: { type: 'string', enum: ['double', 'single-top'], description: 'Copper layers available to the router.' },
        doubleSided: { type: 'boolean', description: 'Allow components on both board sides.' },
        handoffOnly: { type: 'boolean', description: 'Same as resumeManufacturing (kept for older callers).' },
      },
      additionalProperties: false,
    },
    command: 'board',
    toArgv: (a) => ['generate', ...opt('--mode', a.mode), ...opt('--prototype-placement', a.prototypePlacement), ...opt('--outline-scale', a.outlineScale), ...opt('--layout-placement', a.layoutPlacement), ...opt('--planning-placement', a.planningPlacement), ...opt('--outlines', a.outlines ? JSON.stringify(a.outlines) : undefined), ...opt('--outline-scales', a.outlineScales ? JSON.stringify(a.outlineScales) : undefined), ...opt('--process', a.process), ...(a.doubleSided ? ['--double-sided'] : []), ...(a.resumeManufacturing || a.handoffOnly ? ['--resume-manufacturing=true'] : [])],
  },
  ...createAssemblyTools({ projectPath, opt }),
  {
    name: 'delivery_check',
    description: 'Run the strict final pre-delivery dual-track blocking check: Group A 7-domain checklist (pin header orientation & factory bent/unsoldered clues, pin connections & male/female pairing, PCB DRC/ERC/pads, 3D model structure, physics/electrical simulation, assembleability, structural integrity) plus Group B board confirmations (web-geometry, unverified-pads, network-design-risk), reporting both human and AI track status, evidence counts, staleness, and fingerprints. Read-only: any failed, blocked, or unconfirmed item exits 4. Never forge human confirmations; use delivery_ai_verify only after actually inspecting evidence, while human sign-off stays exclusive to `iterx deliver confirm` / Desktop Make page.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        offline: { type: 'boolean', description: 'Evaluate local files directly without desktop/runtime IPC (live 3D OCCT checks stay blocked when assembly exists).' },
      },
      additionalProperties: false,
    },
    command: 'deliver',
    toArgv: (a) => ['check', ...(a.offline ? ['--offline'] : [])],
  },
  {
    name: 'delivery_ai_prepare',
    description: 'Read-only preparation for AI final-delivery verification via `iterx deliver ai-prepare`. Returns the exact current fingerprint, canVerify status, blockedReason (if any), findings, pinOrientationAudit (for checklist:pin-orientation), boardContext (for Group B), researchRef (online), availableAssets (SKU photos, purchase/datasheet URLs, board/3D/simulation images and project docs), and localFiles with absolute paths so the AI can actually inspect photos, docs, and web sources before calling delivery_ai_verify. Pass either target (one item) or all=true (batch all 10 targets).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        target: {
          type: 'string',
          enum: [
            ...DELIVERY_CHECKLIST_ITEM_IDS.map((id) => `checklist:${id}`),
            'web-geometry',
            'unverified-pads',
            'network-design-risk',
          ],
          description: 'Single verification target: checklist:<itemId> (Group A) or web-geometry | unverified-pads | network-design-risk (Group B). Omit when all=true.',
        },
        all: {
          type: 'boolean',
          description: 'Batch-prepare all 10 Group A + Group B targets in one call with deduplicated shared assets (mutually exclusive with target).',
        },
        offline: {
          type: 'boolean',
          description: 'Read local project files directly without desktop/runtime IPC.',
        },
      },
      additionalProperties: false,
    },
    command: 'deliver',
    toArgv: (a) => [
      'ai-prepare',
      ...(a.all ? ['--all'] : []),
      ...opt('--target', a.target),
      ...(a.offline ? ['--offline'] : []),
    ],
  },
  {
    name: 'delivery_ai_verify',
    description: 'Submit a controlled AI verification verdict ("passed" or "failed") for one final-delivery target (Group A checklist:<id> or Group B web-geometry / unverified-pads / network-design-risk) via `iterx deliver ai-verify`. Writes ONLY to the isolated AI verification track (verifiedBy: "cli-ai") and NEVER impersonates human `iterx deliver confirm` (which is never exposed to MCP). Before calling this tool, the AI MUST actually inspect relevant evidence (product photos/board renders/3D views, datasheets/specs, web sources, or read-only tool receipts) and submit an honest passed/failed verdict with at least 1 concrete evidence entry. When target is "checklist:pin-orientation" and verdict is "passed", pinOrientations MUST cover EVERY pinned module. Hard failures, non-confirmable automated blockers, superseded pads, stale fingerprints, and empty evidence are strictly rejected (exit 4).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath,
        target: {
          type: 'string',
          enum: [
            ...DELIVERY_CHECKLIST_ITEM_IDS.map((id) => `checklist:${id}`),
            'web-geometry',
            'unverified-pads',
            'network-design-risk',
          ],
          description: 'Verification target: checklist:<itemId> (Group A) or web-geometry | unverified-pads | network-design-risk (Group B).',
        },
        verdict: {
          type: 'string',
          enum: ['passed', 'failed'],
          description: 'Honest AI verification verdict after inspecting evidence: passed or failed.',
        },
        model: {
          type: 'string',
          description: 'Identifier of the AI model that performed the inspection (e.g. "claude-sonnet-4-6").',
        },
        summary: {
          type: 'string',
          description: 'Concrete inspection conclusion and rationale (8–1200 characters).',
        },
        evidences: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          items: { type: 'object' },
          description: 'At least 1 concrete evidence entry: [{ kind: "image"|"document"|"web"|"tool", ref, title?, summary (>=4 chars), sha256? }].',
        },
        fingerprint: {
          type: 'string',
          description: 'Expected target fingerprint from delivery_check (guards against concurrent design edits).',
        },
        concerns: {
          type: 'array',
          maxItems: 16,
          items: { type: 'string' },
          description: 'Optional failure reasons or residual risk notes.',
        },
        pinOrientations: {
          type: 'array',
          maxItems: 128,
          items: { type: 'object' },
          description: 'Required when target is "checklist:pin-orientation" and verdict is "passed": [{ ref, actualPinStyle, skuId?, note? }] covering EVERY pinned module (actualPinStyle: straight-down | straight-up | right-angle | unsoldered-header | wire-lead | rework-planned).',
        },
        offline: {
          type: 'boolean',
          description: 'Validate and persist locally using cli-core rules without desktop/runtime IPC.',
        },
      },
      required: ['target', 'verdict', 'model', 'summary', 'evidences'],
      additionalProperties: false,
    },
    command: 'deliver',
    toArgv: (a) => [
      'ai-verify',
      ...opt('--target', a.target),
      ...opt('--verdict', a.verdict),
      ...opt('--model', a.model),
      ...opt('--summary', a.summary),
      `--evidence-json=${JSON.stringify(a.evidences)}`,
      ...opt('--fingerprint', a.fingerprint),
      ...(Array.isArray(a.concerns) && a.concerns.length ? [`--concerns-json=${JSON.stringify(a.concerns)}`] : []),
      ...(Array.isArray(a.pinOrientations) && a.pinOrientations.length ? [`--pins-json=${JSON.stringify(a.pinOrientations)}`] : []),
      ...(a.offline ? ['--offline'] : []),
    ],
  },
  {
    name: 'record_window_start',
    description: 'Record an IterxAI desktop window to HD MP4/WebM without OS screen-capture prompts (via bridge feature window.record). Targets windowId when given, else project (or the project containing cwd, saving under <project>/exports/recordings/ by default), else the active desktop window.',
    inputSchema: {
      type: 'object',
      properties: {
        outputPath: { type: 'string', description: 'Output .mp4 or .webm file path (absolute, or relative to cwd).' },
        project: { type: 'string', description: 'IterxAI project directory whose window should be opened/recorded.' },
        windowId: { type: 'integer', minimum: 1, description: 'Explicit desktop BrowserWindow id (>= 1).' },
        fps: { type: 'integer', minimum: 10, maximum: 60, description: 'Target frame rate (10–60).' },
        crf: { type: 'integer', minimum: 0, maximum: 35, description: 'Constant Rate Factor quality (0–35; lower = higher quality).' },
        bitrate: { type: 'string', description: 'Target video bitrate, e.g. "8M" or "5000k".' },
        width: { type: 'integer', minimum: 160, maximum: 3840, description: 'Output width in pixels (160–3840).' },
        height: { type: 'integer', minimum: 160, maximum: 2160, description: 'Output height in pixels (160–2160).' },
        cropSelector: { type: 'string', description: 'CSS selector inside the target window to crop the recorded region.' },
        noLaunch: { type: 'boolean', description: 'Do not auto-launch the IterxAI desktop app when it is not running.' },
      },
      additionalProperties: false,
    },
    command: 'record',
    toArgv: (a) => [
      'start',
      ...opt('--out', a.outputPath),
      ...opt('--project', a.project),
      ...opt('--window', a.windowId),
      ...opt('--fps', a.fps),
      ...opt('--crf', a.crf),
      ...opt('--bitrate', a.bitrate),
      ...opt('--width', a.width),
      ...opt('--height', a.height),
      ...opt('--crop', a.cropSelector),
      ...(a.noLaunch ? ['--no-launch'] : []),
    ],
  },
  {
    name: 'record_window_stop',
    description: 'Stop the active IterxAI desktop window recording and return the saved video path, resolution, frame count, duration and file size.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    command: 'record',
    toArgv: () => ['stop'],
  },
  {
    name: 'record_window_status',
    description: 'Query the current IterxAI desktop window recording state (whether recording is active, output path, window id, fps, encoded frames and elapsed time).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    command: 'record',
    toArgv: () => ['status'],
  },
  {
    name: 'whoami',
    description: 'Show the IterxAI login state. iterx requires an IterxAI account: when logged out (LOGIN_REQUIRED warning) every tool except get_help/whoami/doctor fails until the user runs `iterx login` in a terminal (it opens a browser to register/sign in). Callable without login.',
    inputSchema: { type: 'object', properties: { offline: { type: 'boolean', description: 'Only report the local token state (no network).' } }, additionalProperties: false },
    command: 'whoami',
    toArgv: (a) => (a.offline ? ['--offline'] : []),
  },
];

const PKG_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

/** 选项值写成 `--flag=value`：值以 "-" 开头也不会被解析器当成下一个 flag。 */
function opt(flag, v) {
  return v === undefined || v === null || v === '' ? [] : [`${flag}=${v}`];
}

/** --json 插在 `--` 之前（之后的都是位置参数）。 */
function withJson(argv) {
  const end = argv.indexOf('--');
  return end < 0 ? [...argv, '--json'] : [...argv.slice(0, end), '--json', ...argv.slice(end)];
}

/** 最小 JSON Schema 校验（type/required/additionalProperties/enum/integer/number/minItems/maxItems），返回错误消息或 null */
export function validateArgs(schema, args) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  for (const r of schema.required || []) if (args[r] === undefined) return `missing required argument: ${r}`;
  for (const [k, v] of Object.entries(args)) {
    const p = schema.properties?.[k];
    if (!p) { if (schema.additionalProperties === false) return `unknown argument: ${k}`; continue; }
    if (p.type === 'string' && typeof v !== 'string') return `${k} must be a string`;
    if (p.type === 'integer' && !Number.isInteger(v)) return `${k} must be an integer`;
    if (p.type === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) return `${k} must be a number`;
    if (p.type === 'boolean' && typeof v !== 'boolean') return `${k} must be a boolean`;
    if (p.type === 'object' && (!v || typeof v !== 'object' || Array.isArray(v))) return `${k} must be an object`;
    if (p.enum && !p.enum.includes(v)) return `${k} must be one of ${p.enum.join(', ')}`;
    if (p.type === 'array') {
      if (!Array.isArray(v)) return `${k} must be an array`;
      if (p.minItems !== undefined && v.length < p.minItems) return `${k} must have at least ${p.minItems} item(s)`;
      if (p.maxItems !== undefined && v.length > p.maxItems) return `${k} must have at most ${p.maxItems} item(s)`;
      if (p.items?.enum) for (const x of v) if (!p.items.enum.includes(x)) return `${k} items must be one of ${p.items.enum.join(', ')}`;
      if (p.items?.type === 'string' && v.some((x) => typeof x !== 'string')) return `${k} items must be strings`;
      if (p.items?.type === 'number' && v.some((x) => typeof x !== 'number' || !Number.isFinite(x))) return `${k} items must be numbers`;
      if (p.items?.type === 'object' && v.some((x) => !x || typeof x !== 'object' || Array.isArray(x))) return `${k} items must be objects`;
      if (p.items?.type === 'number' && p.items.minimum !== undefined && v.some((x) => x < p.items.minimum)) return `${k} items must be >= ${p.items.minimum}`;
      if (p.items?.type === 'number' && p.items.maximum !== undefined && v.some((x) => x > p.items.maximum)) return `${k} items must be <= ${p.items.maximum}`;
    }
    if (typeof v === 'number' && p.minimum !== undefined && v < p.minimum) return `${k} must be >= ${p.minimum}`;
    if (typeof v === 'number' && p.maximum !== undefined && v > p.maximum) return `${k} must be <= ${p.maximum}`;
  }
  return null;
}

function captureIo() {
  const out = [], err = [];
  return {
    io: { stdout: { write: (s) => { out.push(String(s)); return true; } }, stderr: { write: (s) => { err.push(String(s)); return true; } } },
    stdout: () => out.join(''), stderr: () => err.join(''),
  };
}

function errorResult(code, message, fix, extra) {
  const env = { ok: false, status: 'error', data: null, error: { code, message, ...(fix ? { fix } : {}) }, warnings: [] };
  return toResult(env, extra);
}

/** 信封 → CallToolResult */
export function toResult(env, { text } = {}) {
  const { exitCode, ...full } = env || {};
  const pub = stripText(full);
  const content = [];
  if (!pub.ok) {
    const e = pub.error || { code: 'INTERNAL', message: 'command failed' };
    content.push({ type: 'text', text: `error ${e.code}: ${e.message}${e.fix ? `\nfix: ${e.fix}` : ''}` });
  } else if (typeof text === 'string') {
    content.push({ type: 'text', text });
  }
  content.push({ type: 'text', text: JSON.stringify(pub) });
  return { content, structuredContent: pub, isError: !pub.ok };
}

/**
 * 执行一个工具。
 * @param {string} name @param {any} args
 * @param {{cwd?:string, env?:object, load?:(n:string)=>Promise<any>}} [opts]
 */
export async function callTool(name, args, opts = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return errorResult('UNKNOWN_TOOL', `unknown tool: ${name}`, `call tools/list; available: ${TOOLS.map((t) => t.name).join(', ')}`);
  const bad = validateArgs(tool.inputSchema, args);
  if (bad) return errorResult('INVALID_ARGUMENTS', `${name}: ${bad}`, `check the inputSchema of ${name} via tools/list${tool.example ? `; example arguments: ${JSON.stringify(tool.example)}` : ''}`);
  if (!PUBLIC_MCP_TOOLS.includes(name)) {
    const gate = await requireLogin(opts.env || process.env, { mcp: true, agent: true, verify: opts.verifyLogin });
    if (!gate.ok) return toResult(gate.error);
    opts = { ...opts, loginWarnings: gate.warnings };
  }
  args = args || {};
  const load = opts.load || defaultLoad;
  // 已知信号上的自动留言（不靠模型自觉加载 report_issue）：异步发送，回执里加一句“已自动记录”，不改变结果。
  const observe = (e) => observeOutcome({ tool: name, command: tool.command, env: opts.env, surface: 'mcp', version: PKG_VERSION, fetch: opts.fetch }, e);
  if (tool.handler) return toResult(withWarnings(observe(await tool.handler(args, { ...opts, load })), opts.loginWarnings));
  let mod;
  try { mod = await load(tool.command); } catch (e) {
    return errorResult('COMMAND_UNAVAILABLE', `command module "${tool.command}" failed to load: ${e?.message ?? e}`, `ensure src/commands/${tool.command}.mjs exists in this iterx install (npm i -g github:iterxlab/iterx-cli), then retry`);
  }
  if (!mod || typeof mod.run !== 'function') {
    return errorResult('COMMAND_UNAVAILABLE', `command module "${tool.command}" is not available`, `upgrade iterx (npm i -g github:iterxlab/iterx-cli), or run \`iterx ${tool.command} --json\` directly`);
  }
  let cwd = resolve(opts.cwd || process.cwd(), args.projectPath || '.');
  // 会话里刚建/拉取/操作过的工程（opts.state.activeProject）：模型常忘了给 projectPath，而 MCP 服务的工作目录不在工程里——此时沿用它，不让每次都报 PROJECT_NOT_FOUND。
  const session = opts.state;
  if (!args.projectPath && session?.activeProject && tool.inputSchema.properties?.projectPath && !(await findProjectRoot(cwd))) cwd = session.activeProject;
  let tmp = null;
  const tctx = { cwd, outFile: null };
  try {
    if (tool.post) { tmp = await mkdtemp(join(tmpdir(), 'iterx-mcp-')); tctx.outFile = join(tmp, 'wiring.svg'); }
    const env = observe(await runCommand(mod, tool.command, tool.toArgv(args, tctx), cwd, opts));
    if (session && env?.ok) {
      const made = (tool.name === 'create_project' || tool.name === 'pull_community_project') ? (env.data?.dir ?? env.data?.root ?? null) : null;
      if (made) session.activeProject = made;
      else if (tool.inputSchema.properties?.projectPath && env.data?.root) session.activeProject = env.data.root;
    }
    let text;
    if (tool.post) {
      text = await tool.post(env, tctx);
      if (env.ok && text == null) return errorResult('RENDER_OUTPUT_MISSING', 'render succeeded but no SVG was produced', `run \`iterx render --out wiring.svg\` in ${cwd} and inspect the output`);
    }
    return toResult(withWarnings(env, opts.loginWarnings), { text });
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 在进程内执行一个命令模块（json=true，io 捕获），返回信封。
 * @param {any} mod @param {string} command @param {string[]} argv @param {string} cwd @param {any} opts
 */
async function runCommand(mod, command, argv, cwd, opts) {
  argv = withJson(argv);
  const cap = captureIo();
  const ctx = { argv, flags: { json: true, cwd }, cwd, env: opts.env || process.env, io: cap.io, json: true, signal: opts.signal, onProgress: opts.onProgress };
  let env;
  try { env = await mod.run(ctx); } catch (e) {
    // 参数解析器抛的 USAGE 信封原样返回；其余为内部错误。
    env = e?.envelope ?? { ok: false, status: 'error', data: null, error: { code: 'INTERNAL', message: e?.message ?? String(e), fix: `run \`iterx ${command} ${argv.join(' ')}\` in ${cwd} to reproduce` }, warnings: [] };
  }
  env = scopeUsageEnvelope(env, mod.command, argv);
  if (env === undefined) {
    // 命令自行输出（理论上 json 模式不会）：尝试解析捕获的 stdout
    try { env = JSON.parse(cap.stdout().trim().split('\n').pop()); } catch {
      env = { ok: true, status: 'ok', data: { text: cap.stdout() }, error: null, warnings: [] };
    }
  }
  return env;
}

/**
 * tool_run：先经 tool list 取桌面端给每个工具标的 bridgeRunnable，只有 true 才调用 tool.run；
 * 写文件、烧录、需审批的工具与旧桌面端（无 tool.run.threadless）的工具都在执行前拒绝。
 * @param {{name:string, args?:object, timeout?:string, projectPath?:string}} a @param {any} opts
 */
async function runBridgeTool(a, opts) {
  let mod;
  try { mod = await opts.load('tool'); } catch (e) {
    return { ok: false, status: 'error', data: null, error: { code: 'COMMAND_UNAVAILABLE', message: `command module "tool" failed to load: ${e?.message ?? e}`, fix: 'npm i -g github:iterxlab/iterx-cli, then retry' }, warnings: [] };
  }
  if (!mod || typeof mod.run !== 'function') return { ok: false, status: 'error', data: null, error: { code: 'COMMAND_UNAVAILABLE', message: 'command module "tool" is not available', fix: 'npm i -g github:iterxlab/iterx-cli, then retry' }, warnings: [] };
  const cwd = resolve(opts.cwd || process.cwd(), a.projectPath || '.');
  const listed = await runCommand(mod, 'tool', ['list'], cwd, opts);
  if (!listed.ok) return listed;
  const entry = (listed.data?.tools ?? []).find((t) => t?.name === a.name);
  if (!entry) return { ok: false, status: 'error', data: null, error: { code: 'UNKNOWN_TOOL', message: `the desktop app has no tool named "${a.name}"`, fix: 'call tool_list and use a listed name with bridgeRunnable:true' }, warnings: [] };
  if (entry.bridgeRunnable !== true) {
    return {
      ok: false, status: 'error', data: null,
      error: { code: 'TOOL_ROUTE_UNAVAILABLE', message: `${a.name} is not bridge-runnable (only read-only, verification and software-simulation tools are; nothing was run)`, fix: entry.standalone ? `use the standalone iterx equivalent: ${entry.standalone}` : 'run this step from the desktop AI chat, or use the matching iterx command (get_help)' },
      warnings: [],
    };
  }
  return runCommand(mod, 'tool', ['run', `--args=${JSON.stringify(a.args ?? {})}`, ...opt('--timeout', a.timeout), '--', a.name], cwd, opts);
}

/**
 * tools/list 视图：全部工具始终列出（MCP 会话期间用户可能才登录，listChanged=false）；
 * 每项带 `_meta['iterx/tier']`（public|account），非 public 工具未登录调用返回 LOGIN_REQUIRED。
 * @param {{env?:Record<string,string|undefined>}} [_opts]
 */
export function listTools(_opts = {}) {
  return TOOLS.map(({ name, description, inputSchema }) => ({
    name, description, inputSchema, _meta: { 'iterx/tier': PUBLIC_MCP_TOOLS.includes(name) ? TIER.PUBLIC : TIER.ACCOUNT },
  }));
}

/** 把登录关卡的警告（如 LOGIN_OFFLINE_GRACE）并入信封。 */
function withWarnings(env, warnings) {
  if (!warnings?.length || !env || typeof env !== 'object') return env;
  const all = [...warnings, ...(env.warnings || [])];
  return { ...env, warnings: all, status: env.ok ? 'warn' : env.status };
}
