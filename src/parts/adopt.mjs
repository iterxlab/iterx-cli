/**
 * [INPUT]: 依赖 ./service.mjs 的目录打开与型号解析（openCatalog/resolveId）、cli-core 的采用逻辑 adoptCatalogPart 与板型匹配 catalogBoardIdentity/firmwareBoardCandidates、
 *          ../core/boards.mjs 的 firmwareBoard 和 node:crypto 的 sha256。
 * [OUTPUT]: openAdoptionCatalog({env,cwd,source,...}) → { kind, reader, resolve(ref, {noSku}) }：reader 是只读目录行读取器（按 id/slug/sku_id/part_id 命中投影行，CatalogPartRaw 形状），
 *           resolve 把“目录 id 或型号/别名/芯片名”解析成目录行（默认绑定 Part 的默认 SKU，--no-sku 时只绑 Part）并交给 adoptCatalogPart（采用结果原样返回：
 *           component 的 part_pins 只供换件映射与回执，网表不落盘；Part 身份与针脚只在 选型/ 快照），同时为主控板解析支持的 firmwareBoardId；
 *           查不到/含糊时抛带候选的 PartsError。离线 canonical 目录没有投影行，抛 PARTS_ADOPT_UNAVAILABLE。
 * [POS]: parts 到 project 的接缝：只读目录、不写项目；写入由 project/adopt.mjs 与 project/scaffold.mjs 完成。create 配方与 parts add 共用，规则全在 shared。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { adoptCatalogPart, catalogBoardIdentity, firmwareBoardCandidates } from '../generated/cli-core.generated.js';
import { firmwareBoard } from '../core/boards.mjs';
import { openCatalog, resolveId, PartsError } from './service.mjs';
import { toRecord } from './catalog.mjs';
import { createSearcher } from './search.mjs';

const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');

/** 从目录 Part 行推导可编程主控的 firmware_board_id；外设或未收录板型返回 null。 */
function resolveControllerBoardId(partRow) {
  if (!partRow) return null;
  const ident = catalogBoardIdentity(partRow);
  if (ident) {
    const cands = firmwareBoardCandidates(ident);
    if (cands.automatic.length === 1) return cands.automatic[0];
    if (cands.compileDefault) return cands.compileDefault;
    if (ident.catalogBoardId && firmwareBoard(ident.catalogBoardId)) return firmwareBoard(ident.catalogBoardId).id;
    if (cands.explicit.length === 1) return cands.explicit[0];
  }
  const declaredId = partRow.part_model?.firmware_board?.id ?? partRow.meta_ext?.firmware_board?.id;
  if (declaredId && firmwareBoard(declaredId)) return firmwareBoard(declaredId).id;
  return null;
}

/** 目录投影行的身份键：id、slug、sku_id、型号行的 part_id（SKU 行的 part_id 指向型号，不能抢型号的键）。 */
function indexRows(rows) {
  const byKey = new Map();
  for (const row of rows) {
    for (const key of [row.id, row.slug, row.sku_id, row.sku_id ? null : row.part_id]) if (key && !byKey.has(key)) byKey.set(key, row);
  }
  return byKey;
}

/**
 * @param {{env:Record<string,string|undefined>, cwd?:string, source?:'auto'|'api'|'local', refresh?:boolean, fetchImpl?:typeof fetch, onProgress?:Function}} o
 */
export async function openAdoptionCatalog(o) {
  const cat = await openCatalog({ ...o, lazyEntries: true });
  if (cat.kind === 'local' || (!cat.lookup && !cat.rows)) {
    throw new PartsError('PARTS_ADOPT_UNAVAILABLE', 'the offline parts catalog has no full part rows, so a part cannot be adopted into a project (no selection snapshot / part_pins)', {
      fix: 'iterx parts sync --json (download the cloud catalog), then rerun', exit: 3,
    });
  }
  const byKey = cat.lookup ? null : indexRows(cat.rows);
  const hasKey = (k) => (cat.lookup ? cat.lookup.hasRowKey(k) : byKey.has(k));
  const getRow = (k) => (cat.lookup ? cat.lookup.getRow(k) : (byKey.get(k) ?? null));
  const reader = { getPart: async (id) => getRow(id) };
  const records = cat.lookup
    ? cat.lookup.lookupRecords
    : (cat.skuEntries ? [...cat.records, ...[...cat.skuEntries.values()].map((entry) => toRecord(entry, cat.kind))] : cat.records);

  /** 目录 id 精确命中优先；否则按型号/别名/芯片名/唯一前缀解析（与 parts get 同一规则）；默认自动绑定 Part 的默认 SKU（noSku 关闭）。 */
  async function resolve(ref, { noSku = false } = {}) {
    const key = String(ref ?? '').trim();
    if (!key) throw new PartsError('USAGE', 'missing part id or model', { fix: 'iterx parts add <catalog id|model>, e.g. iterx parts add ssd1306-b5ac51d2', exit: 2 });
    let id = hasKey(key) ? key : null;
    if (!id) {
      const { rec, candidates } = resolveId(records, key);
      if (rec) id = rec.id;
      else {
        let suggest = candidates;
        if (!suggest?.length) {
          const searchInput = !cat.rows && typeof cat.getSearchInput === 'function' ? cat.getSearchInput() : cat;
          suggest = searchInput?.rows ? createSearcher(searchInput)(key, { limit: 5 }).hits.map((h) => h.rec.id) : [];
        }
        throw new PartsError(candidates?.length ? 'PART_AMBIGUOUS' : 'PART_NOT_FOUND', candidates?.length ? `"${key}" matches several parts` : `part not found: ${key}`, {
          fix: suggest.length ? `pick one id and rerun: iterx parts add ${suggest[0]}  (candidates: ${suggest.join(', ')})` : `iterx parts search "${key}"`, details: { candidates: suggest },
        });
      }
    }
    const row = getRow(id);
    const partRow = row?.sku_id ? getRow(row.part_id) : row;
    if (noSku && row?.sku_id && partRow) {
      id = partRow.part_id || partRow.slug || partRow.id;
    } else if (!noSku && row && !row.sku_id) {
      const defaultSkuKey = row.meta_ext?.default_sku_slug ?? row.meta_ext?.catalog_v5?.index?.default_sku ?? null;
      const skuRow = defaultSkuKey ? getRow(defaultSkuKey) : null;
      const parentId = row.part_id || row.slug || row.id;
      if (skuRow?.sku_id && (!skuRow.part_id || skuRow.part_id === parentId)) id = defaultSkuKey;
    }
    const adoption = await adoptCatalogPart(id, reader, sha256Hex);
    if (!adoption) throw new PartsError('PART_NOT_FOUND', `part ${id} is indexed but its catalog row is unavailable`, { fix: 'iterx parts sync --refresh', exit: 1 });
    const firmwareBoardId = resolveControllerBoardId(partRow);
    return { ...adoption, ...(firmwareBoardId ? { firmwareBoardId } : {}) };
  }

  return { kind: cat.kind, reader, resolve, warnings: cat.warnings };
}
