/**
 * [INPUT]: 依赖 commands/index 的注册表与懒加载，core/usage 的 USAGE fix 校正，core/output 的信封与渲染，core/help 的帮助数据，core/capabilities 的登录关卡，core/evan 的 TTY 形象。
 * [OUTPUT]: 对外提供 main(argv, io, env, deps) → 退出码；deps.signal 透传为 ctx.signal。
 * [POS]: CLI 分发器：全局 flags（--version/-v 仅在无子命令或位于子命令前生效，不劫持子命令参数） → help/--version → 登录关卡 → 命令 run(ctx) → 渲染。命令抛出的 e.envelope（参数 USAGE）原样返回，
 *        其余异常为 INTERNAL；COMMAND_LOAD_FAILED / INTERNAL 都带 error.fix（重装或附 `iterx doctor --json` 报告）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { registry, loadCommand } from './commands/index.mjs';
import { ok, fail, render, exitCodeOf, EXIT } from './core/output.mjs';
import { overviewData, renderOverview, commandHelpData, renderCommandHelp, suggest } from './core/help.mjs';
import { requireLogin, requiresLogin } from './core/capabilities.mjs';
import { evanPortrait, evanFace, GREETING } from './core/evan.mjs';
import { observeOutcome, drainAutoReports } from './feedback/auto.mjs';
import { scopeUsageEnvelope } from './core/usage.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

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
  const json = Boolean(flags.json);
  if (flags.version) { io.stdout.write(pkg.version + '\n'); return 0; }
  let [name, ...rest] = positionals;
  // `iterx help [command]` ≡ `iterx [command] --help`
  if (name === 'help') { flags.help = true; name = rest[0]; }
  const listCommands = async () => {
    const commands = [];
    for (const n of Object.keys(registry)) {
      try { const m = await loadCommand(n); commands.push({ name: n, summary: m?.command?.summary ?? '', usage: m?.command?.usage ?? '' }); } catch { commands.push({ name: n, summary: '', usage: '' }); }
    }
    return commands;
  };
  if (!name) {
    const commands = await listCommands();
    if (!flags.help) {
      const envl = fail('USAGE', 'missing command', { fix: json ? 'iterx --help --json' : 'iterx help', exit: EXIT.USAGE, details: json ? { commands: commands.map((c) => c.name) } : undefined });
      if (!json) io.stderr.write(evanPortrait(io.stderr, GREETING) + renderOverview(overviewData(pkg.version, commands)) + '\n');
      render(envl, { json, io }); return exitCodeOf(envl);
    }
    const data = overviewData(pkg.version, commands);
    if (json) { render(ok(data), { json, io }); return EXIT.OK; }
    io.stdout.write(evanPortrait(io.stdout, GREETING) + renderOverview(data));
    return EXIT.OK;
  }
  let mod;
  try { mod = await loadCommand(name); } catch (e) {
    const envl = fail('COMMAND_LOAD_FAILED', `${name}: ${e.message}`, {
      exit: EXIT.ERROR, details: flags.verbose ? e?.stack : undefined,
      fix: `this iterx install is incomplete or broken: reinstall it (npm i -g github:iterxlab/iterx-cli); if it persists, report it with the output of \`iterx doctor --json\` and \`iterx ${name} --verbose\``,
    });
    render(envl, { json, io }); return exitCodeOf(envl);
  }
  if (!mod) {
    const near = suggest(name, Object.keys(registry));
    const envl = fail('UNKNOWN_COMMAND', `unknown command: ${name}${near.length ? ` (did you mean ${near.map((n) => `\`${n}\``).join(' or ')}?)` : ''}`, {
      fix: near.length ? `iterx help ${near[0]}` : 'iterx help', exit: EXIT.USAGE, details: json ? { suggestions: near } : undefined,
    });
    render(envl, { json, io }); return exitCodeOf(envl);
  }
  if (flags.help) {
    const data = commandHelpData(name, mod.command);
    if (json) { render(ok(data), { json, io }); return 0; }
    io.stdout.write(evanFace('hello', io.stdout) + renderCommandHelp(data)); return 0;
  }
  // 登录关卡：使用 iterx 需要 IterxAI 账号（help/--version 已在上面处理；login/logout/whoami/doctor/mcp 豁免）。
  let gateWarnings = [];
  if (requiresLogin(name)) {
    const agent = !(io.stdout?.isTTY) || json;
    const gate = await requireLogin(env, { agent, verify: deps.verifyLogin });
    if (!gate.ok) { render(gate.error, { json, io }); return exitCodeOf(gate.error); }
    gateWarnings = gate.warnings;
  }
  const cmdArgv = argv.slice(cmdIndex + 1);
  // --cwd 没给值（`iterx check --cwd`）时 parseArgs 宽松模式得到 true：不能把它交给 path.resolve（会抛 TypeError 崩出分发器）。
  if (flags.cwd !== undefined && typeof flags.cwd !== 'string') {
    const envl = scopeUsageEnvelope(fail('USAGE', '--cwd needs a value (a directory)', { fix: '--cwd <dir>', exit: EXIT.USAGE }), mod.command, cmdArgv);
    render(envl, { json, io }); return exitCodeOf(envl);
  }
  const ctx = { argv: cmdArgv, flags, cwd: path.resolve(flags.cwd ?? process.cwd()), env, io, json, deps, signal: deps.signal };
  let result;
  try { result = await mod.run(ctx); } catch (e) {
    // 参数解析器抛的 USAGE 信封原样返回；其余是 iterx 自身的缺陷。
    result = e?.envelope ?? fail('INTERNAL', e?.message ?? String(e), {
      details: flags.verbose ? e?.stack : undefined,
      fix: `iterx hit an internal error: rerun with --verbose for the stack trace and report it together with the output of \`iterx doctor --json\`; upgrading may already fix it (npm i -g github:iterxlab/iterx-cli)`,
    });
  }
  // USAGE 错误的 error.fix 必须指向被调用的（子）命令：外部 agent 逐字执行它。
  result = scopeUsageEnvelope(result, mod.command, ctx.argv);
  if (result === undefined) {
    // 长驻命令（mcp/preview --follow）自行输出；关卡警告走 stderr。
    for (const w of gateWarnings) io.stderr.write(`warn ${w.code}: ${w.message}${w.fix ? ` (fix: ${w.fix})` : ''}\n`);
    return 0;
  }
  if (gateWarnings.length && result && typeof result === 'object') {
    result = { ...result, warnings: [...gateWarnings, ...(result.warnings || [])], status: result.ok ? 'warn' : result.status };
  }
  // 已知信号上的自动留言（搜不到元件、板型无模板、引擎能力限制）：异步发送，回执里加一句“已自动记录”，退出前最多等 1.5 s。
  result = observeOutcome({ tool: name, env, surface: 'cli', version: pkg.version }, result);
  render(result, { json, io });
  await drainAutoReports();
  return exitCodeOf(result);
}
