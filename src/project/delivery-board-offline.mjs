/**
 * [INPUT]: 依赖 node:fs/promises、node:path、core/fsx 的 writeAtomic、project/authored-files 的工程文件读法、project/delivery-offline 的 readJsonTracked/readOptionalJson，以及 generated/cli-core.generated.js 的 B 组双轨验证纯函数（webGeometryConfirmationState、unverifiedPadAcceptanceState、networkDesignRiskVerificationState、buildAiVerificationRecord、applyAi*、reset*、inspectNominalAndEstimatedPadGeometry、BoardSchema、BoardNetlistSchema、networkDesignDocumentFromBoardNetlist）。
 * [OUTPUT]: 对外提供 loadBoardDualTrackContext、inspectBoardConfirmationsOffline(root)、submitBoardAiVerificationOffline(root, req) 与 resetBoardConfirmationOffline(root, group, track)：离线评估 B 组三项（网络来源焊盘、未核实焊盘、网表变更风险）双轨状态、严格校验指纹/证据/superseded 不可绕过后原子写入 `verifiedBy: 'cli-ai'` 记录，并支持按轨（human/ai/all）重置。
 * [POS]: project 的 B 组板级双轨确认离线叶子，与 delivery-offline.mjs、delivery-prepare-offline.mjs 配合服务 commands/deliver.mjs，保持单文件职责清晰且 ≤800 行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeAtomic } from '../core/fsx.mjs';
import { problemsText, readAuthored } from './authored-files.mjs';
import {
  applyAiNetworkDesignRiskVerification,
  applyAiUnverifiedPadVerification,
  applyAiWebGeometryVerification,
  BoardNetlistSchema,
  BoardSchema,
  buildAiVerificationRecord,
  inspectNominalAndEstimatedPadGeometry,
  networkDesignDocumentFromBoardNetlist,
  networkDesignRiskVerificationState,
  resetNetworkDesignRiskOverride,
  resetUnverifiedPadAcceptanceRecord,
  resetWebGeometryConfirmationRecord,
  UNVERIFIED_PAD_ACCEPTANCE_PATH,
  UnverifiedPadAcceptanceRecordSchema,
  unverifiedPadAcceptanceState,
  WEB_GEOMETRY_CONFIRMATION_PATH,
  WebGeometryConfirmationRecordSchema,
  webGeometryConfirmationState,
} from '../generated/cli-core.generated.js';

async function writeAtomicJsonFile(root, rel, value) {
  const target = join(root, rel);
  await mkdir(dirname(target), { recursive: true });
  writeAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

/** 写回整份板图原文，不认识的字段原样保留。 */
async function writeBoard(root, rawBoard) {
  const read = readAuthored(BoardSchema, rawBoard, 'board/board.json');
  if (!read.ok) throw new Error(problemsText(read.problems));
  await writeAtomicJsonFile(root, 'board/board.json', rawBoard);
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function fnv1a64Hex(value) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

/** 与 shared/models/network-design.ts 逐字节同构的网表摘要与逐网签名计算。 */
function createNetworkDesignSnapshotLocal(document) {
  const payload = document.nets
    .map((network) => ({
      id: network.id,
      name: network.name,
      kind: network.kind,
      purpose: network.purpose ?? null,
      endpoints: network.endpoints.map((endpoint) => ({
        id: endpoint.id,
        label: endpoint.label,
        binding: endpoint.binding ?? null,
      })),
    }))
    .sort((left, right) => left.id.localeCompare(right.id, 'en-US'));
  const signatures = Object.fromEntries(
    document.nets.map((network) => [
      network.id,
      `fnv1a64:${fnv1a64Hex(
        stableJson({
          kind: network.kind,
          endpoints: network.endpoints.map((endpoint) => ({
            id: endpoint.id,
            label: endpoint.label,
            binding: endpoint.binding ?? null,
          })),
        }),
      )}`,
    ]),
  );
  return { digest: `fnv1a64:${fnv1a64Hex(stableJson(payload))}`, signatures };
}

function calculateNetworkDesignStalenessLocal(document, snapshot) {
  const current = createNetworkDesignSnapshotLocal(document);
  if (!snapshot) {
    return {
      currentDigest: current.digest,
      staleNetworkIds: document.nets.map((network) => network.id).sort(),
      stale: document.nets.length > 0,
    };
  }
  const staleNetworkIds = [
    ...new Set([...Object.keys(snapshot.signatures), ...Object.keys(current.signatures)]),
  ]
    .filter((networkId) => snapshot.signatures[networkId] !== current.signatures[networkId])
    .sort();
  return {
    currentDigest: current.digest,
    staleNetworkIds,
    stale: staleNetworkIds.length > 0,
  };
}

function computeBoardNetworkStaleness(board, validNetlist) {
  if (!board || !validNetlist) return null;
  const document = networkDesignDocumentFromBoardNetlist(validNetlist);
  const snapshot =
    board.networkDesign ??
    createNetworkDesignSnapshotLocal(
      networkDesignDocumentFromBoardNetlist({
        version: '1.0.0',
        components: board.components.map((component) => ({
          ref: component.ref,
          model: component.model,
          kind: component.kind,
        })),
        nets: board.nets.map((network) => ({
          id: network.id,
          name: network.name,
          kind: network.kind,
          pins: network.pins,
        })),
      }),
    );
  return {
    snapshot,
    staleness: calculateNetworkDesignStalenessLocal(document, snapshot),
  };
}

const BUILTIN_PROFILE_CURRENT_VERSIONS = Object.freeze({
  'arduino-nano-v3-module-2x15-p2.54': '1.3.0',
  'iterx-pushbutton-4pin-contact-pairs': '1.1.0',
  'seeed-xiao-esp32s3-2x7-p2.54': '1.0.0',
  'seeed-xiao-esp32c3-2x7-p2.54': '1.0.0',
  'doit-esp32-devkit-v1-30pin-2x15-p2.54': '1.0.0',
  'arduino-uno-r3-shield-headers': '1.0.0',
  'raspberry-pi-pico-2x20-p2.54': '1.0.0',
});

export function detectSupersededPadIndicators(rawBoard, board) {
  const refs = new Set();
  const components = [
    ...(Array.isArray(rawBoard?.components) ? rawBoard.components : []),
    ...(Array.isArray(board?.components) ? board.components : []),
  ];
  for (const comp of components) {
    const mfg = comp?.manufacturing;
    if (!mfg || typeof mfg !== 'object') continue;
    const isExplicit = mfg.state === 'superseded' || mfg.superseded === true;
    const currentVersion =
      mfg.source === 'builtin-profile' && typeof mfg.profileId === 'string'
        ? BUILTIN_PROFILE_CURRENT_VERSIONS[mfg.profileId]
        : undefined;
    const isOutdatedBuiltin = Boolean(currentVersion && mfg.profileVersion !== currentVersion);
    if ((isExplicit || isOutdatedBuiltin) && typeof comp.ref === 'string' && comp.ref.trim()) {
      refs.add(comp.ref.trim());
    }
  }
  for (const issue of board?.drcResult?.issues ?? []) {
    if (/superseded/iu.test(String(issue?.code ?? ''))) {
      refs.add(String(issue.location || issue.code));
    }
  }
  return [...refs];
}

function formatAiTrackSummary(aiVerification, stale) {
  return {
    verdict: aiVerification?.verdict ?? null,
    evidenceCount: aiVerification?.evidences?.length ?? 0,
    stale: Boolean(stale),
    ...(aiVerification
      ? {
          verifiedAt: aiVerification.verifiedAt,
          verifiedBy: aiVerification.verifiedBy,
          modelId: aiVerification.modelId,
        }
      : {}),
  };
}

export async function loadBoardDualTrackContext(root, readJsonTracked, readOptionalJson) {
  const [boardRead, netlistRead, rawWebGeo, rawPadAccept] = await Promise.all([
    readJsonTracked(root, 'board/board.json'),
    readJsonTracked(root, 'board/netlist.json'),
    readOptionalJson(root, WEB_GEOMETRY_CONFIRMATION_PATH),
    readOptionalJson(root, UNVERIFIED_PAD_ACCEPTANCE_PATH),
  ]);
  const rawBoard = boardRead.status === 'ok' ? boardRead.data : null;
  const board = rawBoard ? readAuthored(BoardSchema, rawBoard, 'board/board.json').data ?? null : null;
  const netlist = netlistRead.status === 'ok'
    ? readAuthored(BoardNetlistSchema, netlistRead.data, 'board/netlist.json').data ?? null
    : null;

  const parsedWebGeo = rawWebGeo ? WebGeometryConfirmationRecordSchema.safeParse(rawWebGeo) : null;
  const existingWebGeo = parsedWebGeo?.success ? parsedWebGeo.data : null;
  const parsedPadAccept = rawPadAccept ? UnverifiedPadAcceptanceRecordSchema.safeParse(rawPadAccept) : null;
  const existingPadAccept = parsedPadAccept?.success ? parsedPadAccept.data : null;

  const webState = board ? webGeometryConfirmationState(board, existingWebGeo) : null;
  const unverifiedPads = board ? inspectNominalAndEstimatedPadGeometry(board).filter((item) => item.padIds.length > 0) : [];
  const padState = board ? unverifiedPadAcceptanceState(board, unverifiedPads, existingPadAccept) : null;
  const supersededRefs = board ? detectSupersededPadIndicators(rawBoard, board) : [];
  const networkStale = computeBoardNetworkStaleness(board, netlist);
  const networkRiskState = networkStale
    ? networkDesignRiskVerificationState(networkStale.staleness, board.networkDesign?.manufacturingOverride)
    : null;

  return {
    rawBoard,
    board,
    netlist,
    existingWebGeo,
    existingPadAccept,
    webState,
    padState,
    supersededRefs,
    networkStale,
    networkRiskState,
  };
}

/** 读取 B 组三项（网络来源焊盘、未核实焊盘、网表变更风险）的双轨验证状态，供 `iterx deliver check` 输出。 */
export async function inspectBoardConfirmationsOffline(root, { readJsonTracked, readOptionalJson }) {
  const ctx = await loadBoardDualTrackContext(root, readJsonTracked, readOptionalJson);
  const web = ctx.webState;
  const pads = ctx.padState;
  const net = ctx.networkRiskState;
  return {
    'web-geometry': web
      ? {
          required: web.required,
          confirmed: web.confirmed,
          fingerprint: web.fingerprint,
          verifiedByTrack: web.verifiedByTrack,
          human: {
            confirmed: web.humanConfirmed,
            stale: Boolean(web.stale && !web.humanConfirmed),
            ...(web.confirmedAt ? { confirmedAt: web.confirmedAt } : {}),
          },
          ai: formatAiTrackSummary(web.aiVerification, web.staleAiVerification),
          items: web.items,
          ...(web.aiVerification ? { aiVerification: web.aiVerification } : {}),
        }
      : {
          required: false,
          confirmed: false,
          fingerprint: null,
          verifiedByTrack: 'none',
          human: { confirmed: false, stale: false },
          ai: { verdict: null, evidenceCount: 0, stale: false },
          items: [],
        },
    'unverified-pads': pads
      ? {
          required: pads.required || ctx.supersededRefs.length > 0,
          accepted: ctx.supersededRefs.length > 0 ? false : pads.accepted,
          fingerprint: pads.fingerprint,
          verifiedByTrack: ctx.supersededRefs.length > 0 ? 'none' : pads.verifiedByTrack,
          human: {
            accepted: ctx.supersededRefs.length > 0 ? false : pads.humanAccepted,
            stale: Boolean(pads.stale && !pads.humanAccepted),
            ...(pads.acceptedAt ? { acceptedAt: pads.acceptedAt } : {}),
          },
          ai: formatAiTrackSummary(pads.aiVerification, pads.staleAiVerification),
          items: pads.items,
          supersededRefs: ctx.supersededRefs,
          ...(pads.aiVerification ? { aiVerification: pads.aiVerification } : {}),
        }
      : {
          required: false,
          accepted: false,
          fingerprint: null,
          verifiedByTrack: 'none',
          human: { accepted: false, stale: false },
          ai: { verdict: null, evidenceCount: 0, stale: false },
          items: [],
          supersededRefs: [],
        },
    'network-design-risk': net
      ? {
          required: net.required,
          overrideValid: net.overrideValid,
          fingerprint: net.currentDigest,
          staleNetworkIds: net.staleNetworkIds,
          verifiedByTrack: net.verifiedByTrack,
          human: {
            acknowledged: net.humanAcknowledged,
            stale: Boolean(net.stale),
            ...(net.acknowledgedAt ? { acknowledgedAt: net.acknowledgedAt } : {}),
          },
          ai: formatAiTrackSummary(net.aiVerification, net.staleAiVerification),
          ...(net.aiVerification ? { aiVerification: net.aiVerification } : {}),
        }
      : {
          required: false,
          overrideValid: false,
          fingerprint: null,
          staleNetworkIds: [],
          verifiedByTrack: 'none',
          human: { acknowledged: false, stale: false },
          ai: { verdict: null, evidenceCount: 0, stale: false },
        },
  };
}

/** 离线提交 B 组三项受控 AI 验证（固定 verifiedBy: 'cli-ai'，严格校验指纹、非空证据与 superseded 不可绕过）。 */
export async function submitBoardAiVerificationOffline(root, req, { readJsonTracked, readOptionalJson }) {
  const ctx = await loadBoardDualTrackContext(root, readJsonTracked, readOptionalJson);
  if (!ctx.board) {
    return { ok: false, code: 'BOARD_REQUIRED', message: '还没有有效成板（board/board.json），无法提交板级 AI 验证。' };
  }

  if (req.group === 'web-geometry') {
    if (!ctx.webState?.required) {
      return { ok: false, code: 'WEB_GEOMETRY_NOT_REQUIRED', message: '当前板图没有需要确认的网络来源焊盘。' };
    }
    const fingerprint = req.fingerprint ?? ctx.webState.fingerprint;
    const built = buildAiVerificationRecord(
      {
        verdict: req.verdict,
        fingerprint,
        verifiedBy: 'cli-ai',
        modelId: req.modelId,
        summary: req.summary,
        evidences: req.evidences,
        ...(req.concerns ? { concerns: req.concerns } : {}),
      },
      ctx.webState.fingerprint,
    );
    if (!built.ok) return built;
    const next = applyAiWebGeometryVerification(ctx.existingWebGeo, ctx.webState, built.record);
    await writeAtomicJsonFile(root, WEB_GEOMETRY_CONFIRMATION_PATH, next);
    return { ok: true, record: built.record };
  }

  if (req.group === 'unverified-pads') {
    if (ctx.supersededRefs.length > 0) {
      return {
        ok: false,
        code: 'DELIVERY_ITEM_HARD_FAILED',
        message: `板图存在已被取代的旧版内置封装焊盘（superseded：${ctx.supersededRefs.join('、')}），禁止通过 AI 验证绕过，必须重新生成板图。`,
      };
    }
    if (!ctx.padState?.required) {
      return { ok: false, code: 'UNVERIFIED_PADS_NOT_REQUIRED', message: '当前板图没有需要知晓的名义/估计未核实焊盘。' };
    }
    const fingerprint = req.fingerprint ?? ctx.padState.fingerprint;
    const built = buildAiVerificationRecord(
      {
        verdict: req.verdict,
        fingerprint,
        verifiedBy: 'cli-ai',
        modelId: req.modelId,
        summary: req.summary,
        evidences: req.evidences,
        ...(req.concerns ? { concerns: req.concerns } : {}),
      },
      ctx.padState.fingerprint,
    );
    if (!built.ok) return built;
    const next = applyAiUnverifiedPadVerification(ctx.existingPadAccept, ctx.padState, built.record);
    await writeAtomicJsonFile(root, UNVERIFIED_PAD_ACCEPTANCE_PATH, next);
    return { ok: true, record: built.record };
  }

  // req.group === 'network-design-risk'
  if (!ctx.netlist || !ctx.networkStale) {
    return { ok: false, code: 'NETLIST_REQUIRED', message: '缺少有效网表（board/netlist.json），无法校验网表变更风险。' };
  }
  const { snapshot, staleness } = ctx.networkStale;
  if (staleness.staleNetworkIds.length === 0) {
    return { ok: false, code: 'NETWORK_DESIGN_NOT_STALE', message: '当前板图与网表一致，不存在需要验证的网表变更风险。' };
  }
  const fingerprint = req.fingerprint ?? staleness.currentDigest;
  const built = buildAiVerificationRecord(
    {
      verdict: req.verdict,
      fingerprint,
      verifiedBy: 'cli-ai',
      modelId: req.modelId,
      summary: req.summary,
      evidences: req.evidences,
      ...(req.concerns ? { concerns: req.concerns } : {}),
    },
    staleness.currentDigest,
  );
  if (!built.ok) return built;
  const nextOverride = applyAiNetworkDesignRiskVerification(
    ctx.board.networkDesign?.manufacturingOverride,
    staleness.currentDigest,
    built.record,
  );
  const nextRawBoard = {
    ...ctx.rawBoard,
    networkDesign: {
      digest: snapshot.digest,
      signatures: snapshot.signatures,
      staleNetworkIds: staleness.staleNetworkIds,
      manufacturingOverride: nextOverride,
    },
  };
  await writeBoard(root, nextRawBoard);
  return { ok: true, record: built.record };
}

/** 离线按轨重置 B 组三项确认/AI 验证记录。 */
export async function resetBoardConfirmationOffline(root, group, track = 'all', { readJsonTracked, readOptionalJson }) {
  const ctx = await loadBoardDualTrackContext(root, readJsonTracked, readOptionalJson);
  if (group === 'web-geometry') {
    const target = join(root, WEB_GEOMETRY_CONFIRMATION_PATH);
    if (!ctx.existingWebGeo || !ctx.webState) {
      if (track === 'all') await unlink(target).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
      return { ok: true, record: null };
    }
    const next = resetWebGeometryConfirmationRecord(ctx.existingWebGeo, ctx.webState.fingerprint, track);
    if (!next) {
      await unlink(target).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
    } else {
      await writeAtomicJsonFile(root, WEB_GEOMETRY_CONFIRMATION_PATH, next);
    }
    return { ok: true, record: next };
  }

  if (group === 'unverified-pads') {
    const target = join(root, UNVERIFIED_PAD_ACCEPTANCE_PATH);
    if (!ctx.existingPadAccept || !ctx.padState) {
      if (track === 'all') await unlink(target).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
      return { ok: true, record: null };
    }
    const next = resetUnverifiedPadAcceptanceRecord(ctx.existingPadAccept, ctx.padState.fingerprint, track);
    if (!next) {
      await unlink(target).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
    } else {
      await writeAtomicJsonFile(root, UNVERIFIED_PAD_ACCEPTANCE_PATH, next);
    }
    return { ok: true, record: next };
  }

  // group === 'network-design-risk'
  if (!ctx.rawBoard || !ctx.board?.networkDesign?.manufacturingOverride) {
    return { ok: true, override: null };
  }
  const currentDigest = ctx.networkStale?.staleness.currentDigest ?? ctx.board.networkDesign.digest;
  const nextOverride = resetNetworkDesignRiskOverride(
    ctx.board.networkDesign.manufacturingOverride,
    currentDigest,
    track,
  );
  const nextNetworkDesign = { ...ctx.rawBoard.networkDesign };
  if (nextOverride) {
    nextNetworkDesign.manufacturingOverride = nextOverride;
  } else {
    delete nextNetworkDesign.manufacturingOverride;
  }
  const nextRawBoard = { ...ctx.rawBoard, networkDesign: nextNetworkDesign };
  await writeBoard(root, nextRawBoard);
  return { ok: true, override: nextOverride ?? null };
}
