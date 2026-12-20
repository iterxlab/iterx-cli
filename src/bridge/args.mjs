/**
 * [INPUT]: 依赖 node:stream/consumers 的连续 UTF-8 解码、node:fs/promises 和 node:path 的文件读取、node:util 的 parseArgs（宽松模式 + tokens），core/output 的 fail/EXIT。
 * [OUTPUT]: 对外提供 parse（命令参数解析，容忍全局 flags）、usage（USAGE 信封）、intFlag（正整数 flag）、timeoutFlag（带 ms/s/m 单位的超时）和 readPayload（JSON 对象）。
 * [POS]: bridge/login/logout/whoami/open/tool/preview/rules/project/ui 共用的参数解析器。宽松模式只放过未知 flag，不放过缺值：
 *        字符串选项没给值（`--timeout` 结尾）或下一个参数像 flag（`--poll --no-wait`）→ 抛带 USAGE 信封的错误，
 *        分发器与 MCP 原样返回（退出码 2）。以 "-" 开头的值写成 `--opt=-x`；位置参数可放在 `--` 之后（MCP 投影即如此）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { text as streamText } from 'node:stream/consumers';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fail, EXIT } from '../core/output.mjs';

const GLOBAL = { json: { type: 'boolean' }, cwd: { type: 'string' }, help: { type: 'boolean', short: 'h' }, verbose: { type: 'boolean' } };

/** 带 USAGE 信封的异常：命令里任何位置抛出，cli.mjs / mcp/tools.mjs 取 e.envelope 原样返回。 */
export function usageError(message, fix) {
  return Object.assign(new Error(message), { envelope: usage(message, fix) });
}

/** 字符串选项是否缺值：没有值，或值来自下一个参数且像 flag（与 parseArgs strict 模式同一规则）。 */
const missingValue = (t, options) =>
  t.kind === 'option' && options[t.name]?.type === 'string' && !t.inlineValue && (t.value === undefined || /^-./.test(t.value));

/**
 * @param {string[]} argv
 * @param {Record<string, {type:'string'|'boolean'}>} options
 * @returns {{values:Record<string,any>, positionals:string[]}}
 */
export function parse(argv, options) {
  const all = { ...GLOBAL, ...options };
  const { values, positionals, tokens } = parseArgs({ args: argv, allowPositionals: true, strict: false, tokens: true, options: all });
  const bad = tokens.find((t) => missingValue(t, all));
  if (bad) {
    const got = bad.value === undefined ? 'no value' : `"${bad.value}", which looks like another option`;
    throw usageError(`${bad.rawName} needs a value (got ${got})`, `${bad.rawName} <value>   (a value starting with "-" must be written as ${bad.rawName}=<value>)`);
  }
  return { values, positionals };
}

export function usage(message, usageLine) {
  return fail('USAGE', message, { fix: usageLine, exit: EXIT.USAGE });
}

/** 解析整数毫秒 flag。 */
export function intFlag(v, dflt) {
  if (v === undefined || v === true) return dflt;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : NaN;
}

/** @param {string|undefined|true} v @param {number} dflt */
export function timeoutFlag(v, dflt) {
  if (v === undefined || v === true) return dflt;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(String(v).trim());
  if (!m) return intFlag(v, dflt);
  const n = Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000 })[m[2] ?? 'ms'];
  return n > 0 ? Math.floor(n) : NaN;
}

/**
 * 读 JSON 对象载荷：--args <json>、--args-file <file>、--file <file>（同 --args-file）、--args - / --args-file - / --file -（stdin）。
 * 返回 {payload} 或 {error 信封}；都没给返回 {payload: null}。
 * @param {{cwd:string, stdin?:NodeJS.ReadableStream}} ctx @param {Record<string, any>} values @param {string} example
 */
export async function readPayload(ctx, values, example) {
  const given = ['args', 'args-file', 'file'].filter((k) => values[k] !== undefined);
  if (given.length > 1) return { error: usage(`use only one of --args, --args-file, --file (got ${given.map((k) => `--${k}`).join(', ')})`, example) };
  if (!given.length) return { payload: null };
  const flag = given[0];
  const source = flag === 'args' ? (values.args === '-' ? '-' : undefined) : values[flag];
  let raw = values.args;
  if (source !== undefined) {
    try {
      raw = source === '-' ? await streamText(ctx.stdin || process.stdin) : await readFile(resolve(ctx.cwd, source), 'utf8');
    } catch (e) {
      return { error: usage(`cannot read the JSON payload from ${source === '-' ? 'stdin' : source}: ${e.message}`, example) };
    }
    raw = raw.replace(/^\uFEFF/, '');
  }
  let payload;
  try { payload = JSON.parse(raw); } catch (e) {
    return { error: usage(`${source === undefined ? '--args' : source === '-' ? 'stdin' : `--${flag} ${source}`} is not valid JSON: ${e.message}`, `${example}  # write the JSON to a file (shells on Windows strip quotes from inline --args)`) };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { error: usage('the payload must be a JSON object', example) };
  return { payload };
}
