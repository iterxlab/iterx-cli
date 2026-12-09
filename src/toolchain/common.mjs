/**
 * [INPUT]: 依赖 node:util、node:fs、core/output、core/usage、core/boards-meta（metaOnly 零 cli-core 路径）与按需懒加载的 core/boards、toolchain/project，以及按需动态加载的 bridge/client。
 * [OUTPUT]: 对外提供 parseCmdArgs、resolveProjectBoard、tryBridge、pickPort 与 parseDuration。
 * [POS]: toolchain 命令共用逻辑层：参数解析、项目板卡解析、受保护的桌面端桥接委托（ITERX_NO_BRIDGE=1 或桥接禁用/离线回落本地）与 auto 端口选择。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { fail, EXIT } from '../core/output.mjs';
import { usageFor, subOf as firstSub } from '../core/usage.mjs';
import { resolveBoardMeta, boardMetaIds } from '../core/boards-meta.mjs';
import { readManifest, boardIdOf, resolveProjectRoot, realPathOf } from './project.mjs';

/** 解析命令自身参数（全局 flag 被容忍）。command 给了就把用法写进 fix；没给时的 fix 也是真命令（分发器随后校正为被调用的子命令）。 */
export function parseCmdArgs(argv, options, command) {
  const all = { json: { type: 'boolean' }, cwd: { type: 'string' }, verbose: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, ...options };
  try {
    return parseArgs({ args: argv, options: all, allowPositionals: true, strict: true });
  } catch (e) {
    return { error: fail('USAGE', e.message, { exit: EXIT.USAGE, fix: command ? usageFor(command, firstSub(command, argv)) : 'iterx help' }) };
  }
}

/**
 * 确定项目根与板卡：从 cwd 向上找 iterx.json（realpath 归一），--board 优先，否则 iterx.json firmware.boardId。
 * allowMissingBoard=true 时无板卡不加载 core/boards.mjs；metaOnly=true 时直接用 boards-meta.mjs 轻量摘要（供 doctor 在项目目录内也零 cli-core 启动）。
 * @returns {Promise<{ board:any, boardId:string|null, manifest:any, root:string, inProject:boolean } | { error:any }>}
 */
export async function resolveProjectBoard(cwd, boardFlag, { requireManifest = false, allowMissingBoard = false, metaOnly = false } = {}) {
  const found = await resolveProjectRoot(cwd);
  const root = found ?? (await realPathOf(cwd));
  const { manifest, error } = await readManifest(root);
  if (requireManifest && !manifest) {
    return { error: fail(error === 'missing' ? 'NOT_A_PROJECT' : 'MANIFEST_INVALID', error === 'missing' ? `no iterx.json in ${cwd} or its parents` : `iterx.json: ${error}`, { fix: error === 'missing' ? 'cd into an IterxAI project or run: iterx create <dir> --board arduino-uno' : 'fix iterx.json then run: iterx check', exit: EXIT.USAGE }) };
  }
  const key = boardFlag ?? boardIdOf(manifest);
  if (!key) {
    if (allowMissingBoard) return { board: null, boardId: null, manifest, root, inProject: Boolean(found) };
    return { error: fail('BOARD_UNKNOWN', 'no board specified and iterx.json has no firmware.boardId', { fix: `pass --board <id> (one of: ${boardMetaIds().join(', ')}) or set firmware.boardId in iterx.json`, exit: EXIT.USAGE }) };
  }
  if (metaOnly) {
    const meta = resolveBoardMeta(key);
    if (!meta) return { error: fail('BOARD_UNSUPPORTED', `board "${key}" is not in the iterx board map`, { fix: `use one of: ${boardMetaIds().join(', ')}`, exit: EXIT.USAGE }) };
    return { board: meta, boardId: meta.id, manifest, root, inProject: Boolean(found) };
  }
  const { resolveBoard, boardIds } = await import('../core/boards.mjs');
  const board = resolveBoard(key);
  if (!board) return { error: fail('BOARD_UNSUPPORTED', `board "${key}" is not in the iterx board map`, { fix: `use one of: ${boardIds().join(', ')}`, exit: EXIT.USAGE }) };
  return { board, boardId: board.id, manifest, root, inProject: Boolean(found) };
}

/**
 * 受保护地调用桌面端桥接（src/bridge/client.mjs 可能尚不存在或接口不同）。
 * 返回 null 表示桥接不可用，调用方应本地执行。
 * @param {string} action @param {object} body @param {object} env
 */
export async function tryBridge(action, body, env) {
  if (env.ITERX_NO_BRIDGE === '1') return null;
  let mod;
  try {
    const url = new URL('../bridge/client.mjs', import.meta.url);
    if (!existsSync(url)) return null;
    mod = await import(url.href);
  } catch { return null; }
  try {
    const avail = mod.isBridgeAvailable ?? mod.bridgeAvailable ?? mod.isAvailable ?? mod.available;
    if (typeof avail === 'function' && !(await avail({ env }))) return null;
    const call = mod.callBridge ?? mod.bridgeCall ?? mod.call ?? mod.request ?? mod.callDesktop ?? mod.default?.call;
    if (typeof call !== 'function') return null;
    const res = await call(action, body, { env, timeoutMs: 900_000 });
    if (!res || typeof res !== 'object' || !('ok' in res)) return null;
    // 桥接离线类错误 → 回落本地
    if (!res.ok && /BRIDGE_(DISABLED|UNAVAILABLE|UNREACHABLE|OFFLINE|NOT_RUNNING|NOT_FOUND|MISSING|STALE|NO_CONNECTION|FILE_INVALID|FILE_INSECURE|VERSION_UNSUPPORTED)|DESKTOP_(OFFLINE|NOT_RUNNING)|^UNKNOWN_ACTION$/.test(res.error?.code ?? '')) return null;
    return res;
  } catch { return null; }
}

/**
 * 选择端口：显式端口原样；auto → 优先匹配项目板卡，其次唯一候选串口。
 * requireVerified（flash 用）：唯一候选的身份无法确认（matchesProject 为 null，如 CH340 1A86:7523 可能是 7 种板）时
 * 拒绝自动选择，要求显式 --port；devices / monitor 不设，照常选它。
 */
export function pickPort(ports, requested, projectBoard, { requireVerified = false } = {}) {
  if (requested && requested !== 'auto') {
    const p = ports.find((x) => x.address === requested);
    return { port: requested, info: p ?? null };
  }
  const serial = ports.filter((p) => p.protocol === 'serial' || /tty|COM|cu\./.test(p.address ?? ''));
  const exact = serial.filter((p) => p.matchesProject === true);
  if (exact.length === 1) return { port: exact[0].address, info: exact[0] };
  if (exact.length > 1) return { error: fail('PORT_AMBIGUOUS', `${exact.length} connected boards match ${projectBoard?.id}`, { fix: `pick one: iterx flash --port <${exact.map((p) => p.address).join('|')}>`, details: exact, exit: EXIT.USAGE }) };
  const candidates = serial.filter((p) => p.matchesProject !== false && (p.vidPid || p.matchingBoards.length));
  if (candidates.length === 1 && requireVerified && projectBoard) return { error: unverifiedPort(candidates[0], projectBoard) };
  if (candidates.length === 1) return { port: candidates[0].address, info: candidates[0] };
  if (!serial.length) return { error: fail('NO_DEVICE', 'no serial board detected', { fix: 'connect the board over USB (data cable), then run: iterx devices', exit: EXIT.ENV }) };
  if (!candidates.length) return { error: fail('BOARD_MISMATCH', `no connected board matches project board ${projectBoard?.id}`, { fix: 'connect the right board or pass --port <address> explicitly (see: iterx devices)', details: serial, exit: EXIT.ENV }) };
  return { error: fail('PORT_AMBIGUOUS', `several serial ports could be the ${projectBoard?.id}`, { fix: `pass --port explicitly: ${candidates.map((p) => p.address).join(', ')}`, details: candidates, exit: EXIT.USAGE }) };
}

/** 唯一候选端口的板卡身份不确定：flash 不自动选它。 */
function unverifiedPort(p, board) {
  const could = p.guessedBoards?.length ? ` (USB ${p.vidPid ?? 'id'} could be: ${p.guessedBoards.join(', ')})` : '';
  return fail('BOARD_UNVERIFIED', `cannot confirm that the device on ${p.address} is a ${board.id}${could}; refusing to pick it automatically for flashing`, {
    fix: `confirm the board on ${p.address} is the ${board.id}, then: iterx flash --port ${p.address} --json`, details: p, exit: EXIT.ENV,
  });
}

/** "15s" / "500ms" / "2m" / "15" → 毫秒；无单位且 >= 100 视为歧义返回 NaN（调用方报 USAGE）。 */
export function parseDuration(s, defMs) {
  if (s === undefined || s === null || s === '') return defMs;
  const m = String(s).trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/);
  if (!m) return NaN;
  const n = Number(m[1]);
  if (!m[2] && n >= 100) return NaN;
  return Math.round(m[2] === 'ms' ? n : m[2] === 'm' ? n * 60_000 : n * 1000);
}
