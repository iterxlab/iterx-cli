/**
 * [INPUT]: 依赖 commands/verify 的 run（同一参数解析、项目根查找与路由）。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx check` = `iterx verify project`。
 * [POS]: commands 的整项目一致性入口（设计一，已批决定 2）：判定只由 IterxAI 引擎的统一验收给出（目标 project：只跑 consistency、
 *        覆盖全部项目真相文件），CLI 不再有本地规则引擎；桌面端在线走桥接，否则走 IterxAI 运行时，都不可用时退出码 3（RUNTIME_UNAVAILABLE 等）。
 *        结论与退出码同 iterx verify：passed 0，其余 4；报告写入 .iterx/verification/project.json。构建回执新鲜度只在 iterx status 报告。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { usage } from '../bridge/args.mjs';
import { run as verify } from './verify.mjs';

export const command = {
  name: 'check',
  summary: 'Whole-project consistency check by the IterxAI engine (= iterx verify project): every project file from one stable snapshot, all machine-provable cross-file relations',
  usage: 'iterx check [--project <dir>] [--timeout 5m] [--json]   (same as iterx verify project; exit 0 passed, 4 not passed, 3 engine unavailable)',
};

/** 本地规则引擎的旧开关：判定已只由引擎给出，带它们的调用如实拒绝，不悄悄换成别的含义。 */
const REMOVED = ['--local', '--no-parts'];

export async function run(ctx) {
  const removed = ctx.argv.find((a) => REMOVED.includes(a.split('=')[0]));
  if (removed) return usage(`${removed} was removed: iterx check is decided only by the IterxAI engine (iterx verify project)`, command.usage);
  return verify({ ...ctx, argv: ['project', ...ctx.argv] });
}
