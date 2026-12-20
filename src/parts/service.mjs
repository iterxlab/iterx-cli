/**
 * [INPUT]: 依赖 ./catalog.mjs 的离线目录、./cloud.mjs 的云端 v5 元件库索引、./search.mjs 的检索器、./maturity.mjs 的成熟度。
 * [OUTPUT]: 对外提供 PartsError、openCatalog、searchParts、batchSearchParts、getPart、batchGetParts、createPartLookup、projectPart、parseFacts、resolveId、compactHit、syncBudgetMs。
 * [POS]: parts 服务层：选择数据源（ITERX_CATALOG_V5_BUNDLE 给了目录时先于云端读本地制作验证包（./bundle.mjs，与桌面同一优先级），否则 auto：先走云端 v5 元件库——登录后下载官方签名包，与桌面端同一份数据——未登录、网络或后端失败回退离线 canonical 目录；
 *        默认源可用 ITERX_PARTS_SOURCE=auto|api|local 固定）。CLI 侧的登录关卡在分发器/MCP 里统一处理（core/capabilities.mjs）。
 *        首次下载在预算内前台进行，超时交给后台 `iterx parts sync`，期间报 PARTS_CATALOG_SYNCING；元件库整包核验，要么完整可用、要么不用，没有半份目录。
 *        searchParts / getPart 返回 { data, warnings } 或抛出带 code/fix/exit 的错误，供 commands/parts.mjs 与 MCP 复用；get 支持独立 SKU 身份，型号详情聚合全部关联商品的采购链接。
 *        auto 回退没有离线目录时保留云端根因及恢复建议。compactHit 与 projectPart 均附带 default_sku 与 pitch_mm（已知时），每行带 pool（分级元件池，软偏好）与 procurement_heat（抽象采购热度档位，已知时，不暴露原始抓取数），并在有命中时附 pool_rule。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { findPartsDir, loadLocalIndexAsync, loadLocalPart, toRecord } from './catalog.mjs';
import { resolveProcurement, tryOpenFastApiGet } from './get-sidecar.mjs';
import { computeMaturity } from './maturity.mjs';

export class PartsError extends Error {
  constructor(code, message, { fix, exit = 1, details } = {}) { super(message); this.code = code; this.fix = fix; this.exit = exit; this.details = details; }
}

/** 前台同步预算：auto 30 s（之后回退/转后台），--source api 60 s；ITERX_PARTS_SYNC_BUDGET_MS 覆盖。 */
export function syncBudgetMs(env, source, override) {
  const n = Number(env.ITERX_PARTS_SYNC_BUDGET_MS);
  if (Number.isFinite(n) && n > 0) return n;
  if (override) return override;
  return source === 'api' ? 60_000 : 30_000;
}

const SYNC_FIX = 'iterx parts sync --json   # one-time ~10 MB signed catalog download, then rerun';

function syncingMessage(prog) {
  return `the parts catalog is still downloading${prog?.background ? ' (a background sync is finishing it)' : ''}`;
}

const STALE_TEXT = {
  changed: 'the backend published a newer catalog',
  login_required: 'sign in again to check for a newer catalog',
  refresh_incomplete: 'refreshing it failed',
  unverified: 'could not verify it is current',
};

/** 云端元件库失败 → 回退或报错时的修复建议。 */
function apiFix(code) {
  if (code === 'PARTS_LOGIN_REQUIRED') return 'iterx login  # sign in, then rerun';
  if (code === 'PARTS_CATALOG_UNPUBLISHED') return 'iterx parts search "<query>" --source local --json  # or point ITERX_API_BASE at a backend with a published catalog';
  return 'iterx parts sync --json  # check network / ITERX_API_BASE, or use --source local';
}

const BUNDLE_DISABLED_FIX = 'unset ITERX_CATALOG_V5_BUNDLE or set it to remote to use the cloud catalog, or set it to an unpacked catalog version directory';

/**
 * 数据源优先级（auto/api，与桌面端元件库同步同一规则）：ITERX_CATALOG_V5_BUNDLE 给了目录 → 读这个已核验的本地制作验证包，不连云端；
 * 写 remote 或未设 → 云端 v5 元件库（auto 失败回退离线目录）；写 off/none/0/false/URL → 不连云端（auto 用离线目录，api 报 PARTS_CLOUD_DISABLED）。
 * --source local 始终是离线 canonical 目录。
 * @param {{env:Record<string,string|undefined>, cwd?:string, source?:'auto'|'api'|'local', refresh?:boolean, fetchImpl?:typeof fetch, budgetMs?:number, onProgress?:Function, searchOnly?:boolean, lazyEntries?:boolean}} o
 * @returns {Promise<{kind:'api'|'bundle'|'local', records:any[], dir?:string, entries?:Map<string,any>, lookup?:any, cached:boolean, warnings:any[]}>}
 */
const REMOTE_BUNDLE_RE = /^remote$/iu;
const LOCAL_ROWS_BY_RECORDS = new WeakMap();
const STRICT_LOOKUP_BY_RECORDS = new WeakMap();

export async function openCatalog({ env, cwd, source, refresh = false, fetchImpl, budgetMs, onProgress, searchOnly = false, lazyEntries = false, fastGet = false }) {
  const warnings = [];
  source = source || env.ITERX_PARTS_SOURCE || 'auto';
  if (!['auto', 'api', 'local'].includes(source)) throw new PartsError('USAGE', `invalid --source ${source}`, { fix: 'iterx parts search "<query>" --source auto --json  # allowed: auto|api|local', exit: 2 });
  const rawBundle = env.ITERX_CATALOG_V5_BUNDLE?.trim();
  const isRemoteBundle = !rawBundle || REMOTE_BUNDLE_RE.test(rawBundle);
  if (fastGet && lazyEntries && !searchOnly && !refresh && !fetchImpl && source !== 'local' && isRemoteBundle) {
    const fast = tryOpenFastApiGet(env);
    if (fast) return fast;
  }
  let syncing = null;
  let apiError = null;
  let bundle = null;
  let loadBundleIndex = null;
  if (source !== 'local') {
    if (isRemoteBundle) {
      bundle = { kind: 'remote' };
    } else {
      const bmod = await import('./bundle.mjs');
      bundle = bmod.catalogBundleSource(env, cwd);
      loadBundleIndex = bmod.loadBundleIndex;
    }
  }
  if (bundle?.kind === 'local') {
    try {
      const r = loadBundleIndex(env, bundle.dir, { refresh, searchOnly, lazyEntries });
      return { kind: 'bundle', rows: r.rows, records: r.records, prebuiltIndex: r.prebuiltIndex, entries: r.entries, skuEntries: r.skuEntries, lookup: r.lookup, getSearchInput: r.getSearchInput, dir: bundle.dir, cached: r.cached, warnings };
    } catch (e) {
      if (!e.code) throw e;
      throw new PartsError(e.code, e.message, { fix: e.fix, exit: 3, details: { bundle: bundle.dir } });
    }
  }
  if (bundle?.kind === 'disabled') {
    const message = `the cloud parts catalog is turned off (ITERX_CATALOG_V5_BUNDLE=${bundle.value})`;
    if (source === 'api') throw new PartsError('PARTS_CLOUD_DISABLED', message, { fix: BUNDLE_DISABLED_FIX, exit: 3 });
    warnings.push({ code: 'PARTS_CLOUD_DISABLED', message: `${message}; using the offline catalog`, fix: BUNDLE_DISABLED_FIX });
  }
  if (source !== 'local' && bundle?.kind === 'remote') {
    try {
      const { loadApiIndex } = await import('./cloud.mjs');
      const r = await loadApiIndex(env, { refresh, fetchImpl, budgetMs: syncBudgetMs(env, source, budgetMs), onProgress, searchOnly, lazyEntries });
      if (r.stale) warnings.push({ code: 'PARTS_CATALOG_STALE', message: `using the cached parts catalog from ${r.stale.fetchedAt} (${STALE_TEXT[r.stale.reason] ?? STALE_TEXT.unverified}${r.stale.background ? '; a background sync is refreshing it' : ''})`, fix: r.stale.reason === 'login_required' ? 'iterx login' : 'iterx parts sync --json' });
      return { kind: 'api', rows: r.rows, records: r.records, prebuiltIndex: r.prebuiltIndex, entries: r.entries, skuEntries: r.skuEntries, lookup: r.lookup, getSearchInput: r.getSearchInput, cached: r.cached, warnings };
    } catch (e) {
      if (e.code === 'PARTS_CATALOG_SYNCING') {
        syncing = e.progress;
        if (source === 'api') throw new PartsError('PARTS_CATALOG_SYNCING', syncingMessage(e.progress), { fix: SYNC_FIX, exit: 3, details: e.progress });
        warnings.push({ code: 'PARTS_CATALOG_SYNCING', message: `${syncingMessage(e.progress)}; trying the offline catalog`, fix: SYNC_FIX });
      } else {
        const code = e.code?.startsWith('PARTS_') ? e.code : 'PARTS_API_UNAVAILABLE';
        apiError = new PartsError(code, `cloud parts catalog failed: ${e.message}`, { fix: apiFix(code), exit: code === 'PARTS_LOGIN_REQUIRED' || !e.status ? 3 : 1 });
        if (source === 'api') throw apiError;
        warnings.push({ code, message: `cloud parts catalog failed (${e.message}); using offline catalog`, fix: apiFix(code) });
      }
    }
  }
  const dir = findPartsDir(env, cwd);
  if (!dir) {
    if (apiError) throw new PartsError('PARTS_SOURCE_MISSING', `${apiError.message}; no offline parts catalog is available`, { fix: `${apiError.fix}; or export ITERX_PARTS_DIR=<path to offline parts>`, exit: apiError.exit, details: { cause: apiError.code } });
    if (syncing) throw new PartsError('PARTS_CATALOG_SYNCING', syncingMessage(syncing), { fix: SYNC_FIX, exit: 3, details: syncing });
    throw new PartsError('PARTS_SOURCE_MISSING', env.ITERX_PARTS_DIR ? `ITERX_PARTS_DIR not found: ${env.ITERX_PARTS_DIR}` : 'no parts catalog available (Catalog API unreachable and no offline parts dir)', {
      fix: 'iterx parts sync --json  # or set ITERX_PARTS_DIR=<path to offline parts dir>', exit: 3,
    });
  }
  const r = await loadLocalIndexAsync(env, dir, { refresh });
  let rows = LOCAL_ROWS_BY_RECORDS.get(r.records);
  if (!rows) {
    rows = r.records.map((rec) => rec.row);
    LOCAL_ROWS_BY_RECORDS.set(r.records, rows);
  }
  return { kind: 'local', rows, records: r.records, dir, cached: r.cached, warnings };
}

/** 紧凑搜索结果条目。 */
export function compactHit(h, full = false) {
  const r = h.rec;
  // score：选型分数（与桌面 AI 同一引擎，只用于排序）；match：查询词加权命中率 0–1，≥0.8 可直接选用
  const o = {
    id: r.id,
    ...(r.defaultSku ? { default_sku: r.defaultSku } : {}),
    ...(r.pitchMm != null ? { pitch_mm: r.pitchMm } : {}),
    name: r.name,
    chip: r.chip || undefined,
    kind: r.kind,
    maturity: r.maturity,
    score: Math.round(h.score * 10) / 10,
    match: h.match,
  };
  if (r.subcategory) o.sub = r.subcategory;
  // 推荐档位/替代/3.3V 兼容（shared catalogRowRecommendation，与桌面 search_catalog_parts 每行同一字段）；未收录为 {tier:'unlisted'}
  if (h.recommendation) o.recommendation = h.recommendation;
  // 分级元件池（shared catalogRowPoolTier，与桌面同一字段）：tier 1-4 + facts + missing + note，只是软偏好与告知依据，不过滤。
  // 与 maturity 的关系：maturity 是 canonical Part 资料阶梯（L1-L5，离线目录与详情用），pool 是云端索引行事实（针脚/打板/仿真/编译/3D）推出的选型次序，两者各自独立，不互相替代。
  if (h.pool) o.pool = h.pool;
  // 抽象采购热度档位（hot/popular/normal/low，shared salesHeatTier，与桌面 search_catalog_parts 同一字段；绝不暴露原始抓取销量数字）。
  if (h.procurementHeat) o.procurement_heat = h.procurementHeat;
  if (h.compat !== 'unknown') o.board = h.compat;
  if (r.interfaces.length) o.if = r.interfaces;
  if (r.voltage) o.v = r.voltage;
  if (r.fqbns.length) o.fqbn = r.fqbns.slice(0, 3);
  if (full) Object.assign(o, { aliases: r.aliases, tags: r.tags, summary: r.summary, libs: r.libs, sim: r.sim, pinCount: r.pinCount, missing: r.missing, status: r.status, form: r.form, platforms: r.platforms, fqbn: r.fqbns });
  return o;
}

const SEARCHER_BY_ROWS = new WeakMap();

/** 复用同进程内存里的检索器与近期查询结果（按 rows 引用自动随缓存更新失效；偏移索引按需才加载 search sidecar）。 */
async function getSearcher(cat, fallbackSearch, createSearcherFn) {
  const createSearcher = createSearcherFn ?? (await import('./search.mjs')).createSearcher;
  let target = !cat.rows && typeof cat.getSearchInput === 'function' ? cat.getSearchInput() : cat;
  if (!target?.rows && typeof fallbackSearch === 'function') target = await fallbackSearch();
  if (!target?.rows) return createSearcher(target);
  let cached = SEARCHER_BY_ROWS.get(target.rows);
  if (!cached) {
    const searchInput = target.lookup?.getSearchRecords
      ? { rows: target.rows, records: target.lookup.getSearchRecords(), prebuiltIndex: target.prebuiltIndex }
      : target;
    const rawSearch = createSearcher(searchInput);
    const queryCache = new Map();
    cached = (q, opts = {}) => {
      const key = `${q}\0${opts.board ?? ''}\0${opts.kind ?? ''}\0${opts.limit ?? 10}`;
      if (queryCache.has(key)) {
        const hit = queryCache.get(key);
        queryCache.delete(key);
        queryCache.set(key, hit);
        return { ...hit, hits: [...hit.hits], missing: [...hit.missing] };
      }
      const res = rawSearch(q, opts);
      queryCache.set(key, res);
      if (queryCache.size > 64) queryCache.delete(queryCache.keys().next().value);
      return { ...res, hits: [...res.hits], missing: [...res.missing] };
    };
    SEARCHER_BY_ROWS.set(target.rows, cached);
  }
  return cached;
}

export async function searchParts({ env, cwd, query, board, kind, limit = 10, full = false, source, refresh, fetchImpl, onProgress }) {
  const [cat, { CATALOG_POOL_RULE }, { createSearcher }] = await Promise.all([
    openCatalog({ env, cwd, source, refresh, fetchImpl, onProgress, searchOnly: true }),
    import('../generated/cli-core.generated.js'),
    import('./search.mjs'),
  ]);
  const search = await getSearcher(cat, undefined, createSearcher);
  const { total, hits, partial, missing } = search(query, { board, kind, limit });
  const data = { query, board: board || undefined, source: cat.kind, total, count: hits.length, parts: hits.map((h) => compactHit(h, full)) };
  if (hits.length) data.pool_rule = CATALOG_POOL_RULE;
  if (partial) {
    data.partial = true;
    cat.warnings.push({ code: 'PARTIAL_MATCH', message: `no part in the catalog is named by: ${missing.join(', ')}; results match the other words only`, fix: 'drop or rephrase those words (a chip name or a shorter Chinese keyword), or treat the part as not in the catalog: use your knowledge or a project virtual part, and file one brief MCP report_issue (category missing_part) without stopping' });
  }
  if (!hits.length) cat.warnings.push({ code: 'NO_MATCH', message: `no parts match "${query}"${board ? ` for board ${board}` : ''}`, fix: board ? `iterx parts search "${query}" --json` : 'iterx parts search "<chip name or shorter keyword>" --json' });
  return { data, warnings: cat.warnings };
}

const MAX_BATCH_SIZE = 64;

export async function batchSearchParts({ env, cwd, queries, board, kind, limit = 10, full = false, source, refresh, fetchImpl, onProgress }) {
  const list = Array.isArray(queries) ? queries.map((q) => String(q ?? '').trim()).filter(Boolean) : [];
  if (!list.length || list.length !== (queries?.length ?? 0)) {
    throw new PartsError('USAGE', 'batch-search requires 1 to 64 non-empty queries', { fix: 'iterx parts batch-search "oled ssd1306" "sht40" --json', exit: 2 });
  }
  if (list.length > MAX_BATCH_SIZE) {
    throw new PartsError('USAGE', `too many queries (${list.length}, max ${MAX_BATCH_SIZE})`, { fix: `pass at most ${MAX_BATCH_SIZE} queries to iterx parts batch-search`, exit: 2 });
  }
  const [cat, { CATALOG_POOL_RULE }, { createSearcher }] = await Promise.all([
    openCatalog({ env, cwd, source, refresh, fetchImpl, onProgress, searchOnly: true }),
    import('../generated/cli-core.generated.js'),
    import('./search.mjs'),
  ]);
  const search = await getSearcher(cat, undefined, createSearcher);
  const warnings = [...cat.warnings];
  const results = list.map((query) => {
    const { total, hits, partial, missing } = search(query, { board, kind, limit });
    const item = { query, total, count: hits.length, parts: hits.map((h) => compactHit(h, full)) };
    if (partial) {
      item.partial = true;
      item.missing = missing;
      warnings.push({ code: 'PARTIAL_MATCH', query, message: `[${query}] no part in the catalog is named by: ${missing.join(', ')}; results match the other words only`, fix: 'drop or rephrase those words (a chip name or a shorter Chinese keyword), or treat the part as not in the catalog: use your knowledge or a project virtual part, and file one brief MCP report_issue (category missing_part) without stopping' });
    }
    if (!hits.length) {
      warnings.push({ code: 'NO_MATCH', query, message: `no parts match "${query}"${board ? ` for board ${board}` : ''}`, fix: board ? `iterx parts search "${query}" --json` : 'iterx parts search "<chip name or shorter keyword>" --json' });
    }
    return item;
  });
  const anyHits = results.some((r) => r.count > 0);
  const data = {
    source: cat.kind,
    ...(board ? { board } : {}),
    ...(kind ? { kind } : {}),
    count: results.length,
    results,
    ...(anyHits ? { pool_rule: CATALOG_POOL_RULE } : {}),
  };
  return { data, warnings };
}

const EXACT_ID_INDEX = new WeakMap();
const ALIAS_INDEX = new WeakMap();

function exactIdMap(records) {
  let map = EXACT_ID_INDEX.get(records);
  if (!map) {
    map = new Map();
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i];
      const k = r.id.toLowerCase();
      if (!map.has(k)) map.set(k, r);
    }
    EXACT_ID_INDEX.set(records, map);
  }
  return map;
}

function aliasMapOf(records) {
  let map = ALIAS_INDEX.get(records);
  if (!map) {
    map = new Map();
    const add = (key, rec, seen) => {
      if (!key || seen.has(key)) return;
      seen.add(key);
      let list = map.get(key);
      if (!list) { list = []; map.set(key, list); }
      list.push(rec);
    };
    for (let i = 0; i < records.length; i += 1) {
      const x = records[i];
      const seen = new Set();
      const al = x.aliases;
      if (al && al.length) {
        for (let j = 0; j < al.length; j += 1) add(al[j].toLowerCase(), x, seen);
      }
      if (x.chip) add(x.chip.toLowerCase(), x, seen);
      if (x.name) add(x.name.toLowerCase(), x, seen);
    }
    ALIAS_INDEX.set(records, map);
  }
  return map;
}

/** 在记录中解析 id：精确 id（O(1)）→ 精确别名/芯片/名称（O(1) 哈希索引，型号优先）→ 唯一前缀。 */
export function resolveId(records, id) {
  const l = id.toLowerCase();
  const r = exactIdMap(records).get(l);
  if (r) return { rec: r };
  const aliases = aliasMapOf(records).get(l);
  let byAlias = null;
  if (aliases && aliases.length) {
    // 商品沿用型号别名；型号简称仍解析到型号，具体变体用其独立 SKU ID 或唯一名称读取。
    let models = null;
    for (let i = 0; i < aliases.length; i += 1) {
      if (aliases[i].part_id === undefined) {
        if (!models) models = [];
        models.push(aliases[i]);
      }
    }
    byAlias = models || aliases;
    if (byAlias.length === 1) return { rec: byAlias[0] };
  }
  const byPrefix = [];
  for (let i = 0; i < records.length; i += 1) {
    const x = records[i];
    if (x.id.toLowerCase().startsWith(l)) {
      byPrefix.push(x);
      if (byPrefix.length >= 9) break;
    }
  }
  if (byPrefix.length === 1) return { rec: byPrefix[0] };
  const cands = byAlias && byAlias.length ? byAlias : byPrefix;
  return { rec: null, candidates: cands.slice(0, 8).map((x) => x.id) };
}

const ALL_FACTS = ['pins', 'power', 'lib', 'interfaces', 'sim', 'specs', 'evidence', 'procurement'];
const DEFAULT_FACTS = ['pins', 'power', 'lib'];

function pinLine(p) {
  const e = p.electrical || {};
  const sig = (p.signals || []).map((s) => s.signal).filter((s) => s && s !== p.name);
  return `${p.id}:${p.name}${e.direction ? `/${e.direction}` : ''}${sig.length ? `[${sig.join(',')}]` : ''}`;
}

/** 按 facts 投影 part（紧凑）。 */
export function projectPart(entry, facts) {
  const { part, pins, procurement } = entry;
  const m = computeMaturity(part, pins, procurement);
  const defaultSku = entry.catalogId ? null : (procurement?.sku_id || entry.index?.default_sku || null);
  const pitchMm = procurement?.pitch_mm ?? null;
  const out = {
    id: entry.catalogId || part.id,
    ...(entry.catalogId ? { part_id: entry.partId } : {}),
    ...(defaultSku ? { default_sku: defaultSku } : {}),
    ...(pitchMm != null ? { pitch_mm: pitchMm } : {}),
    name: entry.name || part.display_name || part.module,
    chip: part.chip || undefined,
    kind: part.category_id,
    form: part.form_factor || undefined,
    summary: part.summary || undefined,
    maturity: m.level,
    facts: m.facts,
    missing: m.missing,
  };
  if (facts.includes('pins')) out.pins = (pins || []).map(pinLine);
  if (facts.includes('power')) {
    const pw = part.power_profile || {};
    const iv = pw.input_voltage || {}; const lv = pw.logic_voltage || {}; const c = pw.current || {};
    out.power = {
      input: iv.min != null || iv.max != null ? `${iv.min ?? '?'}-${iv.max ?? '?'}${iv.unit || 'V'}` : null,
      logic: lv.nominal != null ? `${lv.nominal}${lv.unit || 'V'}` : null,
      current: c.typical != null || c.max != null ? `typ ${c.typical ?? '?'} / max ${c.max ?? '?'} ${c.unit || 'mA'}` : null,
      notes: pw.notes || undefined,
    };
  }
  if (facts.includes('lib')) {
    out.lib = Object.entries(part.api_surfaces || {}).map(([platform, s]) => ({
      platform, library: s?.library || null, version: s?.library_version || undefined, headers: s?.include_headers, deps: s?.dependencies?.length ? s.dependencies : undefined,
      targets: (s?.supported_targets || []).map((t) => t.fqbn).filter(Boolean), ops: (s?.operations || []).map((o) => o.name).filter(Boolean),
    }));
  }
  if (facts.includes('interfaces')) out.interfaces = (part.interfaces || []).map((i) => ({ protocol: i.protocol, role: i.role, pins: i.pins, address: i.address || undefined }));
  if (facts.includes('sim')) out.sim = (part.simulation_models || []).map((s) => ({ engine: s.engine, element: s.element, status: s.status, note: s.compatibility_note || undefined }));
  if (facts.includes('specs')) out.specs = (part.technical_specs?.specs || []).map((s) => `${s.key}=${s.value}${s.unit ? s.unit : ''}`);
  if (facts.includes('evidence')) out.evidence = { level: part.evidence?.level, validated: part.evidence?.validated, review: part.lifecycle?.review_status, status: part.lifecycle?.status };
  if (facts.includes('procurement')) out.procurement = procurement || null;
  return out;
}

export function parseFacts(s) {
  if (!s) return DEFAULT_FACTS;
  const list = String(s).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (list.includes('all')) return ALL_FACTS;
  const bad = list.filter((x) => !ALL_FACTS.includes(x));
  if (bad.length) throw new PartsError('USAGE', `unknown fact(s): ${bad.join(',')}`, { fix: `--facts ${ALL_FACTS.join(',')} (or all)`, exit: 2 });
  return list;
}

const LOOKUP_RECORDS_BY_CAT = new WeakMap();

function lookupRecordsOf(cat) {
  if (cat.lookup) return cat.lookup.lookupRecords;
  if (!cat.skuEntries) return cat.records;
  let cached = LOOKUP_RECORDS_BY_CAT.get(cat.records);
  if (!cached) {
    cached = [...cat.records, ...[...cat.skuEntries.values()].map((entry) => toRecord(entry, 'api'))];
    LOOKUP_RECORDS_BY_CAT.set(cat.records, cached);
  }
  return cached;
}

function resolveCatalogEntrySync(cat, lookupRecords, id, factList, full) {
  const { rec, candidates } = resolveId(lookupRecords, id);
  if (!rec) {
    return {
      ok: false,
      needsSearchSuggest: !candidates?.length,
      code: candidates?.length ? 'PART_AMBIGUOUS' : 'PART_NOT_FOUND',
      message: candidates?.length ? `"${id}" matches several parts` : `part not found: ${id}`,
      fix: candidates?.length ? `iterx parts get ${candidates[0]} --json  # candidates: ${candidates.join(', ')}` : `iterx parts search "${id}" --json`,
      details: { candidates: candidates ?? [] },
    };
  }
  let entry;
  if (cat.lookup) entry = cat.lookup.resolveEntry(rec.id);
  else if (cat.entries) entry = resolveProcurement(cat.entries.get(rec.id) || cat.skuEntries?.get(rec.id), cat.skuEntries);
  else entry = loadLocalPart(cat.dir, rec.dirName || rec.id);
  if (!entry) {
    return { ok: false, code: 'PART_NOT_FOUND', message: `part ${rec.id} indexed but data missing`, fix: 'iterx parts sync --refresh --json' };
  }
  const defaultSku = entry.catalogId ? null : (entry.procurement?.sku_id || entry.index?.default_sku || null);
  const pitchMm = entry.procurement?.pitch_mm ?? null;
  const payload = full
    ? { source: cat.kind, ...(entry.catalogId ? { id: entry.catalogId, part_id: entry.partId } : {}), ...(defaultSku ? { default_sku: defaultSku } : {}), ...(pitchMm != null ? { pitch_mm: pitchMm } : {}), maturity: computeMaturity(entry.part, entry.pins, entry.procurement), part: entry.part, pins: entry.pins, procurement: entry.procurement, path: entry.dir }
    : { source: cat.kind, ...projectPart(entry, factList) };
  return { ok: true, data: payload };
}

async function fillSearchSuggestion(cat, id, res, fallbackSearch) {
  if (!res.needsSearchSuggest) return res;
  const search = await getSearcher(cat, fallbackSearch);
  const suggest = search(id, { limit: 5 }).hits.map((h) => h.rec.id);
  return {
    ok: false,
    code: 'PART_NOT_FOUND',
    message: `part not found: ${id}`,
    fix: suggest.length ? `iterx parts get ${suggest[0]} --json  # candidates: ${suggest.join(', ')}` : `iterx parts search "${id}" --json`,
    details: { candidates: suggest },
  };
}

export async function getPart({ env, cwd, id, facts, full = false, source, refresh, fetchImpl, onProgress }) {
  const factList = parseFacts(facts);
  const cat = await openCatalog({ env, cwd, source, refresh, fetchImpl, onProgress, lazyEntries: true, fastGet: true });
  const fallbackSearch = () => openCatalog({ env, cwd, source, refresh, fetchImpl, onProgress, searchOnly: true });
  const res = await fillSearchSuggestion(cat, id, resolveCatalogEntrySync(cat, lookupRecordsOf(cat), id, factList, full), fallbackSearch);
  if (!res.ok) throw new PartsError(res.code, res.message, { fix: res.fix, details: res.details });
  return { data: res.data, warnings: cat.warnings };
}

export async function batchGetParts({ env, cwd, ids, facts, full = false, source, refresh, fetchImpl, onProgress }) {
  const factList = parseFacts(facts);
  const list = Array.isArray(ids) ? ids.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
  if (!list.length || list.length !== (ids?.length ?? 0)) {
    throw new PartsError('USAGE', 'batch-get requires 1 to 64 non-empty part ids', { fix: 'iterx parts batch-get <id1> <id2> --json', exit: 2 });
  }
  if (list.length > MAX_BATCH_SIZE) {
    throw new PartsError('USAGE', `too many ids (${list.length}, max ${MAX_BATCH_SIZE})`, { fix: `pass at most ${MAX_BATCH_SIZE} ids to iterx parts batch-get`, exit: 2 });
  }
  const cat = await openCatalog({ env, cwd, source, refresh, fetchImpl, onProgress, lazyEntries: true, fastGet: true });
  const lookupRecords = lookupRecordsOf(cat);
  const warnings = [...cat.warnings];
  let found = 0;
  let missing = 0;
  const runSync = () => list.map((id) => ({ id, res: resolveCatalogEntrySync(cat, lookupRecords, id, factList, full) }));
  const rawResults = cat.lookup?.withReader ? cat.lookup.withReader(runSync) : runSync();
  let searchCatPromise = null;
  const fallbackSearch = () => (searchCatPromise ??= openCatalog({ env, cwd, source, refresh, fetchImpl, onProgress, searchOnly: true }));
  const results = [];
  for (const item of rawResults) {
    const res = await fillSearchSuggestion(cat, item.id, item.res, fallbackSearch);
    if (res.ok) {
      found += 1;
      const { source: _s, ...rest } = res.data;
      results.push({ query: item.id, ok: true, ...rest });
    } else {
      missing += 1;
      warnings.push({ code: res.code, id: item.id, message: res.message, fix: res.fix });
      results.push({ query: item.id, ok: false, error: { code: res.code, message: res.message, fix: res.fix, ...(res.details ? { details: res.details } : {}) } });
    }
  }
  return {
    data: { source: cat.kind, count: results.length, found, missing, results },
    warnings,
  };
}

/**
 * 供 `iterx check` 使用的严格查询器：只认精确 id / 别名（不做前缀猜测）。
 * 返回 (id) => Promise<{...part, pins}|null>；目录不可用时整个函数返回 null。
 * @param {{env?:Record<string,string|undefined>, cwd?:string, source?:'auto'|'api'|'local'}} [o]
 */
export async function createPartLookup({ env = process.env, cwd = process.cwd(), source, budgetMs = 20_000 } = {}) {
  let cat;
  try { cat = await openCatalog({ env, cwd, source, budgetMs, lazyEntries: true, fastGet: true }); } catch { return null; }
  let byKey = STRICT_LOOKUP_BY_RECORDS.get(cat.records);
  if (!byKey) {
    byKey = new Map();
    for (let i = 0; i < cat.records.length; i += 1) {
      const r = cat.records[i];
      if (r.part_id !== undefined) continue;
      byKey.set(r.id.toLowerCase(), r);
      const al = r.aliases;
      if (al && al.length) {
        for (let j = 0; j < al.length; j += 1) {
          const ak = String(al[j]).toLowerCase();
          if (!byKey.has(ak)) byKey.set(ak, r);
        }
      }
    }
    STRICT_LOOKUP_BY_RECORDS.set(cat.records, byKey);
  }
  const lookup = async (id) => {
    const rec = byKey.get(String(id).toLowerCase());
    if (!rec) return null;

    const entry = cat.lookup
      ? cat.lookup.resolveEntry(rec.id)
      : (cat.entries ? cat.entries.get(rec.id) : loadLocalPart(cat.dir, rec.dirName || rec.id));
    if (!entry) return undefined;
    return { ...entry.part, pins: entry.pins };
  };
  lookup.catalog = { source: cat.kind };
  return lookup;
}
