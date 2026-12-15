/**
 * [INPUT]: 依赖 commands/harness 的 harness 与安全落盘工具、project/scaffold、core/boards、模板与 Node 文件系统。
 * [OUTPUT]: 提供 create 命令及 init 共用的项目脚手架函数，并重导出 harness.mjs 的公共函数保持兼容。
 * [POS]: commands 的创建入口；项目格式由 project 模块定义，命令只选择模板并安全落盘。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/**
 * `iterx create <dir>` — scaffold a new IterxAI hardware project from templates/<recipe>/ with a
 * board variant, plus agent harness files (Codex / Claude Code / Trae / WorkBuddy / DeepSeek Harness).
 * Project files come from src/project/scaffold.mjs (desktop ProjectService.create replica).
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, basename } from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import {
  HARNESSES,
  whichOnPath,
  mcpServer,
  mcpConfigProblems,
  MCP_SERVER,
  parseScaffoldArgs,
  parseHarnesses,
  harnessFiles,
  readManifest,
  writePlan,
  skippedWarnings,
  summaryText,
} from './harness.mjs';

const req = createRequire(import.meta.url);
const loadBoards = () => req('../core/boards.mjs');
const loadScaffold = () => req('../project/scaffold.mjs');

export {
  HARNESSES,
  whichOnPath,
  mcpServer,
  mcpConfigProblems,
  MCP_SERVER,
  parseScaffoldArgs,
  parseHarnesses,
  harnessFiles,
  readManifest,
  writePlan,
  skippedWarnings,
  summaryText,
};

const ROOT = new URL('../../', import.meta.url);
const TEMPLATES = new URL('templates/', ROOT);
export const DEFAULT_BOARD = 'arduino-uno';
export const DEFAULT_RECIPE = 'blink';

export const command = {
  name: 'create',
  summary: 'Scaffold a new hardware project (+ agent harness files)',
  usage: 'iterx create <dir> [--board uno|nano|mega|esp32-devkit|esp32-s3|esp32-c3|esp8266|rp2040-pico] [--recipe blink|dht-oled] [--harness codex,claude,trae,workbuddy,deepseek] [--name <n>] [--force] [--dry-run] [--json]',
};

function readJson(url) { return JSON.parse(readFileSync(url, 'utf8')); }

/** Scaffold board table from the shared board source (src/core/boards.mjs). */
export function boardTable() { return loadBoards().scaffoldBoardTable(); }
export function listRecipes() {
  return readdirSync(TEMPLATES).filter((d) => !d.startsWith('_') && existsSync(new URL(`${d}/recipe.json`, TEMPLATES)));
}

/** @returns {{id:string, board:any}|null} */
export function resolveBoard(input = DEFAULT_BOARD) {
  const boards = boardTable();
  const key = String(input).trim().toLowerCase();
  if (boards[key]) return { id: key, board: boards[key] };
  for (const [id, b] of Object.entries(boards)) if (b.aliases.includes(key)) return { id, board: b };
  return null;
}

/** Validate board/recipe choice; returns error envelope or resolved values. */
export function resolveChoice(values) {
  const resolved = resolveBoard(values.board ?? DEFAULT_BOARD);
  if (!resolved) {
    const { resolveBoard: resolveCoreBoard, FIRMWARE_BOARDS } = loadBoards();
    const scaffolds = Object.keys(boardTable()).join(', ');
    const known = resolveCoreBoard(values.board) ?? FIRMWARE_BOARDS.find((b) => b.partIds.includes(values.board));
    // 脚手架只是起点：主控是用户点名的，不能因此换件。
    const fix = known
      ? `${known.id} (${known.displayName}) is a supported firmware board but has no starter template, so this is only a scaffold limit, not a reason to change the user's board. Scaffold with any of: ${scaffolds} (e.g. --board arduino-uno), then in docs/01-selection.json replace the core board item with the named part (add "firmware_board_id": "${known.id}" if needed), rewrite board/netlist.json for its pins, and run \`iterx sync\` (it derives iterx.json firmware from the selection).`
      : `use one of: ${scaffolds}; other supported boards: ${FIRMWARE_BOARDS.map((b) => b.id).join(', ')} (scaffold with any starter board, then swap the core board in docs/01-selection.json and run \`iterx sync\`)`;
    return { error: fail('UNKNOWN_BOARD', `unknown board: ${values.board}`, { exit: EXIT.USAGE, fix }) };
  }
  const recipe = values.recipe ?? DEFAULT_RECIPE;
  if (!listRecipes().includes(recipe)) {
    return { error: fail('UNKNOWN_RECIPE', `unknown recipe: ${recipe}`, { exit: EXIT.USAGE, fix: `use one of: ${listRecipes().join(', ')}` }) };
  }
  const spec = readJson(new URL(`${recipe}/recipe.json`, TEMPLATES));
  if (!spec.boards[resolved.id]) {
    return { error: fail('RECIPE_BOARD_UNSUPPORTED', `recipe ${recipe} has no variant for ${resolved.id}`, { exit: EXIT.USAGE, fix: `use --board ${Object.keys(spec.boards).join('|')}, or keep ${resolved.id} and use another --recipe (${listRecipes().filter((r) => r !== recipe && readJson(new URL(`${r}/recipe.json`, TEMPLATES)).boards[resolved.id]).join('|') || 'none'}) then add the parts by hand` }) };
  }
  const h = parseHarnesses(values.harness);
  if (h.bad.length) {
    return { error: fail('UNKNOWN_HARNESS', `unknown harness: ${h.bad.join(', ')}`, { exit: EXIT.USAGE, fix: `use --harness ${HARNESSES.join(',')}` }) };
  }
  return { boardId: resolved.id, board: resolved.board, recipe, spec, harnesses: h.list };
}

function templateVars({ name, boardId, board, recipe, spec }) {
  return { NAME: name, BOARD_ID: boardId, FQBN: board.firmware.fqbn, RECIPE: recipe, MCU_PART_ID: board.mcuPartId, ...(spec.boards[boardId]?.vars ?? {}) };
}

/** Project (non-harness) files, byte-format-identical to the desktop's ProjectService.create — see src/project/scaffold.mjs. */
export function projectFiles(...args) { return loadScaffold().projectFiles(...args); }

/** 起步工程只是起点；改选件/网表前先知道写入合同（模型常在这里连错 3-4 次：缺 items、kind 取值、主控没有的针名）。 */
const EDIT_GUIDE = 'To change the parts or wiring use the high-level commands, not hand-written JSON: `iterx parts add <catalog id|model> --ref <REF>` (MCP add_part) puts a part into selection + netlist + 选型/ snapshot (pin table) in one step; `iterx netlist connect <REF.PIN> <REF.PIN> --name <NET>` (MCP connect_pins) wires it with pin validation; `iterx netlist pins` (list_pins) shows the pin ids. The starter sim/smoke.plan.json asserts what the starter firmware does (blink toggles a pin / prints iterx:ready): after you replace src/main.ino either keep that behaviour or rewrite the plan — valid shape: {"steps":[{"action":"wait","duration_ms":3000,"expect":[{"ref":"U1","path":"serial.text","contains":"T:"}]}],"serial_expect":[{"text":"T:","count":1}]} (serial_expect is top-level; a controller can only be asserted on pins.<PIN> or serial.text, peripherals on their own paths, e.g. D1.display_on; `iterx sim devices --type <name>` shows them). Only if those cannot express a change, read the rules topics selection and netlist (iterx rules / MCP get_rules) and write the files: docs/01-selection.json needs items[] ({source:"catalog", id, instance_id, qty}) and no relations (module relations are derived from the netlist); board/netlist.json components[] are instance references only (no part_model/part_pins), components[].kind is one of mcu|sensor|display|actuator|power|button|connector|passive|unknown, nets[].kind one of power|ground|bus|signal, endpoints are REF.PIN with pin ids taken from `parts get <id> --facts pins` (the main board\'s own pin names, e.g. GP4 or 3V3_OUT, not generic ones).';

/**
 * 配方成员走与 `iterx parts add` 同一套采用逻辑（shared adoptCatalogPart）：新工程自带带针脚表的 选型/ 采用快照（网表只存实例引用），配方针脚 id 以目录为准。
 * 目录不可用（离线、未同步、查不到某个件）不阻塞建工程：退回静态写法，警告里给出补救命令。
 */
async function recipeAdoptions(ctx, choice) {
  const adopted = new Map(), warnings = [];
  const ids = [...new Set([choice.board.mcuPartId, ...choice.spec.parts.map((p) => p.id)])];
  let catalog;
  try {
    const { openAdoptionCatalog } = await import('../parts/adopt.mjs');
    catalog = await openAdoptionCatalog({ env: ctx.env, cwd: ctx.cwd, fetchImpl: ctx.fetchImpl });
    warnings.push(...catalog.warnings);
  } catch (e) {
    warnings.push({ code: 'RECIPE_ADOPTION_SKIPPED', message: `the parts catalog is not available (${e.message}); the project was created without 选型/ adoption snapshots (pin tables), so peripherals cannot be simulated as devices yet`, fix: 'iterx parts sync --json, then iterx parts add <id> --ref <ref> for each recipe part (ids in docs/01-selection.json)' });
    return { adopted, warnings };
  }
  const skipped = [];
  const results = await Promise.all(ids.map(async (id) => {
    try { return { id, ok: true, value: await catalog.resolve(id) }; } catch (e) { return { id, ok: false, reason: `${id} (${e.code ?? e.message})` }; }
  }));
  for (const r of results) {
    if (r.ok) adopted.set(r.id, r.value);
    else skipped.push(r.reason);
  }
  const unexpected = skipped.filter((x) => !x.startsWith('local-iterx-board-'));
  if (unexpected.length) warnings.push({ code: 'RECIPE_ADOPTION_PARTIAL', message: `these recipe parts are not adoptable from the catalog and keep the static recipe form: ${unexpected.join(', ')}`, fix: 'normal for desktop built-in boards (local-iterx-board-*); for others run iterx parts sync --refresh, then iterx parts add <id> --ref <ref>' });
  return { adopted, warnings };
}

/** 板型的固件写法提示（模型在这些点上稳定撞编译错误）：随 create 回执给出。 */
const BOARD_HINTS = Object.freeze({
  'rp2040-pico': 'arduino-pico: Wire.begin(sda, scl) does not compile; set the pins first: Wire.setSDA(GPx); Wire.setSCL(GPy); Wire.begin(); (GP0/GP1 and GP4/GP5 are I2C0 = Wire; GP2/GP3 and GP6/GP7 are I2C1 = Wire1).',
});

export async function run(ctx) {
  const { values, positionals } = parseScaffoldArgs(ctx.argv);
  const target = positionals[0];
  if (!target) return fail('USAGE', 'missing <dir>', { exit: EXIT.USAGE, fix: 'iterx create my-project --board uno --recipe blink' });
  const choice = resolveChoice(values);
  if (choice.error) return choice.error;
  const dir = resolve(ctx.cwd, target);
  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    return fail('NOT_A_DIRECTORY', `${dir} exists and is not a directory`, { fix: 'choose another <dir>' });
  }
  if (existsSync(join(dir, 'iterx.json')) && !values.force) {
    return fail('PROJECT_EXISTS', `${dir} already contains iterx.json`, { fix: `iterx init --cwd ${dir}  (or iterx create ${target} --force to overwrite)` });
  }
  const name = values.name ?? basename(dir);
  const adoption = await recipeAdoptions(ctx, choice);
  const { files, warnings } = projectFiles({ name, ...choice, adopted: adoption.adopted });
  warnings.push(...adoption.warnings);
  Object.assign(files, harnessFiles(choice.harnesses, templateVars({ name, ...choice }), dir));
  const plan = writePlan(dir, files, { force: values.force, dryRun: values['dry-run'] });
  const next = [`cd ${target}`, 'iterx check --json', 'iterx build --json'];
  return ok({
    dir, name, boardId: choice.boardId, fqbn: choice.board.firmware.fqbn, recipe: choice.recipe,
    harnesses: choice.harnesses, dryRun: Boolean(values['dry-run']), ...plan, next, guide: BOARD_HINTS[choice.boardId] ? `${EDIT_GUIDE} Board note (${choice.boardId}): ${BOARD_HINTS[choice.boardId]}` : EDIT_GUIDE,
    text: summaryText(values['dry-run'] ? 'would create' : 'created', dir, plan, ['', 'next:', ...next.map((c) => `  ${c}`)]),
  }, [...warnings, ...skippedWarnings(plan.skipped)]);
}
