/**
 * [INPUT]: 依赖 ../generated/cli-core.generated.js（shared 生成的读包、验签、清单与记录校验、旧格式投影）、./catalog.mjs 的 toRecord/cacheDir、
 *          core/capabilities 的 authState、core/config 的 DEFAULT_API_BASE、core/fsx 的 writeAtomic/withLock/lockHolder、node:crypto 与 node:zlib。
 * [OUTPUT]: 对外提供云端元件库数据源：apiBase/catalogLane/apiCachePaths/syncApiCatalog/loadApiIndex/readSyncStatus/startBackgroundSync/extractSkuPitchMm/normalizeApiPart/resolveProcurement，
 *           以及与本地制作验证包（bundle.mjs）共用的 primitives/projectBundle/indexOf/readPopularity；型号选型记录与 SKU 查询表分开，型号详情聚合关联商品采购链接。
 *           核对版本时顺带刷新真实使用聚合（/v1/catalog-cloud/popularity，单独缓存，读取时挂到索引行参与常用度，失败保留上一份并在 sync 结果里如实报告）。
 *           版本与包请求拒绝重定向，只允许 HTTPS 或本机回环 HTTP；完整校验发布指针并绑定签名 key_id。
 * [POS]: parts 的 v5 云端数据源，与桌面端同一条路：登录后经 /v1/catalog-cloud/release?contract=visual-pin-map-v3 取当前签名版本与私有桶限时地址，
 *        下载 .iterxlib → openCatalogPackage 核官方签名、清单哈希与全部记录 → projectCatalogV5Rows 投影成旧格式行（任一行不过旧传输合同整包拒收，与桌面导入同一规则）、型号行挂 v5 索引行（withCatalogIndexRow，与桌面目录同一规则）→ 缓存投影行；条目与紧凑记录读取时由行推出。
 *        读包、校验与投影全部来自 shared 生成产物，本文件只做网络、缓存与锁；被 service.mjs、commands/parts、commands/doctor 消费。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { CATALOG_V5_PROJECTION_REV, CatalogPopularitySchema, assertCatalogV5ProjectionComplete, catalogUsageByPart, openCatalogPackage, projectCatalogV5Rows, withCatalogIndexRow, withCatalogUsage } from '../generated/cli-core.generated.js';
import { cacheDir, toRecord } from './catalog.mjs';
import { authState } from '../core/capabilities.mjs';
import { DEFAULT_API_BASE } from '../core/config.mjs';
import { writeAtomic, withLock, lockHolder } from '../core/fsx.mjs';

export const API_TTL_MS = 60 * 60 * 1000;
/** 4：缓存投影行本身（型号行挂 v5 索引行、商品行原样），选型引擎与桌面端同一输入；条目读取时由行推出。 */
const CACHE_VERSION = 4;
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
  return { base, lane: catalogLane(env), cacheFile: join(dir, `parts-v5-${h}.json`), checkedFile: join(dir, `parts-v5-${h}.checked`), lockFile: join(dir, `parts-v5-${h}.lock`), popularityFile: join(dir, `parts-v5-${h}.popularity.json`) };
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

function readCache(p) {
  try {
    const c = JSON.parse(readFileSync(p.cacheFile, 'utf8'));
    if (c.version !== CACHE_VERSION || c.base !== p.base || !Array.isArray(c.rows)) return null;
    let checkedAt = Date.parse(c.fetchedAt);
    try { const t = Date.parse(readFileSync(p.checkedFile, 'utf8').trim()); if (t > checkedAt) checkedAt = t; } catch { /* 没有复验记录 */ }
    return { ...c, checkedAt };
  } catch { return null; }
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
    const cache = readCache(p);
    if (!refresh && isCurrent(cache, release, p.lane)) { touch(p); return indexOf(cache, { status: 'current', popularity: popularityStatus }, readPopularity(p)); }
    const bytes = await downloadPackage(release, { fetchImpl, onProgress, signal: AbortSignal.timeout(Math.min(PACKAGE_TIMEOUT_MS, left())) });
    const { trust, bundle } = openCatalogPackage(bytes, { lane: p.lane, primitives, keys });
    if (trust.kind !== 'official') throw catalogError('PARTS_CATALOG_UNTRUSTED', `cloud catalog signature rejected: ${trust.reason}`);
    if (trust.keyId !== release.pointer.signature.key_id) throw catalogError('PARTS_CATALOG_UNTRUSTED', 'cloud catalog signing key does not match its release record');
    if (bundle.manifestSha256 !== release.pointer.manifest_sha256) throw catalogError('PARTS_CATALOG_UNTRUSTED', 'cloud catalog package does not match its release record');
    const fresh = { version: CACHE_VERSION, base: p.base, lane: p.lane, manifestSha256: bundle.manifestSha256, projectionRev: CATALOG_V5_PROJECTION_REV, counts: { parts: bundle.parts.length, skus: bundle.skus.length }, fetchedAt: new Date().toISOString(), rows: projectBundle(bundle) };
    try { writeAtomic(p.cacheFile, JSON.stringify(fresh)); touch(p); } catch { /* 缓存不可写不影响本次结果 */ }
    return indexOf(fresh, { status: 'complete', popularity: popularityStatus }, readPopularity(p));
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
 */
export async function loadApiIndex(env, { refresh = false, fetchImpl, budgetMs = Infinity, onProgress, now = Date.now(), background = true, spawnImpl } = {}) {
  const p = apiCachePaths(env);
  const bg = () => (background && !fetchImpl ? startBackgroundSync(env, spawnImpl ? { spawnImpl } : undefined) : false);
  fetchImpl = fetchImpl || globalThis.fetch;
  const cache = readCache(p);
  const fromCache = (stale) => indexOf(cache, { cached: true, complete: true, ...(stale ? { stale: { fetchedAt: cache.fetchedAt, ...stale } } : {}) }, readPopularity(p));
  if (cache && !refresh) {
    if (cache.lane === p.lane && cache.projectionRev === CATALOG_V5_PROJECTION_REV && now - cache.checkedAt < API_TTL_MS) return fromCache();
    try {
      const release = await fetchRelease(env, { fetchImpl, timeoutMs: Math.min(RELEASE_TIMEOUT_MS, budgetMs) });
      await refreshPopularity(env, p, { fetchImpl, timeoutMs: Math.min(RELEASE_TIMEOUT_MS, budgetMs) });
      if (isCurrent(cache, release, p.lane)) { touch(p); return fromCache(); }
      return fromCache({ reason: 'changed', background: readSyncStatus(env).running || bg() });
    } catch (e) {
      return fromCache({ reason: e.code === 'PARTS_LOGIN_REQUIRED' ? 'login_required' : 'unverified', error: e.message });
    }
  }
  const started = Date.now();
  try {
    const r = await syncApiCatalog(env, { fetchImpl, refresh, onProgress, deadline: Number.isFinite(budgetMs) ? started + budgetMs : Infinity });
    return { ...r, cached: false, complete: true };
  } catch (e) {
    if (cache) return fromCache({ reason: 'refresh_incomplete', error: e.message });
    const timedOut = e.code === 'PARTS_CATALOG_SYNCING' || e.name === 'TimeoutError' || e.name === 'AbortError';
    if (!timedOut) throw e;
    throw catalogError('PARTS_CATALOG_SYNCING', `parts catalog download still in progress after ${Math.round((Date.now() - started) / 1000)}s`, { progress: { background: readSyncStatus(env).running || bg() } });
  }
}
