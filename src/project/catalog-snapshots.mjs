/**
 * [INPUT]: 依赖 node:fs 与 cli-core 生成包的项目快照读取规则（createProjectCatalogReader / readProjectComponentSnapshotFiles / indexProjectCatalogSnapshots，桌面 shared catalog/project-snapshots）。
 * [OUTPUT]: projectSnapshotFileSystem(root)（shared ProjectSnapshotFileSystem 的 node:fs 端口：项目相对正斜杠路径、lstat 不跟随链接）、
 *           readProjectComponentSnapshots(root)、loadProjectCatalogIndex(root)（同步层使用的采用快照索引与容错错误）与 projectCatalogReader(root) → {getPart(id)}（只读项目采用快照、不回退元件库）。
 * [POS]: project 的采用快照读取边界，只做 IO：遍历顺序、符号链接/非普通文件拒绝、大小上限、身份索引与记录合同全在 shared，
 *        与桌面运行服务注入的 ProjectCatalogReader(projectPath, {getPart: null}) 同一视图；仿真运行网表组装与 sync 依赖推导经它补回采用事实。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PROJECT_CATALOG_SNAPSHOT_INVALID,
  createProjectCatalogReader,
  indexProjectCatalogSnapshots,
  readProjectComponentSnapshotFiles,
} from '../generated/cli-core.generated.js';

const missing = (e) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR';
const entryType = (entry) => (entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other');

/** shared ProjectSnapshotFileSystem 的 node:fs 实现（rel 为项目相对正斜杠路径）。 */
export function projectSnapshotFileSystem(root) {
  const abs = (rel) => path.join(root, ...rel.split('/'));
  return {
    async readDir(rel) {
      try { return (await readdir(abs(rel), { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entryType(entry) })); } catch (e) { if (missing(e)) return null; throw e; }
    },
    async openFile(rel) {
      let st;
      try { st = await lstat(abs(rel)); } catch (e) { if (missing(e)) return null; throw e; }
      return {
        regular: st.isFile(),
        size: st.size,
        read: async () => { try { return await readFile(abs(rel), 'utf8'); } catch (e) { if (missing(e)) return null; throw e; } },
      };
    },
  };
}

/** 读出全部采用快照（{path, value}，path 为项目相对正斜杠路径）。 */
export const readProjectComponentSnapshots = (root) => readProjectComponentSnapshotFiles(projectSnapshotFileSystem(root));

/** 项目优先、不回退元件库的目录读取器；记录按桌面目录合同解析（不合法的快照抛错，与桌面一致）。 */
export const projectCatalogReader = (root) => createProjectCatalogReader(projectSnapshotFileSystem(root));

/** 同步期读取并索引 选型/ 采用快照；快照不合法时返回 error 而不中断 loadProject。 */
export async function loadProjectCatalogIndex(root) {
  try {
    const snapshots = await readProjectComponentSnapshots(root);
    return { index: indexProjectCatalogSnapshots(snapshots), error: null };
  } catch (e) {
    return { index: new Map(), error: { code: e.code ?? PROJECT_CATALOG_SNAPSHOT_INVALID, message: e.message } };
  }
}
