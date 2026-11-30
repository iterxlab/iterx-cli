/**
 * [INPUT]: 依赖 node:fs/crypto、core/boards 的板卡解析、project/sources 的固件源码摘要与附属源码收集、core/fsx 的原子写与 project/load 的项目根定位。
 * [OUTPUT]: 对外提供 RECEIPT_PATH、DESKTOP_DERIVED_SOURCES、readManifest、boardIdOf、sha256File、resolveProjectRoot、
 *           realPathOf、sourceSha256、receiptSourceState、collectArtifacts、writeReceipt、readReceipt、verifyReceipt 与 stageSketch。
 * [POS]: toolchain 的项目文件与草图暂存边界：把 src/main.ino 与 src/ 下的本地头文件/附属 C·C++·汇编文件一并暂存为标准 Arduino sketch 目录（CLI-058），
 *        并统一读写和校验 build/receipt.json 构建回执。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveBoard, fqbnBase } from '../core/boards.mjs';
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

export { DESKTOP_DERIVED_SOURCES, collectCompanionSources };

export const RECEIPT_PATH = 'build/receipt.json';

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
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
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
  const out = [];
  for (const f of files) {
    const full = path.join(cwd, f);
    out.push({ path: f, sha256: await sha256File(full), size: (await stat(full)).size });
  }
  return out;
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
  const board = typeof boardOrId === 'string' ? resolveBoard(boardOrId) : boardOrId ?? null;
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
  const mismatched = [];
  const buildDir = path.resolve(cwd, 'build');
  for (const a of receipt.artifacts) {
    if (typeof a?.path !== 'string' || typeof a.sha256 !== 'string') return { ok: false, code: 'RECEIPT_INVALID', message: `${RECEIPT_PATH} artifact entries need path and sha256` };
    const full = path.resolve(cwd, a.path);
    if (!full.startsWith(buildDir + path.sep)) return { ok: false, code: 'RECEIPT_INVALID', message: `artifact path escapes build/: ${a.path}` };
    if (!existsSync(full)) { mismatched.push({ path: a.path, reason: 'missing' }); continue; }
    if ((await sha256File(full)) !== a.sha256) mismatched.push({ path: a.path, reason: 'sha256 mismatch' });
  }
  if (mismatched.length) return { ok: false, code: 'ARTIFACT_MISMATCH', message: `build artifacts do not match the receipt (${mismatched.map((m) => `${m.path}: ${m.reason}`).join(', ')})`, details: mismatched };
  if (!receipt.artifacts.length) return { ok: false, code: 'RECEIPT_INVALID', message: 'receipt lists no artifacts' };
  return { ok: true, receipt, receiptSha256 };
}

/**
 * 把 src/main.ino 与 src/ 下的本地头文件/附属 C·C++·汇编文件复制到临时目录 <tmp>/main/（CLI-058），
 * 让编译/仿真输入与回执摘要同源；src/ 下其它 .ino/.pde 文件不参与编译，以 ignored 列出供调用方告警。
 * source 是由暂存的同一份字节（+ 同时读取的 iterx.json）算出的源码事实，回执直接用它，不再回读工作区。
 * code 是 src/main.ino 文本，allCode 汇总 main.ino 与全部暂存附属源码文本，localHeaders 为本地头文件相对路径集合。
 * @returns {Promise<{ sketchDir:string, sketchName:string, code:string, allCode:string, localHeaders:Set<string>, companions:string[], manifestText:string|null, mapFile:(f:string)=>string, ignored:string[], source:{sha256:string|null, sourceDigest:string|null, firmwareDigest:string|null, companionDigest:string|null, files:string[]}, cleanup:()=>Promise<void> } | { error:string }>}
 */
export async function stageSketch(cwd) {
  const srcDir = path.join(cwd, 'src');
  if (!existsSync(srcDir)) return { error: 'missing src/ directory' };
  if (!existsSync(path.join(cwd, FIRMWARE_SOURCE_ENTRY))) return { error: `no ${FIRMWARE_SOURCE_ENTRY} (the firmware entry; other .ino names are not built)` };
  const sketchName = path.basename(FIRMWARE_SOURCE_ENTRY, '.ino');
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'iterx-sketch-')));
  const sketchDir = path.join(tmp, sketchName);
  await mkdir(sketchDir, { recursive: true });
  const [main, manifest, { companions, ignored, localHeaders }] = await Promise.all([
    readFile(path.join(cwd, FIRMWARE_SOURCE_ENTRY)),
    readFile(path.join(cwd, 'iterx.json'), 'utf8').catch(() => null),
    collectCompanionSources(cwd),
  ]);
  await writeFile(path.join(sketchDir, path.relative('src', FIRMWARE_SOURCE_ENTRY)), main);
  for (const comp of companions) {
    const dst = path.join(sketchDir, comp.rel);
    await mkdir(path.dirname(dst), { recursive: true });
    await writeFile(dst, comp.bytes);
  }
  const code = main.toString('utf8');
  const allCode = [code, ...companions.map((c) => c.bytes.toString('utf8'))].join('\n');
  // gcc 诊断里的路径分隔符因平台而异（Windows 上 iterb/gcc 报 D:/Temp/... 正斜杠）：两边都按正斜杠比较，
  // Windows 盘符路径大小写不敏感。
  const slash = (p) => p.replace(/\\/g, '/');
  const prefixes = [sketchDir, sketchDir.replace(/^\/private/, '')].map(slash);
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
    cleanup: () => rm(tmp, { recursive: true, force: true }),
  };
}
