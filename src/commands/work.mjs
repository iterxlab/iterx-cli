/**
 * [INPUT]: 依赖 community/client 的社区 API、步骤名、分类错误增强与失败信封，community/local 的作品记录读写清理、图片读取、Markdown 内嵌图扫描与去重上传，toolchain/project 的项目根，core/config 的令牌。
 * [OUTPUT]: 对外提供 work 命令：categories 列出社区公开分类（work/topic/all），show 查看自己社区作品的展示信息（状态、封面、图库、版本），edit 修改标题/正文（含相对路径图片上传重写）/分类/标签/封面/图库（不加工程版本），delete 软删除社区作品（需 --yes，同步清理当前项目 .iterx/community.json 记录）。
 * [POS]: commands 的社区出口之二，与 publish 分工：publish 只追加不可变的工程版本，work 管理可变的展示信息与作品生命周期。
 *   已提交作品编辑走社区网站“撤回修改”同一流程：读图与上传全部完成后才撤回 → 更新 → 重新提审；更新失败也把原内容重新提审，不把作品留在下线状态。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import { resolveToken } from '../core/config.mjs';
import { parseCmdArgs } from '../toolchain/common.mjs';
import { resolveProjectRoot } from '../toolchain/project.mjs';
import { communityBase, communityWebUrl, createClient, CommunityError, step, enrichInvalidCategory, communityFailure } from '../community/client.mjs';
import { readRecord, recordedWorkId, forgetWork, MAX_GALLERY_IMAGES, readImage, scanMarkdownInlineImages, createImageUploader } from '../community/local.mjs';

export const command = {
  name: 'work',
  summary: 'List categories, or show/edit/delete your community work without adding a version',
  usage: 'iterx work show|edit|delete|categories [--kind work|topic|all] [--work <id|url>] [--title <t>] [--body <file>] [--category <c>] [--tags a,b] [--cover <image|assetId|none>] [--images <a,b|none>] [--add-images <a,b>] [--yes] [--dry-run] [--json]',
  subcommands: ['show', 'edit', 'delete', 'categories'],
};

/* ------------------------------------------------------------------ *
 * 与社区服务端 ContentBody 同一组上限：本地先挡住，避免撤回后才被拒
 * ------------------------------------------------------------------ */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ASSET_ID = new RegExp(`^${UUID.source}$`, 'i');
const MAX_IMAGES = MAX_GALLERY_IMAGES;
const OPTIONS = {
  kind: { type: 'string' }, work: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, category: { type: 'string' }, tags: { type: 'string' },
  cover: { type: 'string' }, images: { type: 'string' }, 'add-images': { type: 'string' }, yes: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
};
const EDITS = ['title', 'body', 'category', 'tags', 'cover', 'images', 'add-images'];
const LIMITS = [
  [(f) => f.title !== undefined && (!f.title.trim() || f.title.length > 180), '--title must be 1-180 characters'],
  [(f) => f.body?.length > 30000, '--body must be at most 30000 characters'],
  [(f) => f.category !== undefined && (!f.category.trim() || f.category.length > 50), '--category must be 1-50 characters'],
  [(f) => f.tags && (f.tags.length > 10 || f.tags.some((t) => t.length > 30)), '--tags takes up to 10 tags of at most 30 characters'],
];
const list = (s) => [...new Set(String(s).split(/[,，]/).map((t) => t.trim()).filter(Boolean))];
const usage = (m, fix, code = 'USAGE') => fail(code, m, { fix, exit: EXIT.USAGE });
const imageEntry = ({ path, filename, bytes, sha256 }) => ({ path, filename, bytes: bytes.byteLength, sha256 });

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, OPTIONS, command);
  if (a.error) return a.error;
  const sub = a.positionals[0] ?? 'show';
  if (!command.subcommands.includes(sub)) return usage(`unknown work subcommand: ${sub}`, command.usage);
  const base = communityBase(ctx.env);
  if (!base) return fail('COMMUNITY_UNKNOWN', 'no community API is known for this ITERX_API_BASE', { fix: 'set ITERX_COMMUNITY_API_BASE=<community api origin>', exit: EXIT.USAGE });
  if (sub === 'categories') return listCategories(ctx, base, a.values);
  if (a.values.kind !== undefined) return usage('--kind is only supported by iterx work categories', 'iterx work categories [--kind work|topic|all] [--json]');
  if (sub !== 'delete' && a.values.yes) return usage('--yes is only supported by iterx work delete', 'iterx work delete [--work <id|url>] --yes [--dry-run] [--json]');
  const workId = await resolveWorkId(ctx.cwd, base, a.values.work);
  if (!workId) return usage('no work id: pass --work <id or work URL>, or run inside a project published with iterx publish', `iterx work ${sub} --work <id or work URL>${sub === 'delete' ? ' --yes' : ''}`);
  if (sub === 'delete') return deleteWork(ctx, base, workId, a.values);
  const plan = sub === 'edit' ? await planEdit(ctx.cwd, a.values) : null;
  if (plan?.error) return plan.error;
  const client = createClient(base, resolveToken(ctx.env)?.token, { env: ctx.env });
  try {
    const work = await step('read work', client.request(`/works/${workId}`));
    if (!plan) return ok(view(base, work, `${work.title} (${work.state}) → ${communityWebUrl(base, work.id)}`));
    const out = await edit(client, work, plan, a.values['dry-run']);
    return ok(view(base, { ...out.work, ...out.meta }, out.text, out.extra), out.warnings);
  } catch (e) {
    if (!(e instanceof CommunityError)) throw e;
    await enrichInvalidCategory(client, e, plan?.fields.category, 'work');
    return communityFailure(e, `iterx work ${sub}`, 'fix the reported field, then retry iterx work edit');
  }
}

/** 列出社区公开分类（默认 kind=work，支持 topic 与 all）。 */
async function listCategories(ctx, base, v) {
  if (EDITS.some((k) => v[k] !== undefined) || v.work !== undefined || v['dry-run'] || v.yes)
    return usage('iterx work categories only accepts [--kind work|topic|all]', 'iterx work categories [--kind work|topic|all] [--json]');
  const kind = v.kind ?? 'work';
  if (!['work', 'topic', 'all'].includes(kind))
    return usage(`unknown --kind: ${kind} (expected work, topic or all)`, 'iterx work categories [--kind work|topic|all] [--json]');
  const client = createClient(base, resolveToken(ctx.env)?.token, { env: ctx.env });
  try {
    const res = await step('read categories', client.request(kind === 'all' ? '/categories' : `/categories?kind=${kind}`));
    const categories = Array.isArray(res?.items) ? res.items : [];
    const lines = categories.length
      ? categories.map((c) => `  ${c.name} (${c.slug})${kind === 'all' && c.kind ? ` [${c.kind}]` : ''}${c.description ? ` — ${c.description}` : ''}`)
      : ['  (none)'];
    return ok({ community: base.api, kind, categories, text: [`categories (${kind}, ${categories.length}):`, ...lines].join('\n') });
  } catch (e) {
    if (!(e instanceof CommunityError)) throw e;
    return communityFailure(e, 'iterx work categories', 'check ITERX_COMMUNITY_API_BASE, then retry iterx work categories');
  }
}

/** 软删除社区作品（不可逆写操作要求 --yes，除非 --dry-run 预览），并清理当前工程 .iterx/community.json 对应记录。 */
async function deleteWork(ctx, base, workId, v) {
  if (EDITS.some((k) => v[k] !== undefined))
    return usage('iterx work delete only accepts [--work <id|url>] --yes [--dry-run]', 'iterx work delete [--work <id|url>] --yes [--dry-run] [--json]');
  if (!v.yes && !v['dry-run'])
    return fail('CONFIRMATION_REQUIRED', 'deleting a community work hides it and its discussion; pass --yes to confirm', {
      fix: 'pass --yes to confirm deleting this community work (or --dry-run to preview)',
      exit: EXIT.USAGE,
    });
  const client = createClient(base, resolveToken(ctx.env)?.token, { env: ctx.env });
  const root = await resolveProjectRoot(ctx.cwd);
  try {
    if (v['dry-run']) {
      const work = await step('read work', client.request(`/works/${workId}`));
      const wouldClearLocalRecord = root
        ? String(recordedWorkId(await readRecord(root), base.api) ?? '').toLowerCase() === String(work.id).toLowerCase()
        : false;
      const url = communityWebUrl(base, work.id);
      return ok({
        community: base.api, workId: work.id, url, state: work.state, title: work.title,
        deleted: false, dryRun: true, localRecordCleared: false, wouldClearLocalRecord,
        text: `would delete ${work.title} (${work.state}) → ${url}`,
      });
    }
    const res = await step('delete work', client.request(`/works/${workId}`, 'DELETE'));
    const id = res?.id ?? workId;
    const localRecordCleared = root ? await forgetWork(root, base.api, id) : false;
    return ok({
      community: base.api, workId: id, url: communityWebUrl(base, id),
      deleted: Boolean(res?.deleted ?? true), dryRun: false, localRecordCleared,
      text: `deleted work ${id}${localRecordCleared ? ' (cleared .iterx/community.json)' : ''}`,
    });
  } catch (e) {
    if (!(e instanceof CommunityError)) throw e;
    return communityFailure(e, 'iterx work delete', 'check the work id with iterx work show, then retry iterx work delete --yes');
  }
}

/** --work 接受 id 或作品网址；省略时读当前项目 .iterx/community.json 里本社区的作品 id。 */
async function resolveWorkId(cwd, base, flag) {
  if (flag) return String(flag).match(UUID)?.[0].toLowerCase() ?? flag;
  const root = await resolveProjectRoot(cwd);
  return root ? recordedWorkId(await readRecord(root), base.api) : null;
}

/* ------------------------------------------------------------------ *
 * 本地前置：正文、内嵌图、图片全部读好、上限全部过关才联网
 * ------------------------------------------------------------------ */
async function planEdit(cwd, v) {
  if (!EDITS.some((k) => v[k] !== undefined))
    return { error: usage('nothing to edit', 'iterx work edit --add-images photo.jpg,poster.png --cover poster.png') };
  const body = v.body === undefined ? undefined : await readText(cwd, v.body);
  if (body?.error) return { error: usage(body.error, 'pass a non-empty markdown file with --body') };
  let inline = null;
  if (body) {
    const rootDir = (await resolveProjectRoot(cwd)) ?? cwd;
    inline = await scanMarkdownInlineImages(body.text, { rootDir, bodyPath: resolve(cwd, v.body) });
    if (inline.error) return { error: usage(inline.error, inline.fix ?? 'use existing .png/.jpg/.webp files inside the project root, or external https:// links', inline.code ?? 'USAGE') };
  }
  const previewBody = inline ? inline.rewrite(() => '/api/v1/assets/00000000-0000-4000-8000-000000000000') : body?.text;
  const fields = { title: v.title, body: body?.text, category: v.category, tags: v.tags === undefined ? undefined : list(v.tags) };
  const limit = LIMITS.find(([broken]) => broken({ ...fields, body: previewBody }));
  if (limit) return { error: usage(limit[1], command.usage) };
  const cover = v.cover === undefined ? undefined : v.cover === 'none' ? null : await readRef(cwd, v.cover);
  const images = v.images === undefined ? undefined : await readRefs(cwd, v.images === 'none' ? [] : list(v.images));
  const add = await readRefs(cwd, list(v['add-images'] ?? ''));
  const broken = [cover, ...(images ?? []), ...add].find((ref) => ref?.error);
  if (broken) return { error: usage(broken.error, broken.fix ?? 'pass .png/.jpg/.webp files or existing image asset ids (iterx work show)', broken.code ?? 'USAGE') };
  return { fields, inline, cover, images, add };
}

async function readText(cwd, rel) {
  try {
    const text = await readFile(resolve(cwd, rel), 'utf8');
    return text.trim() ? { text } : { error: `${rel} is empty (it becomes the work description)` };
  } catch (e) { return { error: `cannot read ${rel} (${e.code ?? e.message})` }; }
}

/** 图片引用：已有附件 id 原样保留，其余按文件读入，上传推迟到联网阶段。 */
async function readRef(cwd, value) {
  if (ASSET_ID.test(value)) return { id: value.toLowerCase() };
  const image = await readImage(cwd, value);
  return image.error ? image : { image };
}
const readRefs = (cwd, values) => Promise.all(values.map((value) => readRef(cwd, value)));

/* ------------------------------------------------------------------ *
 * 联网：合成新的展示信息 → 上传新图（含正文内嵌图，按 SHA-256 去重） → 保存
 * ------------------------------------------------------------------ */
async function edit(client, work, plan, dryRun) {
  if (work.state === 'hidden') throw Object.assign(new CommunityError('WORK_HIDDEN', 'the work was taken down by moderators and cannot be edited'), { fix: 'contact the community moderators' });
  const gallery = [...(plan.images ?? (work.imageAssetIds ?? []).map((id) => ({ id }))), ...plan.add];
  if (gallery.length > MAX_IMAGES) throw Object.assign(new CommunityError('TOO_MANY_IMAGES', `the gallery holds at most ${MAX_IMAGES} images (this edit makes ${gallery.length})`), { fix: 'drop some with --images <the ones to keep> (ids from iterx work show)' });
  const upload = createImageUploader(client, { dryRun, stepFn: step });
  const imageAssetIds = [];
  for (const ref of gallery) imageAssetIds.push(await upload(ref.id ? ref : ref.image, `upload ${ref.image?.filename}`));
  const coverAssetId = plan.cover === undefined ? work.coverAssetId ?? null : plan.cover && await upload(plan.cover.id ? plan.cover : plan.cover.image, `upload ${plan.cover.image?.filename}`);
  let body = plan.fields.body ?? work.body;
  if (plan.inline?.inlineImages.length) {
    const urlBySha = new Map();
    for (const img of plan.inline.inlineImages) {
      const id = await upload(img, `upload ${img.filename}`);
      urlBySha.set(img.sha256, `/api/v1/assets/${id}`);
    }
    body = plan.inline.rewrite((sha) => urlBySha.get(sha));
  }
  const meta = {
    ...Object.fromEntries(['title', 'body', 'category', 'tags'].map((k) => [k, plan.fields[k] ?? work[k]])),
    body,
    coverAssetId,
    imageAssetIds: [...new Set(imageAssetIds)],
  };
  const inlineExtra = plan.inline ? { inlineImages: plan.inline.inlineImages.map(imageEntry) } : {};
  const flow = work.state === 'draft' ? 'update the draft' : 'withdraw, update and resubmit';
  if (dryRun) return { work, meta, text: `would ${flow} ${work.title}`, extra: { dryRun: true, resubmitted: false, ...inlineExtra }, warnings: [] };
  const saved = await save(client, work, meta);
  const warnings = saved.state === 'pending' ? [{ code: 'WORK_PENDING_REVIEW', message: 'the work was resubmitted; it and its discussion stay hidden until the community review passes', fix: 'wait for review, then iterx work show' }] : [];
  return { work: saved, meta: {}, text: `${work.state === 'draft' ? 'updated draft' : 'updated and resubmitted'} ${saved.title} (${saved.state})`, extra: { resubmitted: work.state !== 'draft', ...inlineExtra }, warnings };
}

/** 草稿原位更新；已提交作品撤回 → 更新 → 重新提审。更新失败也重新提审原内容，再报出更新错误。 */
async function save(client, work, meta) {
  const put = () => step('update work', client.request(`/works/${work.id}`, 'PUT', meta));
  if (work.state === 'draft') return put();
  await step('withdraw', client.request(`/works/${work.id}/withdraw`, 'POST'));
  const updated = await put().catch((e) => e);
  const submitted = await step('resubmit', client.request(`/works/${work.id}/submit`, 'POST')).catch((e) => {
    throw Object.assign(e, { fix: 'the work is withdrawn as a draft now: retry iterx work edit, or submit it on the community website' });
  });
  if (updated instanceof Error) throw Object.assign(updated, { fix: `nothing changed: the work was resubmitted as it was (${submitted.state}); fix the reported field, then retry iterx work edit` });
  return submitted;
}

/** 展示信息投影：show 与 edit 同一形状，图片附件地址拼在 assetBase 后。 */
function view(base, work, text, extra = {}) {
  const imageAssetIds = work.imageAssetIds ?? [];
  const versions = (work.versions ?? []).map(({ id, label, state }) => ({ id, label, state }));
  const lines = [text, `cover: ${work.coverAssetId ?? 'none'}`, `gallery (${imageAssetIds.length}/${MAX_IMAGES}): ${imageAssetIds.join(', ') || 'empty'}`];
  if (versions.length) lines.push(`versions: ${versions.map((x) => `${x.label} (${x.state})`).join(', ')}`);
  return {
    workId: work.id, url: communityWebUrl(base, work.id), state: work.state, title: work.title, category: work.category, tags: work.tags,
    coverAssetId: work.coverAssetId ?? null, imageAssetIds, assetBase: `${base.api}/api/v1/assets/`, versions, ...extra, text: lines.join('\n'),
  };
}
