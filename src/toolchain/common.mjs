/**
 * [INPUT]: 依赖 node:util、core/output、core/usage、core/boards-meta（metaOnly 零 cli-core 路径）、按需加载的 core/boards、toolchain/project 与 bridge/client。
 * [OUTPUT]: 对外提供 parseCmdArgs、resolveProjectBoard、submitFirmwareJob、withFirmwareWait、pickPort 与 parseDuration。
 * [POS]: toolchain 命令共用参数、板卡和端口解析。固件任务只投递一次，未确认时指引核对原任务。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseArgs } from 'node:util';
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

// 终端看不到桌面任务的中间进度。提醒只说明仍在等结果，不能据此判定任务卡死。
const FIRMWARE_WAIT_NOTICE_MS = 12 * 60_000;

export async function withFirmwareWait(ctx, task, run) {
  if (ctx.signal?.aborted) return fail('CANCELLED', `${task} was cancelled before dispatch`);
  if (ctx.json || !ctx.io?.stderr) return run();
  const notice = setTimeout(() => {
    ctx.io.stderr.write(`Still waiting for ${task}. Do not start a second job.\n`);
  }, FIRMWARE_WAIT_NOTICE_MS);
  notice.unref?.();
  try { return await run(); } finally { clearTimeout(notice); }
}

/** 投递前已做发现与能力检查。投递后即使连接中断也不能确定设备或项目是否已写入。 */
export async function submitFirmwareJob(action, body, ctx) {
  const { call } = await import('../bridge/client.mjs');
  const res = await withFirmwareWait(ctx, `desktop ${action}`, () => call(action, body, { env: ctx.env, signal: ctx.signal }));
  if (!res.ok && (/^(BRIDGE_|CANCELLED$|TIMEOUT$)/.test(res.error.code) || (res.error.details?.jobId && !res.error.details.event))) {
    res.error.fix = `Check the original desktop ${action} job before retrying. The result is unconfirmed.`;
  }
  return res;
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
