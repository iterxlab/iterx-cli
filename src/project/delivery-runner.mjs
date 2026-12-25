/**
 * [INPUT]: 依赖 commands/deliver 的 command 元数据、bridge/workspace（桌面/运行时工作区 IPC）、bridge/args、project/authored-files、project/delivery-offline、
 *          project/delivery-prepare-offline、project/delivery-cli-helpers、core/output、core/fsx 与 generated/cli-core.generated.js 的双轨确认引擎。
 * [OUTPUT]: 对外提供 runDeliverSubcommand(ctx, sub, root, offline, values)：执行 check|ai-prepare|confirm|ai-verify|reset 的在线/离线门禁流程；confirm 只列待用户确认的项，用户确认只能由本人在桌面端做。
 * [POS]: project 的交付命令重型执行器，由 commands/deliver.mjs 按需懒加载，使 deliver 命令模块导入与参数/项目根校验零 cli-core 开销。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { usage } from '../bridge/args.mjs';
import { command } from '../commands/deliver.mjs';
import { unknownFieldWarnings } from './authored-files.mjs';
import {
  evaluateDeliveryChecklistOffline,
  inspectBoardConfirmationsOffline,
  inspectDeliveryChecklistOffline,
  readOptionalJson,
  resetBoardConfirmationOffline,
  submitBoardAiVerificationOffline,
} from './delivery-offline.mjs';
import {
  ALL_VERIFICATION_TARGETS,
  buildPrepareAllData,
  buildPrepareSingleData,
  collectDeliveryEvidenceAssets,
  prepareAllDeliveryVerificationsOffline,
  prepareDeliveryVerificationOffline,
} from './delivery-prepare-offline.mjs';
import {
  adaptPinsForCoreSchema,
  buildChecklistTracks,
  formatCheckText,
  modeForVia,
  parseConcernsFlag,
  parseEvidencesFlags,
  parsePinFlags,
  parseVerificationTarget,
  validateAiVerificationEvidence,
} from './delivery-cli-helpers.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import { withLock, writeAtomic } from '../core/fsx.mjs';
import {
  AiVerificationVerdictSchema,
  applyDeliveryAiVerification,
  BoardResetNetworkDesignRiskResSchema,
  BoardResetUnverifiedPadsResSchema,
  BoardResetWebGeometryResSchema,
  DELIVERY_CHECKLIST_ITEM_IDS,
  DELIVERY_CHECKLIST_PATH,
  DeliveryChecklistItemIdSchema,
  DeliveryChecklistRecordSchema,
  DeliveryChecklistReportSchema,
  deliveryVerificationTargetKey,
  parseDeliveryChecklistRecord,
  ProjectPrepareDeliveryVerificationResSchema,
  ProjectResetDeliveryChecklistResSchema,
  ProjectSubmitDeliveryAiVerificationResSchema,
  resetDeliveryConfirmationRecord,
  toForwardCompatibleReadSchema,
  validateDeliveryAiVerification,
} from '../generated/cli-core.generated.js';

const INSPECT_CHANNEL = 'project:inspect-delivery-checklist';
const RESET_CHANNEL = 'project:reset-delivery-checklist';
const PREPARE_AI_CHANNEL = 'project:prepare-delivery-verification';
const SUBMIT_AI_CHANNEL = 'project:submit-delivery-ai-verification';
const GROUP_B_RESET_CHANNELS = {
  'web-geometry': { channel: 'board:reset-web-geometry', schema: BoardResetWebGeometryResSchema },
  'unverified-pads': { channel: 'board:reset-unverified-pads', schema: BoardResetUnverifiedPadsResSchema },
  'network-design-risk': { channel: 'board:reset-network-design-risk', schema: BoardResetNetworkDesignRiskResSchema },
};

const DESKTOP_CONFIRM_HINT = '请在 IterxAI 桌面端打开这个项目的交付页，点导出或下单，在弹出的清单里确认。';
const AI_ONLY_NOTE = 'AI 核对过，用户还没确认';

async function writeAtomicJson(root, rel, value) {
  const target = join(root, rel);
  await mkdir(dirname(target), { recursive: true });
  writeAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

/** 命令行只改 AI 核对；用户确认照文件原样写回，不认识的新字段也不丢。 */
function writeAiTrack(root, saved, next) {
  const confirmations = saved?.confirmations;
  return writeAtomicJson(root, DELIVERY_CHECKLIST_PATH, { ...next, ...(confirmations ? { confirmations } : {}) });
}

function withProjectLock(root, fn) {
  return withLock(join(root, '.iterx', 'project.lock'), fn);
}

function isUnsupportedChannelError(error) {
  if (error?.code === 'WORKSPACE_CHANNEL_UNSUPPORTED') return true;
  const msg = String(error?.message ?? error ?? '').toLowerCase();
  return msg.includes('unknown ipc channel') || msg.includes('no handler registered') || msg.includes('not implemented');
}

/** 复用单次工作区会话执行在线宿主 IPC；未显式传 --offline 时宿主连接失败严禁静默降级离线，返回 connectError 由调用方报 EXIT.ENV (3) RUNTIME_UNAVAILABLE。 */
async function withWorkspaceSession(ctx, root, offline, fn, { allowUnsupportedFallback = false } = {}) {
  if (offline || ctx.env?.ITERX_DELIVER_OFFLINE === '1') {
    return { available: false, explicitOffline: true };
  }
  let ws;
  try {
    const { openWorkspaceProject } = await import('../bridge/workspace.mjs');
    ws = await openWorkspaceProject(ctx, root, { report: () => {} });
  } catch (error) {
    return { available: false, explicitOffline: false, connectError: error };
  }
  try {
    const value = await fn(ws);
    return { available: true, via: ws.host, warnings: ws.warnings ?? [], value };
  } catch (error) {
    if (isUnsupportedChannelError(error)) {
      if (allowUnsupportedFallback) {
        return {
          available: false,
          explicitOffline: true,
          warning: `host "${ws.host}" does not support delivery checklist IPC yet; fell back to local-offline evaluation`,
        };
      }
      return { available: false, explicitOffline: false, connectError: error };
    }
    return { available: true, via: ws.host, warnings: ws.warnings ?? [], error };
  } finally {
    ws.close();
  }
}

function runtimeUnavailableError(sub, connectError) {
  const reason = connectError instanceof Error ? connectError.message : String(connectError ?? 'desktop app and headless runtime are not reachable');
  return fail(
    'RUNTIME_UNAVAILABLE',
    `IterxAI desktop/runtime host is unavailable (${reason}); refusing silent offline fallback for \`iterx deliver ${sub}\``,
    {
      fix: 'run `iterx runtime status --json` or start the IterxAI desktop app and retry; pass `--offline` explicitly only for local read-only diagnosis (offline results cannot authorize final delivery)',
      details: { mode: 'online', subcommand: sub, hostError: reason },
      exit: EXIT.ENV,
    },
  );
}

const OFFLINE_NON_AUTHORITATIVE_WARNING = Object.freeze({
  code: 'OFFLINE_DELIVERY_NON_AUTHORITATIVE',
  message: 'offline delivery evaluation is diagnostic-only (offlineOnly: true) and cannot authorize final delivery or community publish',
  fix: 'run `iterx deliver check --json` online with the IterxAI desktop app or headless runtime to authorize final delivery',
});

function checkOutcome(report, via, boardConfirmations, warnings = []) {
  const mode = modeForVia(via);
  const offlineOnly = mode === 'offline';
  const finalDeliveryAuthorized = !offlineOnly && Boolean(report.ready);
  const mergedWarnings = offlineOnly ? [...warnings, OFFLINE_NON_AUTHORITATIVE_WARNING] : warnings;
  const checklistTracks = buildChecklistTracks(report);
  const text = formatCheckText(report, via, boardConfirmations);
  const data = {
    mode,
    via,
    offlineOnly,
    finalDeliveryAuthorized,
    ready: report.ready,
    verdict: report.verdict,
    deliveryFingerprint: report.deliveryFingerprint,
    report,
    checklistTracks,
    boardConfirmations,
    text,
  };
  if (report.ready) return ok(data, mergedWarnings);

  const failedIds = report.items.filter((i) => i.status === 'failed').map((i) => i.id);
  const confirmableIds = report.items.filter((i) => i.status !== 'passed' && i.canConfirm).map((i) => i.id);
  const blockedHardIds = report.items.filter((i) => i.status === 'blocked' && !i.canConfirm).map((i) => i.id);

  const fixParts = [];
  if (failedIds.length) fixParts.push(`fix hard-failed items first (cannot be confirmed away): ${failedIds.join(', ')}`);
  if (blockedHardIds.length) fixParts.push(`resolve automated blockers: ${blockedHardIds.join(', ')}`);
  if (confirmableIds.length) {
    fixParts.push(
      `only the user can confirm these, in the desktop app: ${confirmableIds.join(', ')} (${DESKTOP_CONFIRM_HINT}); \`iterx deliver ai-verify\` records an AI check for the user's reference and does not replace that confirmation`,
    );
  }
  const code = failedIds.length ? 'DELIVERY_GATE_FAILED' : 'DELIVERY_GATE_BLOCKED';
  const out = fail(code, `final delivery is blocked: ${report.summary.passed}/${report.summary.total} passed (${failedIds.length} failed, ${report.summary.blocked} blocked, ${report.summary.needsConfirmation} need confirmation)`, {
    fix: fixParts.join('; '),
    details: {
      mode,
      via,
      offlineOnly,
      finalDeliveryAuthorized,
      verdict: report.verdict,
      deliveryFingerprint: report.deliveryFingerprint,
      failedIds,
      blockedIds: blockedHardIds,
      confirmableIds,
    },
    data,
    exit: EXIT.CHECK,
  });
  out.warnings = mergedWarnings;
  return out;
}

/** 读一次交付状态，check 与 confirm 共用；读不到时 failure 带真实原因。 */
async function readDeliveryState(ctx, root, offline, sub) {
  if (offline || ctx.env?.ITERX_DELIVER_OFFLINE === '1') {
    const [{ report, notices }, boardConfirmations] = await Promise.all([
      inspectDeliveryChecklistOffline(root),
      inspectBoardConfirmationsOffline(root),
    ]);
    return { report, via: 'local-offline', boardConfirmations, warnings: unknownFieldWarnings(notices) };
  }
  const remote = await withWorkspaceSession(ctx, root, false, (ws) => ws.invoke(INSPECT_CHANNEL, { projectPath: root }));
  if (!remote.available) return { failure: runtimeUnavailableError(sub, remote.connectError) };
  if (remote.error) {
    return {
      failure: fail('DELIVERY_HOST_FAILED', remote.error instanceof Error ? remote.error.message : String(remote.error), {
        fix: `retry \`iterx deliver ${sub}\`, or pass --offline explicitly for local read-only diagnosis`,
        details: { mode: 'online', via: remote.via },
        exit: EXIT.CHECK,
      }),
    };
  }
  const parsed = toForwardCompatibleReadSchema(DeliveryChecklistReportSchema).safeParse(remote.value);
  if (!parsed.success) {
    return {
      failure: fail('DELIVERY_HOST_INVALID_RESPONSE', parsed.error.issues[0]?.message ?? 'host returned invalid delivery checklist report', {
        fix: 'update iterx-cli and the IterxAI desktop app to matching versions, or pass --offline explicitly for local read-only diagnosis',
        details: { mode: 'online', via: remote.via },
        exit: EXIT.CHECK,
      }),
    };
  }
  return {
    report: parsed.data,
    via: remote.via,
    boardConfirmations: await inspectBoardConfirmationsOffline(root),
    warnings: remote.warnings,
  };
}

async function handleCheck(ctx, root, offline) {
  const state = await readDeliveryState(ctx, root, offline, 'check');
  return state.failure ?? checkOutcome(state.report, state.via, state.boardConfirmations, state.warnings);
}

async function handleAiPrepare(ctx, root, offline, values) {
  const wantAll = Boolean(values.all);
  if (wantAll && values.target !== undefined) {
    return usage('cannot combine --all and --target for `iterx deliver ai-prepare`', command.usage);
  }
  if (!wantAll && !values.target) {
    return usage('either --target <...> or --all is required for `iterx deliver ai-prepare`', command.usage);
  }

  let parsedTarget = null;
  if (!wantAll) {
    parsedTarget = parseVerificationTarget(values.target);
    if (!parsedTarget.ok) return usage(parsedTarget.message, command.usage);
  }

  const targets = wantAll ? ALL_VERIFICATION_TARGETS : [parsedTarget.target];
  const remote = await withWorkspaceSession(
    ctx,
    root,
    offline,
    (ws) => Promise.all(targets.map((target) => ws.invoke(PREPARE_AI_CHANNEL, { projectPath: root, target }))),
    { allowUnsupportedFallback: true },
  );

  if (!remote.available && !remote.explicitOffline) {
    return runtimeUnavailableError('ai-prepare', remote.connectError);
  }

  if (remote.available) {
    if (remote.error) {
      return fail('DELIVERY_HOST_FAILED', remote.error instanceof Error ? remote.error.message : String(remote.error), {
        fix: 'retry `iterx deliver ai-prepare`, or pass --offline for local-only preparation',
        details: { mode: 'online', via: remote.via, ...(parsedTarget ? { target: parsedTarget.key } : { all: true }) },
        exit: EXIT.CHECK,
      });
    }
    const parsedList = [];
    for (const rawItem of remote.value ?? []) {
      const checked = toForwardCompatibleReadSchema(ProjectPrepareDeliveryVerificationResSchema).safeParse(rawItem);
      if (!checked.success) {
        return fail('DELIVERY_HOST_INVALID_RESPONSE', checked.error.issues[0]?.message ?? 'host returned invalid AI verification preparation payload', {
          fix: 'upgrade IterxAI desktop/runtime or pass --offline for local-only preparation',
          details: { mode: 'online', via: remote.via, ...(parsedTarget ? { target: parsedTarget.key } : { all: true }) },
          exit: EXIT.CHECK,
        });
      }
      parsedList.push(checked.data);
    }
    const localExtraAssets = await collectDeliveryEvidenceAssets(root);
    const data = wantAll
      ? await buildPrepareAllData({ root, via: remote.via, preparedList: parsedList, localExtraAssets })
      : await buildPrepareSingleData({ root, via: remote.via, prepared: parsedList[0], localExtraAssets });
    return ok(data, remote.warnings);
  }

  const { report, notices } = await inspectDeliveryChecklistOffline(root);
  const warnings = [...(remote.warning ? [remote.warning] : []), ...unknownFieldWarnings(notices)];
  if (wantAll) {
    const preparedList = await prepareAllDeliveryVerificationsOffline(root, report);
    return ok(await buildPrepareAllData({ root, via: 'local-offline', preparedList }), warnings);
  }
  const prepared = await prepareDeliveryVerificationOffline(root, parsedTarget.target, { report });
  return ok(await buildPrepareSingleData({ root, via: 'local-offline', prepared }), warnings);
}

/** 等用户本人确认的项：AI 核对过的、旧版命令行代签的都还算没确认。 */
function pendingUserConfirmations(report, board) {
  const checklist = report.items
    .filter((item) => item.canConfirm && item.confirmation?.confirmedBy !== 'desktop-ui')
    .map((item) => ({
      target: `checklist:${item.id}`,
      title: item.title,
      summary: item.summary,
      findings: item.findings.map((finding) => finding.message),
      aiVerdict: item.aiVerification?.verdict ?? null,
    }));
  const web = board['web-geometry'];
  const pads = board['unverified-pads'];
  const net = board['network-design-risk'];
  const boardItems = [
    { target: 'web-geometry', open: web.required && !web.human.confirmed, state: web, title: '网络来源焊盘', findings: web.items.map((item) => item.ref) },
    // 已被新尺寸取代的焊盘要先更新，用户确认不了。
    { target: 'unverified-pads', open: pads.required && !pads.human.accepted && pads.supersededRefs.length === 0, state: pads, title: '未核实焊盘', findings: pads.items.map((item) => item.ref) },
    { target: 'network-design-risk', open: net.required && !net.human.acknowledged, state: net, title: '网表改过，板图还是旧的', findings: net.staleNetworkIds },
  ];
  return [
    ...checklist,
    ...boardItems
      .filter((item) => item.open)
      .map(({ target, title, findings, state }) => ({
        target,
        title,
        summary: `${title}：${findings.join('、')}`,
        findings,
        aiVerdict: state.ai.verdict,
      })),
  ];
}

const SIGNING_FLAGS = ['item', 'target', 'note', 'pin', 'fingerprint'];

/** 只读：列出等用户确认的项，告诉用户去桌面端哪里点。 */
async function handleConfirm(ctx, root, offline, values) {
  const given = SIGNING_FLAGS.filter((flag) => values[flag] !== undefined);
  if (given.length) {
    return usage(
      `\`iterx deliver confirm\` 只列出待确认项，不接受 ${given.map((flag) => `--${flag}`).join('、')}；确认只能由用户本人在桌面端做，什么都没有写入。${DESKTOP_CONFIRM_HINT}`,
      command.usage,
    );
  }
  const state = await readDeliveryState(ctx, root, offline, 'confirm');
  if (state.failure) return state.failure;

  const { report, via, boardConfirmations, warnings } = state;
  const pending = pendingUserConfirmations(report, boardConfirmations);
  const unconfirmable = report.items.filter((item) => item.status !== 'passed' && !item.canConfirm).map((item) => item.id);
  const lines = pending.map(
    (item) => `  [${item.target}] ${item.title}${item.aiVerdict === 'passed' ? `（${AI_ONLY_NOTE}）` : ''}：${item.summary}`,
  );
  const blockedLine = unconfirmable.length ? [`还有问题要先修，用户确认不了：${unconfirmable.join('、')}`] : [];
  const data = {
    mode: modeForVia(via),
    via,
    written: false,
    deliveryFingerprint: report.deliveryFingerprint,
    pending,
    unconfirmable,
    howToConfirm: DESKTOP_CONFIRM_HINT,
    text: pending.length
      ? [`等用户确认 ${pending.length} 项（这里没有写入任何确认）：`, ...lines, ...blockedLine, DESKTOP_CONFIRM_HINT].join('\n')
      : ['没有等用户确认的项。', ...blockedLine].join('\n'),
  };
  if (!pending.length) return ok(data, warnings);
  const out = fail('DELIVERY_USER_CONFIRMATION_PENDING', `${pending.length} item(s) are waiting for the user's own confirmation; nothing was written`, {
    fix: DESKTOP_CONFIRM_HINT,
    details: { mode: data.mode, via, pendingTargets: pending.map((item) => item.target), unconfirmable },
    data,
    exit: EXIT.CHECK,
  });
  out.warnings = warnings;
  return out;
}

function aiOnlySuffix(targetKey, verdict, report, board) {
  const waiting = pendingUserConfirmations(report, board).some((item) => item.target === targetKey);
  return verdict === 'passed' && waiting ? `；${AI_ONLY_NOTE}` : '';
}

async function handleAiVerify(ctx, root, offline, values) {
  if (!values.target) return usage('--target is required for `iterx deliver ai-verify`', command.usage);
  const parsedTarget = parseVerificationTarget(values.target);
  if (!parsedTarget.ok) return usage(parsedTarget.message, command.usage);

  if (!values.verdict) return usage('--verdict <passed|failed> is required for `iterx deliver ai-verify`', command.usage);
  const parsedVerdict = AiVerificationVerdictSchema.safeParse(String(values.verdict).trim());
  if (!parsedVerdict.success) {
    return usage(`invalid --verdict "${values.verdict}" (expected passed or failed)`, command.usage);
  }

  const modelId = String(values.model ?? '').trim();
  if (!modelId || modelId.length > 160) {
    return usage('--model <id> is required for `iterx deliver ai-verify` (1..160 characters)', command.usage);
  }

  if (values.summary === undefined) {
    return usage('--summary "<conclusion>" is required for `iterx deliver ai-verify`', command.usage);
  }
  const summary = String(values.summary).trim();
  if (summary.length < 8 || summary.length > 1200) {
    return fail('AI_VERIFICATION_SUMMARY_TOO_SHORT', 'AI verification --summary must contain concrete inspection findings (8..1200 characters)', {
      fix: `iterx deliver ai-verify --target ${parsedTarget.key} --verdict ${parsedVerdict.data} --model ${modelId} --summary "inspected SKU photos and board pads; verified match" --evidence-json '[...]'`,
      details: { target: parsedTarget.key },
      exit: EXIT.CHECK,
    });
  }

  const evidences = parseEvidencesFlags(values['evidence-json'], values.evidence);
  if (!evidences.ok) {
    if (evidences.kind === 'usage') return usage(evidences.message, command.usage);
    return fail(evidences.code, evidences.message, {
      fix: 'attach at least 1 evidence item via --evidence-json \'[{"kind":"image","ref":"...","summary":"..."}]\' or --evidence <kind:ref:summary>',
      details: { target: parsedTarget.key },
      exit: EXIT.CHECK,
    });
  }

  const concerns = parseConcernsFlag(values['concerns-json']);
  if (!concerns.ok) return usage(concerns.message, command.usage);

  const pins = parsePinFlags(values.pin, values['pins-json']);
  if (!pins.ok) return usage(pins.message, command.usage);

  const { target, key: targetKey } = parsedTarget;
  const verdict = parsedVerdict.data;

  // 在线前检 + 离线兜底统一强验真：校验本地文件真实存在/非空/防越界/SHA-256、视觉必核带图、禁止循环 JSON 自证、pin matchesCatalog===false 拒收 passed
  const evidenceCheck = await validateAiVerificationEvidence(root, {
    targetKey,
    verdict,
    evidences: evidences.value,
    moduleOrientations: pins.value,
  });
  if (!evidenceCheck.ok) {
    return fail(evidenceCheck.code, evidenceCheck.message, {
      fix: evidenceCheck.fix ?? `run \`iterx deliver ai-prepare --target ${targetKey} --json\` to inspect localFiles (with sha256) and evidencePolicy, then submit real verified evidence`,
      details: { target: targetKey, ...(evidenceCheck.details ?? {}) },
      exit: EXIT.CHECK,
    });
  }
  const verifiedEvidences = evidenceCheck.evidences;

  // 在线优先走宿主 project:submit-delivery-ai-verification（固定 verifiedBy: 'cli-ai'），宿主报错绝不静默离线落盘。
  const remote = await withWorkspaceSession(ctx, root, offline, async (ws) => {
    let fingerprint = values.fingerprint;
    if (!fingerprint) {
      try {
        const prepared = toForwardCompatibleReadSchema(ProjectPrepareDeliveryVerificationResSchema).parse(
          await ws.invoke(PREPARE_AI_CHANNEL, { projectPath: root, target }),
        );
        fingerprint = prepared.fingerprint;
      } catch (err) {
        if (isUnsupportedChannelError(err) && target.group === 'checklist') {
          const live = toForwardCompatibleReadSchema(DeliveryChecklistReportSchema).parse(await ws.invoke(INSPECT_CHANNEL, { projectPath: root }));
          fingerprint = live.deliveryFingerprint;
        } else {
          throw err;
        }
      }
    }
    return ws.invoke(SUBMIT_AI_CHANNEL, {
      projectPath: root,
      target,
      fingerprint,
      verdict,
      verifiedBy: 'cli-ai',
      modelId,
      summary,
      evidences: verifiedEvidences,
      ...(pins.value ? { moduleOrientations: pins.value } : {}),
      ...(concerns.value ? { concerns: concerns.value } : {}),
    });
  });

  if (remote.available) {
    if (remote.error) {
      return fail('DELIVERY_HOST_FAILED', remote.error instanceof Error ? remote.error.message : String(remote.error), {
        fix: 'run `iterx deliver check --json` to inspect current host state and fingerprint',
        details: { mode: 'online', via: remote.via, target: targetKey },
        exit: EXIT.CHECK,
      });
    }
    const parsedRes = toForwardCompatibleReadSchema(ProjectSubmitDeliveryAiVerificationResSchema).safeParse(remote.value);
    if (!parsedRes.success) {
      return fail('DELIVERY_HOST_INVALID_RESPONSE', parsedRes.error.issues[0]?.message ?? 'host returned invalid AI verification response', {
        fix: 'upgrade IterxAI desktop/runtime and retry',
        details: { mode: 'online', via: remote.via, target: targetKey },
        exit: EXIT.CHECK,
      });
    }
    if (!parsedRes.data.ok) {
      return fail(parsedRes.data.code, parsedRes.data.message, {
        fix: 'run `iterx deliver check --json` to inspect current blockers and fingerprint',
        details: { mode: 'online', via: remote.via, target: targetKey },
        data: {
          mode: 'online',
          via: remote.via,
          target,
          ...(parsedRes.data.checklistReport ? { report: parsedRes.data.checklistReport } : {}),
        },
        exit: EXIT.CHECK,
      });
    }
    const boardConfirmations = await inspectBoardConfirmationsOffline(root);
    return ok(
      {
        mode: 'online',
        via: remote.via,
        target,
        targetKey,
        verifiedBy: parsedRes.data.record.verifiedBy,
        verdict: parsedRes.data.record.verdict,
        record: parsedRes.data.record,
        ready: parsedRes.data.checklistReport.ready,
        checklistVerdict: parsedRes.data.checklistReport.verdict,
        deliveryFingerprint: parsedRes.data.checklistReport.deliveryFingerprint,
        report: parsedRes.data.checklistReport,
        checklistTracks: buildChecklistTracks(parsedRes.data.checklistReport),
        boardConfirmations,
        text: `recorded AI verification (${parsedRes.data.record.verdict}) for ${targetKey} via ${parsedRes.data.record.modelId} (${parsedRes.data.checklistReport.summary.passed}/${parsedRes.data.checklistReport.summary.total} passed)${aiOnlySuffix(targetKey, parsedRes.data.record.verdict, parsedRes.data.checklistReport, boardConfirmations)}`,
      },
      remote.warnings,
    );
  }

  if (!remote.available && !remote.explicitOffline) {
    return runtimeUnavailableError('ai-verify', remote.connectError);
  }

  // 离线受锁校验并落盘（严格复核指纹、证据、硬失败、superseded 与 pin-orientation 逐模块覆盖，固定 verifiedBy: 'cli-ai'）。
  const corePins = adaptPinsForCoreSchema(pins.value);
  const res = await withProjectLock(root, async () => {
    if (target.group === 'checklist') {
      const report = await evaluateDeliveryChecklistOffline(root);
      const fingerprint = values.fingerprint ?? report.deliveryFingerprint;
      const validation = validateDeliveryAiVerification(report, {
        itemId: target.itemId,
        fingerprint,
        verdict,
        verifiedBy: 'cli-ai',
        modelId,
        summary,
        evidences: verifiedEvidences,
        ...(corePins ? { moduleOrientations: corePins } : {}),
        ...(concerns.value ? { concerns: concerns.value } : {}),
      });
      if (!validation.ok) return { ok: false, code: validation.code, message: validation.message, report };
      const existingRaw = await readOptionalJson(root, DELIVERY_CHECKLIST_PATH);
      const existing = existingRaw ? parseDeliveryChecklistRecord(existingRaw) : null;
      const next = DeliveryChecklistRecordSchema.parse(
        applyDeliveryAiVerification(existing, report.deliveryFingerprint, target.itemId, validation.entry),
      );
      await writeAiTrack(root, existingRaw, next);
      const [updated, boardConfirmations] = await Promise.all([
        inspectDeliveryChecklistOffline(root),
        inspectBoardConfirmationsOffline(root),
      ]);
      return { ok: true, record: validation.entry, ...updated, boardConfirmations };
    }

    const boardRes = await submitBoardAiVerificationOffline(root, {
      group: target.group,
      fingerprint: values.fingerprint,
      verdict,
      modelId,
      summary,
      evidences: verifiedEvidences,
      ...(concerns.value ? { concerns: concerns.value } : {}),
    });
    if (!boardRes.ok) {
      const report = await evaluateDeliveryChecklistOffline(root);
      return { ok: false, code: boardRes.code, message: boardRes.message, report };
    }
    const [updated, boardConfirmations] = await Promise.all([
      inspectDeliveryChecklistOffline(root),
      inspectBoardConfirmationsOffline(root),
    ]);
    return { ok: true, record: boardRes.record, ...updated, boardConfirmations };
  });

  if (!res.ok) {
    return fail(res.code, res.message, {
      fix: 'run `iterx deliver check --json` to inspect current blockers and fingerprint',
      details: { mode: 'offline', via: 'local-offline', target: targetKey },
      data: { mode: 'offline', via: 'local-offline', target, report: res.report },
      exit: EXIT.CHECK,
    });
  }

  return ok(
    {
      mode: 'offline',
      via: 'local-offline',
      offlineOnly: true,
      target,
      targetKey,
      verifiedBy: res.record.verifiedBy,
      verdict: res.record.verdict,
      record: res.record,
      ready: res.report.ready,
      checklistVerdict: res.report.verdict,
      deliveryFingerprint: res.report.deliveryFingerprint,
      report: res.report,
      checklistTracks: buildChecklistTracks(res.report),
      boardConfirmations: res.boardConfirmations,
      text: `recorded AI verification (${res.record.verdict}) for ${targetKey} via ${res.record.modelId} (${res.report.summary.passed}/${res.report.summary.total} passed)${aiOnlySuffix(targetKey, res.record.verdict, res.report, res.boardConfirmations)}`,
    },
    [...(remote.warning ? [remote.warning] : []), ...unknownFieldWarnings(res.notices)],
  );
}

async function handleReset(ctx, root, offline, values) {
  if (values.target !== undefined && values.item !== undefined) {
    return usage('cannot combine --target and --item; use --target <...> (or legacy --item <id>)', command.usage);
  }
  const track = values.track ?? 'ai';
  if (track !== 'ai') {
    return usage(`\`iterx deliver reset\` 只撤 AI 核对，不接受 --track ${track}；用户本人的确认只能在桌面端交付页撤`, command.usage);
  }

  let target = null;
  if (values.target !== undefined) {
    const parsedTarget = parseVerificationTarget(values.target);
    if (!parsedTarget.ok) return usage(parsedTarget.message, command.usage);
    target = parsedTarget.target;
  } else if (values.item !== undefined) {
    const parsedItem = DeliveryChecklistItemIdSchema.safeParse(values.item);
    if (!parsedItem.success) {
      return usage(`invalid --item "${values.item}" (expected one of: ${DELIVERY_CHECKLIST_ITEM_IDS.join(', ')})`, command.usage);
    }
    target = { group: 'checklist', itemId: parsedItem.data };
  }

  const isGroupB = target !== null && target.group !== 'checklist';
  const checklistItemId = target?.group === 'checklist' ? target.itemId : undefined;
  const resetTarget = target ? deliveryVerificationTargetKey(target) : 'checklist:all';
  const resetItem = isGroupB ? target.group : checklistItemId ?? 'all';

  const remoteReset = await withWorkspaceSession(ctx, root, offline, async (ws) => {
    if (isGroupB) {
      const spec = GROUP_B_RESET_CHANNELS[target.group];
      const boardRes = toForwardCompatibleReadSchema(spec.schema).parse(await ws.invoke(spec.channel, { projectPath: root, track }));
      const report = toForwardCompatibleReadSchema(DeliveryChecklistReportSchema).parse(await ws.invoke(INSPECT_CHANNEL, { projectPath: root }));
      return { ok: true, report, boardRes };
    }
    return ws.invoke(RESET_CHANNEL, {
      projectPath: root,
      ...(checklistItemId ? { itemId: checklistItemId } : {}),
      track,
    });
  });

  if (remoteReset.available) {
    if (remoteReset.error) {
      return fail('DELIVERY_HOST_FAILED', remoteReset.error instanceof Error ? remoteReset.error.message : String(remoteReset.error), {
        fix: 'retry `iterx deliver reset` or pass --offline',
        details: { mode: 'online', via: remoteReset.via, target: resetTarget, track },
        exit: EXIT.CHECK,
      });
    }
    let report;
    if (isGroupB) {
      report = remoteReset.value.report;
    } else {
      const parsedRes = toForwardCompatibleReadSchema(ProjectResetDeliveryChecklistResSchema).safeParse(remoteReset.value);
      if (!parsedRes.success) {
        return fail('DELIVERY_HOST_INVALID_RESPONSE', parsedRes.error.issues[0]?.message ?? 'host returned invalid reset response', {
          fix: 'upgrade IterxAI desktop/runtime and retry',
          details: { mode: 'online', via: remoteReset.via, target: resetTarget, track },
          exit: EXIT.CHECK,
        });
      }
      report = parsedRes.data.report;
    }
    const boardConfirmations = await inspectBoardConfirmationsOffline(root);
    return ok(
      {
        mode: 'online',
        via: remoteReset.via,
        resetItem,
        resetTarget,
        track,
        ready: report.ready,
        report,
        checklistTracks: buildChecklistTracks(report),
        boardConfirmations,
        text: `reset ${track} verification for ${resetTarget}`,
      },
      remoteReset.warnings,
    );
  }

  if (!remoteReset.available && !remoteReset.explicitOffline) {
    return runtimeUnavailableError('reset', remoteReset.connectError);
  }

  const { report: updated, boardConfirmations } = await withProjectLock(root, async () => {
    if (isGroupB) {
      await resetBoardConfirmationOffline(root, target.group, track);
    } else {
      const report = await evaluateDeliveryChecklistOffline(root);
      const existingRaw = await readOptionalJson(root, DELIVERY_CHECKLIST_PATH);
      const existing = existingRaw ? parseDeliveryChecklistRecord(existingRaw) : null;
      const next = resetDeliveryConfirmationRecord(existing, report.deliveryFingerprint, checklistItemId, undefined, track);
      const file = join(root, DELIVERY_CHECKLIST_PATH);
      if (!next) {
        await unlink(file).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
      } else {
        await writeAiTrack(root, existingRaw, next);
      }
    }
    const [nextReport, nextBoard] = await Promise.all([
      evaluateDeliveryChecklistOffline(root),
      inspectBoardConfirmationsOffline(root),
    ]);
    return { report: nextReport, boardConfirmations: nextBoard };
  });

  return ok(
    {
      mode: 'offline',
      via: 'local-offline',
      offlineOnly: true,
      resetItem,
      resetTarget,
      track,
      ready: updated.ready,
      report: updated,
      checklistTracks: buildChecklistTracks(updated),
      boardConfirmations,
      text: `reset ${track} verification for ${resetTarget}`,
    },
    remoteReset.warning ? [remoteReset.warning] : [],
  );
}

export async function runDeliverSubcommand(ctx, sub, root, offline, values) {
  if (sub === 'check') return handleCheck(ctx, root, offline);
  if (sub === 'ai-prepare') return handleAiPrepare(ctx, root, offline, values);
  if (sub === 'confirm') return handleConfirm(ctx, root, offline, values);
  if (sub === 'ai-verify') return handleAiVerify(ctx, root, offline, values);
  return handleReset(ctx, root, offline, values);
}
