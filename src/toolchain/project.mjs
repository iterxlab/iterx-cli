/**
 * [INPUT]: 依赖 node:fs/crypto、按需懒加载的 core/boards 板卡解析、project/sources 的固件源码摘要与附属源码收集、core/fsx 的原子写与 project/load 的项目根定位。
 * [OUTPUT]: 对外提供 RECEIPT_PATH、DEVICE_BUILD_PATH、DESKTOP_DERIVED_SOURCES、readManifest、boardIdOf、sha256File、resolveProjectRoot、
 *           realPathOf、sourceSha256、receiptSourceState、collectArtifacts、writeReceipt、readReceipt、verifyReceipt、
 *           writeDeviceBuild、readDeviceBuild 与 stageSketch（固定暂存目录 .iterx/stage/main + 字节比对增量写盘与旧文件清理）。
 * [POS]: toolchain 的项目文件与草图暂存边界：把 src/main.ino 与 src/ 下的本地头文件/附属 C·C++·汇编文件增量暂存为固定目录 .iterx/stage/main（CLI-058），
 *        内容未变时跳过 writeFile 保留原 mtime 以跨次命中 iterb 编译/发现/链接戳缓存；并统一读写和校验 build/receipt.json 构建回执与 .iterx/device-build.json 设备构建身份。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { readFile, readdir, rm, stat, writeFile, mkdir, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  firmwareSourceDigest,
  compareReceiptSources,
  sourceFacts,
  collectCompanionSources,
  FIRMWARE_SOURCE_ENTRY,
  DESKTOP_DERIVED_SOURCES,
} from '../project/sources.mjs';
import { writeAtomic } from '../core/fsx.mjs';
import { findProjectRoot } from '../project/load.mjs';

const fqbnBase = (fqbn) => String(fqbn ?? '').split(':').slice(0, 3).join(':');

export { DESKTOP_DERIVED_SOURCES, collectCompanionSources };

export const RECEIPT_PATH = 'build/receipt.json';
export const DEVICE_BUILD_PATH = '.iterx/device-build.json';

/** @param {string} cwd */
export async function readManifest(cwd) {
  const p = path.join(cwd, 'iterx.json');
  if (!existsSync(p)) return { manifest: null, path: p, error: 'missing' };
  try { return { manifest: JSON.parse(await readFile(p, 'utf8')), path: p, error: null }; } catch (e) { return { manifest: null, path: p, error: `invalid JSON: ${e.message}` }; }
}

export function boardIdOf(manifest) {
  return manifest?.firmware?.boardId ?? manifest?.boardId ?? manifest?.board ?? null;
}

async function walk(dir, base, out) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  const subdirs = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) subdirs.push(full);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  if (subdirs.length) await Promise.all(subdirs.map((d) => walk(d, base, out)));
  return out;
}

export async function sha256File(p) {
  return createHash('sha256').update(await readFile(p)).digest('hex');
}

/**
 * 从 start 向上找含 iterx.json 的目录并 realpath（/tmp 与 /private/tmp 等符号链接归一）；找不到返回 null。
 * @param {string} start @returns {Promise<string|null>}
 */
export async function resolveProjectRoot(start) {
  const root = await findProjectRoot(start);
  if (!root) return null;
  try { return await realpath(root); } catch { return root; }
}

/** realpath，失败时退回 path.resolve。 */
export async function realPathOf(p) {
  try { return await realpath(p); } catch { return path.resolve(p); }
}

/**
 * 源码摘要（共享规则，见 src/project/sources.mjs）：sha256 = src/main.ino 字节摘要；另含 firmwareDigest。
 * src/main.blocks.* 等桌面端派生文件、docs/、board/ 与 iterx.json 非 firmware 字段都不影响摘要。
 * @param {string} cwd 项目根 @returns {Promise<{ sha256:string|null, sourceDigest:string|null, firmwareDigest:string|null, files:string[] }>}
 */
export async function sourceSha256(cwd) {
  return firmwareSourceDigest(cwd);
}

/**
 * 回执源码新鲜度（只比较源码，不碰产物）：桥接 build/sim 之后用来报告桌面端写入是否让回执过期。
 * @returns {Promise<{ state:'missing'|'invalid'|'fresh'|'stale', reasons:string[] }>}
 */
export async function receiptSourceState(cwd) {
  const receipt = await readReceipt(cwd);
  if (!receipt) return { state: 'missing', reasons: [`no ${RECEIPT_PATH}`] };
  if (receipt.invalid) return { state: 'invalid', reasons: [`${RECEIPT_PATH} is unreadable`] };
  const cmp = compareReceiptSources(receipt, await firmwareSourceDigest(cwd));
  return { state: cmp.fresh ? 'fresh' : 'stale', reasons: cmp.reasons };
}

/** build/ 下的产物（排除 receipt.json）。 */
export async function collectArtifacts(cwd) {
  const buildDir = path.join(cwd, 'build');
  const files = (await walk(buildDir, cwd, [])).filter((f) => f !== RECEIPT_PATH).sort();
  return Promise.all(files.map(async (f) => {
    const full = path.join(cwd, f);
    const [sha256, st] = await Promise.all([sha256File(full), stat(full)]);
    return { path: f, sha256, size: st.size };
  }));
}

/** 原子写回执（读者只会看到旧回执或新回执）。rel 默认主回执，仿真变体传 build/simulation/receipt.json。 */
export async function writeReceipt(cwd, receipt, rel = RECEIPT_PATH) {
  writeAtomic(path.join(cwd, rel), JSON.stringify(receipt, null, 2) + '\n');
}

/** 一次读取回执字节：解析结果与这份字节的 sha256 同源（flash 上报的回执摘要就是被校验的那份）。 */
async function readReceiptBytes(cwd) {
  const bytes = await readFile(path.join(cwd, RECEIPT_PATH)).catch(() => null);
  if (!bytes) return { receipt: null, sha256: null };
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try { return { receipt: JSON.parse(bytes.toString('utf8')), sha256 }; } catch { return { receipt: { invalid: true }, sha256 }; }
}

export async function readReceipt(cwd) {
  return (await readReceiptBytes(cwd)).receipt;
}

/**
 * 校验回执：存在、源码未变、产物 sha 匹配、板卡一致。
 * receiptSha256 是被校验的同一份回执字节的摘要（只读一次）。
 * @returns {Promise<{ ok:true, receipt:any, receiptSha256:string } | { ok:false, code:string, message:string, details?:any }>}
 */
export async function verifyReceipt(cwd, boardOrId) {
  const board = typeof boardOrId === 'string' ? (await import('../core/boards.mjs')).resolveBoard(boardOrId) : boardOrId ?? null;
  const boardId = typeof boardOrId === 'string' ? boardOrId : board?.id ?? null;
  const { receipt, sha256: receiptSha256 } = await readReceiptBytes(cwd);
  if (!receipt) return { ok: false, code: 'RECEIPT_MISSING', message: `no ${RECEIPT_PATH}; firmware has not been built` };
  if (receipt.invalid || !Array.isArray(receipt.artifacts)) return { ok: false, code: 'RECEIPT_INVALID', message: `${RECEIPT_PATH} is unreadable or malformed` };
  const src = await firmwareSourceDigest(cwd);
  const cmp = compareReceiptSources(receipt, src);
  if (!cmp.fresh) return { ok: false, code: 'RECEIPT_STALE', message: `firmware sources changed since the last build (${cmp.reasons.join('; ')})`, details: { reasons: cmp.reasons, receiptSourceSha256: receipt.sourceDigest ?? receipt.sourceSha256 ?? null, currentSourceSha256: src.sha256, receiptFirmwareDigest: receipt.firmwareDigest ?? null, currentFirmwareDigest: src.firmwareDigest } };
  if (typeof receipt.boardId !== 'string' || !receipt.boardId) return { ok: false, code: 'RECEIPT_INVALID', message: `${RECEIPT_PATH} has no boardId` };
  if (board && typeof receipt.fqbn === 'string' && fqbnBase(receipt.fqbn) !== fqbnBase(board.fqbn)) return { ok: false, code: 'RECEIPT_STALE', message: `receipt fqbn ${receipt.fqbn} does not match project board ${board.id} (${board.fqbn})` };
  if (boardId && receipt.boardId !== boardId) return { ok: false, code: 'RECEIPT_STALE', message: `receipt was built for ${receipt.boardId} but project board is ${boardId}` };
  const buildDir = path.resolve(cwd, 'build');
  const resolved = [];
  for (const a of receipt.artifacts) {
    if (typeof a?.path !== 'string' || typeof a.sha256 !== 'string') return { ok: false, code: 'RECEIPT_INVALID', message: `${RECEIPT_PATH} artifact entries need path and sha256` };
    const full = path.resolve(cwd, a.path);
    if (!full.startsWith(buildDir + path.sep)) return { ok: false, code: 'RECEIPT_INVALID', message: `artifact path escapes build/: ${a.path}` };
    resolved.push({ a, full });
  }
  const checks = await Promise.all(resolved.map(async ({ a, full }) => {
    try {
      const actual = await sha256File(full);
      return actual === a.sha256 ? null : { path: a.path, reason: 'sha256 mismatch' };
    } catch (e) {
      if (e?.code === 'ENOENT') return { path: a.path, reason: 'missing' };
      throw e;
    }
  }));
  const mismatched = checks.filter(Boolean);
  if (mismatched.length) return { ok: false, code: 'ARTIFACT_MISMATCH', message: `build artifacts do not match the receipt (${mismatched.map((m) => `${m.path}: ${m.reason}`).join(', ')})`, details: mismatched };
  if (!receipt.artifacts.length) return { ok: false, code: 'RECEIPT_INVALID', message: 'receipt lists no artifacts' };
  return { ok: true, receipt, receiptSha256 };
}

/** 原子写设备构建元数据（供同进程/跨进程仿真零重编复用）；只保留 adoptDeviceBuild 所需字段。 */
export async function writeDeviceBuild(root, r) {
  if (!r || !r.identity || !r.buildDir || !Array.isArray(r.artifacts)) return;
  const payload = {
    identity: r.identity,
    buildDir: r.buildDir,
    platform: r.platform ? { id: r.platform.id, version: r.platform.version } : null,
    artifacts: r.artifacts.map((a) => ({
      name: a.name,
      path: a.path,
      sha256: a.sha256,
      ...(a.size != null ? { size: a.size } : {}),
    })),
    ...(r.data ? { data: r.data } : {}),
  };
  writeAtomic(path.join(root, DEVICE_BUILD_PATH), JSON.stringify(payload, null, 2) + '\n');
}

/** 读取最近一次本地设备构建元数据；缺失或畸形返回 null。 */
export async function readDeviceBuild(root) {
  try {
    const parsed = JSON.parse(await readFile(path.join(root, DEVICE_BUILD_PATH), 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.identity && Array.isArray(parsed.artifacts) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeFileIfChanged(file, bytes) {
  const existing = await readFile(file).catch(() => null);
  if (existing && existing.equals(bytes)) return false;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return true;
}

/** 清理目标暂存目录下不再存在于 expectedFiles 的旧文件与空目录（不删根目录自身）。 */
async function pruneSketchStage(dir, base, expectedFiles) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return true; }
  const kept = await Promise.all(entries.map(async (e) => {
    const full = path.join(dir, e.name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (e.isSymbolicLink()) {
      await rm(full, { recursive: true, force: true });
      return false;
    }
    if (e.isDirectory()) {
      if (expectedFiles.has(rel)) {
        await rm(full, { recursive: true, force: true });
        return false;
      }
      const childEmpty = await pruneSketchStage(full, base, expectedFiles);
      if (childEmpty) { await rm(full, { recursive: true, force: true }); return false; }
      return true;
    }
    if (!expectedFiles.has(rel)) {
      await rm(full, { force: true });
      return false;
    }
    return true;
  }));
  return !kept.some(Boolean);
}

/**
 * 把 src/main.ino 与 src/ 下的本地头文件/附属 C·C++·汇编文件增量暂存到固定目录 .iterx/stage/main/（CLI-058），
 * 让编译/仿真输入与回执摘要同源；内容字节完全相同时跳过 writeFile 保留原 mtime，并清理已移除的旧文件/空目录。
 * src/ 下其它 .ino/.pde 文件不参与编译，以 ignored 列出供调用方告警。
 * source 是由暂存的同一份字节（+ 同时读取的 iterx.json）算出的源码事实，回执直接用它，不再回读工作区。
 * code 是 src/main.ino 文本，allCode 汇总 main.ino 与全部暂存附属源码文本，localHeaders 为本地头文件相对路径集合。
 * @returns {Promise<{ sketchDir:string, sketchName:string, code:string, allCode:string, localHeaders:Set<string>, companions:string[], manifestText:string|null, mapFile:(f:string)=>string, ignored:string[], source:{sha256:string|null, sourceDigest:string|null, firmwareDigest:string|null, companionDigest:string|null, files:string[]}, cleanup:()=>Promise<void> } | { error:string }>}
 */
export async function stageSketch(cwd) {
  const srcDir = path.join(cwd, 'src');
  if (!existsSync(srcDir)) return { error: 'missing src/ directory' };
  if (!existsSync(path.join(cwd, FIRMWARE_SOURCE_ENTRY))) return { error: `no ${FIRMWARE_SOURCE_ENTRY} (the firmware entry; other .ino names are not built)` };
  const sketchName = path.basename(FIRMWARE_SOURCE_ENTRY, '.ino');
  const stageBase = path.join(cwd, '.iterx', 'stage');
  await mkdir(stageBase, { recursive: true });
  const realBase = await realPathOf(stageBase);
  const sketchDir = path.join(realBase, sketchName);
  await mkdir(sketchDir, { recursive: true });
  const [main, manifest, { companions, ignored, localHeaders }] = await Promise.all([
    readFile(path.join(cwd, FIRMWARE_SOURCE_ENTRY)),
    readFile(path.join(cwd, 'iterx.json'), 'utf8').catch(() => null),
    collectCompanionSources(cwd),
  ]);
  const mainRel = path.relative('src', FIRMWARE_SOURCE_ENTRY).split(path.sep).join('/');
  const expectedFiles = new Map([[mainRel, main]]);
  for (const comp of companions) expectedFiles.set(comp.rel, comp.bytes);
  await pruneSketchStage(sketchDir, sketchDir, expectedFiles);
  await Promise.all([...expectedFiles].map(([rel, bytes]) => writeFileIfChanged(path.join(sketchDir, ...rel.split('/')), bytes)));
  const code = main.toString('utf8');
  const allCode = [code, ...companions.map((c) => c.bytes.toString('utf8'))].join('\n');
  // gcc 诊断里的路径分隔符因平台而异（Windows 上 iterb/gcc 报 D:/Temp/... 正斜杠）：两边都按正斜杠比较，
  // Windows 盘符路径大小写不敏感；同时兼容未 realpath 的 cwd 路径与 macOS /private 前缀。
  const slash = (p) => p.replace(/\\/g, '/');
  const unresolvedSketchDir = path.join(path.resolve(cwd), '.iterx', 'stage', sketchName);
  const prefixes = [...new Set([sketchDir, unresolvedSketchDir, sketchDir.replace(/^\/private/, '')].map(slash))];
  const same = process.platform === 'win32' ? (a, b) => a.toLowerCase() === b.toLowerCase() : (a, b) => a === b;
  const mapFile = (f) => {
    const file = slash(f);
    for (const pre of prefixes) if (same(file.slice(0, pre.length + 1), pre + '/')) return 'src/' + file.slice(pre.length + 1);
    return f;
  };
  return {
    sketchDir,
    sketchName,
    mapFile,
    ignored,
    companions: companions.map((c) => c.path),
    localHeaders,
    source: sourceFacts(main, manifest, companions),
    code,
    allCode,
    manifestText: manifest,
    cleanup: async () => {},
  };
}
