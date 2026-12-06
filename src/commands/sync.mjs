/**
 * [INPUT]: 依赖 project/load 的项目根定位/读取与锁失败信封、按需懒加载的 project/migrate（锁内接线 v2 迁移）、project/sync（派生字段规划与写回）与 cli-core（--dry-run 待迁移预检）、core/output。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx sync [--dry-run]`。
 * [POS]: commands 的派生字段同步入口：项目写锁内先迁移旧接线格式（迁移 warning 并入回执），再重算桌面端事务拥有的派生字段（netlist selectionDigest、
 *        端点 id、iterx.json firmware）；--dry-run 不取锁不写，只报告将要做的迁移与同步。非 dry-run 仅先定位项目根，避免锁外重复全量读盘。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { ok, fail, EXIT } from '../core/output.mjs';
import { findProjectRoot, loadProject, projectLockedFailure } from '../project/load.mjs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const command = {
  name: 'sync',
  summary: 'Recompute derived fields (netlist selectionDigest, manifest firmware)',
  usage: 'iterx sync [--dry-run] [--json]',
};

export async function run(ctx) {
  const dryRun = ctx.argv.includes('--dry-run') || Boolean(ctx.flags['dry-run']);
  if (dryRun) {
    const found = await loadProject(ctx.cwd);
    if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json in ${ctx.cwd} or its parents`, { fix: 'cd into an IterxAI project, pass --cwd <dir>, or run `iterx create <dir>`', exit: EXIT.USAGE });
    const { planSync } = await import('../project/sync.mjs');
    return report(found, await withPendingMigration(found.root, planSync(found)), true);
  }
  const root = await findProjectRoot(ctx.cwd);
  if (!root) return fail('PROJECT_NOT_FOUND', `no iterx.json in ${ctx.cwd} or its parents`, { fix: 'cd into an IterxAI project, pass --cwd <dir>, or run `iterx create <dir>`', exit: EXIT.USAGE });
  // 读-算-写整体在项目写锁内（锁内先迁移旧接线格式）：并发的 build/sync 不会基于旧内容覆盖彼此的写入
  const [{ withMigratedProject, withMigrationWarnings }, { planSync, applySync }] = await Promise.all([
    import('../project/migrate.mjs'),
    import('../project/sync.mjs'),
  ]);
  try {
    return await withMigratedProject(root, async (migration) => {
      const project = await loadProject(root);
      const plan = planSync(project);
      await applySync(plan);
      return withMigrationWarnings(report(project, plan, false), migration);
    });
  } catch (e) {
    const locked = projectLockedFailure(e, root);
    if (locked) return fail(locked.code, locked.message, { fix: locked.fix, exit: EXIT.ENV });
    return withMigrationWarnings(fail('SYNC_WRITE_FAILED', e.message, { fix: 'check file permissions (or close the desktop app holding the project lock) and rerun `iterx sync`' }), e?.migration);
  }
}

/** --dry-run：只计算 shared 迁移会改写哪些文件（不写），列在 changes 最前。 */
async function withPendingMigration(root, plan) {
  const { migrateProjectWiringV2 } = await import('../generated/cli-core.generated.js');
  const read = async (rel) => readFile(join(root, ...rel.split('/')), 'utf8').catch((e) => { if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null; throw e; });
  const pending = await migrateProjectWiringV2(read);
  const changes = pending.migrated.map((file) => ({ file, path: '(wiring v2 migration)', from: 'legacy wiring', to: 'board/netlist.json is the only wiring truth' }));
  return { ...plan, changes: [...changes, ...plan.changes] };
}

function report(project, plan, dryRun) {
  const lines = [plan.changes.length ? `${dryRun ? 'would update' : 'updated'} ${plan.changes.length} field(s):` : 'already in sync'];
  for (const c of plan.changes) lines.push(`  ${c.file} ${c.path}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`);
  return ok({ root: project.root, dryRun, changes: plan.changes, written: dryRun ? [] : [...new Set(plan.writes.map((w) => w.file))], text: lines.join('\n') }, plan.skipped);
}
