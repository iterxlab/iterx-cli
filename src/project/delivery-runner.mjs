/**
 * [INPUT]: 依赖 commands/deliver 的 command 元数据、bridge/workspace（桌面/运行时工作区 IPC）、bridge/args、project/delivery-offline、
 *          project/delivery-prepare-offline、project/delivery-cli-helpers、core/output、core/fsx 与 generated/cli-core.generated.js 的双轨确认引擎。
 * [OUTPUT]: 对外提供 runDeliverSubcommand(ctx, sub, root, offline, values)：执行 check|ai-prepare|confirm|ai-verify|reset 的在线/离线双轨门禁流程。
 * [POS]: project 的交付命令重型执行器，由 commands/deliver.mjs 按需懒加载，使 deliver 命令模块导入与参数/项目根校验零 cli-core 开销。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { usage } from '../bridge/args.mjs';
import { command } from '../commands/deliver.mjs';
import {
  evaluateDeliveryChecklistOffline,
  inspectBoardConfirmationsOffline,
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
  parseTrackFlag,
  parseVerificationTarget,
  validateAiVerificationEvidence,
} from './delivery-cli-helpers.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import { withLock, writeAtomic } from '../core/fsx.mjs';
import {
  AiVerificationVerdictSchema,
  applyDeliveryAiVerification,
  applyDeliveryConfirmation,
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
  ProjectConfirmDeliveryChecklistResSchema,
  ProjectPrepareDeliveryVerificationResSchema,
  ProjectResetDeliveryChecklistResSchema,
  ProjectSubmitDeliveryAiVerificationResSchema,
  resetDeliveryConfirmationRecord,
  validateDeliveryAiVerification,
  validateDeliveryConfirmation,
} from '../generated/cli-core.generated.js';

const INSPECT_CHANNEL = 'project:inspect-delivery-checklist';
const CONFIRM_CHANNEL = 'project:confirm-delivery-checklist';
const RESET_CHANNEL = 'project:reset-delivery-checklist';
const PREPARE_AI_CHANNEL = 'project:prepare-delivery-verification';
const SUBMIT_AI_CHANNEL = 'project:submit-delivery-ai-verification';
const GROUP_B_RESET_CHANNELS = {
  'web-geometry': { channel: 'board:reset-web-geometry', schema: BoardResetWebGeometryResSchema },
  'unverified-pads': { channel: 'board:reset-unverified-pads', schema: BoardResetUnverifiedPadsResSchema },
  'network-design-risk': { channel: 'board:reset-network-design-risk', schema: BoardResetNetworkDesignRiskResSchema },
};


async function writeAtomicJson(root, rel, value) {
  const target = join(root, rel);
  await mkdir(dirname(target), { recursive: true });
  writeAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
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
      `verify each item with evidence via \`iterx deliver ai-verify --target checklist:<id> --verdict passed|failed --model <id> --summary "<conclusion>" --evidence-json '<json>' --fingerprint ${report.deliveryFingerprint}\` or human \`iterx deliver confirm --item <id> --fingerprint ${report.deliveryFingerprint} --note "<evidence>"\` (${confirmableIds.join(', ')})`,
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

async function handleCheck(ctx, root, offline) {
  if (offline || ctx.env?.ITERX_DELIVER_OFFLINE === '1') {
    const [report, boardConfirmations] = await Promise.all([
      evaluateDeliveryChecklistOffline(root),
      inspectBoardConfirmationsOffline(root),
    ]);
    return checkOutcome(report, 'local-offline', boardConfirmations, []);
  }
  const remote = await withWorkspaceSession(ctx, root, false, (ws) => ws.invoke(INSPECT_CHANNEL, { projectPath: root }));
  if (!remote.available) {
    return runtimeUnavailableError('check', remote.connectError);
  }
  const boardConfirmations = await inspectBoardConfirmationsOffline(root);
  if (remote.error) {
    return fail('DELIVERY_HOST_FAILED', remote.error instanceof Error ? remote.error.message : String(remote.error), {
      fix: 'retry `iterx deliver check`, or pass --offline explicitly for local read-only diagnosis',
      details: { mode: 'online', via: remote.via },
      exit: EXIT.CHECK,
    });
  }
  const parsed = DeliveryChecklistReportSchema.safeParse(remote.value);
  if (!parsed.success) {
    return fail('DELIVERY_HOST_INVALID_RESPONSE', parsed.error.issues[0]?.message ?? 'host returned invalid delivery checklist report', {
      fix: 'upgrade IterxAI desktop/runtime or pass --offline explicitly for local read-only diagnosis',
      details: { mode: 'online', via: remote.via },
      exit: EXIT.CHECK,
    });
  }
  return checkOutcome(parsed.data, remote.via, boardConfirmations, remote.warnings);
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
      const checked = ProjectPrepareDeliveryVerificationResSchema.safeParse(rawItem);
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

  const warnings = remote.warning ? [remote.warning] : [];
  if (wantAll) {
    const preparedList = await prepareAllDeliveryVerificationsOffline(root);
    return ok(await buildPrepareAllData({ root, via: 'local-offline', preparedList }), warnings);
  }
  const prepared = await prepareDeliveryVerificationOffline(root, parsedTarget.target);
  return ok(await buildPrepareSingleData({ root, via: 'local-offline', prepared }), warnings);
}

async function handleConfirm(ctx, root, offline, values) {
  if (!values.item) return usage('--item is required for `iterx deliver confirm`', command.usage);
  const parsedItem = DeliveryChecklistItemIdSchema.safeParse(values.item);
  if (!parsedItem.success) {
    return usage(`invalid --item "${values.item}" (expected one of: ${DELIVERY_CHECKLIST_ITEM_IDS.join(', ')})`, command.usage);
  }
  const note = String(values.note ?? '').trim();
  if (note.length < 4) {
    return fail('DELIVERY_CONFIRM_NOTE_TOO_SHORT', '--note must contain concrete verification evidence (at least 4 characters)', {
      fix: `iterx deliver confirm --item ${parsedItem.data} --note "verified physical pin header orientation against product photos"`,
      exit: EXIT.USAGE,
    });
  }
  const pins = parsePinFlags(values.pin);
  if (!pins.ok) return usage(pins.message, command.usage);

  // 单次工作区会话先检查（补齐默认指纹）再确认，绝不在宿主报错时静默回退离线写盘。
  const remote = await withWorkspaceSession(ctx, root, offline, async (ws) => {
    let fingerprint = values.fingerprint;
    if (!fingerprint) {
      const live = DeliveryChecklistReportSchema.parse(await ws.invoke(INSPECT_CHANNEL, { projectPath: root }));
      fingerprint = live.deliveryFingerprint;
    }
    return ws.invoke(CONFIRM_CHANNEL, {
      projectPath: root,
      itemId: parsedItem.data,
      fingerprint,
      confirmedBy: 'cli-user',
      note,
      ...(pins.value ? { moduleOrientations: pins.value } : {}),
    });
  });
  if (remote.available) {
    if (remote.error) {
      return fail('DELIVERY_HOST_FAILED', remote.error instanceof Error ? remote.error.message : String(remote.error), {
        fix: 'run `iterx deliver check --json` to inspect current host state and fingerprint',
        details: { mode: 'online', via: remote.via },
        exit: EXIT.CHECK,
      });
    }
    const parsedRes = ProjectConfirmDeliveryChecklistResSchema.safeParse(remote.value);
    if (!parsedRes.success) {
      return fail('DELIVERY_HOST_INVALID_RESPONSE', parsedRes.error.issues[0]?.message ?? 'host returned invalid confirmation response', {
        fix: 'upgrade IterxAI desktop/runtime and retry',
        details: { mode: 'online', via: remote.via },
        exit: EXIT.CHECK,
      });
    }
    if (!parsedRes.data.ok) {
      return fail(parsedRes.data.code, parsedRes.data.message, {
        fix: 'run `iterx deliver check --json` to inspect current blockers and fingerprint',
        details: { mode: 'online', via: remote.via, itemId: parsedItem.data },
        data: { mode: 'online', via: remote.via, report: parsedRes.data.report },
        exit: EXIT.CHECK,
      });
    }
    return ok(
      {
        mode: 'online',
        via: remote.via,
        confirmedItem: parsedItem.data,
        ready: parsedRes.data.report.ready,
        verdict: parsedRes.data.report.verdict,
        deliveryFingerprint: parsedRes.data.report.deliveryFingerprint,
        report: parsedRes.data.report,
        checklistTracks: buildChecklistTracks(parsedRes.data.report),
        text: `confirmed ${parsedItem.data} (${parsedRes.data.report.summary.passed}/${parsedRes.data.report.summary.total} passed)`,
      },
      remote.warnings,
    );
  }

  if (!remote.available && !remote.explicitOffline) {
    return runtimeUnavailableError('confirm', remote.connectError);
  }

  // 离线受锁写盘
  const res = await withProjectLock(root, async () => {
    const report = await evaluateDeliveryChecklistOffline(root);
    const fingerprint = values.fingerprint ?? report.deliveryFingerprint;
    const validation = validateDeliveryConfirmation(report, {
      itemId: parsedItem.data,
      fingerprint,
      confirmedBy: 'cli-user',
      note,
      ...(pins.value ? { moduleOrientations: pins.value } : {}),
    });
    if (!validation.ok) return { ok: false, code: validation.code, message: validation.message, report };
    const existingRaw = await readOptionalJson(root, DELIVERY_CHECKLIST_PATH);
    const existing = existingRaw ? parseDeliveryChecklistRecord(existingRaw) : null;
    const next = DeliveryChecklistRecordSchema.parse(
      applyDeliveryConfirmation(existing, report.deliveryFingerprint, validation.entry),
    );
    await writeAtomicJson(root, DELIVERY_CHECKLIST_PATH, next);
    const updated = await evaluateDeliveryChecklistOffline(root);
    return { ok: true, report: updated };
  });

  if (!res.ok) {
    return fail(res.code, res.message, {
      fix: 'run `iterx deliver check --json` to inspect current blockers and fingerprint',
      details: { mode: 'offline', via: 'local-offline', itemId: parsedItem.data },
      data: { mode: 'offline', via: 'local-offline', report: res.report },
      exit: EXIT.CHECK,
    });
  }
  return ok(
    {
      mode: 'offline',
      via: 'local-offline',
      offlineOnly: true,
      confirmedItem: parsedItem.data,
      ready: res.report.ready,
      verdict: res.report.verdict,
      deliveryFingerprint: res.report.deliveryFingerprint,
      report: res.report,
      checklistTracks: buildChecklistTracks(res.report),
      text: `confirmed ${parsedItem.data} (${res.report.summary.passed}/${res.report.summary.total} passed)`,
    },
    remote.warning ? [remote.warning] : [],
  );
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
        const prepared = ProjectPrepareDeliveryVerificationResSchema.parse(
          await ws.invoke(PREPARE_AI_CHANNEL, { projectPath: root, target }),
        );
        fingerprint = prepared.fingerprint;
      } catch (err) {
        if (isUnsupportedChannelError(err) && target.group === 'checklist') {
          const live = DeliveryChecklistReportSchema.parse(await ws.invoke(INSPECT_CHANNEL, { projectPath: root }));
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
    const parsedRes = ProjectSubmitDeliveryAiVerificationResSchema.safeParse(remote.value);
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
        text: `recorded AI verification (${parsedRes.data.record.verdict}) for ${targetKey} via ${parsedRes.data.record.modelId} (${parsedRes.data.checklistReport.summary.passed}/${parsedRes.data.checklistReport.summary.total} passed)`,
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
      await writeAtomicJson(root, DELIVERY_CHECKLIST_PATH, next);
      const [updated, boardConfirmations] = await Promise.all([
        evaluateDeliveryChecklistOffline(root),
        inspectBoardConfirmationsOffline(root),
      ]);
      return { ok: true, record: validation.entry, report: updated, boardConfirmations };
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
      evaluateDeliveryChecklistOffline(root),
      inspectBoardConfirmationsOffline(root),
    ]);
    return { ok: true, record: boardRes.record, report: updated, boardConfirmations };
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
      text: `recorded AI verification (${res.record.verdict}) for ${targetKey} via ${res.record.modelId} (${res.report.summary.passed}/${res.report.summary.total} passed)`,
    },
    remote.warning ? [remote.warning] : [],
  );
}

async function handleReset(ctx, root, offline, values) {
  if (values.target !== undefined && values.item !== undefined) {
    return usage('cannot combine --target and --item; use --target <...> (or legacy --item <id>)', command.usage);
  }
  const parsedTrack = parseTrackFlag(values.track);
  if (!parsedTrack.ok) return usage(parsedTrack.message, command.usage);
  const track = parsedTrack.value;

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
      const boardRes = spec.schema.parse(await ws.invoke(spec.channel, { projectPath: root, track }));
      const report = DeliveryChecklistReportSchema.parse(await ws.invoke(INSPECT_CHANNEL, { projectPath: root }));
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
      const parsedRes = ProjectResetDeliveryChecklistResSchema.safeParse(remoteReset.value);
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
        await writeAtomicJson(root, DELIVERY_CHECKLIST_PATH, next);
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
