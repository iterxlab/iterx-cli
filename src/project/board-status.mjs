/**
 * [INPUT]: 依赖 node:fs/promises 与 node:path 只读检查项目目录下的 board/board.json、board/jlc/iterxai-jlc-ready.zip 与 design/prototype-receipt.json。
 * [OUTPUT]: 对外提供 classifyBoardStatus（纯规则：显式区分 'none' | 'invalid' | 'prototype-only' | 'routed' | 'jlc-ready'）与 readProjectBoardFacts（只读磁盘成板状态摘要）。
 * [POS]: project 的成板透明状态边界，被 commands/board.mjs 与 commands/status.mjs 共用，杜绝把 traces === 0 的仅布局初版混同于已布线或可打板成板。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const BOARD_JSON_REL = 'board/board.json';
export const JLC_ZIP_REL = 'board/jlc/iterxai-jlc-ready.zip';
export const PROTOTYPE_RECEIPT_REL = 'design/prototype-receipt.json';

async function fileSize(abs) {
  try {
    const s = await stat(abs);
    return s.isFile() ? s.size : -1;
  } catch {
    return -1;
  }
}

/**
 * 依据模式、走线数、DRC 错误与 JLC 下单包状态，显式判定成板阶段：
 * - `'none'`: 尚未生成 board/board.json
 * - `'invalid'`: board/board.json 存在但损坏不可解析
 * - `'prototype-only'`: 已布局但无铜皮走线（mode === 'prototype' 或 traceCount === 0），或尚无任何布线/打板产物
 * - `'routed'`: 存在真实走线（traceCount > 0 或已连通网络）但未达到 JLC 可下单（缺 zip、有 DRC error、或制造门禁阻断）
 * - `'jlc-ready'`: 已真实布线（非 0 走线）、无已知 DRC error、无制造阻断且已产出 JLC 下单 zip
 *
 * @param {{
 *   mode?: string,
 *   ok?: boolean,
 *   boardExists?: boolean,
 *   boardInvalid?: boolean,
 *   traceCount?: number | null,
 *   drcErrorCount?: number | null,
 *   jlcZipExists?: boolean,
 *   manufacturingBlocked?: boolean,
 *   routingConnectedNets?: number | null,
 * }} input
 * @returns {{ boardStatus: 'none'|'invalid'|'prototype-only'|'routed'|'jlc-ready', traceCount: number | null, jlcReady: boolean }}
 */
export function classifyBoardStatus({
  mode,
  ok = true,
  boardExists = false,
  boardInvalid = false,
  traceCount = null,
  drcErrorCount = null,
  jlcZipExists = false,
  manufacturingBlocked = false,
  routingConnectedNets = null,
} = {}) {
  if (boardInvalid) return { boardStatus: 'invalid', traceCount: 0, jlcReady: false };
  if (!boardExists) return { boardStatus: 'none', traceCount: 0, jlcReady: false };
  if (mode === 'prototype') return { boardStatus: 'prototype-only', traceCount: 0, jlcReady: false };
  const normalizedTraces = typeof traceCount === 'number' && Number.isFinite(traceCount) && traceCount >= 0
    ? Math.floor(traceCount)
    : null;
  if (normalizedTraces === 0) {
    return { boardStatus: 'prototype-only', traceCount: 0, jlcReady: false };
  }
  const hasDrcErrors = typeof drcErrorCount === 'number' && drcErrorCount > 0;
  const hasRoutingEvidence = (normalizedTraces !== null && normalizedTraces > 0)
    || (typeof routingConnectedNets === 'number' && routingConnectedNets > 0)
    || Boolean(jlcZipExists);
  if (!hasRoutingEvidence) {
    return { boardStatus: 'prototype-only', traceCount: normalizedTraces ?? 0, jlcReady: false };
  }
  const jlcReady = Boolean(jlcZipExists && ok !== false && !manufacturingBlocked && !hasDrcErrors);
  return {
    boardStatus: jlcReady ? 'jlc-ready' : 'routed',
    traceCount: normalizedTraces,
    jlcReady,
  };
}

/**
 * 只读检查项目磁盘上的 PCB 成板事实（board/board.json、board/jlc/iterxai-jlc-ready.zip、design/prototype-receipt.json）。
 * 绝不写盘、绝不抛错。
 * @param {string} root
 */
export async function readProjectBoardFacts(root) {
  const boardAbs = join(root, BOARD_JSON_REL);
  const jlcAbs = join(root, JLC_ZIP_REL);
  const protoAbs = join(root, PROTOTYPE_RECEIPT_REL);
  const [jlcSize, protoSize, boardRead] = await Promise.all([
    fileSize(jlcAbs),
    fileSize(protoAbs),
    readFile(boardAbs, 'utf8').then((raw) => ({ raw, error: null }), (error) => ({ raw: null, error })),
  ]);
  const hasJlcZip = jlcSize > 0;
  const hasPrototypeReceipt = protoSize >= 0;

  if (boardRead.error) {
    if (boardRead.error?.code === 'ENOENT') {
      return {
        boardStatus: 'none',
        traceCount: 0,
        viaCount: 0,
        drcErrorCount: null,
        jlcReady: false,
        hasBoardFile: false,
        boardInvalid: false,
        hasJlcZip,
        hasPrototypeReceipt,
      };
    }
    return {
      boardStatus: 'invalid',
      traceCount: 0,
      viaCount: 0,
      drcErrorCount: null,
      jlcReady: false,
      hasBoardFile: true,
      boardInvalid: true,
      hasJlcZip,
      hasPrototypeReceipt,
    };
  }
  const raw = boardRead.raw;

  let board;
  try {
    board = JSON.parse(raw);
  } catch {
    board = null;
  }
  if (!board || typeof board !== 'object' || Array.isArray(board)) {
    return {
      boardStatus: 'invalid',
      traceCount: 0,
      viaCount: 0,
      drcErrorCount: null,
      jlcReady: false,
      hasBoardFile: true,
      boardInvalid: true,
      hasJlcZip,
      hasPrototypeReceipt,
    };
  }

  const traceCount = Array.isArray(board.traces)
    ? board.traces.length
    : (Array.isArray(board.tracks) ? board.tracks.length : 0);
  const viaCount = Array.isArray(board.vias) ? board.vias.length : 0;
  const issues = Array.isArray(board.drcResult?.issues) ? board.drcResult.issues : null;
  const drcErrorCount = issues ? issues.filter((i) => i?.severity === 'error').length : null;
  const classified = classifyBoardStatus({
    boardExists: true,
    boardInvalid: false,
    traceCount,
    drcErrorCount,
    jlcZipExists: hasJlcZip,
  });

  return {
    ...classified,
    viaCount,
    drcErrorCount,
    hasBoardFile: true,
    boardInvalid: false,
    hasJlcZip,
    hasPrototypeReceipt,
  };
}
