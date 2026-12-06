/**
 * `iterx devices [--board <id>]`：列出串口设备（iterb ports：官方 serial-discovery + 已装平台的 USB 识别），带 VID:PID、猜测板卡，
 * 以及是否与项目 boardId 匹配（true/false/null=无法判断）。
 */
import { ok } from '../core/output.mjs';
import { parseCmdArgs, resolveProjectBoard } from '../toolchain/common.mjs';

export const command = {
  name: 'devices',
  summary: 'List connected boards/serial ports and whether they match the project board',
  usage: 'iterx devices [--board <id>] [--json]',
};

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, { board: { type: 'string' } }, command);
  if (a.error) return a.error;
  const pb = await resolveProjectBoard(ctx.cwd, a.values.board, { allowMissingBoard: !a.values.board });
  if (pb.error && a.values.board) return pb.error;
  const board = pb.error ? null : pb.board;
  const { listPorts } = await import('../toolchain/iterb.mjs');
  const r = await listPorts(ctx.env, board);
  if (r.error) return r.error;
  const ports = r.ports;
  const warnings = [];
  const serial = ports.filter((p) => p.protocol === 'serial');
  if (!serial.length) warnings.push({ code: 'NO_DEVICE', message: 'no serial boards detected', fix: 'connect the board with a data USB cable, then rerun: iterx devices' });
  else if (board && !serial.some((p) => p.matchesProject !== false)) warnings.push({ code: 'BOARD_MISMATCH', message: `no connected board looks like ${board.id}`, fix: 'connect the project board, or change firmware.boardId in iterx.json' });
  const lines = ports.map((p) => `${p.address}\t${p.vidPid ?? '-'}\t${p.guessedBoards.join('|') || '?'}${p.matchesProject === true ? '\t(project board)' : ''}`);
  return ok({ projectBoard: board?.id ?? null, ports, text: lines.length ? lines.join('\n') : 'no ports' }, warnings);
}
