/**
 * [INPUT]: 依赖 node:fs、./cache-meta.mjs 的缓存路径/签名/修订号（零 cli-core 依赖）。
 * [OUTPUT]: 对外提供 extractSkuPitchMm、normalizeApiPart、resolveProcurement、buildRowLookup、readGetSidecar 与 tryOpenFastApiGet（单件/批量查件零 cli-core 快路径）。
 * [POS]: parts 的单件字节偏移查件叶子：与 cloud.mjs 共用归一化与 `*.get-index.json` + `pread` 逻辑，让 `iterx parts get` / `batch-get` / `createPartLookup` 在本地缓存有效期内跳过 2 MB cli-core 加载。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { deserialize as v8Deserialize, serialize as v8Serialize } from 'node:v8';
import { CATALOG_V5_PROJECTION_REV, apiCachePaths, fileStatSig } from './cache-meta.mjs';
import { writeAtomic } from '../core/fsx.mjs';

export const API_TTL_MS = 60 * 60 * 1000;
const GET_INDEX_VERSION = 1;
const STANDARD_PITCHES_MM = [1.0, 1.25, 1.27, 1.5, 2.0, 2.5, 2.54, 3.5, 3.81, 3.96, 5.0, 5.08];
const roundPitch = (n) => Math.round(n * 100) / 100;
const positiveNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const finiteCoord = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * 提取默认商品排针/焊盘间距（正有限数，保留 2 位小数；未知返回 null）：
 * 1) footprint.pin_pitch_mm；
 * 2) pin_groups[].pitch_mm 全部一致（±0.03mm）；
 * 3) pin_groups[0].pinout 至少 2 个触点共线且相邻中心距落在标准网格 ±0.03mm 内（如 yx-88268 的 1.25mm）。
 * @param {any} sku
 * @returns {number|null}
 */
export function extractSkuPitchMm(sku) {
  if (!sku || typeof sku !== 'object') return null;
  const fpPitch = positiveNum(sku.footprint?.pin_pitch_mm);
  if (fpPitch !== null) return roundPitch(fpPitch);
  const groups = Array.isArray(sku.pin_groups) ? sku.pin_groups : [];
  const groupPitches = groups.map((g) => positiveNum(g?.pitch_mm)).filter((v) => v !== null);
  if (groupPitches.length > 0) {
    return groupPitches.every((v) => Math.abs(v - groupPitches[0]) <= 0.03) ? roundPitch(groupPitches[0]) : null;
  }
  const pinout = Array.isArray(groups[0]?.pinout) ? groups[0].pinout : [];
  if (pinout.length < 2) return null;
  const pts = [];
  for (const p of pinout) {
    const x = finiteCoord(p?.physical?.x_mm);
    const y = finiteCoord(p?.physical?.y_mm);
    if (x === null || y === null) return null;
    pts.push({ x, y });
  }
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const spanX = Math.max(...xs) - Math.min(...xs);
  const spanY = Math.max(...ys) - Math.min(...ys);
  const axis = spanX <= 0.05 && spanY > 0.05 ? ys : (spanY <= 0.05 && spanX > 0.05 ? xs : null);
  if (!axis) return null;
  const sorted = [...axis].sort((a, b) => a - b);
  const avg = (sorted[sorted.length - 1] - sorted[0]) / (sorted.length - 1);
  if (!sorted.slice(1).every((v, i) => v - sorted[i] > 0 && Math.abs((v - sorted[i]) - avg) <= 0.03)) return null;
  let best = null;
  for (const s of STANDARD_PITCHES_MM) {
    const dist = Math.abs(avg - s);
    if (dist <= 0.03 && (!best || dist < best.dist)) best = { s, dist };
  }
  return best ? roundPitch(best.s) : null;
}

/**
 * 型号行 → {part,pins,procurement}；part_model 即 v2.5 part.json，采购与物理间距取默认商品行（无商品时为空）。
 * @param {any} row 型号行（sku_id 为空） @param {any} [sku] 默认商品行
 */
export function normalizeApiPart(row, sku = null) {
  const part = { ...(row.part_model || {}) };
  if (!part.id) part.id = row.part_id || row.slug;
  const pins = Array.isArray(row.part_pins) ? row.part_pins : (row.part_pins?.pins || []);
  const meta = row.meta_ext || {};
  const pitchMm = extractSkuPitchMm(sku);
  const procurement = {
    sku_id: sku?.sku_id || null,
    ...(pitchMm !== null ? { pitch_mm: pitchMm } : {}),
    skus: Array.isArray(meta.sku_ids) ? meta.sku_ids : [],
    purchase_urls: sku?.purchase_urls || null,
    min_unit_price_cny: meta.min_unit_price_cny ?? null,
    datasheet_url: row.datasheet_url || null,
  };
  return { part, pins, procurement };
}

const SKU_INDEX_BY_MAP = new WeakMap();

function skusForPart(skuEntries, partId) {
  let cached = SKU_INDEX_BY_MAP.get(skuEntries);
  if (!cached || cached.size !== skuEntries.size) {
    const byPartId = new Map();
    for (const sku of skuEntries.values()) {
      const pid = sku?.partId;
      if (!pid) continue;
      let list = byPartId.get(pid);
      if (!list) { list = []; byPartId.set(pid, list); }
      list.push(sku);
    }
    cached = { size: skuEntries.size, byPartId };
    SKU_INDEX_BY_MAP.set(skuEntries, cached);
  }
  return cached.byPartId.get(partId) ?? null;
}

/** 型号列出所有商品候选，链接携带 SKU 身份；商品详情不混入其他变体。 */
export function resolveProcurement(entry, skuEntries) {
  if (entry.catalogId || !skuEntries) return entry;
  const variants = skusForPart(skuEntries, entry.identity || entry.part.id);
  if (!variants || !variants.length) return entry;
  const skus = variants.map((sku) => ({ ...sku.procurement, name: sku.name, part_id: sku.partId }));
  const purchase_urls = skus.flatMap((sku) => (sku.purchase_urls || []).map((offer) => (
    typeof offer === 'string' ? { url: offer, sku_id: sku.sku_id } : { ...offer, sku_id: sku.sku_id }
  )));
  return { ...entry, procurement: { ...entry.procurement, skus, purchase_urls: purchase_urls.length ? purchase_urls : null } };
}

const CACHE_CHANGED = Symbol('cacheChanged');

function buildOffsetLookup(sidecar, cacheFile, cacheStat, source = 'api') {
  const partMetaById = new Map();
  const partInfoByIdentity = new Map();
  const skuMetaByKey = new Map();
  const skuMetaByPartId = new Map();
  const skuMetaById = new Map();
  const rowLocByKey = new Map();
  const parsedRowByOffset = new Map();
  const resolved = new Map();

  const registerRowKey = (key, loc) => {
    if (key && !rowLocByKey.has(key)) rowLocByKey.set(key, loc);
  };

  const lookupRecords = new Array(sidecar.parts.length + sidecar.skus.length);
  let recIdx = 0;
  for (let i = 0; i < sidecar.parts.length; i += 1) {
    const t = sidecar.parts[i];
    const [id, name, chip, aliases, identity, offset, length, defaultSkuKey, extraKeys] = t;
    const loc = [offset, length];
    partMetaById.set(id, { offset, length, identity: identity || id, defaultSkuKey: defaultSkuKey || '' });
    if (identity) partInfoByIdentity.set(identity, { chip, aliases });
    if (!partInfoByIdentity.has(id)) partInfoByIdentity.set(id, { chip, aliases });
    registerRowKey(id, loc);
    if (identity) registerRowKey(identity, loc);
    if (Array.isArray(extraKeys)) for (const k of extraKeys) registerRowKey(k, loc);
    lookupRecords[recIdx++] = {
      id,
      name,
      chip,
      aliases: Array.isArray(aliases) ? aliases : [],
      identity: identity || id,
    };
  }

  for (let i = 0; i < sidecar.skus.length; i += 1) {
    const t = sidecar.skus[i];
    const [skuId, partId, name, offset, length, slug, chipField, aliasesField, rowId] = t;
    const loc = [offset, length];
    const meta = { skuId, partId: partId || null, name, offset, length };
    if (slug) skuMetaByKey.set(slug, meta);
    skuMetaByKey.set(skuId, meta);
    skuMetaById.set(skuId, meta);
    if (partId) {
      let list = skuMetaByPartId.get(partId);
      if (!list) { list = []; skuMetaByPartId.set(partId, list); }
      list.push(meta);
    }
    if (rowId) registerRowKey(rowId, loc);
    if (slug) registerRowKey(slug, loc);
    registerRowKey(skuId, loc);
    const parent = partId ? partInfoByIdentity.get(partId) : null;
    const chip = chipField === 0 ? (parent?.chip ?? '') : (chipField || '');
    const aliases = aliasesField === 0 ? (parent?.aliases ?? []) : (Array.isArray(aliasesField) ? aliasesField : []);
    lookupRecords[recIdx++] = {
      id: skuId,
      part_id: partId || null,
      name,
      chip,
      aliases,
    };
  }

  let activeFd = null;
  let fallbackLookup = null;
  const getFallbackLookup = () => {
    if (!fallbackLookup) {
      const c = JSON.parse(readFileSync(cacheFile, 'utf8'));
      fallbackLookup = buildRowLookup(Array.isArray(c?.rows) ? c.rows : [], source);
    }
    return fallbackLookup;
  };

  const openVerified = () => {
    const fd = openSync(cacheFile, 'r');
    try {
      const st = fstatSync(fd);
      if (st.mtimeMs !== cacheStat.mtimeMs || st.size !== cacheStat.size) {
        throw Object.assign(new Error('catalog cache changed while reading'), { [CACHE_CHANGED]: true });
      }
      return fd;
    } catch (e) {
      try { closeSync(fd); } catch { /* ignore */ }
      throw e;
    }
  };

  const withReader = (fn) => {
    if (activeFd !== null) return fn();
    let fd;
    try {
      fd = openVerified();
    } catch (e) {
      if (e?.[CACHE_CHANGED]) return fn();
      throw e;
    }
    activeFd = fd;
    try {
      return fn();
    } finally {
      activeFd = null;
      try { closeSync(fd); } catch { /* ignore */ }
    }
  };

  const readRowAt = (offset, length) => {
    const hit = parsedRowByOffset.get(offset);
    if (hit) return hit;
    const readWithFd = (fd) => {
      const buf = Buffer.allocUnsafe(length);
      let got = 0;
      while (got < length) {
        const n = readSync(fd, buf, got, length - got, offset + got);
        if (n <= 0) throw Object.assign(new Error('unexpected EOF reading catalog row'), { [CACHE_CHANGED]: true });
        got += n;
      }
      const row = JSON.parse(buf.toString('utf8'));
      parsedRowByOffset.set(offset, row);
      return row;
    };
    if (activeFd !== null) return readWithFd(activeFd);
    const fd = openVerified();
    try {
      return readWithFd(fd);
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  };

  const hasRowKey = (key) => rowLocByKey.has(key);

  const getRow = (key) => {
    const loc = rowLocByKey.get(key);
    if (!loc) return null;
    try {
      return readRowAt(loc[0], loc[1]);
    } catch (e) {
      if (e?.[CACHE_CHANGED]) return getFallbackLookup().getRow(key);
      throw e;
    }
  };

  const resolveEntry = (id) => {
    if (resolved.has(id)) return resolved.get(id);
    const pm = partMetaById.get(id);
    if (pm) {
      try {
        return withReader(() => {
          const pr = readRowAt(pm.offset, pm.length);
          const defaultSkuKey = pr.meta_ext?.default_sku_slug || pr.meta_ext?.catalog_v5?.index?.default_sku || pm.defaultSkuKey;
          const defaultSkuMeta = defaultSkuKey ? skuMetaByKey.get(defaultSkuKey) : null;
          const defaultSkuRow = defaultSkuMeta ? readRowAt(defaultSkuMeta.offset, defaultSkuMeta.length) : null;
          const base = normalizeApiPart(pr, defaultSkuRow);
          base.index = pr.meta_ext?.catalog_v5?.index ?? null;
          base.identity = pr.part_id || pr.slug;
          const variantMetas = skuMetaByPartId.get(base.identity || base.part.id) || [];
          let out = base;
          if (variantMetas.length) {
            const skus = variantMetas.map((vm) => {
              const sr = readRowAt(vm.offset, vm.length);
              const se = normalizeApiPart(sr, sr);
              return { ...se.procurement, name: sr.display_name || sr.sku_id, part_id: sr.part_id || null };
            });
            const purchase_urls = skus.flatMap((sku) => (sku.purchase_urls || []).map((offer) => (
              typeof offer === 'string' ? { url: offer, sku_id: sku.sku_id } : { ...offer, sku_id: sku.sku_id }
            )));
            out = { ...base, procurement: { ...base.procurement, skus, purchase_urls: purchase_urls.length ? purchase_urls : null } };
          }
          resolved.set(id, out);
          return out;
        });
      } catch (e) {
        if (e?.[CACHE_CHANGED]) return getFallbackLookup().resolveEntry(id);
        throw e;
      }
    }
    const sm = skuMetaById.get(id);
    if (sm) {
      try {
        return withReader(() => {
          const sr = readRowAt(sm.offset, sm.length);
          const out = normalizeApiPart(sr, sr);
          out.catalogId = sr.sku_id;
          out.partId = sr.part_id || null;
          out.name = sr.display_name || sr.sku_id;
          resolved.set(id, out);
          return out;
        });
      } catch (e) {
        if (e?.[CACHE_CHANGED]) return getFallbackLookup().resolveEntry(id);
        throw e;
      }
    }
    return null;
  };

  return { lookupRecords, resolveEntry, hasRowKey, getRow, withReader, source, offsetBacked: true };
}

function getV8Path(getIndexFile) {
  return getIndexFile.endsWith('.json') ? `${getIndexFile.slice(0, -5)}.v8` : `${getIndexFile}.v8`;
}

function readValidGetPayload(s, cacheStat, expectedMeta) {
  if (!s || s.version !== GET_INDEX_VERSION || s.projectionRev !== CATALOG_V5_PROJECTION_REV) return false;
  if (s.cacheMtimeMs !== cacheStat.mtimeMs || s.cacheSize !== cacheStat.size) return false;
  for (const k in expectedMeta) {
    if (expectedMeta[k] !== undefined && s[k] !== expectedMeta[k]) return false;
  }
  return Array.isArray(s.parts) && Array.isArray(s.skus);
}

export function readGetSidecar(getIndexFile, cacheFile, expectedMeta, source = 'api') {
  const cacheStat = fileStatSig(cacheFile);
  if (!cacheStat.exists) return null;
  const v8File = getV8Path(getIndexFile);
  let s = null;
  try {
    const d = v8Deserialize(readFileSync(v8File));
    if (d?.v8Version === process.versions.v8 && readValidGetPayload(d, cacheStat, expectedMeta)) s = d;
  } catch { /* 回落 JSON sidecar */ }
  if (!s) {
    try { s = JSON.parse(readFileSync(getIndexFile, 'utf8')); } catch { return null; }
    if (!readValidGetPayload(s, cacheStat, expectedMeta)) return null;
    try { writeAtomic(v8File, v8Serialize({ ...s, v8Version: process.versions.v8 })); } catch { /* V8 缓存写入失败不影响 JSON 回退 */ }
  }
  const lookup = buildOffsetLookup(s, cacheFile, cacheStat, source);
  return {
    lookup,
    records: lookup.lookupRecords,
    manifestSha256: s.manifestSha256,
    counts: s.counts,
    fetchedAt: s.fetchedAt,
    cacheSig: cacheStat.sig,
  };
}

/** 按需单件查找索引：只构建轻量 ID/别名表（~3ms），按需才归一化命中的 Part 与其 SKU，免对 8,835 行全量计算。 */
export function buildRowLookup(rows, source = 'api') {
  const partRows = new Map();
  const skuRowsByKey = new Map();
  const skuRowsByPartId = new Map();
  const skuRowsById = new Map();
  const rowByKey = new Map();
  const resolved = new Map();
  const asArr = (x) => (Array.isArray(x) ? x : []);

  for (const row of rows) {
    for (const k of [row.id, row.slug, row.sku_id, row.sku_id ? null : row.part_id]) {
      if (k && !rowByKey.has(k)) rowByKey.set(k, row);
    }
    if (row.sku_id) {
      if (row.slug) skuRowsByKey.set(row.slug, row);
      skuRowsByKey.set(row.sku_id, row);
      skuRowsById.set(row.sku_id, row);
      if (row.part_id) {
        let list = skuRowsByPartId.get(row.part_id);
        if (!list) { list = []; skuRowsByPartId.set(row.part_id, list); }
        list.push(row);
      }
    } else {
      const id = row.part_model?.id || row.part_id || row.slug;
      if (id) partRows.set(id, row);
    }
  }

  const partRecords = [];
  for (const [id, row] of partRows) {
    const pm = row.part_model || {};
    partRecords.push({
      id,
      name: pm.display_name || pm.module || id,
      chip: pm.chip || '',
      aliases: asArr(pm.aliases).filter((a) => typeof a === 'string' && a !== id),
      identity: row.part_id || row.slug,
    });
  }
  const skuLookupRecords = [];
  for (const [skuId, row] of skuRowsById) {
    const pm = row.part_model || {};
    const pid = pm.id || row.part_id || row.slug;
    skuLookupRecords.push({
      id: skuId,
      part_id: row.part_id || null,
      name: row.display_name || skuId,
      chip: pm.chip || '',
      aliases: asArr(pm.aliases).filter((a) => typeof a === 'string' && a !== pid),
    });
  }
  const lookupRecords = [...partRecords, ...skuLookupRecords];

  let searchRecordsReady = false;
  const getSearchRecords = () => {
    if (!searchRecordsReady) {
      for (const rec of partRecords) {
        const pr = partRows.get(rec.id);
        const defaultSkuKey = pr?.meta_ext?.default_sku_slug || pr?.meta_ext?.catalog_v5?.index?.default_sku;
        rec.pitchMm = extractSkuPitchMm((defaultSkuKey && skuRowsByKey.get(defaultSkuKey)) || null);
      }
      searchRecordsReady = true;
    }
    return partRecords;
  };

  const resolveEntry = (id) => {
    if (resolved.has(id)) return resolved.get(id);
    const pr = partRows.get(id);
    if (pr) {
      const defaultSkuKey = pr.meta_ext?.default_sku_slug || pr.meta_ext?.catalog_v5?.index?.default_sku;
      const base = normalizeApiPart(pr, (defaultSkuKey && skuRowsByKey.get(defaultSkuKey)) || null);
      base.index = pr.meta_ext?.catalog_v5?.index ?? null;
      base.identity = pr.part_id || pr.slug;
      const variants = skuRowsByPartId.get(base.identity || base.part.id) || [];
      let out = base;
      if (variants.length) {
        const skus = variants.map((sr) => {
          const se = normalizeApiPart(sr, sr);
          return { ...se.procurement, name: sr.display_name || sr.sku_id, part_id: sr.part_id || null };
        });
        const purchase_urls = skus.flatMap((sku) => (sku.purchase_urls || []).map((offer) => (
          typeof offer === 'string' ? { url: offer, sku_id: sku.sku_id } : { ...offer, sku_id: sku.sku_id }
        )));
        out = { ...base, procurement: { ...base.procurement, skus, purchase_urls: purchase_urls.length ? purchase_urls : null } };
      }
      resolved.set(id, out);
      return out;
    }
    const sr = skuRowsById.get(id);
    if (sr) {
      const out = normalizeApiPart(sr, sr);
      out.catalogId = sr.sku_id;
      out.partId = sr.part_id || null;
      out.name = sr.display_name || sr.sku_id;
      resolved.set(id, out);
      return out;
    }
    return null;
  };

  return {
    lookupRecords,
    getSearchRecords,
    resolveEntry,
    hasRowKey: (key) => rowByKey.has(key),
    getRow: (key) => rowByKey.get(key) ?? null,
    withReader: (fn) => fn(),
    source,
  };
}

const FAST_GET_CACHE = new Map();

/**
 * 零 cli-core 单件/批量查件快路径：当云端缓存未过期（checkedAt < API_TTL_MS）且 `*.get-index.json` 有效时，
 * 直接命中进程内缓存或字节偏移 sidecar，免加载 cloud.mjs 与 2 MB cli-core.generated.js。
 */
export function tryOpenFastApiGet(env) {
  const p = apiCachePaths(env);
  const cacheStat = fileStatSig(p.cacheFile);
  if (!cacheStat.exists) return null;
  let checkedAt = NaN;
  try { checkedAt = Date.parse(readFileSync(p.checkedFile, 'utf8').trim()); } catch { /* 下面回落 */ }
  const now = Date.now();
  if (!Number.isFinite(checkedAt) || now - checkedAt >= API_TTL_MS) return null;
  const cacheKey = `${p.getIndexFile}:${cacheStat.sig}`;
  let hit = FAST_GET_CACHE.get(cacheKey);
  if (!hit) {
    hit = readGetSidecar(p.getIndexFile, p.cacheFile, { base: p.base, lane: p.lane }, 'api');
    if (!hit) return null;
    if (FAST_GET_CACHE.size >= 4) FAST_GET_CACHE.delete(FAST_GET_CACHE.keys().next().value);
    FAST_GET_CACHE.set(cacheKey, hit);
  }
  return {
    kind: 'api',
    lookup: hit.lookup,
    records: hit.records,
    cached: true,
    warnings: [],
  };
}
