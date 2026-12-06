/**
 * `iterx monitor [--port auto] [--baud N] [--until <regex>] [--timeout 15s] [--follow]`：有界串口读取。
 * 经 iterb（官方 serial-monitor pluggable 工具）读取，匹配 --until 或超时即结束；--follow 同时把输出实时写到 stdout。
 * --until 未匹配 → MONITOR_UNTIL_NOT_MATCHED（退出码 4）。
 */
import { ok, fail, EXIT } from '../core/output.mjs';
import { parseCmdArgs, resolveProjectBoard, pickPort, parseDuration } from '../toolchain/common.mjs';
import { interruption } from '../core/process.mjs';

export const command = {
  name: 'monitor',
  summary: 'Read serial output for a bounded time, optionally until a regex matches',
  usage: 'iterx monitor [--port auto|<address>] [--baud 9600] [--until <regex>] [--timeout 15s] [--follow] [--json]',
};

const MAX_KEEP = 64 * 1024;

/**
 * 有界读取：iterb monitor 在匹配 --until / 超时 / 端口关闭 / 被中断时返回；输出只保留最后 64 KB。
 * 中断（Ctrl+C、SIGTERM、外部 signal）由本进程接住后以 signal 交给 iterb（iterb 0.2 起作为库不再自己接 Ctrl+C），
 * 结果为 interrupted，已读输出照常返回。数据只经 onData 收取，不依赖 iterb 的回显选项。
 * @returns {Promise<{ reason:'matched'|'timeout'|'closed'|'interrupted'|'error', output:string, match:string|null, durationMs:number, error?:IterError }>}
 */
export async function boundedRead(env, { port, baud, until, timeoutMs, onData, signal }) {
  const { openSerial, IterError } = await import('../toolchain/iterb.mjs');
  let out = ''; const started = Date.now();
  const stop = interruption(signal);
  try {
    const r = await openSerial(env, {
      port, baud, timeout: `${timeoutMs}ms`, until: until?.source, signal: stop.signal,
      onData: (d) => { out += d; if (out.length > MAX_KEEP) out = out.slice(-MAX_KEEP); onData?.(d); },
    });
    /* 我们的 signal 只在中断时触发：iterb 0.2 报 interrupted/stopped，0.1 报 stopped，统一为 interrupted */
    const reason = r.reason === 'stopped' || r.reason === 'interrupted' ? 'interrupted' : r.reason;
    return { reason, output: out, match: until ? (out.match(until)?.[0] ?? null) : null, durationMs: Date.now() - started };
  } catch (e) {
    if (!(e instanceof IterError)) throw e;
    return { reason: 'error', output: out, match: null, durationMs: Date.now() - started, error: e };
  } finally { stop.dispose(); }
}

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, { port: { type: 'string', default: 'auto' }, baud: { type: 'string' }, until: { type: 'string' }, timeout: { type: 'string' }, follow: { type: 'boolean' }, board: { type: 'string' } }, command);
  if (a.error) return a.error;
  const timeoutMs = parseDuration(a.values.timeout, 15_000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fail('USAGE', `invalid --timeout ${a.values.timeout}`, { fix: 'use e.g. --timeout 15s, 500ms, 2m', exit: EXIT.USAGE });
  let until = null;
  if (a.values.until !== undefined) {
    try { until = new RegExp(a.values.until, 'm'); } catch (e) { return fail('USAGE', `invalid --until regex: ${e.message}`, { fix: "quote the pattern, e.g. --until 'ready|OK'", exit: EXIT.USAGE }); }
  }
  const pb = await resolveProjectBoard(ctx.cwd, a.values.board, { allowMissingBoard: !a.values.board });
  if (pb.error && a.values.board) return pb.error;
  const board = pb.error ? null : pb.board;
  const baud = a.values.baud ? Number(a.values.baud) : (board?.defaultBaud ?? 9600);
  if (!Number.isInteger(baud) || baud <= 0) return fail('USAGE', `invalid --baud ${a.values.baud}`, { fix: 'use e.g. --baud 9600 or --baud 115200 (match Serial.begin)', exit: EXIT.USAGE });

  let port = a.values.port;
  if (port === 'auto') {
    const { listPorts } = await import('../toolchain/iterb.mjs');
    const lp = await listPorts(ctx.env, board);
    if (lp.error) return lp.error;
    const pick = pickPort(lp.ports, 'auto', board);
    if (pick.error) return pick.error;
    port = pick.port;
  }

  const follow = Boolean(a.values.follow) && !ctx.json;
  const res = await boundedRead(ctx.env, { port, baud, until, timeoutMs, signal: ctx.signal, onData: follow ? (d) => ctx.io.stdout.write(d) : undefined });
  const lines = res.output.split(/\r?\n/).filter((l) => l.length);
  const data = { port, baud, until: a.values.until ?? null, matched: res.reason === 'matched', match: res.match, reason: res.reason, durationMs: res.durationMs, lines: lines.slice(-200), bytes: res.output.length };
  if (res.reason === 'error') {
    const msg = `${res.error.message}${res.error.details?.stderr ? `: ${String(res.error.details.stderr).trim().slice(-400)}` : ''}`;
    return fail('MONITOR_FAILED', `serial monitor on ${port} failed: ${msg}`, { fix: /busy|denied/i.test(msg) ? 'close other programs using the port (IDE serial monitor), then rerun' : 'check the port with: iterx devices', data, exit: EXIT.ENV });
  }
  if (until && !data.matched) {
    return fail('MONITOR_UNTIL_NOT_MATCHED', `no output matching /${a.values.until}/ within ${timeoutMs}ms (${lines.length} line(s) read)`, { fix: `check --baud matches Serial.begin (${baud}), that the firmware prints it, or raise --timeout`, data, exit: EXIT.CHECK });
  }
  data.text = follow ? `-- ${res.reason} after ${res.durationMs}ms` : (lines.slice(-50).join('\n') || `(no output in ${res.durationMs}ms)`);
  return ok(data);
}
