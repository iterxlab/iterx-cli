/**
 * [INPUT]: 依赖 ../generated/cli-core.generated.js 的本地制作验证包规则（catalogV5BundleSource、readCatalogV5BundleDir、catalogV5BundleManifestSha256、
 *          catalogV5BundleEtag，桌面 catalog-sync 同一份）、./cloud.mjs 的 primitives/projectBundle/indexOf/readPopularity/apiCachePaths、
 *          ./catalog.mjs 的 cacheDir、core/fsx 的 writeAtomic、node:fs/node:path/node:crypto。
 * [OUTPUT]: 对外提供 catalogBundleSource(env, cwd)（ITERX_CATALOG_V5_BUNDLE → local/remote/disabled，本地目录按 cwd 解析为绝对路径）
 *           与 loadBundleIndex(env, dir, {refresh}) → 与云端同形的索引（rows/records/entries/skuEntries/manifestSha256/counts/etag/cached）。
 * [POS]: parts 的本地制作验证包数据源，语义与优先级同桌面端：环境变量给了目录就读这个已核验的版本目录，不连云端；
 *        remote 或未设走云端；off/none/0/false/URL 关闭云端。清单哈希 + 投影修订（etag）没变时直接用缓存的投影行（同桌面 confirmActive），
 *        变了才整包核验（清单逐文件 sha256、记录、条数）并投影；任何一处不符整包拒收，抛 PARTS_BUNDLE_INVALID，不回退别的来源。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { catalogV5BundleEtag, catalogV5BundleManifestSha256, catalogV5BundleSource, readCatalogV5BundleDir } from '../generated/cli-core.generated.js';
import { apiCachePaths, buildRowLookup, fileStatSig, indexOf, memCacheGet, memCacheSet, primitives, projectBundle, readPopularity, readSearchSidecar, writeSearchSidecar } from './cloud.mjs';
import { cacheDir } from './catalog.mjs';
import { writeAtomic } from '../core/fsx.mjs';

/** 1：缓存投影行本身（与云端缓存同形），键为版本目录绝对路径，etag 不符即重读。 */
const CACHE_VERSION = 1;

function bundleError(code, message, fix) {
  return Object.assign(new Error(message), { code, fix });
}

/**
 * ITERX_CATALOG_V5_BUNDLE 的来源（规则在 shared catalogV5BundleSource，与桌面同一份）；本地目录相对 cwd 解析。
 * @returns {{kind:'local', dir:string, configured:string} | {kind:'remote'} | {kind:'disabled', value:string}}
 */
export function catalogBundleSource(env, cwd = process.cwd()) {
  const source = catalogV5BundleSource(env);
  return source.kind === 'local' ? { kind: 'local', dir: resolve(cwd, source.path), configured: source.path } : source;
}

function dirReader(dir) {
  return { readFile: (name) => readFileSync(join(dir, name)) };
}

function cacheFile(env, dir) {
  return join(cacheDir(env), `parts-v5-bundle-${createHash('sha256').update(dir).digest('hex').slice(0, 12)}.json`);
}

function searchIndexFile(env, dir) {
  return join(cacheDir(env), `parts-v5-bundle-${createHash('sha256').update(dir).digest('hex').slice(0, 12)}.search-index.json`);
}

function readCache(file, dir, etag) {
  try {
    const c = JSON.parse(readFileSync(file, 'utf8'));
    return c.version === CACHE_VERSION && c.dir === dir && c.etag === etag && Array.isArray(c.rows) ? c : null;
  } catch { return null; }
}

/**
 * 打开本地制作验证包。常用度与桌面一样取最近一次从云端拉到的聚合（同一 API base 的缓存，没有就不用），只是排序信号。
 * @param {Record<string,string|undefined>} env @param {string} dir 版本目录绝对路径 @param {{refresh?:boolean, searchOnly?:boolean, lazyEntries?:boolean}} [o]
 */
export function loadBundleIndex(env, dir, { refresh = false, searchOnly = false, lazyEntries = false } = {}) {
  let manifestSha256;
  try {
    manifestSha256 = catalogV5BundleManifestSha256(dirReader(dir), primitives.sha256);
  } catch (e) {
    throw bundleError('PARTS_BUNDLE_INVALID', `ITERX_CATALOG_V5_BUNDLE=${dir} has no readable manifest.json (${e.code ?? e.message})`, 'point ITERX_CATALOG_V5_BUNDLE at an unpacked catalog version directory (manifest.json + parts/skus/index jsonl + vocab.json), or unset it / set it to remote to use the cloud catalog');
  }
  const etag = catalogV5BundleEtag(manifestSha256);
  const file = cacheFile(env, dir);
  const sidecarPath = searchIndexFile(env, dir);
  const apiPaths = apiCachePaths(env);
  const cacheSig = fileStatSig(file).sig;
  const popSig = fileStatSig(apiPaths.popularityFile).sig;

  if (!refresh && cacheSig !== '0:0') {
    const memFull = memCacheGet(`bundle:full:${file}:${cacheSig}:${popSig}:${etag}`);
    if (memFull) return { ...memFull, etag, dir, cached: true, complete: true };
    if (searchOnly) {
      const memSearch = memCacheGet(`bundle:search:${file}:${cacheSig}:${popSig}:${etag}`);
      if (memSearch) return { ...memSearch, etag, dir, cached: true, complete: true };
      const sidecar = readSearchSidecar(sidecarPath, file, apiPaths.popularityFile, { dir, etag, manifestSha256 });
      if (sidecar) {
        const res = { rows: sidecar.rows, records: sidecar.records, manifestSha256: sidecar.manifestSha256, counts: sidecar.counts, fetchedAt: sidecar.fetchedAt };
        if (!sidecar.popularityApplied) {
          writeSearchSidecar(sidecarPath, file, apiPaths.popularityFile, res.rows, res.records, { dir, etag, manifestSha256, counts: res.counts, fetchedAt: res.fetchedAt });
        }
        memCacheSet(`bundle:search:${file}:${cacheSig}:${popSig}:${etag}`, res);
        return { ...res, etag, dir, cached: true, complete: true };
      }
    }
    if (lazyEntries && !searchOnly) {
      const memLazy = memCacheGet(`bundle:lazy:${file}:${cacheSig}:${popSig}:${etag}`);
      if (memLazy) return { ...memLazy, etag, dir, cached: true, complete: true };
    }
  }

  const popularity = readPopularity(apiPaths);
  const cached = refresh ? null : readCache(file, dir, etag);
  if (cached) {
    if (lazyEntries && !searchOnly) {
      const lookup = buildRowLookup(cached.rows, 'bundle');
      const res = { rows: cached.rows, lookup, records: lookup.lookupRecords, manifestSha256: cached.manifestSha256, counts: cached.counts };
      if (cacheSig !== '0:0') memCacheSet(`bundle:lazy:${file}:${cacheSig}:${popSig}:${etag}`, res);
      return { ...res, etag, dir, cached: true, complete: true };
    }
    const full = indexOf(cached, { etag, dir, cached: true, complete: true }, popularity, 'bundle');
    if (cacheSig !== '0:0') {
      memCacheSet(`bundle:full:${file}:${cacheSig}:${popSig}:${etag}`, full);
      writeSearchSidecar(sidecarPath, file, apiPaths.popularityFile, full.rows, full.records, { dir, etag, manifestSha256: cached.manifestSha256, counts: cached.counts, fetchedAt: cached.fetchedAt });
    }
    return full;
  }
  let bundle;
  let rows;
  try {
    bundle = readCatalogV5BundleDir(dirReader(dir), primitives.sha256);
    rows = projectBundle(bundle);
  } catch (e) {
    throw bundleError('PARTS_BUNDLE_INVALID', `catalog bundle ${dir} was rejected: ${String(e.message).slice(0, 600)}`, 'rebuild or re-download the catalog version directory (every data file must match manifest.json), or unset ITERX_CATALOG_V5_BUNDLE / set it to remote to use the cloud catalog');
  }
  const fresh = { version: CACHE_VERSION, dir, etag, manifestSha256: bundle.manifestSha256, counts: { parts: bundle.parts.length, skus: bundle.skus.length }, fetchedAt: new Date().toISOString(), rows };
  try { writeAtomic(file, JSON.stringify(fresh)); } catch { /* 缓存不可写不影响本次结果 */ }
  const full = indexOf(fresh, { etag, dir, cached: false, complete: true }, popularity, 'bundle');
  const freshSig = fileStatSig(file).sig;
  if (freshSig !== '0:0') {
    memCacheSet(`bundle:full:${file}:${freshSig}:${popSig}:${etag}`, full);
    writeSearchSidecar(sidecarPath, file, apiPaths.popularityFile, full.rows, full.records, { dir, etag, manifestSha256: fresh.manifestSha256, counts: fresh.counts, fetchedAt: fresh.fetchedAt });
  }
  return full;
}
