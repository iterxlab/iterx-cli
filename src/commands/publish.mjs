/**
 * [INPUT]: 依赖 community/snapshot 的项目快照、community/client 的社区 API 与失败信封、community/local 的作品记录、图片读取、Markdown 内嵌图扫描去重与附件清单、
 *   project/scaffold 的起步模板占位文案表与项目摘要（防 CLI-065-1 点灯文案泄露）、toolchain/project 的回执新鲜度、core/config 的令牌、node:crypto 的 SHA-256 与 node:fs 的 openAsBlob（附件边读边传）。
 * [OUTPUT]: 对外提供 publish 命令：把已验证的项目发布为社区作品（首发建作品并支持 --cover/--images 与正文相对路径图片自动上传重写，之后每次追加一个不可变版本：工程快照 + 至多 9 个 --attach 附件；参数误传 --version 时明确引导 --label；未传 --notes 且 manifest.description 命中已知起步模板占位文案时告警并改用项目名称摘要；存在三维装配但缺失 `design/community-preview.json` 时发 `COMMUNITY_PREVIEW_MISSING` 提醒以防丢失社区 3D 展览预览；未提审草稿仅在快照、附件与版本信息一致时续提；若旧版社区服务端在 create version 以 HTTP 400 拒收 `body/manifest` 扩展字段则自动降级为基础 4 字段重试并发出 `COMMUNITY_MANIFEST_LEGACY_FALLBACK` 告警；失败信封仅在已记录 workId 时提示保留作品编号）。
 * [POS]: commands 的社区出口；作品 id 记在 <root>/.iterx/community.json（隐藏目录，不进快照），projectId 谱系即 iterx.json id；
 *   新作品按 docs/community-source.json 标注复刻来源 sourceVersionId（与桌面端同规则，来源不可访问则告警不标注）；
 *   已提交作品的标题/正文/标签/封面/图库由兄弟命令 work edit 修改，本命令只追加版本；
 *   版本请求只用 files:[工程快照, ...附件]（需要支持 files 的社区服务端，旧服务端只认 assetId）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { resolve } from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import { resolveToken } from '../core/config.mjs';
import { parseCmdArgs } from '../toolchain/common.mjs';
import { readManifest, resolveProjectRoot, receiptSourceState } from '../toolchain/project.mjs';
import { readProjectFile } from '../project/load.mjs';
import { readProjectSnapshot, SNAPSHOT_FILENAME } from '../community/snapshot.mjs';
import { communityBase, communityWebUrl, createClient, CommunityError, step, enrichInvalidCategory, communityFailure } from '../community/client.mjs';
import { readRecord, recordedWorkId, rememberWork, MAX_GALLERY_IMAGES, readImage, scanMarkdownInlineImages, createImageUploader, readAttachments } from '../community/local.mjs';
import { projectVerificationSummary, projectWorkHighlights, stableJsonEqual, validateShowcaseTheme } from '../community/manifest-projection.mjs';

export const command = {
  name: 'publish',
  summary: 'Publish the verified project to the IterxAI community (first run creates the work, later runs add a version)',
  usage: 'iterx publish --category <name> [--title <t>] [--body README.md] [--tags a,b] [--theme editorial|blueprint|gallery|studio] [--cover cover.png] [--images a.png,b.jpg] [--attach <file>]... [--label <ver>] [--notes <text>] [--license CC-BY-4.0] [--dry-run] [--json]',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPTIONS = {
  title: { type: 'string' }, body: { type: 'string', default: 'README.md' }, category: { type: 'string' }, tags: { type: 'string' },
  theme: { type: 'string' }, cover: { type: 'string' }, images: { type: 'string' }, label: { type: 'string' }, notes: { type: 'string' }, license: { type: 'string', default: 'CC-BY-4.0' },
  attach: { type: 'string', multiple: true }, 'dry-run': { type: 'boolean' },
};
const ATTACHMENT_TYPE = 'application/octet-stream';
const imageEntry = ({ path, filename, bytes, sha256 }) => ({ path, filename, bytes: bytes.byteLength, sha256 });

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, OPTIONS, command);
  if (a.error) {
    const usedVersionFlag = ctx.argv.some((arg) => arg === '--version' || arg === '-v' || arg.startsWith('--version='));
    const fix = usedVersionFlag
      ? `use --label <ver> to set the published version label (not --version): ${command.usage}`
      : command.usage;
    return fail('USAGE', a.error.error.message, { fix, exit: EXIT.USAGE });
  }
  const plan = await planPublish(ctx, a.values);
  if (plan.error) return plan.error;
  const base = communityBase(ctx.env);
  if (!base) return fail('COMMUNITY_UNKNOWN', 'no community API is known for this ITERX_API_BASE', { fix: 'set ITERX_COMMUNITY_API_BASE=<community api origin>', exit: EXIT.USAGE });
  const summary = {
    root: plan.root, community: base.api, title: plan.work.title, category: plan.work.category, tags: plan.work.tags, label: plan.label,
    theme: plan.version.manifest.showcaseTheme ?? null, manifest: plan.version.manifest,
    files: plan.snapshot.files.length, bytes: plan.snapshot.bytes, sourceVersionId: plan.snapshot.sourceVersionId,
    attachments: plan.attachments, images: (plan.images ?? []).map(imageEntry), inlineImages: plan.inline.inlineImages.map(imageEntry),
  };
  const attached = plan.attachments.length ? ` + ${plan.attachments.length} attachment(s): ${plan.attachments.map((f) => f.filename).join(', ')}` : '';
  if (a.values['dry-run']) return ok({ ...summary, dryRun: true, text: `would publish ${summary.title} ${plan.label} (${summary.files} files, ${summary.bytes} B${attached}) to ${base.api}` }, plan.warnings);
  const record = await readRecord(plan.root);
  const client = createClient(base, resolveToken(ctx.env).token, { env: ctx.env });
  try {
    const remember = (workId) => rememberWork(plan.root, base.api, workId);
    const out = await publish(client, plan, recordedWorkId(record, base.api), remember);
    const url = communityWebUrl(base, out.work.id);
    const from = out.source ? `, forked from ${out.source.title} ${out.source.label}` : '';
    const effectiveManifest = out.effectiveManifest ?? summary.manifest;
    return ok({ ...summary, manifest: effectiveManifest, theme: effectiveManifest?.showcaseTheme ?? null, workId: out.work.id, versionId: out.version.id, state: out.work.state, created: out.created, source: out.source, url, text: `${out.created ? 'published' : 'added version'} ${plan.label} → ${url} (${out.work.state}${from})` }, [...plan.warnings, ...out.warnings]);
  } catch (e) {
    if (!(e instanceof CommunityError)) throw e;
    await enrichInvalidCategory(client, e, plan.work.category, 'work');
    const keptWorkId = Boolean(recordedWorkId(await readRecord(plan.root), base.api));
    const retryCmd = keptWorkId ? 'iterx publish (the work id is kept)' : 'iterx publish';
    const fieldFix = keptWorkId
      ? 'fix the reported field, then retry iterx publish (completed steps are not repeated: the work id is kept)'
      : 'fix the reported field, then retry iterx publish';
    return communityFailure(e, retryCmd, fieldFix);
  }
}

const ASSEMBLY_DELIVERY_CHECKLIST_IDS = ['model-structure', 'assembleability', 'structural-integrity'];

function deliveryChecklistAuthorizesBlockedAssembly(deliveryRes) {
  if (!deliveryRes?.ok) return false;
  const d = deliveryRes.data;
  if (d?.ready !== true || d?.finalDeliveryAuthorized !== true || d?.offlineOnly === true) return false;
  const items = d?.report?.items;
  if (!Array.isArray(items)) return false;
  return ASSEMBLY_DELIVERY_CHECKLIST_IDS.every((id) => {
    const item = items.find((entry) => entry?.id === id);
    return item?.status === 'passed';
  });
}

/** 校验发布所需的阶段验收回执（.iterx/verification/{firmware,simulation,board[,assembly]}.json）均存在、新鲜且通过；仅 assembly=blocked 在权威在线 deliver check 已三项全绿放行时允许。 */
async function checkStageVerificationReceipts(root, hasAssembly, { deliveryResult = null, deferBlockedAssembly = false } = {}) {
  const { computeProjectCatalogDigestLocal, readLocalVerificationSummary } = await import('../project/delivery-offline.mjs');
  const targets = ['firmware', 'simulation', 'board', ...(hasAssembly ? ['assembly'] : [])];
  const catalogDigest = await computeProjectCatalogDigestLocal(root);
  const summaries = await Promise.all(
    targets.map(async (target) => ({ target, summary: await readLocalVerificationSummary(root, target, catalogDigest) })),
  );
  const blockers = [];
  for (const { target, summary } of summaries) {
    if (!summary.present) {
      blockers.push({ target, reason: 'missing', message: `.iterx/verification/${target}.json is missing` });
    } else if (summary.stale) {
      blockers.push({ target, reason: 'stale', message: `${target} verification receipt is stale after project edits` });
    } else if (summary.freshnessUnverified) {
      blockers.push({ target, reason: 'freshness_unverified', message: `${target} verification receipt freshness cannot be proven` });
    } else if (summary.verdict !== 'passed') {
      const canDeferOrAuthorizeAssemblyBlocked =
        target === 'assembly' &&
        summary.verdict === 'blocked' &&
        (deferBlockedAssembly || deliveryChecklistAuthorizesBlockedAssembly(deliveryResult));
      if (!canDeferOrAuthorizeAssemblyBlocked) {
        blockers.push({ target, reason: `verdict:${summary.verdict}`, message: `${target} verification verdict is ${summary.verdict} (must be passed)` });
      }
    }
  }
  if (!blockers.length) return null;
  const targetsText = blockers.map((b) => `${b.target} (${b.reason})`).join(', ');
  return fail(
    'VERIFICATION_RECEIPTS_INCOMPLETE',
    `cannot publish until all stage verification receipts are fresh and passed; incomplete: ${targetsText}`,
    {
      fix: blockers.map((b) => `iterx verify ${b.target} --project "${root}" --json`).join('; '),
      details: { blockers },
      exit: EXIT.CHECK,
    },
  );
}

/** 强制执行在线权威交付门禁（deliver check ready === true 且非 offlineOnly），严禁未过验收或仅凭离线诊断放行发布。 */
async function checkDeliveryGateForPublish(ctx, root) {
  let deliveryRes;
  if (typeof ctx.deliverCheck === 'function') {
    deliveryRes = await ctx.deliverCheck(root);
  } else {
    const { runDeliverSubcommand } = await import('../project/delivery-runner.mjs');
    deliveryRes = await runDeliverSubcommand(ctx, 'check', root, false, {});
  }
  if (!deliveryRes?.ok) {
    if (deliveryRes?.error?.code === 'RUNTIME_UNAVAILABLE' || deliveryRes?.exitCode === EXIT.ENV) {
      return deliveryRes;
    }
    const items = deliveryRes?.data?.report?.items ?? [];
    const unresolvedIds = items.filter((i) => i.status !== 'passed').map((i) => i.id);
    const details = deliveryRes?.error?.details ?? (unresolvedIds.length ? { unresolvedIds } : { ready: false });
    return fail(
      'DELIVERY_GATE_BLOCKED',
      `cannot publish until \`iterx deliver check\` passes completely: ${deliveryRes?.error?.message ?? 'delivery gate not ready'}`,
      {
        fix: deliveryRes?.error?.fix || `iterx deliver check --project "${root}" --json`,
        details,
        exit: EXIT.CHECK,
      },
    );
  }
  if (
    deliveryRes.data?.ready !== true ||
    deliveryRes.data?.offlineOnly === true ||
    deliveryRes.data?.finalDeliveryAuthorized !== true
  ) {
    return fail(
      'DELIVERY_GATE_BLOCKED',
      'cannot publish on offline-only or unready delivery check; authoritative online `iterx deliver check` must return ready=true',
      {
        fix: `iterx deliver check --project "${root}" --json`,
        details: {
          ready: Boolean(deliveryRes.data?.ready),
          offlineOnly: Boolean(deliveryRes.data?.offlineOnly),
          finalDeliveryAuthorized: Boolean(deliveryRes.data?.finalDeliveryAuthorized),
        },
        exit: EXIT.CHECK,
      },
    );
  }
  return { ok: true, result: deliveryRes };
}

/** 本地前置：项目、回执新鲜、正文、内嵌图、封面、图库、快照、3D 社区预览、阶段验收回执与在线 deliver check 全部就绪才联网，失败不留下半个社区草稿。 */
async function planPublish(ctx, v) {
  const cwd = ctx.cwd;
  const usage = (m, fix, code = 'USAGE') => ({ error: fail(code, m, { fix, exit: EXIT.USAGE }) });
  const root = await resolveProjectRoot(cwd);
  if (!root) return usage(`no iterx.json in ${cwd} or its parents`, 'cd into an IterxAI project or pass --cwd <dir>');
  const { manifest } = await readManifest(root);
  if (!UUID.test(String(manifest?.id))) return usage('iterx.json id must be a UUID (it is the community projectId lineage)', 'iterx sync --json');
  if (!v.category) return usage('--category is required (a work category on the community, e.g. 工具)', 'run iterx work categories --json, then iterx publish --category <name>');
  const themeCheck = validateShowcaseTheme(v.theme);
  if (!themeCheck.ok) return usage(themeCheck.error, 'pass --theme editorial|blueprint|gallery|studio (or omit --theme)');
  const receipt = await receiptSourceState(root);
  if (receipt.state !== 'fresh') return { error: fail('RECEIPT_STALE', `only verified projects are published; build receipt is ${receipt.state}`, { fix: 'iterx build --json (and iterx sim run --json), then retry', exit: EXIT.CHECK }) };
  const body = await readProjectFile(root, v.body, { json: false });
  if (!body.exists || !String(body.data ?? '').trim()) return usage(`${v.body} is missing or empty (it becomes the work description)`, 'write README.md or pass --body <file>');
  const inline = await scanMarkdownInlineImages(String(body.data), { rootDir: root, bodyPath: resolve(root, v.body) });
  if (inline.error) return usage(inline.error, inline.fix ?? 'use existing .png/.jpg/.webp files inside the project root, or external https:// links', inline.code ?? 'USAGE');
  const previewBody = inline.rewrite(() => '/api/v1/assets/00000000-0000-4000-8000-000000000000');
  if (previewBody.length > 30000) return usage('--body must be at most 30000 characters', 'shorten README.md or split detailed docs into project files');
  const cover = v.cover ? await readImage(root, v.cover) : null;
  if (cover?.error) return usage(cover.error, cover.fix ?? 'pass a .png/.jpg/.webp inside the project', cover.code ?? 'USAGE');
  let images = null;
  if (v.images !== undefined) {
    const rels = [...new Set(String(v.images).split(/[,，]/).map((s) => s.trim()).filter(Boolean))];
    if (rels.length > MAX_GALLERY_IMAGES)
      return { error: fail('TOO_MANY_IMAGES', `the gallery holds at most ${MAX_GALLERY_IMAGES} images (got ${rels.length})`, { fix: `pass at most ${MAX_GALLERY_IMAGES} images to --images`, exit: EXIT.USAGE }) };
    images = [];
    for (const rel of rels) {
      const img = await readImage(root, rel);
      if (img.error) return usage(img.error, img.fix ?? 'pass .png/.jpg/.webp files inside the project', img.code ?? 'USAGE');
      images.push(img);
    }
  }
  const attach = await readAttachments(cwd, v.attach ?? []);
  if (attach.error) return { error: fail(attach.error.code, attach.error.message, { fix: attach.error.fix, exit: EXIT.USAGE }) };
  let snapshot;
  try { snapshot = await readProjectSnapshot(root); } catch (e) { return { error: fail('SNAPSHOT_INVALID', e.message, { fix: 'add the missing files or remove generated/large files, then retry', exit: EXIT.CHECK }) }; }
  const tags = [...new Set(String(v.tags ?? '').split(/[,，]/).map((t) => t.trim()).filter(Boolean))];
  const warnings = [];
  const hasAssembly = snapshot.files.includes('design/structure/assembly.json');
  if (hasAssembly && !snapshot.files.includes('design/community-preview.json')) {
    return {
      error: fail(
        'COMMUNITY_PREVIEW_MISSING',
        'design/structure/assembly.json is present without design/community-preview.json; publishing a 3D project without an interactive community 3D preview is forbidden',
        {
          fix: 're-commit the 3D structure via `iterx assembly generate --json` (online desktop/runtime) to export design/community-preview.json before publishing',
          details: { missing: ['design/community-preview.json'] },
          exit: EXIT.CHECK,
        },
      ),
    };
  }
  const preReceiptErr = await checkStageVerificationReceipts(root, hasAssembly, { deferBlockedAssembly: true });
  if (preReceiptErr) return { error: preReceiptErr };
  const deliveryGate = await checkDeliveryGateForPublish(ctx, root);
  if (!deliveryGate?.ok) return { error: deliveryGate };
  if (hasAssembly) {
    const finalReceiptErr = await checkStageVerificationReceipts(root, hasAssembly, { deliveryResult: deliveryGate.result });
    if (finalReceiptErr) return { error: finalReceiptErr };
  }
  const { starterProjectSummary, starterTemplateRequirements } = await import('../project/scaffold.mjs');
  const starterDescriptions = starterTemplateRequirements();
  const explicitNotes = typeof v.notes === 'string' && v.notes.trim() ? v.notes : '';
  const manifestDesc = typeof manifest.description === 'string' ? manifest.description.trim() : '';
  let notes = explicitNotes || manifestDesc;
  if (!explicitNotes && manifestDesc && starterDescriptions.includes(manifestDesc)) {
    notes = starterProjectSummary(manifest.name, manifest.firmware?.boardId);
    warnings.push({
      code: 'STARTER_DESCRIPTION_FALLBACK',
      message: `iterx.json description still contains a starter template placeholder; publishing version notes as ${JSON.stringify(notes)} instead`,
      fix: 'pass --notes "<summary>" or update iterx.json description to describe this project',
    });
  }
  const verificationSummary = projectVerificationSummary(root, deliveryGate.result, { hasAssembly });
  const highlights = projectWorkHighlights(root, { manifest, snapshotFiles: snapshot.files, starterDescriptions });
  const versionManifest = {
    projectId: manifest.id,
    license: v.license,
    ...(manifest.firmware?.boardId ? { board: manifest.firmware.boardId } : {}),
    ...(themeCheck.value ? { showcaseTheme: themeCheck.value } : {}),
    ...(verificationSummary ? { verificationSummary } : {}),
    ...(highlights ? { highlights } : {}),
  };
  return {
    root, snapshot, cover, images, inline, attachments: attach.attachments, warnings, label: v.label || manifest.version || '1.0.0',
    work: { title: v.title || manifest.name, body: String(body.data), category: v.category, tags },
    version: { notes, manifest: versionManifest },
  };
}

const LEGACY_MANIFEST_KEYS = ['projectId', 'projectVersion', 'board', 'license'];
const EXTENDED_MANIFEST_KEYS = ['showcaseTheme', 'verificationSummary', 'highlights'];
const LEGACY_MANIFEST_ADDITIONAL_PROPS_RE = /body\/manifest\b.*additional\s+propert/i;

function hasExtendedManifestKeys(manifest) {
  return Boolean(manifest && EXTENDED_MANIFEST_KEYS.some((key) => manifest[key] !== undefined));
}

function stripExtendedVersionManifest(manifest) {
  const out = {};
  for (const key of LEGACY_MANIFEST_KEYS) {
    if (manifest[key] !== undefined) out[key] = manifest[key];
  }
  return out;
}

function isLegacyManifestRejection(err) {
  return (
    err instanceof CommunityError &&
    err.status === 400 &&
    (err.code === 'VALIDATION_FAILED' || err.code === 'BAD_REQUEST') &&
    LEGACY_MANIFEST_ADDITIONAL_PROPS_RE.test(String(err.message ?? ''))
  );
}

/** 比对草稿版本 manifest 一致性；若草稿来自旧服务端仅保留基础 4 字段的降级版本，则严格校验全部基础字段，允许省略扩展字段。 */
function sameDraftManifest(existingManifest, plannedManifest) {
  if (!existingManifest || typeof existingManifest !== 'object') return false;
  if (hasExtendedManifestKeys(existingManifest)) {
    return Object.entries(plannedManifest).every(([key, value]) => stableJsonEqual(existingManifest[key], value));
  }
  return Object.entries(plannedManifest)
    .filter(([key]) => !EXTENDED_MANIFEST_KEYS.includes(key))
    .every(([key, value]) => stableJsonEqual(existingManifest[key], value));
}

/**
 * 已记录且仍存在的作品 → 追加版本；否则新建作品。草稿作品同步最新元数据，已公开作品只追加版本。
 * 待审核作品服务端既不能改也不能加版本：先撤回成草稿，按草稿更新后重新提审（审核看到的就是最新一版）。
 */
async function publish(client, plan, workId, remember) {
  const warnings = [];
  const existing = workId ? await step('read work', client.request(`/works/${workId}`).catch((e) => { if (e.status === 404) return null; throw e; })) : null;
  const existingVersion = existing?.versions?.find((x) => x.label === plan.label) ?? null;
  // 上次提审中断只能续用同一个草稿版本。按快照与附件摘要确认提交内容。
  if (existingVersion) {
    if (existing.state !== 'draft' || existingVersion.state !== 'draft')
      throw new CommunityError('VERSION_EXISTS', `version ${plan.label} already exists on this work; versions are immutable`);
    const snapshotSha = createHash('sha256').update(plan.snapshot.content).digest('hex');
    const digests = [snapshotSha, ...plan.attachments.map(({ sha256 }) => sha256)];
    const sameFiles = Array.isArray(existingVersion.files) && existingVersion.files.length === digests.length
      && existingVersion.files.every((file, index) => file.sha256 === digests[index]);
    const sameManifest = sameDraftManifest(existingVersion.manifest, plan.version.manifest);
    if (!sameFiles || !sameManifest || existingVersion.notes !== plan.version.notes) {
      const error = new CommunityError('VERSION_DRAFT_CHANGED', `draft version ${plan.label} already contains different files or metadata`);
      error.fix = 'restore the exact draft inputs to resume it, or use a new --label for changed content';
      throw error;
    }
  }
  // 与桌面端一致：只有发布成新作品才标注“源于”，给自己的作品追加版本不再标
  const source = existing ? null : await readSource(client, plan.snapshot.sourceVersionId, warnings);
  let work = existing?.state === 'pending' ? await step('withdraw pending', client.request(`/works/${existing.id}/withdraw`, 'POST')) : existing;
  if (existing?.state === 'pending') warnings.push({ code: 'WORK_RESUBMITTED', message: 'the pending submission was withdrawn, updated and submitted again for review' });
  const editable = !work || work.state === 'draft';
  const uploadImg = createImageUploader(client, { stepFn: step });
  const coverAssetId = plan.cover && editable ? await uploadImg(plan.cover, 'upload cover') : undefined;
  let imageAssetIds;
  if (plan.images && editable) {
    const ids = [];
    for (const img of plan.images) ids.push(await uploadImg(img, `upload image ${img.filename}`));
    imageAssetIds = [...new Set(ids)];
  }
  let body = plan.work.body;
  if (plan.inline.inlineImages.length && editable) {
    const urlBySha = new Map();
    for (const img of plan.inline.inlineImages) {
      const id = await uploadImg(img, `upload inline image ${img.filename}`);
      urlBySha.set(img.sha256, `/api/v1/assets/${id}`);
    }
    body = plan.inline.rewrite((sha) => urlBySha.get(sha));
  }
  const meta = {
    ...plan.work,
    body,
    ...(coverAssetId ? { coverAssetId } : {}),
    ...(imageAssetIds !== undefined ? { imageAssetIds } : {}),
  };
  if (!work) await remember((work = await step('create work', client.request('/works', 'POST', meta))).id);
  else if (editable) work = await step('update draft', client.request(`/works/${work.id}`, 'PUT', meta));
  else warnings.push({ code: 'WORK_METADATA_KEPT', message: `work is ${work.state}: publish only adds a version, title/body/tags/cover/gallery are kept`, fix: 'iterx work edit [--title] [--body] [--tags] [--cover] [--images|--add-images] (withdraws, updates and resubmits the work)' });
  let version = existingVersion;
  let effectiveManifest = existingVersion && !hasExtendedManifestKeys(existingVersion.manifest)
    ? stripExtendedVersionManifest(plan.version.manifest)
    : plan.version.manifest;
  if (!version) {
    const files = [(await step('upload project', client.upload(SNAPSHOT_FILENAME, Buffer.from(plan.snapshot.content), 'application/json'))).id];
    for (const file of plan.attachments) files.push(await uploadAttachment(client, file));
    const fullManifest = { ...plan.version.manifest, projectVersion: plan.label };
    const versionPayload = {
      label: plan.label,
      notes: plan.version.notes,
      files,
      ...(source ? { sourceVersionId: source.id } : {}),
      manifest: fullManifest,
    };
    try {
      version = await step('create version', client.request(`/works/${work.id}/versions`, 'POST', versionPayload));
    } catch (e) {
      if (!hasExtendedManifestKeys(fullManifest) || !isLegacyManifestRejection(e)) throw e;
      const droppedKeys = EXTENDED_MANIFEST_KEYS.filter((key) => fullManifest[key] !== undefined);
      const legacyManifest = stripExtendedVersionManifest(fullManifest);
      version = await step('create version', client.request(`/works/${work.id}/versions`, 'POST', {
        ...versionPayload,
        manifest: legacyManifest,
      }));
      effectiveManifest = stripExtendedVersionManifest(plan.version.manifest);
      warnings.push({
        code: 'COMMUNITY_MANIFEST_LEGACY_FALLBACK',
        message: `community server rejected extended version manifest fields (${droppedKeys.join(', ')}); retried with legacy core manifest fields (${Object.keys(legacyManifest).join(', ')})`,
        fix: 'upgrade the community backend to support structured work manifest fields (showcaseTheme, verificationSummary, highlights)',
      });
    }
  }
  work = await step('submit', client.request(`/works/${work.id}/submit`, 'POST', undefined, { retryAmbiguous: true }));
  if (work.state === 'pending') warnings.push({ code: 'WORK_PENDING_REVIEW', message: 'submitted for community review; it becomes public once approved', fix: 'wait for review; iterx publish again only for a new version' });
  return { work, version, source, created: !existing, warnings, effectiveManifest };
}

/** 导入来源仍可访问才标注；不可访问（被删、下架、无权查看）明说不标注，不阻断发布。 */
async function readSource(client, versionId, warnings) {
  if (!versionId) return null;
  try {
    const { id, workId, title, label } = await client.request(`/versions/${versionId}`);
    return { id, workId, title, label };
  } catch (e) {
    if (!(e instanceof CommunityError)) throw e;
    warnings.push({ code: 'SOURCE_UNAVAILABLE', message: `the imported source version ${versionId} is not accessible (${e.message}); published without a "forked from" link` });
    return null;
  }
}

/** 附件按路径边读边传，带规划时算好的 SHA-256；通过工厂函数让瞬断/502 重试每次重建新鲜文件 Blob。 */
async function uploadAttachment(client, file) {
  const openFreshBlob = async () => {
    try { return await openAsBlob(file.path, { type: ATTACHMENT_TYPE }); } catch (e) {
      throw Object.assign(new CommunityError('ATTACHMENT_INVALID', `cannot read attachment ${file.path} (${e.code ?? e.message})`), { fix: 'restore the file, then retry iterx publish (the work id is kept)' });
    }
  };
  return (await step(`upload attachment ${file.filename}`, client.upload(file.filename, openFreshBlob, ATTACHMENT_TYPE, file.sha256))).id;
}
