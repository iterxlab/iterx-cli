/**
 * [INPUT]: 依赖 core/config 的 apiBase/apiUrl/iterxHome/CLI_USER_AGENT，core/fsx 的原子写；全局 fetch（可注入）。
 * [OUTPUT]: 对外提供 dailyPing({ env, token, now, fetchImpl }) → { latestVersion } | null、pingDisabled(env)、isNewerVersion(latest, current)、updateNotice(latest, current)、
 *           pingStatePath(env)、PING_PATH、PING_INTERVAL_MS、PING_RETRY_MS、PING_TIMEOUT_MS。
 * [POS]: core 的每日心跳：已登录时每天最多一次 GET /api/v2/cli/ping，让后台看到 CLI 的活跃度与版本，并拿回最新版本号供命令结束时提示升级。
 *        绝不打断命令：任何失败（断网、超时 2 s、非 2xx、坏 JSON、写盘失败）都返回 null、不抛错；ITERX_NO_PING=1 或 ITERX_OFFLINE=1 时完全不发请求。
 *        状态在 $ITERX_HOME/ping.json，按后端地址分条：lastSuccessAt（上次成功，24 h 内不再发）、lastAttemptAt（上次失败，1 h 内不重试）、latestVersion。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { join } from 'node:path';
import { readFileSync, mkdirSync } from 'node:fs';
import { apiBase, apiUrl, iterxHome, CLI_USER_AGENT } from './config.mjs';
import { writeAtomic } from './fsx.mjs';

export const PING_PATH = '/api/v2/cli/ping';
export const PING_INTERVAL_MS = 24 * 3600_000;
export const PING_RETRY_MS = 3600_000;
export const PING_TIMEOUT_MS = 2000;
const ON_RE = /^(1|true|yes|on)$/i;
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export const pingStatePath = (env = process.env) => join(iterxHome(env), 'ping.json');

/** @param {Record<string,string|undefined>} env */
export function pingDisabled(env) {
  return ON_RE.test(String(env.ITERX_NO_PING ?? '').trim()) || env.ITERX_OFFLINE === '1';
}

function readState(env) {
  try {
    const s = JSON.parse(readFileSync(pingStatePath(env), 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch { return {}; }
}

function writeEntry(env, base, entry) {
  try {
    const state = readState(env);
    state[base] = entry;
    mkdirSync(iterxHome(env), { recursive: true, mode: 0o700 });
    writeAtomic(pingStatePath(env), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  } catch { /* 只读 ITERX_HOME：下次再发一次，不影响命令 */ }
}

/** 距上次成功不到 24 h、或距上次失败不到 1 h → 不发；未来时间（时钟回拨）不算数。 */
function due(entry, now) {
  const since = (iso, window) => {
    const t = Date.parse(iso ?? '');
    return Number.isFinite(t) && t <= now && now - t < window;
  };
  return !since(entry?.lastSuccessAt, PING_INTERVAL_MS) && !since(entry?.lastAttemptAt, PING_RETRY_MS);
}

/**
 * @param {{env:Record<string,string|undefined>, token:string|null, now?:number, fetchImpl?:typeof fetch}} opts
 * @returns {Promise<{latestVersion:string|null}|null>} 本次真的发出并成功才返回对象；没到时间、关闭或失败都是 null。
 */
export async function dailyPing({ env, token, now = Date.now(), fetchImpl = fetch }) {
  if (!token || pingDisabled(env)) return null;
  const base = apiBase(env);
  const entry = readState(env)[base];
  if (!due(entry, now)) return null;
  const at = new Date(now).toISOString();
  try {
    const res = await fetchImpl(apiUrl(PING_PATH, env), {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': CLI_USER_AGENT },
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const latest = body?.data?.latest_version;
    const latestVersion = typeof latest === 'string' && VERSION_RE.test(latest) ? latest : null;
    writeEntry(env, base, { lastSuccessAt: at, latestVersion });
    return { latestVersion };
  } catch {
    writeEntry(env, base, { ...entry, lastAttemptAt: at });
    return null;
  }
}

/** semver 比较（只看 主.次.修订 与是否预发布）：latest 比 current 新才为 true；任一方不是版本号 → false。 */
export function isNewerVersion(latest, current) {
  const a = VERSION_RE.exec(String(latest ?? ''));
  const b = VERSION_RE.exec(String(current ?? ''));
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i += 1) {
    if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  }
  return !a[4] && Boolean(b[4]);
}

export function updateNotice(latest, current) {
  return `iterx 有新版本 ${latest}（当前 ${current}），升级：npm i -g github:iterxlab/iterx-cli#main (a newer iterx is available; set ITERX_NO_PING=1 to stop this check)\n`;
}
