/**
 * [INPUT]: 按需懒加载 ../generated/cli-core.generated.js（shared 生成的读包、验签、清单与记录校验、旧格式投影、常用度校验与选型索引构建，热路径/IXS5 缓存命中时零加载）、./catalog.mjs 的 toRecord/cacheDir、
 *          ./cache-meta.mjs 的 CATALOG_V5_PROJECTION_REV 与路径/签名工具、core/capabilities 的 authState、core/config 的 DEFAULT_API_BASE、core/fsx 的 writeAtomic/withLock/lockHolder、node:crypto 与 node:zlib。
 * [OUTPUT]: 对外提供云端元件库数据源：apiBase/catalogLane/apiCachePaths/syncApiCatalog/loadApiIndex/readSyncStatus/startBackgroundSync/extractSkuPitchMm/normalizeApiPart/resolveProcurement，
 *           以及与本地制作验证包（bundle.mjs）共用的 primitives/projectBundle/indexOf/readPopularity、二级内存与紧凑检索/单件偏移索引 sidecar 缓存（memCacheGet/memCacheSet/writeSearchSidecar/readSearchSidecar/writeCacheWithRowOffsets/scanJsonRowsOffsets/writeGetSidecar/readGetSidecar/fileStatSig）及按需单件查找（buildRowLookup）。
 *           型号选型记录与 SKU 查询表分开，型号详情聚合关联商品采购链接。
 *           核对版本时顺带刷新真实使用聚合（/v1/catalog-cloud/popularity，单独缓存，读取时挂到索引行参与常用度，失败保留上一份并在 sync 结果里如实报告）。
 *           版本与包请求拒绝重定向，只允许 HTTPS 或本机回环 HTTP；完整校验发布指针并绑定签名 key_id。
 * [POS]: parts 的 v5 云端数据源，与桌面端同一条路：登录后经 /v1/catalog-cloud/release?contract=visual-pin-map-v3 取当前签名版本与私有桶限时地址，
 *        下载 .iterxlib → openCatalogPackage 核官方签名、清单哈希与全部记录 → projectCatalogV5Rows 投影成旧格式行（任一行不过旧传输合同整包拒收，与桌面导入同一规则）、型号行挂 v5 索引行（withCatalogIndexRow，与桌面目录同一规则）→ 缓存投影行；条目与紧凑记录读取时由行推出。
 *        读包、校验与投影全部来自 shared 生成产物（按需懒加载），本文件只做网络、缓存（含 IXS5 列式 V8 检索索引与行定界 JSON 缓存）与锁；被 service.mjs、commands/parts、commands/doctor 消费。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writevSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createPublicKey, hash as cryptoHash, verify } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { deserialize as v8Deserialize, serialize as v8Serialize } from 'node:v8';
import { fileURLToPath } from 'node:url';
import { toRecord } from './catalog.mjs';
import { CATALOG_V5_PROJECTION_REV, apiBase, catalogLane, apiCachePaths, fileStatSig, readSyncStatus, readSidecarHeader, readCacheSummaryFast } from './cache-meta.mjs';
import { extractSkuPitchMm, normalizeApiPart, resolveProcurement, buildRowLookup, readGetSidecar } from './get-sidecar.mjs';
import { authState } from '../core/capabilities.mjs';
import { writeAtomic, renameRetry, withLock, lockHolder } from '../core/fsx.mjs';

export { apiBase, catalogLane, apiCachePaths, fileStatSig, readSyncStatus, extractSkuPitchMm, normalizeApiPart, resolveProcurement, buildRowLookup, readGetSidecar };

const req = createRequire(import.meta.url);
let cliCore = null;
function getCliCoreSync() {
  if (!cliCore) cliCore = req('../generated/cli-core.generated.js');
  return cliCore;
}
async function getCliCoreAsync() {
  if (!cliCore) cliCore = await import('../generated/cli-core.generated.js');
  return cliCore;
}

export const API_TTL_MS = 60 * 60 * 1000;
/** 4：缓存投影行本身（型号行挂 v5 索引行、商品行原样），选型引擎与桌面端同一输入；条目读取时由行推出。 */
const CACHE_VERSION = 4;
/** 4：紧凑检索索引 sidecar 版本（含 searchParts 最小行/记录、pin_groups 形状、准入摘要、安装姿态、销量索引与 integration_role/DocFacets 消歧字段，不含大体积 part_pins/part_model 全量树）。 */
const SEARCH_INDEX_VERSION = 4;
/** 1：单件按需字节偏移索引 sidecar 版本（按 part_id / sku_id / 别名直查主缓存行字节区间，免全量解析 120MB JSON）。 */
const GET_INDEX_VERSION = 1;
const MAX_MEM_CACHE = 4;
const MEM_CACHE = new Map();
const PRODUCTION_ORIGIN = 'https://api.iterx.ai';
const CATALOG_CLIENT_CONTRACT = 'visual-pin-map-v3';
const RELEASE_TIMEOUT_MS = 15_000;
/** 下载不限总时长，只在这么久没有任何数据时判定卡死。 */
const PACKAGE_IDLE_MS = 60_000;
/** 精简包现行约 10MB；留足余量又挡住异常响应。 */
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
/** 持锁进程活着就不回收（下载多久都行），只防死进程留下的锁被复用的 pid 顶住。 */
const LOCK_STALE_MS = 5 * 60_000;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** shared 客户端核心需要的 Node 底层能力。 */
export const primitives = {
  sha256: (bytes) => cryptoHash('sha256', bytes, 'hex'),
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
  const { CatalogPopularitySchema } = await getCliCoreAsync();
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
  let parsed;
  try { parsed = JSON.parse(readFileSync(p.popularityFile, 'utf8')); } catch { return null; }
  try {
    const { CatalogPopularitySchema } = getCliCoreSync();
    const r = CatalogPopularitySchema.safeParse(parsed);
    return r.success ? r.data : null;
  } catch { return null; }
}

/** 型号行的索引行挂上真实使用人数（运行时补充，缓存里的投影行不变）。 */
function withUsage(rows, popularity) {
  if (!popularity?.parts?.length) return rows;
  const { catalogUsageByPart, withCatalogUsage } = getCliCoreSync();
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
  const total = release.pointer.package.bytes;
  const idle = new AbortController();
  let received = 0;
  let timer;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(catalogError('PARTS_API_UNAVAILABLE', `catalog package download stalled: no data for ${PACKAGE_IDLE_MS / 1000} s after ${received}/${total} bytes`)), PACKAGE_IDLE_MS);
  };
  alive();
  try {
    return await readPackage(release, { fetchImpl, signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal, onProgress: (p) => { received = p.received; alive(); onProgress?.(p); } });
  } catch (e) {
    throw idle.signal.aborted ? idle.signal.reason : e;
  } finally { clearTimeout(timer); }
}

/** 逐块读满登记的字节数并核对摘要。 */
async function readPackage(release, { fetchImpl, signal, onProgress }) {
  const expected = release.pointer.package;
  const res = await fetchImpl(release.package_url, { signal, redirect: 'error' });
  if (!res.ok || !res.body) throw catalogError('PARTS_API_UNAVAILABLE', `catalog package download failed: HTTP ${res.status}`, { status: res.status });
  const bytes = new Uint8Array(expected.bytes);
  let received = 0;
  for await (const chunk of res.body) {
    if (received + chunk.byteLength > expected.bytes) throw catalogError('PARTS_CATALOG_UNTRUSTED', `catalog package is larger than its release record (${expected.bytes} bytes)`);
    bytes.set(chunk, received);
    received += chunk.byteLength;
    onProgress({ received, total: expected.bytes });
  }
  if (received !== expected.bytes) throw catalogError('PARTS_CATALOG_UNTRUSTED', `catalog package size mismatch: ${received}/${expected.bytes}`);
  if (primitives.sha256(bytes) !== expected.sha256) throw catalogError('PARTS_CATALOG_UNTRUSTED', 'catalog package does not match its release record');
  return bytes;
}

// ── 投影与索引 ────────────────────────────────────────────────────────────

/**
 * 整包投影一次（shared projectCatalogV5Rows：不过旧传输合同的行整包拒收，与桌面导入同一规则）；
 * 型号行挂上 v5 索引行（与桌面目录同一规则，模块版本号不进缓存）。云端包与本地制作验证包共用。
 */
export function projectBundle(bundle) {
  const { assertCatalogV5ProjectionComplete, projectCatalogV5Rows, withCatalogIndexRow } = getCliCoreSync();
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

/** 读取云端缓存摘要（优先命中轻量 sidecar 头部，避免解析 120MB 主缓存或数 MB sidecar 正文）。 */
export function readCacheSummary(env) {
  const fast = readCacheSummaryFast(env);
  if (fast.hit) return fast.summary;
  const p = apiCachePaths(env);
  const c = readCache(p);
  if (!c) return null;
  return { base: p.base, lane: c.lane ?? p.lane, manifest: c.manifestSha256?.slice(0, 12), parts: c.counts?.parts ?? 0, skus: c.counts?.skus ?? 0, fetchedAt: c.fetchedAt, cacheFile: p.cacheFile };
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
  'subcategory_name_en', 'aliases', 'chip', 'buses', 'search_text', 'star_specs',
  'input_v', 'logic_v', 'sku_count', 'default_sku', 'sales_min', 'sales_effective',
  'sales_shared_parts', 'sales_checked_at', 'pool_grade', 'can_wire', 'can_flash',
  'can_simulate', 'has_3d', 'can_board', 'usage_users', 'board_src', 'integration_role',
];
const SELECTION_MOUNT_META_FIELDS = [
  'mount', 'default_mount', 'pin_directions', 'default_pin_directions',
  'available_pin_directions', 'pin_mounting_warnings',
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

function sameValueShallow(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!sameValueShallow(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i += 1) {
    const k = ka[i];
    if (!Object.prototype.hasOwnProperty.call(b, k) || !sameValueShallow(a[k], b[k])) return false;
  }
  return true;
}

function sameCompactModel(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  for (let i = 0; i < COMPACT_MODEL_KEYS.length; i += 1) {
    const k = COMPACT_MODEL_KEYS[i];
    if (!sameValueShallow(a[k], b[k])) return false;
  }
  return sameValueShallow(a.interfaces, b.interfaces);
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
  const { extractRowSelectionAdmission } = getCliCoreSync();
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
    const admission = extractRowSelectionAdmission(r);
    const me = {};
    if (r.meta_ext && typeof r.meta_ext === 'object') {
      if (r.meta_ext.firmware_board !== undefined) me.firmware_board = r.meta_ext.firmware_board;
      if (typeof r.meta_ext.default_sku_slug === 'string' && r.meta_ext.default_sku_slug.trim()) {
        me.default_sku_slug = r.meta_ext.default_sku_slug.trim();
      }
      if (r.meta_ext.bundled_reference_only === true) me.bundled_reference_only = true;
      for (const mk of SELECTION_MOUNT_META_FIELDS) {
        if (r.meta_ext[mk] !== undefined) me[mk] = r.meta_ext[mk];
      }
      if (typeof r.meta_ext.variant?.pin_orientation === 'string' && r.meta_ext.variant.pin_orientation) {
        me.variant = { pin_orientation: r.meta_ext.variant.pin_orientation };
      }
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
    }
    if (admission) {
      me.admission = admission;
      if (admission.bundled_reference_only) me.bundled_reference_only = true;
    }
    if (Object.keys(me).length) out.meta_ext = me;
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

/** 附属索引只为当前投影修订而写：旧投影的行若盖上当前修订号，过期缓存就会被当成最新，永远不再重建。 */
const projectedByCurrentRev = (meta) => (meta.projectionRev ?? CATALOG_V5_PROJECTION_REV) === CATALOG_V5_PROJECTION_REV;

export function writeSearchSidecar(sidecarFile, cacheFile, popularityFile, rows, records, meta) {
  if (!projectedByCurrentRev(meta)) return;
  try {
    const cacheStat = fileStatSig(cacheFile);
    if (!cacheStat.exists) return;
    const popStat = fileStatSig(popularityFile);
    writeAtomic(sidecarFile, JSON.stringify(buildCompactSearchSidecar(rows, records, meta, cacheStat, popStat)));
  } catch { /* sidecar 写入失败不影响主功能 */ }
}

const SEARCH_V8_MAGIC = Buffer.from('IXS5');
const CAN_WIRE_DEC = [null, false, true];

function v8SidecarPath(sidecarFile) {
  return sidecarFile.endsWith('.json') ? `${sidecarFile.slice(0, -5)}.v8` : `${sidecarFile}.v8`;
}

function readExactSync(fd, buf, len, pos) {
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  return got;
}

function readSearchV8Sidecar(v8File, cacheStat, popStat, expectedMeta) {
  let lightBuf;
  let lightLen = 0;
  let fd = -1;
  try {
    fd = openSync(v8File, 'r');
    const st = fstatSync(fd);
    if (st.size < 8) return null;
    const hdr = Buffer.allocUnsafe(8);
    if (readExactSync(fd, hdr, 8, 0) !== 8 || !hdr.subarray(0, 4).equals(SEARCH_V8_MAGIC)) return null;
    lightLen = hdr.readUInt32LE(4);
    if (lightLen === 0 || 8 + lightLen > st.size) return null;
    lightBuf = Buffer.allocUnsafe(lightLen);
    if (readExactSync(fd, lightBuf, lightLen, 8) !== lightLen) return null;
  } catch {
    return null;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ }
  }
  let s;
  try { s = v8Deserialize(lightBuf); } catch { return null; }
  if (!s || s.version !== SEARCH_INDEX_VERSION || s.projectionRev !== CATALOG_V5_PROJECTION_REV || s.v8Version !== process.versions.v8) return null;
  if (s.cacheMtimeMs !== cacheStat.mtimeMs || s.cacheSize !== cacheStat.size) return null;
  if (s.popularityMtimeMs !== popStat.mtimeMs || s.popularitySize !== popStat.size) return null;
  for (const k in expectedMeta) {
    if (expectedMeta[k] !== undefined && s[k] !== expectedMeta[k]) return null;
  }
  const n = s.n;
  const piCount = s.piCount;
  const recCount = s.recCount;
  const skCount = s.sharedKeywordCount;
  const sdCount = s.sharedDetailCount;
  if (!Number.isInteger(n) || n < 0 || !Number.isInteger(piCount) || piCount < 0 || !Number.isInteger(recCount) || recCount < 0) return null;
  if (!Number.isInteger(skCount) || skCount < 0 || !Number.isInteger(sdCount) || sdCount < 0) return null;
  if (!(s.flags instanceof Uint8Array) || !(s.qualities instanceof Float64Array) || !Array.isArray(s.kindList) || !(s.kindIds instanceof Uint16Array) || !Array.isArray(s.facetList) || !(s.facetIds instanceof Uint32Array)) return null;
  for (let i = 0; i < s.facetList.length; i++) {
    const f = s.facetList[i];
    if (!f || typeof f !== 'object' || typeof f.integrationRole !== 'string' || typeof f.subtypeMask !== 'number' || typeof f.detailSubtypeMask !== 'number') return null;
  }
  if (!Array.isArray(s.admissionList) || !(s.admissionIds instanceof Uint16Array) || s.admissionIds.length !== n) return null;
  if (!(s.salesCompletenessDeltas instanceof Float64Array) || s.salesCompletenessDeltas.length !== n) return null;
  if (!(s.exactLookupSalesBoosts instanceof Float64Array) || s.exactLookupSalesBoosts.length !== n) return null;
  if (!(s.identityIds instanceof Int32Array) || s.identityIds.length !== n || !(s.sharedKeywordIds instanceof Int32Array) || s.sharedKeywordIds.length !== n || !(s.sharedDetailIds instanceof Int32Array) || s.sharedDetailIds.length !== n) return null;
  if (!(s.powerDocIds instanceof Int32Array)) return null;
  if (!(s.rawOffs instanceof Uint32Array) || !(s.partIndexOffs instanceof Uint32Array) || !(s.recOffs instanceof Uint32Array)) return null;
  const totalStrs = n * 8 + piCount + recCount + skCount + sdCount;
  const strs = s.strBlob ? (totalStrs === 0 ? [] : s.strBlob.toString('utf8').split('\0')) : s.strArr;
  if (!Array.isArray(strs) || strs.length !== totalStrs) return null;

  const {
    flags, qualities, kindList, kindIds, facetList, facetIds,
    admissionList, admissionIds, salesCompletenessDeltas, exactLookupSalesBoosts,
    identityIds, sharedKeywordIds, sharedDetailIds,
  } = s;
  const piBase = n * 8;
  const recBase = piBase + piCount;
  const skBase = recBase + recCount;
  const sdBase = skBase + skCount;
  const docs = new Array(n);
  const o1 = n;
  const o2 = n * 2;
  const o3 = n * 3;
  const o4 = n * 4;
  const o5 = n * 5;
  const o6 = n * 6;
  const o7 = n * 7;
  for (let i = 0; i < n; i++) {
    const id = strs[i];
    const f = flags[i];
    const skId = sharedKeywordIds[i];
    const sdId = sharedDetailIds[i];
    const sk = skId >= 0 && skId < skCount ? strs[skBase + skId] : '';
    const sd = sdId >= 0 && sdId < sdCount ? strs[sdBase + sdId] : '';
    const info = {
      name: strs[o3 + i],
      keyword: strs[o4 + i],
      detail: strs[o5 + i],
      primary: strs[o6 + i],
      displayName: strs[o7 + i],
      facets: facetList[facetIds[i]],
    };
    if (sk) info.sharedKeyword = sk;
    if (sd) info.sharedDetail = sd;
    const admission = admissionList[admissionIds[i]] ?? null;
    docs[i] = {
      identity: id,
      identityId: identityIds[i],
      sharedKeywordId: skId,
      sharedDetailId: sdId,
      slug: strs[o1 + i] || id,
      kind: kindList[kindIds[i]],
      canWire: CAN_WIRE_DEC[f & 3],
      verified: (f & 4) !== 0,
      quality: qualities[i],
      name: strs[o2 + i],
      info,
      admission,
      salesCompletenessDelta: salesCompletenessDeltas[i],
      exactLookupSalesBoost: exactLookupSalesBoosts[i],
      _i: i,
    };
  }
  if (Array.isArray(s.rkEntries)) {
    for (let i = 0; i < s.rkEntries.length; i++) {
      const pair = s.rkEntries[i];
      docs[pair[0]]._rk = pair[1];
    }
  }
  if (Array.isArray(s.blockedRawEntries)) {
    for (let i = 0; i < s.blockedRawEntries.length; i++) {
      const [docIdx, bSlug, bId, bSkuId, bPartId] = s.blockedRawEntries[i];
      const stub = {};
      if (bSlug) stub.slug = bSlug;
      if (bId) stub.id = bId;
      if (bSkuId) stub.sku_id = bSkuId;
      if (bPartId) stub.part_id = bPartId;
      docs[docIdx].raw = stub;
    }
  }
  for (let i = 0; i < n; i++) {
    if (docs[i].admission?.blocked === true && !docs[i].raw) {
      docs[i].raw = { slug: docs[i].slug, part_id: docs[i].identity };
    }
  }

  const tailBase = 8 + lightLen;
  let partIdxPos = null;
  const getPartIdxPos = () => {
    if (!partIdxPos) {
      partIdxPos = new Map();
      for (let i = 0; i < piCount; i++) partIdxPos.set(strs[piBase + i], i);
    }
    return partIdxPos;
  };
  let recPos = null;
  const getRecPos = () => {
    if (!recPos) {
      recPos = new Map();
      for (let i = 0; i < recCount; i++) recPos.set(strs[recBase + i], i);
    }
    return recPos;
  };
  const fqbnByIdentity = s.fqbnByIdentity instanceof Map ? s.fqbnByIdentity : new Map();

  const rawCache = new Map();
  const piCache = new Map();
  const recCache = new Map();
  let sessionFd = -1;
  let sessionDepth = 0;
  let tailBuf = Buffer.allocUnsafe(16384);

  const openSession = () => {
    if (sessionDepth++ === 0) sessionFd = openSync(v8File, 'r');
  };
  const closeSession = () => {
    if (sessionDepth > 0 && --sessionDepth === 0 && sessionFd >= 0) {
      const f = sessionFd;
      sessionFd = -1;
      try { closeSync(f); } catch { /* ignore */ }
    }
  };
  const readTail = (off, len) => {
    if (len > tailBuf.length) tailBuf = Buffer.allocUnsafe(Math.max(len, tailBuf.length * 2));
    const slice = tailBuf.subarray(0, len);
    if (sessionFd >= 0) {
      readExactSync(sessionFd, slice, len, tailBase + off);
      return v8Deserialize(slice);
    }
    const localFd = openSync(v8File, 'r');
    try {
      readExactSync(localFd, slice, len, tailBase + off);
      return v8Deserialize(slice);
    } finally {
      closeSync(localFd);
    }
  };

  const partIndex = {
    get(partId) {
      let val = piCache.get(partId);
      if (val !== undefined) return val;
      const idx = getPartIdxPos().get(partId);
      if (idx === undefined) return undefined;
      val = readTail(s.partIndexOffs[idx * 2], s.partIndexOffs[idx * 2 + 1]);
      piCache.set(partId, val);
      return val;
    },
  };

  const prebuiltIndex = {
    _lazyV8: true,
    allDocsHaveRecord: Boolean(s.allDocsHaveRecord),
    docs,
    partIndex,
    subcategoryTerms: s.subcategoryTerms,
    segmentTerms: s.segmentTerms,
    identityCount: s.identityCount,
    sharedKeywordCount: skCount,
    sharedDetailCount: sdCount,
    powerDocIds: s.powerDocIds,
    skuAdmissionBySlug: s.skuAdmissionBySlug instanceof Map ? s.skuAdmissionBySlug : new Map(),
    partAdmissionByPartId: s.partAdmissionByPartId instanceof Map ? s.partAdmissionByPartId : new Map(),
    openSession,
    closeSession,
    resolveRaw(doc) {
      const i = doc._i;
      let raw = rawCache.get(i);
      if (raw === undefined) {
        raw = readTail(s.rawOffs[i * 2], s.rawOffs[i * 2 + 1]);
        rawCache.set(i, raw);
      }
      return raw;
    },
    resolveRecord(id) {
      let rec = recCache.get(id);
      if (rec !== undefined) return rec;
      const idx = getRecPos().get(id);
      if (idx === undefined) return undefined;
      rec = readTail(s.recOffs[idx * 2], s.recOffs[idx * 2 + 1]);
      recCache.set(id, rec);
      return rec;
    },
    hasRecord(id) { return getRecPos().has(id); },
    fqbnsOf(id) { return fqbnByIdentity.get(id); },
  };

  return {
    rows: [],
    records: [],
    prebuiltIndex,
    manifestSha256: s.manifestSha256,
    counts: s.counts,
    fetchedAt: s.fetchedAt,
    cacheSig: cacheStat.sig,
    popSig: popStat.sig,
    popularityApplied: true,
  };
}

function writeSearchV8Sidecar(v8File, cacheStat, popStat, index, records, meta) {
  try {
    const docs = index.docs;
    const n = docs.length;
    const piCount = index.partIndex.size;
    const recCount = records.length;
    const skCount = index.sharedKeywordCount ?? 0;
    const sdCount = index.sharedDetailCount ?? 0;
    const powerDocIds = index.powerDocIds instanceof Int32Array ? index.powerDocIds : new Int32Array(0);
    const chunks = [];
    let tailOff = 0;
    const appendChunk = (val) => {
      const b = v8Serialize(val);
      const off = tailOff;
      chunks.push(b);
      tailOff += b.byteLength;
      return [off, b.byteLength];
    };

    const rawOffs = new Uint32Array(n * 2);
    const flags = new Uint8Array(n);
    const qualities = new Float64Array(n);
    const identityIds = new Int32Array(n);
    const sharedKeywordIds = new Int32Array(n);
    const sharedDetailIds = new Int32Array(n);
    const kindList = [];
    const kindMap = new Map();
    const kindIds = new Uint16Array(n);
    const facetList = [];
    const facetMap = new Map();
    const facetIds = new Uint32Array(n);
    const admissionList = [null];
    const admissionMap = new Map();
    const admissionIds = new Uint16Array(n);
    const salesCompletenessDeltas = new Float64Array(n);
    const exactLookupSalesBoosts = new Float64Array(n);
    const blockedRawEntries = [];
    const rkEntries = [];
    const strCols = new Array(n * 8 + piCount + recCount + skCount + sdCount);
    const o1 = n;
    const o2 = n * 2;
    const o3 = n * 3;
    const o4 = n * 4;
    const o5 = n * 5;
    const o6 = n * 6;
    const o7 = n * 7;
    const piBase = n * 8;
    const recBase = piBase + piCount;
    const skBase = recBase + recCount;
    const sdBase = skBase + skCount;
    let hasNul = false;
    const putStr = (idx, val) => {
      const s = typeof val === 'string' ? val : '';
      if (!hasNul && s.indexOf('\0') >= 0) hasNul = true;
      strCols[idx] = s;
    };

    for (let i = 0; i < n; i++) {
      const d = docs[i];
      const [off, len] = appendChunk(d.raw);
      rawOffs[i * 2] = off;
      rawOffs[i * 2 + 1] = len;

      const cwBits = d.canWire === true ? 2 : (d.canWire === false ? 1 : 0);
      flags[i] = cwBits | (d.verified ? 4 : 0);
      qualities[i] = d.quality;
      identityIds[i] = d.identityId ?? 0;
      const skId = d.sharedKeywordId ?? -1;
      const sdId = d.sharedDetailId ?? -1;
      sharedKeywordIds[i] = skId;
      sharedDetailIds[i] = sdId;

      const k = d.kind;
      let kid = kindMap.get(k);
      if (kid === undefined) {
        kid = kindList.length;
        if (kid >= 65535) return;
        kindMap.set(k, kid);
        kindList.push(k);
      }
      kindIds[i] = kid;

      const info = d.info;
      const fk = JSON.stringify(info.facets);
      let fid = facetMap.get(fk);
      if (fid === undefined) {
        fid = facetList.length;
        facetMap.set(fk, fid);
        facetList.push(info.facets);
      }
      facetIds[i] = fid;

      if (d.admission != null) {
        const ak = JSON.stringify(d.admission);
        let aid = admissionMap.get(ak);
        if (aid === undefined) {
          aid = admissionList.length;
          if (aid >= 65535) return;
          admissionMap.set(ak, aid);
          admissionList.push(d.admission);
        }
        admissionIds[i] = aid;
        if (d.admission.blocked === true) {
          blockedRawEntries.push([
            i,
            typeof d.raw?.slug === 'string' ? d.raw.slug : '',
            typeof d.raw?.id === 'string' ? d.raw.id : '',
            typeof d.raw?.sku_id === 'string' ? d.raw.sku_id : '',
            typeof d.raw?.part_id === 'string' ? d.raw.part_id : '',
          ]);
        }
      }
      salesCompletenessDeltas[i] = typeof d.salesCompletenessDelta === 'number' ? d.salesCompletenessDelta : 0;
      exactLookupSalesBoosts[i] = typeof d.exactLookupSalesBoost === 'number' ? d.exactLookupSalesBoost : 0;

      putStr(i, d.identity);
      putStr(o1 + i, d.slug === d.identity ? '' : d.slug);
      putStr(o2 + i, d.name);
      putStr(o3 + i, info.name);
      putStr(o4 + i, info.keyword);
      putStr(o5 + i, info.detail);
      putStr(o6 + i, info.primary);
      putStr(o7 + i, info.displayName);

      if (skId >= 0 && skId < skCount && strCols[skBase + skId] === undefined) {
        putStr(skBase + skId, info.sharedKeyword);
      }
      if (sdId >= 0 && sdId < sdCount && strCols[sdBase + sdId] === undefined) {
        putStr(sdBase + sdId, info.sharedDetail);
      }

      const rawKey = d.raw.part_id || d.raw.slug;
      if (rawKey !== d.identity) rkEntries.push([i, rawKey]);
    }
    for (let i = 0; i < skCount; i++) {
      if (strCols[skBase + i] === undefined) strCols[skBase + i] = '';
    }
    for (let i = 0; i < sdCount; i++) {
      if (strCols[sdBase + i] === undefined) strCols[sdBase + i] = '';
    }

    const partIndexOffs = new Uint32Array(piCount * 2);
    let pi = 0;
    for (const [k, v] of index.partIndex) {
      const [off, len] = appendChunk(v);
      putStr(piBase + pi, k);
      partIndexOffs[pi * 2] = off;
      partIndexOffs[pi * 2 + 1] = len;
      pi++;
    }

    const recOffs = new Uint32Array(recCount * 2);
    const recKeySet = new Set();
    const fqbnByIdentity = new Map();
    const fqbnPool = new Map();
    for (let i = 0; i < recCount; i++) {
      const rec = records[i];
      const key = rec.identity || rec.id;
      const [off, len] = appendChunk(rec);
      putStr(recBase + i, key);
      recKeySet.add(key);
      recOffs[i * 2] = off;
      recOffs[i * 2 + 1] = len;
      if (rec.fqbns && rec.fqbns.length) {
        const fk = JSON.stringify(rec.fqbns);
        let shared = fqbnPool.get(fk);
        if (!shared) { shared = rec.fqbns; fqbnPool.set(fk, shared); }
        fqbnByIdentity.set(key, shared);
      }
    }

    let allDocsHaveRecord = true;
    for (let i = 0; i < n; i++) {
      const rk = docs[i].raw.part_id || docs[i].raw.slug;
      if (!recKeySet.has(rk)) { allDocsHaveRecord = false; break; }
    }

    const admPool = new Map();
    const poolAdmMap = (src) => {
      const out = new Map();
      if (!(src instanceof Map)) return out;
      for (const [k, v] of src) {
        if (!v) continue;
        const ak = JSON.stringify(v);
        let shared = admPool.get(ak);
        if (!shared) { shared = v; admPool.set(ak, shared); }
        out.set(k, shared);
      }
      return out;
    };
    const skuAdmissionBySlug = poolAdmMap(index.skuAdmissionBySlug);
    const partAdmissionByPartId = poolAdmMap(index.partAdmissionByPartId);

    const lightBuf = v8Serialize({
      version: SEARCH_INDEX_VERSION,
      projectionRev: CATALOG_V5_PROJECTION_REV,
      v8Version: process.versions.v8,
      ...meta,
      cacheMtimeMs: cacheStat.mtimeMs,
      cacheSize: cacheStat.size,
      popularityMtimeMs: popStat.mtimeMs,
      popularitySize: popStat.size,
      n,
      piCount,
      recCount,
      allDocsHaveRecord,
      strBlob: hasNul ? null : Buffer.from(strCols.join('\0'), 'utf8'),
      strArr: hasNul ? strCols : null,
      flags,
      qualities,
      identityIds,
      sharedKeywordIds,
      sharedDetailIds,
      kindList,
      kindIds,
      facetList,
      facetIds,
      admissionList,
      admissionIds,
      salesCompletenessDeltas,
      exactLookupSalesBoosts,
      blockedRawEntries: blockedRawEntries.length ? blockedRawEntries : null,
      rkEntries: rkEntries.length ? rkEntries : null,
      subcategoryTerms: index.subcategoryTerms,
      segmentTerms: index.segmentTerms,
      identityCount: index.identityCount,
      sharedKeywordCount: skCount,
      sharedDetailCount: sdCount,
      powerDocIds,
      skuAdmissionBySlug,
      partAdmissionByPartId,
      rawOffs,
      partIndexOffs,
      recOffs,
      fqbnByIdentity,
    });

    const hdr = Buffer.allocUnsafe(8);
    SEARCH_V8_MAGIC.copy(hdr, 0);
    hdr.writeUInt32LE(lightBuf.byteLength, 4);
    mkdirSync(dirname(v8File), { recursive: true });
    const tmp = `${v8File}.${process.pid}.${Date.now().toString(36)}.tmp`;
    let fd = -1;
    try {
      fd = openSync(tmp, 'w');
      writeAllBuffers(fd, [hdr, lightBuf, ...chunks]);
      closeSync(fd);
      fd = -1;
      renameRetry(tmp, v8File);
    } catch (e) {
      if (fd >= 0) { try { closeSync(fd); } catch { /* ignore */ } }
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw e;
    }
  } catch { /* V8 预建索引写入失败不影响 JSON sidecar 回退 */ }
}

export function readSearchSidecar(sidecarFile, cacheFile, popularityFile, expectedMeta) {
  const cacheStat = fileStatSig(cacheFile);
  if (!cacheStat.exists) return null;
  const popStat = fileStatSig(popularityFile);
  const v8File = v8SidecarPath(sidecarFile);
  const v8Hit = readSearchV8Sidecar(v8File, cacheStat, popStat, expectedMeta);
  if (v8Hit) return v8Hit;
  let s;
  try { s = JSON.parse(readFileSync(sidecarFile, 'utf8')); } catch { return null; }
  if (!s || s.version !== SEARCH_INDEX_VERSION || s.projectionRev !== CATALOG_V5_PROJECTION_REV) return null;
  if (s.cacheMtimeMs !== cacheStat.mtimeMs || s.cacheSize !== cacheStat.size) return null;
  for (const k in expectedMeta) {
    if (expectedMeta[k] !== undefined && s[k] !== expectedMeta[k]) return null;
  }
  if (!Array.isArray(s.rows) || !Array.isArray(s.records)) return null;
  const models = s.models || {};
  let rows = s.rows.map((r) => {
    if (typeof r.pg === 'number') { r.pin_groups = Array.from({ length: r.pg }, () => ({})); delete r.pg; }
    if (typeof r.pm === 'string') { r.part_model = models[r.pm]; delete r.pm; }
    if (typeof r.pp === 'number') { r.part_pins = PIN_TEMPLATES[r.pp]; delete r.pp; }
    return r;
  });
  if (popStat.mtimeMs !== s.popularityMtimeMs || popStat.size !== s.popularitySize) {
    rows = withUsage(rows, readPopularity({ popularityFile }));
  }
  const records = s.records.map(hydrateRecord);
  const { buildCatalogSelectionIndex } = getCliCoreSync();
  const prebuiltIndex = buildCatalogSelectionIndex(rows);
  writeSearchV8Sidecar(v8File, cacheStat, popStat, prebuiltIndex, records, {
    base: s.base,
    lane: s.lane,
    manifestSha256: s.manifestSha256,
    counts: s.counts,
    fetchedAt: s.fetchedAt,
  });
  return {
    rows,
    records,
    prebuiltIndex,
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
  const prefixBuf = Buffer.from(headerJson === '{}' ? '{"rows":[ \n' : `${headerJson.slice(0, -1)},"rows":[ \n`, 'utf8');
  const sepBuf = Buffer.from(', \n', 'utf8');
  const suffixBuf = Buffer.from(rows.length ? ' \n]}' : ']}', 'utf8');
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
        batch.push(sepBuf);
        batchBytes += 3;
        offset += 3;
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
  const len = buf.length;
  while (i < len) {
    const b = buf[i];
    if (b === 0x20 || b === 0x0A || b === 0x0D || b === 0x09) i += 1;
    else break;
  }
  return i;
}

function skipJsonString(buf, i) {
  const len = buf.length;
  i += 1;
  while (i < len) {
    const b = buf[i];
    if (b === 0x22) return i + 1;
    if (b === 0x5C) { i += 2; continue; }
    i += 1;
  }
  return -1;
}

function skipJsonValue(buf, i) {
  const len = buf.length;
  i = skipWs(buf, i);
  if (i >= len) return -1;
  const b = buf[i];
  if (b === 0x22) return skipJsonString(buf, i);
  if (b === 0x7B || b === 0x5B) {
    let depth = 0;
    while (i < len) {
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
  while (i < len) {
    const c = buf[i];
    if (c === 0x2C || c === 0x7D || c === 0x5D || c === 0x20 || c === 0x0A || c === 0x0D || c === 0x09) return i;
    i += 1;
  }
  return i;
}

/**
 * 行定界缓存快扫：writeCacheWithRowOffsets 写出的标准 JSON 使用 `[ \n` / `, \n` / ` \n]}` 行定界，
 * 每行由 JSON.stringify 单行写出（字符串内换行必被转义，不可能含裸 0x0A），因此可用 C++ SIMD `Buffer.indexOf(0x0A)` 以 ~6 GB/s 定位全量行区间。
 * 任意结构不吻合或行数与 expectedCount 不符时返回 null，回落通用 RFC 8259 扫描器。
 */
function tryScanFramedRows(buf, start, expectedCount) {
  const len = buf.length;
  if (buf[0] !== 0x7B || buf[1] === 0x0A || buf[1] === 0x0D) return null;
  if (start + 2 > len || buf[start] !== 0x20 || buf[start + 1] !== 0x0A) return null;
  if (buf[len - 1] !== 0x7D || buf[len - 2] !== 0x5D) return null;
  let pos = start + 2;
  if (pos === len - 2) {
    return expectedCount === undefined || expectedCount === 0 ? [] : null;
  }
  const offsets = [];
  while (pos < len) {
    const nl = buf.indexOf(0x0A, pos);
    if (nl < pos + 3) return null;
    if (buf[pos] !== 0x7B) return null;
    if (nl >= pos + 4 && buf[nl - 1] === 0x20 && buf[nl - 2] === 0x2C && buf[nl - 3] === 0x7D) {
      offsets.push([pos, nl - 2 - pos]);
      pos = nl + 1;
    } else if (buf[nl - 1] === 0x20 && buf[nl - 2] === 0x7D && nl + 3 === len && buf[nl + 1] === 0x5D && buf[nl + 2] === 0x7D) {
      offsets.push([pos, nl - 1 - pos]);
      if (expectedCount !== undefined && offsets.length !== expectedCount) return null;
      return offsets;
    } else {
      return null;
    }
  }
  return null;
}

/** 扫描已有 JSON 缓存字节缓冲，定位顶层 `"rows":[ ... ]` 每个元素的精确 `[byteOffset, byteLength]`。 */
export function scanJsonRowsOffsets(buf, expectedCount) {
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
      const framed = tryScanFramedRows(buf, i, expectedCount);
      if (framed) return framed;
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
  if (!projectedByCurrentRev(meta)) return;
  try {
    if (!Array.isArray(offsets) || offsets.length !== rows.length) return;
    const cacheStat = fileStatSig(cacheFile);
    if (!cacheStat.exists) return;
    const payload = buildCompactGetSidecar(rows, offsets, meta, cacheStat);
    if (!payload) return;
    writeAtomic(getIndexFile, JSON.stringify(payload));
  } catch { /* sidecar 写入失败不影响主功能 */ }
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
  const left = () => (Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) : Infinity);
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
        const meta = { base: p.base, lane: p.lane, manifestSha256: cache.manifestSha256, projectionRev: cache.projectionRev, counts: cache.counts, fetchedAt: cache.fetchedAt };
        writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, idx.rows, idx.records, meta);
        if (!readGetSidecar(p.getIndexFile, p.cacheFile, { base: p.base, lane: p.lane }, 'api')) {
          writeGetSidecar(p.getIndexFile, p.cacheFile, cache.rows, scanJsonRowsOffsets(raw.rawBuf, cache.rows.length), meta);
        }
      }
      return idx;
    }
    const [bytes, { openCatalogPackage }] = await Promise.all([
      downloadPackage(release, { fetchImpl, onProgress, signal: Number.isFinite(deadline) ? AbortSignal.timeout(left()) : undefined }),
      getCliCoreAsync(),
    ]);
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
      const meta = { base: p.base, lane: p.lane, manifestSha256: fresh.manifestSha256, projectionRev: fresh.projectionRev, counts: fresh.counts, fetchedAt: fresh.fetchedAt };
      writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, idx.rows, idx.records, meta);
      if (offsets) writeGetSidecar(p.getIndexFile, p.cacheFile, rows, offsets, meta);
    }
    return idx;
  };
  try {
    return await withLock(p.lockFile, run, { waitMs: left(), staleMs: LOCK_STALE_MS, pollMs: 250 });
  } catch (e) {
    if (e.code === 'LOCK_TIMEOUT') throw catalogError('PARTS_CATALOG_SYNCING', 'another iterx process is downloading the parts catalog');
    throw e;
  }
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
      if (sidecar) return { rows: sidecar.rows, records: sidecar.records, prebuiltIndex: sidecar.prebuiltIndex };
      const raw = readCacheRaw(p);
      if (!raw) return null;
      const full = indexOf(raw.cache, { fetchedAt: raw.cache.fetchedAt, lane: raw.cache.lane, projectionRev: raw.cache.projectionRev }, readPopularity(p));
      writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, full.rows, full.records, { base: p.base, lane: p.lane, manifestSha256: raw.cache.manifestSha256, projectionRev: raw.cache.projectionRev, counts: raw.cache.counts, fetchedAt: raw.cache.fetchedAt });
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
          prebuiltIndex: sidecar.prebuiltIndex,
          manifestSha256: sidecar.manifestSha256,
          counts: sidecar.counts,
          fetchedAt: sidecar.fetchedAt,
          lane: p.lane,
          projectionRev: CATALOG_V5_PROJECTION_REV,
        };
        if (!sidecar.popularityApplied && !sidecar.prebuiltIndex?._lazyV8 && base.rows.length > 0 && base.records.length > 0) {
          writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, base.rows, base.records, { base: p.base, lane: p.lane, manifestSha256: base.manifestSha256, projectionRev: base.projectionRev, counts: base.counts, fetchedAt: base.fetchedAt });
        }
        memCacheSet(`api:search:${p.cacheFile}:${cacheSig}:${popSig}`, base);
      }
    }

    if (!base) {
      const raw = readCacheRaw(p);
      const rawCache = raw?.cache ?? null;
      if (rawCache) {
        const pop = readPopularity(p);
        const meta = { base: p.base, lane: p.lane, manifestSha256: rawCache.manifestSha256, projectionRev: rawCache.projectionRev, counts: rawCache.counts, fetchedAt: rawCache.fetchedAt };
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
            writeGetSidecar(p.getIndexFile, p.cacheFile, rawCache.rows, scanJsonRowsOffsets(raw.rawBuf, rawCache.rows.length), meta);
          }
        } else {
          const full = indexOf(rawCache, { fetchedAt: rawCache.fetchedAt, lane: rawCache.lane, projectionRev: rawCache.projectionRev }, pop);
          if (cacheSig !== '0:0') {
            memCacheSet(`api:full:${p.cacheFile}:${cacheSig}:${popSig}`, full);
            writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, full.rows, full.records, meta);
            writeGetSidecar(p.getIndexFile, p.cacheFile, rawCache.rows, scanJsonRowsOffsets(raw.rawBuf, rawCache.rows.length), meta);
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
        if (newPopSig !== popSig) {
          if (base.prebuiltIndex?._lazyV8) {
            // 懒加载 IXS5 索引只持空占位 rows/records，严禁写回空 sidecar：从 JSON sidecar 重载并重挂新常用度与重建 .v8，缺失时回落主缓存。
            const reloaded = readSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, { base: p.base, lane: p.lane });
            if (reloaded) {
              base = {
                rows: reloaded.rows,
                records: reloaded.records,
                prebuiltIndex: reloaded.prebuiltIndex,
                manifestSha256: reloaded.manifestSha256,
                counts: reloaded.counts,
                fetchedAt: reloaded.fetchedAt,
                lane: p.lane,
                projectionRev: CATALOG_V5_PROJECTION_REV,
              };
              if (cacheSig !== '0:0') {
                if (!reloaded.popularityApplied && !reloaded.prebuiltIndex?._lazyV8 && base.rows.length > 0 && base.records.length > 0) {
                  writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, base.rows, base.records, { base: p.base, lane: p.lane, manifestSha256: base.manifestSha256, projectionRev: base.projectionRev, counts: base.counts, fetchedAt: base.fetchedAt });
                }
                memCacheSet(`api:search:${p.cacheFile}:${cacheSig}:${newPopSig}`, base);
              }
            } else {
              const raw = readCacheRaw(p);
              if (raw?.cache) {
                const pop = readPopularity(p);
                const full = indexOf(raw.cache, { fetchedAt: raw.cache.fetchedAt, lane: raw.cache.lane, projectionRev: raw.cache.projectionRev }, pop);
                base = full;
                if (cacheSig !== '0:0') {
                  memCacheSet(`api:full:${p.cacheFile}:${cacheSig}:${newPopSig}`, full);
                  if (full.rows.length > 0 && full.records.length > 0) {
                    writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, full.rows, full.records, { base: p.base, lane: p.lane, manifestSha256: raw.cache.manifestSha256, projectionRev: raw.cache.projectionRev, counts: raw.cache.counts, fetchedAt: raw.cache.fetchedAt });
                  }
                }
              }
            }
          } else if (Array.isArray(base.rows) && base.rows.length > 0) {
            // 常用度刚刷新：只对当前行重挂 usage，免重解析主缓存；同步重建过期的 prebuiltIndex 与 .v8。
            const pop = readPopularity(p);
            const rows = withUsage(base.rows, pop);
            if (base.entries) {
              base = indexOf({ ...base, rows }, { fetchedAt: base.fetchedAt, lane: base.lane, projectionRev: base.projectionRev }, pop);
            } else {
              const { prebuiltIndex: prevPrebuilt, ...restBase } = base;
              let nextPrebuilt;
              if (prevPrebuilt) {
                const { buildCatalogSelectionIndex } = getCliCoreSync();
                nextPrebuilt = buildCatalogSelectionIndex(rows);
                if (cacheSig !== '0:0' && Array.isArray(base.records) && base.records.length > 0) {
                  writeSearchV8Sidecar(v8SidecarPath(p.searchIndexFile), fileStatSig(p.cacheFile), fileStatSig(p.popularityFile), nextPrebuilt, base.records, { base: p.base, lane: p.lane, manifestSha256: base.manifestSha256, projectionRev: base.projectionRev, counts: base.counts, fetchedAt: base.fetchedAt });
                }
              }
              base = {
                ...restBase,
                rows,
                ...(nextPrebuilt ? { prebuiltIndex: nextPrebuilt } : {}),
                ...(base.lookup ? { lookup: buildRowLookup(rows, 'api') } : {}),
              };
            }
            if (cacheSig !== '0:0') {
              const tag = base.entries ? 'full' : (base.lookup ? 'lazy' : 'search');
              memCacheSet(`api:${tag}:${p.cacheFile}:${cacheSig}:${newPopSig}`, base);
              if (base.records?.length > 0 && !base.lookup) {
                writeSearchSidecar(p.searchIndexFile, p.cacheFile, p.popularityFile, base.rows, base.records, { base: p.base, lane: p.lane, manifestSha256: base.manifestSha256, projectionRev: base.projectionRev, counts: base.counts, fetchedAt: base.fetchedAt });
              }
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
