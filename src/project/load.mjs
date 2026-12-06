/**
 * [INPUT]: 依赖 node:fs、../core/fsx.mjs 的原子写与跨进程锁、./sources.mjs 的固件源码摘要；仅在 includeSnapshots=true 时按需懒加载 ./catalog-snapshots.mjs；
 *          静态镜像 cli-core 的 5 个项目锁与约束路径常量（由 test/usage-hints.test.mjs 守卫一致性），避免 findProjectRoot 等轻量路径加载 2 MB cli-core。
 * [OUTPUT]: 对外提供 PROJECT_FILES、MAIN_INO_SECTION_MARKERS、PROJECT_LOAD_CONSTANTS、findProjectRoot、readProjectFile、loadProject（含 选型/ 采用快照索引）、
 *           sourceSha256、projectBoardId、receiptFreshness、writeJsonAtomic、withProjectLock 与 projectLockedFailure。
 * [POS]: project 的基础 IO 与锁边界：向上定位 iterx.json 并容错读取全部项目核心文件，供 sync/status/adopt/connect/toolchain 等模块共用；
 *        本地写命令经 ./migrate.mjs 的 withMigratedProject 取锁（锁内先做接线 v2 迁移）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFile, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { writeAtomic, withLock } from '../core/fsx.mjs';
import { dirname, join, resolve, parse as parsePath } from 'node:path';
import { firmwareSourceDigest, compareReceiptSources, collectCompanionSources } from './sources.mjs';

export const PROJECT_LOAD_CONSTANTS = Object.freeze({
  DESIGN_CONSTRAINTS_PATH: 'design/constraints.json',
  PROJECT_FILE_LOCK_PATH: '.iterx/project.lock',
  PROJECT_FILE_LOCK_POLL_MS: 200,
  PROJECT_FILE_LOCK_STALE_MS: 3600000,
  PROJECT_FILE_LOCK_WAIT_MS: 1200000,
});
const {
  DESIGN_CONSTRAINTS_PATH,
  PROJECT_FILE_LOCK_PATH,
  PROJECT_FILE_LOCK_POLL_MS,
  PROJECT_FILE_LOCK_STALE_MS,
  PROJECT_FILE_LOCK_WAIT_MS,
} = PROJECT_LOAD_CONSTANTS;

export const PROJECT_FILES = Object.freeze({
  manifest: 'iterx.json',
  selection: 'docs/01-selection.json',
  netlist: 'board/netlist.json',
  firmware: 'src/main.ino',
  receipt: 'build/receipt.json',
});

export const MAIN_INO_SECTION_MARKERS = Object.freeze({
  includes: '// ===== INCLUDES =====',
  defines: '// ===== DEFINES =====',
  globals: '// ===== GLOBALS =====',
  declarations: '// ===== DECLARATIONS =====',
  setup: '// ===== SETUP =====',
  loop: '// ===== LOOP =====',
  functions: '// ===== FUNCTIONS =====',
});

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

/** 从 start 向上找含 iterx.json 的目录；找不到返回 null */
export async function findProjectRoot(start) {
  let dir = resolve(start);
  const { root } = parsePath(dir);
  for (;;) {
    if (await exists(join(dir, PROJECT_FILES.manifest))) return dir;
    if (dir === root) return null;
    dir = dirname(dir);
  }
}

/** @typedef {{path:string, abs:string, exists:boolean, raw:string|null, data:any, error:string|null}} ProjectFile */

/** @returns {Promise<ProjectFile>} */
export async function readProjectFile(root, rel, { json = true } = {}) {
  const abs = join(root, rel);
  const f = { path: rel, abs, exists: false, raw: null, data: null, error: null };
  try {
    f.raw = await readFile(abs, 'utf8');
    f.exists = true;
  } catch (e) {
    if (e.code !== 'ENOENT') f.error = e.message;
    return f;
  }
  if (json) {
    try { f.data = JSON.parse(f.raw); } catch (e) { f.error = `JSON parse error: ${e.message}${parseErrorExcerpt(f.raw, e.message)}`; }
  } else f.data = f.raw;
  return f;
}

/**
 * @param {string} cwd
 * @param {{ includeConstraints?: boolean, includeCompanions?: boolean, includeSnapshots?: boolean }} [opts]
 * @returns {Promise<null | { root:string, manifest:ProjectFile, selection:ProjectFile, netlist:ProjectFile, firmware:ProjectFile, receipt:ProjectFile, constraints:ProjectFile }>}
 */
export async function loadProject(cwd, { includeConstraints = true, includeCompanions = true, includeSnapshots = true } = {}) {
  const root = await findProjectRoot(cwd);
  if (!root) return null;
  const emptyConstraints = { path: DESIGN_CONSTRAINTS_PATH, abs: join(root, DESIGN_CONSTRAINTS_PATH), exists: false, raw: null, data: null, error: null };
  const [manifest, selection, netlist, firmware, receipt, constraints, companionSources, catalogSnapshots] = await Promise.all([
    readProjectFile(root, PROJECT_FILES.manifest),
    readProjectFile(root, PROJECT_FILES.selection),
    readProjectFile(root, PROJECT_FILES.netlist),
    readProjectFile(root, PROJECT_FILES.firmware, { json: false }),
    readProjectFile(root, PROJECT_FILES.receipt),
    includeConstraints ? readProjectFile(root, DESIGN_CONSTRAINTS_PATH) : emptyConstraints,
    includeCompanions ? collectCompanionSources(root) : [],
    includeSnapshots ? import('./catalog-snapshots.mjs').then(({ loadProjectCatalogIndex }) => loadProjectCatalogIndex(root)) : new Map(),
  ]);
  return { root, manifest, selection, netlist, firmware, receipt, constraints, companionSources, catalogSnapshots };
}

/**
 * 源码摘要：与桌面端构建回执一致，只绑定 src/main.ino 字节（见 ./sources.mjs）。
 * @returns {Promise<string|null>}
 */
export async function sourceSha256(project) {
  return (await firmwareSourceDigest(project.root)).sha256;
}

/** 当前 manifest 的固件板型 id（兼容旧 manifest 顶层 board 字段） */
export function projectBoardId(project) {
  const m = project?.manifest?.data;
  if (!m || typeof m !== 'object') return null;
  return m.firmware?.boardId || (typeof m.board === 'string' && m.board) || null;
}

/**
 * 构建回执新鲜度。
 * @returns {Promise<{ state:'missing'|'invalid'|'fresh'|'stale', reasons:string[],  receipt:any }>}
 */
export async function receiptFreshness(project) {
  const r = project.receipt;
  if (!r.exists) return { state: 'missing', reasons: ['build/receipt.json not found'], receipt: null };
  if (r.error || !r.data || typeof r.data !== 'object') return { state: 'invalid', reasons: [r.error ?? 'receipt is not an object'], receipt: null };
  const current = await firmwareSourceDigest(project.root);
  const cmp = compareReceiptSources(r.data, current);
  let reasons = cmp.reasons;
  // 过渡：toolchain 尚未切到 sources.mjs 时，旧回执的 sourceSha256 是 iterx.json + src/** 摘要。
  if (!cmp.fresh && current.sourceDigest && r.data.sourceDigest === undefined && await legacyToolchainDigestMatches(project.root, r.data.sourceSha256)) reasons = [];
  const boardId = projectBoardId(project);
  if (boardId && r.data.boardId && r.data.boardId !== boardId) reasons.push(`receipt boardId ${r.data.boardId} != project ${boardId}`);
  return { state: reasons.length ? 'stale' : 'fresh', reasons, receipt: r.data };
}

async function legacyToolchainDigestMatches(root, recorded) {
  if (typeof recorded !== 'string') return false;
  try {
    const tc = await import('../toolchain/project.mjs');
    if (typeof tc.sourceSha256 !== 'function') return false;
    const r = await tc.sourceSha256(root);
    return Array.isArray(r?.files) && r.files.length > 1 && r.sha256 === recorded;
  } catch { return false; }
}

/** 原子写 JSON（2 空格缩进 + 换行，与桌面端一致；core/fsx 唯一临时名 + renameRetry） */
export async function writeJsonAtomic(abs, data) {
  writeAtomic(abs, JSON.stringify(data, null, 2) + '\n');
}

/**
 * 项目写锁 <root>/.iterx/project.lock：桌面端写队列、IterxAI 运行时与 CLI 三方同一把。路径、等待/过期/轮询时长直接取自 cli-core
 * 导出的 shared project-lock 协议（PROJECT_FILE_LOCK_*）；锁文件内容 {pid, at}（另带 token）、持有者已死或超时即过期；建锁（写完再 link）、单快照判定、经守卫复核的释放/回收由 core/fsx 的 withLock 实现。
 * CLI 本地写（build/sync/仿真变体/flash 快照）持有它；经宿主写入（project.mutate、board:generate、sim.scenario、project.verify）时绝不持有，宿主自己取。
 */
export const PROJECT_LOCK = PROJECT_FILE_LOCK_PATH;
export const PROJECT_LOCK_WAIT_MS = PROJECT_FILE_LOCK_WAIT_MS;
export const PROJECT_LOCK_STALE_MS = PROJECT_FILE_LOCK_STALE_MS;

/**
 * 在项目写锁内执行 fn（编译可达 15 min：最长等 20 min，持有者进程已死立即视为过期）。
 * 等不到抛 LOCK_TIMEOUT；调用方用 projectLockedFailure 转成信封。不可重入：fn 内不要再取同一把锁。
 * @template T @param {string} root @param {() => Promise<T>} fn @returns {Promise<T>}
 */
export function withProjectLock(root, fn) {
  // realpath 归一：/tmp 与 /private/tmp 等别名必须落到同一把锁
  let real = root; try { real = realpathSync(root); } catch { /* 不存在时由 withLock 报错 */ }
  return withLock(join(real, PROJECT_LOCK), fn, { waitMs: PROJECT_LOCK_WAIT_MS, staleMs: PROJECT_LOCK_STALE_MS, pollMs: PROJECT_FILE_LOCK_POLL_MS });
}

/** LOCK_TIMEOUT → 带 fix 的信封数据（code/message/fix），其它错误返回 null。 */
export function projectLockedFailure(e, root) {
  if (e?.code !== 'LOCK_TIMEOUT') return null;
  return { code: 'PROJECT_LOCKED', message: `another iterx process${e.holder?.pid ? ` (pid ${e.holder.pid})` : ''} is writing this project (${join(root, PROJECT_LOCK)})`, fix: 'wait for the other iterx build/sync to finish, then rerun; if no iterx process is running, delete the lock file' };
}

/** 解析失败时附上出错位置附近的原文（含不可见字符的转义），让 agent 不用再 od/jq 排查。 */
function parseErrorExcerpt(raw, message) {
  const m = /position (\d+)/.exec(message);
  if (!m || typeof raw !== 'string') return '';
  const at = Number(m[1]);
  return ` | near: ${JSON.stringify(raw.slice(Math.max(0, at - 20), at + 20))}${raw.charCodeAt(0) === 0xFEFF ? ' (file starts with a BOM; remove it)' : ''}`;
}
