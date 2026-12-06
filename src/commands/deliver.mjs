/**
 * [INPUT]: 依赖 bridge/workspace（桌面/运行时工作区 IPC project:inspect/confirm/reset/prepare/submit-delivery-ai-verification 与 board:reset-web-geometry/unverified-pads/network-design-risk）、bridge/args、bridge/desktop、project/load、
 *          project/delivery-offline（离线同源评估、B 组板级双轨评估/写盘/重置与文件哈希新鲜度校验）、project/delivery-prepare-offline（AI 审查准备与本地素材索引）、project/delivery-cli-helpers（纯参数解析与双轨摘要格式化）、cli-core 的双轨交付前强阻断确认引擎与 core/output。
 * [OUTPUT]: 对外提供 command、run(ctx)、evaluateDeliveryChecklistOffline：`iterx deliver check|ai-prepare|confirm|ai-verify|reset`，覆盖 A 组 7 项交付前强阻断清单与 B 组 3 项板级确认（网络来源焊盘、未核实焊盘、网表变更风险）的双轨状态查询、只读 `ai-prepare` 查证准备（单目标或 `--all` 批量）、仅人类 `confirm`、受控 `ai-verify`（固定 `verifiedBy: 'cli-ai'`）与按轨 `reset`；所有 JSON 成功与错误信封均携带 mode（online | offline）。
 * [POS]: commands 的最终交付门禁入口；任何失败、受阻或未确认项均以退出码 4 阻断交付；桌面/运行时在线时调用同源主进程服务，离线回落同源 cli-core 规则引擎并保持 fail-closed 与硬失败/superseded 不可绕过约束。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { mkdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parse, usage } from '../bridge/args.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { findProjectRoot } from '../project/load.mjs';
import {
  evaluateDeliveryChecklistOffline,
  inspectBoardConfirmationsOffline,
  readOptionalJson,
  resetBoardConfirmationOffline,
  submitBoardAiVerificationOffline,
} from '../project/delivery-offline.mjs';
import {
  ALL_VERIFICATION_TARGETS,
  buildPrepareAllData,
  buildPrepareSingleData,
  collectDeliveryEvidenceAssets,
  prepareAllDeliveryVerificationsOffline,
  prepareDeliveryVerificationOffline,
} from '../project/delivery-prepare-offline.mjs';
import {
  buildChecklistTracks,
  formatCheckText,
  modeForVia,
  parseConcernsFlag,
  parseEvidencesFlags,
  parsePinFlags,
  parseTrackFlag,
  parseVerificationTarget,
  TARGET_LIST_HINT,
} from '../project/delivery-cli-helpers.mjs';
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

export { evaluateDeliveryChecklistOffline };
export const SUBCOMMANDS = ['check', 'ai-prepare', 'confirm', 'ai-verify', 'reset'];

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

export const command = {
  name: 'deliver',
  summary: 'Final pre-delivery dual-track blocking gate (Group A 7-domain checklist + Group B web-geometry/unverified-pads/network-design-risk) — any unresolved issue blocks exit 4',
  usage: [
    'iterx deliver check [--project <dir>] [--offline] [--json]',
    `iterx deliver ai-prepare (--target <${TARGET_LIST_HINT}> | --all) [--project <dir>] [--offline] [--json]`,
    `iterx deliver confirm --item <${DELIVERY_CHECKLIST_ITEM_IDS.join('|')}> --note "<verification evidence>" [--fingerprint <fnv1a64:...>] [--pin <REF>=<style>]... [--project <dir>] [--offline] [--json]`,
    `iterx deliver ai-verify --target <${TARGET_LIST_HINT}> --verdict <passed|failed> --model <id> --summary "<conclusion>" (--evidence-json '<json>' | --evidence <kind:ref:summary>...) [--fingerprint <fp>] [--concerns-json '<json>'] [--pin <REF>=<style>]... [--project <dir>] [--offline] [--json]`,
    `iterx deliver reset [--target <${TARGET_LIST_HINT}> | --item <${DELIVERY_CHECKLIST_ITEM_IDS.join('|')}>] [--track <human|ai|all>] [--project <dir>] [--offline] [--json]`,
    '  --pin <REF>=<style>   required for EVERY pinned module when confirming or AI-passing pin-orientation (styles: straight-down | straight-up | right-angle | unsoldered-header | wire-lead | rework-planned)',
    '  --offline             evaluate and persist local files directly without desktop/runtime IPC (live OCCT 3D checks and unprovable verification freshness remain blocked)',
    'exit codes: 0 all 7 delivery gates passed, 2 usage error, 4 blocked or failed (delivery forbidden)',
  ].join('\n'),
  subcommands: SUBCOMMANDS,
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

/** 复用单次工作区会话执行在线宿主 IPC；宿主不可用或不支持该通道时返回 unavailable，宿主执行错误则如实上抛。 */
async function withWorkspaceSession(ctx, root, offline, fn) {
  if (offline || ctx.env?.ITERX_DELIVER_OFFLINE === '1') return { available: false };
  let ws;
  try {
    const { openWorkspaceProject } = await import('../bridge/workspace.mjs');
    ws = await openWorkspaceProject(ctx, root, { report: () => {} });
  } catch {
    return { available: false };
  }
  try {
    const value = await fn(ws);
    return { available: true, via: ws.host, warnings: ws.warnings ?? [], value };
  } catch (error) {
    if (isUnsupportedChannelError(error)) {
      return {
        available: false,
        warning: `host "${ws.host}" does not support delivery checklist IPC yet; fell back to local-offline evaluation`,
      };
    }
    return { available: true, via: ws.host, warnings: ws.warnings ?? [], error };
  } finally {
    ws.close();
  }
}

function checkOutcome(report, via, boardConfirmations, warnings = []) {
  const mode = modeForVia(via);
  const checklistTracks = buildChecklistTracks(report);
  const text = formatCheckText(report, via, boardConfirmations);
  const data = {
    mode,
    via,
    ready: report.ready,
    verdict: report.verdict,
    deliveryFingerprint: report.deliveryFingerprint,
    report,
    checklistTracks,
    boardConfirmations,
    text,
  };
  if (report.ready) return ok(data, warnings);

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
      verdict: report.verdict,
      deliveryFingerprint: report.deliveryFingerprint,
      failedIds,
      blockedIds: blockedHardIds,
      confirmableIds,
    },
    data,
    exit: EXIT.CHECK,
  });
  out.warnings = warnings;
  return out;
}

async function handleCheck(ctx, root, offline) {
  const remote = await withWorkspaceSession(ctx, root, offline, (ws) =>
    ws.invoke(INSPECT_CHANNEL, { projectPath: root }),
  );
  const boardConfirmations = await inspectBoardConfirmationsOffline(root);
  if (remote.available) {
    if (remote.error) {
      return fail('DELIVERY_HOST_FAILED', remote.error instanceof Error ? remote.error.message : String(remote.error), {
        fix: 'retry `iterx deliver check`, or pass --offline for local-only evaluation',
        details: { mode: 'online', via: remote.via },
        exit: EXIT.CHECK,
      });
    }
    const parsed = DeliveryChecklistReportSchema.safeParse(remote.value);
    if (!parsed.success) {
      return fail('DELIVERY_HOST_INVALID_RESPONSE', parsed.error.issues[0]?.message ?? 'host returned invalid delivery checklist report', {
        fix: 'upgrade IterxAI desktop/runtime or pass --offline for local-only evaluation',
        details: { mode: 'online', via: remote.via },
        exit: EXIT.CHECK,
      });
    }
    return checkOutcome(parsed.data, remote.via, boardConfirmations, remote.warnings);
  }
  const report = await evaluateDeliveryChecklistOffline(root);
  return checkOutcome(report, 'local-offline', boardConfirmations, remote.warning ? [remote.warning] : []);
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
  const remote = await withWorkspaceSession(ctx, root, offline, async (ws) => {
    const out = [];
    for (const target of targets) {
      out.push(await ws.invoke(PREPARE_AI_CHANNEL, { projectPath: root, target }));
    }
    return out;
  });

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
      ? buildPrepareAllData({ root, via: remote.via, preparedList: parsedList, localExtraAssets })
      : buildPrepareSingleData({ root, via: remote.via, prepared: parsedList[0], localExtraAssets });
    return ok(data, remote.warnings);
  }

  const warnings = remote.warning ? [remote.warning] : [];
  if (wantAll) {
    const preparedList = await prepareAllDeliveryVerificationsOffline(root);
    return ok(buildPrepareAllData({ root, via: 'local-offline', preparedList }), warnings);
  }
  const prepared = await prepareDeliveryVerificationOffline(root, parsedTarget.target);
  return ok(buildPrepareSingleData({ root, via: 'local-offline', prepared }), warnings);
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
      evidences: evidences.value,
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

  // 离线受锁校验并落盘（严格复核指纹、证据、硬失败、superseded 与 pin-orientation 逐模块覆盖，固定 verifiedBy: 'cli-ai'）。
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
        evidences: evidences.value,
        ...(pins.value ? { moduleOrientations: pins.value } : {}),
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
      evidences: evidences.value,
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

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    project: { type: 'string' },
    item: { type: 'string' },
    target: { type: 'string' },
    all: { type: 'boolean' },
    track: { type: 'string' },
    note: { type: 'string' },
    verdict: { type: 'string' },
    model: { type: 'string' },
    summary: { type: 'string' },
    'evidence-json': { type: 'string' },
    evidence: { type: 'string', multiple: true },
    'concerns-json': { type: 'string' },
    'pins-json': { type: 'string' },
    fingerprint: { type: 'string' },
    pin: { type: 'string', multiple: true },
    offline: { type: 'boolean' },
  });

  const [sub, ...extra] = positionals;
  if (!sub || !SUBCOMMANDS.includes(sub)) {
    return usage(sub ? `unknown deliver subcommand "${sub}"` : 'missing deliver subcommand (check | ai-prepare | confirm | ai-verify | reset)', command.usage);
  }
  if (extra.length) return usage(`unexpected argument "${extra[0]}"`, command.usage);

  const start = resolve(ctx.cwd, values.project ?? '.');
  const found = await findProjectRoot(start);
  if (!found) {
    return fail('PROJECT_NOT_FOUND', `no iterx.json at or above ${start}`, {
      fix: 'cd into an IterxAI project or pass --project <dir>',
      exit: EXIT.USAGE,
    });
  }
  const root = realPath(found);
  const offline = Boolean(values.offline);

  if (sub === 'check') return handleCheck(ctx, root, offline);
  if (sub === 'ai-prepare') return handleAiPrepare(ctx, root, offline, values);
  if (sub === 'confirm') return handleConfirm(ctx, root, offline, values);
  if (sub === 'ai-verify') return handleAiVerify(ctx, root, offline, values);
  return handleReset(ctx, root, offline, values);
}
