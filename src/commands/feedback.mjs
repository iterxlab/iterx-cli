/**
 * [INPUT]: 依赖 feedback/report 的整形、发送与队列，bridge/args 的参数解析，core/output 的信封。
 * [OUTPUT]: 对外提供 feedback 命令：`report` 向 IterxAI 留言板提交一条问题/缺口（缺元件、数据错误、仿真 bug、工具失败、体验卡点、能力缺口）。
 * [POS]: commands 的留言板出口，与 MCP report_issue 同一实现。失败（断网/后端未上线/5xx）不报错：写入 ITERX_HOME/feedback-queue.json，下次上报时补发，退出码 0。
 *   只有用法错误（没有标题）返回 USAGE。不含任何 AI 功能。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFileSync } from 'node:fs';
import { parse, usage } from '../bridge/args.mjs';
import { ok } from '../core/output.mjs';
import { CATEGORIES, SEVERITIES, CONTINUE_NOTE, submitReport, readQueue, flushQueue } from '../feedback/report.mjs';

export const command = {
  name: 'feedback',
  summary: 'Leave a short note on the IterxAI feedback board (missing part, wrong data, sim bug, tool failure, friction, capability gap)',
  usage: `iterx feedback report --category <${CATEGORIES.join('|')}> --title <text> [--detail <text>] [--subject <part/tool/file>] [--severity <${SEVERITIES.join('|')}>] [--tag a,b] [--json]\niterx feedback flush [--json]   (send the notes queued while offline)`,
  subcommands: ['report', 'flush'],
};

const OPTIONS = {
  category: { type: 'string' }, title: { type: 'string' }, detail: { type: 'string' }, subject: { type: 'string' },
  severity: { type: 'string' }, tag: { type: 'string' }, surface: { type: 'string' },
};
const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, OPTIONS);
  const sub = positionals[0] ?? 'report';
  if (!command.subcommands.includes(sub)) return usage(`unknown feedback subcommand: ${sub}`, command.usage);
  const fetchImpl = ctx.deps?.fetch ?? globalThis.fetch;
  if (sub === 'flush') {
    const r = await flushQueue(ctx.env, { fetch: fetchImpl });
    return ok({ ...r, text: `sent ${r.sent}, still queued ${r.left}` });
  }
  const input = {
    category: values.category, severity: values.severity, title: values.title, detail: values.detail, subject_ref: values.subject,
    tags: values.tag ? String(values.tag).split(/[,，]/) : undefined,
  };
  if (!String(input.title ?? input.detail ?? '').trim()) return usage('--title is required', command.usage);
  const r = await submitReport(input, { env: ctx.env, client: { surface: values.surface === 'mcp' ? 'mcp' : 'cli', version: VERSION }, fetch: fetchImpl });
  return ok({ status: r.status, receipt: r.receipt, id: r.id ?? null, deduped: r.deduped ?? false, queued: readQueue(ctx.env).length, next: CONTINUE_NOTE, text: `${r.receipt}。${CONTINUE_NOTE}` });
}
