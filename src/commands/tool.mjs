/**
 * [INPUT]: 依赖 bridge/client 的 call/discover、bridge/args 的参数解析、project/load 的项目根查找。
 * [OUTPUT]: 对外提供 command、run(ctx)、STANDALONE_EQUIVALENT（桌面产品工具到独立 iterx 命令的完整映射）；
 *           参数可来自 --args、--args-file <file> 或 stdin（--args - / --args-file -）；ctx.signal 中止桥接调用，ctx.onProgress 接收桌面端逐行进度。
 * [POS]: commands 的桌面工具入口（tool list / tool run）；verify_iterx_project 一律拒绝（TOOL_ROUTE_UNAVAILABLE，退出码 2，fix 指向 iterx verify <target>，设计一）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
/**
 * commands/tool：经桥接调用桌面端已注册工具。
 *   iterx tool list
 *   iterx tool run <name> --args '<json>' [--project <dir>] [--timeout <ms>]
 *   iterx tool run <name> --args-file <file> | --args -   （参数从文件 / stdin 读，避开 Windows shell 吃引号）
 *   iterx tool <name> --args '<json>'   （SPEC 简写，等价于 run）
 * projectPath 默认取 --project，否则从 cwd 向上找到的含 iterx.json 的项目根；统一 realpath 后发给桌面端。
 */
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { findProjectRoot } from '../project/load.mjs';
import { call, discover } from '../bridge/client.mjs';
import { parse, usage, intFlag } from '../bridge/args.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';

/** tool run 的默认等待：桌面端窗口工具（只读查询、软件仿真）最长 2 分钟，CLI 多留余量。 */
const RUN_TIMEOUT_MS = 120_000;

/**
 * 不经 tool run 的产品工具 → 唯一入口。verify_iterx_project 的结论只由验收报告判定（设计一）：经 tool run 拿到的是给模型的信封，
 * 跑完的验收恒为 ok，退出码会把 failed 当成 0；正式验收只走 iterx verify。
 */
const REFUSED = { verify_iterx_project: 'iterx verify <target> --json' };

/** @param {string|undefined|true} v @param {number} dflt */
function timeoutFlag(v, dflt) {
  if (v === undefined || v === true) return dflt;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(String(v).trim());
  if (!m) return intFlag(v, dflt);
  const n = Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000 })[m[2] ?? 'ms'];
  return n > 0 ? Math.floor(n) : NaN;
}

export const command = {
  name: 'tool',
  summary: 'List / run tools registered in the IterxAI desktop app (via bridge)',
  usage: "iterx tool list | iterx tool run <name> [--args '<json>' | --args-file <file> | --args -] [--project <dir>] [--timeout <ms>] [--json]",
  subcommands: ['list', 'run'],
};

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, { args: { type: 'string' }, 'args-file': { type: 'string' }, project: { type: 'string' }, timeout: { type: 'string' } });
  const [first, ...rest] = positionals;
  if (!first) return usage('missing subcommand', command.usage);
  // --timeout 接受毫秒数或带单位（10s / 2m / 500ms），与其它命令一致；list 默认 10s，run 2 分钟。
  const timeoutMs = timeoutFlag(values.timeout, first === 'list' ? 10_000 : RUN_TIMEOUT_MS);
  if (Number.isNaN(timeoutMs)) return usage('--timeout must be a positive duration (e.g. 30s or 30000)', command.usage);

  if (first === 'list') {
    const res = await call('tool.list', {}, { env: ctx.env, timeoutMs });
    if (!res.ok) return res;
    const raw = Array.isArray(res.data?.tools) ? res.data.tools : Array.isArray(res.data) ? res.data : [];
    const threadOnly = await desktopToolsThreadOnly(ctx.env);
    // 旧桌面端（无 tool.run.threadless）：全部标为不可桥接；新桌面端自己给出 bridgeRunnable，这里只补 standalone 等价命令。
    const tools = raw.map((t) => (threadOnly || t?.bridgeRunnable === false ? annotateThreadOnly(t) : t));
    const warnings = [...(res.warnings ?? [])];
    const blocked = tools.filter((t) => t.bridgeRunnable === false);
    if (blocked.length) {
      const runnable = tools.length - blocked.length;
      warnings.push({
        code: 'DESKTOP_TOOLS_THREAD_ONLY',
        message: `${blocked.length} of ${tools.length} desktop tool(s) only run inside a desktop AI chat thread (bridgeRunnable:false); \`iterx tool run\` refuses them with TOOL_ROUTE_UNAVAILABLE${runnable ? `; ${runnable} tool(s) are bridge-runnable` : ''}`,
        fix: 'use each tool\'s "standalone" iterx command instead (e.g. iterx check --json), or run the step from the desktop AI chat',
      });
    }
    const text = tools.length
      ? tools.map((t) => `${String(t.name).padEnd(28)} ${t.description ?? ''}${t.bridgeRunnable === false ? `  [chat-thread only${t.standalone ? `; standalone: ${t.standalone}` : ''}]` : ''}`).join('\n')
      : '(no tools registered)';
    return ok({ tools, text }, warnings);
  }

  const name = first === 'run' ? rest[0] : first;
  if (!name) return usage('missing tool name', command.usage);
  if (REFUSED[name]) return fail('TOOL_ROUTE_UNAVAILABLE', `${name} is not run through iterx tool run: its verdict, exit code and next step come only from the verification report`, { fix: REFUSED[name], exit: EXIT.USAGE });
  if (values.args !== undefined && values['args-file'] !== undefined) return usage('use either --args or --args-file, not both', command.usage);
  let args = {};
  // --args-file <path>（或 --args -、--args-file - 读 stdin）：Windows 的 cmd/PowerShell 会吃掉命令行 JSON 的引号。
  const source = values['args-file'] !== undefined ? values['args-file'] : values.args === '-' ? '-' : undefined;
  let rawArgs = values.args;
  if (source !== undefined) {
    try {
      rawArgs = source === '-' ? await readStream(ctx.stdin || process.stdin) : await readFile(resolve(ctx.cwd, source), 'utf8');
    } catch (e) {
      return usage(`cannot read tool arguments from ${source === '-' ? 'stdin' : source}: ${e.message}`, `iterx tool run ${name} --args-file args.json`);
    }
    rawArgs = rawArgs.replace(/^\uFEFF/, '');
  }
  if (rawArgs !== undefined) {
    try { args = JSON.parse(rawArgs); } catch (e) {
      return usage(
        `${source === undefined ? '--args' : source === '-' ? 'stdin' : `--args-file ${source}`} is not valid JSON: ${e.message}`,
        `write the JSON object to a file and pass \`iterx tool run ${name} --args-file args.json\` (or pipe it: \`... --args -\`); shells on Windows strip quotes from inline --args`,
      );
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return usage('tool arguments must be a JSON object', `iterx tool run ${name} --args-file args.json`);
  }
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  let projectPath = null;
  if (values.project) projectPath = real(resolve(ctx.cwd, values.project));
  else { const root = await findProjectRoot(ctx.cwd); if (root) projectPath = real(root); }
  const text = (p) => (typeof p === 'string' ? p : JSON.stringify(p));
  // MCP 调用方给了 ctx.onProgress（progressToken）→ 转成进度通知；终端人类模式 → stderr；--json 不打扰 stdout/stderr
  const onProgress = ctx.onProgress ? (p) => ctx.onProgress({ phase: 'tool.run', id: name, message: text(p) })
    : ctx.json ? undefined : (p) => ctx.io?.stderr?.write(`… ${text(p)}\n`);
  const res = await call('tool.run', { name, args, projectPath }, { env: ctx.env, timeoutMs, onProgress, signal: ctx.signal });
  if (!res.ok) {
    if ((res.error.code === 'TOOL_NOT_FOUND' || res.error.code === 'UNKNOWN_TOOL') && !res.error.fix) res.error.fix = 'iterx tool list';
    if (res.error.code === 'TOOL_ROUTE_UNAVAILABLE' && STANDALONE_EQUIVALENT[name]) {
      res.error.fix = `${STANDALONE_EQUIVALENT[name]}  # standalone equivalent; desktop product tools only run inside a desktop AI chat thread`;
    }
    return res;
  }
  // 新桌面端已把结果包成 {name, projectPath, result}：直接透传，避免 data.result.result 双层嵌套。
  const d = res.data;
  if (d && typeof d === 'object' && !Array.isArray(d) && d.name === name && 'result' in d && 'projectPath' in d) {
    return ok({ name, projectPath: d.projectPath ?? null, result: d.result }, res.warnings);
  }
  return ok({ name, projectPath, result: d }, res.warnings);
}

/** @param {NodeJS.ReadableStream} stream */
async function readStream(stream) {
  let text = '';
  for await (const chunk of stream) text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  return text;
}

/** 桌面端产品工具 → 等价的独立 iterx 命令（桥接 tool.run 被拒 TOOL_ROUTE_UNAVAILABLE 时给 agent 的下一步）。 */
export const STANDALONE_EQUIVALENT = {
  get_account_profile: 'iterx whoami --json',
  create_project: 'iterx create <dir> --json',
  get_agent_rules: 'iterx rules [topic] --json',
  get_project_info: 'iterx status --json',
  get_project_issues: 'iterx check --json',
  verify_iterx_project: 'iterx verify <target> --json',
  write_project_files: 'iterx project write --args-file <file> --json',
  stage_project_file: 'iterx project write --args-file <file> --json',
  commit_staged_project_files: 'iterx project write --args-file <file> --json',
  patch_project_files: 'iterx project patch --args-file <file> --json',
  delete_project_files: 'iterx project delete <path...> --json',
  write_simulation_tests: 'iterx project patch --args-file <file> --json',
  search_catalog_parts: "iterx parts search '<query>' --json",
  get_catalog_part: 'iterx parts get <id> --json',
  compile_current_project: 'iterx build --json',
  flash_current_project: 'iterx flash --port auto --json',
  control_project_simulation: 'iterx sim run --plan <plan.json> --json',
  run_project_simulation_scenario: 'iterx sim run --plan <plan.json> --json',
  inspect_programming_environment: 'iterx toolchain ensure --check --json',
  install_programming_environment: 'iterx toolchain ensure --json',
  generate_board: 'iterx board generate --json',
  generate_product_assembly: 'iterx assembly generate --args-file <file> --json',
  search_standard_parts: 'iterx assembly standard-parts --json',
  prepare_delivery_verification: 'iterx deliver ai-prepare --target <target> --json',
  submit_delivery_ai_verification: 'iterx deliver ai-verify --target <target> --verdict <passed|failed> --model <id> --summary "<conclusion>" --evidence-json \'[...]\' --json',
  prepare_community_publication: 'iterx publish --dry-run --json',
  publish_community_project: 'iterx publish --json',
  report_issue: "iterx feedback report --category <category> --title '<title>' --json",
};

/**
 * 真实桌面端（ping data.app === 'iterx-desktop'）的产品工具只在带 Codex Thread 的 AI 对话里执行，桥接 tool.run 一律被拒；
 * 桌面端若在 ping features 声明 'tool.run.threadless' 则视为可直接运行。其它桥接实现（测试替身等）不作标注。
 * @param {Record<string,string|undefined>} env
 */
async function desktopToolsThreadOnly(env) {
  const d = await discover({ env });
  return d.ok && d.data.app === 'iterx-desktop' && !(d.data.features ?? []).includes('tool.run.threadless');
}

/** @param {any} t */
function annotateThreadOnly(t) {
  if (t.bridgeRunnable === true) return t;
  return { ...t, bridgeRunnable: false, ...(STANDALONE_EQUIVALENT[t.name] ? { standalone: STANDALONE_EQUIVALENT[t.name] } : {}) };
}
