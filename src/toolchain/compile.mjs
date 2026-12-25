/**
 * [INPUT]: 依赖 toolchain/project 的草图暂存、回执与设备构建元数据写盘、project/sources 的源码摘要、toolchain/libraries 的依赖闸门与许可证提示、
 *          toolchain/iterb 的可取消本地编译与 diagnostics 解析、project/migrate 的写锁迁移。
 * [OUTPUT]: 对外提供 compileLocal、adoptDesktopBuild、sizeFromIterb 与 replaceArtifacts。
 * [POS]: toolchain 的本地编译管线：锁内增量暂存 src/main.ino 与附属 C/C++/汇编源码（CLI-058）、过依赖闸门、
 *        经 iterb 在固定构建目录 .iterx/build 编译（激活增量编译与 link.stamp.json 链接戳）、原子更新 build/ 与 build/receipt.json，
 *        并持久化 .iterx/device-build.json 供仿真复用；桌面端在线编出 .iterx-build/firmware-build-receipt.json 时直接验签并同步回执，避免二次编译。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { rm, mkdir, readdir, copyFile, stat, lstat, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import { parseCompilerErrors } from './diagnostics.mjs';
import { renameRetry } from '../core/fsx.mjs';
import { projectLockedFailure } from '../project/load.mjs';
import { withMigratedProject, withMigrationWarnings } from '../project/migrate.mjs';
import { firmwareSourceDigest } from '../project/sources.mjs';
import { stageSketch, sha256File, writeReceipt, writeDeviceBuild, realPathOf, RECEIPT_PATH } from './project.mjs';
import { projectFirmware, resolveProjectDependencies, dependencyFailure, missingHeaders, missingHeaderIssue, buildLicenses, licenseLine } from './libraries.mjs';
import { compile, iterbEnvelope, IterError, ITERB_VERSION } from './iterb.mjs';

/**
 * 本地 iterb 编译并写回执（build/ 与 build/receipt.json）。
 * 成功时在返回信封上附不可枚举属性 `_deviceBuild`，供同进程 `--with-sim` 直接复用。
 * @param {{ env:object, board:any, root:string, signal?:AbortSignal }} o
 */
export async function compileLocal(o) {
  let deviceBuild = null;
  // 项目写锁：并发的本地 build / sync 不会交错替换产物或回执
  try {
    const out = await withMigratedProject(o.root, async (migration) => withMigrationWarnings(await compileLocked(o, (r) => { deviceBuild = r; }), migration));
    if (deviceBuild && out && typeof out === 'object') Object.defineProperty(out, '_deviceBuild', { value: deviceBuild, enumerable: false });
    return out;
  } catch (e) {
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
      fix: first ? `${first.fix}; then rerun: iterx build --json` : 'read details.firstError and details.log (complete output; details.logPath has it on disk), fix the sources, then rerun: iterx build --json',
      details: { errors, log: diagText, ...(e.details.firstError ? { firstError: e.details.firstError } : {}), ...(e.details.logPath ? { logPath: e.details.logPath } : {}) }, data: { boardId: board.id, fqbn: board.fqbn, errors },
    });
  }
  return fail(e.code, e.message, { fix: e.fix, exit: e.exit, details: e.details });
}

async function compileLocked(o, onDeviceBuild) {
  const { board, root, env } = o;
  const staged = await stageSketch(root);
  if (staged.error) return fail('SOURCE_MISSING', staged.error, { fix: 'create src/main.ino (iterx create scaffolds one)', exit: EXIT.USAGE });
  const buildDir = path.join(root, 'build');
  // 固定构建目录 .iterx/build（跨次保留，激活 iterb .o 增量与 link.stamp.json 链接戳）；
  // 成功后只把成品产物复制进 build/ 并保留用户文件（如 wiring.svg）。
  const iterbBuildDir = path.join(root, '.iterx', 'build');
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
    try { r = await compile(env, board, { sketch: staged.sketchDir, buildDir: iterbBuildDir, lockedLibraries: deps.specs, signal: o.signal }); } catch (e) { return iterbEnvelope(e) ?? iterbFailure(e, { staged, board, firmware }); }
    const size = sizeFromIterb(r.size);
    const artifacts = await replaceArtifacts(iterbBuildDir, buildDir, staged.sketchName, root, r.artifacts);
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
    await Promise.all([
      writeReceipt(root, receipt, RECEIPT_PATH),
      writeDeviceBuild(root, r),
    ]);
    onDeviceBuild?.(r);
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
  }
}

/**
 * 桌面端桥接编成功后，复用桌面写入的 `.iterx-build/firmware-build-receipt.json` 与产物同步写入 `build/` 和 `build/receipt.json`，
 * 消除“桌面编一遍 + 本地补回执再编一遍”的双重编译。仅当桌面回执、源码摘要、板卡和全部产物字节 SHA-256 严格一致时采用；否则返回 null 由调用方回退本地编。
 */
export async function adoptDesktopBuild(root, board, desktopInfo = null, lockProject = withMigratedProject) {
  const desktopRoot = path.resolve(root, '.iterx-build');
  const receiptFile = path.join(desktopRoot, 'firmware-build-receipt.json');
  let desktopReceipt;
  try { desktopReceipt = JSON.parse(await readFile(receiptFile, 'utf8')); } catch { return null; }
  if (!desktopReceipt || desktopReceipt.schemaVersion !== 3 || desktopReceipt.compilerEngine !== 'iterb') return null;
  if (desktopReceipt.purpose !== undefined && desktopReceipt.purpose !== 'device') return null;
  if (desktopReceipt.boardId !== board.id || desktopReceipt.data != null) return null;
  if (!Array.isArray(desktopReceipt.files) || !desktopReceipt.files.length) return null;

  try {
    return await lockProject(root, async (migration) => {
      const src = await firmwareSourceDigest(root);
      if (!src.sourceDigest || desktopReceipt.sourceDigest !== src.sourceDigest) return null;
      if ((desktopReceipt.companionDigest ?? null) !== (src.companionDigest ?? null)) return null;
      if (typeof desktopReceipt.firmwareDigest !== 'string' || !src.firmwareDigest || desktopReceipt.firmwareDigest !== src.firmwareDigest) return null;

      const realDesktopRoot = await realPathOf(desktopRoot);
      const checked = await Promise.all(desktopReceipt.files.map(async (f) => {
        if (typeof f?.path !== 'string' || typeof f?.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(f.sha256)) return null;
        const full = path.resolve(root, f.path);
        if (!full.startsWith(desktopRoot + path.sep)) return null;
        const st = await lstat(full).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isFile()) return null;
        const [realFull, actualSha] = await Promise.all([realPathOf(full), sha256File(full).catch(() => null)]);
        if (!realFull.startsWith(realDesktopRoot + path.sep)) return null;
        const expectedSha = f.sha256.toLowerCase();
        if (actualSha !== expectedSha) return null;
        const base = path.basename(f.path);
        const name = base.startsWith('firmware.') ? `main.ino.${base.slice('firmware.'.length)}` : base;
        return { name, path: full, sha256: expectedSha, size: st.size };
      }));
      if (checked.some((x) => !x)) return null;
      const sourceEntries = checked;

      const buildDir = path.join(root, 'build');
      const artifacts = await replaceArtifacts(desktopRoot, buildDir, 'main', root, sourceEntries);
      const plat = Array.isArray(desktopReceipt.resources) ? desktopReceipt.resources.find((x) => x?.kind === 'platform') : null;
      const usedLibs = Array.isArray(plat?.components)
        ? plat.components.map((c) => ({ name: c.id, version: c.version ?? null, location: 'user' }))
        : [];
      const receipt = {
        boardId: board.id,
        fqbn: board.fqbn,
        sourceSha256: src.sha256,
        sourceDigest: src.sourceDigest,
        firmwareDigest: src.firmwareDigest,
        ...(src.companionDigest ? { companionDigest: src.companionDigest } : {}),
        sourceFiles: src.files,
        artifacts,
        toolchain: {
          backend: 'iterb',
          version: desktopReceipt.runtime?.version ?? ITERB_VERSION,
          core: plat?.coordinate ?? `${board.core}@${board.coreVersion}`,
          libraries: usedLibs,
          config: 'desktop',
        },
        createdAt: new Date().toISOString(),
      };
      await writeReceipt(root, receipt, RECEIPT_PATH);
      const licenses = buildLicenses(board.id, usedLibs);
      const libsLine = usedLibs.length ? `\nlibraries ${usedLibs.map((l) => `${l.name}@${l.version}`).join(', ')}` : '';
      const envelope = ok({
        via: 'desktop',
        root,
        receiptPath: RECEIPT_PATH,
        ...receipt,
        receipt: { path: RECEIPT_PATH, state: 'fresh', reasons: [] },
        licenses,
        ...(desktopInfo ? { desktop: desktopInfo } : {}),
        diagnostics: [],
        text: `built ${board.id} (${board.fqbn}) via desktop${libsLine}\n${artifacts.length} artifact(s), receipt ${RECEIPT_PATH}\n${licenseLine(licenses)}`,
      });
      return withMigrationWarnings(envelope, migration);
    });
  } catch (e) {
    const locked = projectLockedFailure(e, root);
    if (locked) return fail(locked.code, locked.message, { fix: locked.fix, exit: EXIT.ENV });
    throw e;
  }
}

/**
 * 新产物逐个原子落入 build/（临时名 + rename），再删旧回执列出、本次没有产出的产物与 <sketch>.ino.*；返回回执 artifacts 列表。
 * 传入 sourceArtifacts（如 iterb r.artifacts）时只收集其中列出的产物并跳过 sha256 相同的重复拷贝，不把 .iterx/build 内部文件带进 build/。
 * 不动 build/ 里用户自己的文件（如 wiring.svg）。调用方持有项目写锁，并在之后写回执。
 * @param {string} outDir @param {string} buildDir @param {string} sketchName
 * @param {string} [root] @param {Array<{name:string, path?:string, sha256?:string, size?:number}>|null} [sourceArtifacts]
 */
export async function replaceArtifacts(outDir, buildDir, sketchName, root = path.dirname(buildDir), sourceArtifacts = null) {
  await mkdir(buildDir, { recursive: true });
  const entries = Array.isArray(sourceArtifacts)
    ? [...sourceArtifacts].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    : (await readdir(outDir, { withFileTypes: true })).filter((x) => x.isFile()).sort((x, y) => (x.name < y.name ? -1 : 1)).map((x) => ({ name: x.name }));
  const fresh = new Set();
  const artifacts = await Promise.all(entries.map(async (e) => {
    const srcPath = e.path ?? path.join(outDir, e.name);
    const dst = path.join(buildDir, e.name);
    const expectedSha = typeof e.sha256 === 'string' ? e.sha256 : null;
    const unchanged = Boolean(expectedSha && existsSync(dst) && (await sha256File(dst).catch(() => null)) === expectedSha);
    if (!unchanged) {
      const tmp = `${dst}.${process.pid}.tmp`;
      await copyFile(srcPath, tmp);
      renameRetry(tmp, dst);
    }
    fresh.add(dst);
    const [sha256, size] = await Promise.all([
      expectedSha ? Promise.resolve(expectedSha) : sha256File(dst),
      typeof e.size === 'number' ? Promise.resolve(e.size) : stat(dst).then((s) => s.size),
    ]);
    return { path: path.relative(root, dst).split(path.sep).join('/'), sha256, size };
  }));
  const stale = [...(await staleArtifacts(buildDir, sketchName, root))].filter((f) => !fresh.has(f));
  if (stale.length) await Promise.all(stale.map((f) => rm(f, { force: true, recursive: true })));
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
