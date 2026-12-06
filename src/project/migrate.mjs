/**
 * [INPUT]: 按需懒加载 cli-core 的 migrateProjectWiringV2 / WIRING_V2_MIGRATION_DIR / WIRING_V2_UNRESOLVED_SIGNALS_PATH（设计二唯一兼容层，桌面 project open 与运行时同一函数）、
 *          ./load.mjs 的项目写锁与 core/fsx 的原子写。
 * [OUTPUT]: migrateProjectWiring(root) → {migrated, written, warnings}（先做只读 v2 洁净预检，现代项目零变更直接返回、免加载 2 MB cli-core.generated.js；需要迁移时才懒加载 shared 升级并原子写出全部 changes）、
 *           hasPendingWiringV2Migration(root)（供 sync --dry-run 复用的预检/待迁移清单）、
 *           withMigratedProject(root, fn)（项目写锁内先迁移再执行 fn(migration)；fn 抛错时错误带 .migration，迁移已落盘的告知不丢）、withMigrationWarnings(envelope, migration)。
 * [POS]: project 的接线 v2 迁移入口：CLI 每个本地写命令（sync、parts add/remove、netlist connect/disconnect、build、sim run）在写锁内、读写项目文件之前，
 *        以及 pull 落盘之后，都只经这里调用 shared 同一函数；CLI 不做任何自有换算。constraints version:2 为标记，二次运行零变更。
 *        迁移无法换算的信号/布线与协议引脚建议、网表读不了而不能迁移（blocked）都转成带 fix 的 warning，不中断命令。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomic } from '../core/fsx.mjs';
import { withProjectLock } from './load.mjs';

const abs = (root, rel) => join(root, ...rel.split('/'));

const WIRING_V2_PATHS = Object.freeze({
  selection: 'docs/01-selection.json',
  netlist: 'board/netlist.json',
  constraints: 'design/constraints.json',
  board: 'board/board.json',
  intent: 'board/intent.json',
  structure: 'design/structure/assembly.json',
  structurePrevious: 'design/structure-previous/assembly.json',
});
const WIRING_V2_PATH_LIST = Object.values(WIRING_V2_PATHS);
const LEGACY_PROTOCOL_KEYS = ['pin_assignments', 'chip_select_pin', 'interrupt_pin', 'reset_pin'];
const LEGACY_CONSTRAINT_KEYS = ['simulationVerification', 'simulationTests', 'simulationNetwork', 'digitalInputs', 'digitalOutputs'];
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function isBoardClean(b) {
  if (!isPlainObj(b)) return true;
  if (isPlainObj(b.intent) && 'connections' in b.intent) return false;
  if (isPlainObj(b.designConstraints)) {
    if (b.designConstraints.version !== 2) return false;
    for (let i = 0; i < LEGACY_CONSTRAINT_KEYS.length; i++) {
      if (LEGACY_CONSTRAINT_KEYS[i] in b.designConstraints) return false;
    }
  }
  if (b.networkDesign) return false;
  return true;
}

function isSelectionClean(sel) {
  if (!isPlainObj(sel)) return true;
  if ('connections' in sel) return false;
  if (Array.isArray(sel.items)) {
    for (let i = 0; i < sel.items.length; i++) {
      const pc = isPlainObj(sel.items[i]) ? sel.items[i].protocol_config : null;
      if (!isPlainObj(pc)) continue;
      for (let j = 0; j < LEGACY_PROTOCOL_KEYS.length; j++) {
        if (LEGACY_PROTOCOL_KEYS[j] in pc) return false;
      }
    }
  }
  return true;
}

function isNetlistClean(nl) {
  if (!isPlainObj(nl)) return true;
  if (Array.isArray(nl.components)) {
    for (let i = 0; i < nl.components.length; i++) {
      const c = nl.components[i];
      if (isPlainObj(c) && ('part_model' in c || 'part_pins' in c)) return false;
    }
  }
  return true;
}

function isStructureClean(st) {
  if (!isPlainObj(st)) return true;
  return isPlainObj(st.carrier) && isPlainObj(st.carrier.board) ? isBoardClean(st.carrier.board) : true;
}

/** 项目相对正斜杠路径 → 文本；不存在为 null（其它读错误照常抛出，不当作空文件）。 */
async function readProjectRel(root, rel) {
  try { return await readFile(abs(root, rel), 'utf8'); } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null;
    throw e;
  }
}

/**
 * 并行读取 7 份迁移目标文件并做保守的只读 v2 洁净判定：
 * 若全部文件缺失或严格满足 v2 洁净条件（无旧字段、无 board.networkDesign、无 JSON 损坏），
 * 可数学保证 shared migrateProjectWiringV2 零变更，免去加载 2 MB cli-core.generated.js。
 */
async function probeWiringV2(root) {
  const rawList = await Promise.all(WIRING_V2_PATH_LIST.map((rel) => readProjectRel(root, rel)));
  const texts = new Map();
  let parseFailed = false;
  const parsed = {};
  const keys = Object.keys(WIRING_V2_PATHS);
  for (let i = 0; i < keys.length; i++) {
    const rel = WIRING_V2_PATH_LIST[i];
    const txt = rawList[i];
    texts.set(rel, txt);
    if (txt === null) {
      parsed[keys[i]] = null;
    } else {
      try { parsed[keys[i]] = JSON.parse(txt); } catch { parseFailed = true; parsed[keys[i]] = null; }
    }
  }
  const clean = !parseFailed
    && (!isPlainObj(parsed.constraints) || parsed.constraints.version === 2)
    && isSelectionClean(parsed.selection)
    && isNetlistClean(parsed.netlist)
    && isBoardClean(parsed.board)
    && (!isPlainObj(parsed.intent) || !('connections' in parsed.intent))
    && isStructureClean(parsed.structure)
    && isStructureClean(parsed.structurePrevious);
  const reader = (rel) => (texts.has(rel) ? Promise.resolve(texts.get(rel)) : readProjectRel(root, rel));
  return { clean, reader };
}

/** 供 --dry-run 查询待迁移文件列表：已洁净直接返回空数组，免加载 cli-core.generated.js。 */
export async function pendingWiringV2Files(root) {
  const { clean, reader } = await probeWiringV2(root);
  if (clean) return [];
  const { migrateProjectWiringV2 } = await import('../generated/cli-core.generated.js');
  const pending = await migrateProjectWiringV2(reader);
  return pending.migrated;
}

/**
 * 迁移一次并写出全部变更（备份、升级后的项目文件、未解析清单，顺序即 shared 给出的顺序：每个文件先写备份再写新内容）。
 * 调用方必须持项目写锁（或目录尚未对外可见，如 pull 刚落盘的新工程）。
 * @param {string} root
 * @returns {Promise<{migrated:string[], written:string[], warnings:Array<{code:string,message:string,fix?:string}>}>}
 */
export async function migrateProjectWiring(root) {
  const { clean, reader } = await probeWiringV2(root);
  if (clean) return { migrated: [], written: [], warnings: [] };
  const { migrateProjectWiringV2, WIRING_V2_MIGRATION_DIR, WIRING_V2_UNRESOLVED_SIGNALS_PATH } = await import('../generated/cli-core.generated.js');
  const result = await migrateProjectWiringV2(reader);
  for (const change of result.changes) writeAtomic(abs(root, change.path), change.content);
  return {
    migrated: result.migrated,
    written: result.changes.map((c) => c.path),
    warnings: migrationWarnings(result, WIRING_V2_MIGRATION_DIR, WIRING_V2_UNRESOLVED_SIGNALS_PATH),
  };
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
function migrationWarnings({ migrated, repairs, blocked }, migrationDir, unresolvedSignalsPath) {
  const out = [];
  if (blocked) out.push({ code: 'WIRING_V2_MIGRATION_BLOCKED', message: blocked, fix: 'fix board/netlist.json (it must parse as a netlist), then rerun this command; nothing was migrated' });
  if (migrated.length) {
    out.push({
      code: 'PROJECT_WIRING_MIGRATED',
      message: `project upgraded to wiring v2 (board/netlist.json is the only wiring truth): rewrote ${migrated.join(', ')}; originals kept under ${migrationDir}/. Earlier build/simulation/verification evidence no longer matches and must be produced again`,
      fix: 'rerun iterx build / iterx sim run / iterx verify for the project',
    });
  }
  if (repairs.signals.length) {
    out.push({
      code: 'DESIGN_PIN_SIGNAL_DROPPED_BY_MIGRATION',
      message: `design/constraints.json signal(s) could not be converted and were removed: ${repairs.signals.map((s) => `${s.id || '(no id)'} (${s.reason})`).join('; ')}`,
      fix: `re-declare each signal with the same id in design/constraints.json pinAssignment.signals as {id, net:{componentRef, partPinId} (a bound non-controller pin of its net), controllerRef, function, ...}; the originals are in ${unresolvedSignalsPath}. Verification fails until then`,
    });
  }
  if (repairs.routing.length) {
    out.push({
      code: 'WIRING_V2_ROUTING_DROPPED',
      message: `design/constraints.json routing rule(s) could not be converted and were removed: ${repairs.routing.map((r) => `${r.networkId ?? '(no networkId)'} (${r.reason})`).join('; ')}`,
      fix: `re-add them as routing[] {net:{componentRef, partPinId} (a bound pin of the net), ...}; the originals are in ${unresolvedSignalsPath}`,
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
