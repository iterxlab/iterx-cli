/**
 * [INPUT]: 零 cli-core 依赖；依赖 node:fs/path/url/util 与 plugins/dsh-plugin-iterx、templates/_harness、skills/iterx-hardware；内联镜像 CODEX_FALLBACK_RULES_FAST（由 test/usage-hints.test.mjs 守卫与 cli-core 逐字节一致）。
 * [OUTPUT]: 对外提供 HARNESSES、DEEPSEEK_PATCH、DEEPSEEK_START、whichOnPath、mcpServer、mcpConfigProblems、MCP_SERVER、CODEX_FALLBACK_RULES_FAST、parseScaffoldArgs、parseHarnesses、harnessFiles、readManifest、writePlan、skippedWarnings、summaryText。
 * [POS]: commands 的 harness 与 MCP 配置轻量叶子；供 setup.mjs、doctor.mjs（MCP 配置巡检）与 create.mjs 复用，避免为写/检 harness 文件而急切扫 PATH、重读 Skill 或加载 2.2 MB cli-core。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseArgs } from 'node:util';
import { readFileSync, existsSync, mkdirSync, writeFileSync, statSync, realpathSync } from 'node:fs';
import { join, resolve, dirname, delimiter, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../../', import.meta.url);
const TEMPLATES = new URL('templates/', ROOT);
const BIN = fileURLToPath(new URL('../../bin/iterx.mjs', import.meta.url));

export const HARNESSES = ['codex', 'claude', 'trae', 'workbuddy', 'deepseek'];
export const DEEPSEEK_PATCH = '.dsh/iterx.patch.yml';
export const DEEPSEEK_START = `dsh web --patch ${DEEPSEEK_PATCH}`;
const DSH_SERVER = '@deepseek-ai/dsh-mcp-manager/server';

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
  const seenDirs = new Set();
  const isWin = process.platform === 'win32';
  for (const rawDir of String(env.PATH || env.Path || '').split(delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const key = isWin ? dir.toLowerCase().replace(/[\\/]+$/, '') : dir;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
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
  const cmdCache = new Map();
  const checkCmd = (file, command, args) => {
    if (typeof command !== 'string' || !command) return;
    let resolved;
    if (cmdCache.has(command)) {
      resolved = cmdCache.get(command);
    } else {
      resolved = isAbsolute(command) ? (existsSync(command) ? command : null) : whichOnPath(command, env);
      cmdCache.set(command, resolved);
    }
    if (!resolved) out.push({ file, command, problem: `command not found: ${command}` });
    for (const a of Array.isArray(args) ? args : []) if (typeof a === 'string' && isAbsolute(a) && /\.m?js$/.test(a) && !existsSync(a)) out.push({ file, command, problem: `script not found: ${a}` });
  };
  for (const f of ['.mcp.json', '.trae/mcp.json', '.workbuddy/mcp.json']) {
    try { const j = JSON.parse(readFileSync(join(dir, f), 'utf8')); const s = j?.mcpServers?.iterx; if (s) checkCmd(f, s.command, s.args); } catch { /* 没有或不是 JSON */ }
  }
  // ---- 只检查 Iterx 生成的 JSON 格式补丁。移动项目后旧路径仍存在时也要提醒。
  const patch = join(dir, DEEPSEEK_PATCH);
  if (existsSync(patch)) {
    try {
      const rows = JSON.parse(readText(patch)).flatMap((op) => op.insert ?? []);
      const server = rows.find((row) => row.name === DSH_SERVER && row.config?.serverName === 'iterx')?.config;
      if (!server || server.transport !== 'stdio' || !server.command || !Array.isArray(server.args)) {
        throw new Error('missing iterx stdio server');
      }
      checkCmd(DEEPSEEK_PATCH, server.command, server.args);
      if (!isAbsolute(server.cwd ?? '') || real(server.cwd) !== real(dir)) {
        out.push({ file: DEEPSEEK_PATCH, command: server.command, problem: 'cwd does not match this project' });
      }
    } catch {
      out.push({ file: DEEPSEEK_PATCH, command: '', problem: 'expected an iterx-generated JSON patch with an iterx stdio server' });
    }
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

let cachedDefaultMcpServer = null;
function defaultMcpServer() {
  return (cachedDefaultMcpServer ??= mcpServer());
}

/** 惰性求值的默认 MCP 启动配置：模块导入零 statSync，首次读取属性或展开时解析一次并缓存。 */
export const MCP_SERVER = Object.defineProperties({}, {
  command: { enumerable: true, get() { return defaultMcpServer().command; } },
  args: { enumerable: true, get() { return defaultMcpServer().args; } },
});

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
const SKILL_REFS = ['commands', 'recipes', 'troubleshooting', 'device-models', 'hardware-acceptance-sop', 'generated/rules', 'generated/hardware-design', 'generated/firmware-simulation', 'generated/project-delivery', 'generated/board-delivery'];

let cachedPackagedSkills = null;
function packagedSkillEntries() {
  if (cachedPackagedSkills) return cachedPackagedSkills;
  let skillMd;
  try { skillMd = readText(new URL('skills/iterx-hardware/SKILL.md', ROOT)); } catch {
    skillMd = '---\nname: iterx-hardware\ndescription: IterxAI hardware workflow via the iterx CLI\n---\n\nFollow AGENTS.md.\n';
  }
  const entries = [['SKILL.md', skillMd]];
  for (const r of SKILL_REFS) {
    try { entries.push([`references/${r}.md`, readText(new URL(`skills/iterx-hardware/references/${r}.md`, ROOT))]); } catch { /* optional */ }
  }
  cachedPackagedSkills = entries;
  return entries;
}

function addSkillFiles(target, prefix) {
  for (const [rel, content] of packagedSkillEntries()) target[`${prefix}/${rel}`] = content;
}

const HARNESS_TEMPLATE_CACHE = new Map();
function readHarnessTemplate(name) {
  let raw = HARNESS_TEMPLATE_CACHE.get(name);
  if (raw === undefined) {
    raw = readText(new URL(`_harness/${name}`, TEMPLATES));
    HARNESS_TEMPLATE_CACHE.set(name, raw);
  }
  return raw;
}

/** 静态镜像 cli-core CODEX_SHELL_FALLBACK_RULES（由 test/usage-hints.test.mjs 守卫逐字节一致），避免 setup codex 加载 2.2 MB cli-core。 */
export const CODEX_FALLBACK_RULES_FAST = Object.freeze({
  file: 'iterx-shell-fallback.rules',
  content: '# 由 IterxAI 生成，每次启动覆盖；手改无效。见 packages/shared/src/codex-exec-policy.ts。\nprefix_rule(\n    pattern = ["cmd.exe"],\n    decision = "forbidden",\n    justification = "exec_command 的 shell 参数指向本机不存在的程序（如 bash、sh、zsh 或空值），Codex 会改用 cmd.exe 执行，所以本次调用已拒绝、命令没有运行。本机默认 Shell 是 PowerShell：去掉 shell 参数，用 PowerShell 语法重新调用。",\n    match = [["cmd.exe", "/c", "Get-Content -Raw x.txt"]],\n    not_match = [["C:\\\\Windows\\\\System32\\\\cmd.exe", "/c", "dir"], ["cmd", "/c", "dir"], ["powershell.exe", "-Command", "dir"]],\n)\n',
});

/** Harness files for the given harnesses. AGENTS.md is shared by all. */
export function harnessFiles(harnesses, vars, dir = process.cwd()) {
  const T = (f) => fillVars(readHarnessTemplate(f), vars);
  const srv = defaultMcpServer();
  const mcpJson = j({ mcpServers: { iterx: { command: srv.command, args: srv.args } } });
  const stdioMcpJson = j({ mcpServers: { iterx: { type: 'stdio', command: srv.command, args: srv.args } } });
  const files = { 'AGENTS.md': T('AGENTS.md') };
  for (const h of harnesses) {
    if (h === 'codex' || h === 'deepseek') addSkillFiles(files, '.agents/skills/iterx-hardware');
    if (h === 'deepseek') {
      // ---- 与常驻插件共用注册项。项目模式固定工作目录和当前 CLI。
      const patch = JSON.parse(readText(new URL('plugins/dsh-plugin-iterx/cordis.patch.yml', ROOT)));
      Object.assign(patch[0].insert[0].config, srv, { cwd: resolve(dir) });
      files[DEEPSEEK_PATCH] = j(patch);
    } else if (h === 'codex') {
      files['.codex/config.toml'] = `# Codex project config: iterx MCP server\n[mcp_servers.iterx]\ncommand = ${JSON.stringify(srv.command)}\nargs = [${srv.args.map((a) => JSON.stringify(a)).join(', ')}]\nstartup_timeout_sec = 30\n`;
      files[`.codex/rules/${CODEX_FALLBACK_RULES_FAST.file}`] = CODEX_FALLBACK_RULES_FAST.content;
    } else if (h === 'claude') {
      files['CLAUDE.md'] = T('CLAUDE.md');
      files['.mcp.json'] = stdioMcpJson;
      addSkillFiles(files, '.claude/skills/iterx-hardware');
    } else if (h === 'trae') {
      files['.trae/rules/iterx.md'] = T('trae-rule.md');
      files['.trae/mcp.json'] = mcpJson;
    } else if (h === 'workbuddy') {
      files['.mcp.json'] = stdioMcpJson;
      files['.workbuddy/mcp.json'] = mcpJson;
      files['.codebuddy/rules/iterx.md'] = T('workbuddy-rule.md');
      addSkillFiles(files, '.codebuddy/skills/iterx-hardware');
      addSkillFiles(files, '.workbuddy/skills/iterx-hardware');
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
