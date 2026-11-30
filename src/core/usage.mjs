/**
 * [INPUT]: 依赖各命令模块导出的 command（name / usage / subcommands）；无其他依赖。
 * [OUTPUT]: 对外提供 subOf(command, argv)（argv 里的被调用子命令）、declaredSubcommands(command)（从 usage 文本读出子命令）、usageFor(command, sub)（只含被调用子命令的用法行）、
 *           scopeUsageEnvelope(envelope, command, argv)（把 USAGE 信封里指错命令的 fix 改成被调用子命令的用法）。
 * [POS]: core 的 USAGE 提示唯一来源：用法文本只写在 command.usage 一处，子命令用法由它切出，不再在各命令里各写一份字符串；
 *        分发器与 MCP 在返回 USAGE 信封前统一过 scopeUsageEnvelope，保证 error.fix 永远指向被调用的命令（外部 agent 会逐字执行 fix）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

/** 一行里可并列多条用法（`iterx tool list | iterx tool run <name> ...`）。 */
const segmentsOf = (usage) => String(usage ?? '').split('\n').flatMap((line) => line.split(/\s\|\s(?=iterx )/)).map((s) => s.trim());

/** 用法段的子命令词：`iterx work show|edit|delete` → [show, edit, delete]；`iterx parts <x>` / `[opt]` → []。 */
function wordsOf(segment, name) {
  const m = segment.match(new RegExp(`^iterx ${name}\\s+([a-z][\\w-]*(?:\\|[a-z][\\w-]*)*)(?=\\s|$)`));
  return m ? m[1].split('|') : [];
}

/** command.usage 里出现的子命令（与 command.subcommands 必须一致，测试把关）。 */
export function declaredSubcommands(command) {
  const words = segmentsOf(command.usage).flatMap((s) => wordsOf(s, command.name));
  return [...new Set(words)].filter((w) => !/^(?:overview)$/.test(w) || (command.subcommands ?? []).includes(w));
}

/** 被调用子命令的用法行（去掉行尾说明）；没有子命令或没匹配到时返回整段用法原文（仍然点名命令本身）。 */
export function usageFor(command, sub) {
  // 行尾的 `   (说明文字)` 是给人看的注释，不放进要被逐字执行的 fix。
  const all = segmentsOf(command.usage).filter((s) => s.startsWith(`iterx ${command.name}`)).map((s) => s.replace(/\s{2,}\(.*$/, ''));
  const own = sub ? all.filter((s) => wordsOf(s, command.name).includes(sub)) : [];
  return own.length ? own.join('\n') : String(command.usage); // 没有子命令或没匹配到：整段用法原文
}

/** argv 里第一个属于 command.subcommands 的词（子命令总在最前，flag 值碰巧同名不会抢在它前面）。 */
export const subOf = (command, argv) => (argv ?? []).find((t) => !t.startsWith('-') && (command.subcommands ?? []).includes(t)) ?? null;

/**
 * fix 指错命令的形态：缺失、`<command>` 占位符、整段用法 dump、点名了同命令的兄弟子命令却没点名被调用的那个，
 * 以及只有 flag 提示（`--cwd <value>`）而没有命令。其余 fix 是各点位写的具体指引（含指向别的命令的合法跳转），原样保留。
 */
function misdirected(fix, command, sub) {
  if (typeof fix !== 'string' || !fix.trim()) return true;
  if (/<command>/.test(fix) || fix.trimStart().startsWith('-')) return true;
  if (!sub) return false;
  if (fix.trim() === String(command.usage).trim() && usageFor(command, sub) !== fix.trim()) return true; // 整段用法 dump：agent 分不清哪行是自己的
  const named = (s) => new RegExp(`iterx ${command.name}\\s+(?:[\\w-]+\\|)*${s}\\b`).test(fix);
  return !named(sub) && (command.subcommands ?? []).some(named);
}

/** USAGE 信封的 fix 校正；其他错误码、其他形态原样返回。 */
export function scopeUsageEnvelope(envelope, command, argv) {
  if (envelope?.error?.code !== 'USAGE' || !command) return envelope;
  const sub = subOf(command, argv);
  if (!misdirected(envelope.error.fix, command, sub)) return envelope;
  return { ...envelope, error: { ...envelope.error, fix: usageFor(command, sub) } };
}
