/**
 * [INPUT]: 依赖 cli-core 的 migrateProjectWiringV2 / WIRING_V2_MIGRATION_DIR / WIRING_V2_UNRESOLVED_SIGNALS_PATH（设计二唯一兼容层，桌面 project open 与运行时同一函数）、
 *          ./load.mjs 的项目写锁与 core/fsx 的原子写。
 * [OUTPUT]: migrateProjectWiring(root) → {migrated, written, warnings}（升级旧接线格式并原子写出全部 changes）、
 *           withMigratedProject(root, fn)（项目写锁内先迁移再执行 fn(migration)；fn 抛错时错误带 .migration，迁移已落盘的告知不丢）、withMigrationWarnings(envelope, migration)。
 * [POS]: project 的接线 v2 迁移入口：CLI 每个本地写命令（sync、parts add/remove、netlist connect/disconnect、build、sim run）在写锁内、读写项目文件之前，
 *        以及 pull 落盘之后，都只经这里调用 shared 同一函数；CLI 不做任何自有换算。constraints version:2 为标记，二次运行零变更。
 *        迁移无法换算的信号/布线与协议引脚建议、网表读不了而不能迁移（blocked）都转成带 fix 的 warning，不中断命令。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { migrateProjectWiringV2, WIRING_V2_MIGRATION_DIR, WIRING_V2_UNRESOLVED_SIGNALS_PATH } from '../generated/cli-core.generated.js';
import { writeAtomic } from '../core/fsx.mjs';
import { withProjectLock } from './load.mjs';

const abs = (root, rel) => join(root, ...rel.split('/'));

/** 项目相对正斜杠路径 → 文本；不存在为 null（其它读错误照常抛出，不当作空文件）。 */
function projectReader(root) {
  return async (rel) => {
    try { return await readFile(abs(root, rel), 'utf8'); } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null;
      throw e;
    }
  };
}

/**
 * 迁移一次并写出全部变更（备份、升级后的项目文件、未解析清单，顺序即 shared 给出的顺序：每个文件先写备份再写新内容）。
 * 调用方必须持项目写锁（或目录尚未对外可见，如 pull 刚落盘的新工程）。
 * @param {string} root
 * @returns {Promise<{migrated:string[], written:string[], warnings:Array<{code:string,message:string,fix?:string}>}>}
 */
export async function migrateProjectWiring(root) {
  const result = await migrateProjectWiringV2(projectReader(root));
  for (const change of result.changes) writeAtomic(abs(root, change.path), change.content);
  return { migrated: result.migrated, written: result.changes.map((c) => c.path), warnings: migrationWarnings(result) };
}

/** 项目写锁内先迁移、再执行 fn(migration)：本地写命令只经这一处取锁。fn 抛错时把 migration 挂在错误上，调用方的失败信封照样带迁移 warning。 */
export function withMigratedProject(root, fn) {
  return withProjectLock(root, async () => {
    const migration = await migrateProjectWiring(root);
    try { return await fn(migration); } catch (e) {
      if (e && typeof e === 'object') e.migration = migration;
      throw e;
    }
  });
}

/** 把迁移 warning 并入命令信封（成功信封状态随之为 warn；失败信封保留原状态与退出码）。 */
export function withMigrationWarnings(envelope, migration) {
  if (!migration?.warnings.length || !envelope || typeof envelope !== 'object') return envelope;
  const warnings = [...migration.warnings, ...(envelope.warnings ?? [])];
  return { ...envelope, warnings, ...(envelope.ok ? { status: 'warn' } : {}) };
}

const RESOLVED_PROTOCOL_PIN = /preferredPinId = /u;

/** shared 迁移结果 → CLI warning（每类一条，带可执行 fix）。 */
function migrationWarnings({ migrated, repairs, blocked }) {
  const out = [];
  if (blocked) out.push({ code: 'WIRING_V2_MIGRATION_BLOCKED', message: blocked, fix: 'fix board/netlist.json (it must parse as a netlist), then rerun this command; nothing was migrated' });
  if (migrated.length) {
    out.push({
      code: 'PROJECT_WIRING_MIGRATED',
      message: `project upgraded to wiring v2 (board/netlist.json is the only wiring truth): rewrote ${migrated.join(', ')}; originals kept under ${WIRING_V2_MIGRATION_DIR}/. Earlier build/simulation/verification evidence no longer matches and must be produced again`,
      fix: 'rerun iterx build / iterx sim run / iterx verify for the project',
    });
  }
  if (repairs.signals.length) {
    out.push({
      code: 'DESIGN_PIN_SIGNAL_DROPPED_BY_MIGRATION',
      message: `design/constraints.json signal(s) could not be converted and were removed: ${repairs.signals.map((s) => `${s.id || '(no id)'} (${s.reason})`).join('; ')}`,
      fix: `re-declare each signal with the same id in design/constraints.json pinAssignment.signals as {id, net:{componentRef, partPinId} (a bound non-controller pin of its net), controllerRef, function, ...}; the originals are in ${WIRING_V2_UNRESOLVED_SIGNALS_PATH}. Verification fails until then`,
    });
  }
  if (repairs.routing.length) {
    out.push({
      code: 'WIRING_V2_ROUTING_DROPPED',
      message: `design/constraints.json routing rule(s) could not be converted and were removed: ${repairs.routing.map((r) => `${r.networkId ?? '(no networkId)'} (${r.reason})`).join('; ')}`,
      fix: `re-add them as routing[] {net:{componentRef, partPinId} (a bound pin of the net), ...}; the originals are in ${WIRING_V2_UNRESOLVED_SIGNALS_PATH}`,
    });
  }
  const notes = repairs.protocolPins.filter((p) => !RESOLVED_PROTOCOL_PIN.test(p.result));
  if (notes.length) {
    out.push({
      code: 'WIRING_V2_PROTOCOL_PIN_NOT_MIGRATED',
      message: `docs/01-selection.json protocol_config pin hints were removed without becoming a preferredPinId: ${notes.map((p) => `${p.ref}.${p.field}=${p.pin} (${p.result})`).join('; ')}`,
      fix: 'if the pin still matters, set preferredPinId (or fixedPinId) on the matching signal in design/constraints.json pinAssignment.signals',
    });
  }
  return out;
}
