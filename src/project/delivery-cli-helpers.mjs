/**
 * [INPUT]: 依赖 generated/cli-core.generated.js 的双轨验证 Zod Schema 与枚举，以及 project/delivery-synthetic-image-guard 的合成图双保险守卫。
 * [OUTPUT]: 对外提供 TARGET_LIST_HINT、isSyntheticPartImageRef、collectSyntheticPartImageHashes、parseVerificationTarget、parseTrackFlag、parsePinFlags、parseEvidencesFlags、parseConcernsFlag、validateAiVerificationEvidence、buildChecklistTracks 与 formatCheckText：供 commands/deliver.mjs 解析双轨参数、防合成图循环自证并格式化 A 组与 B 组双轨摘要文本。
 * [POS]: project 的交付命令纯参数解析与双轨摘要格式化叶子，保持 commands/deliver.mjs 简洁聚焦于在线/离线编排且 ≤800 行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, posix, relative, resolve } from 'node:path';
import {
  PHYSICAL_PART_PHOTO_TARGET_KEYS,
  collectSyntheticPartImageBlacklist,
  collectSyntheticPartImageHashes,
  isSyntheticPartImageRef,
  isSyntheticPartImageUrl,
  matchSyntheticLocalImage,
} from './delivery-synthetic-image-guard.mjs';
import {
  AiVerificationEvidenceItemSchema,
  ConfirmedModulePinOrientationSchema,
  ConfirmedPinStyleSchema,
  DELIVERY_CHECKLIST_ITEM_IDS,
  DeliveryChecklistItemIdSchema,
  DeliveryVerificationTrackSchema,
} from '../generated/cli-core.generated.js';

export {
  PHYSICAL_PART_PHOTO_TARGET_KEYS,
  collectSyntheticPartImageBlacklist,
  collectSyntheticPartImageHashes,
  isSyntheticPartImageRef,
};

export const TARGET_LIST_HINT = `checklist:<${DELIVERY_CHECKLIST_ITEM_IDS.join('|')}> | web-geometry | unverified-pads | network-design-risk`;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu;
const HTTP_URL_RE = /^https?:\/\//iu;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);

function parseSafeHttpUrl(rawRef) {
  const s = String(rawRef ?? '').trim();
  if (!HTTP_URL_RE.test(s)) return null;
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) return null;
    return u.href;
  } catch {
    return null;
  }
}

function hasValidImageMagic(bytes) {
  if (!bytes || bytes.length < 2) return false;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return true;
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return true;
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) return true;
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return true;
  return false;
}

function extractUrlsFromJsonValue(node, out, depth = 0) {
  if (!node || depth > 8 || out.size > 256) return;
  if (typeof node === 'string') {
    const safe = parseSafeHttpUrl(node);
    if (safe) out.add(safe);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractUrlsFromJsonValue(item, out, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const val of Object.values(node)) extractUrlsFromJsonValue(val, out, depth + 1);
  }
}

/** 收集项目快照（选型/、docs/01-selection.json、board/board.json）中登记的白名单图片/资料 URL，阻止任意编造外部 URL 或合成图 URL 绕过视觉审查。 */
async function collectWhitelistedProjectUrls(root, syntheticBlacklist = null) {
  const urls = new Set();
  const scanJson = async (absPath) => {
    try {
      const parsed = JSON.parse((await readFile(absPath, 'utf8')).replace(/^\uFEFF/u, ''));
      extractUrlsFromJsonValue(parsed, urls);
    } catch { /* ignore unreadable json */ }
  };
  await scanJson(resolve(root, 'docs', '01-selection.json'));
  await scanJson(resolve(root, 'board', 'board.json'));
  const walkSel = async (dir, depth = 0) => {
    if (depth > 3) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = resolve(dir, ent.name);
      if (ent.isDirectory()) await walkSel(full, depth + 1);
      else if (ent.isFile() && ent.name.toLowerCase().endsWith('.json')) await scanJson(full);
    }
  };
  await walkSel(resolve(root, '选型'));
  if (syntheticBlacklist) {
    for (const candidate of [...urls]) {
      if (isSyntheticPartImageUrl(candidate, syntheticBlacklist)) urls.delete(candidate);
    }
  }
  return urls;
}

export const VISUAL_REQUIRED_TARGET_KEYS = Object.freeze([
  'checklist:pin-orientation',
  'checklist:model-structure',
  'checklist:assembleability',
  'checklist:structural-integrity',
  'web-geometry',
  'unverified-pads',
]);
const VISUAL_REQUIRED_SET = new Set(VISUAL_REQUIRED_TARGET_KEYS);
const PHYSICAL_PART_PHOTO_TARGET_SET = new Set(PHYSICAL_PART_PHOTO_TARGET_KEYS);

const SYNTHETIC_IMAGE_FIX_HINT =
  'replace synthetic/rendered catalog previews (assets/virtual.*, placeholder*, generated-preview*, synthetic*, rendered-part*, or renamed copies) with genuine SKU photos, silkscreen close-ups, or official datasheet pinout drawings; if no real photo exists, switch to a photo-verified SKU or submit `--verdict failed` with non-synthetic documentation evidence';

const FORBIDDEN_CIRCULAR_PATHS = Object.freeze([
  'docs/01-selection.json',
  'board/board.json',
  '选型/**/*.json',
]);

export function evidencePolicyForTarget(targetKey) {
  const requireImageEvidence = VISUAL_REQUIRED_SET.has(targetKey);
  const forbidSyntheticPartImages = VISUAL_REQUIRED_SET.has(targetKey);
  return {
    targetKey,
    requireImageEvidence,
    forbidCircularDerivedJson: true,
    forbidSyntheticPartImages,
    forbiddenCircularPaths: [...FORBIDDEN_CIRCULAR_PATHS],
    requirePinPhotoCrossCheck: targetKey === 'checklist:pin-orientation',
    note: requireImageEvidence
      ? 'Visual-required target: verdict=passed MUST attach at least 1 real non-empty image evidence (kind="image") with verified SHA-256, MUST NOT use synthetic/rendered catalog previews (assets/virtual.*, placeholder*, generated-preview*, synthetic*, rendered-part*, or renamed copies with matching SHA-256), and MUST NOT self-attest using only derived JSON (docs/01-selection.json, board/board.json, 选型/*.json).'
      : 'Non-visual target: all local file evidences must exist on disk with valid SHA-256 and MUST NOT rely solely on circular derived JSON (docs/01-selection.json, board/board.json, 选型/*.json).',
  };
}

export function allEvidencePolicies(targetKeys) {
  const out = {};
  for (const key of targetKeys) out[key] = evidencePolicyForTarget(key);
  return out;
}

export function isCircularDerivedJsonPath(rawRef) {
  const slash = String(rawRef ?? '').replaceAll('\\', '/').trim();
  if (!slash) return false;
  const norm = posix.normalize(slash).replace(/^(\.\/)+/u, '');
  const lower = norm.toLowerCase();
  if (lower === 'docs/01-selection.json' || lower === 'board/board.json') return true;
  if (norm.startsWith('选型/') && lower.endsWith('.json')) return true;
  return false;
}

async function resolveContainedFile(root, rawRef) {
  const norm = String(rawRef ?? '').replaceAll('\\', '/').trim();
  if (!norm || HTTP_URL_RE.test(norm)) return null;
  const full = resolve(root, norm);
  const rel = relative(root, full);
  if (!rel || isAbsolute(rel) || rel.startsWith('..')) return null;
  const realRoot = await realpath(root).catch(() => resolve(root));
  const realFull = await realpath(full).catch(() => null);
  if (realFull) {
    const realRel = relative(realRoot, realFull);
    if (!realRel || isAbsolute(realRel) || realRel.startsWith('..')) return null;
    return { full: realFull, rel: realRel.replaceAll('\\', '/') };
  }
  return { full, rel: rel.replaceAll('\\', '/') };
}

async function verifyLocalFileEvidence(
  root,
  rawRef,
  expectedSha256,
  { requireRealImage = false, forbidCircularAsImage = false, forbidSyntheticImage = false, syntheticBlacklist = null } = {},
) {
  const located = await resolveContainedFile(root, rawRef);
  if (!located) {
    return {
      ok: false,
      code: 'AI_EVIDENCE_FILE_NOT_FOUND',
      message: `evidence file "${rawRef}" is outside project root or invalid`,
      details: { ref: rawRef },
    };
  }
  let st;
  try {
    st = await stat(located.full);
  } catch {
    return {
      ok: false,
      code: 'AI_EVIDENCE_FILE_NOT_FOUND',
      message: `evidence file "${rawRef}" does not exist in project root`,
      details: { ref: rawRef },
    };
  }
  if (!st.isFile() || st.size <= 0) {
    return {
      ok: false,
      code: 'AI_EVIDENCE_FILE_NOT_FOUND',
      message: `evidence file "${rawRef}" must be a non-empty regular file`,
      details: { ref: rawRef },
    };
  }
  const bytes = await readFile(located.full);
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha256 !== undefined && expectedSha256 !== null && String(expectedSha256).trim() !== '') {
    const normalizedExpected = String(expectedSha256).trim().toLowerCase();
    if (!SHA256_HEX_RE.test(normalizedExpected) || normalizedExpected !== actualSha256) {
      return {
        ok: false,
        code: 'AI_EVIDENCE_HASH_MISMATCH',
        message: `evidence file "${rawRef}" SHA-256 mismatch (expected ${normalizedExpected}, actual ${actualSha256})`,
        details: { ref: rawRef, expected: normalizedExpected, actual: actualSha256 },
      };
    }
  }
  const circular = isCircularDerivedJsonPath(located.rel);
  if (forbidCircularAsImage && circular) {
    return {
      ok: false,
      code: 'AI_CIRCULAR_EVIDENCE_FORBIDDEN',
      message: `derived project JSON "${located.rel}" cannot be submitted as image evidence`,
      details: { ref: rawRef, normalizedRef: located.rel, forbiddenCircularPaths: [...FORBIDDEN_CIRCULAR_PATHS] },
    };
  }
  if (forbidSyntheticImage) {
    const syntheticHit = matchSyntheticLocalImage({
      rawRef,
      normalizedRel: located.rel,
      sha256: actualSha256,
      blacklist: syntheticBlacklist,
    });
    if (syntheticHit.synthetic) {
      return {
        ok: false,
        code: 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN',
        message: `synthetic/rendered catalog image "${rawRef}" (${syntheticHit.reason}) cannot be used as physical part photo evidence`,
        fix: SYNTHETIC_IMAGE_FIX_HINT,
        details: { ref: rawRef, normalizedRef: located.rel, sha256: actualSha256, reason: syntheticHit.reason },
      };
    }
  }
  if (requireRealImage) {
    const ext = extname(located.rel).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext) || !hasValidImageMagic(bytes)) {
      return {
        ok: false,
        code: 'AI_VISUAL_EVIDENCE_REQUIRED',
        message: `image evidence "${rawRef}" is not a valid raster image (requires .png/.jpg/.webp/.bmp/.gif with genuine image magic bytes)`,
        details: { ref: rawRef, normalizedRef: located.rel },
      };
    }
  }
  return { ok: true, sha256: actualSha256, sizeBytes: bytes.byteLength, rel: located.rel, circular };
}

const PIN_SCHEMA_SUPPORTS_EXTENDED = ConfirmedModulePinOrientationSchema.safeParse({
  ref: 'U1',
  actualPinStyle: 'straight-down',
  observedSilkscreenOrder: ['GND'],
  photoRef: 'a.png',
  photoSha256: '0'.repeat(64),
  matchesCatalog: true,
}).success;

/** 若当前 cli-core.generated.js 的 Zod Schema 仍为旧 strict 版本，落盘前剔除扩展键以保持兼容；升级同步后自动透传完整字段。 */
export function adaptPinsForCoreSchema(pins) {
  if (!Array.isArray(pins) || PIN_SCHEMA_SUPPORTS_EXTENDED) return pins;
  return pins.map(({ ref, actualPinStyle, skuId, note }) => ({
    ref,
    actualPinStyle,
    ...(skuId !== undefined ? { skuId } : {}),
    ...(note !== undefined ? { note } : {}),
  }));
}

/**
 * 在提交 AI 验证前（在线前检 + 离线兜底）强校验：
 * 1) 每条本地文件证据真实存在、位于项目内且非空（AI_EVIDENCE_FILE_NOT_FOUND）；
 * 2) SHA-256 精确匹配并自动回填实算摘要（AI_EVIDENCE_HASH_MISMATCH）；
 * 3) verdict=passed 禁止仅用 docs/01-selection.json、board/board.json、选型/*.json 循环自证（AI_CIRCULAR_EVIDENCE_FORBIDDEN）；
 * 4) 视觉必核目标 verdict=passed 强制包含至少 1 条 kind='image' 证据（AI_VISUAL_EVIDENCE_REQUIRED）；
 * 5) pin-orientation 扩展字段 photoRef/photoSha256 实查与 matchesCatalog===false 拒收 passed（AI_PIN_CATALOG_MISMATCH）。
 */
export async function validateAiVerificationEvidence(root, { targetKey, verdict, evidences, moduleOrientations }) {
  const policy = evidencePolicyForTarget(targetKey);
  const isPhysicalPartPhotoTarget = PHYSICAL_PART_PHOTO_TARGET_SET.has(targetKey);
  const forbidSyntheticEvidenceImage = isPhysicalPartPhotoTarget || (policy.forbidSyntheticPartImages && verdict === 'passed');
  const verifiedEvidences = [];
  const evidenceMeta = [];
  let syntheticBlacklist = null;
  const getSyntheticBlacklist = async () => {
    if (!syntheticBlacklist) syntheticBlacklist = await collectSyntheticPartImageBlacklist(root);
    return syntheticBlacklist;
  };
  let whitelistedUrls = null;
  const getWhitelistedUrls = async () => {
    if (!whitelistedUrls) {
      const bl = await getSyntheticBlacklist();
      whitelistedUrls = await collectWhitelistedProjectUrls(root, bl);
    }
    return whitelistedUrls;
  };

  for (const ev of evidences ?? []) {
    const refStr = String(ev.ref ?? '').trim();
    const isRemote = HTTP_URL_RE.test(refStr);

    if (ev.kind === 'web') {
      const safeUrl = parseSafeHttpUrl(refStr);
      if (!safeUrl) {
        return {
          ok: false,
          code: 'AI_VERIFICATION_EVIDENCE_REQUIRED',
          message: `web evidence "${refStr}" must be a valid credential-free http(s):// URL`,
          details: { ref: refStr, kind: 'web' },
        };
      }
      if (ev.sha256 !== undefined && ev.sha256 !== null && String(ev.sha256).trim() !== '') {
        const normalized = String(ev.sha256).trim().toLowerCase();
        if (!SHA256_HEX_RE.test(normalized)) {
          return {
            ok: false,
            code: 'AI_EVIDENCE_HASH_MISMATCH',
            message: `evidence "${refStr}" has invalid sha256 format`,
            details: { ref: refStr, expected: normalized },
          };
        }
        verifiedEvidences.push({ ...ev, ref: safeUrl, sha256: normalized });
      } else {
        verifiedEvidences.push({ ...ev, ref: safeUrl });
      }
      evidenceMeta.push({ circular: false, verifiedRealImage: false });
      continue;
    }

    if (isRemote) {
      const safeUrl = parseSafeHttpUrl(refStr);
      if (!safeUrl) {
        return {
          ok: false,
          code: 'AI_VERIFICATION_EVIDENCE_REQUIRED',
          message: `remote evidence "${refStr}" must be a valid credential-free http(s):// URL`,
          details: { ref: refStr, kind: ev.kind },
        };
      }
      let isWhitelistedImage = false;
      if (ev.kind === 'image') {
        const bl = await getSyntheticBlacklist();
        if (forbidSyntheticEvidenceImage && isSyntheticPartImageUrl(safeUrl, bl)) {
          return {
            ok: false,
            code: 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN',
            message: `remote synthetic/rendered catalog image URL "${refStr}" cannot be used as physical part photo evidence`,
            fix: SYNTHETIC_IMAGE_FIX_HINT,
            details: { ref: refStr, normalizedRef: safeUrl, targetKey, reason: 'synthetic_url' },
          };
        }
        const allow = await getWhitelistedUrls();
        isWhitelistedImage = allow.has(safeUrl);
        if (verdict === 'passed' && !isWhitelistedImage) {
          return {
            ok: false,
            code: 'AI_VISUAL_EVIDENCE_REQUIRED',
            message: `remote image evidence "${refStr}" is not recorded in project catalog snapshots; download or render a verified local image inside the project`,
            details: { ref: refStr, targetKey },
          };
        }
      }
      if (ev.sha256 !== undefined && ev.sha256 !== null && String(ev.sha256).trim() !== '') {
        const normalized = String(ev.sha256).trim().toLowerCase();
        if (!SHA256_HEX_RE.test(normalized)) {
          return {
            ok: false,
            code: 'AI_EVIDENCE_HASH_MISMATCH',
            message: `evidence "${refStr}" has invalid sha256 format`,
            details: { ref: refStr, expected: normalized },
          };
        }
        verifiedEvidences.push({ ...ev, ref: safeUrl, sha256: normalized });
      } else {
        verifiedEvidences.push({ ...ev, ref: safeUrl });
      }
      evidenceMeta.push({ circular: false, verifiedRealImage: isWhitelistedImage });
      continue;
    }

    // Local file evidence (image / document / tool)
    const forbidSyntheticLocal = ev.kind === 'image' && forbidSyntheticEvidenceImage;
    const bl = forbidSyntheticLocal ? await getSyntheticBlacklist() : null;
    const check = await verifyLocalFileEvidence(root, refStr, ev.sha256, {
      requireRealImage: ev.kind === 'image',
      forbidCircularAsImage: ev.kind === 'image',
      forbidSyntheticImage: forbidSyntheticLocal,
      syntheticBlacklist: bl,
    });
    if (!check.ok) return check;
    verifiedEvidences.push({ ...ev, ref: check.rel, sha256: check.sha256 });
    evidenceMeta.push({
      circular: check.circular,
      verifiedRealImage: ev.kind === 'image' && !check.circular,
    });
  }

  // 校验 pin-orientation 扩展实物图交叉核验字段（强验真图魔数、防循环 JSON、防合成部件图双保险、防 symlink 逃逸与白名单 URL）
  for (const pin of moduleOrientations ?? []) {
    if (pin.photoRef) {
      const bl = await getSyntheticBlacklist();
      if (HTTP_URL_RE.test(pin.photoRef)) {
        const safeUrl = parseSafeHttpUrl(pin.photoRef);
        if (safeUrl && isSyntheticPartImageUrl(safeUrl, bl)) {
          return {
            ok: false,
            code: 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN',
            message: `module "${pin.ref}" photoRef "${pin.photoRef}" points to a synthetic/rendered catalog image and cannot be used as physical part photo evidence`,
            fix: SYNTHETIC_IMAGE_FIX_HINT,
            details: { ref: pin.ref, photoRef: pin.photoRef, normalizedRef: safeUrl, reason: 'synthetic_url' },
          };
        }
        const allow = await getWhitelistedUrls();
        if (!safeUrl || (verdict === 'passed' && !allow.has(safeUrl))) {
          return {
            ok: false,
            code: 'AI_VISUAL_EVIDENCE_REQUIRED',
            message: `module "${pin.ref}" photoRef "${pin.photoRef}" must be a local project image or a URL recorded in project catalog snapshots`,
            details: { ref: pin.ref, photoRef: pin.photoRef },
          };
        }
      } else {
        const check = await verifyLocalFileEvidence(root, pin.photoRef, pin.photoSha256, {
          requireRealImage: true,
          forbidCircularAsImage: true,
          forbidSyntheticImage: true,
          syntheticBlacklist: bl,
        });
        if (!check.ok) return check;
      }
    }
    if (verdict === 'passed' && pin.matchesCatalog === false) {
      return {
        ok: false,
        code: 'AI_PIN_CATALOG_MISMATCH',
        message: `module "${pin.ref}" physical photo/silkscreen does not match catalog data (matchesCatalog=false); cannot submit verdict=passed — fix catalog/board first or submit --verdict failed`,
        details: { ref: pin.ref, observedSilkscreenOrder: pin.observedSilkscreenOrder ?? null },
      };
    }
  }

  if (verdict === 'passed') {
    const allCircular =
      evidenceMeta.length > 0 &&
      evidenceMeta.every((meta) => meta.circular);
    if (policy.forbidCircularDerivedJson && allCircular) {
      return {
        ok: false,
        code: 'AI_CIRCULAR_EVIDENCE_FORBIDDEN',
        message: `cannot self-attest "${targetKey}" using only derived project JSON (${verifiedEvidences.map((e) => e.ref).join(', ')}); inspect real primary photos/renders/receipts instead`,
        details: { targetKey, forbiddenCircularPaths: policy.forbiddenCircularPaths },
      };
    }
    if (policy.requireImageEvidence && !evidenceMeta.some((meta) => meta.verifiedRealImage)) {
      return {
        ok: false,
        code: 'AI_VISUAL_EVIDENCE_REQUIRED',
        message: `visual-required target "${targetKey}" requires at least 1 real verified image evidence (local raster image or snapshot-whitelisted image URL) for verdict=passed`,
        details: { targetKey, policy },
      };
    }
  }

  return { ok: true, evidences: verifiedEvidences };
}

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

function parsePinExtendedFields(entry) {
  const extra = {};
  if (entry.observedSilkscreenOrder !== undefined) {
    if (
      !Array.isArray(entry.observedSilkscreenOrder) ||
      entry.observedSilkscreenOrder.length > 64 ||
      entry.observedSilkscreenOrder.some((s) => typeof s !== 'string' || !s.trim())
    ) {
      return { ok: false, message: 'observedSilkscreenOrder must be an array of non-empty pin label strings (max 64)' };
    }
    extra.observedSilkscreenOrder = entry.observedSilkscreenOrder.map((s) => s.trim());
  }
  if (entry.photoRef !== undefined) {
    if (typeof entry.photoRef !== 'string' || !entry.photoRef.trim() || entry.photoRef.trim().length > 500) {
      return { ok: false, message: 'photoRef must be a non-empty string (<=500 chars)' };
    }
    extra.photoRef = entry.photoRef.trim();
  }
  if (entry.photoSha256 !== undefined) {
    if (typeof entry.photoSha256 !== 'string' || !SHA256_HEX_RE.test(entry.photoSha256.trim())) {
      return { ok: false, message: 'photoSha256 must be a 64-character lowercase hex SHA-256 digest' };
    }
    extra.photoSha256 = entry.photoSha256.trim().toLowerCase();
  }
  if (entry.matchesCatalog !== undefined) {
    if (typeof entry.matchesCatalog !== 'boolean') {
      return { ok: false, message: 'matchesCatalog must be a boolean' };
    }
    extra.matchesCatalog = entry.matchesCatalog;
  }
  return { ok: true, extra };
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
      return { ok: false, message: '--pins-json must be a JSON array of {ref, actualPinStyle, skuId?, note?, observedSilkscreenOrder?, photoRef?, photoSha256?, matchesCatalog?}' };
    }
    for (const entry of parsedJson) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, message: 'invalid --pins-json entry: must be an object' };
      }
      const { observedSilkscreenOrder, photoRef, photoSha256, matchesCatalog, ...coreEntry } = entry;
      const checked = ConfirmedModulePinOrientationSchema.safeParse(coreEntry);
      if (!checked.success) {
        return { ok: false, message: `invalid --pins-json entry: ${checked.error.issues[0]?.message ?? 'invalid schema'}` };
      }
      const ext = parsePinExtendedFields({ observedSilkscreenOrder, photoRef, photoSha256, matchesCatalog });
      if (!ext.ok) return { ok: false, message: `invalid --pins-json entry for ${checked.data.ref}: ${ext.message}` };
      if (seen.has(checked.data.ref)) {
        return { ok: false, message: `duplicate pin orientation for module "${checked.data.ref}"` };
      }
      seen.add(checked.data.ref);
      list.push({ ...checked.data, ...ext.extra });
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
  const offlineBanner = mode === 'offline' ? ' [OFFLINE-ONLY: diagnostic, NOT authoritative for final delivery]' : '';
  const header = `delivery gate (${mode} / ${via})${offlineBanner}: ${report.verdict} — ${report.summary.passed}/${report.summary.total} passed (fingerprint ${report.deliveryFingerprint})`;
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
