/**
 * [INPUT]: 依赖 bridge/runtime 的定位/安装、状态与停止，bridge/args 的参数解析，core/progress 的进度输出。
 * [OUTPUT]: 提供 `iterx runtime status|install|stop`：查看 IterxAI 运行时（无窗口的桌面端）是否在运行与版本、预先安装、停止。
 * [POS]: commands 的运行时管理入口；preview 会按需自动安装与启动，本命令只给人和代理一个显式的查看与预装方式。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { resolveRuntime, runtimeStatus, stopRuntime } from '../bridge/runtime.mjs';
import { parse, usage } from '../bridge/args.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import { progressReporter } from '../core/progress.mjs';

export const command = {
  name: 'runtime',
  summary: 'IterxAI runtime used by preview when the desktop app is not running (status / install / stop)',
  usage: 'iterx runtime status|install|stop [--json]',
  subcommands: ['status', 'install', 'stop'],
};

export async function run(ctx) {
  const { positionals } = parse(ctx.argv, {});
  const sub = positionals[0] ?? 'status';
  const finish = (data) => { if (ctx.json) delete data.text; return ok(data); };
  if (sub === 'status') {
    const s = await runtimeStatus(ctx.env);
    return finish({ ...s, text: s.running ? `IterxAI runtime ${s.version} running at ${s.origin} (pid ${s.pid}, ${s.sessions} browser session(s))` : 'IterxAI runtime not running (iterx preview starts it on demand)' });
  }
  if (sub === 'install') {
    const report = progressReporter({ io: ctx.io, json: ctx.json, env: ctx.env });
    try {
      const r = await resolveRuntime(ctx.env, { report });
      return finish({ ...r, text: `IterxAI runtime ${r.version} ready (${r.source}) at ${r.root}` });
    } catch (e) {
      if (!e.code) throw e;
      return fail(e.code, e.message, { fix: e.fix, exit: EXIT.ENV });
    }
  }
  if (sub === 'stop') {
    const stopped = await stopRuntime(ctx.env);
    return finish({ stopped, text: stopped ? 'IterxAI runtime stopped' : 'IterxAI runtime was not running' });
  }
  return usage(`unknown runtime subcommand: ${sub}`, command.usage);
}
