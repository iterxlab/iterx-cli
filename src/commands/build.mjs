/**
 * [INPUT]: 依赖 toolchain/common 的参数解析/项目板卡解析/桥接委托、toolchain/project 的回执读写、toolchain/libraries 的许可证提醒、
 *          toolchain/compile 的 compileLocal/adoptDesktopBuild/replaceArtifacts 与 sim/iterb-sim 的 prepareSimulationArtifact。
 * [OUTPUT]: 提供 `iterx build [--board <id>] [--local] [--with-sim] [--json]` 命令入口，及辅助函数 desktopFailure、mergeDesktopAndLocal、mergeAdoptedDesktop、annotateBridged、replaceArtifacts。
 * [POS]: commands 的固件编译命令：桌面在线优先桥接（优先复用桌面 .iterx-build/firmware-build-receipt.json 与产物写回 build/receipt.json 避免二次重编；
 *        桌面任务未确认、已取消或停滞时不再启动本地编译）；支持 `--with-sim` 在同进程内连续执行主固件构建与仿真产物准备（复用 deviceBuild 与 objcache）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseCmdArgs, resolveProjectBoard, submitFirmwareJob, withFirmwareWait } from '../toolchain/common.mjs';
import { readReceipt, receiptSourceState, RECEIPT_PATH } from '../toolchain/project.mjs';

export async function replaceArtifacts(...args) {
  return (await import('../toolchain/compile.mjs')).replaceArtifacts(...args);
}

/** 本地编译（主固件，写 build/receipt.json）。 */
const buildLocal = (ctx, board, root) => withFirmwareWait(ctx, 'local build', async () =>
  (await import('../toolchain/compile.mjs')).compileLocal({ env: ctx.env, board, root, signal: ctx.signal }));

function preserveDeviceBuild(target, source) {
  if (source?._deviceBuild && target && typeof target === 'object') {
    Object.defineProperty(target, '_deviceBuild', { value: source._deviceBuild, enumerable: false });
  }
  return target;
}

export const command = {
  name: 'build',
  summary: 'Compile firmware (desktop bridge if running, else local iterb) and write build/receipt.json',
  usage: 'iterx build [--board <id>] [--local] [--with-sim] [--json]',
};

async function withSimIfRequested(ctx, values, board, root, res) {
  if (!values['with-sim'] || !res?.ok) return res;
  const { prepareSimulationArtifact } = await import('../sim/iterb-sim.mjs');
  const simRes = await prepareSimulationArtifact({
    env: ctx.env,
    root,
    board,
    deviceBuild: res._deviceBuild ?? null,
    signal: ctx.signal,
  });
  if (!simRes.ok) return simRes;
  const warnings = [...(res.warnings ?? []), ...(simRes.warnings ?? [])];
  const simSummary = simRes.data?.prepared
    ? `sim prepared (${simRes.data.engine}, ${simRes.data.adoptedDeviceBuild ? 'reused device build' : 'built'}, ${simRes.data.artifacts} artifact(s))`
    : `sim skipped (${simRes.data?.reason ?? 'unavailable'})`;
  const text = typeof res.data?.text === 'string' ? `${res.data.text}\n${simSummary}` : simSummary;
  return {
    ...res,
    status: warnings.length ? 'warn' : res.status,
    data: { ...res.data, sim: simRes.data, text },
    warnings,
  };
}

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, { board: { type: 'string' }, local: { type: 'boolean' }, 'with-sim': { type: 'boolean' } }, command);
  if (a.error) return a.error;
  const pb = await resolveProjectBoard(ctx.cwd, a.values.board, { requireManifest: true });
  if (pb.error) return pb.error;
  const { board, root } = pb;

  if (!a.values.local && !a.values.board && ctx.env.ITERX_NO_BRIDGE !== '1') {
    const { discover } = await import('../bridge/client.mjs');
    const desktop = await discover({ env: ctx.env, signal: ctx.signal });
    if (desktop.error?.code === 'CANCELLED') return desktop;
    if (desktop.ok) {
      const bridged = await submitFirmwareJob('build', { path: root }, ctx);
      const annotated = await annotateBridged(bridged, root);
      if (!annotated.ok) {
        // 只在旧桌面明确拒绝请求，或编译终态证实普通失败时使用本地隔离工具链。
        const event = annotated.error.details?.event;
        const refused = ['DESKTOP_TOO_OLD', 'UNKNOWN_ACTION'].includes(annotated.error.code);
        const failed = event?.phase === 'failed' && event.error?.kind !== 'TIMEOUT';
        if (ctx.signal?.aborted || (!refused && !failed)) return annotated;
        const local = await buildLocal(ctx, board, root);
        const w = { code: 'DESKTOP_BUILD_FAILED', message: `desktop build failed (${desktopFailure(annotated)}); built locally instead`, fix: 'iterx build --local --json  # skips the desktop round trip' };
        return withSimIfRequested(ctx, a.values, board, root, preserveDeviceBuild({ ...local, status: local.ok ? 'warn' : local.status, warnings: [...(local.warnings ?? []), w] }, local));
      }
      if (annotated.data?.receipt?.state === 'fresh') return withSimIfRequested(ctx, a.values, board, root, annotated);
      // 桌面端编出有效 .iterx-build/firmware-build-receipt.json 时直接验签并同步回执，避免二次编译；
      // 仅当桌面未产出有效回执/产物时才回落本地补编一次写 build/receipt.json。
      const desktopInfo = { job: annotated.data?.job ?? null, generatedFiles: annotated.data?.generatedFiles ?? null };
      const { adoptDesktopBuild } = await import('../toolchain/compile.mjs');
      const adopted = await adoptDesktopBuild(root, board, desktopInfo);
      if (adopted) {
        if (!adopted.ok) return adopted;
        return withSimIfRequested(ctx, a.values, board, root, mergeAdoptedDesktop(adopted, annotated));
      }
      const local = await buildLocal(ctx, board, root);
      return withSimIfRequested(ctx, a.values, board, root, mergeDesktopAndLocal(annotated, local));
    }
  }
  return withSimIfRequested(ctx, a.values, board, root, await buildLocal(ctx, board, root));
}

/** 桌面端编译失败的一句话原因：任务事件里的错误消息优先，其次信封错误。 */
export function desktopFailure(env) {
  const ev = env?.error?.details?.event ?? env?.data?.job?.event ?? null;
  return ev?.error?.message || ev?.error?.kind || env?.error?.message || 'unknown error';
}

/**
 * 合并桌面端已采纳的本地回执结果与桥接告警；失败信封（如 PROJECT_LOCKED）原样透传，绝不改写 status。
 * @param {any} adopted adoptDesktopBuild 信封 @param {any} annotated annotateBridged 结果
 */
export function mergeAdoptedDesktop(adopted, annotated) {
  if (!adopted?.ok) return adopted;
  const warnings = [...(adopted.warnings ?? []), ...(annotated?.warnings ?? []).filter((w) => w?.code !== 'RECEIPT_NOT_UPDATED')];
  return { ...adopted, status: warnings.length ? 'warn' : 'ok', warnings };
}

/**
 * 桌面端 build 成功 + 本地补编：本地成功 → via "desktop+local"，回执取本地；本地失败 → 保留桌面端结果并附 LOCAL_RECEIPT_FAILED。
 * @param {any} desktop annotateBridged 结果 @param {any} local buildLocal 信封
 */
export function mergeDesktopAndLocal(desktop, local) {
  const desktopInfo = { job: desktop.data?.job ?? null, generatedFiles: desktop.data?.generatedFiles ?? null };
  if (local?.ok) {
    const warnings = [...(local.warnings ?? []), ...(desktop.warnings ?? []).filter((w) => w?.code !== 'RECEIPT_NOT_UPDATED')];
    return preserveDeviceBuild({ ...local, status: warnings.length ? 'warn' : 'ok', data: { ...local.data, via: 'desktop+local', desktop: desktopInfo }, warnings }, local);
  }
  const reason = local?.error ? `${local.error.code}: ${local.error.message}` : 'unknown error';
  return {
    ...desktop,
    warnings: [...(desktop.warnings ?? []), { code: 'LOCAL_RECEIPT_FAILED', message: `desktop build succeeded but the local receipt build failed (${reason})`, fix: local?.error?.fix ?? 'iterx build --local --json' }],
  };
}

/**
 * 桥接 build 结果补充：via、项目根、桌面端声称生成的文件，以及按共享源码摘要规则计算的本地回执状态。
 * 桌面端写入 src/main.blocks.* 等派生文件不会让回执过期（只绑定 src/main.ino + iterx.json firmware）。
 */
export async function annotateBridged(bridged, root) {
  const out = { ...bridged, warnings: [...(bridged.warnings ?? [])] };
  const base = out.data && typeof out.data === 'object' && !Array.isArray(out.data) ? out.data : (out.data == null ? {} : { result: out.data });
  const receipt = await receiptSourceState(root);
  out.data = { via: 'desktop', root, ...base, receipt: { path: RECEIPT_PATH, ...receipt } };
  if (Array.isArray(base.generatedFiles)) out.data.generatedFiles = base.generatedFiles;
  // 本地回执仍新鲜：它记录的板卡与实际链接库就是这份固件，许可证提醒照常给出（与本地 build 同形）。
  if (receipt.state === 'fresh') {
    const fresh = await readReceipt(root);
    if (fresh?.boardId) {
      const { buildLicenses } = await import('../toolchain/libraries.mjs');
      out.data.licenses = buildLicenses(fresh.boardId, fresh.toolchain?.libraries);
    }
  }
  if (out.ok) {
    out.warnings.push({ code: 'RECEIPT_NOT_UPDATED', message: `the desktop build does not write ${RECEIPT_PATH}; local receipt is ${receipt.state}${receipt.reasons.length ? ` (${receipt.reasons.join('; ')})` : ''}`, fix: 'iterx build --local --json  # needed before iterx flash' });
    out.status = 'warn';
  }
  return out;
}

