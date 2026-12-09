/**
 * [INPUT]: 依赖 ../generated/cli-core.generated.js 的本地制作验证包规则（catalogV5BundleSource、readCatalogV5BundleDir、catalogV5BundleManifestSha256、
 *          catalogV5BundleEtag，桌面 catalog-sync 同一份）、./cloud.mjs 的 primitives/projectBundle/indexOf/readPopularity/apiCachePaths/
 *          writeCacheWithRowOffsets/scanJsonRowsOffsets/writeGetSidecar/readGetSidecar/writeSearchSidecar/readSearchSidecar、
 *          ./catalog.mjs 的 cacheDir、node:fs/node:path/node:crypto。
 * [OUTPUT]: 对外提供 catalogBundleSource(env, cwd)（ITERX_CATALOG_V5_BUNDLE → local/remote/disabled，本地目录按 cwd 解析为绝对路径）
 *           与 loadBundleIndex(env, dir, {refresh, searchOnly, lazyEntries}) → 与云端同形的索引（rows/records/entries/skuEntries/lookup/manifestSha256/counts/etag/cached）。
 * [POS]: parts 的本地制作验证包数据源，语义与优先级同桌面端：环境变量给了目录就读这个已核验的版本目录，不连云端；
 *        remote 或未设走云端；off/none/0/false/URL 关闭云端。清单哈希 + 投影修订（etag）没变时直接用缓存的投影行（同桌面 confirmActive），
 *        searchOnly 优先命中紧凑检索索引 sidecar（*.search-index.json），lazyEntries 优先命中单件字节偏移 sidecar（*.get-index.json），免全量解析 120MB JSON；
 *        变了才整包核验（清单逐文件 sha256、记录、条数）并投影；任何一处不符整包拒收，抛 PARTS_BUNDLE_INVALID，不回退别的来源。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hash as cryptoHash } from 'node:crypto';
import { catalogV5BundleEtag, catalogV5BundleManifestSha256, catalogV5BundleSource, readCatalogV5BundleDir } from '../generated/cli-core.generated.js';
import {
  apiCachePaths, buildRowLookup, fileStatSig, indexOf, memCacheGet, memCacheSet, primitives, projectBundle,
  readGetSidecar, readPopularity, readSearchSidecar, scanJsonRowsOffsets, writeCacheWithRowOffsets, writeGetSidecar, writeSearchSidecar,
} from './cloud.mjs';
import { cacheDir } from './catalog.mjs';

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

function cachePrefix(env, dir) {
  return join(cacheDir(env), `parts-v5-bundle-${cryptoHash('sha256', dir, 'hex').slice(0, 12)}`);
}

function cacheFile(env, dir) {
  return `${cachePrefix(env, dir)}.json`;
}

function searchIndexFile(env, dir) {
  return `${cachePrefix(env, dir)}.search-index.json`;
}

function getIndexFile(env, dir) {
  return `${cachePrefix(env, dir)}.get-index.json`;
}

function readCacheRaw(file, dir, etag) {
  try {
    const rawBuf = readFileSync(file);
    const c = JSON.parse(rawBuf.toString('utf8'));
    return c.version === CACHE_VERSION && c.dir === dir && c.etag === etag && Array.isArray(c.rows) ? { cache: c, rawBuf } : null;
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
  const getSidecarPath = getIndexFile(env, dir);
  const apiPaths = apiCachePaths(env);
  const cacheSig = fileStatSig(file).sig;
  const popSig = fileStatSig(apiPaths.popularityFile).sig;

  const lazySearchInput = () => {
    const sidecar = readSearchSidecar(sidecarPath, file, apiPaths.popularityFile, { dir, etag, manifestSha256 });
    if (sidecar) return { rows: sidecar.rows, records: sidecar.records, prebuiltIndex: sidecar.prebuiltIndex };
    const full = loadBundleIndex(env, dir, { searchOnly: true });
    return { rows: full.rows, records: full.records, prebuiltIndex: full.prebuiltIndex };
  };

  if (!refresh && cacheSig !== '0:0') {
    const memFull = memCacheGet(`bundle:full:${file}:${cacheSig}:${popSig}:${etag}`);
    if (memFull) return { ...memFull, etag, dir, cached: true, complete: true };
    if (searchOnly) {
      const memSearch = memCacheGet(`bundle:search:${file}:${cacheSig}:${popSig}:${etag}`);
      if (memSearch) return { ...memSearch, etag, dir, cached: true, complete: true };
      const sidecar = readSearchSidecar(sidecarPath, file, apiPaths.popularityFile, { dir, etag, manifestSha256 });
      if (sidecar) {
        const res = { rows: sidecar.rows, records: sidecar.records, prebuiltIndex: sidecar.prebuiltIndex, manifestSha256: sidecar.manifestSha256, counts: sidecar.counts, fetchedAt: sidecar.fetchedAt };
        if (!sidecar.popularityApplied && !sidecar.prebuiltIndex?._lazyV8 && res.rows.length > 0 && res.records.length > 0) {
          writeSearchSidecar(sidecarPath, file, apiPaths.popularityFile, res.rows, res.records, { dir, etag, manifestSha256, counts: res.counts, fetchedAt: res.fetchedAt });
        }
        memCacheSet(`bundle:search:${file}:${cacheSig}:${popSig}:${etag}`, res);
        return { ...res, etag, dir, cached: true, complete: true };
      }
    }
    if (lazyEntries && !searchOnly) {
      const memLazy = memCacheGet(`bundle:lazy:${file}:${cacheSig}:${popSig}:${etag}`);
      if (memLazy) return { ...memLazy, etag, dir, cached: true, complete: true };
      const getSidecar = readGetSidecar(getSidecarPath, file, { dir, etag, manifestSha256 }, 'bundle');
      if (getSidecar) {
        const res = {
          lookup: getSidecar.lookup,
          records: getSidecar.records,
          getSearchInput: lazySearchInput,
          manifestSha256: getSidecar.manifestSha256,
          counts: getSidecar.counts,
          fetchedAt: getSidecar.fetchedAt,
        };
        memCacheSet(`bundle:lazy:${file}:${cacheSig}:${popSig}:${etag}`, res);
        return { ...res, etag, dir, cached: true, complete: true };
      }
    }
  }

  const popularity = readPopularity(apiPaths);
  const raw = refresh ? null : readCacheRaw(file, dir, etag);
  const cached = raw?.cache ?? null;
  if (cached) {
    const meta = { dir, etag, manifestSha256: cached.manifestSha256, counts: cached.counts, fetchedAt: cached.fetchedAt };
    if (lazyEntries && !searchOnly) {
      const lookup = buildRowLookup(cached.rows, 'bundle');
      const res = { rows: cached.rows, lookup, records: lookup.lookupRecords, manifestSha256: cached.manifestSha256, counts: cached.counts };
      if (cacheSig !== '0:0') {
        memCacheSet(`bundle:lazy:${file}:${cacheSig}:${popSig}:${etag}`, res);
        writeGetSidecar(getSidecarPath, file, cached.rows, scanJsonRowsOffsets(raw.rawBuf, cached.rows.length), meta);
      }
      return { ...res, etag, dir, cached: true, complete: true };
    }
    const full = indexOf(cached, { etag, dir, cached: true, complete: true }, popularity, 'bundle');
    if (cacheSig !== '0:0') {
      memCacheSet(`bundle:full:${file}:${cacheSig}:${popSig}:${etag}`, full);
      writeSearchSidecar(sidecarPath, file, apiPaths.popularityFile, full.rows, full.records, meta);
      writeGetSidecar(getSidecarPath, file, cached.rows, scanJsonRowsOffsets(raw.rawBuf, cached.rows.length), meta);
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
  const header = { version: CACHE_VERSION, dir, etag, manifestSha256: bundle.manifestSha256, counts: { parts: bundle.parts.length, skus: bundle.skus.length }, fetchedAt: new Date().toISOString() };
  const fresh = { ...header, rows };
  let offsets = null;
  try { offsets = writeCacheWithRowOffsets(file, header, rows); } catch { /* 缓存不可写不影响本次结果 */ }
  const freshSig = fileStatSig(file).sig;
  const meta = { dir, etag, manifestSha256: fresh.manifestSha256, counts: fresh.counts, fetchedAt: fresh.fetchedAt };
  if (freshSig !== '0:0' && offsets) {
    writeGetSidecar(getSidecarPath, file, rows, offsets, meta);
  }
  if (lazyEntries && !searchOnly) {
    const lookup = buildRowLookup(rows, 'bundle');
    const res = { rows, lookup, records: lookup.lookupRecords, manifestSha256: fresh.manifestSha256, counts: fresh.counts, fetchedAt: fresh.fetchedAt };
    if (freshSig !== '0:0') memCacheSet(`bundle:lazy:${file}:${freshSig}:${popSig}:${etag}`, res);
    return { ...res, etag, dir, cached: false, complete: true };
  }
  const full = indexOf(fresh, { etag, dir, cached: false, complete: true }, popularity, 'bundle');
  if (freshSig !== '0:0') {
    memCacheSet(`bundle:full:${file}:${freshSig}:${popSig}:${etag}`, full);
    writeSearchSidecar(sidecarPath, file, apiPaths.popularityFile, full.rows, full.records, meta);
  }
  return full;
}
