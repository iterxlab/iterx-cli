/**
 * [INPUT]: 依赖 node:fs/promises、node:path、project/catalog-snapshots 的 readProjectComponentSnapshots、project/delivery-offline 的 evaluateDeliveryChecklistOffline/readJsonTracked/readOptionalJson、project/delivery-board-offline 的 loadBoardDualTrackContext，以及 generated/cli-core.generated.js 的双轨目标与准备回执 Schema（DELIVERY_CHECKLIST_ITEM_IDS、ProjectPrepareDeliveryVerificationResSchema、deliveryVerificationTargetKey）。
 * [OUTPUT]: 对外提供 ALL_VERIFICATION_TARGETS、collectDeliveryEvidenceAssets、mergeAvailableAssets、buildLocalFilesIndex、prepareDeliveryVerificationOffline、prepareAllDeliveryVerificationsOffline、buildPrepareSingleData、buildPrepareAllData：离线构造与桌面 `project:prepare-delivery-verification` 同源的审查上下文（fingerprint、canVerify、findings、pinOrientationAudit、boardContext、availableAssets 与本机可读文件绝对路径）。
 * [POS]: project 的最终交付 AI 审查准备叶子，供 commands/deliver.mjs 的 `iterx deliver ai-prepare` 在在线与离线/批量 `--all` 模式下消费，确保 CLI 侧 AI 能先看图、读文档、查来源后再调用 `iterx deliver ai-verify`。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { readProjectComponentSnapshots } from './catalog-snapshots.mjs';
import { loadBoardDualTrackContext } from './delivery-board-offline.mjs';
import { allEvidencePolicies, evidencePolicyForTarget } from './delivery-cli-helpers.mjs';
import {
  collectSyntheticPartImageBlacklist,
  isSyntheticPartImageRef,
  isSyntheticPartImageUrl,
  matchSyntheticLocalImage,
} from './delivery-synthetic-image-guard.mjs';
import {
  evaluateDeliveryChecklistOffline,
  normalizeCatalogSnapshotPart,
  readJsonTracked,
  readOptionalJson,
} from './delivery-offline.mjs';
import {
  DELIVERY_CHECKLIST_ITEM_IDS,
  ProjectPrepareDeliveryVerificationResSchema,
  deliveryVerificationTargetKey,
} from '../generated/cli-core.generated.js';

const EMPTY_FINGERPRINT = 'fnv1a64:0000000000000000';
const MAX_SCANNED_FILES = 256;
const MAX_AVAILABLE_ASSETS = 256;
const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_DOC_FILE_BYTES = 512 * 1024;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
const DOC_EXTS = new Set(['.md', '.txt', '.json', '.csv', '.svg', '.pdf', '.ino', '.yaml', '.yml']);

const CORE_PROJECT_DOC_PATHS = [
  'docs/00-requirement.md',
  'docs/01-selection.json',
  'board/netlist.json',
  'board/design-report.md',
  'board/wiring-harness.md',
  'design/mounting.json',
  'design/mechanical-relations.json',
  'design/enclosure-intent.json',
  'design/structure/assembly.json',
  'design/constraints.json',
  'design/community-preview.json',
  'src/main.ino',
  'README.md',
];

const VERIFICATION_RECEIPT_PATHS = [
  '.iterx/verification/firmware.json',
  '.iterx/verification/simulation.json',
  '.iterx/verification/board.json',
  '.iterx/verification/assembly.json',
];

export const ALL_VERIFICATION_TARGETS = [
  ...DELIVERY_CHECKLIST_ITEM_IDS.map((itemId) => ({ group: 'checklist', itemId })),
  { group: 'web-geometry' },
  { group: 'unverified-pads' },
  { group: 'network-design-risk' },
];

function toPosixRelative(root, fullPath) {
  return relative(root, fullPath).replaceAll('\\', '/');
}

function clampTitle(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  return s.length > 200 ? `${s.slice(0, 197)}...` : s;
}

async function scanDirectoryFiles(root, subDir, maxDepth, out) {
  if (out.length >= MAX_SCANNED_FILES || maxDepth < 0) return;
  const dirPath = join(root, subDir);
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en-US'));
  for (const entry of entries) {
    if (out.length >= MAX_SCANNED_FILES) break;
    if (entry.name.startsWith('.')) continue;
    const rel = subDir ? `${subDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await scanDirectoryFiles(root, rel, maxDepth - 1, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

function extractUrlStrings(record) {
  const imageUrls = [];
  const webUrls = [];
  const pushUrl = (target, candidate) => {
    if (typeof candidate !== 'string') return;
    const trimmed = candidate.trim();
    if (/^https?:\/\//iu.test(trimmed) && !target.includes(trimmed)) {
      target.push(trimmed);
    }
  };
  for (const key of ['image', 'image_url', 'imageUrl', 'thumbnail', 'thumbnail_url']) {
    pushUrl(imageUrls, record[key]);
  }
  if (Array.isArray(record.images)) {
    for (const item of record.images) {
      if (typeof item === 'string') pushUrl(imageUrls, item);
      else if (item && typeof item === 'object') pushUrl(imageUrls, item.url ?? item.src);
    }
  }
  if (Array.isArray(record.taobao_image_urls)) {
    for (const item of record.taobao_image_urls) {
      if (typeof item === 'string') pushUrl(imageUrls, item);
      else if (item && typeof item === 'object') pushUrl(imageUrls, item.url ?? item.src);
    }
  }
  if (Array.isArray(record.purchase_urls)) {
    for (const item of record.purchase_urls) {
      if (typeof item === 'string') pushUrl(webUrls, item);
      else if (item && typeof item === 'object') pushUrl(webUrls, item.url);
    }
  }
  if (Array.isArray(record.datasheet_urls)) {
    for (const item of record.datasheet_urls) {
      if (typeof item === 'string') pushUrl(webUrls, item);
      else if (item && typeof item === 'object') pushUrl(webUrls, item.url);
    }
  }
  return { imageUrls, webUrls };
}

/** 采集项目内可供 AI 审阅的本地图片、工程文档、验证回执、SKU 实物图与购买/规格书链接（上限 128 条）。 */
export async function collectDeliveryEvidenceAssets(root, extraWebUrls = []) {
  const assets = [];
  const seenRefs = new Set();

  const pushAsset = (asset) => {
    if (assets.length >= MAX_AVAILABLE_ASSETS || !asset?.ref || seenRefs.has(asset.ref)) return;
    seenRefs.add(asset.ref);
    assets.push({
      kind: asset.kind,
      ref: asset.ref,
      ...(asset.title ? { title: clampTitle(asset.title) } : {}),
      ...(asset.sourcePath ? { sourcePath: asset.sourcePath } : {}),
      ...(asset.url ? { url: asset.url } : {}),
      ...(asset.imageRef ? { imageRef: asset.imageRef } : {}),
    });
  };

  const statCache = new Map();
  const prefetchStats = async (paths) => {
    const todo = [];
    for (const relPath of paths) {
      if (statCache.has(relPath)) continue;
      const ext = extname(relPath).toLowerCase();
      if (!IMAGE_EXTS.has(ext) && !DOC_EXTS.has(ext)) {
        statCache.set(relPath, null);
        continue;
      }
      statCache.set(relPath, undefined);
      todo.push(relPath);
    }
    if (!todo.length) return;
    await Promise.all(todo.map(async (relPath) => {
      statCache.set(relPath, await stat(join(root, relPath)).catch(() => null));
    }));
  };

  const addLocalFile = async (relPath, kindOverride) => {
    if (seenRefs.has(relPath) || assets.length >= MAX_AVAILABLE_ASSETS) return;
    const ext = extname(relPath).toLowerCase();
    const isImage = IMAGE_EXTS.has(ext);
    const isDoc = DOC_EXTS.has(ext);
    if (!isImage && !isDoc) return;
    const st = statCache.has(relPath) ? statCache.get(relPath) : await stat(join(root, relPath)).catch(() => null);
    if (!st || !st.isFile() || st.size <= 0) return;
    if (isImage && st.size > MAX_IMAGE_FILE_BYTES) return;
    if (!isImage && st.size > MAX_DOC_FILE_BYTES) return;
    pushAsset({
      kind: kindOverride ?? (isImage ? 'image' : 'document'),
      ref: relPath,
      title: basename(relPath),
      sourcePath: relPath,
    });
  };

  // 并行预取核心文档/回执 stat、选型快照、合成图黑名单与 7 个素材目录扫描（含 .iterx/verification），非合成真图优先避免被合成图或 JSON 截断
  const scannedFiles = [];
  const [, snapshots, syntheticBlacklist] = await Promise.all([
    prefetchStats([...CORE_PROJECT_DOC_PATHS, ...VERIFICATION_RECEIPT_PATHS]),
    readProjectComponentSnapshots(root).catch(() => []),
    collectSyntheticPartImageBlacklist(root).catch(() => ({ hashes: new Set(), urls: new Set(), relPaths: new Set() })),
    scanDirectoryFiles(root, '选型', 3, scannedFiles),
    scanDirectoryFiles(root, 'board', 2, scannedFiles),
    scanDirectoryFiles(root, 'design', 2, scannedFiles),
    scanDirectoryFiles(root, 'docs', 2, scannedFiles),
    scanDirectoryFiles(root, 'sim', 2, scannedFiles),
    scanDirectoryFiles(root, 'exports', 2, scannedFiles),
    scanDirectoryFiles(root, '.iterx/verification', 2, scannedFiles),
  ]);

  const isKnownSyntheticPath = (relPath) =>
    isSyntheticPartImageRef(relPath) || syntheticBlacklist.relPaths.has(relPath.replaceAll('\\', '/').toLowerCase());

  // 1. 先扫描并优先纳入非合成真实本地图片（实物图/板图/3D 渲染/仿真帧截图），再纳合成图并标注警告，避免配额被 JSON 或合成图占满
  const snapshotRelPaths = snapshots.map((snap) => toPosixRelative(root, snap.path));
  const candidateScanned = scannedFiles
    .filter((relPath) => {
      const ext = extname(relPath).toLowerCase();
      const isMedia = IMAGE_EXTS.has(ext) || ext === '.svg';
      const isPartDoc = relPath.includes('/资料/') && DOC_EXTS.has(ext);
      const isSimPlan = relPath.startsWith('sim/') && (ext === '.json' || ext === '.yaml' || ext === '.yml');
      return isMedia || isPartDoc || isSimPlan;
    })
    .sort((a, b) => {
      const rank = (p) => {
        if (!IMAGE_EXTS.has(extname(p).toLowerCase())) return 2;
        return isKnownSyntheticPath(p) ? 1 : 0;
      };
      const ra = rank(a);
      const rb = rank(b);
      return ra !== rb ? ra - rb : a.localeCompare(b, 'en-US');
    });
  await prefetchStats([...snapshotRelPaths, ...candidateScanned]);

  for (const relPath of candidateScanned) {
    if (!IMAGE_EXTS.has(extname(relPath).toLowerCase())) continue;
    const synthetic = isKnownSyntheticPath(relPath);
    if (!synthetic) {
      await addLocalFile(relPath);
    } else {
      if (seenRefs.has(relPath) || assets.length >= MAX_AVAILABLE_ASSETS) continue;
      const st = statCache.has(relPath) ? statCache.get(relPath) : await stat(join(root, relPath)).catch(() => null);
      if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_FILE_BYTES) continue;
      pushAsset({
        kind: 'image',
        ref: relPath,
        title: `${basename(relPath)} [SYNTHETIC - DO NOT USE AS PHYSICAL PHOTO]`,
        sourcePath: relPath,
      });
    }
  }

  // 2. 核心工程设计文档与验证回执
  for (const relPath of CORE_PROJECT_DOC_PATHS) {
    await addLocalFile(relPath);
  }
  for (const relPath of VERIFICATION_RECEIPT_PATHS) {
    await addLocalFile(relPath, 'tool');
  }

  // 3. 选型/ 元件快照及其 SKU 实物图 / 购买与规格书 URL（先规范化 JSON 字符串字段）
  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i];
    const relPath = snapshotRelPaths[i];
    await addLocalFile(relPath);
    if (!snap.value || typeof snap.value !== 'object' || Array.isArray(snap.value)) continue;
    const obj = normalizeCatalogSnapshotPart(snap.value);
    const displayName =
      typeof obj.display_name === 'string' && obj.display_name.trim()
        ? obj.display_name.trim()
        : typeof obj.name === 'string' && obj.name.trim()
          ? obj.name.trim()
          : basename(relPath);
    const { imageUrls, webUrls } = extractUrlStrings(obj);
    for (const url of imageUrls) {
      if (isSyntheticPartImageUrl(url, syntheticBlacklist)) continue;
      pushAsset({
        kind: 'image',
        ref: url,
        title: `${displayName} 实物图`,
        sourcePath: relPath,
        url,
      });
    }
    for (const url of webUrls) {
      pushAsset({
        kind: 'web',
        ref: url,
        title: `${displayName} 商品/规格链接`,
        sourcePath: relPath,
        url,
      });
    }
  }

  // 4. 其余扫描到的非图片素材文档（资料/仿真计划/SVG）
  for (const relPath of candidateScanned) {
    if (seenRefs.has(relPath)) continue;
    await addLocalFile(relPath);
  }

  // 4. 额外来源 URL（如 B1 网络来源焊盘参考图纸）
  for (const item of extraWebUrls) {
    pushAsset({
      kind: 'web',
      ref: item.url,
      ...(item.title ? { title: item.title } : {}),
      url: item.url,
    });
  }

  return assets;
}

/** 把 availableAssets 中位于本机项目目录下的真实文件投影成带绝对路径、精确 SHA-256、字节大小与合成图标记（synthetic）的清单，方便 CLI AI 审图并在 ai-verify 提交防篡改哈希且避开合成图。 */
export async function buildLocalFilesIndex(root, availableAssets) {
  const candidates = [];
  const seen = new Set();
  for (const asset of availableAssets ?? []) {
    if (!asset?.sourcePath || asset.url) continue;
    if (seen.has(asset.sourcePath)) continue;
    seen.add(asset.sourcePath);
    candidates.push(asset);
  }
  const syntheticBlacklist = await collectSyntheticPartImageBlacklist(root).catch(() => ({
    hashes: new Set(),
    urls: new Set(),
    relPaths: new Set(),
  }));
  const entries = await Promise.all(candidates.map(async (asset) => {
    const full = resolve(root, asset.sourcePath);
    const rel = relative(root, full);
    if (!rel || isAbsolute(rel) || rel.startsWith('..')) return null;
    try {
      const bytes = await readFile(full);
      if (bytes.byteLength <= 0) return null;
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const syntheticMatch =
        asset.kind === 'image'
          ? matchSyntheticLocalImage({
              rawRef: asset.ref,
              normalizedRel: asset.sourcePath,
              sha256,
              blacklist: syntheticBlacklist,
            })
          : { synthetic: false, reason: null };
      return {
        kind: asset.kind,
        ref: asset.ref,
        ...(asset.title ? { title: asset.title } : {}),
        sourcePath: asset.sourcePath,
        absolutePath: join(root, asset.sourcePath),
        sha256,
        sizeBytes: bytes.byteLength,
        synthetic: Boolean(syntheticMatch.synthetic),
        ...(syntheticMatch.synthetic
          ? {
              forbiddenForPhysicalPhotoAudit: true,
              syntheticReason: syntheticMatch.reason,
              warning: 'Synthetic/rendered catalog preview — FORBIDDEN as physical part photo evidence (AI_SYNTHETIC_PART_IMAGE_FORBIDDEN)',
            }
          : {}),
      };
    } catch {
      return null;
    }
  }));
  return entries.filter(Boolean);
}

function mergeExtraWebAssets(baseAssets, extraWebUrls) {
  if (!extraWebUrls.length) return baseAssets;
  const merged = [...baseAssets];
  const seen = new Set(merged.map((a) => a.ref));
  for (const item of extraWebUrls) {
    if (merged.length >= MAX_AVAILABLE_ASSETS || seen.has(item.url)) continue;
    seen.add(item.url);
    merged.push({
      kind: 'web',
      ref: item.url,
      ...(item.title ? { title: clampTitle(item.title) } : {}),
      url: item.url,
    });
  }
  return merged;
}

export function buildPrepareNextStep(prepared) {
  const targetKey = deliveryVerificationTargetKey(prepared.target);
  if (!prepared.canVerify) {
    return `当前目标暂不可通过 AI 验证（${prepared.blockedReason ?? '存在前置硬失败或不需要确认'}）；请先修复设计/自动门禁问题后再重新运行 \`iterx deliver ai-prepare --target ${targetKey} --json\`，不得强行放行。`;
  }
  const pinHint =
    prepared.target.group === 'checklist' && prepared.target.itemId === 'pin-orientation'
      ? '；判 passed 时必须通过 --pin <REF>=<style> 或 --pins-json 覆盖 pinOrientationAudit 中的每一个有针模块'
      : '';
  return `请先按 availableAssets / localFiles 实际审阅非合成（synthetic=false）的本地实物图、板图/3D/仿真截图、规格书文档或联网核对商品链接（严禁提交元件库程序合成图如 assets/virtual.* 或其改名拷贝），再调用 \`iterx deliver ai-verify --target ${targetKey} --verdict <passed|failed> --model <id> --fingerprint ${prepared.fingerprint} --summary "<结论>" --evidence-json '[...]'\`${pinHint}。`;
}

/** 离线生成单个交付目标的 AI 查证准备包（与桌面 project:prepare-delivery-verification 同构）。 */
export async function prepareDeliveryVerificationOffline(root, target, preloaded = null) {
  const baseAssets = preloaded?.baseAssets ?? (await collectDeliveryEvidenceAssets(root));

  if (target.group === 'checklist') {
    const report = preloaded?.report ?? (await evaluateDeliveryChecklistOffline(root));
    const item = report.items.find((candidate) => candidate.id === target.itemId);
    if (!item) {
      throw new Error(`DELIVERY_CHECKLIST_ITEM_NOT_FOUND: ${target.itemId}`);
    }
    // 只有用户能决定的项（如没有外壳要不要交付）AI 提交会被拒，准备阶段就照实说明。
    const blockedReason = item.userOnly
      ? `核对项「${item.title}」只能由用户本人在交付页决定，AI 不能代为确认。请告诉用户：${item.summary}`
      : item.canConfirm
      ? undefined
      : item.status === 'failed'
        ? `核对项「${item.title}」存在自动校验硬失败，禁止直接 AI 放行，请先修复设计问题后再重新检验。`
        : `核对项「${item.title}」当前无需人工或 AI 人工式验证（状态：${item.status}）。`;
    return ProjectPrepareDeliveryVerificationResSchema.parse({
      target,
      fingerprint: report.deliveryFingerprint,
      canVerify: item.canConfirm && !item.userOnly,
      ...(blockedReason ? { blockedReason } : {}),
      title: item.title,
      summary: item.summary,
      findings: item.findings,
      ...(target.itemId === 'pin-orientation' ? { pinOrientationAudit: report.pinOrientationAudit } : {}),
      researchRef: null,
      availableAssets: baseAssets,
      existingHumanConfirmed: item.confirmed,
      ...(item.aiVerification ? { existingAiVerification: item.aiVerification } : {}),
    });
  }

  const boardCtx =
    preloaded?.boardCtx ?? (await loadBoardDualTrackContext(root, readJsonTracked, readOptionalJson));

  if (target.group === 'web-geometry') {
    if (!boardCtx.board || !boardCtx.webState) {
      return ProjectPrepareDeliveryVerificationResSchema.parse({
        target,
        fingerprint: EMPTY_FINGERPRINT,
        canVerify: false,
        blockedReason: '还没有成板（board/board.json），无法验证网络来源焊盘。',
        title: '网络来源焊盘几何核对',
        summary: '项目尚未生成成板。',
        findings: [],
        researchRef: null,
        availableAssets: baseAssets,
        existingHumanConfirmed: false,
      });
    }
    const state = boardCtx.webState;
    const extraWebUrls = state.items.flatMap((item) =>
      item.sources.map((src) => ({
        url: src.url,
        title: `${item.ref} (${item.part}) 焊盘资料来源${src.title ? `：${src.title}` : ''}`,
      })),
    );
    const findings = state.items.map((item) => ({
      severity: 'warn',
      code: 'WEB_GEOMETRY_UNCONFIRMED',
      ref: item.ref,
      message: `${item.ref}（${item.part}）含 ${item.padIds.length} 个网络来源焊盘（${item.padIds.join(', ')}）；来源：${item.sources.map((s) => s.url).join('；')}`,
    }));
    return ProjectPrepareDeliveryVerificationResSchema.parse({
      target,
      fingerprint: state.fingerprint,
      canVerify: state.required,
      ...(!state.required ? { blockedReason: '当前板图没有来自网络资料的焊盘，无需验证。' } : {}),
      title: '网络来源焊盘几何核对',
      summary: state.required
        ? `共 ${state.items.length} 个器件的焊盘来自网络资料，需要核对来源图纸与板图封装尺寸。`
        : '当前板图无网络来源焊盘。',
      findings,
      boardContext: {
        items: state.items,
        stale: Boolean(state.stale),
        verifiedByTrack: state.verifiedByTrack,
      },
      researchRef: null,
      availableAssets: mergeExtraWebAssets(baseAssets, extraWebUrls),
      existingHumanConfirmed: state.humanConfirmed,
      ...(state.aiVerification ? { existingAiVerification: state.aiVerification } : {}),
    });
  }

  if (target.group === 'unverified-pads') {
    if (!boardCtx.board || !boardCtx.padState) {
      return ProjectPrepareDeliveryVerificationResSchema.parse({
        target,
        fingerprint: EMPTY_FINGERPRINT,
        canVerify: false,
        blockedReason: '还没有成板（board/board.json），无法验证未核实焊盘。',
        title: '未核实焊盘（名义/估计几何）核对',
        summary: '项目尚未生成成板。',
        findings: [],
        researchRef: null,
        availableAssets: baseAssets,
        existingHumanConfirmed: false,
      });
    }
    const state = boardCtx.padState;
    const supersededRefs = boardCtx.supersededRefs;
    const findings = [
      ...supersededRefs.map((ref) => ({
        severity: 'error',
        code: 'SUPERSEDED_PAD_PROFILE_UNBYPASSABLE',
        ref,
        message: `${ref} 使用已被取代的旧版内置封装，禁止任何确认绕过；必须重新生成成板以升级到现行版本。`,
      })),
      ...state.items.map((item) => ({
        severity: 'warn',
        code: item.kind === 'nominal' ? 'NOMINAL_PAD_GEOMETRY' : 'ESTIMATED_PAD_GEOMETRY',
        ref: item.ref,
        message: `${item.ref}（${item.part}）存在${item.kind === 'nominal' ? '名义几何' : '估计坐标'}焊盘（待核对焊盘：${item.padIds.join(', ')}）`,
      })),
    ];
    const canVerify = state.required && supersededRefs.length === 0;
    const blockedReason = canVerify
      ? undefined
      : supersededRefs.length > 0
        ? `当前存在 ${supersededRefs.join('、')} 使用已被取代的旧版封装，必须重新生成成板，禁止通过确认绕过。`
        : '当前板图没有需要核对的名义/估计焊盘。';
    return ProjectPrepareDeliveryVerificationResSchema.parse({
      target,
      fingerprint: state.fingerprint,
      canVerify,
      ...(blockedReason ? { blockedReason } : {}),
      title: '未核实焊盘（名义/估计几何）核对',
      summary: state.required
        ? `共 ${state.items.length} 个器件包含名义或估计焊盘，需要对照模块实物图与规格书评估可插焊风险。`
        : '当前板图无名义/估计焊盘。',
      findings,
      boardContext: {
        items: state.items,
        supersededRefs,
        stale: Boolean(state.stale),
        verifiedByTrack: state.verifiedByTrack,
      },
      researchRef: null,
      availableAssets: baseAssets,
      existingHumanConfirmed: state.humanAccepted,
      ...(state.aiVerification ? { existingAiVerification: state.aiVerification } : {}),
    });
  }

  // target.group === 'network-design-risk'
  if (!boardCtx.board || !boardCtx.netlist || !boardCtx.networkStale || !boardCtx.networkRiskState) {
    const message = !boardCtx.board
      ? '还没有成板（board/board.json），无法核对网表变更风险。'
      : '缺少有效网表（board/netlist.json），无法核对网表变更风险。';
    return ProjectPrepareDeliveryVerificationResSchema.parse({
      target,
      fingerprint: EMPTY_FINGERPRINT,
      canVerify: false,
      blockedReason: message,
      title: '网表变更风险核对',
      summary: message,
      findings: [],
      researchRef: null,
      availableAssets: baseAssets,
      existingHumanConfirmed: false,
    });
  }
  const { staleness } = boardCtx.networkStale;
  const state = boardCtx.networkRiskState;
  const netNameById = new Map(boardCtx.netlist.nets.map((net) => [net.id, net.name]));
  const findings = staleness.staleNetworkIds.map((netId) => ({
    severity: 'warn',
    code: 'NETWORK_DESIGN_STALE',
    ref: netNameById.get(netId) ?? netId,
    message: `网络 ${netNameById.get(netId) ?? netId}（${netId}）相对已成板快照已变更；需核对当前 board/netlist.json 与 board/board.json 铜层走线是否仍电气一致或可接受按现状打板。`,
  }));
  return ProjectPrepareDeliveryVerificationResSchema.parse({
    target,
    fingerprint: staleness.currentDigest,
    canVerify: state.required,
    ...(!state.required ? { blockedReason: '当前板图与网表一致，无网表变更风险需要核对。' } : {}),
    title: '网表变更风险核对',
    summary: state.required
      ? `共 ${staleness.staleNetworkIds.length} 条网络在成板后发生变更，需要核对差异后再决定是否按当前板图继续打板。`
      : '当前板图与网表一致。',
    findings,
    boardContext: {
      staleNetworkIds: staleness.staleNetworkIds,
      staleNetworkNames: staleness.staleNetworkIds.map((id) => netNameById.get(id) ?? id),
      snapshotDigest: boardCtx.board.networkDesign?.digest ?? null,
      currentDigest: staleness.currentDigest,
      stale: Boolean(state.stale),
      verifiedByTrack: state.verifiedByTrack,
    },
    researchRef: null,
    availableAssets: baseAssets,
    existingHumanConfirmed: state.humanAcknowledged,
    ...(state.aiVerification ? { existingAiVerification: state.aiVerification } : {}),
  });
}

/** 离线批量准备全部 10 个交付目标（A 组 7 项 + B 组 3 项），共用一次评估与素材扫描。 */
export async function prepareAllDeliveryVerificationsOffline(root) {
  const [report, boardCtx, baseAssets] = await Promise.all([
    evaluateDeliveryChecklistOffline(root),
    loadBoardDualTrackContext(root, readJsonTracked, readOptionalJson),
    collectDeliveryEvidenceAssets(root),
  ]);
  const preloaded = { report, boardCtx, baseAssets };
  return Promise.all(ALL_VERIFICATION_TARGETS.map((target) => prepareDeliveryVerificationOffline(root, target, preloaded)));
}

/** 合并主素材清单与补充素材清单，按 ref 去重并保留先到项（如桌面回执的 imageRef），上限 128 条。 */
export function mergeAvailableAssets(primary = [], secondary = []) {
  const merged = [];
  const seen = new Set();
  for (const list of [primary, secondary]) {
    for (const item of list ?? []) {
      if (merged.length >= MAX_AVAILABLE_ASSETS || !item?.ref || seen.has(item.ref)) continue;
      seen.add(item.ref);
      merged.push(item);
    }
  }
  return merged;
}

export async function buildPrepareSingleData({ root, via, prepared, localExtraAssets = [] }) {
  const mode = via === 'local-offline' ? 'offline' : 'online';
  const targetKey = deliveryVerificationTargetKey(prepared.target);
  const availableAssets = mergeAvailableAssets(prepared.availableAssets, localExtraAssets);
  const enriched = { ...prepared, availableAssets };
  const localFiles = await buildLocalFilesIndex(root, availableAssets);
  const evidencePolicy = evidencePolicyForTarget(targetKey);
  return {
    mode,
    via,
    offlineOnly: mode === 'offline',
    projectRoot: root,
    targetKey,
    ...enriched,
    evidencePolicy,
    localFiles,
    next: buildPrepareNextStep(enriched),
    text: formatPrepareText(enriched, via),
  };
}

export async function buildPrepareAllData({ root, via, preparedList, localExtraAssets = [] }) {
  const mode = via === 'local-offline' ? 'offline' : 'online';
  let sharedAssets = [];
  for (const item of preparedList) {
    sharedAssets = mergeAvailableAssets(sharedAssets, item.availableAssets);
  }
  sharedAssets = mergeAvailableAssets(sharedAssets, localExtraAssets);
  const localFiles = await buildLocalFilesIndex(root, sharedAssets);
  const items = preparedList.map((prepared) => {
    const { availableAssets, ...rest } = prepared;
    const targetKey = deliveryVerificationTargetKey(prepared.target);
    return {
      targetKey,
      ...rest,
      evidencePolicy: evidencePolicyForTarget(targetKey),
      assetCount: availableAssets.length,
      next: buildPrepareNextStep(prepared),
    };
  });
  const evidencePolicies = allEvidencePolicies(items.map((item) => item.targetKey));
  const pendingTargets = items
    .filter((item) => item.canVerify && !item.existingHumanConfirmed && item.existingAiVerification?.verdict !== 'passed')
    .map((item) => item.targetKey);
  const blockedTargets = items
    .filter((item) => !item.canVerify && item.findings.some((f) => f.severity === 'error'))
    .map((item) => item.targetKey);
  return {
    mode,
    via,
    offlineOnly: mode === 'offline',
    projectRoot: root,
    all: true,
    items,
    evidencePolicies,
    pendingTargets,
    blockedTargets,
    availableAssets: sharedAssets,
    localFiles,
    text: formatPrepareAllText(preparedList, sharedAssets, via),
  };
}

export function formatPrepareText(prepared, via) {
  const mode = via === 'local-offline' ? 'offline' : 'online';
  const key = deliveryVerificationTargetKey(prepared.target);
  const status = prepared.canVerify ? 'READY_FOR_AI_REVIEW' : 'NOT_VERIFIABLE';
  const lines = [
    `delivery ai-prepare (${mode} / ${via}): ${key} [${status}] (fingerprint ${prepared.fingerprint})`,
    `  title: ${prepared.title}`,
    `  summary: ${prepared.summary}`,
  ];
  if (prepared.blockedReason) lines.push(`  blocked: ${prepared.blockedReason}`);
  if (prepared.findings.length) {
    lines.push(`  findings (${prepared.findings.length}):`);
    for (const f of prepared.findings) {
      lines.push(`    - [${f.severity}] ${f.code}${f.ref ? ` (${f.ref})` : ''}: ${f.message}`);
    }
  }
  if (prepared.pinOrientationAudit?.length) {
    lines.push(`  pinOrientationAudit (${prepared.pinOrientationAudit.length} module(s)):`);
    for (const p of prepared.pinOrientationAudit) {
      lines.push(`    - ${p.ref} (${p.partName}${p.skuId ? ` / ${p.skuId}` : ''}): factoryClue=${p.factoryClue ?? 'none'} confirmed=${p.confirmedStyle ?? 'none'}`);
    }
  }
  lines.push(`  availableAssets: ${prepared.availableAssets.length} item(s)${prepared.researchRef ? ` (researchRef ${prepared.researchRef})` : ''}`);
  return lines.join('\n');
}

export function formatPrepareAllText(items, availableAssets, via) {
  const mode = via === 'local-offline' ? 'offline' : 'online';
  const actionable = items.filter((item) => item.canVerify && !item.existingHumanConfirmed && item.existingAiVerification?.verdict !== 'passed');
  const lines = [
    `delivery ai-prepare --all (${mode} / ${via}): ${items.length} target(s), ${actionable.length} awaiting AI/human verification, ${availableAssets.length} shared asset(s)`,
  ];
  for (const item of items) {
    const key = deliveryVerificationTargetKey(item.target);
    const verified = item.existingHumanConfirmed
      ? 'human:confirmed'
      : item.existingAiVerification
        ? `ai:${item.existingAiVerification.verdict}`
        : 'unverified';
    const tag = item.canVerify ? 'VERIFY' : 'SKIP/BLOCKED';
    lines.push(`  [${tag}] ${key} (${verified}, fp=${item.fingerprint}): ${item.summary}`);
  }
  return lines.join('\n');
}
