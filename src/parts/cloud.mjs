/**
 * [INPUT]: 依赖 ../generated/cli-core.generated.js（shared 生成的读包、验签、清单与记录校验、旧格式投影）、./catalog.mjs 的 toRecord/cacheDir、
 *          core/capabilities 的 authState、core/config 的 DEFAULT_API_BASE、core/fsx 的 writeAtomic/withLock/lockHolder、node:crypto 与 node:zlib。
 * [OUTPUT]: 对外提供云端元件库数据源：apiBase/catalogLane/apiCachePaths/syncApiCatalog/loadApiIndex/readSyncStatus/startBackgroundSync/extractSkuPitchMm/normalizeApiPart/resolveProcurement，
 *           以及与本地制作验证包（bundle.mjs）共用的 primitives/projectBundle/indexOf/readPopularity、二级内存与紧凑检索/单件偏移索引 sidecar 缓存（memCacheGet/memCacheSet/writeSearchSidecar/readSearchSidecar/writeCacheWithRowOffsets/scanJsonRowsOffsets/writeGetSidecar/readGetSidecar/fileStatSig）及按需单件查找（buildRowLookup）。
 *           型号选型记录与 SKU 查询表分开，型号详情聚合关联商品采购链接。
 *           核对版本时顺带刷新真实使用聚合（/v1/catalog-cloud/popularity，单独缓存，读取时挂到索引行参与常用度，失败保留上一份并在 sync 结果里如实报告）。
 *           版本与包请求拒绝重定向，只允许 HTTPS 或本机回环 HTTP；完整校验发布指针并绑定签名 key_id。
 * [POS]: parts 的 v5 云端数据源，与桌面端同一条路：登录后经 /v1/catalog-cloud/release?contract=visual-pin-map-v3 取当前签名版本与私有桶限时地址，
 *        下载 .iterxlib → openCatalogPackage 核官方签名、清单哈希与全部记录 → projectCatalogV5Rows 投影成旧格式行（任一行不过旧传输合同整包拒收，与桌面导入同一规则）、型号行挂 v5 索引行（withCatalogIndexRow，与桌面目录同一规则）→ 缓存投影行；条目与紧凑记录读取时由行推出。
 *        读包、校验与投影全部来自 shared 生成产物，本文件只做网络、缓存与锁；被 service.mjs、commands/parts、commands/doctor 消费。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writevSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { CATALOG_V5_PROJECTION_REV, CatalogPopularitySchema, assertCatalogV5ProjectionComplete, catalogUsageByPart, openCatalogPackage, projectCatalogV5Rows, withCatalogIndexRow, withCatalogUsage } from '../generated/cli-core.generated.js';
import { cacheDir, toRecord } from './catalog.mjs';
import { authState } from '../core/capabilities.mjs';
import { DEFAULT_API_BASE } from '../core/config.mjs';
import { writeAtomic, renameRetry, withLock, lockHolder } from '../core/fsx.mjs';

export const API_TTL_MS = 60 * 60 * 1000;
/** 4：缓存投影行本身（型号行挂 v5 索引行、商品行原样），选型引擎与桌面端同一输入；条目读取时由行推出。 */
const CACHE_VERSION = 4;
/** 2：紧凑检索索引 sidecar 版本（仅含 searchParts 所需最小行与记录，保真还原 pin_groups 形状，不含大体积 part_pins/part_model 全量树）。 */
const SEARCH_INDEX_VERSION = 2;
/** 1：单件按需字节偏移索引 sidecar 版本（按 part_id / sku_id / 别名直查主缓存行字节区间，免全量解析 120MB JSON）。 */
const GET_INDEX_VERSION = 1;
const MAX_MEM_CACHE = 4;
const MEM_CACHE = new Map();
const PRODUCTION_ORIGIN = 'https://api.iterx.ai';
const CATALOG_CLIENT_CONTRACT = 'visual-pin-map-v3';
const RELEASE_TIMEOUT_MS = 15_000;
const PACKAGE_TIMEOUT_MS = 180_000;
/** 精简包现行约 10MB；留足余量又挡住异常响应。 */
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
/** 下载最长 3 分钟，锁过期留足余量；等别的进程拉完最多等到调用方预算。 */
const LOCK_STALE_MS = 5 * 60_000;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** shared 客户端核心需要的 Node 底层能力。 */
export const primitives = {
  sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
  verifyEd25519: (message, signature, publicKey) => verify(null, message, createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]), format: 'der', type: 'spki' }), signature),
  gunzip: (bytes, maxOutputLength) => gunzipSync(bytes, { maxOutputLength }),
};

function catalogError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/** 后端统一信封里的原因（{success:false, code, message}）：照原文带出，“HTTP 400”本身说不清是哪里没配好。 */
function backendReason(body) {
  if (!body || typeof body !== 'object' || typeof body.message !== 'string' || !body.message.trim()) return '';
  return ` (${typeof body.code === 'string' ? `${body.code}: ` : ''}${body.message.trim().slice(0, 300)})`;
}

// ── 地址与缓存位置 ────────────────────────────────────────────────────────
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
  const h = createHash('sha256').update(base).digest('hex').slice(0, 12);
  const dir = cacheDir(env);
  return {
    base,
    lane: catalogLane(env),
    cacheFile: join(dir, `parts-v5-${h}.json`),
    searchIndexFile: join(dir, `parts-v5-${h}.search-index.json`),
    getIndexFile: join(dir, `parts-v5-${h}.get-index.json`),
    checkedFile: join(dir, `parts-v5-${h}.checked`),
    lockFile: join(dir, `parts-v5-${h}.lock`),
    popularityFile: join(dir, `parts-v5-${h}.popularity.json`),
  };
}

// ── 版本授权与下载 ────────────────────────────────────────────────────────
const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isRelativePath = (v) => typeof v === 'string' && v.length > 0 && !/^[a-z][a-z0-9+.-]*:|^\/|\\/i.test(v) && !v.split('/').includes('..');
function isTransportUrl(value) {
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch { return false; }
}

/** 当前版本：后端核过登录后给出版本指针与元件库包的限时地址；环境必须与本客户端一致。 */
async function fetchRelease(env, { fetchImpl, timeoutMs }) {
  const { token } = authState(env);
  if (!token) throw catalogError('PARTS_LOGIN_REQUIRED', 'sign in to download the IterxAI parts catalog');
  const url = `${apiBase(env)}/v1/catalog-cloud/release?contract=${CATALOG_CLIENT_CONTRACT}`;
  if (!isTransportUrl(url)) throw catalogError('PARTS_API_UNAVAILABLE', 'cloud catalog authentication requires HTTPS (HTTP is allowed only on loopback)');
  let res;
  try {
    res = await fetchImpl(url, { headers: { accept: 'application/json', authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(Math.max(1, timeoutMs)) });
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') throw e;
    throw catalogError('PARTS_API_UNAVAILABLE', 'could not reach the cloud catalog release service');
  }
  const body = await res.json().catch(() => null);
  if (res.status === 401 || res.status === 403) throw catalogError('PARTS_LOGIN_REQUIRED', 'the backend rejected the stored IterxAI token', { status: res.status });
  // 业务 404 带后端统一信封才是“未发布”；裸 404 说明路由不存在（地址或后端版本不对）
  if (res.status === 404 && body?.success === false) throw catalogError('PARTS_CATALOG_UNPUBLISHED', `the ${catalogLane(env)} cloud parts catalog has no signed release yet`, { status: 404 });
  if (res.status === 404) throw catalogError('PARTS_API_UNAVAILABLE', `${apiBase(env)} has no cloud catalog endpoint (HTTP 404)`, { status: 404 });
  if (!res.ok || body?.success !== true || !body.data) throw catalogError('PARTS_API_UNAVAILABLE', `GET ${url} → HTTP ${res.status}${backendReason(body)}`, { status: res.status });
  const r = body.data;
  const pkg = r.pointer?.package;
  if (r.pointer?.schema !== 'iterx.catalog-v5-release/1' || r.pointer?.bundle_schema !== 'iterx.catalog-bundle/6'
    || !isSha(r.pointer?.manifest_sha256) || !isSha(pkg?.sha256)
    || !Number.isSafeInteger(pkg?.bytes) || pkg.bytes <= 0 || pkg.bytes > MAX_PACKAGE_BYTES
    || !isRelativePath(pkg?.path) || !isRelativePath(r.pointer?.signature?.path)
    || typeof r.pointer?.signature?.key_id !== 'string' || !r.pointer.signature.key_id
    || !Number.isSafeInteger(r.expires_in) || r.expires_in <= 0 || !isTransportUrl(r.package_url)) {
    throw catalogError('PARTS_API_UNAVAILABLE', 'the cloud catalog release record is malformed');
  }
  const lane = catalogLane(env);
  if (r.lane !== lane || r.pointer.lane !== lane) throw catalogError('PARTS_API_UNAVAILABLE', `cloud catalog lane is ${r.lane}, this client belongs to ${lane}`);
  return r;
}

// ── 真实使用（常用度）────────────────────────────────────────────────────
/** 后端聚合：近 180 天 AI 选型时看过详情的不同用户数（按 catalog_ref，≥ 2 人才有），只有计数。 */
async function fetchPopularity(env, { fetchImpl, timeoutMs }) {
  const { token } = authState(env);
  if (!token) throw catalogError('PARTS_LOGIN_REQUIRED', 'sign in to read part popularity');
  const url = `${apiBase(env)}/v1/catalog-cloud/popularity`;
  if (!isTransportUrl(url)) throw catalogError('PARTS_API_UNAVAILABLE', 'cloud catalog authentication requires HTTPS (HTTP is allowed only on loopback)');
  const res = await fetchImpl(url, { headers: { accept: 'application/json', authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(Math.max(1, timeoutMs)) });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.data) throw catalogError('PARTS_API_UNAVAILABLE', `GET ${url} → HTTP ${res.status}${backendReason(body)}`, { status: res.status });
  return CatalogPopularitySchema.parse(body.data);
}

/**
 * 核对云端版本时顺带刷新常用度。它只是排序信号：失败保留上一份、如实返回原因，不让元件库同步失败，也不伪造数据。
 * @returns {{status:'ok', parts:number, generatedAt:string} | {status:'unavailable', error:string}}
 */
async function refreshPopularity(env, p, { fetchImpl, timeoutMs }) {
  try {
    const popularity = await fetchPopularity(env, { fetchImpl, timeoutMs });
    writeAtomic(p.popularityFile, JSON.stringify(popularity));
    return { status: 'ok', parts: popularity.parts.length, generatedAt: popularity.generated_at };
  } catch (e) {
    return { status: 'unavailable', error: e.message };
  }
}

export function readPopularity(p) {
  try { const r = CatalogPopularitySchema.safeParse(JSON.parse(readFileSync(p.popularityFile, 'utf8'))); return r.success ? r.data : null; } catch { return null; }
}

/** 型号行的索引行挂上真实使用人数（运行时补充，缓存里的投影行不变）。 */
function withUsage(rows, popularity) {
  const usage = catalogUsageByPart(popularity, rows);
  if (!usage.size) return rows;
  return rows.map((row) => {
    const index = row.meta_ext?.catalog_v5?.index;
    if (!index || !usage.has(index.part_id)) return row;
    return { ...row, meta_ext: { ...row.meta_ext, catalog_v5: { ...row.meta_ext.catalog_v5, index: withCatalogUsage(index, usage) } } };
  });
}

/** 流式接收元件库包：边收边计数，超过版本记录的大小立即中断；收完核 SHA256。 */
async function downloadPackage(release, { fetchImpl, signal, onProgress }) {
  const expected = release.pointer.package;
  const res = await fetchImpl(release.package_url, { signal, redirect: 'error' });
  if (!res.ok || !res.body) throw catalogError('PARTS_API_UNAVAILABLE', `catalog package download failed: HTTP ${res.status}`, { status: res.status });
  const bytes = new Uint8Array(expected.bytes);
  let received = 0;
  for await (const chunk of res.body) {
    if (received + chunk.byteLength > expected.bytes) throw catalogError('PARTS_CATALOG_UNTRUSTED', `catalog package is larger than its release record (${expected.bytes} bytes)`);
    bytes.set(chunk, received);
    received += chunk.byteLength;
    onProgress?.({ received, total: expected.bytes });
  }
  if (received !== expected.bytes) throw catalogError('PARTS_CATALOG_UNTRUSTED', `catalog package size mismatch: ${received}/${expected.bytes}`);
  if (primitives.sha256(bytes) !== expected.sha256) throw catalogError('PARTS_CATALOG_UNTRUSTED', 'catalog package does not match its release record');
  return bytes;
}

// ── 投影与索引 ────────────────────────────────────────────────────────────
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

/**
 * 整包投影一次（shared projectCatalogV5Rows：不过旧传输合同的行整包拒收，与桌面导入同一规则）；
 * 型号行挂上 v5 索引行（与桌面目录同一规则，模块版本号不进缓存）。云端包与本地制作验证包共用。
 */
export function projectBundle(bundle) {
  const indexRows = new Map((bundle.index || []).map(({ modules, ...row }) => [row.part_id, row]));
  // CLI 不签发资产地址（云端资产只在私有桶，本地包资产只给桌面 iterx-file）：图片给空，资料保留投影里的外部 http 链接
  const rows = assertCatalogV5ProjectionComplete(projectCatalogV5Rows(bundle, () => null));
  return rows.map((row) => withCatalogIndexRow(row, (partId) => indexRows.get(partId)));
}

/** 投影行 → 条目表（part_model + 针脚 + 默认商品采购信息 + 索引行），以 part.id 为键；identity 是选型引擎的型号身份（part_id）。 */
function entriesOf(rows) {
  const skuRows = new Map();
  for (const r of rows) {
    if (!r.sku_id) continue;
    if (r.slug) skuRows.set(r.slug, r);
    skuRows.set(r.sku_id, r);
  }
  const entries = new Map();
  for (const row of rows) {
    if (row.sku_id) continue;
    const defaultSkuKey = row.meta_ext?.default_sku_slug || row.meta_ext?.catalog_v5?.index?.default_sku;
    const entry = normalizeApiPart(row, (defaultSkuKey && skuRows.get(defaultSkuKey)) || null);
    entry.index = row.meta_ext?.catalog_v5?.index ?? null;
    entry.identity = row.part_id || row.slug;
    if (entry.part.id) entries.set(entry.part.id, entry);
  }
  return entries;
}

/** 商品按 sku_id 独立查询；型号搜索仍保持与桌面端相同的选型输入和排序。 */
function skuEntriesOf(rows) {
  const entries = new Map();
  for (const row of rows) {
    if (!row.sku_id) continue;
    const entry = normalizeApiPart(row, row);
    entry.catalogId = row.sku_id;
    entry.partId = row.part_id || null;
    entry.name = row.display_name || row.sku_id;
    entries.set(row.sku_id, entry);
  }
  return entries;
}

/** 型号列出所有商品候选，链接携带 SKU 身份；商品详情不混入其他变体。 */
export function resolveProcurement(entry, skuEntries) {
  if (entry.catalogId || !skuEntries) return entry;
  const variants = [...skuEntries.values()].filter((sku) => sku.partId === (entry.identity || entry.part.id));
  if (!variants.length) return entry;
  const skus = variants.map((sku) => ({ ...sku.procurement, name: sku.name, part_id: sku.partId }));
  const purchase_urls = skus.flatMap((sku) => (sku.purchase_urls || []).map((offer) => (
    typeof offer === 'string' ? { url: offer, sku_id: sku.sku_id } : { ...offer, sku_id: sku.sku_id }
  )));
  return { ...entry, procurement: { ...entry.procurement, skus, purchase_urls: purchase_urls.length ? purchase_urls : null } };
}

function readCheckedAt(p, fetchedAt) {
  let checkedAt = Date.parse(fetchedAt);
  try { const t = Date.parse(readFileSync(p.checkedFile, 'utf8').trim()); if (t > checkedAt) checkedAt = t; } catch { /* 没有复验记录 */ }
  return checkedAt;
}

function readCacheRaw(p) {
  try {
    const rawBuf = readFileSync(p.cacheFile);
    const c = JSON.parse(rawBuf.toString('utf8'));
    if (c.version !== CACHE_VERSION || c.base !== p.base || !Array.isArray(c.rows)) return null;
    return { cache: { ...c, checkedAt: readCheckedAt(p, c.fetchedAt) }, rawBuf };
  } catch { return null; }
}

function readCache(p) {
  return readCacheRaw(p)?.cache ?? null;
}

/** 仅读 sidecar 前 4 KB 头部元数据（避开解析数 MB parts/rows 数组）；结构不匹配时回落整文件 JSON.parse。 */
function readSidecarHeader(filePath) {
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

/** 读取云端缓存摘要（优先命中轻量 sidecar 头部，避免解析 120MB 主缓存或数 MB sidecar 正文）。 */
export function readCacheSummary(env) {
  const p = apiCachePaths(env);
  const cacheStat = fileStatSig(p.cacheFile);
  if (!cacheStat.exists) return null;
  for (const sidecarPath of [p.getIndexFile, p.searchIndexFile]) {
    try {
      const s = readSidecarHeader(sidecarPath);
      if (s && s.base === p.base && s.cacheMtimeMs === cacheStat.mtimeMs && s.cacheSize === cacheStat.size && s.projectionRev === CATALOG_V5_PROJECTION_REV) {
        return { base: p.base, lane: s.lane ?? p.lane, manifest: s.manifestSha256?.slice(0, 12), parts: s.counts?.parts ?? 0, skus: s.counts?.skus ?? 0, fetchedAt: s.fetchedAt, cacheFile: p.cacheFile };
      }
    } catch { /* 回落下一个或主缓存 */ }
  }
  const c = readCache(p);
  if (!c) return null;
  return { base: p.base, lane: c.lane ?? p.lane, manifest: c.manifestSha256?.slice(0, 12), parts: c.counts?.parts ?? 0, skus: c.counts?.skus ?? 0, fetchedAt: c.fetchedAt, cacheFile: p.cacheFile };
}

/** 文件存在性、mtimeMs 与 size 签名（缺失或不可读返回 0:0）。 */
export function fileStatSig(filePath) {
  try {
    const s = statSync(filePath);
    return { exists: true, mtimeMs: s.mtimeMs, size: s.size, sig: `${s.mtimeMs}:${s.size}` };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, sig: '0:0' };
  }
}

/** 进程内 LRU + WeakRef 缓存读取：命中即提升为最近使用，跳过 JSON.parse 与 indexOf 重算。 */
export function memCacheGet(key) {
  const entry = MEM_CACHE.get(key);
  if (!entry) return undefined;
  const val = entry.strong ?? entry.ref?.deref();
  if (!val) { MEM_CACHE.delete(key); return undefined; }
  MEM_CACHE.delete(key);
  MEM_CACHE.set(key, entry);
  return val;
}

export function memCacheSet(key, val) {
  if (MEM_CACHE.has(key)) MEM_CACHE.delete(key);
  MEM_CACHE.set(key, { strong: val, ref: new WeakRef(val) });
  while (MEM_CACHE.size > MAX_MEM_CACHE) {
    const oldest = MEM_CACHE.keys().next().value;
    MEM_CACHE.delete(oldest);
  }
}

// ── 紧凑检索索引 Sidecar ──────────────────────────────────────────────────
const PERIPHERAL_POWER_PIN_RE = /^\+?(?:3V3|3\.3V|V3V3|V3_3|5V|V5)(?:_?OUT)?$/iu;
const COMPACT_ROW_KEYS = [
  'id', 'slug', 'part_id', 'sku_id', 'kind', 'subcategory', 'display_name',
  'is_full', 'version', 'deprecated', 'model_number', 'keywords', 'tags',
  'vendor', 'summary', 'specs', 'power', 'product_identity', 'form_factor',
  'catalog_ref', 'name', 'model', 'category', 'cat',
];
const COMPACT_MODEL_KEYS = [
  'id', 'display_name', 'chip', 'aliases', 'category_id', 'form_factor',
  'product_identity', 'integration_policy', 'catalog_ref', 'part_id',
];
const SELECTION_INDEX_FIELDS = [
  'part_id', 'category', 'subcategory', 'subcategory_name', 'name',
  'subcategory_name_en', 'aliases', 'chip', 'search_text', 'star_specs',
  'input_v', 'logic_v', 'sku_count', 'can_wire', 'can_flash',
  'can_simulate', 'has_3d', 'can_board', 'usage_users', 'board_src',
];
const RECORD_ARRAY_KEYS = ['aliases', 'tags', 'interfaces', 'fqbns', 'libs', 'missing', 'codes', 'platforms'];
const RECORD_NULL_KEYS = ['voltage', 'sim', 'status', 'defaultSku', 'pitchMm'];

function pinMaskOf(partPins) {
  if (!partPins) return -1;
  let pp = partPins;
  if (typeof pp === 'string') { try { pp = JSON.parse(pp); } catch { return -1; } }
  let pins = pp?.pins;
  if (typeof pins === 'string') { try { pins = JSON.parse(pins); } catch { return -1; } }
  if (!Array.isArray(pins)) return -1;
  let mask = 0;
  for (const rawPin of pins) {
    let p = rawPin;
    if (typeof p === 'string') { try { p = JSON.parse(p); } catch { continue; } }
    if (!p || typeof p !== 'object') continue;
    if (p.id || p.name) mask |= 1;
    if (p.allocation?.evidence === 'verified') mask |= 2;
    const label = typeof p.id === 'string' ? p.id : (typeof p.name === 'string' ? p.name : '');
    if (p.type === 'power_out' || p.electrical?.role === 'POWER_OUT'
      || (typeof p.type === 'string' && p.type.startsWith('power') && PERIPHERAL_POWER_PIN_RE.test(label))) {
      mask |= 4;
    }
    if (mask === 7) break;
  }
  return mask;
}

const PIN_TEMPLATES = Array.from({ length: 8 }, (_, mask) => {
  if (mask === 0) return Object.freeze({ pins: Object.freeze([]) });
  const pin = { id: '1', name: '1', type: (mask & 4) ? 'power_out' : 'io' };
  if (mask & 2) pin.allocation = Object.freeze({ evidence: 'verified' });
  if (mask & 4) pin.electrical = Object.freeze({ role: 'POWER_OUT' });
  return Object.freeze({ pins: Object.freeze([Object.freeze(pin)]) });
});

function compactModelForSearch(m) {
  if (!m || typeof m !== 'object') return undefined;
  const cm = {};
  for (const k of COMPACT_MODEL_KEYS) if (m[k] !== undefined && m[k] !== null) cm[k] = m[k];
  if (Array.isArray(m.interfaces) && m.interfaces.length) {
    const kinds = m.interfaces.map((i) => (i && i.kind ? { kind: i.kind } : {}));
    if (kinds.some((x) => x.kind)) cm.interfaces = kinds;
  }
  return cm;
}

function sameCompactModel(a, b) {
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function compactRecordsForSearch(records) {
  return records.map((rec) => {
    const out = { ...rec };
    for (const k of RECORD_ARRAY_KEYS) if (Array.isArray(out[k]) && out[k].length === 0) delete out[k];
    for (const k of RECORD_NULL_KEYS) if (out[k] === null || out[k] === undefined) delete out[k];
    if (out.chip === '') delete out.chip;
    if (out.kind === '') delete out.kind;
    if (out.form === '') delete out.form;
    if (out.summary === '') delete out.summary;
    if (out.category === '') delete out.category;
    if (out.subcategory === '') delete out.subcategory;
    if (out.subcategoryEn === '') delete out.subcategoryEn;
    return out;
  });
}

function hydrateRecord(rec) {
  for (const k of RECORD_ARRAY_KEYS) if (rec[k] === undefined) rec[k] = [];
  for (const k of RECORD_NULL_KEYS) if (rec[k] === undefined) rec[k] = null;
  for (const k of ['chip', 'kind', 'form', 'summary', 'category', 'subcategory', 'subcategoryEn']) {
    if (rec[k] === undefined) rec[k] = '';
  }
  return rec;
}

function buildCompactSearchSidecar(rows, records, meta, cacheStat, popStat) {
  const models = {};
  for (const r of rows) {
    if (!r.sku_id && r.part_model && r.part_id) {
      const cm = compactModelForSearch(r.part_model);
      if (cm) models[r.part_id] = cm;
    }
  }
  const compactRows = rows.map((r) => {
    const out = {};
    for (const k of COMPACT_ROW_KEYS) if (r[k] !== undefined && r[k] !== null) out[k] = r[k];
    if (r.footprint) out.fp = 1;
    if (Array.isArray(r.pin_groups) && r.pin_groups.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      out.pg = r.pin_groups.length;
    } else if (r.pin_groups !== undefined && r.pin_groups !== null) {
      out.pin_groups = r.pin_groups;
    }
    if (r.part_model) {
      const cm = compactModelForSearch(r.part_model);
      const parentCm = r.part_id ? models[r.part_id] : null;
      if (parentCm && sameCompactModel(cm, parentCm)) out.pm = r.part_id;
      else if (cm) out.part_model = cm;
    }
    const mask = pinMaskOf(r.part_pins);
    if (mask >= 0) out.pp = mask;
    if (r.meta_ext && typeof r.meta_ext === 'object') {
      const me = {};
      if (r.meta_ext.firmware_board !== undefined) me.firmware_board = r.meta_ext.firmware_board;
      const v5 = r.meta_ext.catalog_v5;
      if (v5 && typeof v5 === 'object') {
        const cv5 = {};
        if (v5.part_id !== undefined) cv5.part_id = v5.part_id;
        if (v5.pool_grade !== undefined) cv5.pool_grade = v5.pool_grade;
        if (v5.version?.pool_grade !== undefined) cv5.version = { pool_grade: v5.version.pool_grade };
        if (v5.index && typeof v5.index === 'object') {
          const idx = {};
          for (const k of SELECTION_INDEX_FIELDS) if (v5.index[k] !== undefined) idx[k] = v5.index[k];
          cv5.index = idx;
        }
        me.catalog_v5 = cv5;
      }
      if (Object.keys(me).length) out.meta_ext = me;
    }
    return out;
  });
  return {
    version: SEARCH_INDEX_VERSION,
    projectionRev: CATALOG_V5_PROJECTION_REV,
    ...meta,
    cacheMtimeMs: cacheStat.mtimeMs,
    cacheSize: cacheStat.size,
    popularityMtimeMs: popStat.mtimeMs,
    popularitySize: popStat.size,
    models,
    rows: compactRows,
    records: compactRecordsForSearch(records),
  };
}

export function writeSearchSidecar(sidecarFile, cacheFile, popularityFile, rows, records, meta) {
  try {
    const cacheStat = fileStatSig(cacheFile);
    if (!cacheStat.exists) return;
    const popStat = fileStatSig(popularityFile);
    writeAtomic(sidecarFile, JSON.stringify(buildCompactSearchSidecar(rows, records, meta, cacheStat, popStat)));
  } catch { /* sidecar 写入失败不影响主功能 */ }
}

export function readSearchSidecar(sidecarFile, cacheFile, popularityFile, expectedMeta) {
  const cacheStat = fileStatSig(cacheFile);
  if (!cacheStat.exists) return null;
  let s;
  try { s = JSON.parse(readFileSync(sidecarFile, 'utf8')); } catch { return null; }
  if (!s || s.version !== SEARCH_INDEX_VERSION || s.projectionRev !== CATALOG_V5_PROJECTION_REV) return null;
  if (s.cacheMtimeMs !== cacheStat.mtimeMs || s.cacheSize !== cacheStat.size) return null;
  for (const [k, v] of Object.entries(expectedMeta)) {
    if (v !== undefined && s[k] !== v) return null;
  }
  if (!Array.isArray(s.rows) || !Array.isArray(s.records)) return null;
  const models = s.models || {};
  let rows = s.rows.map((r) => {
    if (r.fp) { r.footprint = {}; delete r.fp; }
    if (typeof r.pg === 'number') { r.pin_groups = Array.from({ length: r.pg }, () => ({})); delete r.pg; }
    if (typeof r.pm === 'string') { r.part_model = models[r.pm]; delete r.pm; }
    if (typeof r.pp === 'number') { r.part_pins = PIN_TEMPLATES[r.pp]; delete r.pp; }
    return r;
  });
  const popStat = fileStatSig(popularityFile);
  if (popStat.mtimeMs !== s.popularityMtimeMs || popStat.size !== s.popularitySize) {
    rows = withUsage(rows, readPopularity({ popularityFile }));
  }
  const records = s.records.map(hydrateRecord);
  return {
    rows,
    records,
    manifestSha256: s.manifestSha256,
    counts: s.counts,
    fetchedAt: s.fetchedAt,
    cacheSig: cacheStat.sig,
    popSig: popStat.sig,
    popularityApplied: popStat.mtimeMs === s.popularityMtimeMs && popStat.size === s.popularitySize,
  };
}

// ── 主缓存分块原子写与字节偏移单件索引 Sidecar ─────────────────────────────
function writeAllBuffers(fd, buffers) {
  let idx = 0;
  while (idx < buffers.length) {
    const slice = idx === 0 ? buffers : buffers.slice(idx);
    let written = writevSync(fd, slice);
    if (written <= 0) throw new Error('short write while writing catalog cache');
    while (idx < buffers.length && written >= buffers[idx].length) {
      written -= buffers[idx].length;
      idx += 1;
    }
    if (written > 0 && idx < buffers.length) {
      buffers[idx] = buffers[idx].subarray(written);
    }
  }
}

/**
 * 原子写出标准 JSON 缓存文件 `{ ...headerObj, rows }`，逐行分块写盘避免一次性构造 120MB 大字符串，
 * 并同步返回每一行在文件内的精确 UTF-8 `[byteOffset, byteLength]`，供 `*.get-index.json` 直接 `pread` 单行。
 * @param {string} file @param {object} headerObj @param {any[]} rows
 * @returns {Array<[number, number]>}
 */
export function writeCacheWithRowOffsets(file, headerObj, rows) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  const headerJson = JSON.stringify(headerObj);
  const prefixBuf = Buffer.from(headerJson === '{}' ? '{"rows":[' : `${headerJson.slice(0, -1)},"rows":[`, 'utf8');
  const commaBuf = Buffer.from(',', 'utf8');
  const suffixBuf = Buffer.from(']}', 'utf8');
  const offsets = new Array(rows.length);
  const batch = [prefixBuf];
  let batchBytes = prefixBuf.length;
  let offset = prefixBuf.length;
  const FLUSH_THRESHOLD = 4 * 1024 * 1024;
  let fd = -1;
  try {
    fd = openSync(tmp, 'w');
    for (let i = 0; i < rows.length; i += 1) {
      if (i > 0) {
        batch.push(commaBuf);
        batchBytes += 1;
        offset += 1;
      }
      const rowBuf = Buffer.from(JSON.stringify(rows[i]), 'utf8');
      offsets[i] = [offset, rowBuf.length];
      batch.push(rowBuf);
      batchBytes += rowBuf.length;
      offset += rowBuf.length;
      if (batchBytes >= FLUSH_THRESHOLD) {
        writeAllBuffers(fd, batch);
        batch.length = 0;
        batchBytes = 0;
      }
    }
    batch.push(suffixBuf);
    writeAllBuffers(fd, batch);
    closeSync(fd);
    fd = -1;
    renameRetry(tmp, file);
    return offsets;
  } catch (e) {
    if (fd >= 0) { try { closeSync(fd); } catch { /* ignore */ } }
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

function skipWs(buf, i) {
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x20 || b === 0x0A || b === 0x0D || b === 0x09) i += 1;
    else break;
  }
  return i;
}

function skipJsonString(buf, i) {
  i += 1;
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x5C) { i += 2; continue; }
    if (b === 0x22) return i + 1;
    i += 1;
  }
  return -1;
}

function skipJsonValue(buf, i) {
  i = skipWs(buf, i);
  if (i >= buf.length) return -1;
  const b = buf[i];
  if (b === 0x22) return skipJsonString(buf, i);
  if (b === 0x7B || b === 0x5B) {
    let depth = 0;
    while (i < buf.length) {
      const c = buf[i];
      if (c === 0x22) {
        i = skipJsonString(buf, i);
        if (i < 0) return -1;
        continue;
      }
      if (c === 0x7B || c === 0x5B) depth += 1;
      else if (c === 0x7D || c === 0x5D) {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
      i += 1;
    }
    return -1;
  }
  while (i < buf.length) {
    const c = buf[i];
    if (c === 0x2C || c === 0x7D || c === 0x5D || c === 0x20 || c === 0x0A || c === 0x0D || c === 0x09) return i;
    i += 1;
  }
  return i;
}

/** 扫描已有 JSON 缓存字节缓冲，定位顶层 `"rows":[ ... ]` 每个元素的精确 `[byteOffset, byteLength]`。 */
export function scanJsonRowsOffsets(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null;
  let i = skipWs(buf, 0);
  if (buf[i] !== 0x7B) return null;
  i += 1;
  while (i < buf.length) {
    i = skipWs(buf, i);
    if (buf[i] === 0x7D) return null;
    if (buf[i] !== 0x22) return null;
    const keyStart = i + 1;
    const keyEnd = skipJsonString(buf, i);
    if (keyEnd < 0) return null;
    const isRowsKey = (keyEnd - 1 - keyStart === 4)
      && buf[keyStart] === 0x72 && buf[keyStart + 1] === 0x6F
      && buf[keyStart + 2] === 0x77 && buf[keyStart + 3] === 0x73;
    i = skipWs(buf, keyEnd);
    if (buf[i] !== 0x3A) return null;
    i = skipWs(buf, i + 1);
    if (isRowsKey) {
      if (buf[i] !== 0x5B) return null;
      i += 1;
      const offsets = [];
      while (i < buf.length) {
        i = skipWs(buf, i);
        if (buf[i] === 0x5D) return offsets;
        const start = i;
        const end = skipJsonValue(buf, start);
        if (end < 0) return null;
        offsets.push([start, end - start]);
        i = skipWs(buf, end);
        if (buf[i] === 0x2C) { i += 1; continue; }
        if (buf[i] === 0x5D) return offsets;
        return null;
      }
      return null;
    }
    i = skipJsonValue(buf, i);
    if (i < 0) return null;
    i = skipWs(buf, i);
    if (buf[i] === 0x2C) { i += 1; continue; }
    if (buf[i] === 0x7D) return null;
    return null;
  }
  return null;
}

function sameStringArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function buildCompactGetSidecar(rows, offsets, meta, cacheStat) {
  const asArr = (x) => (Array.isArray(x) ? x : []);
  const partInfoByIdentity = new Map();
  const parts = [];
  const skus = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.sku_id) continue;
    const loc = offsets[i];
    if (!loc) return null;
    const id = row.part_model?.id || row.part_id || row.slug;
    if (!id) continue;
    const pm = row.part_model || {};
    const name = pm.display_name || pm.module || id;
    const chip = pm.chip || '';
    const aliases = asArr(pm.aliases).filter((a) => typeof a === 'string' && a !== id);
    const identity = row.part_id || row.slug || '';
    const defaultSkuKey = row.meta_ext?.default_sku_slug || row.meta_ext?.catalog_v5?.index?.default_sku || '';
    const extraKeys = [];
    for (const k of [row.id, row.slug, row.part_id]) {
      if (k && k !== id && !extraKeys.includes(k)) extraKeys.push(k);
    }
    const tuple = [id, name, chip, aliases, identity, loc[0], loc[1], defaultSkuKey];
    if (extraKeys.length) tuple.push(extraKeys);
    parts.push(tuple);
    if (identity) partInfoByIdentity.set(identity, { chip, aliases });
    if (!partInfoByIdentity.has(id)) partInfoByIdentity.set(id, { chip, aliases });
  }

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row.sku_id) continue;
    const loc = offsets[i];
    if (!loc) return null;
    const skuId = row.sku_id;
    const partId = row.part_id || '';
    const name = row.display_name || skuId;
    const pm = row.part_model || {};
    const pid = pm.id || row.part_id || row.slug;
    const chip = pm.chip || '';
    const aliases = asArr(pm.aliases).filter((a) => typeof a === 'string' && a !== pid);
    const parent = partId ? partInfoByIdentity.get(partId) : null;
    const chipField = parent && parent.chip === chip ? 0 : chip;
    const aliasesField = parent && sameStringArray(parent.aliases, aliases) ? 0 : aliases;
    const slug = row.slug && row.slug !== skuId ? row.slug : '';
    const rowId = row.id && row.id !== skuId && row.id !== row.slug ? row.id : '';
    const tuple = [skuId, partId, name, loc[0], loc[1], slug, chipField, aliasesField];
    if (rowId) tuple.push(rowId);
    skus.push(tuple);
  }

  return {
    version: GET_INDEX_VERSION,
    projectionRev: CATALOG_V5_PROJECTION_REV,
    ...meta,
    cacheMtimeMs: cacheStat.mtimeMs,
    cacheSize: cacheStat.size,
    parts,
    skus,
  };
}

export function writeGetSidecar(getIndexFile, cacheFile, rows, offsets, meta) {
  try {
    if (!Array.isArray(offsets) || offsets.length !== rows.length) return;
    const cacheStat = fileStatSig(cacheFile);
    if (!cacheStat.exists) return;
    const payload = buildCompactGetSidecar(rows, offsets, meta, cacheStat);
    if (!payload) return;
    writeAtomic(getIndexFile, JSON.stringify(payload));
  } catch { /* sidecar 写入失败不影响主功能 */ }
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

  const partRecords = [];
  for (const t of sidecar.parts) {
    const [id, name, chip, aliases, identity, offset, length, defaultSkuKey, extraKeys] = t;
    const loc = [offset, length];
    partMetaById.set(id, { offset, length, identity: identity || id, defaultSkuKey: defaultSkuKey || '' });
    if (identity) partInfoByIdentity.set(identity, { chip, aliases });
    if (!partInfoByIdentity.has(id)) partInfoByIdentity.set(id, { chip, aliases });
    registerRowKey(id, loc);
    if (identity) registerRowKey(identity, loc);
    if (Array.isArray(extraKeys)) for (const k of extraKeys) registerRowKey(k, loc);
    partRecords.push({
      id,
      name,
      chip,
      aliases: Array.isArray(aliases) ? aliases : [],
      identity: identity || id,
    });
  }

  const skuLookupRecords = [];
  for (const t of sidecar.skus) {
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
    skuLookupRecords.push({
      id: skuId,
      part_id: partId || null,
      name,
      chip,
      aliases,
    });
  }
  const lookupRecords = [...partRecords, ...skuLookupRecords];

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

export function readGetSidecar(getIndexFile, cacheFile, expectedMeta, source = 'api') {
  const cacheStat = fileStatSig(cacheFile);
  if (!cacheStat.exists) return null;
  let s;
  try { s = JSON.parse(readFileSync(getIndexFile, 'utf8')); } catch { return null; }
  if (!s || s.version !== GET_INDEX_VERSION || s.projectionRev !== CATALOG_V5_PROJECTION_REV) return null;
  if (s.cacheMtimeMs !== cacheStat.mtimeMs || s.cacheSize !== cacheStat.size) return null;
  for (const [k, v] of Object.entries(expectedMeta)) {
    if (v !== undefined && s[k] !== v) return null;
  }
  if (!Array.isArray(s.parts) || !Array.isArray(s.skus)) return null;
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

/** 缓存就是这一版：清单哈希、投影修订与环境都对上。 */
const isCurrent = (cache, release, lane) => Boolean(cache && cache.lane === lane && cache.projectionRev === CATALOG_V5_PROJECTION_REV && cache.manifestSha256 === release.pointer.manifest_sha256);

function touch(p) {
  try { writeAtomic(p.checkedFile, new Date().toISOString()); } catch { /* 下次再复验 */ }
}

/** 条目与紧凑记录随代码演进（成熟度规则、检索字段），每次从缓存的投影行重算，不必为此重下元件库。 */
export function indexOf(cache, extra = {}, popularity = null, source = 'api') {
  const rows = withUsage(cache.rows, popularity);
  const entries = entriesOf(rows);
  return {
    rows,
    records: [...entries.values()].map((e) => toRecord(e, source)),
    entries,
    skuEntries: skuEntriesOf(rows),
    manifestSha256: cache.manifestSha256,
    counts: cache.counts,
    ...extra,
  };
}

// ── 同步 ──────────────────────────────────────────────────────────────────
/**
 * 同步云端元件库：版本没变只续期；变了下载整包、核官方签名与全部记录后原子替换缓存。
 * 同一 API base 同时只有一个进程在拉；别人在拉就等它（最多到 deadline），拿到锁后再看一眼缓存，通常已是新版。
 * keys 只供进程内测试替换官方公钥表；命令行与环境变量都传不进来，生产路径只认官方公钥。
 * @param {{fetchImpl?:typeof fetch, deadline?:number, refresh?:boolean, onProgress?:(p:{received:number,total:number})=>void, keys?:Record<string,string>}} [opts]
 */
export async function syncApiCatalog(env, { fetchImpl = globalThis.fetch, deadline = Infinity, refresh = false, onProgress, keys } = {}) {
  const p = apiCachePaths(env);
  const left = () => (Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) : PACKAGE_TIMEOUT_MS);
  const run = async () => {
    const release = await fetchRelease(env, { fetchImpl, timeoutMs: Math.min(RELEASE_TIMEOUT_MS, left()) });
    const popularityStatus = await refreshPopularity(env, p, { fetchImpl, timeoutMs: Math.min(RELEASE_TIMEOUT_MS, left()) });
    const raw = readCacheRaw(p);
    const cache = raw?.cache ?? null;
    if (!refresh && isCurrent(cache, release, p.lane)) {
      touch(p);
      const pop = readPopularity(p);
      const idx = indexOf(cache, { status: 'current', popularity: popularityStatus, fetchedAt: cache.fetchedAt, lane: cache.lane, projectionRev: cache.projectionRev }, pop);
      const cacheSig = fileStatSig(p.cacheFile).sig;
      const popSig = fileStatSig(p.popularityFile).sig;
      if (cacheSig !== '0:0') {
        memCacheSet(`api:full:${p.cacheFile}:${cacheSig}:${popSig}`, idx);
        const meta = { base: p.base, lane: p.lane, manifestSha256: cache.manifestSha256, counts: cache.counts, fetchedAt: cache.fetchedAt };
        writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, idx.rows, idx.records, meta);
        if (!readGetSidecar(p.getIndexFile, p.cacheFile, { base: p.base, lane: p.lane }, 'api')) {
          writeGetSidecar(p.getIndexFile, p.cacheFile, cache.rows, scanJsonRowsOffsets(raw.rawBuf), meta);
        }
      }
      return idx;
    }
    const bytes = await downloadPackage(release, { fetchImpl, onProgress, signal: AbortSignal.timeout(Math.min(PACKAGE_TIMEOUT_MS, left())) });
    const { trust, bundle } = openCatalogPackage(bytes, { lane: p.lane, primitives, keys });
    if (trust.kind !== 'official') throw catalogError('PARTS_CATALOG_UNTRUSTED', `cloud catalog signature rejected: ${trust.reason}`);
    if (trust.keyId !== release.pointer.signature.key_id) throw catalogError('PARTS_CATALOG_UNTRUSTED', 'cloud catalog signing key does not match its release record');
    if (bundle.manifestSha256 !== release.pointer.manifest_sha256) throw catalogError('PARTS_CATALOG_UNTRUSTED', 'cloud catalog package does not match its release record');
    const rows = projectBundle(bundle);
    const header = { version: CACHE_VERSION, base: p.base, lane: p.lane, manifestSha256: bundle.manifestSha256, projectionRev: CATALOG_V5_PROJECTION_REV, counts: { parts: bundle.parts.length, skus: bundle.skus.length }, fetchedAt: new Date().toISOString() };
    const fresh = { ...header, rows };
    let offsets = null;
    try { offsets = writeCacheWithRowOffsets(p.cacheFile, header, rows); touch(p); } catch { /* 缓存不可写不影响本次结果 */ }
    const idx = indexOf(fresh, { status: 'complete', popularity: popularityStatus, fetchedAt: fresh.fetchedAt, lane: fresh.lane, projectionRev: fresh.projectionRev }, readPopularity(p));
    const cacheSig = fileStatSig(p.cacheFile).sig;
    const popSig = fileStatSig(p.popularityFile).sig;
    if (cacheSig !== '0:0') {
      memCacheSet(`api:full:${p.cacheFile}:${cacheSig}:${popSig}`, idx);
      const meta = { base: p.base, lane: p.lane, manifestSha256: fresh.manifestSha256, counts: fresh.counts, fetchedAt: fresh.fetchedAt };
      writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, idx.rows, idx.records, meta);
      if (offsets) writeGetSidecar(p.getIndexFile, p.cacheFile, rows, offsets, meta);
    }
    return idx;
  };
  try {
    return await withLock(p.lockFile, run, { waitMs: Number.isFinite(deadline) ? left() : LOCK_STALE_MS, staleMs: LOCK_STALE_MS, pollMs: 250 });
  } catch (e) {
    if (e.code === 'LOCK_TIMEOUT') throw catalogError('PARTS_CATALOG_SYNCING', 'another iterx process is downloading the parts catalog');
    throw e;
  }
}

/** 是否有进程正在下载元件库（状态展示用，不发请求）。 */
export function readSyncStatus(env) {
  return { running: Boolean(lockHolder(apiCachePaths(env).lockFile, LOCK_STALE_MS)) };
}

/** 派生脱离父进程的 `iterx parts sync` 在后台拉完新版（ITERX_PARTS_BACKGROUND=0 关闭）。 */
export function startBackgroundSync(env, { spawnImpl = spawn } = {}) {
  if (env.ITERX_PARTS_BACKGROUND === '0') return false;
  try {
    const bin = fileURLToPath(new URL('../../bin/iterx.mjs', import.meta.url));
    const child = spawnImpl(process.execPath, [bin, 'parts', 'sync', '--json'], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env, ITERX_PROGRESS: '0' } });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch { return false; }
}

/**
 * 打开云端元件库索引：缓存一小时内直接用；过期问一次版本，没变续期，变了先用旧缓存并在后台拉新版；
 * 没有缓存就在 budgetMs 内前台下载，超时交给后台并抛 PARTS_CATALOG_SYNCING。fetchImpl 被注入（测试）时不派生后台进程。
 * - `searchOnly: true` 优先命中进程内 LRU 与紧凑 sidecar（`*.search-index.json`），冷启免读 40MB+ 全量投影 JSON；
 * - `lazyEntries: true` 按需构建轻量 lookup（免对 8,835 行全量做 normalize/computeMaturity）。
 */
export async function loadApiIndex(env, { refresh = false, fetchImpl, budgetMs = Infinity, onProgress, now = Date.now(), background = true, spawnImpl, searchOnly = false, lazyEntries = false } = {}) {
  const p = apiCachePaths(env);
  const bg = () => (background && !fetchImpl ? startBackgroundSync(env, spawnImpl ? { spawnImpl } : undefined) : false);
  fetchImpl = fetchImpl || globalThis.fetch;

  const returnWithMeta = (base, stale) => ({
    ...base,
    cached: true,
    complete: true,
    ...(stale ? { stale: { fetchedAt: base.fetchedAt, ...stale } } : {}),
  });

  if (!refresh) {
    const cacheSig = fileStatSig(p.cacheFile).sig;
    const popSig = fileStatSig(p.popularityFile).sig;
    const lazySearchInput = () => {
      const sidecar = readSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, { base: p.base, lane: p.lane });
      if (sidecar) return { rows: sidecar.rows, records: sidecar.records };
      const raw = readCacheRaw(p);
      if (!raw) return null;
      const full = indexOf(raw.cache, { fetchedAt: raw.cache.fetchedAt, lane: raw.cache.lane, projectionRev: raw.cache.projectionRev }, readPopularity(p));
      writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, full.rows, full.records, { base: p.base, lane: p.lane, manifestSha256: raw.cache.manifestSha256, counts: raw.cache.counts, fetchedAt: raw.cache.fetchedAt });
      return { rows: full.rows, records: full.records };
    };
    let base = cacheSig !== '0:0' ? memCacheGet(`api:full:${p.cacheFile}:${cacheSig}:${popSig}`) : undefined;
    if (!base && searchOnly && cacheSig !== '0:0') {
      base = memCacheGet(`api:search:${p.cacheFile}:${cacheSig}:${popSig}`);
    }
    if (!base && lazyEntries && !searchOnly && cacheSig !== '0:0') {
      base = memCacheGet(`api:lazy:${p.cacheFile}:${cacheSig}:${popSig}`);
    }
    if (!base && lazyEntries && !searchOnly && cacheSig !== '0:0') {
      const getSidecar = readGetSidecar(p.getIndexFile, p.cacheFile, { base: p.base, lane: p.lane }, 'api');
      if (getSidecar) {
        base = {
          lookup: getSidecar.lookup,
          records: getSidecar.records,
          getSearchInput: lazySearchInput,
          manifestSha256: getSidecar.manifestSha256,
          counts: getSidecar.counts,
          fetchedAt: getSidecar.fetchedAt,
          lane: p.lane,
          projectionRev: CATALOG_V5_PROJECTION_REV,
        };
        memCacheSet(`api:lazy:${p.cacheFile}:${cacheSig}:${popSig}`, base);
      }
    }
    if (!base && searchOnly && cacheSig !== '0:0') {
      const sidecar = readSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, { base: p.base, lane: p.lane });
      if (sidecar) {
        base = {
          rows: sidecar.rows,
          records: sidecar.records,
          manifestSha256: sidecar.manifestSha256,
          counts: sidecar.counts,
          fetchedAt: sidecar.fetchedAt,
          lane: p.lane,
          projectionRev: CATALOG_V5_PROJECTION_REV,
        };
        if (!sidecar.popularityApplied) {
          writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, base.rows, base.records, { base: p.base, lane: p.lane, manifestSha256: base.manifestSha256, counts: base.counts, fetchedAt: base.fetchedAt });
        }
        memCacheSet(`api:search:${p.cacheFile}:${cacheSig}:${popSig}`, base);
      }
    }

    if (!base) {
      const raw = readCacheRaw(p);
      const rawCache = raw?.cache ?? null;
      if (rawCache) {
        const pop = readPopularity(p);
        const meta = { base: p.base, lane: p.lane, manifestSha256: rawCache.manifestSha256, counts: rawCache.counts, fetchedAt: rawCache.fetchedAt };
        if (lazyEntries && !searchOnly) {
          const rows = withUsage(rawCache.rows, pop);
          const lookup = buildRowLookup(rows, 'api');
          base = {
            rows,
            lookup,
            records: lookup.lookupRecords,
            manifestSha256: rawCache.manifestSha256,
            counts: rawCache.counts,
            fetchedAt: rawCache.fetchedAt,
            lane: rawCache.lane,
            projectionRev: rawCache.projectionRev,
          };
          if (cacheSig !== '0:0') {
            memCacheSet(`api:lazy:${p.cacheFile}:${cacheSig}:${popSig}`, base);
            writeGetSidecar(p.getIndexFile, p.cacheFile, rawCache.rows, scanJsonRowsOffsets(raw.rawBuf), meta);
          }
        } else {
          const full = indexOf(rawCache, { fetchedAt: rawCache.fetchedAt, lane: rawCache.lane, projectionRev: rawCache.projectionRev }, pop);
          if (cacheSig !== '0:0') {
            memCacheSet(`api:full:${p.cacheFile}:${cacheSig}:${popSig}`, full);
            writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, full.rows, full.records, meta);
            writeGetSidecar(p.getIndexFile, p.cacheFile, rawCache.rows, scanJsonRowsOffsets(raw.rawBuf), meta);
          }
          base = full;
        }
      }
    }

    if (base) {
      const checkedAt = readCheckedAt(p, base.fetchedAt);
      if (base.lane === p.lane && base.projectionRev === CATALOG_V5_PROJECTION_REV && now - checkedAt < API_TTL_MS) {
        return returnWithMeta(base);
      }
      try {
        const release = await fetchRelease(env, { fetchImpl, timeoutMs: Math.min(RELEASE_TIMEOUT_MS, budgetMs) });
        await refreshPopularity(env, p, { fetchImpl, timeoutMs: Math.min(RELEASE_TIMEOUT_MS, budgetMs) });
        const newPopSig = fileStatSig(p.popularityFile).sig;
        if (newPopSig !== popSig && base.rows) {
          // 常用度刚刷新：只对当前行重挂 usage，免重解析主缓存
          const pop = readPopularity(p);
          const rows = withUsage(base.rows, pop);
          base = base.entries
            ? indexOf({ ...base, rows }, { fetchedAt: base.fetchedAt, lane: base.lane, projectionRev: base.projectionRev }, pop)
            : { ...base, rows, ...(base.lookup ? { lookup: buildRowLookup(rows, 'api') } : {}) };
          if (cacheSig !== '0:0') {
            const tag = base.entries ? 'full' : (base.lookup ? 'lazy' : 'search');
            memCacheSet(`api:${tag}:${p.cacheFile}:${cacheSig}:${newPopSig}`, base);
            if (base.records && !base.lookup) {
              writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, base.rows, base.records, { base: p.base, lane: p.lane, manifestSha256: base.manifestSha256, counts: base.counts, fetchedAt: base.fetchedAt });
            }
          }
        }
        if (isCurrent(base, release, p.lane)) { touch(p); return returnWithMeta(base); }
        return returnWithMeta(base, { reason: 'changed', background: readSyncStatus(env).running || bg() });
      } catch (e) {
        return returnWithMeta(base, { reason: e.code === 'PARTS_LOGIN_REQUIRED' ? 'login_required' : 'unverified', error: e.message });
      }
    }
  }

  const started = Date.now();
  try {
    const r = await syncApiCatalog(env, { fetchImpl, refresh, onProgress, deadline: Number.isFinite(budgetMs) ? started + budgetMs : Infinity });
    return { ...r, cached: false, complete: true };
  } catch (e) {
    const fallback = readCache(p);
    if (fallback) {
      const idx = indexOf(fallback, { cached: true, complete: true, stale: { fetchedAt: fallback.fetchedAt, reason: 'refresh_incomplete', error: e.message } }, readPopularity(p));
      return idx;
    }
    const timedOut = e.code === 'PARTS_CATALOG_SYNCING' || e.name === 'TimeoutError' || e.name === 'AbortError';
    if (!timedOut) throw e;
    throw catalogError('PARTS_CATALOG_SYNCING', `parts catalog download still in progress after ${Math.round((Date.now() - started) / 1000)}s`, { progress: { background: readSyncStatus(env).running || bg() } });
  }
}
