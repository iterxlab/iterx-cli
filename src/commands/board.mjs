/**
 * [INPUT]: 依赖 bridge/workspace 的 openWorkspaceProject（桌面端或运行时的同一份 board:generate / board:plan-space IPC）、
 *          bridge/args、bridge/desktop 的 realPath、project/load 的项目根、project/board-status 的成板阶段判定（classifyBoardStatus/readProjectBoardFacts）、core/output、core/progress，以及项目 docs/01-selection.json（只读计算 boardMounting）。
 * [OUTPUT]: 对外提供 command、run(ctx)、boardGenerateRequest、boardPlanRequest、summarizeBoardResult：`iterx board generate`
 *           只读空间规划/初版/布局布线/成板/重新布线/只补制造文件，完整保留桌面回执字段（prototype 细节、boardMounting、qualityHandoff、
 *           webGeometryConfirmation、unverifiedPadAcceptance、blockingIssues、manufacturingContinuation 与非阻断 warnings 如 FIRMWARE_EVIDENCE / BOARD_FOOTPRINT_UPDATED），
 *           并显式输出 boardStatus（'prototype-only' | 'routed' | 'jlc-ready' | 'none'）、traceCount 与 jlcReady 防止把 0 走线初版混同于可打板成板。
 * [POS]: commands 的成板入口。算法、门禁与写盘全在桌面端服务里（与桌面「成板」按钮同一份代码），本文件只把参数投影成与桌面
 *        generate_board 工具相同的 IPC 请求（layout 带 autoroute 与可选 layout_placement、prototype_placement 支持 preserve|search|adjust 与 outline_scale、
 *        resume_manufacturing → handoffOnly + step manufacturing、plan → board:plan-space 支持 outlines/outline_scales/planning_placement，CLI-060），
 *        翻译结果（从多段中文阻断文本提取稳定短码并映射下一步指引，CLI-054；固件证据按桌面口径作为非阻断 FIRMWARE_EVIDENCE 事实回报，不再触发自动验收）；CLI 不复制成板逻辑。
 *        不持有 CLI 项目写锁：宿主写队列（runBoardProjectWrite）在写入时取同一把 <root>/.iterx/project.lock，自持会让宿主等满 20 分钟报 PROJECT_LOCKED。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openWorkspaceProject } from '../bridge/workspace.mjs';
import { parse, usage } from '../bridge/args.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { findProjectRoot } from '../project/load.mjs';
import { classifyBoardStatus, readProjectBoardFacts } from '../project/board-status.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import { progressReporter } from '../core/progress.mjs';

export const MODES = ['plan', 'prototype', 'layout', 'board', 'generate', 'reroute'];
const PROCESS = ['double', 'single-top'];
export const PLACEMENT = ['preserve', 'search', 'adjust'];
export const LAYOUT_PLACEMENT = ['optimize', 'adjust'];

const MAX_BLOCKING_ISSUES = 12;
const SHOWN_UNCONNECTED_NETS = 5;
const SHOWN_RULE_ISSUES = 8;

export const command = {
  name: 'board',
  summary: 'Generate the PCB with the desktop engine: prototype → layout → autoroute → DRC → Gerber/drill/JLC package (same code as the desktop "成板")',
  usage: [
    `iterx board generate [path] [--mode ${MODES.filter((m) => m !== 'plan').join('|')}] [--prototype-placement ${PLACEMENT.join('|')}] [--outline-scale <0.2..3>] [--layout-placement ${LAYOUT_PLACEMENT.join('|')}] [--process ${PROCESS.join('|')}] [--double-sided] [--resume-manufacturing [true]] [--json]`,
    `iterx board generate [path] --mode plan [--outlines '<json>' | --outlines-file <file>] [--outline-scales '<json>'] [--planning-placement ${PLACEMENT.join('|')}] [--json]   (read-only outline/placement comparison; nothing is written)`,
  ].join('\n'),
  subcommands: ['generate'],
};

/* ------------------------------------------------------------------ *
 * 受控失败 → 下一步：从阻断文本提取稳定机器短码，只按桌面端给出的阻断码决定，不猜
 * ------------------------------------------------------------------ */
const MACHINE_CODE = /^([A-Z][A-Z0-9_]{2,}|[a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?::\s*|$)/;

const FIX = {
  PROTOTYPE_REQUIRED: (dir) => `run \`iterx board generate ${dir} --mode prototype\` to re-adopt the prototype, then rerun \`iterx board generate ${dir}\``,
  PROTOTYPE_DRAFT_SAVE_REQUIRED: (dir) => `run \`iterx board generate ${dir} --mode prototype\`, then rerun`,
  PLACEMENT_CONSTRAINTS_INFEASIBLE: (dir) => `compare candidate outlines with \`iterx board generate ${dir} --mode plan --outlines-file outlines.json --planning-placement search\`, enlarge or relax boardOutline / placement constraints in design/constraints.json, then rerun \`iterx board generate ${dir} --mode prototype --prototype-placement search\``,
  PROTOTYPE_BLOCKED: (dir) => `inspect error.details.errors, compare candidate outlines with \`iterx board generate ${dir} --mode plan\` or adjust design/constraints.json, then rerun \`iterx board generate ${dir} --mode prototype --prototype-placement search\``,
  PROTOTYPE_FAILURE_REUSED: (dir) => `inputs have not changed since the previous failed prototype attempt; update boardOutline / placement constraints in design/constraints.json or netlist first, then rerun \`iterx board generate ${dir} --mode prototype --prototype-placement search\``,
  BOARD_INPUT_UNCHANGED: (dir) => `inputs have not changed since the previous incomplete routing attempt; adjust placement/constraints, scale the outline with \`iterx board generate ${dir} --mode plan --planning-placement adjust --outline-scales "[1.05,1.1,1.2]"\`, or change component/rules before rerunning`,
  'unverified-pad-geometry': (dir) => `one or more selected SKUs have estimated/unverified pad geometry (see error.details.errors); after recording verified or drawing/seller pad coordinates in 选型/, rerun \`iterx board generate ${dir} --mode prototype --prototype-placement adjust\`, or stop at \`iterx board generate ${dir} --mode layout\``,
  'web-pad-geometry-unconfirmed': (dir) => `board and routing are saved, but web-sourced pad geometry requires explicit user confirmation in the IterxAI desktop Make page (see data.webGeometryConfirmation); after the user confirms, run \`iterx board generate ${dir} --resume-manufacturing\``,
};

function fixFor(codes, dir, result) {
  const mapped = codes.map((c) => FIX[c]?.(dir)).find(Boolean);
  if (mapped) return mapped;
  const cont = result?.manufacturingContinuation?.continuation;
  if (cont === 'await-user-confirmation') return FIX['web-pad-geometry-unconfirmed'](dir);
  if (cont === 'regenerate-board') return FIX['unverified-pad-geometry'](dir);
  if (cont === 'resume-manufacturing-only') {
    return `board and routing are saved; fix the blockers in error.details (and data.blockingIssues), then run \`iterx board generate ${dir} --resume-manufacturing\``;
  }
  return 'fix the errors listed in error.details and rerun `iterx board generate`';
}

/** 拆解单行前缀错误码链（如 "PROTOTYPE_BLOCKED: PLACEMENT_CONSTRAINTS_INFEASIBLE: 中文说明"）。 */
function splitLeadingCodes(line) {
  const codes = [];
  let body = String(line ?? '').trim();
  while (body) {
    const m = MACHINE_CODE.exec(body);
    if (!m) break;
    codes.push(m[1]);
    body = body.slice(m[0].length).trim();
  }
  return { codes, body };
}

/** 从桌面端成板错误对象拆出稳定机器短码、按具体度排序的候选码与去重后的说明正文。 */
function normalizeBoardFailure(e) {
  const orderedCodes = [];
  const push = (c) => { if (c && !orderedCodes.includes(c)) orderedCodes.push(c); };
  for (const raw of e.blockers ?? []) {
    const lines = String(raw ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    lines.forEach((line, idx) => {
      const { codes } = splitLeadingCodes(line);
      for (const c of idx === 0 ? [...codes].reverse() : codes) push(c);
    });
  }
  for (const c of [...splitLeadingCodes(e.code).codes].reverse()) push(c);
  const code = orderedCodes[0] ?? 'BOARD_GENERATION_FAILED';
  const rawMessage = String(e.message ?? e.blockers?.join('\n') ?? 'board generation failed');
  const msgLines = rawMessage.split(/\r?\n/);
  const first = splitLeadingCodes(msgLines[0]);
  const cleanedFirst = first.codes.length && first.body ? first.body : msgLines[0];
  const message = [cleanedFirst, ...msgLines.slice(1)].join('\n').trim() || rawMessage;
  return { code, codes: orderedCodes, message };
}

/* ------------------------------------------------------------------ *
 * 桌面回执投影：boardMounting、qualityHandoff、blockingIssues 与 warnings
 * ------------------------------------------------------------------ */

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 与桌面 board-mounting-receipt.ts / selectionBoardMounting 同一规则，只读 docs/01-selection.json。 */
async function readBoardMounting(root) {
  let raw;
  try { raw = await readFile(join(root, 'docs/01-selection.json'), 'utf8'); } catch { return undefined; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  const items = Array.isArray(parsed?.items) ? parsed.items : null;
  if (!items) return undefined;
  return items.map((item, index) => {
    const ref = item?.instance_id
      || (item?.source === 'virtual_design' ? item?.model || `item-${index + 1}` : item?.id || `item-${index + 1}`);
    const bm = item?.board_mounting;
    if (bm === 'off_board') return { ref, placement: 'off_board' };
    if (isRecord(bm) && bm.mode === 'off_board') {
      return {
        ref,
        placement: 'off_board',
        ...(typeof bm.reason === 'string' && bm.reason.trim() ? { reason: bm.reason.trim() } : {}),
        ...(typeof bm.detail === 'string' && bm.detail.trim() ? { detail: bm.detail.trim() } : {}),
      };
    }
    return { ref, placement: 'on_board' };
  });
}

/** 提取板上真实阻断级错误条目（最多 12 条，与桌面 tool-board-tools.ts blockingIssues 同一投影）。 */
function extractBlockingIssues(result) {
  if (Array.isArray(result.blockingIssues)) {
    return {
      shown: result.blockingIssues,
      omitted: typeof result.omittedBlockingIssues === 'number' ? result.omittedBlockingIssues : 0,
    };
  }
  const issues = result.board?.drcResult?.issues;
  if (!Array.isArray(issues)) return { shown: [], omitted: 0 };
  const errors = issues.filter((issue) => issue?.severity === 'error');
  const shown = errors.slice(0, MAX_BLOCKING_ISSUES).map(({ domain, code, message, location, path, fix }) => ({
    ...(domain !== undefined ? { domain } : {}),
    code,
    message,
    ...(location !== undefined ? { location } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(fix !== undefined ? { fix } : {}),
  }));
  return { shown, omitted: Math.max(0, errors.length - shown.length) };
}

/** 从 board:generate 回执构建有界、版本绑定的质量交接摘要（与桌面 boardQualityHandoff 对齐）。 */
function buildQualityHandoff(result) {
  if (result.qualityHandoff) return result.qualityHandoff;
  if (result.mode === 'prototype') return undefined;
  const evidence = result.qualityEvidence;
  const report = result.report?.routingQuality;
  const boardFileVersion = result.boardFileVersion ?? null;
  if (!evidence && !report && !boardFileVersion) return undefined;

  const boardSaved = (result.files ?? []).some((f) => f.relativePath === 'board/board.json');
  const reasons = [];
  const mismatchedInputs = [];
  if (!evidence) reasons.push('quality-evidence-not-present');
  else {
    if (!boardFileVersion || !evidence.boardFileVersion) reasons.push('board-file-version-not-recorded');
    if (boardFileVersion && evidence.boardFileVersion && boardFileVersion !== evidence.boardFileVersion) {
      mismatchedInputs.push('boardFileVersion');
    }
  }
  const bindingStatus = mismatchedInputs.length ? 'stale' : reasons.length ? 'unavailable' : 'bound';
  const binding = {
    status: bindingStatus,
    reusableAsCurrentFact: bindingStatus === 'bound',
    ...(boardFileVersion ? { boardFileVersion } : {}),
    ...(evidence?.fileVersion ? { evidenceFileVersion: evidence.fileVersion } : {}),
    reasons,
    mismatchedInputs,
  };

  let quality;
  if (!report) {
    quality = { status: 'unavailable', reason: 'No routing quality report in this result.' };
  } else if (bindingStatus !== 'bound') {
    quality = {
      status: 'unbound',
      reason: `Quality evidence is not bound to this board version (${[...reasons, ...mismatchedInputs].join(',')}).`,
    };
  } else {
    const nets = Array.isArray(report.nets) ? report.nets : [];
    const unconnectedNets = nets.filter((n) => !n.connected);
    const issues = Array.isArray(report.issues) ? report.issues : [];
    quality = {
      status: 'available',
      ...(report.version !== undefined ? { reportVersion: report.version } : {}),
      state: report.state,
      ...(report.policy !== undefined ? { policy: report.policy } : {}),
      ...(report.nextAction !== undefined ? { nextAction: report.nextAction } : {}),
      candidateCount: Array.isArray(report.candidates) ? report.candidates.length : 0,
      unconnected: {
        total: unconnectedNets.length,
        omitted: Math.max(0, unconnectedNets.length - SHOWN_UNCONNECTED_NETS),
        truncated: unconnectedNets.length > SHOWN_UNCONNECTED_NETS,
        netCount: nets.length,
        connectedNets: nets.length - unconnectedNets.length,
        shown: unconnectedNets.slice(0, SHOWN_UNCONNECTED_NETS).map((n) => ({
          name: n.name,
          kind: n.kind,
          priority: n.priority,
          componentRefs: n.componentRefs ?? [],
          missingPins: n.missingPins ?? [],
        })),
      },
      ruleIssues: {
        total: issues.length,
        omitted: Math.max(0, issues.length - SHOWN_RULE_ISSUES),
        truncated: issues.length > SHOWN_RULE_ISSUES,
        errorCount: issues.filter((i) => i.severity === 'error').length,
        warningCount: issues.filter((i) => i.severity === 'warn').length,
        shown: issues.slice(0, SHOWN_RULE_ISSUES).map((i) => ({
          code: i.code,
          severity: i.severity,
          domain: i.domain ?? null,
          message: i.message,
          location: i.location ?? null,
          path: i.path ?? null,
          fix: i.fix ?? null,
        })),
      },
    };
  }

  return {
    version: 'board-routing-handoff/v1',
    board: { path: 'board/board.json', saved: boardSaved, writtenThisCall: boardSaved, fileVersion: boardFileVersion },
    versions: {
      boardFileVersion,
      evidence: evidence ? {
        path: evidence.path,
        fileVersion: evidence.fileVersion,
        boardFileVersion: evidence.boardFileVersion,
        documentVersion: evidence.documentVersion ?? null,
        inputVersions: evidence.inputVersions ?? {},
      } : null,
      binding,
    },
    ...(result.manufacturingContinuation ? {
      manufacturing: {
        status: 'manufacturing-blocked',
        boardSaved: result.manufacturingContinuation.boardSaved,
        continuation: result.manufacturingContinuation.continuation,
        blockedTargets: (result.manufacturingContinuation.blockedTargets ?? []).map((t) => ({
          target: t.target,
          blockers: t.blockers ?? [],
        })),
        instruction: result.manufacturingContinuation.instruction,
      },
    } : {}),
    quality,
  };
}

function collectWarnings(result) {
  const seen = new Set();
  const list = [];
  const push = (raw) => {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (s && !seen.has(s)) { seen.add(s); list.push(s); }
  };
  for (const w of result.warnings ?? []) push(w);
  if (!result.ok) for (const w of result.error?.warnings ?? []) push(w);
  for (const n of result.notes ?? []) push(n);
  return list;
}

function warningEntry(message) {
  const m = MACHINE_CODE.exec(message);
  return { code: m ? m[1] : 'BOARD_WARNING', message };
}

function deriveBoardReadiness(result, files, stages, blocking, diskBoard) {
  const isProto = result.mode === 'prototype' || result.prototype?.routing === 'not-performed';
  let traceCount = null;
  if (isProto) {
    traceCount = 0;
  } else if (Array.isArray(result.board?.traces)) {
    traceCount = result.board.traces.length;
  } else if (Array.isArray(result.board?.tracks)) {
    traceCount = result.board.tracks.length;
  } else {
    for (const s of stages) {
      if (typeof s?.summary?.traces === 'number') { traceCount = s.summary.traces; break; }
      if (typeof s?.summary?.traceCount === 'number') { traceCount = s.summary.traceCount; break; }
    }
    if (traceCount === null && diskBoard?.hasBoardFile && !diskBoard.boardInvalid && typeof diskBoard.traceCount === 'number') {
      traceCount = diskBoard.traceCount;
    }
  }

  let drcErrorCount = null;
  if (Array.isArray(result.board?.drcResult?.issues)) {
    drcErrorCount = result.board.drcResult.issues.filter((i) => i?.severity === 'error').length;
  } else if (blocking.shown.length > 0 || blocking.omitted > 0) {
    drcErrorCount = blocking.shown.length + blocking.omitted;
  } else {
    for (const s of stages) {
      if (typeof s?.summary?.drcErrors === 'number') { drcErrorCount = s.summary.drcErrors; break; }
    }
    if (drcErrorCount === null && typeof diskBoard?.drcErrorCount === 'number') {
      drcErrorCount = diskBoard.drcErrorCount;
    }
  }

  const jlcFileWritten = files.some((f) => f.kind === 'jlc' || /(?:^|\/)iterxai-jlc-ready\.zip$/i.test(f.path));
  const jlcStageReady = stages.some((s) => s.id === 'jlc' && s.status === 'ready');
  const allowsDiskJlc = !isProto && result.mode !== 'layout' && result.mode !== 'reroute';
  const jlcZipExists = jlcFileWritten || jlcStageReady || Boolean(allowsDiskJlc && diskBoard?.hasJlcZip);
  const boardExists = files.some((f) => f.path === 'board/board.json' || f.kind === 'board')
    || Boolean(result.board)
    || Boolean(diskBoard?.hasBoardFile);
  const manufacturingBlocked = Boolean(result.manufacturingContinuation && result.manufacturingContinuation.status !== 'ready');
  const routingConnectedNets = typeof result.report?.routingCompletion?.connectedNets === 'number'
    ? result.report.routingCompletion.connectedNets
    : null;

  return classifyBoardStatus({
    mode: isProto ? 'prototype' : result.mode,
    ok: result.ok !== false,
    boardExists,
    boardInvalid: Boolean(!files.some((f) => f.path === 'board/board.json' || f.kind === 'board') && !result.board && diskBoard?.boardInvalid),
    traceCount,
    drcErrorCount,
    jlcZipExists,
    manufacturingBlocked,
    routingConnectedNets,
  });
}

export function summarizeBoardResult(root, result, { boardMounting, diskBoard } = {}) {
  const files = (result.files ?? []).map((f) => ({ path: f.relativePath, kind: f.kind, bytes: f.bytes }));
  const stages = (result.jlcPipeline?.stages ?? []).map((s) => ({ id: s.id, status: s.status, summary: s.summary }));
  const mounting = result.boardMounting ?? boardMounting;
  const qualityHandoff = buildQualityHandoff(result);
  const blocking = extractBlockingIssues(result);
  const warnings = collectWarnings(result);
  const readiness = deriveBoardReadiness(result, files, stages, blocking, diskBoard);
  return {
    root,
    mode: result.mode,
    generatedAt: result.generatedAt,
    boardStatus: readiness.boardStatus,
    traceCount: readiness.traceCount,
    jlcReady: readiness.jlcReady,
    files,
    stages,
    routing: result.report?.routingCompletion ?? null,
    physical: result.report?.physicalConsistency ?? null,
    ...(result.boardFileVersion !== undefined ? { boardFileVersion: result.boardFileVersion } : {}),
    ...(result.qualityEvidence !== undefined ? { qualityEvidence: result.qualityEvidence } : {}),
    ...(result.prototype !== undefined ? { prototype: result.prototype } : {}),
    ...(result.prototypeStageTimingsMs !== undefined ? { prototypeStageTimingsMs: result.prototypeStageTimingsMs } : {}),
    ...(mounting !== undefined ? { boardMounting: mounting } : {}),
    ...(qualityHandoff !== undefined ? { qualityHandoff } : {}),
    ...(result.webGeometryConfirmation !== undefined ? { webGeometryConfirmation: result.webGeometryConfirmation } : {}),
    ...(result.unverifiedPadAcceptance !== undefined ? { unverifiedPadAcceptance: result.unverifiedPadAcceptance } : {}),
    ...(result.manufacturingContinuation !== undefined ? { manufacturingContinuation: result.manufacturingContinuation } : {}),
    ...(blocking.shown.length ? { blockingIssues: blocking.shown } : {}),
    ...(blocking.omitted > 0 ? { omittedBlockingIssues: blocking.omitted } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

function text(data, host) {
  const lines = [`${data.mode} via ${host}: ${data.files.length} file(s) written`];
  lines.push(`  boardStatus: ${data.boardStatus}${data.traceCount !== null ? ` (${data.traceCount} trace(s))` : ''}, jlcReady: ${data.jlcReady ? 'yes' : 'no'}`);
  for (const s of data.stages) lines.push(`  ${s.id.padEnd(7)} ${s.status}${s.summary ? `  ${JSON.stringify(s.summary)}` : ''}`);
  if (data.routing) lines.push(`  routing ${data.routing.status}: ${data.routing.connectedNets}/${data.routing.requiredNets} nets`);
  if (data.prototype) {
    const p = data.prototype;
    lines.push(`  prototype: ${p.candidateCount ?? 0} candidate(s), receipt ${p.receiptPath ?? 'design/prototype-receipt.json'}`);
    if (p.pinChanges?.length) lines.push(`  pinChanges: ${p.pinChanges.length} signal(s) reassigned`);
    if (p.nominalGeometryRefs?.length) lines.push(`  nominalGeometry: ${p.nominalGeometryRefs.join(', ')}${p.nominalGeometryAccepted ? ' (accepted)' : ''}`);
    if (p.ercErrors?.length) lines.push(`  ercErrors: ${p.ercErrors.length}`);
    if (p.exposedPortGaps?.length) lines.push(`  exposedPortGaps: ${p.exposedPortGaps.length}`);
    if (p.padRuleConflicts?.length) lines.push(`  padRuleConflicts: ${p.padRuleConflicts.length}`);
  }
  if (data.boardMounting?.length) {
    const off = data.boardMounting.filter((m) => m.placement === 'off_board').length;
    const on = data.boardMounting.length - off;
    lines.push(`  mounting: ${on} on-board, ${off} off-board`);
  }
  if (data.qualityHandoff?.quality?.status === 'available') {
    const q = data.qualityHandoff.quality;
    lines.push(`  quality: ${q.state} (${q.unconnected?.connectedNets ?? '?'}/${q.unconnected?.netCount ?? '?'} nets, ${q.ruleIssues?.errorCount ?? 0} error(s))`);
  }
  if (data.manufacturingContinuation) {
    lines.push(`  manufacturing: ${data.manufacturingContinuation.status} (${data.manufacturingContinuation.continuation})`);
  }
  if (data.blockingIssues?.length) {
    const first = data.blockingIssues[0];
    lines.push(`  blockingIssues: ${data.blockingIssues.length} error(s)${data.omittedBlockingIssues ? ` (+${data.omittedBlockingIssues} more)` : ''}${first?.code ? ` — ${first.code}: ${first.message}` : ''}`);
  }
  if (data.webGeometryConfirmation?.required && !data.webGeometryConfirmation.confirmed) {
    const refs = (data.webGeometryConfirmation.items ?? []).map((i) => i.ref).join(', ');
    lines.push(`  webGeometryConfirmation: user confirmation required${refs ? ` (${refs})` : ''}`);
  }
  if (data.unverifiedPadAcceptance?.required) {
    lines.push(`  unverifiedPadAcceptance: ${data.unverifiedPadAcceptance.accepted ? 'accepted by user' : 'not accepted'}`);
  }
  return lines.join('\n');
}

function report(root, result, host, extras) {
  const summary = summarizeBoardResult(root, result, extras);
  const data = { ...summary, host, notes: result.notes ?? [] };
  if (result.ok) {
    const warnings = (summary.warnings ?? []).map(warningEntry);
    return ok({ ...data, text: text(data, host) }, warnings);
  }
  const e = result.error ?? {};
  const failure = normalizeBoardFailure(e);
  // 设计/制造门禁未过：退出码 4（校验未通过），已保存的板图与受阻续跑事实仍在 data 中。
  return fail(failure.code, failure.message, {
    fix: fixFor(failure.codes, JSON.stringify(root), result),
    details: { errors: e.errors ?? [], warnings: e.warnings ?? [], targets: e.targets ?? [] },
    data: { ...data, text: text(data, host) },
    exit: EXIT.CHECK,
  });
}

/** 宿主自身的说明（如运行时的 iterb 与 CLI 不是同一实现、缓存不共用）一并交回。 */
function withHostWarnings(out, ws) {
  if (ws.warnings?.length) {
    out.warnings = [...ws.warnings, ...out.warnings];
    if (out.ok) out.status = 'warn';
  }
  return out;
}

async function generate(ctx, root, req) {
  const reporter = progressReporter({ io: ctx.io, json: ctx.json, env: ctx.env });
  const boardMounting = await readBoardMounting(root);
  const ws = await openWorkspaceProject(ctx, root, { report: reporter });
  try {
    const result = await ws.invoke('board:generate', req);
    const diskBoard = await readProjectBoardFacts(root);
    return withHostWarnings(report(root, result, ws.host, { boardMounting, diskBoard }), ws);
  } finally {
    ws.close();
  }
}

function planText(plan, host) {
  const lines = [`plan via ${host}: ${plan.status} (read-only, nothing written)`];
  for (const c of plan.candidates ?? []) lines.push(`  ${String(c.id).padEnd(16)} ${c.status}  ${c.layouts?.length ?? 0} layout(s)`);
  for (const i of plan.issues ?? []) lines.push(`  ${i.code}${i.ref ? ` ${i.ref}` : ''}: ${i.message}`);
  if (plan.nextAction) lines.push(`next: ${plan.nextAction}`);
  return lines.join('\n');
}

/** mode=plan：只读空间比较（board:plan-space），与桌面 generate_board(mode="plan") 同一服务；回执未采用、不写文件。 */
async function planSpace(ctx, root, req) {
  const reporter = progressReporter({ io: ctx.io, json: ctx.json, env: ctx.env });
  const ws = await openWorkspaceProject(ctx, root, { report: reporter });
  try {
    const plan = await ws.invoke('board:plan-space', req);
    return withHostWarnings(ok({ root, mode: 'plan', host: ws.host, ...plan, text: planText(plan, ws.host) }), ws);
  } finally {
    ws.close();
  }
}

/**
 * CLI 参数 → board:generate 请求，与桌面 generate_board 工具的投影一致：
 * layout 带 autoroute（不带时宿主只摆放不布线）；resume_manufacturing 与 --handoff-only 都是只从已保存板图补制造文件。
 */
export function boardGenerateRequest(root, o) {
  return {
    projectPath: root, mode: o.mode,
    ...(o.resumeManufacturing ? { step: 'manufacturing', handoffOnly: true } : {}),
    ...(o.prototypePlacement ? { prototypePlacement: o.prototypePlacement } : {}),
    ...(o.outlineScale !== undefined ? { outlineScale: o.outlineScale } : {}),
    ...(o.layoutPlacement ? { layoutPlacement: o.layoutPlacement } : {}),
    ...(o.process ? { manufacturing: { processMode: o.process } } : {}),
    ...(o.doubleSided ? { componentSideMode: 'double-auto' } : {}),
    ...(o.mode === 'layout' ? { autoroute: true } : {}),
  };
}

/** CLI 参数 → board:plan-space 请求（BoardSpacePlanReqSchema）。 */
export function boardPlanRequest(root, o) {
  return {
    projectPath: root, requestId: o.requestId ?? randomUUID(),
    ...(o.outlines ? { outlines: o.outlines } : {}),
    ...(o.outlineScales ? { outlineScales: o.outlineScales } : {}),
    ...(o.planningPlacement ? { placement: o.planningPlacement } : {}),
  };
}

/** --resume-manufacturing 可以裸用，也可以按生成参考写成 `--resume-manufacturing true`。 */
function normalizeResume(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--resume-manufacturing') { out.push(argv[i]); continue; }
    const next = argv[i + 1];
    if (next === 'true' || next === 'false') { out.push(`--resume-manufacturing=${next}`); i++; } else out.push('--resume-manufacturing=true');
  }
  return out;
}

async function readOutlines(ctx, values) {
  if (values.outlines !== undefined && values['outlines-file'] !== undefined) return { error: usage('use either --outlines or --outlines-file, not both', command.usage) };
  let raw = values.outlines;
  if (values['outlines-file'] !== undefined) {
    try { raw = await readFile(resolve(ctx.cwd, values['outlines-file']), 'utf8'); } catch (e) { return { error: usage(`cannot read --outlines-file: ${e.message}`, command.usage) }; }
  }
  if (raw === undefined) return { outlines: undefined };
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { return { error: usage(`--outlines is not valid JSON: ${e.message}`, 'write [{"id":"a","outline":{...}}] to a file and pass --outlines-file outlines.json') }; }
  const outlines = Array.isArray(parsed) ? parsed : parsed?.outlines;
  if (!Array.isArray(outlines) || !outlines.length) return { error: usage('--outlines must be a non-empty JSON array [{id, outline}] (or {"outlines":[...]})', command.usage) };
  return { outlines };
}

function parseOutlineScales(raw) {
  if (raw === undefined) return { scales: undefined };
  let items;
  if (String(raw).trim().startsWith('[')) {
    try { items = JSON.parse(raw); } catch (e) { return { error: usage(`--outline-scales is not valid JSON: ${e.message}`, command.usage) }; }
  } else {
    items = String(raw).split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  }
  if (!Array.isArray(items) || items.length < 1 || items.length > 8 || items.some((n) => typeof n !== 'number' || !Number.isFinite(n) || n < 0.2 || n > 3)) {
    return { error: usage('--outline-scales must be 1..8 numbers in [0.2, 3], e.g. "[1.05,1.1,1.2]"', command.usage) };
  }
  return { scales: items };
}

export async function run(ctx) {
  const { values, positionals } = parse(normalizeResume(ctx.argv), {
    mode: { type: 'string', default: 'generate' }, process: { type: 'string' },
    'double-sided': { type: 'boolean' }, 'handoff-only': { type: 'boolean' }, 'resume-manufacturing': { type: 'string' },
    'prototype-placement': { type: 'string' }, 'planning-placement': { type: 'string' }, 'layout-placement': { type: 'string' },
    'outline-scale': { type: 'string' }, 'outline-scales': { type: 'string' },
    outlines: { type: 'string' }, 'outlines-file': { type: 'string' },
  });
  const [sub, dir, ...extra] = positionals;
  if (sub !== 'generate' || extra.length) return usage(sub ? `unknown board subcommand "${sub}"` : 'missing subcommand', command.usage);
  const mode = values.mode;
  if (!MODES.includes(mode)) return usage(`unknown mode "${mode}" (available: ${MODES.join(', ')})`, command.usage);
  if (values.process && !PROCESS.includes(values.process)) return usage(`unknown process "${values.process}" (available: ${PROCESS.join(', ')})`, command.usage);
  for (const flag of ['prototype-placement', 'planning-placement']) {
    if (values[flag] !== undefined && !PLACEMENT.includes(values[flag])) return usage(`unknown --${flag} "${values[flag]}" (available: ${PLACEMENT.join(', ')})`, command.usage);
  }
  if (values['layout-placement'] !== undefined && !LAYOUT_PLACEMENT.includes(values['layout-placement'])) {
    return usage(`unknown --layout-placement "${values['layout-placement']}" (available: ${LAYOUT_PLACEMENT.join(', ')})`, command.usage);
  }
  let outlineScale;
  if (values['outline-scale'] !== undefined) {
    outlineScale = Number(values['outline-scale']);
    if (!Number.isFinite(outlineScale) || outlineScale < 0.2 || outlineScale > 3) {
      return usage(`--outline-scale must be a number in [0.2, 3] (got "${values['outline-scale']}")`, command.usage);
    }
    if (mode !== 'prototype' || values['prototype-placement'] !== 'adjust') {
      return usage('--outline-scale requires --mode prototype --prototype-placement adjust', command.usage);
    }
  }
  const resumeRaw = values['resume-manufacturing'];
  if (resumeRaw !== undefined && resumeRaw !== 'true' && resumeRaw !== 'false') return usage(`--resume-manufacturing takes true or false (got "${resumeRaw}")`, command.usage);
  const resumeManufacturing = resumeRaw === 'true' || values['handoff-only'] === true;
  // 与桌面 generate_board 同一组互斥：plan 只读，不补制造、不用 prototype_placement；outlines/outline_scales/planning_placement 只属于 plan
  if (mode === 'plan') {
    if (resumeManufacturing) return usage('--mode plan is read-only and cannot resume manufacturing (BOARD_SPACE_READ_ONLY)', command.usage);
    const misplaced = ['prototype-placement', 'layout-placement', 'outline-scale', 'process', 'double-sided'].find((f) => values[f] !== undefined);
    if (misplaced) return usage(`--${misplaced} does not apply to --mode plan (plan placement uses --planning-placement; adopt a layout with --mode prototype)`, command.usage);
  } else {
    const misplaced = ['outlines', 'outlines-file', 'outline-scales', 'planning-placement'].find((f) => values[f] !== undefined);
    if (misplaced) return usage(`--${misplaced} only applies to --mode plan (BOARD_SPACE_PLAN_ONLY)`, command.usage);
    if (values['layout-placement'] !== undefined && !['layout', 'board', 'generate'].includes(mode)) {
      return usage(`--layout-placement only applies to --mode layout|board|generate (got --mode ${mode})`, command.usage);
    }
  }
  const outlines = mode === 'plan' ? await readOutlines(ctx, values) : { outlines: undefined };
  if (outlines.error) return outlines.error;
  const scales = mode === 'plan' ? parseOutlineScales(values['outline-scales']) : { scales: undefined };
  if (scales.error) return scales.error;
  if ((outlines.outlines?.length ?? 0) + (scales.scales?.length ?? 0) > 8) {
    return usage('--outlines and --outline-scales together allow at most 8 candidates', command.usage);
  }

  const found = await findProjectRoot(resolve(ctx.cwd, dir ?? '.'));
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json at or above ${resolve(ctx.cwd, dir ?? '.')}`, { fix: 'cd into an IterxAI project or pass its path', exit: EXIT.USAGE });
  const root = realPath(found);
  try {
    // 不取 CLI 项目写锁：宿主写队列写入时持有同一把 .iterx/project.lock（与 sync/build 的互斥由它完成）。
    if (mode === 'plan') return await planSpace(ctx, root, boardPlanRequest(root, { outlines: outlines.outlines, outlineScales: scales.scales, planningPlacement: values['planning-placement'] }));
    return await generate(ctx, root, boardGenerateRequest(root, {
      mode,
      resumeManufacturing,
      prototypePlacement: values['prototype-placement'],
      outlineScale,
      layoutPlacement: values['layout-placement'],
      process: values.process,
      doubleSided: values['double-sided'] === true,
    }));
  } catch (e) {
    if (!e.code) throw e;
    // 宿主写锁等不到、宿主连不上/起不来 → 3；桌面端拒绝（带 channel）是设计门禁 → 4。
    const exit = e.code === 'CANCELLED' ? EXIT.ERROR : e.code === 'PROJECT_LOCKED' || !e.channel ? EXIT.ENV : EXIT.CHECK;
    const norm = e.channel ? normalizeBoardFailure({ code: e.code, blockers: [`${e.code}: ${e.message}`], message: e.message }) : { code: e.code, codes: [e.code], message: e.message };
    const fix = e.fix ?? (e.code === 'PROJECT_LOCKED' ? 'another process (iterx build/sync, or a desktop/runtime write) holds .iterx/project.lock; wait for it to finish, then rerun' : fixFor(norm.codes, JSON.stringify(root)));
    return fail(norm.code, norm.message, { fix, exit });
  }
}
