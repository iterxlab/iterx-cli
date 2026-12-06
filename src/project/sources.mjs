/**
 * [INPUT]: 依赖 node:fs/promises 与 node:crypto，共享桌面端构建回执（apps/desktop/electron/services/compile/）的源码绑定规则。
 * [OUTPUT]: 对外提供 FIRMWARE_SOURCE_ENTRY、FIRMWARE_SOURCE_FILES、COMPANION_SOURCE_EXT、receiptStableJson、
 *           digestFirmwareSource、digestFirmwareSpec、collectCompanionSources、firmwareSourceDigest、sourceFacts 与 compareReceiptSources。
 * [POS]: project 的固件源码摘要唯一真相源：主摘要 sourceDigest 严格等于 sha256(src/main.ino)（与桌面端构建回执逐字节对齐，Blockly 派生缓存与非固件清单字段不触发过期）；
 *        当 src/ 下存在附属 C/C++/汇编源码或本地头文件（CLI-058）时，附加 companionDigest 以在本地头文件变更后准确拦截过期烧录回执。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path, { join } from 'node:path';

export const FIRMWARE_SOURCE_ENTRY = 'src/main.ino';
/** 参与回执主源码摘要的文件（相对项目根），与桌面端一致只有主 sketch。 */
export const FIRMWARE_SOURCE_FILES = Object.freeze([FIRMWARE_SOURCE_ENTRY]);
/** 桌面端派生的 src/ 文件（Blockly 投影等）：不是编译输入，暂存与摘要都忽略。 */
export const DESKTOP_DERIVED_SOURCES = Object.freeze(['src/main.blocks.xml', 'src/main.blockly.xml', 'src/main.blocks.json', 'src/main.blockly.json', 'src/project.blocks.json', 'src/project.functions.ino', 'src/main.blockmap.json']);
/** 随主 sketch 一并暂存与编译的本地头文件/附属源码扩展名（与 iterb sketchFiles 一致）。 */
export const COMPANION_SOURCE_EXT = /\.(c|cc|cpp|cxx|S|s|h|hh|hpp|hxx|tpp|ipp)$/;
export const LOCAL_HEADER_EXT = /\.(h|hh|hpp|hxx|tpp|ipp)$/;
const CODE_EXT = /\.(ino|pde|c|cc|cpp|cxx|S|s|h|hh|hpp|hxx|tpp|ipp)$/;

const sha256 = (v) => createHash('sha256').update(v).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** artifact-contract.ts stableJson（localeCompare 'en-US' 排键）。 */
export function receiptStableJson(value) {
  if (Array.isArray(value)) return `[${value.map(receiptStableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b, 'en-US'))
      .map(([k, v]) => `${JSON.stringify(k)}:${receiptStableJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** digestFirmwareSource：sha256(源码字节)。 */
export function digestFirmwareSource(bytes) { return sha256(bytes); }

/** digestFirmwareSpec：sha256(stableJson(firmware))；firmware 缺失返回 null。 */
export function digestFirmwareSpec(firmware) {
  return isRecord(firmware) ? sha256(receiptStableJson(firmware)) : null;
}

async function walkSrc(dir, root, out = []) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  const subdirs = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) subdirs.push(full);
    else if (e.isFile()) out.push(path.relative(root, full).split(path.sep).join('/'));
  }
  if (subdirs.length) await Promise.all(subdirs.map((d) => walkSrc(d, root, out)));
  return out;
}

/**
 * 读取 src/ 下除 src/main.ino 与桌面派生文件外的附属 C/C++/汇编源码与本地头文件，以及未被纳入的其它 .ino/.pde 文件。
 * @param {string} root 项目根
 * @returns {Promise<{ companions: Array<{path:string, rel:string, bytes:Buffer}>, ignored: string[], localHeaders: Set<string> }>}
 */
export async function collectCompanionSources(root) {
  const all = (await walkSrc(join(root, 'src'), root)).filter((f) => CODE_EXT.test(f) && !FIRMWARE_SOURCE_FILES.includes(f) && !DESKTOP_DERIVED_SOURCES.includes(f)).sort();
  const companionPaths = [];
  const ignored = [];
  for (const f of all) {
    if (COMPANION_SOURCE_EXT.test(f)) companionPaths.push(f);
    else ignored.push(f);
  }
  const readResults = await Promise.all(companionPaths.map(async (f) => {
    const bytes = await readFile(join(root, f)).catch(() => null);
    return bytes ? { path: f, rel: f.slice('src/'.length), bytes } : null;
  }));
  const companions = readResults.filter(Boolean);
  const localHeaders = new Set(companions.filter((c) => LOCAL_HEADER_EXT.test(c.rel)).map((c) => c.rel));
  return { companions, ignored, localHeaders };
}

/**
 * 计算回执源码事实。
 * - sha256 / sourceDigest：src/main.ino 字节的 sha256（与桌面端 receipt.sourceDigest 相同）；main.ino 缺失为 null。
 * - firmwareDigest：iterx.json firmware 段的规范摘要（与桌面端 receipt.firmwareDigest 相同）。
 * - companionDigest：src/ 下附属头文件/源码的排序摘要（无附属文件时为 null）。
 * @param {string} root 项目根
 * @returns {Promise<{ sha256:string|null, sourceDigest:string|null, firmwareDigest:string|null, companionDigest:string|null, files:string[] }>}
 */
export async function firmwareSourceDigest(root) {
  const [main, manifest, { companions }] = await Promise.all([
    readFile(join(root, FIRMWARE_SOURCE_ENTRY)).catch(() => null),
    readFile(join(root, 'iterx.json'), 'utf8').catch(() => null),
    collectCompanionSources(root),
  ]);
  return sourceFacts(main, manifest, companions);
}

/**
 * 由已读到的字节计算源码事实（编译暂存与回执必须用同一份字节，避免“编的是 A、回执记的是 B”）。
 * @param {Uint8Array|null} mainBytes src/main.ino 字节（缺失为 null）
 * @param {string|null} manifestText iterx.json 文本
 * @param {Array<{path:string, bytes:Uint8Array}>} [companions]
 */
export function sourceFacts(mainBytes, manifestText, companions = []) {
  const sourceDigest = mainBytes ? digestFirmwareSource(mainBytes) : null;
  let firmwareDigest = null;
  try { firmwareDigest = digestFirmwareSpec(JSON.parse(manifestText)?.firmware); } catch { /* 无清单 / 非法 JSON */ }
  const companionDigest = companions.length
    ? sha256(companions.map((c) => `${c.path}:${sha256(c.bytes)}`).join('\n'))
    : null;
  const files = sourceDigest ? [...FIRMWARE_SOURCE_FILES, ...companions.map((c) => c.path)] : [];
  return { sha256: sourceDigest, sourceDigest, firmwareDigest, companionDigest, files };
}

/**
 * 回执 vs 当前源码：只比较回执里实际存在的字段（旧 CLI 回执只有 sourceSha256）。
 * @returns {{ fresh:boolean, reasons:string[] }}
 */
export function compareReceiptSources(receipt, current) {
  const reasons = [];
  if (!current.sourceDigest) return { fresh: false, reasons: [`${FIRMWARE_SOURCE_ENTRY} missing`] };
  const recorded = receipt?.sourceDigest ?? receipt?.sourceSha256;
  if (recorded !== current.sourceDigest) reasons.push(`${FIRMWARE_SOURCE_ENTRY} changed since build`);
  if ((receipt?.companionDigest !== undefined || current.companionDigest !== null) && (receipt?.companionDigest ?? null) !== (current.companionDigest ?? null)) {
    reasons.push('src/ companion sources changed since build');
  }
  if (typeof receipt?.firmwareDigest === 'string' && current.firmwareDigest && receipt.firmwareDigest !== current.firmwareDigest) {
    reasons.push('iterx.json firmware target changed since build');
  }
  return { fresh: reasons.length === 0, reasons };
}
