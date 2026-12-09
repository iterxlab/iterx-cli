/**
 * [INPUT]: 依赖 node:fs 读文件与流式读取、node:crypto 的 SHA-256、project/load 的 writeJsonAtomic。
 * [OUTPUT]: 对外提供 RECORD、readRecord、recordedWorkId、rememberWork、forgetWork（作品 id 记录与删除清理）、MAX_GALLERY_IMAGES / MAX_IMAGE_BYTES / readImage（读 png/jpg/webp 图片并算 SHA-256）、
 *   scanMarkdownInlineImages（扫描项目内相对路径 Markdown 图片并生成重写器）、createImageUploader（按 SHA-256 去重上传图片）
 *   与 readAttachments / MAX_ATTACHMENTS / MAX_ATTACHMENT_BYTES（publish --attach 的版本附件清单与本地校验）。
 * [POS]: community 模块的本地输入；publish 与 work 共用：作品 id 记在 <root>/.iterx/community.json（按社区 API 分键，隐藏目录不进快照）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve, relative, dirname, extname, basename, isAbsolute } from 'node:path';
import { writeJsonAtomic } from '../project/load.mjs';

export const RECORD = '.iterx/community.json';
export const MAX_GALLERY_IMAGES = 6;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// 同一个社区换过域名：旧地址下记的作品 id 在新地址上仍是同一件作品，按旧键找回，否则会重复建作品。
const FORMER_APIS = { 'https://api.iterxmaker.com': ['https://community-api.iterx.ai'] };
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const NON_RELATIVE_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i;
// 分支 1：围栏代码块（``` / ~~~）；分支 2：行内代码跨度（`...`）；分支 3：Markdown 图片 ![alt](target "title")。
const MARKDOWN_IMAGE_SCAN = /^[ \t]{0,3}(`{3,}|~{3,})[^\r\n]*(?:\r?\n[\s\S]*?(?:^[ \t]{0,3}\1[~`]*[ \t]*\r?$|(?![\s\S]))|\r?$)|(?<!`)(`+)(?!`)(?:[\s\S]*?(?<!`)\2(?!`))|(?<!\\)!\[((?:[^[\]\\]|\\.|\[[^[\]]*\])*)\]\(\s*(?:<([^>\r\n]+)>|([^\s()]+))(?:\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))?\s*\)/gm;

/** 读作品记录；不存在或损坏按空记录处理（只影响“找回作品 id”，不会伪造作品）。 */
export async function readRecord(root) {
  try { return JSON.parse(await readFile(join(root, RECORD), 'utf8')); } catch { return {}; }
}

/** 本社区记下的作品 id：先认当前地址，再认它用过的旧地址。 */
export function recordedWorkId(record, api) {
  return [api, ...(FORMER_APIS[api] ?? [])].map((key) => record[key]?.workId).find(Boolean) ?? null;
}

/** 作品一建好就记下 id：后续步骤失败时重试只补版本，不会再建一个重复作品。 */
export async function rememberWork(root, api, workId) {
  await writeJsonAtomic(join(root, RECORD), { ...(await readRecord(root)), [api]: { workId } });
}

/** 作品被删除后移除本社区对应的本地记录（含曾用旧域名），使后续 publish 重新创建作品；未命中该 workId 则不动并返回 false。 */
export async function forgetWork(root, api, workId) {
  if (!root || !workId) return false;
  const current = await readRecord(root);
  const needle = String(workId).toLowerCase();
  const keys = [api, ...(FORMER_APIS[api] ?? [])].filter((key) => String(current[key]?.workId ?? '').toLowerCase() === needle);
  if (!keys.length) return false;
  const next = { ...current };
  for (const key of keys) delete next[key];
  await writeJsonAtomic(join(root, RECORD), next);
  return true;
}

const SVG_UNSUPPORTED_FIX = 'community images must be .png, .jpg or .webp (SVG is blocked for XSS safety); run `iterx render --view pcb-top,pcb-bottom,wiring --format png --json` to export PNG images and reference the .png files instead';

/**
 * 读一张图片：相对 dir 解析，扩展名决定 MIME，校验非空与 10 MB 上限并预计算 SHA-256。
 * @returns {Promise<{path:string,absPath:string,filename:string,type:string,bytes:Buffer,sha256:string}|{error:string,code?:string,fix?:string}>}
 */
export async function readImage(dir, rel) {
  const ext = extname(rel).toLowerCase();
  if (ext === '.svg') {
    return {
      code: 'SVG_IMAGE_UNSUPPORTED',
      error: `${rel}: SVG images cannot be uploaded to the community; export a PNG instead`,
      fix: SVG_UNSUPPORTED_FIX,
    };
  }
  const type = IMAGE_TYPES[ext];
  if (!type) return { error: `${rel}: images must be .png, .jpg or .webp` };
  const absPath = resolve(dir, rel);
  let bytes;
  try { bytes = await readFile(absPath); } catch (e) {
    return { error: `cannot read image ${rel} (${e.code ?? e.message})` };
  }
  if (bytes.byteLength === 0) return { error: `${rel}: image file is empty` };
  if (bytes.byteLength > MAX_IMAGE_BYTES) return { error: `${rel} is ${bytes.byteLength} B; an image holds at most ${MAX_IMAGE_BYTES} B (10 MB)` };
  const relToDir = relative(dir, absPath);
  const path = !relToDir.startsWith('..') && !isAbsolute(relToDir) ? relToDir.replace(/\\/g, '/') : absPath;
  return { path, absPath, filename: basename(absPath), type, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * 扫描 Markdown 正文中的项目内相对路径图片（.png/.jpg/.webp），跳过围栏/行内代码与外链/data:/已有资产路径；
 * 返回去重后的待传图片列表与不改本地文件的服务端正文重写器。
 * @param {string} markdown @param {{rootDir:string, bodyPath?:string}} opts
 */
export async function scanMarkdownInlineImages(markdown, { rootDir, bodyPath }) {
  const root = await realpath(rootDir).catch(() => resolve(rootDir));
  const rawBodyDir = bodyPath ? dirname(resolve(bodyPath)) : root;
  const bodyDir = await realpath(rawBodyDir).catch(() => rawBodyDir);
  const insideRoot = (rel) => Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  const bySha = new Map();
  const slots = [];
  const matches = [...String(markdown).matchAll(MARKDOWN_IMAGE_SCAN)];
  for (const m of matches) {
    if (m[1] !== undefined || m[2] !== undefined) continue;
    const alt = m[3] ?? '';
    const rawTarget = (m[4] ?? m[5] ?? '').trim();
    const title = m[6] ?? null;
    if (!rawTarget || NON_RELATIVE_TARGET.test(rawTarget)) continue;
    const cleanRel = rawTarget.split(/[?#]/)[0];
    const ext = extname(cleanRel).toLowerCase();
    if (ext === '.svg') {
      return {
        code: 'SVG_IMAGE_UNSUPPORTED',
        error: `inline markdown image ${rawTarget}: SVG images cannot be uploaded to the community`,
        fix: SVG_UNSUPPORTED_FIX,
      };
    }
    if (!IMAGE_TYPES[ext]) continue;
    let absPath = resolve(bodyDir, cleanRel);
    let relToRoot = relative(root, absPath);
    if (!insideRoot(relToRoot))
      return { error: `${rawTarget}: inline markdown images must stay inside the project root` };
    if (bodyDir !== root) {
      const existsAtBody = await stat(absPath).then((s) => s.isFile(), () => false);
      if (!existsAtBody) {
        const fromRoot = resolve(root, cleanRel);
        const relFromRoot = relative(root, fromRoot);
        if (insideRoot(relFromRoot) && await stat(fromRoot).then((s) => s.isFile(), () => false)) {
          absPath = fromRoot;
          relToRoot = relFromRoot;
        }
      }
    }
    const realTarget = await realpath(absPath).catch(() => null);
    if (realTarget && !insideRoot(relative(root, realTarget)))
      return { error: `${rawTarget}: inline markdown images must stay inside the project root` };
    const img = await readImage(root, relToRoot);
    if (img.error) return { error: `inline markdown image ${img.error}` };
    if (!bySha.has(img.sha256)) bySha.set(img.sha256, img);
    slots.push({ start: m.index, end: m.index + m[0].length, alt, title, sha256: img.sha256 });
  }
  const rewrite = (urlForSha) => {
    if (!slots.length) return String(markdown);
    let out = '';
    let cursor = 0;
    for (const s of slots) {
      out += markdown.slice(cursor, s.start);
      out += `![${s.alt}](${urlForSha(s.sha256)}${s.title ? ` ${s.title}` : ''})`;
      cursor = s.end;
    }
    return out + markdown.slice(cursor);
  };
  return { inlineImages: [...bySha.values()], rewrite };
}

/**
 * 同一次发布或编辑内按 SHA-256 去重上传图片：封面、图库与正文内嵌图共用同一附件 id。
 * @param {ReturnType<import('./client.mjs').createClient>} client
 */
export function createImageUploader(client, { dryRun = false, stepFn = (_n, p) => p } = {}) {
  const done = new Map();
  return async (img, label = `upload ${img.filename}`) => {
    if (img.id) return img.id;
    const sha = img.sha256 ?? createHash('sha256').update(img.bytes).digest('hex');
    if (!done.has(sha)) {
      const id = dryRun
        ? `file:${img.filename}`
        : (await stepFn(label, client.upload(img.filename, img.bytes, img.type, sha))).id;
      done.set(sha, id);
    }
    return done.get(sha);
  };
}

/* ------------------------------------------------------------------ *
 * 版本附件（publish --attach）：社区版本最多 10 个文件，其中一个是 publish
 * 生成的工程快照；其余原样保存、原样下载（固件 bin、安装包、前端构建 zip……）。
 * 社区按文件名分类：*.iterx-project.json 是工程，png/jpg/webp 是图片（只作封面与配图，
 * 不能挂进版本），其余都是任意文件，单个最多 100 MB、不能为空。社区会拒收的这里先拦住。
 * ------------------------------------------------------------------ */
export const MAX_ATTACHMENTS = 9;
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const PROJECT_FILE = /\.iterx-project\.json$/i;

const invalid = (message, fix) => ({ error: { code: 'ATTACHMENT_INVALID', message, fix } });

/**
 * 附件清单：逐个校验并流式算 SHA-256（内容不留在内存里，上传时再按路径读）；同一内容或同一下载文件名只能出现一次。
 * @param {string} cwd 相对路径的起点 @param {string[]} paths
 * @returns {Promise<{attachments:{path:string,filename:string,bytes:number,sha256:string}[]}|{error:{code:string,message:string,fix:string}}>}
 */
export async function readAttachments(cwd, paths) {
  if (paths.length > MAX_ATTACHMENTS) return { error: { code: 'TOO_MANY_ATTACHMENTS', message: `a version holds at most ${MAX_ATTACHMENTS + 1} files: the project snapshot plus ${MAX_ATTACHMENTS} attachments (got ${paths.length})`, fix: 'zip related files into one archive and attach that' } };
  const attachments = [];
  for (const rel of paths) {
    const file = await readAttachment(cwd, rel);
    if (file.error) return file;
    const twin = attachments.find((a) => a.sha256 === file.sha256 || a.filename.toLowerCase() === file.filename.toLowerCase());
    if (twin) return invalid(`${rel} duplicates ${twin.path} (same ${twin.sha256 === file.sha256 ? 'content' : 'file name'})`, 'attach each file once; rename files that share a name (the name is what people download)');
    attachments.push(file);
  }
  return { attachments };
}

async function readAttachment(cwd, rel) {
  const path = resolve(cwd, rel);
  const filename = basename(path);
  if (PROJECT_FILE.test(filename)) return invalid(`${rel}: the project snapshot (*.iterx-project.json) is generated by iterx publish itself`, 'drop this --attach; publish always includes the current project');
  if (IMAGE_TYPES[extname(filename).toLowerCase()]) return invalid(`${rel}: images are not version files on the community (they are the cover, gallery and inline markdown images)`, 'use --cover, --images, markdown ![alt](path.png), or iterx work edit --add-images; to offer image files for download, zip them and attach the .zip');
  let info;
  try { info = await stat(path); } catch (e) { return invalid(`cannot read attachment ${rel} (${e.code ?? e.message})`, 'pass an existing file (relative to the current directory or absolute)'); }
  if (!info.isFile()) return invalid(`${rel} is not a file`, 'zip the directory (e.g. a built web front-end dist/) and attach the .zip');
  if (info.size === 0) return invalid(`${rel} is empty`, 'attach the built file, not an empty placeholder');
  if (info.size > MAX_ATTACHMENT_BYTES) return { error: { code: 'ATTACHMENT_TOO_LARGE', message: `${rel} is ${info.size} B; an attachment holds at most ${MAX_ATTACHMENT_BYTES} B (100 MB)`, fix: 'shrink it (strip debug symbols, compress, split into parts) or publish it elsewhere and link it from README.md' } };
  try { return { path, filename, bytes: info.size, sha256: await sha256File(path) }; } catch (e) {
    return invalid(`cannot read attachment ${rel} (${e.code ?? e.message})`, 'check the file permissions, then retry');
  }
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
