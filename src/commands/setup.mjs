/**
 * [INPUT]: 读取 DSH Web 插件清单，依赖 harness 的项目识别、助手选择、配置生成与写入计划。
 * [OUTPUT]: iterx setup 写入指定助手的项目规则、技能与 MCP 配置。DeepSeek 返回启动命令。
 * [POS]: commands 的项目助手配置入口。保留现有项目数据和用户全局设置。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import { parseScaffoldArgs, parseHarnesses, harnessFiles, writePlan, readManifest, skippedWarnings, summaryText, HARNESSES, DEEPSEEK_START } from './harness.mjs';

export const command = {
  name: 'setup',
  summary: 'Install agent harness files (codex, claude, trae, workbuddy, deepseek)',
  usage: 'iterx setup <codex|claude|trae|workbuddy|deepseek|all>[,...] [--force] [--dry-run] [--json]',
};

// ---- 已安装的组合包会自行注册 iterx，重复插入同名服务会冲突。
function deepseekStart(env) {
  const home = env.HOME || env.USERPROFILE;
  const root = env.DSH_HOME || (home && resolve(home, '.dsh'));
  if (root) {
    try {
      const profile = JSON.parse(readFileSync(resolve(root, 'profiles/web/package.json'), 'utf8'));
      if (profile.dsh?.profile?.bundles?.includes('@iterx/dsh-plugin')) return 'dsh web';
    } catch { /* 未初始化的 Web 配置也能使用项目补丁。 */ }
  }
  return DEEPSEEK_START;
}

export async function run(ctx) {
  const { values, positionals } = parseScaffoldArgs(ctx.argv);
  if (!positionals[0]) return fail('USAGE', 'missing <harness>', { exit: EXIT.USAGE, fix: `iterx setup ${HARNESSES.join(',')}` });
  const h = parseHarnesses(positionals.join(','));
  if (h.bad.length || !h.list.length) {
    return fail('UNKNOWN_HARNESS', `unknown harness: ${h.bad.join(', ')}`, { exit: EXIT.USAGE, fix: `iterx setup ${HARNESSES.join(',')}` });
  }
  const dir = resolve(ctx.cwd);
  const manifest = readManifest(dir);
  const warnings = manifest ? [] : [{ code: 'NO_PROJECT', message: `${dir} has no iterx.json`, fix: 'iterx init' }];
  const vars = {
    NAME: manifest?.name ?? basename(dir), BOARD_ID: manifest?.firmware?.boardId ?? 'unset',
    FQBN: manifest?.firmware?.fqbn ?? 'unset', RECIPE: 'custom', MCU_PART_ID: '',
  };
  const plan = writePlan(dir, harnessFiles(h.list, vars, dir), { force: values.force, dryRun: values['dry-run'] });
  const next = h.list.includes('deepseek') ? [deepseekStart(ctx.env)] : [];
  return ok({ dir, harnesses: h.list, dryRun: Boolean(values['dry-run']), ...plan,
    ...(next.length ? { next } : {}), text: summaryText('setup', dir, plan, next.map((cmd) => `next: ${cmd}`)) },
    [...warnings, ...skippedWarnings(plan.skipped)]);
}
