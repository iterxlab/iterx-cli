/**
 * [INPUT]: 依赖 node:util 的 parseArgs（宽松模式 + tokens），core/output 的 fail/EXIT。
 * [OUTPUT]: 对外提供 parse（命令参数解析，容忍全局 flags）、usage（USAGE 信封）、intFlag（正整数 flag）。
 * [POS]: bridge/login/logout/whoami/open/tool/preview/rules 共用的参数解析器。宽松模式只放过未知 flag，不放过缺值：
 *        字符串选项没给值（`--timeout` 结尾）或下一个参数像 flag（`--poll --no-wait`）→ 抛带 USAGE 信封的错误，
 *        分发器与 MCP 原样返回（退出码 2）。以 "-" 开头的值写成 `--opt=-x`；位置参数可放在 `--` 之后（MCP 投影即如此）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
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
