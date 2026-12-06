/**
 * [INPUT]: 依赖 bridge/workspace 的 openWorkspaceProject（桌面端或运行时同一份 product-assembly:*、product-cad:prepare-source 与 standard-parts:list/get IPC）、
 *          commands/project 的 readPayload、bridge/args 的参数解析、bridge/desktop 的 realPath、project/load 的项目根、core/output、core/progress。
 * [OUTPUT]: 对外提供 command、run(ctx)、SUBCOMMANDS、STANDARD_CATEGORIES、failedAssemblyConflicts、filterStandardFamilies、fastenerHoleSpec：
 *           `iterx assembly prepare|read|inspect|simulate|generate|undo|candidates|preview-candidate|installation-choices|inspect-installation|standard-parts`。
 * [POS]: commands 的三维外壳、装配与标准件库入口。Replicad 求值、标准件绑定、候选预览、安装检查、干涉检查与结构文件落盘全部由桌面/运行时宿主服务执行；
 *        CLI 负责将 V3 代码包按需经 product-cad:prepare-source 冻结哈希后提交 product-assembly:generate，将冲突失败翻译为退出码 4 (ASSEMBLY_CHECK_FAILED)，
 *        并把标准件库检索/详情与配孔规格 holeSpec 按桌面同一口径呈现（set-screw 附用途提醒）。不持有 CLI 项目写锁（宿主写队列持有同一把 <root>/.iterx/project.lock）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parse, usage } from '../bridge/args.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { findProjectRoot } from '../project/load.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import { progressReporter } from '../core/progress.mjs';

export const SUBCOMMANDS = [
  'prepare',
  'read',
  'inspect',
  'simulate',
  'generate',
  'undo',
  'candidates',
  'preview-candidate',
  'installation-choices',
  'inspect-installation',
  'standard-parts',
];

export const STANDARD_CATEGORIES = [
  'screw',
  'nut',
  'washer',
  'insert',
  'standoff',
  'extrusion',
  'bracket',
  'other',
];

const SET_SCREW_USAGE_WARNING =
  '注意：set-screw 为无头顶丝（紧定螺钉），仅限轴-轮毂侧顶定位，禁止用于外壳板件拼接；外壳紧固请选用盘头/内六角/沉头机螺钉或自攻螺钉。';

const DEFAULT_STANDARD_PARTS_LIMIT = 12;
const MAX_STANDARD_PARTS_LIMIT = 200;

export const command = {
  name: 'assembly',
  summary: 'Prepare, generate, inspect, simulate, manage candidates/installations and query standard parts via the IterxAI desktop/runtime CAD engine',
  usage: [
    'iterx assembly prepare [path] [--project <dir>] [--json]',
    'iterx assembly read [path] [--project <dir>] [--json]',
    'iterx assembly inspect [path] [--project <dir>] [--json]',
    'iterx assembly simulate [path] [--project <dir>] [--json]',
    "iterx assembly generate [path] [--args-file <file> | --args '<json>'] [--preview] [--prepare-source] [--project <dir>] [--json]",
    'iterx assembly undo [path] [--project <dir>] [--json]',
    'iterx assembly candidates [path] [--project <dir>] [--json]',
    'iterx assembly preview-candidate [path] --candidate-id <id> [--project <dir>] [--json]',
    'iterx assembly installation-choices [path] [--project <dir>] [--json]',
    'iterx assembly inspect-installation [path] [--expected-version <ver|null>] [--choice-ids <id,id>] [--project <dir>] [--json]',
    `iterx assembly standard-parts [path] [--id <family-id> | [--query <text>] [--category <${STANDARD_CATEGORIES.join('|')}>] [--shape <shape>] [--include-unplaceable] [--limit <1..${MAX_STANDARD_PARTS_LIMIT}>]] [--project <dir>] [--json]`,
  ].join('\n'),
  subcommands: SUBCOMMANDS,
};

const ASSEMBLY_FLAGS = [
  'project',
  'args', 'args-file', 'file', 'preview', 'prepare-source',
  'candidate-id', 'candidate',
  'expected-version', 'choice-ids',
  'id', 'family', 'query', 'category', 'shape', 'include-unplaceable', 'limit',
];

const ALLOWED_FLAGS = {
  prepare: new Set(['project']),
  read: new Set(['project']),
  inspect: new Set(['project']),
  simulate: new Set(['project']),
  generate: new Set(['project', 'args', 'args-file', 'file', 'preview', 'prepare-source']),
  undo: new Set(['project']),
  candidates: new Set(['project']),
  'preview-candidate': new Set(['project', 'candidate-id', 'candidate']),
  'installation-choices': new Set(['project']),
  'inspect-installation': new Set(['project', 'expected-version', 'choice-ids']),
  'standard-parts': new Set(['project', 'id', 'family', 'query', 'category', 'shape', 'include-unplaceable', 'limit']),
};

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isHex64 = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const sha256Hex = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

function withHostWarnings(out, ws) {
  if (ws.warnings?.length) {
    out.warnings = [...ws.warnings, ...out.warnings];
    if (out.ok) out.status = 'warn';
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 标准件检索与配孔规格（与桌面 shared/standard-parts/query.ts & fastener-holes.ts 同口径）
 * ------------------------------------------------------------------ */

const normToken = (s) => String(s ?? '').toLowerCase().replace(/[\s_-]+/g, '');
const COMMON_ENCLOSURE_SCREW_SHAPES = new Set([
  'cylinder-head-screw',
  'socket-head-screw',
  'button-head-screw',
  'countersunk-screw',
  'raised-countersunk-screw',
]);
const HEX_SCREW_SHAPES = new Set(['hex-head-screw', 'flange-head-screw']);

function queryRequestsSetScrew(shape, words) {
  if (shape === 'set-screw') return true;
  return words.some(
    (w) => w === 'set' || w === 'grub' || w.startsWith('setscrew') || w.includes('grub')
      || w.includes('顶丝') || w.includes('紧定')
      || w.includes('b18.3.6') || w.includes('b18.3.5') || w.includes('b1836')
      || w.includes('4026') || w.includes('4027') || w.includes('4028') || w.includes('4029')
      || w.includes('4766') || w.includes('7434') || w.includes('7435') || w.includes('7436')
      || w === 'din913' || w === 'din914' || w === 'din915' || w === 'din916',
  );
}

function screwShapeRank(family, wantsSetScrew) {
  if (family.category !== 'screw') return 0;
  if (wantsSetScrew) return family.shape === 'set-screw' ? 0 : 1;
  if (!family.shape) return 4;
  if (family.shape === 'set-screw') return 3;
  if (COMMON_ENCLOSURE_SCREW_SHAPES.has(family.shape)) return 0;
  if (HEX_SCREW_SHAPES.has(family.shape)) return 1;
  return 2;
}

/** 按文本、类别、形状与可放置性筛选并排序标准件族（常用机螺钉优先、set-screw 降权）。 */
export function filterStandardFamilies(families, { query, category, shape, placeableOnly = true } = {}) {
  const words = (query ?? '').split(/\s+/).map(normToken).filter(Boolean);
  const wantsSetScrew = queryRequestsSetScrew(shape, words);
  const hits = (families ?? []).filter((f) => {
    if (category && f.category !== category) return false;
    if (shape && f.shape !== shape) return false;
    if (placeableOnly && !f.shape) return false;
    if (!words.length) return true;
    const text = normToken([f.id, f.standard ?? '', f.title?.en ?? '', f.title?.zh ?? '', ...(f.aliases ?? [])].join(' '));
    const sizes = (f.sizes ?? []).map((s) => normToken(s.size));
    return words.every((w) => text.includes(w) || sizes.some((s) => s === w));
  });
  const exact = (f) => (words.length && normToken(f.standard ?? '') === words.join('') ? 0 : 1);
  const body = (f) => (f.standard?.startsWith('ISO') ? 0 : f.standard ? 1 : 2);
  return hits.sort(
    (a, b) => exact(a) - exact(b)
      || Number(!a.shape) - Number(!b.shape)
      || STANDARD_CATEGORIES.indexOf(a.category) - STANDARD_CATEGORIES.indexOf(b.category)
      || screwShapeRank(a, wantsSetScrew) - screwShapeRank(b, wantsSetScrew)
      || body(a) - body(b)
      || String(a.id).localeCompare(String(b.id), 'en-US', { numeric: true }),
  );
}

const round2 = (v) => Math.round(v * 100) / 100;
const IMPERIAL_MARKER = /[#/"']|\bin\b|\bunc\b|\bunf\b/iu;
const METRIC_TOKEN = /(?:^|[^a-z0-9])M(\d+(?:\.\d+)?)(?=$|[^0-9.]|[x×_-])/iu;
const METRIC_PITCH_TOKEN = /(?:^|[^a-z0-9])(M\d+(?:\.\d+)?[x×]\d+(?:\.\d+)?)(?=$|[^0-9.])/iu;
const METRIC_HOLE_KEY = /^M\d+(?:\.\d+)?(?:x\d+(?:\.\d+)?)?$/u;
const INSERT_SHAPES = new Set(['heat-insert', 'flanged-insert', 'press-nut', 'rivet-nut']);
const WASHER_SHAPES = new Set(['washer', 'spring-washer']);
const STANDOFF_SHAPES = new Set(['hex-standoff', 'round-standoff', 'male-female-hex-standoff']);
const NUT_SHAPES = new Set(['hex-nut', 'square-nut', 'flange-nut', 'wing-nut', 'cap-nut', 'thin-cap-nut', 't-slot-nut', 'knurled-nut']);
const FASTENER_CATEGORIES = new Set(['screw', 'nut', 'washer', 'insert', 'standoff']);

function resolveRoleHint(family) {
  const { shape, category } = family ?? {};
  if (shape === 'set-screw') return 'set-screw';
  if (category === 'insert' || INSERT_SHAPES.has(shape)) return 'insert';
  if (category === 'washer' || WASHER_SHAPES.has(shape)) return 'washer';
  if (category === 'standoff' || STANDOFF_SHAPES.has(shape)) return 'standoff';
  if (category === 'nut' || NUT_SHAPES.has(shape)) return 'nut';
  if (category === 'screw' || FASTENER_CATEGORIES.has(category)) return 'enclosure-screw';
  return null;
}

function parseMetricDiameter(size) {
  const trimmed = String(size ?? '').trim();
  if (!trimmed || IMPERIAL_MARKER.test(trimmed)) return null;
  const direct = METRIC_TOKEN.exec(trimmed);
  if (direct) {
    const n = Number(direct[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const suffix = /^\d+(?:\.\d+)?M(\d+(?:\.\d+)?)$/iu.exec(trimmed);
  if (suffix) {
    const n = Number(suffix[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/** 计算紧固件完整配孔规格（公制查 holes 表、英制隔离不误读 holes 英寸表，与桌面 fastener-holes.ts 一致）。 */
export function fastenerHoleSpec(family, size, dims = {}, holes = null) {
  const roleHint = resolveRoleHint(family);
  if (!roleHint) return null;
  const metricD = parseMetricDiameter(size);
  const rawD = dims.d ?? metricD ?? (roleHint === 'washer' ? dims.d1 : undefined);
  if (rawD === undefined || !Number.isFinite(rawD) || rawD <= 0) return null;
  const d = round2(rawD);
  const isMetric = metricD !== null;
  const baseKey = isMetric ? `M${Number(metricD.toFixed(3))}` : null;
  const pitchMatch = isMetric ? METRIC_PITCH_TOKEN.exec(String(size).trim()) : null;
  const pitchKey = pitchMatch ? pitchMatch[1].replace(/×/u, 'x').replace(/^m/u, 'M') : null;

  const fallbackClear = {
    close: round2(d + Math.max(0.15, Math.min(d * 0.08, 1.0))),
    normal: round2(d + Math.max(0.3, Math.min(d * 0.12, 2.0))),
    loose: round2(d + Math.max(0.5, Math.min(d * 0.18, 3.0))),
  };
  const metricClear = isMetric && baseKey && METRIC_HOLE_KEY.test(baseKey) ? holes?.clearance?.[baseKey] : undefined;
  const clearanceMm = {
    close: metricClear?.close ?? fallbackClear.close,
    normal: metricClear?.normal ?? fallbackClear.normal,
    loose: metricClear?.loose ?? fallbackClear.loose,
  };

  const fallbackTap = { soft: round2(d * 0.82), hard: round2(d * 0.87) };
  const metricTap = isMetric && holes
    ? ((pitchKey && METRIC_HOLE_KEY.test(pitchKey) ? holes.tap?.[pitchKey] : undefined)
      ?? (baseKey && METRIC_HOLE_KEY.test(baseKey) ? holes.tap?.[baseKey] : undefined))
    : undefined;
  const metalTapMm = { soft: metricTap?.soft ?? fallbackTap.soft, hard: metricTap?.hard ?? fallbackTap.hard };

  const plasticPilotMm = Math.abs(d - 2) < 1e-6 ? { min: 1.55, recommended: 1.65, max: 1.75 }
    : Math.abs(d - 2.5) < 1e-6 ? { min: 1.95, recommended: 2.05, max: 2.15 }
      : Math.abs(d - 3) < 1e-6 ? { min: 2.4, recommended: 2.5, max: 2.6 }
        : { min: round2(0.78 * d), recommended: round2(0.83 * d), max: round2(0.88 * d) };

  const insertHoleMm = Number.isFinite(dims.hole) && dims.hole > 0 ? round2(dims.hole)
    : roleHint === 'insert' && Number.isFinite(dims.od) && dims.od > 0 ? round2(Math.max(d, dims.od - 0.3))
      : undefined;

  const headRaw = roleHint === 'set-screw' ? undefined
    : (dims.dc ?? dims.dk ?? (dims.s !== undefined ? round2(dims.s * 1.155) : undefined) ?? dims.d2 ?? dims.od);
  const headDia = Number.isFinite(headRaw) && headRaw > 0 ? headRaw : undefined;
  const isHeadedScrew = roleHint === 'enclosure-screw' && headDia !== undefined;
  const counterboreMm = isHeadedScrew ? round2(headDia + 0.6) : undefined;
  const counterboreDepthMm = isHeadedScrew && Number.isFinite(dims.k) && dims.k > 0 ? round2(dims.k + 0.3) : undefined;
  const minBossOdMm = round2(insertHoleMm !== undefined ? Math.max(d + 2.8, insertHoleMm + 2.4) : d + 2.8);
  const toolAccessDiameterMm = roleHint === 'set-screw'
    ? round2(Math.max(dims.s ?? 0.5 * d, 0.5 * d) + 0.8)
    : headDia !== undefined ? round2(headDia + 1.0) : round2(d + 1.0);

  return {
    nominalDiameterMm: d,
    clearanceMm,
    metalTapMm,
    plasticPilotMm,
    ...(insertHoleMm !== undefined ? { insertHoleMm } : {}),
    ...(counterboreMm !== undefined ? { counterboreMm } : {}),
    ...(counterboreDepthMm !== undefined ? { counterboreDepthMm } : {}),
    minBossOdMm,
    toolAccessDiameterMm,
    roleHint,
  };
}

/** 提取生成结果里的失败冲突（兼容显式 conflicts[]、桌面 interference.issues 与 shellFitConflicts）。 */
export function failedAssemblyConflicts(res) {
  if (!isRecord(res)) return [];
  const out = [];
  if (Array.isArray(res.conflicts)) {
    for (const c of res.conflicts) {
      if (typeof c === 'string' && c.trim()) out.push({ message: c.trim(), status: 'failed' });
      else if (isRecord(c)) {
        const explicitState = 'status' in c || 'severity' in c || 'passed' in c;
        if (c.status === 'failed' || c.severity === 'failed' || c.severity === 'error' || c.passed === false || !explicitState) out.push(c);
      }
    }
  }
  if (Array.isArray(res.interference?.issues)) {
    for (const i of res.interference.issues) if (isRecord(i) && (i.severity === 'failed' || i.status === 'failed')) out.push(i);
  }
  if (Array.isArray(res.shellFitConflicts)) {
    for (const msg of res.shellFitConflicts) if (typeof msg === 'string' && msg.trim()) out.push({ code: 'SHELL_FIT_CONFLICT', message: msg.trim(), status: 'failed' });
  }
  return out;
}

/** 补齐 V3 codePackage 文件 sha256，支持顶层 codeFiles:[{path, content|file}] 便捷输入。 */
async function normalizeDesignCode(ctx, design, codeFiles) {
  if (!isRecord(design)) return design;
  let nextFiles = null;
  if (Array.isArray(codeFiles) && codeFiles.length > 0) {
    const map = new Map((Array.isArray(design.codePackage?.files) ? design.codePackage.files : []).filter(isRecord).map((f) => [f.path, f.content]));
    for (const entry of codeFiles) {
      if (!isRecord(entry) || typeof entry.path !== 'string' || !entry.path.trim()) throw Object.assign(new Error('codeFiles[].path must be a non-empty string'), { code: 'USAGE' });
      const content = typeof entry.content === 'string'
        ? entry.content
        : typeof entry.file === 'string'
          ? await readFile(resolve(ctx.cwd, entry.file), 'utf8')
          : null;
      if (content === null) throw Object.assign(new Error(`codeFiles entry ${entry.path} needs "content" or "file"`), { code: 'USAGE' });
      map.set(entry.path.trim(), content);
    }
    nextFiles = [...map.entries()].map(([path, content]) => ({ path, content, sha256: sha256Hex(content) }));
  } else if (isRecord(design.codePackage) && Array.isArray(design.codePackage.files)) {
    nextFiles = design.codePackage.files.map((f) => (isRecord(f) && typeof f.content === 'string' && !isHex64(f.sha256) ? { ...f, sha256: sha256Hex(f.content) } : f));
  }
  if (!nextFiles) return design;
  const pkg = isRecord(design.codePackage) ? design.codePackage : {};
  return {
    ...design,
    codePackage: {
      schemaVersion: pkg.schemaVersion ?? 1,
      units: pkg.units ?? 'mm',
      angleUnits: pkg.angleUnits ?? 'rad',
      ...(pkg.factsDigest !== undefined ? { factsDigest: pkg.factsDigest } : {}),
      files: nextFiles,
    },
  };
}

async function runGenerate(ctx, ws, root, payload, values) {
  const { codeFiles, prepareSource, preview: payloadPreview, requestId: payloadReqId, ...rest } = payload;
  let design = await normalizeDesignCode(ctx, rest.design, codeFiles);
  const needsRelationRef = isRecord(design?.mechanicalRelations) && !isRecord(design?.mechanicalRelationsRef);
  const shouldPrepareSource = Boolean(
    values['prepare-source']
    || prepareSource === true
    || (Array.isArray(codeFiles) && codeFiles.length > 0)
    || (isRecord(design?.codePackage) && !isHex64(design.codePackage.factsDigest)),
  );
  let prepared = null;
  if (isRecord(design) && (needsRelationRef || (shouldPrepareSource && (!rest.inputDigest || !isHex64(design.codePackage?.factsDigest))))) {
    prepared = await ws.invoke('product-assembly:prepare', { projectPath: root });
  }
  if (needsRelationRef) {
    const liveVer = prepared?.mechanicalRelations?.version;
    const mrVer = typeof liveVer === 'number' ? liveVer : (design.mechanicalRelations.version ?? 1);
    const mrDoc = { ...design.mechanicalRelations, version: mrVer };
    const mrSha = isHex64(prepared?.mechanicalRelationsVersion) ? prepared.mechanicalRelationsVersion : sha256Hex(JSON.stringify(mrDoc));
    design = { ...design, mechanicalRelations: mrDoc, mechanicalRelationsRef: { path: 'design/mechanical-relations.json', sha256: mrSha, version: mrVer } };
  }
  if (shouldPrepareSource && isRecord(design)) {
    const inputDigest = rest.inputDigest ?? prepared?.inputDigest;
    const expectedVersion = rest.expectedVersion !== undefined ? rest.expectedVersion : (prepared ? (prepared.version ?? null) : null);
    const seedFacts = isHex64(design.codePackage?.factsDigest) ? design.codePackage.factsDigest : prepared?.cadFactsDigest;
    const draftDesign = seedFacts && isRecord(design.codePackage) ? { ...design, codePackage: { ...design.codePackage, factsDigest: seedFacts } } : design;
    const cadRes = await ws.invoke('product-cad:prepare-source', {
      projectPath: root,
      ...(inputDigest ? { inputDigest } : {}),
      expectedVersion,
      design: draftDesign,
    });
    if (isRecord(cadRes?.source)) design = cadRes.source;
    else if (isHex64(cadRes?.cadFactsDigest) && isRecord(design.codePackage)) {
      design = { ...design, codePackage: { ...design.codePackage, factsDigest: cadRes.cadFactsDigest } };
    }
  }

  const requestId = typeof payloadReqId === 'string' && payloadReqId ? payloadReqId : randomUUID();
  const preview = Boolean(values.preview || payloadPreview);
  const contextHandle = rest.contextHandle ?? (!rest.inputDigest && !rest.previewHandle ? prepared?.contextHandle : undefined);
  const req = {
    projectPath: root,
    requestId,
    preview,
    ...rest,
    ...(contextHandle ? { contextHandle } : {}),
    ...(design !== undefined ? { design } : {}),
  };

  const onAbort = () => { ws.invoke('product-assembly:cancel', { projectPath: root, requestId }, { signal: null }).catch(() => {}); };
  if (ctx.signal?.aborted) onAbort(); else ctx.signal?.addEventListener('abort', onAbort, { once: true });
  let res;
  try {
    res = await ws.invoke('product-assembly:generate', req);
  } finally {
    ctx.signal?.removeEventListener('abort', onAbort);
  }

  const conflicts = failedAssemblyConflicts(res);
  const rejected = Boolean(res?.adoptionRejected || res?.interference?.status === 'failed' || conflicts.length > 0);
  const data = { root, host: ws.host, requestId, preview, ...(isRecord(res) ? res : { result: res }) };
  if (rejected) {
    const first = conflicts[0];
    const detail = first ? (first.message ?? `${first.code ?? 'CONFLICT'}${first.suggestedAction ? ` (${first.suggestedAction})` : ''}`) : 'interference check failed';
    return withHostWarnings(fail('ASSEMBLY_CHECK_FAILED', `assembly check failed (${conflicts.length || res?.adoptionRejected?.failed || 1} conflict(s)): ${detail}`, {
      fix: 'fix the failed conflicts in error.details.conflicts (adjust CAD cavities/clearances or mounting), preview with `iterx assembly generate --preview`, then rerun `iterx assembly generate`',
      details: { conflicts },
      data,
      exit: EXIT.CHECK,
    }), ws);
  }
  const label = preview ? 'assembly preview' : 'assembly generated';
  return withHostWarnings(ok({ ...data, text: `${label} via ${ws.host}${res?.version ? ` (version ${res.version})` : ''}` }), ws);
}

async function runStandardParts(ws, root, opts) {
  if (opts.familyId) {
    const getRes = await ws.invoke('standard-parts:get', { id: opts.familyId });
    const entry = getRes?.entry;
    if (!entry?.family) {
      return withHostWarnings(fail('STANDARD_PART_FAMILY_UNKNOWN', `no standard part family "${opts.familyId}"`, {
        fix: 'run `iterx assembly standard-parts --query <text>` to search available families',
        exit: EXIT.CHECK,
      }), ws);
    }
    const listRes = await ws.invoke('standard-parts:list', undefined).catch(() => null);
    const holes = listRes?.holes ?? null;
    const f = entry.family;
    const family = {
      id: f.id,
      standard: f.standard ?? null,
      category: f.category,
      title: f.title,
      shape: f.shape ?? null,
      aliases: f.aliases ?? [],
      sources: f.sources ?? [],
      ...(f.notes ? { notes: f.notes } : {}),
      ...(f.shape === 'set-screw' ? { usageWarning: SET_SCREW_USAGE_WARNING } : {}),
      sizes: (f.sizes ?? []).map((size) => {
        const holeSpec = fastenerHoleSpec(f, size.size, size.dims, holes);
        return {
          size: size.size,
          dims: size.dims,
          lengths: size.lengths ?? f.length ?? null,
          ...(holeSpec ? { holeSpec } : {}),
          ...(size.conflicts?.length ? { conflicts: size.conflicts.map((c) => c.dim) } : {}),
        };
      }),
    };
    return withHostWarnings(ok({
      root,
      host: ws.host,
      version: getRes.version ?? null,
      origin: entry.origin ?? null,
      family,
      text: `standard part "${family.id}" via ${ws.host}: ${family.sizes.length} size(s)${family.usageWarning ? ' (set-screw warning)' : ''}`,
    }), ws);
  }

  const snapshot = await ws.invoke('standard-parts:list', undefined);
  const hits = filterStandardFamilies(snapshot?.families ?? [], {
    query: opts.query,
    category: opts.category,
    shape: opts.shape,
    placeableOnly: !opts.includeUnplaceable,
  });
  const families = hits.slice(0, opts.limit).map((f) => ({
    id: f.id,
    standard: f.standard ?? null,
    title: f.title,
    category: f.category,
    shape: f.shape ?? null,
    aliases: (f.aliases ?? []).slice(0, 4),
    sizes: (f.sizes ?? []).map((s) => s.size).slice(0, 40),
    origin: f.origin ?? 'builtin',
    ...(f.shape === 'set-screw' ? { usageWarning: SET_SCREW_USAGE_WARNING } : {}),
  }));
  return withHostWarnings(ok({
    root,
    host: ws.host,
    version: snapshot?.version ?? null,
    total: hits.length,
    families,
    next: 'pass --id <family-id> to inspect nominal dims, lengths and fastener holeSpec; use construction node {kind:"standard", id, standard:{family,size,lengthMm?}, placement, fastens}',
    text: `standard parts via ${ws.host}: ${hits.length} match(es) (showing ${families.length})`,
  }), ws);
}

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    project: { type: 'string' },
    args: { type: 'string' }, 'args-file': { type: 'string' }, file: { type: 'string' },
    preview: { type: 'boolean' }, 'prepare-source': { type: 'boolean' },
    'candidate-id': { type: 'string' }, candidate: { type: 'string' },
    'expected-version': { type: 'string' }, 'choice-ids': { type: 'string' },
    id: { type: 'string' }, family: { type: 'string' },
    query: { type: 'string' }, category: { type: 'string' }, shape: { type: 'string' },
    'include-unplaceable': { type: 'boolean' }, limit: { type: 'string' },
  });
  const [sub, dir, ...extra] = positionals;
  if (!sub || !SUBCOMMANDS.includes(sub) || extra.length) {
    return usage(sub && !SUBCOMMANDS.includes(sub) ? `unknown assembly subcommand "${sub}" (available: ${SUBCOMMANDS.join(', ')})` : extra.length ? `unexpected argument "${extra[0]}"` : `missing subcommand (${SUBCOMMANDS.join(' | ')})`, command.usage);
  }
  if (dir && values.project) return usage('pass either [path] or --project <dir>, not both', command.usage);

  const allowed = ALLOWED_FLAGS[sub];
  const misplaced = ASSEMBLY_FLAGS.find((k) => values[k] !== undefined && !allowed.has(k));
  if (misplaced) return usage(`--${misplaced} does not apply to iterx assembly ${sub}`, command.usage);

  // 子命令专用参数解析与校验（进入宿主会话前完成，坏参数立刻返回退出码 2）
  let payload = null;
  let candidateId = null;
  let expectedVersionOpt;
  let choiceIds;
  let standardPartsOpts = null;

  if (sub === 'generate') {
    const example = 'iterx assembly generate --args-file assembly.json [--preview] --json';
    const { readPayload } = await import('./project.mjs');
    const read = await readPayload(ctx, values, example);
    if (read.error) return read.error;
    if (!read.payload) return usage('iterx assembly generate needs a JSON payload (--args-file <file> or --args <json>)', command.usage);
    payload = read.payload;
  } else if (sub === 'preview-candidate') {
    if (values['candidate-id'] !== undefined && values.candidate !== undefined && values['candidate-id'] !== values.candidate) {
      return usage('use either --candidate-id or --candidate, not both', command.usage);
    }
    candidateId = (values['candidate-id'] ?? values.candidate ?? '').trim();
    if (!candidateId) return usage('iterx assembly preview-candidate requires --candidate-id <id>', command.usage);
  } else if (sub === 'inspect-installation') {
    if (values['expected-version'] !== undefined) {
      const raw = values['expected-version'].trim();
      if (!raw) return usage('--expected-version must be a non-empty version string or "null"', command.usage);
      expectedVersionOpt = raw === 'null' ? null : raw;
    }
    if (values['choice-ids'] !== undefined) {
      choiceIds = values['choice-ids'].split(',').map((s) => s.trim()).filter(Boolean);
      if (!choiceIds.length || choiceIds.length > 64) {
        return usage('--choice-ids must be 1..64 comma-separated choice IDs', command.usage);
      }
    }
  } else if (sub === 'standard-parts') {
    if (values.id !== undefined && values.family !== undefined && values.id !== values.family) {
      return usage('use either --id or --family, not both', command.usage);
    }
    const rawId = values.id ?? values.family;
    const familyId = rawId !== undefined ? rawId.trim() : undefined;
    if (rawId !== undefined && !familyId) return usage('--id must be a non-empty standard part family id', command.usage);
    if (familyId) {
      const filterFlag = ['query', 'category', 'shape', 'include-unplaceable', 'limit'].find((k) => values[k] !== undefined);
      if (filterFlag) return usage(`--${filterFlag} cannot be combined with --id`, command.usage);
    }
    if (values.category !== undefined && !STANDARD_CATEGORIES.includes(values.category)) {
      return usage(`unknown --category "${values.category}" (available: ${STANDARD_CATEGORIES.join(', ')})`, command.usage);
    }
    let limit = DEFAULT_STANDARD_PARTS_LIMIT;
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STANDARD_PARTS_LIMIT) {
        return usage(`--limit must be an integer in 1..${MAX_STANDARD_PARTS_LIMIT} (got "${values.limit}")`, command.usage);
      }
    }
    standardPartsOpts = {
      familyId,
      query: values.query,
      category: values.category,
      shape: values.shape,
      includeUnplaceable: values['include-unplaceable'] === true,
      limit,
    };
  }

  const start = resolve(ctx.cwd, values.project ?? dir ?? '.');
  const found = await findProjectRoot(start);
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json at or above ${start}`, { fix: 'cd into an IterxAI project or pass --project <dir>', exit: EXIT.USAGE });
  const root = realPath(found);

  const reporter = progressReporter({ io: ctx.io, json: ctx.json, env: ctx.env, onProgress: ctx.onProgress });
  let ws;
  try {
    const { openWorkspaceProject } = await import('../bridge/workspace.mjs');
    ws = await openWorkspaceProject(ctx, root, { report: reporter });
    if (sub === 'prepare') {
      const res = await ws.invoke('product-assembly:prepare', { projectPath: root });
      return withHostWarnings(ok({ root, host: ws.host, ...(isRecord(res) ? res : {}), text: `assembly prepared via ${ws.host} (cadRuntime: ${res?.cadRuntime?.status ?? 'unknown'})` }), ws);
    }
    if (sub === 'read') {
      const res = await ws.invoke('product-assembly:read', { projectPath: root });
      return withHostWarnings(ok({ root, host: ws.host, ...(isRecord(res) ? res : {}), text: `assembly read via ${ws.host} (version: ${res?.version ?? 'none'})` }), ws);
    }
    if (sub === 'inspect') {
      const requestId = randomUUID();
      const onAbort = () => { ws.invoke('product-assembly:cancel', { projectPath: root, requestId }, { signal: null }).catch(() => {}); };
      if (ctx.signal?.aborted) onAbort(); else ctx.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await ws.invoke('product-assembly:inspect', { projectPath: root, requestId });
        return withHostWarnings(ok({ root, host: ws.host, requestId, ...(isRecord(res) ? res : {}), text: `assembly inspected via ${ws.host} (interference: ${res?.interference?.status ?? 'none'})` }), ws);
      } finally {
        ctx.signal?.removeEventListener('abort', onAbort);
      }
    }
    if (sub === 'simulate') {
      const res = await ws.invoke('product-assembly:simulate', { projectPath: root });
      return withHostWarnings(ok({ root, host: ws.host, ...(isRecord(res) ? res : { result: res }), text: `assembly simulated via ${ws.host}` }), ws);
    }
    if (sub === 'undo') {
      const res = await ws.invoke('product-assembly:undo', { projectPath: root });
      return withHostWarnings(ok({ root, host: ws.host, ...(isRecord(res) ? res : {}), text: `assembly undone via ${ws.host} (version: ${res?.version ?? 'none'})` }), ws);
    }
    if (sub === 'candidates') {
      const res = await ws.invoke('product-assembly:candidates', { projectPath: root });
      const count = Array.isArray(res?.candidates) ? res.candidates.length : 0;
      return withHostWarnings(ok({ root, host: ws.host, ...(isRecord(res) ? res : {}), text: `assembly candidates via ${ws.host}: ${count} candidate(s)${res?.chosenId ? ` (chosen: ${res.chosenId})` : ''}` }), ws);
    }
    if (sub === 'preview-candidate') {
      const res = await ws.invoke('product-assembly:preview-candidate', { projectPath: root, candidateId });
      return withHostWarnings(ok({ root, host: ws.host, ...(isRecord(res) ? res : {}), text: `assembly candidate "${candidateId}" previewed via ${ws.host} (interference: ${res?.interference?.status ?? 'none'})` }), ws);
    }
    if (sub === 'installation-choices') {
      const res = await ws.invoke('product-assembly:installation-choices-read', { projectPath: root });
      const count = Array.isArray(res?.document?.choices) ? res.document.choices.length : 0;
      return withHostWarnings(ok({ root, host: ws.host, ...(isRecord(res) ? res : {}), text: `assembly installation choices read via ${ws.host} (choices: ${count}${res?.stale ? ', stale' : ''})` }), ws);
    }
    if (sub === 'inspect-installation') {
      const expectedVersion = expectedVersionOpt !== undefined
        ? expectedVersionOpt
        : ((await ws.invoke('product-assembly:read', { projectPath: root }))?.version ?? null);
      const requestId = randomUUID();
      const onAbort = () => { ws.invoke('product-assembly:cancel-installation-inspection', { projectPath: root, requestId }, { signal: null }).catch(() => {}); };
      if (ctx.signal?.aborted) onAbort(); else ctx.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await ws.invoke('product-assembly:inspect-installation', {
          projectPath: root,
          expectedVersion,
          requestId,
          ...(choiceIds ? { choiceIds } : {}),
        });
        const checks = Array.isArray(res?.checks) ? res.checks.length : 0;
        return withHostWarnings(ok({ root, host: ws.host, requestId, ...(isRecord(res) ? res : {}), text: `assembly installation inspected via ${ws.host} (status: ${res?.status ?? 'unknown'}, checks: ${checks})` }), ws);
      } finally {
        ctx.signal?.removeEventListener('abort', onAbort);
      }
    }
    if (sub === 'standard-parts') {
      return await runStandardParts(ws, root, standardPartsOpts);
    }
    return await runGenerate(ctx, ws, root, payload, values);
  } catch (e) {
    if (e.code === 'USAGE') return usage(e.message, command.usage);
    if (!e.code) throw e;
    const exit = e.code === 'CANCELLED' ? EXIT.ERROR : e.code === 'PROJECT_LOCKED' || !e.channel ? EXIT.ENV : EXIT.CHECK;
    const fix = e.fix ?? (e.code === 'PROJECT_LOCKED'
      ? 'another process holds .iterx/project.lock; wait for it to finish, then rerun'
      : 'inspect the error message, run `iterx assembly prepare --json` or `iterx rules assembly`, fix the input and retry');
    return fail(e.code, e.message, { fix, exit });
  } finally {
    ws?.close();
  }
}
