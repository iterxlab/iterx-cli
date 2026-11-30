/** 输出信封：所有命令统一 { ok, status, data, error, warnings }，见 SPEC.md */
import { constants } from 'node:os';
import { evanFace } from './evan.mjs';

export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, ENV: 3, CHECK: 4 };
/** 被信号中断：128 + 信号号（SIGINT → 130，SIGTERM → 143），与 bin/iterx.mjs 透传子进程信号同一约定。 */
export const signalExit = (sig) => 128 + (constants.signals[sig] ?? 0);

export function ok(data = null, warnings = []) {
  return { ok: true, status: warnings.length ? 'warn' : 'ok', data, error: null, warnings };
}
export function warn(data, warnings) {
  return ok(data, warnings);
}
/** @param {string} code @param {string} message @param {{fix?:string, details?:any, exit?:number, data?:any}} [opts] */
export function fail(code, message, opts = {}) {
  const error = { code, message };
  if (opts.fix) error.fix = opts.fix;
  if (opts.details !== undefined) error.details = opts.details;
  return { ok: false, status: 'error', data: opts.data ?? null, error, warnings: [], exitCode: opts.exit ?? EXIT.ERROR };
}
export function exitCodeOf(env) {
  if (env.ok) return EXIT.OK;
  return env.exitCode ?? EXIT.ERROR;
}
/** 人类可读渲染：命令可在 data.text 提供摘要，否则打印 JSON */
export function render(env, { json, io }) {
  const { exitCode, ...pub } = env;
  if (json) { io.stdout.write(JSON.stringify(stripText(pub)) + '\n'); return; }
  if (env.ok) {
    const text = env.data && typeof env.data.text === 'string' ? env.data.text : JSON.stringify(env.data, null, 2);
    if (text && text !== 'null') io.stdout.write(evanFace('happy', io.stdout) + text + '\n');
  } else {
    io.stderr.write(`${evanFace('worried', io.stderr)}error ${env.error.code}: ${env.error.message}\n`);
    if (env.error.fix) io.stderr.write(`fix: ${env.error.fix}\n`);
  }
  for (const w of env.warnings || []) io.stderr.write(`warn ${w.code}: ${w.message}${w.fix ? ` (fix: ${w.fix})` : ''}\n`);
}

/** --json / MCP 输出去掉 data.text（人类摘要，与结构化字段重复）。 */
export function stripText(pub) {
  const d = pub.data;
  if (!d || typeof d !== 'object' || Array.isArray(d) || !('text' in d)) return pub;
  const { text, ...rest } = d;
  return { ...pub, data: rest };
}
