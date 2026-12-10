/**
 * [INPUT]: 依赖 node:crypto、node:fs/promises 与 node:path，供 project/delivery-cli-helpers 与 project/delivery-prepare-offline 共用。
 * [OUTPUT]: 对外提供 SYNTHETIC_PART_IMAGE_ERROR_CODE、PHYSICAL_PART_PHOTO_TARGET_KEYS、isSyntheticPartImageRef、
 *           isSyntheticPartImageUrl、matchSyntheticLocalImage、collectSyntheticPartImageBlacklist、collectSyntheticPartImageHashes：
 *           对程序/AI 合成部件图提供双保险封堵（第一重：归约路径/文件名/URL 规则；第二重：项目 选型 快照 visual_assets.*.sha256 与 选型 目录下 assets/virtual.* 磁盘实算哈希黑名单，防改名拷贝绕过）。
 * [POS]: project 的第一性原理零信任实物图守卫叶子（CLI-070），与桌面端 shared 契约同构，防止元件库程序合成示意图冒充实物照循环自证。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve } from 'node:path';

export const SYNTHETIC_PART_IMAGE_ERROR_CODE = 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN';

export const PHYSICAL_PART_PHOTO_TARGET_KEYS = Object.freeze([
  'checklist:pin-orientation',
  'web-geometry',
  'unverified-pads',
]);

const HTTP_URL_RE = /^https?:\/\//iu;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const MAX_JSON_FILE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_WALK_DEPTH = 5;
const MAX_JSON_DEPTH = 8;

const SYNTHETIC_ASSET_KEYS = new Set([
  'virtual',
  'synthetic',
  'placeholder',
  'generated',
  'generated_preview',
  'generated-preview',
  'rendered',
  'rendered_part',
  'rendered-part',
  'diagram_only',
  'diagram-only',
  'virtual_preview',
  'virtual-preview',
]);

const SYNTHETIC_ASSET_SOURCES = new Set([
  'virtual',
  'synthetic',
  'placeholder',
  'generated',
  'generated-preview',
  'generated_preview',
  'ai-generated',
  'ai_generated',
  'apiyi',
  'wokwi',
  'rendered-part',
  'rendered_part',
  'diagram-only',
  'diagram_only',
]);

const ASSETS_VIRTUAL_PATH_RE = /(?:^|\/)assets\/virtual\.[^/]+$/u;
const VIRTUAL_BASENAME_RE = /^virtual\.(?:png|jpe?g|webp|gif|bmp|svg)$/u;
const SYNTHETIC_BASENAME_PREFIX_RE = /^(?:placeholder|generated[-_]?preview|virtual[-_]?preview|synthetic|rendered[-_]?part|diagram[-_]?only)(?:[-_.\s]|$)/u;

function normalizeSha256(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/^sha256:/u, '');
  return SHA256_HEX_RE.test(cleaned) ? cleaned : null;
}

function parseSafeHttpUrl(rawRef) {
  const s = String(rawRef ?? '').trim();
  if (!HTTP_URL_RE.test(s)) return null;
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

function safeDecodePercent(raw) {
  let current = raw;
  for (let i = 0; i < 2; i += 1) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

function normalizeCandidatePath(rawPath) {
  const slash = String(rawPath ?? '').replaceAll('\\', '/').trim();
  if (!slash) return '';
  const stripped = slash.split(/[?#]/u, 1)[0];
  return posix.normalize(stripped).replace(/^(\.\/)+/u, '').replace(/^\/+/u, '').toLowerCase();
}

function matchesSyntheticNormalizedPath(normLower) {
  if (!normLower) return false;
  if (ASSETS_VIRTUAL_PATH_RE.test(normLower)) return true;
  const fileName = posix.basename(normLower);
  if (!fileName) return false;
  if (VIRTUAL_BASENAME_RE.test(fileName)) return true;
  if (SYNTHETIC_BASENAME_PREFIX_RE.test(fileName)) return true;
  return false;
}

/**
 * 第一重守卫：检测本地路径或远程 URL 是否指向程序/AI 合成部件图、占位图或渲染示意图。
 * 经 posix.normalize 路径归约与 URL 百分号解码，防御 `assets/../assets/VIRTUAL.PNG`、`%76irtual.png` 等变形绕过。
 */
export function isSyntheticPartImageRef(rawRef) {
  const s = String(rawRef ?? '').trim();
  if (!s) return false;
  if (HTTP_URL_RE.test(s)) {
    const parsed = parseSafeHttpUrl(s);
    if (!parsed) return false;
    const rawPathNorm = normalizeCandidatePath(parsed.pathname);
    if (matchesSyntheticNormalizedPath(rawPathNorm)) return true;
    const decodedNorm = normalizeCandidatePath(safeDecodePercent(parsed.pathname));
    if (matchesSyntheticNormalizedPath(decodedNorm)) return true;
    return false;
  }
  const norm = normalizeCandidatePath(s);
  if (matchesSyntheticNormalizedPath(norm)) return true;
  return false;
}

function isSyntheticSourceTag(value) {
  if (typeof value !== 'string') return false;
  const low = value.trim().toLowerCase();
  if (!low) return false;
  if (SYNTHETIC_ASSET_SOURCES.has(low)) return true;
  return /(?:^|[-_:/\s])(?:virtual|synthetic|placeholder|generated[-_]?preview|rendered[-_]?part|apiyi)(?:$|[-_:/\s])/u.test(low);
}

function isSyntheticAssetDescriptor(keyName, node) {
  const keyLow = typeof keyName === 'string' ? keyName.trim().toLowerCase() : '';
  if (keyLow && SYNTHETIC_ASSET_KEYS.has(keyLow)) return true;
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  for (const field of ['source', 'kind', 'type', 'origin', 'generator', 'role']) {
    if (isSyntheticSourceTag(node[field])) return true;
  }
  if (node.synthetic === true || node.is_synthetic === true || node.isSynthetic === true) return true;
  if (node.virtual === true || node.is_virtual === true || node.isVirtual === true) return true;
  return false;
}

function tryParseJsonString(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

const SYNTHETIC_PATH_KEYS = new Set(['path', 'paths', 'relpath', 'rel_path', 'file', 'files', 'local_path', 'localpath']);
const SYNTHETIC_HASH_KEYS = new Set(['sha256', 'sha_256', 'hash', 'hashes', 'digest', 'digests']);

function collectSyntheticEntryFields(node, jsonDirRel, out, depth = 0, parentKey = '') {
  if (!node || depth > MAX_JSON_DEPTH) return;
  if (typeof node === 'string') {
    const parsed = tryParseJsonString(node);
    if (parsed) {
      collectSyntheticEntryFields(parsed, jsonDirRel, out, depth + 1, parentKey);
      return;
    }
    const safeUrl = parseSafeHttpUrl(node);
    if (safeUrl) {
      out.urls.add(safeUrl.href);
      return;
    }
    const sha = normalizeSha256(node);
    if (sha) {
      out.hashes.add(sha);
      return;
    }
    const pkLow = parentKey.toLowerCase();
    if (node.trim() && (SYNTHETIC_PATH_KEYS.has(pkLow) || !pkLow)) {
      out.candidatePaths.push({ baseDirRel: jsonDirRel, rawPath: node.trim() });
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectSyntheticEntryFields(item, jsonDirRel, out, depth + 1, parentKey);
    }
    return;
  }
  if (typeof node !== 'object') return;
  for (const [key, val] of Object.entries(node)) {
    const kLow = key.toLowerCase();
    if (SYNTHETIC_HASH_KEYS.has(kLow)) {
      collectSyntheticEntryFields(val, jsonDirRel, out, depth + 1, kLow);
      continue;
    }
    if (SYNTHETIC_PATH_KEYS.has(kLow)) {
      collectSyntheticEntryFields(val, jsonDirRel, out, depth + 1, kLow);
      continue;
    }
    // Recurse into any nested URL arrays/objects (e.g. urls: [...], variants: {...}) to stay symmetric with extractUrlsFromJsonValue
    collectSyntheticEntryFields(val, jsonDirRel, out, depth + 1, kLow);
  }
}

const ASSET_CONTAINER_KEYS = new Set([
  'visual_assets',
  'visualassets',
  'image_assets',
  'imageassets',
  'media',
  'previews',
  'images',
]);

function looksLikePartRootObject(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      ('part_id' in obj || 'pin_groups' in obj || 'power_profile' in obj || 'footprint' in obj || 'parts' in obj),
  );
}

function extractSyntheticMetaFromJson(node, jsonDirRel, out, depth = 0, insideAssetContainer = false) {
  if (!node || depth > MAX_JSON_DEPTH) return;
  if (typeof node === 'string') {
    const parsed = tryParseJsonString(node);
    if (parsed) extractSyntheticMetaFromJson(parsed, jsonDirRel, out, depth + 1, insideAssetContainer);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      if (insideAssetContainer && !looksLikePartRootObject(item) && isSyntheticAssetDescriptor('', item)) {
        collectSyntheticEntryFields(item, jsonDirRel, out);
      }
      extractSyntheticMetaFromJson(item, jsonDirRel, out, depth + 1, insideAssetContainer);
    }
    return;
  }
  if (typeof node !== 'object') return;

  for (const [key, value] of Object.entries(node)) {
    const keyLow = key.toLowerCase();
    if (ASSET_CONTAINER_KEYS.has(keyLow)) {
      const target = typeof value === 'string' ? tryParseJsonString(value) : value;
      if (target && typeof target === 'object') {
        extractSyntheticMetaFromJson(target, jsonDirRel, out, depth + 1, true);
      }
      continue;
    }
    if (insideAssetContainer && !looksLikePartRootObject(value) && isSyntheticAssetDescriptor(key, value)) {
      collectSyntheticEntryFields(value, jsonDirRel, out);
    }
    extractSyntheticMetaFromJson(value, jsonDirRel, out, depth + 1, insideAssetContainer);
  }
}

async function resolveSafeRegularFile(root, realRoot, rawRel) {
  const clean = String(rawRel ?? '').replaceAll('\\', '/').trim();
  if (!clean || HTTP_URL_RE.test(clean)) return null;
  const full = resolve(root, clean);
  const rel = relative(root, full);
  if (!rel || isAbsolute(rel) || rel.startsWith('..')) return null;
  let lst;
  try {
    lst = await lstat(full);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > MAX_IMAGE_FILE_BYTES) return null;
  const realFull = await realpath(full).catch(() => null);
  if (!realFull) return null;
  const realRel = relative(realRoot, realFull);
  if (!realRel || isAbsolute(realRel) || realRel.startsWith('..')) return null;
  return { full: realFull, rel: realRel.replaceAll('\\', '/').toLowerCase() };
}

async function hashSafeRegularFile(root, realRoot, rawRel) {
  const safe = await resolveSafeRegularFile(root, realRoot, rawRel);
  if (!safe) return null;
  try {
    const bytes = await readFile(safe.full);
    if (bytes.byteLength <= 0 || bytes.byteLength > MAX_IMAGE_FILE_BYTES) return null;
    return {
      rel: safe.rel,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch {
    return null;
  }
}

/**
 * 第二重守卫：收集项目内全部程序/AI 合成部件图的 SHA-256 黑名单、合成图 URL 黑名单与已知合成图相对路径。
 * 覆盖来源：
 *  1) `选型/**\/*.json`（含 `part.json`、`sku.json`、`skus/*.json`）及 `docs/01-selection.json` 中声明的
 *     `visual_assets.virtual.sha256`、`visual_assets.<synthetic>.sha256` / `url` / `path`；
 *  2) 磁盘上位于 `选型/` 下且匹配 `isSyntheticPartImageRef`（如 `选型/**\/assets/virtual.*`）的真实文件实算 SHA-256；
 *  3) `visual_assets` 合成条目通过 `path` 指向的项目内普通文件实算 SHA-256（防御 JSON 缺 `sha256` 但存在合成图改名拷贝）。
 */
export async function collectSyntheticPartImageBlacklist(root) {
  const hashes = new Set();
  const urls = new Set();
  const relPaths = new Set();
  const candidatePaths = [];
  const realRoot = await realpath(root).catch(() => resolve(root));

  const scanJsonFile = async (absPath, relDirPosix) => {
    let lst;
    try {
      lst = await lstat(absPath);
    } catch {
      return;
    }
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > MAX_JSON_FILE_BYTES) return;
    try {
      const parsed = JSON.parse((await readFile(absPath, 'utf8')).replace(/^\uFEFF/u, ''));
      extractSyntheticMetaFromJson(parsed, relDirPosix, { hashes, urls, candidatePaths });
    } catch {
      /* ignore unreadable json */
    }
  };

  await scanJsonFile(resolve(root, 'docs', '01-selection.json'), 'docs');
  await scanJsonFile(resolve(root, 'board', 'board.json'), 'board');

  const walkSelection = async (dirAbs, relDirPosix, depth = 0) => {
    if (depth > MAX_WALK_DEPTH) return;
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = resolve(dirAbs, ent.name);
      const rel = relDirPosix ? `${relDirPosix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walkSelection(full, rel, depth + 1);
      } else if (ent.isFile()) {
        const lowerName = ent.name.toLowerCase();
        if (lowerName.endsWith('.json')) {
          await scanJsonFile(full, relDirPosix);
        } else if (isSyntheticPartImageRef(rel)) {
          relPaths.add(normalizeCandidatePath(rel));
          const hashed = await hashSafeRegularFile(root, realRoot, rel);
          if (hashed) {
            hashes.add(hashed.sha256);
            relPaths.add(hashed.rel);
          }
        }
      }
    }
  };

  await walkSelection(resolve(root, '选型'), '选型', 0);

  for (const cand of candidatePaths) {
    const rawPosix = cand.rawPath.replaceAll('\\', '/').replace(/^(\.\/)+/u, '');
    const attempts = [];
    if (cand.baseDirRel && !rawPosix.startsWith('选型/') && !rawPosix.startsWith('docs/')) {
      attempts.push(posix.normalize(`${cand.baseDirRel}/${rawPosix}`));
    }
    attempts.push(posix.normalize(rawPosix));
    for (const relAttempt of attempts) {
      if (!relAttempt || relAttempt.startsWith('..')) continue;
      relPaths.add(relAttempt.toLowerCase());
      const hashed = await hashSafeRegularFile(root, realRoot, relAttempt);
      if (hashed) {
        hashes.add(hashed.sha256);
        relPaths.add(hashed.rel);
        break;
      }
    }
  }

  return { hashes, urls, relPaths };
}

/**
 * 便捷封装：仅返回项目内全部程序/AI 合成部件图 SHA-256 集合（64 位小写十六进制）。
 */
export async function collectSyntheticPartImageHashes(root) {
  const { hashes } = await collectSyntheticPartImageBlacklist(root);
  return hashes;
}

/**
 * 检查本地路径与实算 SHA-256 是否命中双保险合成图守卫（路径规则 / 快照声明路径 / 磁盘与快照 SHA-256 黑名单）。
 */
export function matchSyntheticLocalImage({ rawRef, normalizedRel, sha256, blacklist }) {
  if (rawRef && isSyntheticPartImageRef(rawRef)) {
    return { synthetic: true, reason: 'synthetic_path' };
  }
  if (normalizedRel && isSyntheticPartImageRef(normalizedRel)) {
    return { synthetic: true, reason: 'synthetic_path' };
  }
  const normKey = normalizedRel ? normalizeCandidatePath(normalizedRel) : '';
  if (normKey && blacklist?.relPaths?.has(normKey)) {
    return { synthetic: true, reason: 'snapshot_synthetic_path' };
  }
  const sha = normalizeSha256(sha256);
  if (sha && blacklist?.hashes?.has(sha)) {
    return { synthetic: true, reason: 'synthetic_sha256_blacklist' };
  }
  return { synthetic: false, reason: null };
}

/**
 * 同步检查某条 URL 是否为合成图 URL（路径规则命中或命中项目快照中的合成图 URL 黑名单）。
 */
export function isSyntheticPartImageUrl(safeUrl, blacklist) {
  if (!safeUrl) return false;
  if (isSyntheticPartImageRef(safeUrl)) return true;
  if (blacklist?.urls?.has(safeUrl)) return true;
  return false;
}
