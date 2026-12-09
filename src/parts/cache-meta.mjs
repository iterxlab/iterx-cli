/**
 * [INPUT]: 依赖 node:fs、node:crypto、node:path、core/config 的 DEFAULT_API_BASE/iterxHome、core/fsx 的 lockHolder；
 *          静态镜像 cli-core 的 CATALOG_V5_PROJECTION_REV（由 test/usage-hints.test.mjs 守卫一致性），零 cli-core 依赖。
 * [OUTPUT]: 对外提供 CATALOG_V5_PROJECTION_REV、apiBase、catalogLane、apiCachePaths、fileStatSig、readSyncStatus、readSidecarHeader、readCacheSummaryFast。
 * [POS]: parts 的轻量云端缓存元数据叶子：供 `iterx parts sync --status`、cloud.mjs 与 doctor.mjs 在不加载 2 MB cli-core 的情况下读取 sidecar 头部摘要与同步锁状态。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { hash as cryptoHash } from 'node:crypto';
import { join } from 'node:path';
import { DEFAULT_API_BASE, iterxHome } from '../core/config.mjs';
import { lockHolder } from '../core/fsx.mjs';

export const CATALOG_V5_PROJECTION_REV = 26;
const PRODUCTION_ORIGIN = 'https://api.iterx.ai';
const LOCK_STALE_MS = 15 * 60 * 1000;

export function apiBase(env) {
  const b = (env.ITERX_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '');
  return /\/api$/.test(b) ? b : `${b}/api`;
}

/** 正式后端（api.iterx.ai）用 product 元件库，其余自定义或本地后端用 dev，与桌面端同一规则。 */
export function catalogLane(env) {
  try { return new URL(apiBase(env)).origin === PRODUCTION_ORIGIN ? 'product' : 'dev'; } catch { return 'dev'; }
}

export function apiCachePaths(env) {
  const base = apiBase(env);
  const h = cryptoHash('sha256', base, 'hex').slice(0, 12);
  const dir = join(iterxHome(env), 'cache');
  return {
    base,
    lane: catalogLane(env),
    cacheFile: join(dir, `parts-v5-${h}.json`),
    searchIndexFile: join(dir, `parts-v5-${h}.search-index.json`),
    searchV8File: join(dir, `parts-v5-${h}.search-index.v8`),
    getIndexFile: join(dir, `parts-v5-${h}.get-index.json`),
    getV8File: join(dir, `parts-v5-${h}.get-index.v8`),
    checkedFile: join(dir, `parts-v5-${h}.checked`),
    lockFile: join(dir, `parts-v5-${h}.lock`),
    popularityFile: join(dir, `parts-v5-${h}.popularity.json`),
  };
}

const STAT_OPT = { throwIfNoEntry: false };

/** 文件存在性、mtimeMs 与 size 签名（缺失或不可读返回 0:0）。 */
export function fileStatSig(filePath) {
  try {
    const s = statSync(filePath, STAT_OPT);
    if (!s) return { exists: false, mtimeMs: 0, size: 0, sig: '0:0' };
    return { exists: true, mtimeMs: s.mtimeMs, size: s.size, sig: `${s.mtimeMs}:${s.size}` };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, sig: '0:0' };
  }
}

/** 是否有进程正在下载元件库（状态展示用，不发请求）。 */
export function readSyncStatus(env) {
  return { running: Boolean(lockHolder(apiCachePaths(env).lockFile, LOCK_STALE_MS)) };
}

/** 仅读 sidecar 前 4 KB 头部元数据（避开解析数 MB parts/rows 数组）；结构不匹配时回落整文件 JSON.parse。 */
export function readSidecarHeader(filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const head = buf.toString('utf8', 0, n);
    for (const marker of [',"parts":[', ',"rows":[', ',"skus":[']) {
      const idx = head.indexOf(marker);
      if (idx > 0) return JSON.parse(`${head.slice(0, idx)}}`);
    }
  } finally {
    closeSync(fd);
  }
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

/**
 * 轻量缓存摘要快路径：优先读 sidecar 4 KB 头部。
 * 返回 `{ hit: true, summary }`（含缓存不存在时 `summary: null`），仅当缓存存在但 sidecar 缺失/过期时返回 `{ hit: false }` 交由调用方回落主缓存。
 */
export function readCacheSummaryFast(env) {
  const p = apiCachePaths(env);
  const cacheStat = fileStatSig(p.cacheFile);
  if (!cacheStat.exists) return { hit: true, summary: null };
  for (const sidecarPath of [p.getIndexFile, p.searchIndexFile]) {
    try {
      const s = readSidecarHeader(sidecarPath);
      if (s && s.base === p.base && s.cacheMtimeMs === cacheStat.mtimeMs && s.cacheSize === cacheStat.size && s.projectionRev === CATALOG_V5_PROJECTION_REV) {
        return {
          hit: true,
          summary: { base: p.base, lane: s.lane ?? p.lane, manifest: s.manifestSha256?.slice(0, 12), parts: s.counts?.parts ?? 0, skus: s.counts?.skus ?? 0, fetchedAt: s.fetchedAt, cacheFile: p.cacheFile },
        };
      }
    } catch { /* 回落下一个或主缓存 */ }
  }
  return { hit: false, summary: null };
}
