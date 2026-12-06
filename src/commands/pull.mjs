/**
 * [INPUT]: 依赖 community/client 的社区 API（版本/作品读取与工程下载）与失败信封，community/import 的快照校验与落盘，project/migrate 的接线 v2 迁移，core/config 的令牌。
 * [OUTPUT]: 对外提供 pull 命令：把社区作品的一个已发布版本拉成新的本地工程（新项目 id + docs/community-source.json 来源记录），落盘后立即按 shared 同一函数升级旧接线格式（社区快照格式不变），
 *           可直接 work/build/sim/verify；之后 iterx publish 自动标注“源于”。
 * [POS]: commands 的社区入口，与 publish 对称（桌面端“从社区导入”的 CLI 对等物）；只写一个新目录，不碰现有项目，失败不留半成品。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { stat, readdir } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import { resolveToken } from '../core/config.mjs';
import { parseCmdArgs } from '../toolchain/common.mjs';
import { communityBase, communityWebUrl, createClient, CommunityError, step, communityFailure } from '../community/client.mjs';
import { parseSnapshot, materializeProject } from '../community/import.mjs';
import { MAX_BYTES } from '../community/snapshot.mjs';

export const command = {
  name: 'pull',
  summary: 'Pull a community project (work URL, work id or version id) into a new local project for further development',
  usage: 'iterx pull <community link | work id | version id> [dir] [--version <label>] [--name <name>] [--json]',
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const OPTIONS = { version: { type: 'string' }, name: { type: 'string' } };
const usage = (m, fix) => fail('USAGE', m, { fix, exit: EXIT.USAGE });
// 线上快照上限 64 MB；JSON 转义与压缩前后留余量
const MAX_DOWNLOAD = MAX_BYTES + 1024 * 1024;

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, OPTIONS, command);
  if (a.error) return a.error;
  const [target, dirArg] = a.positionals;
  const id = target?.match(UUID)?.[0];
  if (!id) return usage('pass a community project link, work id or version id', 'iterx pull https://iterxmaker.com/#/work/<id> [dir]');
  const base = communityBase(ctx.env);
  if (!base) return fail('COMMUNITY_UNKNOWN', 'no community API is known for this ITERX_API_BASE', { fix: 'set ITERX_COMMUNITY_API_BASE=<community api origin>', exit: EXIT.USAGE });
  const client = createClient(base, resolveToken(ctx.env).token, { env: ctx.env });
  try {
    const found = await resolveVersion(client, id, a.values.version);
    if (found.error) return found.error;
    const { version, work } = found;
    const dest = resolve(ctx.cwd, dirArg ?? safeName(work?.title ?? version.title) ?? `community-${version.id.slice(0, 8)}`);
    const blocked = await checkDest(dest);
    if (blocked) return blocked;
    if (!/\.iterx-project\.json$/i.test(version.filename ?? '')) return fail('NOT_A_PROJECT_VERSION', `version ${version.label} has no IterxAI project file (${version.filename ?? 'no project'}); it is not a project that can be pulled`, { fix: 'pick another version with --version <label>', exit: EXIT.CHECK });
    const { bytes, sha256 } = await step('download project', client.download(`/versions/${version.id}/download`, MAX_DOWNLOAD));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const expected = version.sha256 ?? sha256;
    if (!expected || digest !== expected || (sha256 && digest !== sha256)) return fail('DOWNLOAD_CORRUPT', 'the downloaded project does not match the version digest (changed or damaged in transit)', { fix: 'retry iterx pull', exit: EXIT.ERROR });
    let files;
    try { files = parseSnapshot(bytes); } catch (e) { return fail('SNAPSHOT_INVALID', e.message, { fix: 'the community project is not importable; report it to its author', exit: EXIT.CHECK }); }
    const { manifest } = await materializeProject(files, dest, { versionId: version.id, name: a.values.name ?? (dirArg ? basename(dest) : undefined) });
    const { withMigratedProject } = await import('../project/migrate.mjs');
    const migration = await withMigratedProject(dest, async (m) => m);
    const title = work?.title ?? version.title;
    const url = communityWebUrl(base, version.workId);
    return ok({
      dir: dest, projectId: manifest.id, name: manifest.name, workId: version.workId, versionId: version.id, label: version.label, title, files: files.length, bytes: bytes.length, url,
      board: manifest.firmware?.boardId ?? null, sourceVersionId: version.id,
      text: `pulled ${title} ${version.label} → ${dest} (${files.length} files); a later iterx publish will be marked as forked from it. Next: cd into it, iterx build --json`,
    }, migration.warnings);
  } catch (e) {
    if (!(e instanceof CommunityError)) throw e;
    return communityFailure(e, 'iterx pull', 'check the link, work id or version id and --version label, then retry');
  }
}

/** 版本 id 优先；否则当作作品：--version 按标签，缺省取最新已发布版本。 */
async function resolveVersion(client, id, label) {
  const asVersion = await step('read version', client.request(`/versions/${id}`).catch((e) => { if (e.status === 404) return null; throw e; }));
  if (asVersion) {
    if (label) return { error: usage('--version only applies to a work id or link, not to a version id', 'drop --version or pass the work link') };
    return { version: asVersion, work: null };
  }
  const work = await step('read work', client.request(`/works/${id}`));
  const versions = [...(work.versions ?? [])].sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)));
  const chosen = label ? versions.find((v) => v.label === label) : versions.find((v) => v.state === 'published') ?? versions[0];
  if (!chosen) return { error: fail('VERSION_NOT_FOUND', label ? `work ${work.title} has no version labelled ${label} (has: ${versions.map((v) => v.label).join(', ') || 'none'})` : `work ${work.title} has no pullable version`, { fix: 'iterx work show --work <id> lists the versions', exit: EXIT.USAGE }) };
  return { version: await step('read version', client.request(`/versions/${chosen.id}`)), work };
}

async function checkDest(dest) {
  const info = await stat(dest).catch(() => null);
  if (!info) return null;
  if (!info.isDirectory() || (await readdir(dest)).length) return usage(`${dest} already exists and is not an empty directory`, 'pass a new directory: iterx pull <link> <dir>');
  return null;
}

/** 作品标题 → 目录名；不留路径分隔符与首尾点。 */
function safeName(title) {
  const s = String(title ?? '').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 60);
  return s || null;
}
