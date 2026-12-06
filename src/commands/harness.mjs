/**
 * [INPUT]: 零 cli-core 顶层依赖；依赖 node:fs/path/url/util/module 与 templates/_harness、skills/iterx-hardware；仅在生成 codex harness 时按需加载 cli-core 的 CODEX_SHELL_FALLBACK_RULES。
 * [OUTPUT]: 对外提供 HARNESSES、whichOnPath、mcpServer、mcpConfigProblems、MCP_SERVER、parseScaffoldArgs、parseHarnesses、harnessFiles、readManifest、writePlan、skippedWarnings、summaryText。
 * [POS]: commands 的 harness 与 MCP 配置轻量叶子；供 setup.mjs、doctor.mjs（MCP 配置巡检）与 create.mjs 复用，避免为写/检 harness 文件而加载 core/boards 与 2.2 MB cli-core。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseArgs } from 'node:util';
import { readFileSync, existsSync, mkdirSync, writeFileSync, statSync, realpathSync } from 'node:fs';
import { join, resolve, dirname, delimiter, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../../', import.meta.url);
const TEMPLATES = new URL('templates/', ROOT);
const BIN = fileURLToPath(new URL('../../bin/iterx.mjs', import.meta.url));
const req = createRequire(import.meta.url);

export const HARNESSES = ['codex', 'claude', 'trae', 'workbuddy'];

const real = (p) => { try { return realpathSync(p); } catch { return null; } };
const readText = (url) => readFileSync(url, 'utf8');
const j = (v) => `${JSON.stringify(v, null, 2)}\n`;
const fillVars = (text, vars) => text.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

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

/** @param {string} list */
export function parseHarnesses(list) {
  if (list === undefined || list === '' || list === 'all') return { list: [...HARNESSES], bad: [] };
  const items = String(list).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    .map((s) => (s === 'claude-code' ? 'claude' : s));
  return { list: [...new Set(items.filter((h) => HARNESSES.includes(h)))], bad: items.filter((h) => !HARNESSES.includes(h)) };
}

/** 随 Skill 复制的参考：CLI 手写的命令/配方/错误码/器件模型细节，加桌面端生成的规则（references/generated/，禁止手改）。 */
const SKILL_REFS = ['commands', 'recipes', 'troubleshooting', 'device-models', 'generated/rules', 'generated/hardware-design', 'generated/firmware-simulation', 'generated/project-delivery', 'generated/board-delivery'];

function skillText() {
  const src = new URL('skills/iterx-hardware/SKILL.md', ROOT);
  if (existsSync(src)) return readText(src);
  return '---\nname: iterx-hardware\ndescription: IterxAI hardware workflow via the iterx CLI\n---\n\nFollow AGENTS.md.\n';
}

function skillFiles(prefix) {
  const out = { [`${prefix}/SKILL.md`]: skillText() };
  for (const r of SKILL_REFS) {
    const src = new URL(`skills/iterx-hardware/references/${r}.md`, ROOT);
    if (existsSync(src)) out[`${prefix}/references/${r}.md`] = readText(src);
  }
  return out;
}

let cachedCodexRules = null;
function getCodexFallbackRules() {
  if (!cachedCodexRules) {
    const { CODEX_SHELL_FALLBACK_RULES, CODEX_SHELL_FALLBACK_RULES_FILE } = req('../generated/cli-core.generated.js');
    cachedCodexRules = { file: CODEX_SHELL_FALLBACK_RULES_FILE, content: CODEX_SHELL_FALLBACK_RULES };
  }
  return cachedCodexRules;
}

/** Harness files for the given harnesses. AGENTS.md is shared by all. */
export function harnessFiles(harnesses, vars) {
  const T = (f) => fillVars(readText(new URL(`_harness/${f}`, TEMPLATES)), vars);
  const mcpJson = j({ mcpServers: { iterx: { ...MCP_SERVER } } });
  const stdioMcpJson = j({ mcpServers: { iterx: { type: 'stdio', ...MCP_SERVER } } });
  const files = { 'AGENTS.md': T('AGENTS.md') };
  for (const h of harnesses) {
    if (h === 'codex') {
      Object.assign(files, skillFiles('.agents/skills/iterx-hardware'));
      files['.codex/config.toml'] = `# Codex project config: iterx MCP server\n[mcp_servers.iterx]\ncommand = ${JSON.stringify(MCP_SERVER.command)}\nargs = [${MCP_SERVER.args.map((a) => JSON.stringify(a)).join(', ')}]\nstartup_timeout_sec = 30\n`;
      const codexRules = getCodexFallbackRules();
      files[`.codex/rules/${codexRules.file}`] = codexRules.content;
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
