/**
 * [INPUT]: 依赖 commands/index 的注册表、零依赖元数据快表与懒加载，core/output 的信封与渲染；按需懒加载 core/usage、core/help、core/capabilities、core/evan、core/ping 与 feedback/auto。
 * [OUTPUT]: 对外提供 main(argv, io, env, deps) → 退出码；deps.signal 透传为 ctx.signal。
 * [POS]: CLI 分发器：全局 flags（--version/-v 仅在无子命令或位于子命令前生效，不劫持子命令参数） → help/--version（零命令模块加载快路径） → 登录关卡 → 命令 run(ctx) → 渲染。
 *        过了关卡（非离线宽限）就与命令并行发每日心跳（core/ping，deps.ping 可注入）；渲染后等它结束（自带 2 s 上限），非 --json 时若后端给的最新版本更新，在 stderr 提示一行。
 *        `--json` 模式下（除长驻 stdio 协议命令 mcp）全程守卫 stdout，将任何意外 console.log/info/debug/dir/table 或直接 stdout 写入改道至 stderr，确保 stdout 严格只输出单条合法 JSON 信封。
 *        命令抛出的 e.envelope（参数 USAGE）原样返回，其余异常为 INTERNAL；COMMAND_LOAD_FAILED / INTERNAL 都带 error.fix（重装或附 `iterx doctor --json` 报告）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseArgs, format } from 'node:util';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ok, fail, render, exitCodeOf, EXIT } from './core/output.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const OFF_AUTO_FEEDBACK_RE = /^(0|false|off|no)$/i;
const NOT_TOOL_FAILURE_FAST = new Set(['USAGE', 'INVALID_ARGUMENTS', 'LOGIN_REQUIRED', 'UNKNOWN_COMMAND', 'UNKNOWN_TOOL', 'BUILD_FAILED', 'PROJECT_NOT_FOUND', 'PROJECT_EXISTS', 'SCENARIO_INVALID', 'SCENARIO_OUTSIDE_PROJECT']);
const TOOL_FAILURE_CODE_RE = /INTERNAL|UNAVAILABLE|TIMEOUT|TIMED_OUT|CRASH|WRITE_FAILED|LOAD_FAILED|FAILED$/;
let autoFeedbackLoaded = false;

/** 仅当自动留言模块尚未加载时快速判断本次结局是否可能触发信号或连败计数，避免常规成功命令每轮加载 feedback/auto + report 与读盘。 */
function mayTriggerAutoFeedback(name, result, env) {
  if (autoFeedbackLoaded) return true;
  if (!result || typeof result !== 'object' || name === 'feedback') return false;
  if (env.ITERX_OFFLINE === '1') return false;
  const flag = env.ITERX_AUTO_FEEDBACK;
  if (flag !== undefined && flag !== '' && OFF_AUTO_FEEDBACK_RE.test(String(flag).trim())) return false;
  if (result.ok) {
    return name === 'parts' && Boolean(result.data && typeof result.data === 'object' && 'query' in result.data && ('total' in result.data || 'count' in result.data) && (result.data.partial === true || result.data.count === 0));
  }
  if (!result.error) return false;
  if (name === 'create' || name === 'sim') return true;
  const code = typeof result.error.code === 'string' ? result.error.code.trim() : '';
  if (NOT_TOOL_FAILURE_FAST.has(code)) return false;
  if (result.exitCode === EXIT.USAGE || result.exitCode === EXIT.CHECK) return false;
  return result.exitCode === EXIT.ENV || TOOL_FAILURE_CODE_RE.test(code);
}

/** 心跳与命令并行：任何失败都只是 null。deps.ping 供测试注入。 */
function startPing(env, token, deps) {
  const run = typeof deps.ping === 'function' ? deps.ping : (opts) => import('./core/ping.mjs').then((m) => m.dailyPing(opts));
  return Promise.resolve().then(() => run({ env, token })).catch(() => null);
}

async function finishPing(pending, json, io) {
  const r = await pending;
  if (json || !r?.latestVersion) return;
  const { isNewerVersion, updateNotice } = await import('./core/ping.mjs');
  if (!isNewerVersion(r.latestVersion, pkg.version)) return;
  try { io.stderr.write(updateNotice(r.latestVersion, pkg.version)); } catch { /* stderr closed */ }
}

let jsonGuardDepth = 0;
let savedConsole = null;
let savedProcessStdoutWrite = null;

function guardedIo(io) {
  const stderr = io?.stderr ?? process.stderr;
  const redirect = (...args) => {
    try { return stderr?.write ? stderr.write(...args) : true; } catch { return true; }
  };
  return {
    ...io,
    stdout: { isTTY: io?.stdout?.isTTY, write: redirect },
    stderr,
  };
}

/** `--json` 期间将意外 console/stdout 诊断改道至 stderr，退出后恢复，使最终 render() 写出唯一单行 JSON 信封。 */
async function withJsonStdoutGuard(enabled, io, fn) {
  if (!enabled) return fn(io);
  const stderr = io?.stderr ?? process.stderr;
  const toStderr = (...args) => {
    try { stderr.write(`${format(...args)}\n`); } catch { /* stderr closed */ }
  };
  const isProcessStdout = io?.stdout === process.stdout;
  if (jsonGuardDepth === 0) {
    savedConsole = {
      log: console.log,
      info: console.info,
      debug: console.debug,
      dir: console.dir,
      table: console.table,
    };
    console.log = toStderr;
    console.info = toStderr;
    console.debug = toStderr;
    console.dir = (obj) => toStderr(obj);
    console.table = (data) => toStderr(data);
    if (isProcessStdout) {
      savedProcessStdoutWrite = process.stdout.write;
      process.stdout.write = (chunk, encoding, cb) => {
        try {
          if (typeof encoding === 'function') return stderr.write(chunk, encoding);
          return stderr.write(chunk, encoding, cb);
        } catch {
          const done = typeof encoding === 'function' ? encoding : cb;
          if (typeof done === 'function') done();
          return true;
        }
      };
    }
  }
  jsonGuardDepth += 1;
  try {
    return await fn(guardedIo(io));
  } finally {
    jsonGuardDepth -= 1;
    if (jsonGuardDepth === 0) {
      if (savedConsole) {
        console.log = savedConsole.log;
        console.info = savedConsole.info;
        console.debug = savedConsole.debug;
        console.dir = savedConsole.dir;
        console.table = savedConsole.table;
        savedConsole = null;
      }
      if (savedProcessStdoutWrite) {
        process.stdout.write = savedProcessStdoutWrite;
        savedProcessStdoutWrite = null;
      }
    }
  }
}

function splitGlobal(argv) {
  const { values, positionals, tokens } = parseArgs({
    args: argv, allowPositionals: true, strict: false, tokens: true,
    options: { json: { type: 'boolean' }, cwd: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }, verbose: { type: 'boolean' } },
  });
  const first = tokens.find((t) => t.kind === 'positional');
  const cmdIndex = first ? first.index : -1;
  const topLevelVersion = tokens.some((t) => t.kind === 'option' && t.name === 'version' && (cmdIndex === -1 || t.index < cmdIndex));
  return { flags: { ...values, version: topLevelVersion }, positionals, cmdIndex };
}

/**
 * @param {object} [deps] 可注入的副作用（测试用假实现），如 `{ openBrowser(url, env) → boolean }`；进入 ctx.deps。
 *   deps.signal（AbortSignal）成为 ctx.signal，与 MCP 取消同一入口（测试用它模拟 Ctrl+C）。
 */
export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }, env = process.env, deps = {}) {
  const { flags, positionals, cmdIndex } = splitGlobal(argv);
  const json = flags.json === true || flags.json === 'true';
  if (flags.version) {
    if (json) { render(ok({ version: pkg.version }), { json, io }); return 0; }
    io.stdout.write(pkg.version + '\n'); return 0;
  }
  let [name, ...rest] = positionals;
  // `iterx help [command]` ≡ `iterx [command] --help`
  if (name === 'help') { flags.help = true; name = rest[0]; }
  const guardJson = json && name !== 'mcp';
  const { registry, loadCommand, getCommandMeta, listCommandMeta } = await import('./commands/index.mjs');
  if (!name) {
    const commands = listCommandMeta();
    const { overviewData, renderOverview } = await import('./core/help.mjs');
    if (!flags.help) {
      const envl = fail('USAGE', 'missing command', { fix: json ? 'iterx --help --json' : 'iterx help', exit: EXIT.USAGE, details: json ? { commands: commands.map((c) => c.name) } : undefined });
      if (!json) {
        const { evanPortrait, GREETING } = await import('./core/evan.mjs');
        io.stderr.write(evanPortrait(io.stderr, GREETING) + renderOverview(overviewData(pkg.version, commands)) + '\n');
      }
      render(envl, { json, io }); return exitCodeOf(envl);
    }
    const data = overviewData(pkg.version, commands);
    if (json) { render(ok(data), { json, io }); return EXIT.OK; }
    const { evanPortrait, GREETING } = await import('./core/evan.mjs');
    io.stdout.write(evanPortrait(io.stdout, GREETING) + renderOverview(data));
    return EXIT.OK;
  }
  if (!registry[name]) {
    const { suggest } = await import('./core/help.mjs');
    const near = suggest(name, Object.keys(registry));
    const envl = fail('UNKNOWN_COMMAND', `unknown command: ${name}${near.length ? ` (did you mean ${near.map((n) => `\`${n}\``).join(' or ')}?)` : ''}`, {
      fix: near.length ? `iterx help ${near[0]}` : 'iterx help', exit: EXIT.USAGE, details: json ? { suggestions: near } : undefined,
    });
    render(envl, { json, io }); return exitCodeOf(envl);
  }
  if (flags.help) {
    const meta = getCommandMeta(name);
    const cmdInfo = meta ?? (await withJsonStdoutGuard(guardJson, io, () => loadCommand(name)))?.command;
    const { commandHelpData, renderCommandHelp } = await import('./core/help.mjs');
    const data = commandHelpData(name, cmdInfo);
    if (json) { render(ok(data), { json, io }); return 0; }
    const { evanFace } = await import('./core/evan.mjs');
    io.stdout.write(evanFace('hello', io.stdout) + renderCommandHelp(data)); return 0;
  }
  const capPromise = import('./core/capabilities.mjs');
  capPromise.catch(() => {});
  let mod;
  try { mod = await withJsonStdoutGuard(guardJson, io, () => loadCommand(name)); } catch (e) {
    const envl = fail('COMMAND_LOAD_FAILED', `${name}: ${e.message}`, {
      exit: EXIT.ERROR, details: flags.verbose ? e?.stack : undefined,
      fix: `this iterx install is incomplete or broken: reinstall it (npm i -g github:iterxlab/iterx-cli); if it persists, report it with the output of \`iterx doctor --json\` and \`iterx ${name} --verbose\``,
    });
    render(envl, { json, io }); return exitCodeOf(envl);
  }
  // 登录关卡：使用 iterx 需要 IterxAI 账号（help/--version 已在上面处理；login/logout/whoami/doctor/mcp 豁免）。
  let gateWarnings = [];
  let gateToken = null;
  let pingPending = null;
  const { requireLogin, requiresLogin } = await capPromise;
  if (requiresLogin(name)) {
    const agent = !(io.stdout?.isTTY) || json;
    const gate = await withJsonStdoutGuard(guardJson, io, () => requireLogin(env, { agent, verify: deps.verifyLogin }));
    if (!gate.ok) { render(gate.error, { json, io }); return exitCodeOf(gate.error); }
    gateWarnings = gate.warnings;
    gateToken = gate.token ?? null;
    if (gateToken && gate.verified !== 'offline-grace') pingPending = startPing(env, gateToken, deps);
  }
  const cmdArgv = argv.slice(cmdIndex + 1);
  // --cwd 没给值（`iterx check --cwd`）时 parseArgs 宽松模式得到 true：不能把它交给 path.resolve（会抛 TypeError 崩出分发器）。
  if (flags.cwd !== undefined && typeof flags.cwd !== 'string') {
    const { scopeUsageEnvelope } = await import('./core/usage.mjs');
    const envl = scopeUsageEnvelope(fail('USAGE', '--cwd needs a value (a directory)', { fix: '--cwd <dir>', exit: EXIT.USAGE }), mod.command, cmdArgv);
    render(envl, { json, io }); return exitCodeOf(envl);
  }
  let result = await withJsonStdoutGuard(guardJson, io, async (cmdIo) => {
    const ctx = { argv: cmdArgv, flags, cwd: path.resolve(flags.cwd ?? process.cwd()), env, io: cmdIo, json, deps, signal: deps.signal };
    try { return await mod.run(ctx); } catch (e) {
      // 参数解析器抛的 USAGE 信封原样返回；其余是 iterx 自身的缺陷。
      return e?.envelope ?? fail('INTERNAL', e?.message ?? String(e), {
        details: flags.verbose ? e?.stack : undefined,
        fix: `iterx hit an internal error: rerun with --verbose for the stack trace and report it together with the output of \`iterx doctor --json\`; upgrading may already fix it (npm i -g github:iterxlab/iterx-cli)`,
      });
    }
  });
  if (result === undefined) {
    // 长驻命令（mcp/preview --follow）自行输出；关卡警告走 stderr。
    for (const w of gateWarnings) io.stderr.write(`warn ${w.code}: ${w.message}${w.fix ? ` (fix: ${w.fix})` : ''}\n`);
    if (pingPending) await finishPing(pingPending, json, io);
    return 0;
  }
  // USAGE 错误的 error.fix 必须指向被调用的（子）命令：外部 agent 逐字执行它。
  if (result?.error?.code === 'USAGE') {
    const { scopeUsageEnvelope } = await import('./core/usage.mjs');
    result = scopeUsageEnvelope(result, mod.command, cmdArgv);
  }
  if (gateWarnings.length && result && typeof result === 'object') {
    result = { ...result, warnings: [...gateWarnings, ...(result.warnings || [])], status: result.ok ? 'warn' : result.status };
  }
  // 已知信号上的自动留言（搜不到元件、板型无模板、引擎能力限制）：未命中任何信号且尚无连败状态时直接短路，免加载 feedback 模块与重读配置/凭据。
  let drainFn = null;
  if (mayTriggerAutoFeedback(name, result, env)) {
    const { observeOutcome, drainAutoReports } = await import('./feedback/auto.mjs');
    autoFeedbackLoaded = true;
    drainFn = drainAutoReports;
    result = await withJsonStdoutGuard(guardJson, io, () => observeOutcome({ tool: name, env, surface: 'cli', version: pkg.version, token: gateToken }, result));
  }
  render(result, { json, io });
  if (drainFn) await withJsonStdoutGuard(guardJson, io, () => drainFn());
  if (pingPending) await finishPing(pingPending, json, io);
  return exitCodeOf(result);
}
