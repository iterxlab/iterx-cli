/**
 * `iterx build [--board <id>] [--local]`：从 cwd 向上找项目根（iterx.json，realpath）；桌面端在线则委托桥接 build，
 * 否则用 iterb（toolchain/iterb.mjs，工具链在 $ITERX_HOME/runtime/iterb）本地编译 src/main.ino 到 build/，解析 gcc 诊断，
 * 写 build/receipt.json（boardId/fqbn/sourceSha256+sourceDigest+firmwareDigest/artifacts/toolchain/size）。
 * 缺库：编译前检查声明库，编译后识别缺头文件 → LIBRARY_MISSING（退出码 3）+ 可直接运行的安装命令。
 * 桥接 build 不写 CLI 回执：本地回执已新鲜则只附 RECEIPT_NOT_UPDATED；否则本地补编写回执（via "desktop+local"）。
 * 桥接 build 失败（库表拒绝、组件服务不可达、编译错误）一律本地重编，附 DESKTOP_BUILD_FAILED。
 * 成功结果的 data.licenses：板卡核心 + 实际链接库的许可证与分发义务（cli-core firmwareLicenseNotice，只提醒不拦截）；
 * 本地编译总带，桥接结果在本地回执新鲜时按回执补上。
 */
import { parseCmdArgs, resolveProjectBoard, tryBridge } from '../toolchain/common.mjs';
import { readReceipt, receiptSourceState, RECEIPT_PATH } from '../toolchain/project.mjs';
import { buildLicenses } from '../toolchain/libraries.mjs';
import { compileLocal, replaceArtifacts } from '../toolchain/compile.mjs';

export { replaceArtifacts };

/** 本地编译（主固件，写 build/receipt.json）。 */
const buildLocal = (ctx, board, root) => compileLocal({ env: ctx.env, board, root });

export const command = {
  name: 'build',
  summary: 'Compile firmware (desktop bridge if running, else local iterb) and write build/receipt.json',
  usage: 'iterx build [--board <id>] [--local] [--json]',
};

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, { board: { type: 'string' }, local: { type: 'boolean' } }, command);
  if (a.error) return a.error;
  const pb = await resolveProjectBoard(ctx.cwd, a.values.board, { requireManifest: true });
  if (pb.error) return pb.error;
  const { board, root } = pb;

  if (!a.values.local && !a.values.board) {
    const bridged = await tryBridge('build', { path: root }, ctx.env);
    if (bridged) {
      const annotated = await annotateBridged(bridged, root);
      if (!annotated.ok) {
        // 桌面端编译失败（只信任内置库表、Iter Builder 组件服务不可达、编译报错…）：CLI 有自己校验过的隔离工具链，
        // 一律本地再编一次——编译错误本地会以 CLI 诊断格式复现，环境问题则被绕开。
        const local = await buildLocal(ctx, board, root);
        const w = { code: 'DESKTOP_BUILD_FAILED', message: `desktop build failed (${desktopFailure(annotated)}); built locally instead`, fix: 'iterx build --local --json  # skips the desktop round trip' };
        return { ...local, status: local.ok ? 'warn' : local.status, warnings: [...(local.warnings ?? []), w] };
      }
      if (annotated.data?.receipt?.state === 'fresh') return annotated;
      // 桌面端编译成功但不写 CLI 回执：本地补编一次写 build/receipt.json，否则后续 sim/flash 只能报 BUILD_MISSING/RECEIPT_STALE。
      const local = await buildLocal(ctx, board, root);
      return mergeDesktopAndLocal(annotated, local);
    }
  }
  return buildLocal(ctx, board, root);
}

/** 桌面端编译失败的一句话原因：任务事件里的错误消息优先，其次信封错误。 */
export function desktopFailure(env) {
  const ev = env?.error?.details?.event ?? env?.data?.job?.event ?? null;
  return ev?.error?.message || ev?.error?.kind || env?.error?.message || 'unknown error';
}

/**
 * 桌面端 build 成功 + 本地补编：本地成功 → via "desktop+local"，回执取本地；本地失败 → 保留桌面端结果并附 LOCAL_RECEIPT_FAILED。
 * @param {any} desktop annotateBridged 结果 @param {any} local buildLocal 信封
 */
export function mergeDesktopAndLocal(desktop, local) {
  const desktopInfo = { job: desktop.data?.job ?? null, generatedFiles: desktop.data?.generatedFiles ?? null };
  if (local?.ok) {
    const warnings = [...(local.warnings ?? []), ...(desktop.warnings ?? []).filter((w) => w?.code !== 'RECEIPT_NOT_UPDATED')];
    return { ...local, status: warnings.length ? 'warn' : 'ok', data: { ...local.data, via: 'desktop+local', desktop: desktopInfo }, warnings };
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
    if (fresh?.boardId) out.data.licenses = buildLicenses(fresh.boardId, fresh.toolchain?.libraries);
  }
  if (out.ok) {
    out.warnings.push({ code: 'RECEIPT_NOT_UPDATED', message: `the desktop build does not write ${RECEIPT_PATH}; local receipt is ${receipt.state}${receipt.reasons.length ? ` (${receipt.reasons.join('; ')})` : ''}`, fix: 'iterx build --local --json  # needed before iterx flash' });
    out.status = 'warn';
  }
  return out;
}

