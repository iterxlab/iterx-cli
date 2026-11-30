/**
 * [INPUT]: 依赖 bridge/client 的发现、等待与禁用判定能力及 Node 进程和路径接口。
 * [OUTPUT]: 提供 launchDesktop（拉起桌面端）、connectDesktop（ITERX_NO_BRIDGE=1 立即拒连，否则在线检查 → 拉起 → 可选等待，返回 {ok, launched, ready}）、realPath。
 * [POS]: bridge 的进程适配层；open 与 preview 共用，不在命令之间建立依赖。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/**
 * bridge/desktop：桌面端进程层工具——拉起 IterxAI 桌面端、等待桥接就绪、路径 realpath。
 * open（在桌面窗口打开项目）与 preview（在浏览器打开桌面端网页宿主）共用，命令之间不互相 import。
 */
import { realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { discover, waitForBridge, isBridgeDisabled, bridgeDisabledError } from './client.mjs';
import { fail, EXIT } from '../core/output.mjs';

/** realpath，失败退回原值。 */
export function realPath(p) {
  try { return realpathSync(p); } catch { return p; }
}

/** 拉起桌面端；返回 {launched, error?}。可被 ITERX_DESKTOP_LAUNCH_CMD 覆盖（测试/自定义安装）。 */
export async function launchDesktop(env = process.env, platform = process.platform) {
  let cmd, args;
  if (env.ITERX_DESKTOP_LAUNCH_CMD) { cmd = env.ITERX_DESKTOP_LAUNCH_CMD; args = []; }
  else if (platform === 'darwin') { cmd = 'open'; args = ['-a', env.ITERX_DESKTOP_APP || 'IterxAI']; }
  else return { launched: false, error: 'UNSUPPORTED_PLATFORM' };
  return new Promise((res) => {
    let child;
    try { child = spawn(cmd, args, { stdio: 'ignore', shell: Boolean(env.ITERX_DESKTOP_LAUNCH_CMD), detached: true }); }
    catch (e) { res({ launched: false, error: e.message }); return; }
    // child.unref() 后事件循环里没有别的引用：必须留一个计时器撑住，否则 node 在 exit 事件前退出
    // （"unsettled top-level await"，退出码 13，没有信封）。`open -a` 很快退出；自定义长驻命令 5s 后视为已拉起。
    const grace = setTimeout(() => res({ launched: true }), 5_000);
    const done = (v) => { clearTimeout(grace); res(v); };
    child.on('error', (e) => done({ launched: false, error: e.message }));
    child.on('exit', (code) => done(code === 0 ? { launched: true } : { launched: false, error: `${cmd} exited with ${code}` }));
    child.unref();
  });
}

/**
 * 确保桥接在线：不在线时拉起桌面端；wait=true（默认）再等待桥接就绪，wait=false 拉起后立即返回 ready:false。
 * noLaunch 时直接返回桥接失败信封。
 * @param {{env:Record<string,string|undefined>, noLaunch?:boolean, wait?:boolean, waitMs:number, retry:string}} o
 * @returns {Promise<{ok:true, launched:boolean, ready:boolean} | any>} 成功 {ok, launched, ready}；失败为退出码 3 的信封
 */
export async function connectDesktop({ env, noLaunch = false, wait = true, waitMs, retry }) {
  if (isBridgeDisabled(env)) return bridgeDisabledError();
  const bridge = await discover({ env });
  if (bridge.ok) return { ok: true, launched: false, ready: true };
  if (noLaunch) return bridge;
  const l = await launchDesktop(env);
  if (!l.launched) {
    if (l.error === 'UNSUPPORTED_PLATFORM') {
      return fail('DESKTOP_NOT_RUNNING', `IterxAI desktop is not running and auto-launch is not supported on ${process.platform}`,
        { fix: `start the IterxAI desktop app manually, then run: ${retry}`, exit: EXIT.ENV });
    }
    return fail('DESKTOP_LAUNCH_FAILED', `could not launch IterxAI desktop: ${l.error}`,
      { fix: `install IterxAI from https://iterx.ai, or start it manually, then retry: ${retry}`, exit: EXIT.ENV });
  }
  if (!wait) return { ok: true, launched: true, ready: false };
  const ready = await waitForBridge({ env, timeoutMs: waitMs });
  if (!ready.ok) {
    return fail('BRIDGE_WAIT_TIMEOUT', `desktop app launched but bridge not ready within ${waitMs}ms`,
      { fix: `${retry} --wait-timeout 60000`, exit: EXIT.ENV });
  }
  return { ok: true, launched: true, ready: true };
}
