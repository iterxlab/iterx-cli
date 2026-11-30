/**
 * [INPUT]: 依赖 community/snapshot 的快照格式、核心文件、文本类型与上限常量，node:fs 落盘。
 * [OUTPUT]: 对外提供 parseSnapshot（校验社区 iterx-project-v1 快照字节）与 materializeProject（把校验过的快照写成新的本地工程并记下直接来源版本）。
 * [POS]: community 模块的导入边界，与桌面端 community-version-import.ts 同一规则：路径安全、核心文件、新工程 id、docs/community-source.json 来源记录；
 *   先写进同级临时目录再改名，失败不留半成品。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, rename, rm, readdir } from 'node:fs/promises';
import { dirname, join, basename } from 'node:path';
import { SNAPSHOT_FORMAT, REQUIRED_FILES, MAX_FILES, MAX_BYTES, MAX_LABEL, TEXT_FILE, SOURCE_FILE, SOURCE_FORMAT } from './snapshot.mjs';

/** 校验快照字节；任何不安全路径、重复、缺核心文件都整体拒收（不做静默裁剪）。 @returns {{path:string,content:string}[]} */
export function parseSnapshot(bytes) {
  if (bytes.length > MAX_BYTES) throw new Error(`project file is larger than ${MAX_LABEL}`);
  let snap;
  try { snap = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new Error('project file is not valid UTF-8 JSON'); }
  if (!snap || typeof snap !== 'object' || Array.isArray(snap) || snap.format !== SNAPSHOT_FORMAT || !Array.isArray(snap.files) || snap.files.length > MAX_FILES)
    throw new Error(`project file is not a ${SNAPSHOT_FORMAT} snapshot (or has more than ${MAX_FILES} files)`);
  const seen = new Set();
  for (const f of snap.files) {
    const { path, content } = f ?? {};
    if (typeof path !== 'string' || typeof content !== 'string' || path.length > 240 || path.startsWith('/') || path.includes('\\')
      || path.split('/').some((part) => !part || part === '.' || part === '..' || part.startsWith('.')) || !TEXT_FILE.test(path) || seen.has(path))
      throw new Error(`project contains an unsafe or duplicate path: ${String(path).slice(0, 80)}`);
    seen.add(path);
  }
  const missing = REQUIRED_FILES.filter((p) => !seen.has(p));
  if (missing.length) throw new Error(`project lacks core files: ${missing.join(', ')}`);
  return snap.files;
}

/** 与桌面端 communitySourceRecord 同格式。 */
export const sourceRecord = (versionId) => `${JSON.stringify({ format: SOURCE_FORMAT, versionId }, null, 2)}\n`;

/**
 * 写成新的本地工程：iterx.json 换新 id（新谱系，再发布不会并回原作品）、新创建时间，并记下直接来源版本。
 * 目录须不存在或为空；先写临时目录再改名。
 * @param {{path:string,content:string}[]} files @param {string} dest @param {{versionId:string, name?:string}} meta
 */
export async function materializeProject(files, dest, { versionId, name }) {
  const manifestFile = files.find((f) => f.path === 'iterx.json');
  let manifest;
  try { manifest = JSON.parse(manifestFile.content); } catch { throw new Error('iterx.json in the project is not valid JSON'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('iterx.json in the project is not an object');
  const now = Date.now();
  const next = { ...manifest, id: randomUUID(), ...(name ? { name } : {}), createdAt: now, updatedAt: now };
  const tmp = join(dirname(dest), `.${basename(dest)}.pulling-${randomUUID().slice(0, 8)}`);
  try {
    await mkdir(tmp, { recursive: true });
    for (const f of files) {
      const content = f.path === 'iterx.json' ? `${JSON.stringify(next, null, 2)}\n` : f.content;
      const abs = join(tmp, f.path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content, { flag: 'wx' });
    }
    await mkdir(join(tmp, 'docs'), { recursive: true });
    await writeFile(join(tmp, SOURCE_FILE), sourceRecord(versionId));
    if ((await readdir(dest).catch(() => null))?.length === 0) await rm(dest, { recursive: true });
    await rename(tmp, dest);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true });
    throw e;
  }
  return { manifest: next };
}
