/**
 * `iterx toolchain ensure [--board <id>] [--source auto|firmware] [--check] [--offline]`
 * 一条命令把本机变成可编译/可烧录/可仿真的环境，不需要桌面端、Homebrew、arduino-cli 或登录：
 *   firmware：经 iterb（@iterx/builder）把板卡平台（版本钉桌面端 registry）、编译器、上传与串口工具，以及项目的锁定库闭包
 *             （依赖闸门按 iterx.json firmware.dependencies 精确锁得出，装进 iterb 版本库）装进 $ITERX_HOME/runtime/iterb；
 *             编译器用空草图预热，之后离线可编可烧。
 *   auto（默认）：firmware 全部 + 报告该板的 iterb 仿真能力（data.simulation：引擎、时钟是否受控、能否接电路、设备类型数）；
 *             仿真器本体由 iterb 在第一次 sim run 时按需下载。
 * 依赖闸门拒绝（未锁定的 registry 库、排除名单、架构不符…）→ DEPENDENCY_UNDECLARED，与 build/check 同一份规则。
 * 幂等：已装时不联网；--offline 禁止联网（缺什么报什么）；--check 只报告不安装；--install 为旧参数（等同默认）。
 * --json 时下载/安装进度以 NDJSON 事件写 stderr（见 core/progress.mjs，iterb 的事件转成同一格式），stdout 只有最终信封。
 */
import { ok, fail, EXIT } from '../core/output.mjs';
import { progressReporter } from '../core/progress.mjs';
import { parseCmdArgs, resolveProjectBoard } from '../toolchain/common.mjs';
import { ensureFirmware, simCapabilities, iterbEnvelope, IterError } from '../toolchain/iterb.mjs';
import { dependencyFailure } from '../toolchain/libraries.mjs';

/** --source 的合法值；MCP ensure_toolchain 的 enum 必须与此一致（test/mcp.test.mjs 守住）。 */
export const TOOLCHAIN_SOURCES = Object.freeze(['auto', 'firmware']);

export const command = {
  name: 'toolchain',
  summary: 'Install (or check) a verified, isolated toolchain: board platform, compiler, uploader and the project\'s locked libraries (iterb)',
  usage: [
    'iterx toolchain ensure [--board <id>] [--source auto|firmware] [--check] [--offline] [--json]',
    '  --source  auto (default): firmware toolchain + locked libraries, plus a report of the board\'s iterb simulation capabilities',
    '            firmware: only the build/flash toolchain and libraries',
    '  --check   report what is missing without downloading anything',
    '  --offline never touch the network (fails with the missing list if something is not installed yet)',
    'env: ITERX_HOME (default ~/.iterx; toolchain in $ITERX_HOME/runtime/iterb), ITERB_HOME (overrides that directory)',
  ].join('\n'),
  subcommands: ['ensure'],
};

/** iterb 事件 → iterx 进度事件（同一个 NDJSON 通道）。 */
const toProgress = (id) => (e) => (e.type === 'progress'
  ? { phase: 'download', id: e.label, bytes: e.done, total: e.total, done: e.percent === 100 }
  : { phase: 'toolchain', id, message: e.message });

/** iterb 能力表 → toolchain 报告里的仿真摘要。 */
export function simulationSummary(caps) {
  if (!caps.engine) return { available: false, reason: caps.reason ?? `${caps.fqbn} has no iterb simulator` };
  return {
    available: true, engine: caps.engine, mcu: caps.mcu ?? null, clock: caps.clock ?? null,
    circuit: caps.circuit ?? null, deviceTypes: (caps.deviceTypes ?? []).length,
  };
}

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, { board: { type: 'string' }, install: { type: 'boolean' }, check: { type: 'boolean' }, offline: { type: 'boolean' }, source: { type: 'string' } }, command);
  if (a.error) return a.error;
  const sub = a.positionals[0] ?? 'ensure';
  if (sub !== 'ensure') return fail('USAGE', `unknown subcommand: toolchain ${sub}`, { fix: 'iterx toolchain ensure --board <id>', exit: EXIT.USAGE });
  const source = a.values.source ?? 'auto';
  if (!TOOLCHAIN_SOURCES.includes(source)) return fail('USAGE', `unknown --source ${source}`, { fix: `use --source ${TOOLCHAIN_SOURCES.join('|')} (simulator components are now part of iterb and download on first \`iterx sim run\`)`, exit: EXIT.USAGE });
  const checkOnly = Boolean(a.values.check);
  const offline = Boolean(a.values.offline) || ctx.env.ITERX_OFFLINE === '1';
  const progress = progressReporter(ctx);

  const pb = await resolveProjectBoard(ctx.cwd, a.values.board);
  const board = pb.error ? null : pb.board;
  if (pb.error && a.values.board) return pb.error; // 显式 --board 无效
  const warnings = [];
  if (!board) return fail('BOARD_UNKNOWN', 'no board resolved: the toolchain is installed per board', { fix: 'pass --board <id> (e.g. arduino-uno) or run inside a project', exit: EXIT.USAGE });

  const data = { source, board: { id: board.id, fqbn: board.fqbn, core: board.core, coreVersion: board.coreVersion, chip: board.chip, protocol: board.protocol, desktopBackend: board.desktopBackend }, installed: [], missing: [] };

  const install = !checkOnly && !offline;
  let fw;
  try {
    fw = await ensureFirmware(ctx.env, board, { install, root: pb.inProject ? pb.root : null, onEvent: install ? (e) => progress(toProgress(board.fqbn)(e)) : undefined });
  } catch (e) {
    const envelope = iterbEnvelope(e);
    if (envelope) return envelope;
    if (!(e instanceof IterError)) throw e;
    const code = e.details?.step === 'library' ? 'LIBRARY_INSTALL_FAILED' : 'BUILD_TOOLCHAIN_FAILED';
    return fail(code, `cannot prepare ${board.fqbn} (${e.details?.step ?? 'toolchain'}): ${e.message}`, { fix: e.fix ?? `check the network and rerun: iterx toolchain ensure --board ${board.id}`, details: { code: e.code, step: e.details?.step ?? null }, data, exit: EXIT.ENV });
  }
  if (fw.error) return fw.error;
  if (fw.problem) return dependencyFailure(fw.problem, board);
  Object.assign(data, { build: fw.build, upload: fw.upload ?? null, libraries: fw.libraries });
  data.installed.push(...fw.installed); data.missing.push(...fw.missing);

  // ---- 仿真能力（auto：只报告；平台已就绪才查，不为报告而联网）
  if (source === 'auto' && install) {
    try { data.simulation = simulationSummary(await simCapabilities(ctx.env, board)); } catch (e) {
      const envelope = iterbEnvelope(e);
      if (!envelope && !(e instanceof IterError)) throw e;
      const message = envelope?.error.message ?? e.message;
      data.simulation = { available: false, reason: message, code: envelope?.error.code ?? e.code };
      warnings.push({ code: 'SIM_CAPABILITIES_UNAVAILABLE', message: `cannot read the iterb simulation capabilities: ${message}`, fix: `iterx sim capabilities --board ${board.id}` });
    }
  }

  data.ready = data.missing.length === 0;
  if (board.desktopBackend === 'platformio') warnings.push({ code: 'BACKEND_DIFFERS', message: `desktop app builds ${board.id} with PlatformIO; CLI standalone compiles ${board.core} with iterb` });
  const libMissing = fw.missing.filter((m) => m.kind === 'library');
  if (fw.missing.some((m) => m.kind === 'build')) {
    return fail('TOOLCHAIN_CORE_MISSING', `the iterb toolchain for ${board.fqbn} is not installed${offline ? ' and --offline forbids downloading it' : ''}`, { fix: `iterx toolchain ensure --board ${board.id}`, data, exit: EXIT.ENV });
  }
  if (libMissing.length) {
    return fail('LIBRARY_MISSING', `locked firmware libraries not installed: ${libMissing.map((l) => `${l.id}@${l.version}`).join(', ')}`, { fix: `iterx toolchain ensure --board ${board.id}`, data, details: { missing: libMissing }, exit: EXIT.ENV });
  }
  const sim = data.simulation;
  data.text = [
    `board ${board.id} (${board.fqbn}): compiler iterb ${data.build.platform}${data.upload ? `, uploader ${data.upload.uploader}` : ''}`,
    data.libraries.length ? `libraries: ${data.libraries.map((l) => `${l.name}@${l.version}`).join(', ')}` : null,
    sim ? (sim.available ? `simulator: iterb ${sim.engine} (${sim.clock?.controlled ? 'controlled clock' : 'wall clock'}, circuit ${sim.circuit?.supported ? 'supported' : 'unsupported'})` : `simulator: ${sim.reason}`) : null,
    data.installed.length ? `installed now: ${data.installed.join(', ')}` : 'nothing to install',
  ].filter(Boolean).join('\n');
  return ok(data, warnings);
}
