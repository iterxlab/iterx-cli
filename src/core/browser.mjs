/**
 * [INPUT]: 依赖 node:child_process 的 spawn。
 * [OUTPUT]: 对外提供 safeBrowserUrl（只放行 http(s)）、browserSkipReason（CI/SSH/无图形界面/ITERX_NO_BROWSER 探测）、
 *           openBrowser（系统默认浏览器，等 spawn/error 事件给出真实结果）、launchBrowser（优先用 ctx.deps.openBrowser 注入）。
 * [POS]: core 的唯一浏览器打开器；login（设备授权页）与 preview --open 共用，不再各写一份。
 *        不经 shell：macOS open、Linux xdg-open、Windows rundll32 url.dll,FileProtocolHandler（`cmd /c start` 会把 URL 里的 & 当命令分隔，截断令牌）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawn } from 'node:child_process';

/** 只放行 http(s) 链接，避免后端或桌面端返回的值被当成本地文件或别的协议打开。 */
export function safeBrowserUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch { return null; }
}

const truthyEnv = (v) => v !== undefined && v !== '' && v !== '0' && String(v).toLowerCase() !== 'false';

/**
 * 是否该跳过自动打开浏览器 → 原因码或 null。
 * @param {Record<string,string|undefined>} env
 * @param {string} [platform]
 */
export function browserSkipReason(env, platform = process.platform) {
  if (truthyEnv(env.ITERX_NO_BROWSER)) return 'ITERX_NO_BROWSER';
  if (truthyEnv(env.CI)) return 'CI';
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return 'SSH';
  if (platform !== 'darwin' && platform !== 'win32' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return 'NO_DISPLAY';
  return null;
}

/** 平台 → [命令, 参数]；ITERX_BROWSER 覆盖命令。 */
function opener(url, env, platform) {
  if (env.ITERX_BROWSER) return [env.ITERX_BROWSER, [url]];
  if (platform === 'darwin') return ['open', [url]];
  if (platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]];
  return ['xdg-open', [url]];
}

/**
 * 系统默认浏览器打开 url。detached + unref，不等浏览器退出；但要等到 'spawn'（成功）或 'error'（如 ENOENT）事件，
 * 返回真实结果——ENOENT 是异步报的，同步 try/catch 抓不到。非 http(s) 直接 false。
 * @returns {Promise<boolean>}
 */
export function openBrowser(url, env = process.env, { platform = process.platform, spawnFn = spawn } = {}) {
  const safe = safeBrowserUrl(url);
  if (!safe) return Promise.resolve(false);
  const [cmd, args] = opener(safe, env, platform);
  return new Promise((resolve) => {
    let child;
    try { child = spawnFn(cmd, args, { detached: true, stdio: 'ignore', shell: false, windowsHide: true }); } catch { return resolve(false); }
    child.once('error', () => resolve(false));
    child.once('spawn', () => { child.unref(); resolve(true); });
  });
}

/** 用注入的（ctx.deps.openBrowser，测试用）或系统的 opener 打开；抛错视为失败。 */
export async function launchBrowser(ctx, url) {
  const open = typeof ctx.deps?.openBrowser === 'function' ? ctx.deps.openBrowser : openBrowser;
  try { return Boolean(await open(url, ctx.env)); } catch { return false; }
}
