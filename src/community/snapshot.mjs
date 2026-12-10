/**
 * [INPUT]: 依赖 node:fs 读取项目根下的可公开文本及 .iterx/verification 历史验收报告。
 * [OUTPUT]: 对外提供 readProjectSnapshot（组装社区 iterx-project-v1 无压缩快照，附 docs/community-source.json 记下的直接来源版本 id；自动将 .iterx/verification/{firmware,simulation,assembly,project}.json 脱敏镜像为 design/verification/<target>.json）与快照常量。
 * [POS]: community 模块的快照边界；筛选规则与桌面端 packages/shared/src/ipc/community-project-snapshot.ts 同构，社区后端仍独立复验。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const SNAPSHOT_FORMAT = 'iterx-project-v1';
export const SNAPSHOT_FILENAME = 'project.iterx-project.json';
export const REQUIRED_FILES = ['iterx.json', 'docs/00-requirement.md', 'docs/01-selection.json', 'board/netlist.json', 'src/main.ino'];
// 与社区后端、桌面端 shared 同值：三维外壳按零件分文件，复杂产品估算 5–10 MB，64 MB 留余量且低于附件 100 MB 上限
export const MAX_FILES = 5000;
export const MAX_BYTES = 64 * 1024 * 1024;
export const MAX_LABEL = `${MAX_BYTES / 1024 / 1024} MB`;
// 三维外壳源码是 design/structure/cad/**/*.mjs；与桌面 shared、社区后端、社区网页同值
export const TEXT_FILE = /\.(json|md|txt|ino|c|cpp|h|hpp|js|mjs|ts|tsx|css|html|yaml|yml|xml)$/i;
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'build', 'out']);
// 制造输出由 board/board.json 一键重新生成、动辄数 MB；design/structure-previous 是三维结构的本机撤销备份。
// 都不是工程内容，不进快照（与桌面端一致）
const DERIVED_DIRS = ['board/cam', 'board/gerber', 'board/jlc', 'design/structure-previous'];
// 社区导入时写下的直接来源版本；再次发布为新作品时据此标注“源于”（与桌面端 COMMUNITY_SOURCE_FILE 同格式）
export const SOURCE_FILE = 'docs/community-source.json';
export const SOURCE_FORMAT = 'iterx-community-source-v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 读出直接来源版本 id；没有或格式不对返回 null，不猜测（与桌面端 communitySourceVersionId 同判定）。 */
function sourceVersionId(files) {
  const record = files.find((f) => f.path === SOURCE_FILE);
  try {
    const v = record ? JSON.parse(record.content) : null;
    return v?.format === SOURCE_FORMAT && typeof v.versionId === 'string' && UUID.test(v.versionId) ? v.versionId : null;
  } catch { return null; }
}

/** 目录（/ 分隔的相对路径）是否可能含可公开文本：隐藏目录、构建产物与制造输出整棵跳过。 */
const publicDir = (path) => path.split('/').every((part) => part && !part.startsWith('.') && !EXCLUDED_DIRS.has(part))
  && !DERIVED_DIRS.some((dir) => path === dir || path.startsWith(`${dir}/`));

/** 深度优先、按名字排序收集文本文件；不跟随符号链接。 */
async function collect(root, prefix, out) {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en-US'))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory() && publicDir(path)) await collect(root, path, out);
    if (!entry.isFile() || entry.name.startsWith('.') || !TEXT_FILE.test(entry.name)) continue;
    if ((await stat(join(root, path))).size > MAX_BYTES) throw new Error(`${path} 超过 ${MAX_LABEL}，不能作为社区项目文本发布`);
    out.push({ path, content: await readFile(join(root, path), 'utf8') });
  }
  return out;
}

const PORTABLE_VERIFICATION_TARGETS = ['firmware', 'simulation', 'assembly', 'project'];

/** 若工程仅存在历史 .iterx/verification/<target>.json 而尚无 design/verification/<target>.json，脱敏 project_path="." 收录进快照。 */
async function appendPortableVerificationMirrors(root, files) {
  const existing = new Set(files.map((f) => f.path));
  for (const target of PORTABLE_VERIFICATION_TARGETS) {
    const portablePath = `design/verification/${target}.json`;
    if (existing.has(portablePath)) continue;
    const sourcePath = join(root, '.iterx', 'verification', `${target}.json`);
    const info = await lstat(sourcePath).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) continue;
    let parsed;
    try {
      parsed = JSON.parse(await readFile(sourcePath, 'utf8'));
    } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.kind !== 'iterx_project_verification') continue;
    const content = `${JSON.stringify({ ...parsed, project_path: '.' })}\n`;
    if (Buffer.byteLength(content) > MAX_BYTES) throw new Error(`${portablePath} 超过 ${MAX_LABEL}，不能作为社区项目文本发布`);
    files.push({ path: portablePath, content });
    existing.add(portablePath);
  }
}

/**
 * 读取项目根，返回快照正文与摘要；缺核心文件、超数量或超大小直接抛错，不做静默裁剪。
 * @param {string} root @returns {Promise<{ content:string, files:string[], bytes:number, sourceVersionId:string|null }>}
 */
export async function readProjectSnapshot(root) {
  const files = await collect(root, '', []);
  await appendPortableVerificationMirrors(root, files);
  const paths = new Set(files.map((f) => f.path));
  const missing = REQUIRED_FILES.filter((p) => !paths.has(p));
  if (missing.length) throw new Error(`项目缺少核心文件：${missing.join('、')}`);
  if (files.length > MAX_FILES) throw new Error(`项目文本文件 ${files.length} 个，超过 ${MAX_FILES} 个，请先移除生成文件和无关资料`);
  const content = JSON.stringify({ format: SNAPSHOT_FORMAT, files });
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_BYTES) {
    const largest = [...files].sort((a, b) => b.content.length - a.content.length).slice(0, 3).map((f) => f.path).join('、');
    throw new Error(`项目文本超过 ${MAX_LABEL}，最大的文件是 ${largest}；请先移除生成文件和无关资料`);
  }
  return { content, files: files.map((f) => f.path), bytes, sourceVersionId: sourceVersionId(files) };
}
