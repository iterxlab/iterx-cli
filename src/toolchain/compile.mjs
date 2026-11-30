/**
 * [INPUT]: 依赖 toolchain/project 的草图暂存与回执写盘、toolchain/libraries 的依赖闸门与许可证提示、toolchain/iterb 的本地编译与 diagnostics 解析、project/migrate 的写锁迁移。
 * [OUTPUT]: 对外提供 compileLocal、sizeFromIterb 与 replaceArtifacts。
 * [POS]: toolchain 的本地编译管线：锁内暂存 src/main.ino 与附属 C/C++/汇编源码（CLI-058）、过依赖闸门、经 iterb 编译并原子更新 build/ 与 build/receipt.json。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { rm, mkdir, mkdtemp, readdir, copyFile, stat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import { parseCompilerErrors } from './diagnostics.mjs';
import { renameRetry } from '../core/fsx.mjs';
import { projectLockedFailure } from '../project/load.mjs';
import { withMigratedProject, withMigrationWarnings } from '../project/migrate.mjs';
import { stageSketch, sha256File, writeReceipt, RECEIPT_PATH } from './project.mjs';
import { projectFirmware, resolveProjectDependencies, dependencyFailure, missingHeaders, missingHeaderIssue, buildLicenses, licenseLine } from './libraries.mjs';
import { compile, iterbEnvelope, IterError, ITERB_VERSION } from './iterb.mjs';

/**
 * 本地 iterb 编译并写回执（build/ 与 build/receipt.json）。
 * @param {{ env:object, board:any, root:string }} o
 */
export async function compileLocal(o) {
  // 项目写锁：并发的本地 build / sync 不会交错替换产物或回执
  try { return await withMigratedProject(o.root, async (migration) => withMigrationWarnings(await compileLocked(o), migration)); } catch (e) {
    const locked = projectLockedFailure(e, o.root);
    if (locked) return fail(locked.code, locked.message, { fix: locked.fix, exit: EXIT.ENV });
    throw e;
  }
}

/** iterb 尺寸 → iterx 回执的 {flash, ram}。 */
export function sizeFromIterb(s) {
  const one = (used, max) => (used == null ? undefined : { used, max: max ?? null, percent: max ? Math.round((used / max) * 1000) / 10 : null });
  const out = {}; const flash = one(s?.program, s?.maxProgram); const ram = one(s?.data, s?.maxData);
  if (flash) out.flash = flash;
  if (ram) out.ram = ram;
  return out;
}

/** iterb 的失败 → iterx 信封：缺头文件走依赖闸门（DEPENDENCY_UNDECLARED），其余编译错误走 gcc 诊断，其他原样透传错误码与 fix。 */
function iterbFailure(e, { staged, board, firmware }) {
  if (!(e instanceof IterError)) throw e;
  const diagText = [e.details?.stderr, e.details?.stdout].filter(Boolean).join('\n');
  if (e.code === 'COMMAND_FAILED' && diagText) {
    const headers = missingHeaders(diagText);
    const issue = headers.length ? missingHeaderIssue(staged.allCode ?? staged.code, firmware, headers, staged.localHeaders) : null;
    if (issue) return dependencyFailure(issue, board);
    const errors = parseCompilerErrors(diagText, staged.mapFile).filter((d) => d.severity === 'error');
    const first = errors[0];
    return fail('BUILD_FAILED', first ? `${errors.length} compile error(s); first: ${first.file}:${first.line}:${first.col ?? 0} ${first.message}` : e.message, {
      fix: first ? `${first.fix}; then rerun: iterx build --json` : 'inspect details.log, fix the sources, then rerun: iterx build --json',
      details: { errors, log: diagText.slice(-4000) }, data: { boardId: board.id, fqbn: board.fqbn, errors },
    });
  }
  return fail(e.code, e.message, { fix: e.fix, exit: e.exit, details: e.details });
}

async function compileLocked(o) {
  const { board, root, env } = o;
  const staged = await stageSketch(root);
  if (staged.error) return fail('SOURCE_MISSING', staged.error, { fix: 'create src/main.ino (iterx create scaffolds one)', exit: EXIT.USAGE });
  const buildDir = path.join(root, 'build');
  // 编译到临时目录，成功后只替换旧回执列出的产物，不动 build/ 里用户自己的文件（如 wiring.svg）
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'iterx-build-'));
  const started = Date.now();
  try {
    let manifest = null;
    try { manifest = staged.manifestText ? JSON.parse(staged.manifestText) : null; } catch { /* check 报 iterx.json 语法；这里按无清单处理 */ }
    const spec = projectFirmware(manifest, board);
    if (spec.error) return spec.error;
    const { firmware } = spec;
    const deps = resolveProjectDependencies(staged.allCode ?? staged.code, firmware, { localHeaders: staged.localHeaders });
    if (!deps.ok) return dependencyFailure(deps, board);
    const src = staged.source; // 回执摘要 = 被编译的那份暂存字节
    let r;
    try { r = await compile(env, board, { sketch: staged.sketchDir, outputDir: outDir, lockedLibraries: deps.specs }); } catch (e) { return iterbEnvelope(e) ?? iterbFailure(e, { staged, board, firmware }); }
    const size = sizeFromIterb(r.size);
    const artifacts = await replaceArtifacts(outDir, buildDir, staged.sketchName, root);
    const usedLibs = r.libraries.map((l) => ({ name: l.name, version: l.version || null, location: l.location ?? null }));
    const receipt = {
      boardId: board.id, fqbn: board.fqbn,
      sourceSha256: src.sha256, sourceDigest: src.sourceDigest, firmwareDigest: src.firmwareDigest,
      ...(src.companionDigest ? { companionDigest: src.companionDigest } : {}),
      sourceFiles: src.files,
      artifacts, size,
      toolchain: { backend: 'iterb', version: ITERB_VERSION, core: `${r.platform.id}@${r.platform.version}`, tools: r.tools, libraries: usedLibs, lockedLibraries: deps.specs, config: 'isolated' },
      createdAt: new Date().toISOString(),
    };
    await writeReceipt(root, receipt, RECEIPT_PATH);
    const pct = (x) => (x ? `${x.used}/${x.max ?? '?'} bytes${x.percent != null ? ` (${x.percent}%)` : ''}` : 'n/a');
    const warnings = [];
    if (staged.ignored.length) warnings.push({ code: 'SOURCE_FILES_IGNORED', message: `only src/main.ino (plus companion C/C++ headers and sources) is compiled; other .ino/.pde files ignored: ${staged.ignored.join(', ')}`, fix: 'move that code into src/main.ino or companion .h/.cpp files' });
    if (size.flash?.percent > 90) warnings.push({ code: 'FLASH_NEARLY_FULL', message: `flash ${size.flash.percent}% used`, fix: 'reduce code size (F("...") strings, fewer libraries)' });
    const libsLine = usedLibs.length ? `\nlibraries ${usedLibs.map((l) => `${l.name}@${l.version}`).join(', ')}` : '';
    const licenses = buildLicenses(board.id, usedLibs);
    return ok({
      via: 'local', root, receiptPath: RECEIPT_PATH, ...receipt, licenses, durationMs: Date.now() - started, diagnostics: [],
      text: `built ${board.id} (${board.fqbn}) in ${((Date.now() - started) / 1000).toFixed(1)}s\nflash ${pct(size.flash)}  ram ${pct(size.ram)}${libsLine}\n${artifacts.length} artifact(s), receipt ${RECEIPT_PATH}\n${licenseLine(licenses)}`,
    }, warnings);
  } finally {
    await staged.cleanup();
    await rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 新产物逐个原子落入 build/（临时名 + rename），再删旧回执列出、本次没有产出的产物与 <sketch>.ino.*；返回回执 artifacts 列表。
 * 不动 build/ 里用户自己的文件（如 wiring.svg）。调用方持有项目写锁，并在之后写回执。
 * @param {string} outDir @param {string} buildDir @param {string} sketchName
 */
export async function replaceArtifacts(outDir, buildDir, sketchName, root = path.dirname(buildDir)) {
  await mkdir(buildDir, { recursive: true });
  const artifacts = [];
  const fresh = new Set();
  for (const e of (await readdir(outDir, { withFileTypes: true })).filter((x) => x.isFile()).sort((x, y) => (x.name < y.name ? -1 : 1))) {
    const dst = path.join(buildDir, e.name);
    const tmp = `${dst}.${process.pid}.tmp`;
    await copyFile(path.join(outDir, e.name), tmp);
    renameRetry(tmp, dst);
    fresh.add(dst);
    artifacts.push({ path: path.relative(root, dst).split(path.sep).join('/'), sha256: await sha256File(dst), size: (await stat(dst)).size });
  }
  for (const f of await staleArtifacts(buildDir, sketchName, root)) if (!fresh.has(f)) await rm(f, { force: true, recursive: true });
  return artifacts;
}

/** 旧回执列出的 build/ 内产物 + <sketch>.ino.* 文件。 */
async function staleArtifacts(buildDir, sketchName, root) {
  let old = null;
  try { old = JSON.parse(await readFile(path.join(buildDir, 'receipt.json'), 'utf8')); } catch { /* none */ }
  const stale = new Set();
  for (const a of Array.isArray(old?.artifacts) ? old.artifacts : []) {
    if (typeof a?.path !== 'string') continue;
    const full = path.resolve(root, a.path);
    if (full.startsWith(buildDir + path.sep)) stale.add(full);
  }
  for (const f of await readdir(buildDir)) if (f.startsWith(`${sketchName}.ino.`)) stale.add(path.join(buildDir, f));
  return stale;
}
