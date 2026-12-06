/**
 * [INPUT]: 依赖 ../generated/cli-core.generated.js 的 AI 选型引擎（iterxAI shared/catalog-v5/search 导出，与桌面内嵌 AI 的选型同一份：
 *          buildCatalogSelectionIndex / selectCatalogCandidates / nextCatalogRescoreBatch（第二段复核窗口）/ matchCatalogRow / orderCatalogSelection，同分次序 catalogSelectionTieBreak（推荐档位 → 分级元件池×常用度）
 *          与每行推荐档位 catalogRowRecommendation、每行池级 catalogRowPoolTier 来自 shared/catalog，与桌面元件检索同一份），
 *          与 openCatalog 给出的目录行（云端投影行或离线 localRow）及紧凑记录。
 * [OUTPUT]: 对外提供 boardCompat（--board 兼容性）、pitchPreferenceRank（排针间距软同分偏好）与 createSearcher（search(q, {board, kind, limit})，每个命中带 recommendation 与 pool）。
 *           --kind 是大类提示，原样交给 selectCatalogCandidates（shared catalogSelectionKind 归一，有查询词只加分），与桌面 AI 的 kind 同一规则；
 *           同相关性、同分、同推荐档与同池级内，软优先标准 2.54mm 排针间距，避免细间距线座压过直插模块。
 * [POS]: parts 的检索层：查询计划、电压与规格判断、两段排序、可用度与常用度全部来自 shared，外部 agent 用 CLI 选型与桌面 AI 给出同样的先后；
 *        本文件只把引擎结果对回记录，再做 --board 过滤。纯内存。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import {
  buildCatalogSelectionIndex,
  catalogRowPoolTier,
  catalogRowRecommendation,
  catalogSelectionTieBreak,
  matchCatalogRow,
  nextCatalogRescoreBatch,
  orderCatalogSelection,
  selectCatalogCandidates,
} from '../generated/cli-core.generated.js';

/** board 参数与记录的兼容性：'yes' | 'no' | 'unknown'。board 可为 FQBN 或简称（uno/esp32/esp32c3）。 */
export function boardCompat(rec, board) {
  if (!board) return 'unknown';
  const b = board.toLowerCase();
  const fq = (rec.fqbns || []).filter((f) => f && f !== 'any');
  if ((rec.fqbns || []).includes('any')) return 'yes';
  if (!fq.length) return 'unknown';
  const hit = fq.some((f) => {
    const lf = f.toLowerCase();
    if (b.includes(':')) return lf === b;
    const parts = lf.split(':');
    return parts[parts.length - 1] === b || parts.includes(b) || lf.includes(b);
  });
  return hit ? 'yes' : 'no';
}

/**
 * 同分同池级内的排针间距软偏好：2.54mm 标准排针 (2) > 其它 >=2.0mm 间距 (1) > 未知间距 (0) > <2.0mm 细间距 (-1)。
 * 只作为次要同分键，绝不越过相关性层级、检索分数、推荐档位或元件池级。
 */
export function pitchPreferenceRank(pitchMm) {
  if (typeof pitchMm !== 'number' || !Number.isFinite(pitchMm) || pitchMm <= 0) return 0;
  if (Math.abs(pitchMm - 2.54) <= 0.05) return 2;
  if (pitchMm >= 2.0) return 1;
  return -1;
}

/**
 * 构建可复用搜索器（整库建一次选型索引；若已有 V8 预建索引 prebuiltIndex 则直接复用）。
 * @param {{rows:any[], records:any[], prebuiltIndex?:any}} catalog
 */
export function createSearcher({ rows, records, prebuiltIndex }) {
  const index = prebuiltIndex ?? buildCatalogSelectionIndex(rows);
  const byIdentity = new Map(records.map((rec) => [rec.identity || rec.id, rec]));
  const recordOf = (raw) => byIdentity.get(raw.part_id || raw.slug);
  const tieBreak = (raw) => {
    const base = catalogSelectionTieBreak(raw);
    const poolTier = catalogRowPoolTier(raw)?.tier ?? 4;
    // base 以 0.5 为最小步长（×100 为 50 的整数倍）；(4 - poolTier) * 5 守住更好池级，pitchPreferenceRank（-1..2）仅在同分同池级内优排 2.54mm。
    return Math.round(base * 100) + (4 - poolTier) * 5 + pitchPreferenceRank(recordOf(raw)?.pitchMm);
  };
  /**
   * @param {string} q @param {{board?:string, limit?:number, kind?:string}} [opts]
   * @returns {{total:number, hits:Array<{rec:any, score:number, match:number, compat:string}>, partial:boolean, missing:string[]}}
   */
  return function search(q, opts = {}) {
    const usable = (rec) => {
      if (!rec) return null;
      const compat = boardCompat(rec, opts.board);
      return compat === 'no' ? null : compat;
    };
    // 大类提示与桌面 AI 选型同一入口：shared 归一并参与第一段与复核打分，不在这里另做硬过滤。
    const selection = selectCatalogCandidates(index, q, opts.kind);
    const limit = opts.limit ?? 10;
    // 第二段复核窗口与桌面 AI 选型同一规则（shared nextCatalogRescoreBatch）：--board 过滤即桌面的可用性过滤，
    // 不可用的候选也占复核名额；行已在内存，取回总是完整。
    const reviewed = [];
    let accepted = 0;
    for (
      let batch = nextCatalogRescoreBatch(selection.ordered, limit, { fetched: 0, accepted: 0 });
      batch.length > 0;
      batch = nextCatalogRescoreBatch(selection.ordered, limit, { fetched: reviewed.length, accepted })
    ) {
      for (const c of batch) {
        const ok = Boolean(usable(recordOf(c.doc.raw)));
        if (ok) accepted += 1;
        reviewed.push({ raw: matchCatalogRow(index, c.doc.raw, selection), ok });
      }
    }
    const ordered = orderCatalogSelection(reviewed, selection.plan, tieBreak).filter((entry) => entry.ok);
    const hits = ordered.map(({ raw }) => {
      const rec = recordOf(raw);
      return { rec, score: raw.ai_match.score, match: raw.ai_match.similarity, compat: usable(rec), recommendation: catalogRowRecommendation(raw), pool: catalogRowPoolTier(raw) };
    });
    const total = selection.ordered.reduce((n, c) => n + (usable(recordOf(c.doc.raw)) ? 1 : 0), 0);
    return { total, hits: hits.slice(0, limit), partial: selection.missing.length > 0, missing: selection.missing };
  };
}
