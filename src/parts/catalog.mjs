/**
 * [INPUT]: 依赖 core/fsx 的 writeAtomic（索引缓存原子落盘），./maturity 的成熟度推导。
 * [OUTPUT]: 对外提供 ITERX_HOME/缓存目录（iterxHome/cacheDir）、离线 canonical Part v2.5 目录（findPartsDir/listLocalPartDirs/loadLocalPart/loadLocalIndex/loadLocalIndexAsync，索引记录带 localRow 生成的目录行）
 *           与两种数据源共用的紧凑记录归一 toRecord（含排序字段：大类、子类名、在售商品数、默认 SKU、排针间距 pitchMm、能否接线/烧录/仿真、商品货号；SKU 查询记录保留独立 ID 与 part_id）。
 * [POS]: parts 的离线数据源与记录形状；云端 v5 元件库在 ./cloud.mjs，两者都把条目归一为 { part, pins, procurement } 再经 toRecord 进索引。
 *        离线目录只从显式设置的 ITERX_PARTS_DIR 读取，索引缓存按目录签名重建。被 service.mjs、cloud.mjs 消费。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { open, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { hash as cryptoHash } from 'node:crypto';
import { computeMaturity } from './maturity.mjs';
import { writeAtomic } from '../core/fsx.mjs';

export const INDEX_VERSION = 2;
/** 紧凑记录（toRecord）形状/规则版本：变了就重建离线索引缓存。 */
export const RECORD_VERSION = 6;

/** @param {Record<string,string|undefined>} env */
export function iterxHome(env) {
  return env.ITERX_HOME || join(env.HOME || homedir(), '.iterx');
}
export function cacheDir(env) {
  return join(iterxHome(env), 'cache');
}

/** 定位离线目录：仅使用显式设置的 ITERX_PARTS_DIR。 @returns {string|null} */
export function findPartsDir(env) {
  if (env.ITERX_PARTS_DIR) return existsSync(env.ITERX_PARTS_DIR) ? resolve(env.ITERX_PARTS_DIR) : null;
  return null;
}

const STAT_OPT = { throwIfNoEntry: false };
const DIR_HASH_CACHE = new Map();
function readJson(p) { return JSON.parse(readFileSync(p, 'utf8')); }
function hash(s) {
  let h = DIR_HASH_CACHE.get(s);
  if (h === undefined) {
    h = cryptoHash('sha256', s, 'hex').slice(0, 12);
    if (DIR_HASH_CACHE.size >= 64) DIR_HASH_CACHE.clear();
    DIR_HASH_CACHE.set(s, h);
  }
  return h;
}

/** 列出离线 part 目录（含 part.json 的子目录）。 */
export function listLocalPartDirs(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'part.json'))).map((e) => e.name).sort();
}

/**
 * 离线 part → 与云端投影同形的目录行（选型引擎的输入）：没有 v5 索引行，子类取 category_id，型号取芯片，别名与标签进关键词。
 * @param {any} part @param {any[]} pins
 */
export function localRow(part, pins) {
  const words = [...asArr(part.aliases), ...asArr(part.tags)].filter((w) => typeof w === 'string');
  return {
    id: part.id,
    slug: part.id,
    part_id: part.id,
    sku_id: null,
    display_name: part.display_name || part.module || part.id,
    kind: String(part.category_id || 'other').toUpperCase(),
    subcategory: part.category_id || null,
    model_number: part.chip || null,
    keywords: words.join(' '),
    summary: part.summary || null,
    part_model: part,
    part_pins: { pins: asArr(pins) },
  };
}

/** 读一个离线 part（可选跳过已知存在性检查）。 @returns {{part:any,pins:any[],procurement:null,dir:string}|null} */
function readLocalPartFiles(dir, name, hasPins) {
  const pdir = join(dir, name);
  const part = readJson(join(pdir, 'part.json'));
  let pins = [];
  if (hasPins) {
    try { const j = readJson(join(pdir, 'pins.json')); pins = Array.isArray(j) ? j : j.pins || []; } catch { pins = []; }
  }
  return { part, pins, procurement: null, dir: pdir };
}

/** 读一个离线 part。 @returns {{part:any,pins:any[],procurement:null,dir:string}|null} */
export function loadLocalPart(dir, name) {
  const pdir = join(dir, name);
  let partRaw;
  try { partRaw = readFileSync(join(pdir, 'part.json'), 'utf8'); } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null;
    throw e;
  }
  const part = JSON.parse(partRaw);
  let pins = [];
  try {
    const j = JSON.parse(readFileSync(join(pdir, 'pins.json'), 'utf8'));
    pins = Array.isArray(j) ? j : j.pins || [];
  } catch { pins = []; }
  return { part, pins, procurement: null, dir: pdir };
}

function scanLocalPartDirs(dir, { sort = true } = {}) {
  const entries = [];
  let maxM = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const name = e.name;
    const pdir = join(dir, name);
    let s1;
    try { s1 = statSync(join(pdir, 'part.json'), STAT_OPT); } catch { continue; }
    if (!s1) continue;
    if (s1.mtimeMs > maxM) maxM = s1.mtimeMs;
    let hasPins = false;
    try {
      const s2 = statSync(join(pdir, 'pins.json'), STAT_OPT);
      if (s2) {
        hasPins = true;
        if (s2.mtimeMs > maxM) maxM = s2.mtimeMs;
      }
    } catch { /* 缺 pins.json 合法 */ }
    entries.push({ name, hasPins });
  }
  if (sort) entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, signature: `${entries.length}:${Math.floor(maxM)}` };
}

function asArr(x) { return Array.isArray(x) ? x : []; }

/** 归一化为紧凑索引记录（搜索、列表只用它，避免每次读 700+ 个文件）。 */
export function toRecord(entry, source) {
  const { part, pins, procurement, index, identity } = entry;
  const surfaces = part.api_surfaces && typeof part.api_surfaces === 'object' ? part.api_surfaces : {};
  const fqbns = new Set(); const libs = [];
  for (const [platform, s] of Object.entries(surfaces)) {
    if (!s) continue;
    if (s.library) libs.push(`${platform}:${s.library}${s.library_version ? '@' + s.library_version : ''}`);
    for (const t of asArr(s.supported_targets)) if (t?.fqbn) fqbns.add(t.fqbn);
  }
  const pw = part.power_profile || {};
  const iv = pw.input_voltage || {};
  const sim = asArr(part.simulation_models)[0];
  const m = computeMaturity(part, pins, procurement);
  return {
    id: entry.catalogId || part.id,
    ...(entry.catalogId ? { part_id: entry.partId } : {}),
    name: entry.name || part.display_name || part.module || part.id,
    chip: part.chip || '',
    kind: part.category_id || '',
    form: part.form_factor || '',
    aliases: asArr(part.aliases).filter((a) => typeof a === 'string' && a !== part.id),
    tags: asArr(part.tags).filter((t) => typeof t === 'string'),
    summary: (part.summary || '').slice(0, 160),
    interfaces: [...new Set(asArr(part.interfaces).map((i) => i?.protocol).filter(Boolean))],
    voltage: iv.min != null || iv.max != null ? `${iv.min ?? '?'}-${iv.max ?? '?'}${iv.unit || 'V'}` : null,
    platforms: Object.keys(surfaces),
    fqbns: [...fqbns],
    libs,
    sim: sim ? `${sim.engine || '?'}:${sim.status || '?'}${sim.element ? ':' + sim.element : ''}` : null,
    pinCount: asArr(pins).length,
    status: part.lifecycle?.status || null,
    maturity: m.level,
    missing: m.missing,
    // 排序字段：云端条目取 v5 索引行（与桌面元件库同源），离线条目由针脚、成熟度与采购信息推出
    category: index?.category || part.category_id || '',
    subcategory: index?.subcategory_name || '',
    subcategoryEn: index?.subcategory_name_en || '',
    skuCount: index?.sku_count ?? asArr(procurement?.skus).length,
    defaultSku: entry.catalogId ? null : (procurement?.sku_id || index?.default_sku || null),
    pitchMm: procurement?.pitch_mm ?? null,
    canWire: index ? index.can_wire : m.facts.pins,
    canFlash: index ? index.can_flash : m.facts.programming,
    canSimulate: index ? index.can_simulate : m.facts.simulation,
    codes: asArr(procurement?.skus).filter((c) => typeof c === 'string'),
    // 选型引擎的型号身份（目录行的 part_id）：引擎结果按它对回记录
    identity: entry.catalogId || identity || part.id,
    source,
  };
}

// ── 离线索引 ──────────────────────────────────────────────────────────────
const LOCAL_MEM_CACHE = new Map();
const MAX_LOCAL_MEM_CACHE = 4;

function localMemGet(key) {
  const hit = LOCAL_MEM_CACHE.get(key);
  if (!hit) return undefined;
  LOCAL_MEM_CACHE.delete(key);
  LOCAL_MEM_CACHE.set(key, hit);
  return hit;
}

function localMemSet(key, val) {
  if (LOCAL_MEM_CACHE.has(key)) LOCAL_MEM_CACHE.delete(key);
  LOCAL_MEM_CACHE.set(key, val);
  while (LOCAL_MEM_CACHE.size > MAX_LOCAL_MEM_CACHE) {
    LOCAL_MEM_CACHE.delete(LOCAL_MEM_CACHE.keys().next().value);
  }
}

function readLocalCacheFast(cacheFile, dir, sig) {
  let st;
  try { st = statSync(cacheFile, STAT_OPT); } catch { return null; }
  if (!st) return null;
  const memKey = `${cacheFile}\0${sig}\0${st.mtimeMs}:${st.size}`;
  const memHit = localMemGet(memKey);
  if (memHit) return memHit;
  try {
    const c = readJson(cacheFile);
    if (c.version === INDEX_VERSION && c.recordVersion === RECORD_VERSION && c.signature === sig && c.dir === dir) {
      localMemSet(memKey, c.records);
      return c.records;
    }
  } catch { /* 缓存损坏 → 重建 */ }
  return null;
}

function writeLocalCache(cacheFile, dir, sig, records) {
  try {
    writeAtomic(cacheFile, JSON.stringify({ version: INDEX_VERSION, recordVersion: RECORD_VERSION, dir, signature: sig, builtAt: new Date().toISOString(), records }));
    const st = statSync(cacheFile, STAT_OPT);
    if (st) localMemSet(`${cacheFile}\0${sig}\0${st.mtimeMs}:${st.size}`, records);
  } catch { /* 缓存不可写不影响结果 */ }
}

/** @returns {{records:any[], dir:string, cached:boolean, cacheFile:string}} */
export function loadLocalIndex(env, dir, { refresh = false } = {}) {
  const { entries, signature: sig } = scanLocalPartDirs(dir, { sort: refresh });
  const cacheFile = join(cacheDir(env), `parts-index-local-${hash(dir)}.json`);
  if (!refresh) {
    const hit = readLocalCacheFast(cacheFile, dir, sig);
    if (hit) return { records: hit, dir, cached: true, cacheFile };
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  const records = [];
  for (const { name: n, hasPins } of entries) {
    try { const e = readLocalPartFiles(dir, n, hasPins); if (e?.part?.id) records.push({ ...toRecord(e, 'local'), dirName: n, row: localRow(e.part, e.pins) }); } catch { /* 跳过坏文件 */ }
  }
  writeLocalCache(cacheFile, dir, sig, records);
  return { records, dir, cached: false, cacheFile };
}

async function mapBatched(items, concurrency, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

async function readFileAndMtimeAsync(filePath) {
  const fh = await open(filePath, 'r');
  try {
    const [st, text] = await Promise.all([fh.stat(), fh.readFile('utf8')]);
    return { text, mtimeMs: st.mtimeMs };
  } finally {
    await fh.close();
  }
}

/** 异步并发离线目录索引（openCatalog 专用：refresh 走单遍 open+fstat+read 并发重建，缓存命中走零异常无排序快速签名复验）。 */
export async function loadLocalIndexAsync(env, dir, { refresh = false } = {}) {
  const cacheFile = join(cacheDir(env), `parts-index-local-${hash(dir)}.json`);
  if (refresh) {
    const dirents = await readdir(dir, { withFileTypes: true });
    const names = [];
    for (let i = 0; i < dirents.length; i++) if (dirents[i].isDirectory()) names.push(dirents[i].name);
    names.sort();
    let partFileCount = 0;
    let maxM = 0;
    const built = await mapBatched(names, 64, async (n) => {
      const pdir = join(dir, n);
      const [partRes, pinsRes] = await Promise.all([
        readFileAndMtimeAsync(join(pdir, 'part.json')).catch(() => null),
        readFileAndMtimeAsync(join(pdir, 'pins.json')).catch(() => null),
      ]);
      if (!partRes) return null;
      partFileCount += 1;
      if (partRes.mtimeMs > maxM) maxM = partRes.mtimeMs;
      if (pinsRes && pinsRes.mtimeMs > maxM) maxM = pinsRes.mtimeMs;
      try {
        const part = JSON.parse(partRes.text);
        if (!part?.id) return null;
        let pins = [];
        if (pinsRes) {
          try { const j = JSON.parse(pinsRes.text); pins = Array.isArray(j) ? j : j.pins || []; } catch { pins = []; }
        }
        const e = { part, pins, procurement: null, dir: pdir };
        return { ...toRecord(e, 'local'), dirName: n, row: localRow(part, pins) };
      } catch { return null; }
    });
    const sig = `${partFileCount}:${Math.floor(maxM)}`;
    const records = built.filter(Boolean);
    writeLocalCache(cacheFile, dir, sig, records);
    return { records, dir, cached: false, cacheFile };
  }
  const { entries, signature: sig } = scanLocalPartDirs(dir, { sort: false });
  const hit = readLocalCacheFast(cacheFile, dir, sig);
  if (hit) return { records: hit, dir, cached: true, cacheFile };
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const built = await mapBatched(entries, 64, async ({ name: n, hasPins }) => {
    try {
      const pdir = join(dir, n);
      const [partRaw, pinsRaw] = await Promise.all([
        readFile(join(pdir, 'part.json'), 'utf8'),
        hasPins ? readFile(join(pdir, 'pins.json'), 'utf8').catch(() => null) : Promise.resolve(null),
      ]);
      const part = JSON.parse(partRaw);
      if (!part?.id) return null;
      let pins = [];
      if (pinsRaw) {
        try { const j = JSON.parse(pinsRaw); pins = Array.isArray(j) ? j : j.pins || []; } catch { pins = []; }
      }
      const e = { part, pins, procurement: null, dir: pdir };
      return { ...toRecord(e, 'local'), dirName: n, row: localRow(part, pins) };
    } catch { return null; }
  });
  const records = built.filter(Boolean);
  writeLocalCache(cacheFile, dir, sig, records);
  return { records, dir, cached: false, cacheFile };
}
