/**
 * [INPUT]: 依赖项目 scaffold、板卡表、模板、cli-core 的 Codex shell 退回拒绝规则和 Node 文件系统。
 * [OUTPUT]: 提供 create 命令及 init/setup 共用的项目脚手架函数。
 * [POS]: commands 的创建入口；项目格式由 project 模块定义，命令只选择模板并安全落盘。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/**
 * `iterx create <dir>` — scaffold a new IterxAI hardware project from templates/<recipe>/ with a
 * board variant, plus agent harness files (Codex / Claude Code / Trae / WorkBuddy).
 * Also hosts the shared scaffold engine used by init.mjs and setup.mjs (file plans, safe writes).
 * Project files come from src/project/scaffold.mjs (desktop ProjectService.create replica).
 */
import { parseArgs } from 'node:util';
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { join, resolve, dirname, basename, delimiter, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ok, fail, EXIT } from '../core/output.mjs';
import { projectFiles, fillVars } from '../project/scaffold.mjs';
import { scaffoldBoardTable, resolveBoard as resolveCoreBoard, FIRMWARE_BOARDS } from '../core/boards.mjs';
import { CODEX_SHELL_FALLBACK_RULES, CODEX_SHELL_FALLBACK_RULES_FILE } from '../generated/cli-core.generated.js';

const ROOT = new URL('../../', import.meta.url);
const TEMPLATES = new URL('templates/', ROOT);
export const HARNESSES = ['codex', 'claude', 'trae', 'workbuddy'];
export const DEFAULT_BOARD = 'arduino-uno';
export const DEFAULT_RECIPE = 'blink';
const BIN = fileURLToPath(new URL('../../bin/iterx.mjs', import.meta.url));
const real = (p) => { try { return realpathSync(p); } catch { return null; } };

/** PATHEXT 未设时 Windows 的默认值。 */
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';

/**
 * 在 PATH 中找可执行名，与系统解析命令的方式一致：POSIX 找同名文件；Windows 按 PATHEXT 的顺序补扩展名
 * （无扩展名文件——如 npm 给 Git Bash 写的 sh shim——不是 Windows 可执行文件），名字已带 PATHEXT 扩展名时先试原名。
 * @returns {string|null}
 */
export function whichOnPath(name, env = process.env) {
  let names = [name];
  if (process.platform === 'win32') {
    const exts = String(env.PATHEXT || DEFAULT_PATHEXT).split(';').filter(Boolean);
    const lower = name.toLowerCase();
    names = [...(exts.some((e) => lower.endsWith(e.toLowerCase())) ? [name] : []), ...exts.map((e) => name + e)];
  }
  for (const dir of String(env.PATH || env.Path || '').split(delimiter)) {
    if (!dir) continue;
    for (const n of names) { const p = join(dir, n); try { if (statSync(p).isFile()) return p; } catch { /* 下一个 */ } }
  }
  return null;
}

/**
 * PATH 上的命令最终运行的脚本（realpath），用来判断它是不是本安装：
 * POSIX 上 npm 全局命令是指向包内脚本的符号链接；Windows 上是 npm/pnpm 的 cmd shim，脚本是 `%*` 前最后一个带引号的参数，
 * 其中 %dp0% / %~dp0 是 shim 所在目录。看不出指向（.exe 启动器、不认识的批处理）返回 null。
 * @returns {string|null}
 */
function commandTarget(p) {
  if (process.platform !== 'win32') return real(p);
  if (!/\.(?:cmd|bat)$/i.test(p)) return null;
  const script = [...readFileSync(p, 'utf8').matchAll(/"([^"]+)"\s+%\*/g)].at(-1)?.[1];
  return script ? real(resolve(dirname(p), script.replace(/%~?dp0%?\\?/gi, ''))) : null;
}

/**
 * MCP launch command written into every harness config.
 * PATH 上的 `iterx` 正是本安装时写 `iterx mcp`（换 Node 小版本、重装到同一前缀都不失效）；
 * 否则（开发检出、未全局安装、PATH 上是另一份 iterx）回退本机 node + bin 绝对路径。ITERX_MCP_NPX=1 写 npx，ITERX_MCP_ABSOLUTE=1 强制绝对路径。
 */
export function mcpServer(env = process.env) {
  if (env.ITERX_MCP_NPX) return { command: 'npx', args: ['-y', 'github:iterxlab/iterx-cli', 'mcp'] };
  if (env.ITERX_MCP_ABSOLUTE !== '1') {
    const onPath = whichOnPath('iterx', env);
    const mine = real(BIN);
    if (onPath && mine && commandTarget(onPath) === mine) return { command: 'iterx', args: ['mcp'] };
  }
  return { command: process.execPath, args: [BIN, 'mcp'] };
}

/**
 * 校验项目里已写的 harness MCP 配置还能启动（命令可解析、绝对路径参数存在）。
 * @returns {{file:string, command:string, problem:string}[]}
 */
export function mcpConfigProblems(dir, env = process.env) {
  const out = [];
  const checkCmd = (file, command, args) => {
    if (typeof command !== 'string' || !command) return;
    const resolved = isAbsolute(command) ? (existsSync(command) ? command : null) : whichOnPath(command, env);
    if (!resolved) out.push({ file, command, problem: `command not found: ${command}` });
    for (const a of Array.isArray(args) ? args : []) if (typeof a === 'string' && isAbsolute(a) && /\.m?js$/.test(a) && !existsSync(a)) out.push({ file, command, problem: `script not found: ${a}` });
  };
  for (const f of ['.mcp.json', '.trae/mcp.json', '.workbuddy/mcp.json']) {
    try { const j = JSON.parse(readFileSync(join(dir, f), 'utf8')); const s = j?.mcpServers?.iterx; if (s) checkCmd(f, s.command, s.args); } catch { /* 没有或不是 JSON */ }
  }
  try {
    const t = readFileSync(join(dir, '.codex/config.toml'), 'utf8');
    const sec = /\[mcp_servers\.iterx\]([\s\S]*?)(?:\n\[|$)/.exec(t)?.[1] ?? '';
    const cmd = /^command\s*=\s*("(?:[^"\\]|\\.)*")/m.exec(sec)?.[1];
    const args = /^args\s*=\s*(\[.*\])/m.exec(sec)?.[1];
    if (cmd) checkCmd('.codex/config.toml', JSON.parse(cmd), args ? JSON.parse(args) : []);
  } catch { /* 没有 */ }
  return out;
}
export const MCP_SERVER = mcpServer();

export const command = {
  name: 'create',
  summary: 'Scaffold a new hardware project (+ agent harness files)',
  usage: 'iterx create <dir> [--board uno|nano|mega|esp32-devkit|esp32-s3|esp32-c3|esp8266|rp2040-pico] [--recipe blink|dht-oled] [--harness codex,claude,trae,workbuddy] [--name <n>] [--force] [--dry-run] [--json]',
};

/** Parse scaffold flags from ctx.argv (global flags tolerated). */
export function parseScaffoldArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: false,
    options: {
      board: { type: 'string' }, recipe: { type: 'string' }, harness: { type: 'string' },
      name: { type: 'string' }, force: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      json: { type: 'boolean' }, cwd: { type: 'string' }, verbose: { type: 'boolean' },
    },
  });
  return { values, positionals };
}

function readJson(url) { return JSON.parse(readFileSync(url, 'utf8')); }
function readText(url) { return readFileSync(url, 'utf8'); }

/** Scaffold board table from the shared board source (src/core/boards.mjs). */
export function boardTable() { return scaffoldBoardTable(); }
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

/** @param {string} list */
export function parseHarnesses(list) {
  if (list === undefined || list === '' || list === 'all') return { list: [...HARNESSES], bad: [] };
  const items = String(list).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    .map((s) => (s === 'claude-code' ? 'claude' : s));
  return { list: [...new Set(items.filter((h) => HARNESSES.includes(h)))], bad: items.filter((h) => !HARNESSES.includes(h)) };
}

const fill = fillVars;

/** Validate board/recipe choice; returns error envelope or resolved values. */
export function resolveChoice(values) {
  const resolved = resolveBoard(values.board ?? DEFAULT_BOARD);
  if (!resolved) {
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

const j = (v) => `${JSON.stringify(v, null, 2)}\n`;

/** Project (non-harness) files, byte-format-identical to the desktop's ProjectService.create — see src/project/scaffold.mjs. */
export { projectFiles };

/** 随 Skill 复制的参考：CLI 手写的命令/配方/错误码/器件模型细节，加桌面端生成的规则（references/generated/，禁止手改）。 */
const SKILL_REFS = ['commands', 'recipes', 'troubleshooting', 'device-models', 'generated/rules', 'generated/hardware-design', 'generated/firmware-simulation', 'generated/project-delivery', 'generated/board-delivery'];
/** SKILL.md + references/*.md，写到给定目录前缀下。 */
function skillFiles(prefix) {
  const out = { [`${prefix}/SKILL.md`]: skillText() };
  for (const r of SKILL_REFS) {
    const src = new URL(`skills/iterx-hardware/references/${r}.md`, ROOT);
    if (existsSync(src)) out[`${prefix}/references/${r}.md`] = readText(src);
  }
  return out;
}

function skillText() {
  const src = new URL('skills/iterx-hardware/SKILL.md', ROOT);
  if (existsSync(src)) return readText(src);
  return '---\nname: iterx-hardware\ndescription: IterxAI hardware workflow via the iterx CLI\n---\n\nFollow AGENTS.md.\n';
}

/**
 * Harness files for the given harnesses. AGENTS.md is shared by all.
 *
 * Config locations (checked 2026-10):
 * - Trae: project MCP `.trae/mcp.json` ({ mcpServers }), project rules `.trae/rules/*.md`.
 *   Sources: https://preline.co/docs/mcp-trae.html ("create .trae/mcp.json under the project root"),
 *   https://devsync.readthedocs.io/en/latest/ide-integrations/other-ides/ (rules in `.trae/rules/*.md`).
 *   Trae only loads project MCP after "Enable Project MCP" is turned on in its MCP settings.
 * - WorkBuddy (Tencent, built on CodeBuddy): project MCP `<project>/.mcp.json` (recommended project scope),
 *   global `~/.workbuddy/mcp.json`, per-project `<project>/.workbuddy/mcp.json`; project rules
 *   `.codebuddy/rules/*.md` (frontmatter `alwaysApply`), project skills `.codebuddy/skills/<name>/SKILL.md` and
 *   `.workbuddy/skills/<name>/SKILL.md`; project memory falls back to AGENTS.md when no CODEBUDDY.md exists.
 *   Sources: https://www.workbuddy.ai/docs/cli/mcp , https://www.workbuddy.ai/docs/cli/memory ,
 *   https://www.workbuddy.ai/docs/cli/codebuddy-dir , https://www.workbuddy.ai/docs/cli/skills ,
 *   https://docs.partnerboost.com/ai-center/mcp/workbuddy-setup/ (~/.workbuddy/mcp.json),
 *   https://cloud.tencent.com/developer/article/2656859 (~/.workbuddy/skills, .workbuddy/skills).
 */
export function harnessFiles(harnesses, vars) {
  const T = (f) => fill(readText(new URL(`_harness/${f}`, TEMPLATES)), vars);
  const mcpJson = j({ mcpServers: { iterx: { ...MCP_SERVER } } });
  const stdioMcpJson = j({ mcpServers: { iterx: { type: 'stdio', ...MCP_SERVER } } });
  const files = { 'AGENTS.md': T('AGENTS.md') };
  for (const h of harnesses) {
    if (h === 'codex') {
      Object.assign(files, skillFiles('.agents/skills/iterx-hardware'));
      files['.codex/config.toml'] = `# Codex project config: iterx MCP server\n[mcp_servers.iterx]\ncommand = ${JSON.stringify(MCP_SERVER.command)}\nargs = [${MCP_SERVER.args.map((a) => JSON.stringify(a)).join(', ')}]\nstartup_timeout_sec = 30\n`;
      // Windows 上 Codex 找不到模型指定的 shell（bash 等）会悄悄改用 cmd.exe 执行；项目 execpolicy 在执行前拒绝并告诉模型去掉 shell。
      // 规则与桌面 CODEX_HOME 同一份（cli-core codex-exec-policy），项目被信任时 Codex 才加载。
      files[`.codex/rules/${CODEX_SHELL_FALLBACK_RULES_FILE}`] = CODEX_SHELL_FALLBACK_RULES;
    } else if (h === 'claude') {
      files['CLAUDE.md'] = T('CLAUDE.md');
      files['.mcp.json'] = stdioMcpJson;
      Object.assign(files, skillFiles('.claude/skills/iterx-hardware'));
    } else if (h === 'trae') {
      files['.trae/rules/iterx.md'] = T('trae-rule.md');
      files['.trae/mcp.json'] = mcpJson;
    } else if (h === 'workbuddy') {
      files['.mcp.json'] = stdioMcpJson;
      files['.workbuddy/mcp.json'] = mcpJson;
      files['.codebuddy/rules/iterx.md'] = T('workbuddy-rule.md');
      Object.assign(files, skillFiles('.codebuddy/skills/iterx-hardware'));
      Object.assign(files, skillFiles('.workbuddy/skills/iterx-hardware'));
    }
  }
  return files;
}

/** Read board/name from an existing project's iterx.json, if any. */
export function readManifest(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'iterx.json'), 'utf8')); } catch { return null; }
}

/**
 * Write files under dir; existing files are skipped unless force.
 * @returns {{written:string[], skipped:string[], overwritten:string[]}}
 */
export function writePlan(dir, files, { force = false, dryRun = false } = {}) {
  const res = { written: [], skipped: [], overwritten: [] };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    const exists = existsSync(abs);
    if (exists && !force) { res.skipped.push(rel); continue; }
    if (!dryRun) { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, content); }
    (exists ? res.overwritten : res.written).push(rel);
  }
  return res;
}

export function skippedWarnings(skipped) {
  return skipped.length ? [{ code: 'FILES_EXIST', message: `kept existing files: ${skipped.join(', ')}`, fix: 'rerun with --force to overwrite' }] : [];
}

export function summaryText(verb, dir, plan, extra = []) {
  const lines = [`${verb} ${dir}`];
  for (const f of plan.written) lines.push(`  + ${f}`);
  for (const f of plan.overwritten) lines.push(`  ~ ${f}`);
  for (const f of plan.skipped) lines.push(`  = ${f} (kept)`);
  return [...lines, ...extra].join('\n');
}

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
  for (const id of ids) {
    try { adopted.set(id, await catalog.resolve(id)); } catch (e) { skipped.push(`${id} (${e.code ?? e.message})`); }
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
  Object.assign(files, harnessFiles(choice.harnesses, templateVars({ name, ...choice })));
  const plan = writePlan(dir, files, { force: values.force, dryRun: values['dry-run'] });
  const next = [`cd ${target}`, 'iterx check --json', 'iterx build --json'];
  return ok({
    dir, name, boardId: choice.boardId, fqbn: choice.board.firmware.fqbn, recipe: choice.recipe,
    harnesses: choice.harnesses, dryRun: Boolean(values['dry-run']), ...plan, next, guide: BOARD_HINTS[choice.boardId] ? `${EDIT_GUIDE} Board note (${choice.boardId}): ${BOARD_HINTS[choice.boardId]}` : EDIT_GUIDE,
    text: summaryText(values['dry-run'] ? 'would create' : 'created', dir, plan, ['', 'next:', ...next.map((c) => `  ${c}`)]),
  }, [...warnings, ...skippedWarnings(plan.skipped)]);
}
