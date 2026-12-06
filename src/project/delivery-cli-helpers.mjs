/**
 * [INPUT]: 依赖 generated/cli-core.generated.js 的双轨验证 Zod Schema 与枚举（AiVerificationEvidenceItemSchema、ConfirmedModulePinOrientationSchema、ConfirmedPinStyleSchema、DELIVERY_CHECKLIST_ITEM_IDS、DeliveryChecklistItemIdSchema、DeliveryVerificationTrackSchema）。
 * [OUTPUT]: 对外提供 TARGET_LIST_HINT、parseVerificationTarget、parseTrackFlag、parsePinFlags、parseEvidencesFlags、parseConcernsFlag、buildChecklistTracks 与 formatCheckText：供 commands/deliver.mjs 解析双轨参数并格式化 A 组与 B 组双轨摘要文本。
 * [POS]: project 的交付命令纯参数解析与双轨摘要格式化叶子，保持 commands/deliver.mjs 简洁聚焦于在线/离线编排且 ≤800 行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import {
  AiVerificationEvidenceItemSchema,
  ConfirmedModulePinOrientationSchema,
  ConfirmedPinStyleSchema,
  DELIVERY_CHECKLIST_ITEM_IDS,
  DeliveryChecklistItemIdSchema,
  DeliveryVerificationTrackSchema,
} from '../generated/cli-core.generated.js';

export const TARGET_LIST_HINT = `checklist:<${DELIVERY_CHECKLIST_ITEM_IDS.join('|')}> | web-geometry | unverified-pads | network-design-risk`;

export function parseVerificationTarget(raw) {
  const value = String(raw ?? '').trim();
  if (value === 'web-geometry' || value === 'unverified-pads' || value === 'network-design-risk') {
    return { ok: true, target: { group: value }, key: value };
  }
  if (value.startsWith('checklist:')) {
    const itemId = value.slice('checklist:'.length).trim();
    const parsed = DeliveryChecklistItemIdSchema.safeParse(itemId);
    if (parsed.success) {
      return { ok: true, target: { group: 'checklist', itemId: parsed.data }, key: `checklist:${parsed.data}` };
    }
  }
  return {
    ok: false,
    message: `invalid --target "${value}" (expected: ${TARGET_LIST_HINT})`,
  };
}

export function parseTrackFlag(raw) {
  if (raw === undefined) return { ok: true, value: 'all' };
  const parsed = DeliveryVerificationTrackSchema.safeParse(String(raw).trim());
  if (!parsed.success) {
    return { ok: false, message: `invalid --track "${raw}" (expected one of: human, ai, all)` };
  }
  return { ok: true, value: parsed.data };
}

export function parsePinFlags(rawPins, pinsJson) {
  const list = [];
  const seen = new Set();
  if (pinsJson !== undefined) {
    let parsedJson;
    try {
      parsedJson = JSON.parse(pinsJson);
    } catch (error) {
      return { ok: false, message: `invalid --pins-json: ${error instanceof Error ? error.message : 'invalid JSON'}` };
    }
    if (!Array.isArray(parsedJson)) {
      return { ok: false, message: '--pins-json must be a JSON array of {ref, actualPinStyle, skuId?, note?}' };
    }
    for (const entry of parsedJson) {
      const checked = ConfirmedModulePinOrientationSchema.safeParse(entry);
      if (!checked.success) {
        return { ok: false, message: `invalid --pins-json entry: ${checked.error.issues[0]?.message ?? 'invalid schema'}` };
      }
      if (seen.has(checked.data.ref)) {
        return { ok: false, message: `duplicate pin orientation for module "${checked.data.ref}"` };
      }
      seen.add(checked.data.ref);
      list.push(checked.data);
    }
  }
  for (const raw of rawPins ?? []) {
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
  return { ok: true, value: list.length ? list : undefined };
}

function parseEvidenceShorthand(raw) {
  const s = String(raw ?? '').trim();
  const kindMatch = /^(image|document|web|tool):(.+)$/su.exec(s);
  if (!kindMatch) {
    return {
      ok: false,
      message: `invalid --evidence "${s}" (expected <image|document|web|tool>:<ref>:<summary>)`,
    };
  }
  const kind = kindMatch[1];
  const rest = kindMatch[2];
  let ref = '';
  let summary = '';
  if (/^https?:\/\//iu.test(rest)) {
    const urlMatch = /^(https?:\/\/[^\s:]+(?::\d+)?(?:\/[^:\s]*)?):(.+)$/su.exec(rest);
    if (!urlMatch) {
      return { ok: false, message: `invalid --evidence "${s}" (expected <kind>:<url>:<summary>)` };
    }
    ref = urlMatch[1].trim();
    summary = urlMatch[2].trim();
  } else {
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) {
      return {
        ok: false,
        message: `invalid --evidence "${s}" (expected <image|document|web|tool>:<ref>:<summary>)`,
      };
    }
    ref = rest.slice(0, sep).trim();
    summary = rest.slice(sep + 1).trim();
  }
  return { ok: true, value: { kind, ref, summary } };
}

export function parseEvidencesFlags(evidenceJson, rawEvidences) {
  const rawList = [];
  if (evidenceJson !== undefined) {
    let parsedJson;
    try {
      parsedJson = JSON.parse(evidenceJson);
    } catch (error) {
      return { ok: false, kind: 'usage', message: `invalid --evidence-json: ${error instanceof Error ? error.message : 'invalid JSON'}` };
    }
    if (!Array.isArray(parsedJson)) {
      return { ok: false, kind: 'usage', message: '--evidence-json must be a JSON array of evidence objects' };
    }
    rawList.push(...parsedJson);
  }
  for (const raw of rawEvidences ?? []) {
    const parsedShort = parseEvidenceShorthand(raw);
    if (!parsedShort.ok) return { ok: false, kind: 'usage', message: parsedShort.message };
    rawList.push(parsedShort.value);
  }
  if (rawList.length === 0) {
    return {
      ok: false,
      kind: 'check',
      code: 'AI_VERIFICATION_EVIDENCE_REQUIRED',
      message: 'AI verification requires at least 1 concrete evidence entry via --evidence-json or --evidence <kind:ref:summary>',
    };
  }
  if (rawList.length > 32) {
    return {
      ok: false,
      kind: 'check',
      code: 'AI_VERIFICATION_EVIDENCE_REQUIRED',
      message: 'AI verification accepts at most 32 evidence entries',
    };
  }
  const normalized = [];
  for (const entry of rawList) {
    const checked = AiVerificationEvidenceItemSchema.safeParse(entry);
    if (!checked.success) {
      return {
        ok: false,
        kind: 'check',
        code: 'AI_VERIFICATION_EVIDENCE_REQUIRED',
        message: `invalid AI verification evidence: ${checked.error.issues[0]?.message ?? 'missing kind, ref or summary (>=4 chars)'}`,
      };
    }
    normalized.push(checked.data);
  }
  return { ok: true, value: normalized };
}

export function parseConcernsFlag(raw) {
  if (raw === undefined) return { ok: true, value: undefined };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, message: `invalid --concerns-json: ${error instanceof Error ? error.message : 'invalid JSON'}` };
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    return { ok: false, message: '--concerns-json must be a JSON array of strings' };
  }
  const cleaned = parsed.map((item) => item.trim()).filter((item) => item.length > 0);
  if (cleaned.length > 16) return { ok: false, message: '--concerns-json accepts at most 16 items' };
  return { ok: true, value: cleaned.length ? cleaned : undefined };
}

export function modeForVia(via) {
  return via === 'local-offline' ? 'offline' : 'online';
}

export function buildChecklistTracks(report) {
  return report.items.map((item) => ({
    id: item.id,
    status: item.status,
    canConfirm: item.canConfirm,
    verifiedByTrack: item.verifiedByTrack,
    staleAiVerification: item.staleAiVerification,
    human: {
      confirmed: item.confirmed,
      stale: item.staleConfirmation,
      ...(item.confirmation
        ? { confirmedAt: item.confirmation.confirmedAt, confirmedBy: item.confirmation.confirmedBy }
        : {}),
    },
    ai: {
      verdict: item.aiVerification?.verdict ?? null,
      evidenceCount: item.aiVerification?.evidences?.length ?? 0,
      stale: item.staleAiVerification,
      ...(item.aiVerification
        ? {
            verifiedAt: item.aiVerification.verifiedAt,
            verifiedBy: item.aiVerification.verifiedBy,
            modelId: item.aiVerification.modelId,
          }
        : {}),
    },
  }));
}

function formatTrackBadge(humanOk, humanStale, aiTrack, verifiedByTrack) {
  const humanStr = humanOk ? 'confirmed' : humanStale ? 'stale' : 'none';
  const aiStr = aiTrack.verdict
    ? `${aiTrack.verdict}:${aiTrack.evidenceCount}ev`
    : aiTrack.stale
      ? 'stale'
      : 'none';
  return `track=${verifiedByTrack} human=${humanStr} ai=${aiStr}`;
}

export function formatCheckText(report, via, boardConfirmations) {
  const mode = modeForVia(via);
  const header = `delivery gate (${mode} / ${via}): ${report.verdict} — ${report.summary.passed}/${report.summary.total} passed (fingerprint ${report.deliveryFingerprint})`;
  const itemLines = report.items.map((item) => {
    const tag = item.status === 'passed' ? 'PASS' : item.status === 'failed' ? 'FAIL' : item.status === 'needs_confirmation' ? 'CONFIRM' : 'BLOCKED';
    const aiTrack = {
      verdict: item.aiVerification?.verdict ?? null,
      evidenceCount: item.aiVerification?.evidences?.length ?? 0,
      stale: item.staleAiVerification,
    };
    const badge = formatTrackBadge(item.confirmed, item.staleConfirmation, aiTrack, item.verifiedByTrack);
    return `  [${tag}] ${item.id} (${badge}): ${item.summary}`;
  });
  const boardLines = [];
  if (boardConfirmations) {
    boardLines.push('board confirmations (Group B):');
    const wg = boardConfirmations['web-geometry'];
    boardLines.push(
      `  [web-geometry] required=${wg.required ? 'yes' : 'no'} ${formatTrackBadge(wg.human.confirmed, wg.human.stale, wg.ai, wg.verifiedByTrack)}${wg.fingerprint ? ` (fingerprint ${wg.fingerprint})` : ''}`,
    );
    const up = boardConfirmations['unverified-pads'];
    boardLines.push(
      `  [unverified-pads] required=${up.required ? 'yes' : 'no'} ${formatTrackBadge(up.human.accepted, up.human.stale, up.ai, up.verifiedByTrack)}${up.fingerprint ? ` (fingerprint ${up.fingerprint})` : ''}`,
    );
    const nr = boardConfirmations['network-design-risk'];
    boardLines.push(
      `  [network-design-risk] required=${nr.required ? 'yes' : 'no'} ${formatTrackBadge(nr.human.acknowledged, nr.human.stale, nr.ai, nr.verifiedByTrack)}${nr.fingerprint ? ` (fingerprint ${nr.fingerprint})` : ''}`,
    );
  }
  return [header, ...itemLines, ...boardLines].join('\n');
}
