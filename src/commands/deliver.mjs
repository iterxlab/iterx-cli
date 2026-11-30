/**
 * [INPUT]: 依赖 bridge/workspace（桌面/运行时工作区 IPC project:inspect-delivery-checklist / confirm / reset）、bridge/args、bridge/desktop、project/load、
 *          project/delivery-offline（离线同源评估与文件哈希新鲜度校验）、cli-core 的交付前强阻断确认引擎与 core/output。
 * [OUTPUT]: 对外提供 command、run(ctx)、evaluateDeliveryChecklistOffline：`iterx deliver check|confirm|reset`，仅作用于最终交付前的强阻断核对（针脚方向、插针连接、PCB/DRC、3D 模型结构、物理模拟、可组装性与防散架）；所有 JSON 成功与错误信封均携带 mode（online | offline）。
 * [POS]: commands 的最终交付门禁入口；任何失败、受阻或未确认项均以退出码 4 阻断交付；桌面/运行时在线时调用同源主进程服务执行实时 OCCT/重力模拟，离线回落同源 cli-core 规则引擎并对未执行的实时 3D 检查、约束漂移与无法证实新鲜度的验证报告保持 fail-closed 受阻。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { mkdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parse, usage } from '../bridge/args.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { openWorkspaceProject } from '../bridge/workspace.mjs';
import { findProjectRoot } from '../project/load.mjs';
import {
  evaluateDeliveryChecklistOffline,
  readOptionalJson,
} from '../project/delivery-offline.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import { withLock, writeAtomic } from '../core/fsx.mjs';
import {
  applyDeliveryConfirmation,
  ConfirmedPinStyleSchema,
  DELIVERY_CHECKLIST_ITEM_IDS,
  DELIVERY_CHECKLIST_PATH,
  DeliveryChecklistItemIdSchema,
  DeliveryChecklistRecordSchema,
  DeliveryChecklistReportSchema,
  parseDeliveryChecklistRecord,
  ProjectConfirmDeliveryChecklistResSchema,
  ProjectResetDeliveryChecklistResSchema,
  resetDeliveryConfirmationRecord,
  validateDeliveryConfirmation,
} from '../generated/cli-core.generated.js';

export { evaluateDeliveryChecklistOffline };
export const SUBCOMMANDS = ['check', 'confirm', 'reset'];

const INSPECT_CHANNEL = 'project:inspect-delivery-checklist';
const CONFIRM_CHANNEL = 'project:confirm-delivery-checklist';
const RESET_CHANNEL = 'project:reset-delivery-checklist';

export const command = {
  name: 'deliver',
  summary: 'Final pre-delivery blocking checklist (pin orientation, pin connections, PCB/DRC, 3D structure, physics simulation, assembleability, structural integrity) — any unresolved issue blocks exit 4',
  usage: [
    'iterx deliver check [--project <dir>] [--offline] [--json]',
    `iterx deliver confirm --item <${DELIVERY_CHECKLIST_ITEM_IDS.join('|')}> --note "<verification evidence>" [--fingerprint <fnv1a64:...>] [--pin <REF>=<style>]... [--project <dir>] [--offline] [--json]`,
    `iterx deliver reset [--item <${DELIVERY_CHECKLIST_ITEM_IDS.join('|')}>] [--project <dir>] [--offline] [--json]`,
    '  --pin <REF>=<style>   required for EVERY pinned module when confirming pin-orientation (styles: straight-down | straight-up | right-angle | unsoldered-header | wire-lead | rework-planned)',
    '  --offline             evaluate local files directly without desktop/runtime IPC (live OCCT 3D checks and unprovable verification freshness remain blocked)',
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
  const msg = String(error?.message ?? error ?? '').toLowerCase();
  return msg.includes('unknown ipc channel') || msg.includes('no handler registered') || msg.includes('not implemented');
}

/** 复用单次工作区会话执行在线宿主 IPC；宿主不可用或不支持该通道时返回 unavailable，宿主执行错误则如实上抛。 */
async function withWorkspaceSession(ctx, root, offline, fn) {
  if (offline || ctx.env?.ITERX_DELIVER_OFFLINE === '1') return { available: false };
  let ws;
  try {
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

function parsePinFlags(rawPins) {
  if (!rawPins || !rawPins.length) return { ok: true, value: undefined };
  const list = [];
  const seen = new Set();
  for (const raw of rawPins) {
    const s = String(raw ?? '').trim();
    const eq = s.indexOf('=');
    if (eq <= 0 || eq === s.length - 1) {
      return { ok: false, message: `invalid --pin "${s}" (expected <REF>=<style>, e.g. BTN1=rework-planned)` };
    }
    const ref = s.slice(0, eq).trim();
    const style = s.slice(eq + 1).trim();
    if (seen.has(ref)) {
      return { ok: false, message: `duplicate --pin for module "${ref}"` };
    }
    seen.add(ref);
    const parsedStyle = ConfirmedPinStyleSchema.safeParse(style);
    if (!parsedStyle.success) {
      return {
        ok: false,
        message: `invalid pin style "${style}" for ${ref} (expected one of: ${ConfirmedPinStyleSchema.options.join(', ')})`,
      };
    }
    list.push({ ref, actualPinStyle: parsedStyle.data });
  }
  return { ok: true, value: list };
}

function modeForVia(via) {
  return via === 'local-offline' ? 'offline' : 'online';
}

function formatCheckText(report, via) {
  const mode = modeForVia(via);
  const header = `delivery gate (${mode} / ${via}): ${report.verdict} — ${report.summary.passed}/${report.summary.total} passed (fingerprint ${report.deliveryFingerprint})`;
  const lines = report.items.map((item) => {
    const tag = item.status === 'passed' ? 'PASS' : item.status === 'failed' ? 'FAIL' : item.status === 'needs_confirmation' ? 'CONFIRM' : 'BLOCKED';
    return `  [${tag}] ${item.id}: ${item.summary}`;
  });
  return [header, ...lines].join('\n');
}

function checkOutcome(report, via, warnings = []) {
  const mode = modeForVia(via);
  const text = formatCheckText(report, via);
  const data = { mode, via, ready: report.ready, verdict: report.verdict, deliveryFingerprint: report.deliveryFingerprint, report, text };
  if (report.ready) return ok(data, warnings);

  const failedIds = report.items.filter((i) => i.status === 'failed').map((i) => i.id);
  const confirmableIds = report.items.filter((i) => i.status !== 'passed' && i.canConfirm).map((i) => i.id);
  const blockedHardIds = report.items.filter((i) => i.status === 'blocked' && !i.canConfirm).map((i) => i.id);

  const fixParts = [];
  if (failedIds.length) fixParts.push(`fix hard-failed items first (cannot be confirmed away): ${failedIds.join(', ')}`);
  if (blockedHardIds.length) fixParts.push(`resolve automated blockers: ${blockedHardIds.join(', ')}`);
  if (confirmableIds.length) {
    fixParts.push(
      `after physically verifying each item, confirm with \`iterx deliver confirm --item <id> --fingerprint ${report.deliveryFingerprint} --note "<evidence>"\` (${confirmableIds.join(', ')})`,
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

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    project: { type: 'string' },
    item: { type: 'string' },
    note: { type: 'string' },
    fingerprint: { type: 'string' },
    pin: { type: 'string', multiple: true },
    offline: { type: 'boolean' },
  });

  const [sub, ...extra] = positionals;
  if (!sub || !SUBCOMMANDS.includes(sub)) {
    return usage(sub ? `unknown deliver subcommand "${sub}"` : 'missing deliver subcommand (check | confirm | reset)', command.usage);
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

  if (sub === 'check') {
    const remote = await withWorkspaceSession(ctx, root, offline, (ws) =>
      ws.invoke(INSPECT_CHANNEL, { projectPath: root }),
    );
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
      return checkOutcome(parsed.data, remote.via, remote.warnings);
    }
    const report = await evaluateDeliveryChecklistOffline(root);
    return checkOutcome(report, 'local-offline', remote.warning ? [remote.warning] : []);
  }

  if (sub === 'confirm') {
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
        text: `confirmed ${parsedItem.data} (${res.report.summary.passed}/${res.report.summary.total} passed)`,
      },
      remote.warning ? [remote.warning] : [],
    );
  }

  // sub === 'reset'
  let itemId;
  if (values.item !== undefined) {
    const parsedItem = DeliveryChecklistItemIdSchema.safeParse(values.item);
    if (!parsedItem.success) {
      return usage(`invalid --item "${values.item}" (expected one of: ${DELIVERY_CHECKLIST_ITEM_IDS.join(', ')})`, command.usage);
    }
    itemId = parsedItem.data;
  }

  const remoteReset = await withWorkspaceSession(ctx, root, offline, (ws) =>
    ws.invoke(RESET_CHANNEL, { projectPath: root, ...(itemId ? { itemId } : {}) }),
  );
  if (remoteReset.available) {
    if (remoteReset.error) {
      return fail('DELIVERY_HOST_FAILED', remoteReset.error instanceof Error ? remoteReset.error.message : String(remoteReset.error), {
        fix: 'retry `iterx deliver reset` or pass --offline',
        details: { mode: 'online', via: remoteReset.via },
        exit: EXIT.CHECK,
      });
    }
    const parsedRes = ProjectResetDeliveryChecklistResSchema.safeParse(remoteReset.value);
    if (!parsedRes.success) {
      return fail('DELIVERY_HOST_INVALID_RESPONSE', parsedRes.error.issues[0]?.message ?? 'host returned invalid reset response', {
        fix: 'upgrade IterxAI desktop/runtime and retry',
        details: { mode: 'online', via: remoteReset.via },
        exit: EXIT.CHECK,
      });
    }
    return ok(
      {
        mode: 'online',
        via: remoteReset.via,
        resetItem: itemId ?? 'all',
        ready: parsedRes.data.report.ready,
        report: parsedRes.data.report,
        text: itemId ? `reset delivery confirmation for ${itemId}` : 'reset all delivery confirmations',
      },
      remoteReset.warnings,
    );
  }

  const updated = await withProjectLock(root, async () => {
    const report = await evaluateDeliveryChecklistOffline(root);
    const existingRaw = await readOptionalJson(root, DELIVERY_CHECKLIST_PATH);
    const existing = existingRaw ? parseDeliveryChecklistRecord(existingRaw) : null;
    const next = resetDeliveryConfirmationRecord(existing, report.deliveryFingerprint, itemId);
    const target = join(root, DELIVERY_CHECKLIST_PATH);
    if (!next) {
      await unlink(target).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
    } else {
      await writeAtomicJson(root, DELIVERY_CHECKLIST_PATH, next);
    }
    return evaluateDeliveryChecklistOffline(root);
  });

  return ok(
    {
      mode: 'offline',
      via: 'local-offline',
      resetItem: itemId ?? 'all',
      ready: updated.ready,
      report: updated,
      text: itemId ? `reset delivery confirmation for ${itemId}` : 'reset all delivery confirmations',
    },
    remoteReset.warning ? [remoteReset.warning] : [],
  );
}
