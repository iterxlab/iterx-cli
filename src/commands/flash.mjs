/**
 * [INPUT]: 依赖 toolchain 的板卡与回执核验、bridge/client 的桌面能力发现和 iterb 上传接口。
 * [OUTPUT]: `iterx flash [--port auto|<addr>] [--board <id>] [--local] [--force-board]` 只烧录 build/receipt.json 指向且 sha256 匹配的产物。
 * [POS]: commands 的固件写入入口。桌面端接手后仅等回执，断线或停止等待不得重放写入。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 * 项目根从 cwd 向上找 iterx.json（realpath）。回执缺失/过期 → RECEIPT_MISSING/RECEIPT_STALE；可识别时校验已连接板卡与项目 boardId 一致。
 * 项目写锁内只读一次回执并把产物快照到临时目录（复核 sha256），之后经 iterb 只烧快照（平台上传配方，avrdude / esptool / bossac…）。
 * --port auto 时唯一候选端口身份不确定（如 CH340 可能是多种板）→ BOARD_UNVERIFIED，要求显式 --port（--force-board 跳过）。
 * 本地上传保留调用方传入的取消信号；等候时间只触发终端提示。
 *
 * 桥接：只有桌面端在 ping 中声明 `flash.artifact` 能力（能烧录调用方指定、按 sha256 校验的产物）时才委托桌面端：
 *   --port auto 先经桥接 devices 解析端点并做板卡身份核对（本机 iterb ports 提供 VID:PID），
 *   再发 flashArtifactArgs 构造的 flash {path, port, boardId, fqbn, artifact:{path,sha256}, artifacts, receipt:{path,sha256,sourceSha256?}}
 *   （桌面合同 IterxCliBridgeFlashArgsSchema；可选字段缺失时省略、绝不发 null——artifact 为 null 时桌面端会退回“重新编译再烧录”）。
 * 未声明该能力的旧桌面端 flash 会自行重新编译项目、不接受指定产物，所以保持本地烧录，并在 data.bridge 与 FLASH_LOCAL_ONLY 警告中说明。
 */
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import { ok, fail, EXIT } from '../core/output.mjs';
import { withProjectLock, projectLockedFailure } from '../project/load.mjs';
import { parseCmdArgs, resolveProjectBoard, pickPort, submitFirmwareJob, withFirmwareWait } from '../toolchain/common.mjs';
import { verifyReceipt, stageSketch, sha256File, RECEIPT_PATH } from '../toolchain/project.mjs';
import { discover, call } from '../bridge/client.mjs';

const req = createRequire(import.meta.url);

export const command = {
  name: 'flash',
  summary: 'Upload the verified build (build/receipt.json) to the connected board',
  usage: 'iterx flash [--port auto|<address>] [--board <id>] [--local] [--force-board] [--json]',
};

/** 桌面端声明可烧录指定产物的能力名（ping data.features）。 */
export const BRIDGE_FLASH_ARTIFACT_FEATURE = 'flash.artifact';
const LOCAL_ONLY_REASON = 'the desktop flash action rebuilds the project itself and cannot be pinned to the build/receipt.json artifact (sha256), so iterx flashes locally';

/** 回执中要烧录的主产物：AVR 取非 bootloader 的 .hex，ESP 取应用 .bin。 */
export function primaryArtifact(artifacts) {
  const pick = (re) => artifacts.find((a) => re.test(a.path) && !/bootloader|partitions|boot_app0|merged/i.test(a.path));
  return pick(/\.hex$/i) ?? pick(/\.bin$/i) ?? artifacts[0] ?? null;
}

/**
 * 桥接 devices 端点 → pickPort 端口形状，身份来自本机 board list（同地址）或端点自带的 vidPid/boardId。
 * @param {any[]} endpoints @param {any[]} localPorts @param {any} board
 */
export function endpointsToPorts(endpoints, localPorts, board) {
  return endpoints.map((ep) => {
    const id = ep?.ref?.id ?? ep?.id ?? ep?.address;
    const local = localPorts.find((p) => p.address === id);
    if (local) return { ...local, address: id, protocol: ep?.ref?.transport ?? local.protocol, label: ep?.label ?? local.label };
    const vidPid = typeof ep?.vidPid === 'string' ? ep.vidPid.toUpperCase() : null;
    const guessed = ep?.boardId ? [ep.boardId] : vidPid ? req('../core/boards.mjs').guessBoardsByUsb(...vidPid.split(':')).map((b) => b.id) : [];
    let matchesProject = null;
    if (board && ep?.boardId) matchesProject = ep.boardId === board.id;
    else if (board && guessed.length) matchesProject = guessed.includes(board.id) ? (guessed.length === 1 ? true : null) : false;
    return { address: id, protocol: ep?.ref?.transport ?? 'serial', label: ep?.label ?? null, vidPid, serialNumber: null, matchingBoards: [], guessedBoards: guessed, matchesProject };
  }).filter((p) => p.address);
}

function identityChecks(pick, board, force, warnings) {
  if (!pick.info && !force) {
    return fail('PORT_NOT_FOUND', `${pick.port} is not among the detected ports, so the board identity cannot be verified`, { fix: 'iterx devices --json  # pick a listed port, or add --force-board if you are sure', exit: EXIT.ENV });
  }
  if (pick.info && pick.info.matchesProject === false && !force) {
    return fail('BOARD_MISMATCH', `device on ${pick.port} looks like ${pick.info.guessedBoards.join('|') || 'another board'}, project board is ${board.id}`, { fix: `connect a ${board.id}, or rerun with --force-board if the detection is wrong`, details: pick.info, exit: EXIT.ERROR });
  }
  if (pick.info && pick.info.matchesProject === null) warnings.push({ code: 'BOARD_UNVERIFIED', message: `could not confirm that the device on ${pick.port} is a ${board.id}`, fix: 'iterx devices --json' });
  if (force) warnings.push({ code: 'BOARD_CHECK_FORCED', message: 'board identity check bypassed with --force-board' });
  return null;
}

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, { port: { type: 'string', default: 'auto' }, board: { type: 'string' }, local: { type: 'boolean' }, 'force-board': { type: 'boolean' } }, command);
  if (a.error) return a.error;
  const pb = await resolveProjectBoard(ctx.cwd, a.values.board, { requireManifest: true });
  if (pb.error) return pb.error;
  const snap = await snapshotBuild(pb.root, pb.board);
  if (snap.error) return snap.error;
  try { return await flashSnapshot(ctx, a, pb, snap); } finally {
    await rm(snap.dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 项目写锁内：校验回执（只读一次，receiptSha256 与被校验的字节同源）→ 把回执列出的产物复制进临时目录并逐个复核 sha256。
 * 之后的烧录只用这份快照，并发的 build 换掉 build/ 也影响不到它。
 */
async function snapshotBuild(root, board) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterx-flash-'));
  const fixBuild = 'iterx build --local --json  # then rerun: iterx flash --json';
  try {
    const checked = await withProjectLock(root, async () => {
      const v = await verifyReceipt(root, board);
      if (!v.ok) return { v, error: fail(v.code, v.message, { fix: fixBuild, details: v.details, exit: EXIT.ERROR }) };
      for (const art of v.receipt.artifacts) {
        const dst = path.join(dir, path.basename(art.path));
        await copyFile(path.resolve(root, art.path), dst);
        if ((await sha256File(dst)) !== art.sha256) return { v, error: fail('ARTIFACT_MISMATCH', `${art.path} changed after verification`, { fix: fixBuild, exit: EXIT.ERROR }) };
      }
      return { v, error: null };
    });
    if (checked.error) { await rm(dir, { recursive: true, force: true }); return { error: checked.error }; }
    return { dir, receipt: checked.v.receipt, receiptSha256: checked.v.receiptSha256 };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    const locked = projectLockedFailure(e, root);
    if (locked) return { error: fail(locked.code, locked.message, { fix: locked.fix, exit: EXIT.ENV }) };
    throw e;
  }
}

async function flashSnapshot(ctx, a, pb, snap) {
  const { board, root } = pb;
  const force = Boolean(a.values['force-board']);
  const { receipt, receiptSha256 } = snap;
  const primary = primaryArtifact(receipt.artifacts);
  const warnings = [];

  // ---- 桥接（能力协商）
  let bridgeInfo = { online: false, used: false, reason: null };
  if (!a.values.local && ctx.env.ITERX_NO_BRIDGE !== '1') {
    const d = await discover({ env: ctx.env, signal: ctx.signal });
    if (d.error?.code === 'CANCELLED') return d;
    if (d.ok) {
      const features = Array.isArray(d.data.features) ? d.data.features : [];
      bridgeInfo = { online: true, used: false, appVersion: d.data.appVersion ?? null, reason: null };
      if (features.includes(BRIDGE_FLASH_ARTIFACT_FEATURE)) {
        const bridged = await flashViaBridge(ctx, { board, root, receipt, receiptSha256, force, port: a.values.port });
        if (bridged) return bridged;
      } else {
        bridgeInfo.reason = LOCAL_ONLY_REASON;
        warnings.push({ code: 'FLASH_LOCAL_ONLY', message: `desktop app is running but ${LOCAL_ONLY_REASON}; close its serial monitor if the port is busy`, fix: 'iterx flash --local --json  # same behaviour, without probing the desktop bridge' });
      }
    }
  }

  const { listPorts, flash, IterError } = await import('../toolchain/iterb.mjs');
  const lp = await listPorts(ctx.env, board);
  if (lp.error) return lp.error;
  const pick = pickPort(lp.ports, a.values.port, board, { requireVerified: !force });
  if (pick.error) return pick.error;
  const idErr = identityChecks(pick, board, force, warnings);
  if (idErr) return idErr;

  const staged = await stageSketch(root);
  if (staged.error) return fail('SOURCE_MISSING', staged.error, { fix: 'iterx build --local --json', exit: EXIT.USAGE });
  const started = Date.now();
  try {
    try {
      const result = await withFirmwareWait(ctx, 'local flash', () =>
        flash(ctx.env, board, { sketch: staged.sketchDir, port: pick.port, inputDir: snap.dir, signal: ctx.signal }));
      if (result?.ok === false) return result;
    } catch (e) {
      if (ctx.signal?.aborted && ctx.signal.reason?.name !== 'TimeoutError') {
        return fail('CANCELLED', `upload to ${pick.port} was cancelled. The board may hold a partial image.`, {
          fix: 'Check the board and the original upload before retrying.',
        });
      }
      if (!(e instanceof IterError)) throw e;
      return uploadFailure({ stdout: e.details?.stdout ?? '', stderr: e.details?.stderr ?? e.message, timedOut: ctx.signal?.reason?.name === 'TimeoutError', durationMs: Date.now() - started, errorCode: e.code, fix: e.fix }, pick.port, bridgeInfo);
    }
    return ok({
      via: 'local', root, port: pick.port, boardId: board.id, fqbn: board.fqbn, sourceSha256: receipt.sourceSha256,
      receipt: { path: RECEIPT_PATH, sha256: receiptSha256 }, artifact: primary ? { path: primary.path, sha256: primary.sha256 } : null,
      artifacts: receipt.artifacts.map((x) => ({ path: x.path, sha256: x.sha256 })), bridge: bridgeInfo,
      durationMs: Date.now() - started, text: `flashed ${board.id} on ${pick.port}${primary ? ` (${primary.path} sha256 ${primary.sha256.slice(0, 12)})` : ''}`,
    }, warnings);
  } finally {
    await staged.cleanup();
  }
}

/** 上传失败 → FLASH_FAILED / FLASH_TIMEOUT，按日志给最可能的 fix。 */
export function uploadFailure(r, port, bridgeInfo) {
  const log = `${r.stdout}\n${r.stderr}`.trim();
  const data = { via: 'local', bridge: bridgeInfo, timedOut: r.timedOut, durationMs: r.durationMs };
  if (r.timedOut) {
    return fail('FLASH_TIMEOUT', `upload to ${port} hit the caller's deadline and was killed. The board may hold a partial image.`, {
      fix: 'reconnect the board (AVR: press reset just before upload; ESP: hold BOOT while connecting), close other serial monitors, then rerun: iterx flash --json',
      details: { log: log.slice(-4000) }, data, exit: EXIT.ERROR,
    });
  }
  // 非上传工具本身的失败（如平台未装、工具下载失败）：沿用 iterb 给的错误码与 fix
  if (r.errorCode && !/^UPLOAD_/.test(r.errorCode)) return fail(r.errorCode, `cannot flash ${port}: ${r.stderr}`, { fix: r.fix ?? 'iterx toolchain ensure --json', data, exit: EXIT.ENV });
  let fix = 'check the cable/port, close any open serial monitor, then rerun: iterx flash --json';
  if (/not in sync|stk500|programmer is not responding/i.test(log)) fix = 'bootloader not responding: press reset just before upload, verify --board (old vs new Nano bootloader), then rerun: iterx flash --json';
  else if (/permission denied|busy|Resource busy/i.test(log)) fix = 'port busy or not permitted: close other serial monitors (the IterxAI desktop app too; on Linux add user to dialout), then rerun: iterx flash --json';
  else if (/Failed to connect to ESP|Wrong boot mode/i.test(log)) fix = 'hold BOOT while connecting, then rerun: iterx flash --json';
  return fail('FLASH_FAILED', `upload to ${port} failed`, { fix, details: { log: log.slice(-4000) }, data, exit: EXIT.ERROR });
}

/**
 * 桥接 flash.artifact 的请求体（桌面合同 IterxCliBridgeFlashArgsSchema）。回执至少列出一个产物（verifyReceipt 保证），
 * 主产物总是存在；sourceSha256 只在回执里是字符串时带上。
 * @param {{root:string, board:{id:string, fqbn:string}, receipt:any, receiptSha256:string, port:string}} o
 */
export function flashArtifactArgs({ root, board, receipt, receiptSha256, port }) {
  const primary = primaryArtifact(receipt.artifacts);
  return {
    path: root, port, boardId: board.id, fqbn: board.fqbn,
    artifact: { path: primary.path, sha256: primary.sha256 },
    artifacts: receipt.artifacts.map((x) => ({ path: x.path, sha256: x.sha256 })),
    receipt: { path: RECEIPT_PATH, sha256: receiptSha256, ...(typeof receipt.sourceSha256 === 'string' ? { sourceSha256: receipt.sourceSha256 } : {}) },
  };
}

/**
 * 经桌面端烧录指定产物。仅在查询设备时离线且尚未发送写入请求时返回 null，允许本地执行。
 */
async function flashViaBridge(ctx, { board, root, receipt, receiptSha256, force, port }) {
  const warnings = [];
  const dev = await call('devices', { transport: board.transport?.kind ?? 'serial' }, { env: ctx.env, timeoutMs: 30_000, signal: ctx.signal });
  if (!dev.ok) return /^BRIDGE_(UNREACHABLE|NOT_RUNNING|STALE)$/.test(dev.error?.code ?? '') ? null : dev;
  const endpoints = Array.isArray(dev.data?.endpoints) ? dev.data.endpoints : Array.isArray(dev.data?.devices) ? dev.data.devices : [];
  // 桌面端端点不带 USB 身份：用本机 iterb ports（同地址）补 VID:PID；列举失败时只能用端点自带信息
  const { listPorts } = await import('../toolchain/iterb.mjs');
  const lp = await listPorts(ctx.env, board);
  const localPorts = lp.error ? [] : lp.ports;
  const ports = endpointsToPorts(endpoints, localPorts, board);
  const requested = port || 'auto';
  const noIdentity = (list) => list.length > 0 && list.every((p) => p.matchesProject === null && !p.vidPid && !p.matchingBoards.length);
  let target;
  if (requested === 'auto' && noIdentity(ports)) {
    if (!(ports.length === 1 && force)) return fail('BOARD_UNVERIFIED', `cannot verify which desktop endpoint is the ${board.id} (no USB identity)`, { fix: `pass the port explicitly: iterx flash --port <${ports.map((p) => p.address).join('|')}> --force-board --json`, details: ports, exit: EXIT.ENV });
    target = ports[0].address;
    warnings.push({ code: 'BOARD_CHECK_FORCED', message: 'board identity check bypassed with --force-board' });
  } else {
    const pick = pickPort(ports, requested, board, { requireVerified: !force });
    if (pick.error) return pick.error;
    const idErr = identityChecks(pick, board, force, warnings);
    if (idErr) return idErr;
    target = pick.port;
  }
  const body = flashArtifactArgs({ root, board, receipt, receiptSha256, port: target });
  const res = await submitFirmwareJob('flash', body, ctx);
  if (!res.ok) {
    res.data = { via: 'desktop', port: target, ...(res.data && typeof res.data === 'object' ? res.data : {}) };
    return res;
  }
  const flashedSha = res.data?.artifactSha256 ?? res.data?.artifact?.sha256 ?? null;
  if (flashedSha !== body.artifact.sha256) warnings.push({ code: 'ARTIFACT_UNCONFIRMED', message: `desktop did not confirm flashing ${body.artifact.path} sha256 ${body.artifact.sha256.slice(0, 12)}`, fix: 'Check the original desktop flash job and artifact hash before retrying.' });
  return ok({
    via: 'desktop', root, port: target, boardId: board.id, fqbn: board.fqbn, sourceSha256: receipt.sourceSha256,
    receipt: body.receipt, artifact: body.artifact, artifacts: body.artifacts, desktop: res.data ?? null,
    bridge: { online: true, used: true, reason: null },
    text: `flashed ${board.id} on ${target} via IterxAI desktop`,
  }, [...warnings, ...(res.warnings ?? [])]);
}
