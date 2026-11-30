/**
 * commands/bridge：`iterx bridge status` —— 报告桌面端桥接是否在线（连接文件、pid、ping 延迟）。
 * 不在线时返回 ok=false + 退出码 3 + fix（启动桌面端）。
 */
import { discover } from '../bridge/client.mjs';
import { parse, usage } from '../bridge/args.mjs';

export const command = {
  name: 'bridge',
  summary: 'Desktop bridge status (is the IterxAI desktop app reachable?)',
  usage: 'iterx bridge status [--json]',
  subcommands: ['status'],
};

export async function run(ctx) {
  const { positionals } = parse(ctx.argv, {});
  const sub = positionals[0] ?? 'status';
  if (sub !== 'status') return usage(`unknown bridge subcommand: ${sub}`, command.usage);
  const res = await discover({ env: ctx.env });
  if (!res.ok) return res;
  const d = res.data;
  return { ...res, data: { online: true, ...d, text: `desktop bridge online: 127.0.0.1:${d.port} pid=${d.pid ?? '?'} app=${d.appVersion ?? '?'} (${d.latencyMs}ms)` } };
}
