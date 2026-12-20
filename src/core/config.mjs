/**
 * core/config：CLI 全局配置与凭据存储。
 * - ITERX_HOME（默认 ~/.iterx）：bridge/、runtime/、credentials.json 的根。
 * - 凭据：~/.iterx/credentials.json（权限 0600，原子写：读者只见旧文件或新文件），ITERX_TOKEN 环境变量优先；
 *   文件存在但读不出/不是合法凭据 → resolveToken 返回 { corrupt }（关卡与 doctor 据此给出可诊断的原因），绝不当作「没登录」静默吞掉。
 *   凭据带签发它的 apiBase：与当前 ITERX_API_BASE 不同则不对外发送（见 core/capabilities.mjs authState）。
 * - 设备码登录（RFC 8628，唯一的交互登录）进行中的 device_code：~/.iterx/device-login.json（0600）；中断、超时或 `--no-wait` 后由 `iterx login --continue` 续等。
 *   读、写、条件写（updateDeviceLoginIf）与条件删（clearDeviceLogin(env, code)）都在 device-login.json.lock 内：别的流程刚存的新码不会被旧流程覆盖或删掉。
 * - 登录校验缓存：~/.iterx/auth-check.json（0600），按后端地址分条记录 token 摘要最近一次在线校验的结果（登录关卡用，见 core/capabilities.mjs）；
 *   读与 updateAuthCheck 的读-改-写都在 auth-check.json.lock 内，并发的 iterx 进程不会互相覆盖条目；读错误/锁超时原样抛出，绝不当作空缓存。
 * - ITERX_API_BASE：后端地址，默认生产 https://api.iterx.ai（真实路由挂在 /api 下；可通过该环境变量覆盖为自定义或本地测试后端）。
 * - CLI_VERSION / CLI_USER_AGENT（`iterx-cli/<版本>`）：发往 IterxAI 主后端的每个请求都带这个 User-Agent，后台据此统计 CLI 当前版本。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, mkdirSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { writeAtomic, withLockSync, readRetry } from './fsx.mjs';

export const DEFAULT_API_BASE = 'https://api.iterx.ai';

let version = '0.0.0';
try { version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; } catch { /* keep default */ }
export const CLI_VERSION = version;
export const CLI_USER_AGENT = `iterx-cli/${CLI_VERSION}`;

/** @param {Record<string,string|undefined>} [env] */
export function iterxHome(env = process.env) {
  return env.ITERX_HOME || join(env.HOME || homedir(), '.iterx');
}
export function bridgeDir(env = process.env) { return join(iterxHome(env), 'bridge'); }
export function bridgeFile(env = process.env) { return join(bridgeDir(env), 'desktop.json'); }
export function runtimeDir(env = process.env) { return join(iterxHome(env), 'runtime'); }
export function credentialsPath(env = process.env) { return join(iterxHome(env), 'credentials.json'); }
export function deviceLoginPath(env = process.env) { return join(iterxHome(env), 'device-login.json'); }
export function authCheckPath(env = process.env) { return join(iterxHome(env), 'auth-check.json'); }

/** 后端根地址（去掉结尾斜杠与 /api，路径统一由调用方带 /api/...）。 */
export function apiBase(env = process.env) {
  return (env.ITERX_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '').replace(/\/api$/, '');
}
/** @param {string} path 形如 /api/v1/auth/me */
export function apiUrl(path, env = process.env) {
  return apiBase(env) + (path.startsWith('/') ? path : '/' + path);
}

/**
 * 文件不存在 → null；读不出或不是合法凭据 → { corrupt: 原因 }；否则凭据对象。
 * @returns {{token:string, apiBase?:string, savedAt?:string} | {corrupt:string} | null}
 */
export function readCredentials(env = process.env) {
  const p = credentialsPath(env);
  let raw;
  try { raw = readFileSync(p, 'utf8'); } catch (e) {
    return e.code === 'ENOENT' ? null : { corrupt: `cannot read ${p} (${e.code ?? e.message})` };
  }
  let c = null;
  try { c = JSON.parse(raw); } catch { /* 下面统一报告 */ }
  return c && typeof c.token === 'string' && c.token ? c : { corrupt: `${p} is not a valid iterx credentials file` };
}

/** 当前 token 与来源：env 优先，其次 credentials.json（坏文件 → { token:null, source:'file', corrupt }）。 */
export function resolveToken(env = process.env) {
  if (env.ITERX_TOKEN) return { token: env.ITERX_TOKEN, source: 'env' };
  const c = readCredentials(env);
  if (!c) return null;
  if (c.corrupt) return { token: null, source: 'file', corrupt: c.corrupt };
  return { token: c.token, source: 'file', apiBase: c.apiBase, savedAt: c.savedAt, loginMethod: c.loginMethod, expiresAt: c.expiresAt };
}

/** 原子写 0600 JSON 到 ITERX_HOME 下（目录 0700）。 */
function writePrivateJson(p, body, env) {
  const home = iterxHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try { chmodSync(home, 0o700); } catch { /* windows */ }
  return writeAtomic(p, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
}

/**
 * 写入凭据文件（目录 0700，文件 0600）。
 * @param {string} token
 * @param {Record<string,string|undefined>} [env]
 * @param {{loginMethod?:'token'|'device', expiresAt?:string|null, user?:object|null, scope?:string|null}} [meta]
 */
export function writeCredentials(token, env = process.env, meta = {}) {
  const body = { token, apiBase: apiBase(env), savedAt: new Date().toISOString() };
  for (const [k, v] of Object.entries(meta)) if (v !== undefined && v !== null) body[k] = v;
  return writePrivateJson(credentialsPath(env), body, env);
}

export function clearCredentials(env = process.env) {
  const p = credentialsPath(env);
  const existed = existsSync(p);
  rmSync(p, { force: true });
  return existed;
}

/* ------------------------------------------------------------------ *
 * ITERX_HOME 下由多个 iterx 进程共享、会被读-改-写的小文件（device-login.json、auth-check.json）：
 * 读者与写者都在 `<文件>.lock`（fsx.withLockSync）内访问。原因有二：条件写/删（「仍是我那份码才删」、合并别的后端条目）
 * 必须与其他写者互斥；Windows 上有读者开着目标文件时，写者 rename 覆盖会 EPERM，读也要与写互斥。
 * 文件不存在时读者直接返回 null（不为读去建 ITERX_HOME）；ITERX_HOME 只读（锁建不出来）时没有任何写者能改它，读者不加锁直读。
 * ------------------------------------------------------------------ */

const lockOf = (p) => `${p}.lock`;
/** 建锁临时文件时的「目录不可写」错误。 */
const READ_ONLY = new Set(['EACCES', 'EPERM', 'EROFS']);
const WIN_READ_BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * 原子文件只读快路径：writeAtomic(renameRetry) 保证读者永远只见完整旧版或新版。
 * POSIX 直读；Windows 优先经 readRetry 无锁直读（避免每条命令触发 2 MB cli-core 锁协议与 .lock 磁盘开销），
 * 仅在持续占用且确实存在 .lock 文件时回退 withLockSync 排队读。
 */
function readLocked(p, read) {
  if (process.platform !== 'win32') return read();
  try {
    return readRetry(read);
  } catch (e) {
    if (!WIN_READ_BUSY.has(e?.code) || !existsSync(lockOf(p))) throw e;
    try {
      return withLockSync(lockOf(p), read);
    } catch (lockErr) {
      if (READ_ONLY.has(lockErr?.code) && lockErr.syscall === 'open' && typeof lockErr.path === 'string' && lockErr.path.startsWith(lockOf(p))) return read();
      throw lockErr;
    }
  }
}

/** 锁内对 p 的写操作（建 ITERX_HOME 0700）。 */
function writeLocked(p, env, write) {
  mkdirSync(iterxHome(env), { recursive: true, mode: 0o700 });
  return withLockSync(lockOf(p), write);
}

/** 读 JSON：不存在 → null；内容不是 JSON（外部损坏）→ null（可重建的状态）；其余读错误（EPERM/EBUSY/EISDIR…）原样抛出，绝不当作「没有」。 */
function readJsonFile(p) {
  let raw;
  try { raw = readFileSync(p, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try { return JSON.parse(raw); } catch { return null; }
}

function parseDeviceLogin(c) {
  return c && typeof c.deviceCode === 'string' && c.deviceCode ? c : null;
}

/**
 * 进行中的设备码登录（device_code 是一次性兑换凭证，与 token 同等保密）。
 * @returns {{deviceCode:string, userCode:string, verificationUri:string, verificationUriComplete?:string, interval:number, expiresAt:string, apiBase:string} | null}
 */
export function readDeviceLogin(env = process.env) {
  const p = deviceLoginPath(env);
  return readLocked(p, () => parseDeviceLogin(readJsonFile(p)));
}
/** 新的设备码取代旧的（新一次 iterx login）。 */
export function writeDeviceLogin(pending, env = process.env) {
  const p = deviceLoginPath(env);
  return writeLocked(p, env, () => writePrivateJson(p, pending, env));
}
/**
 * 只在本机保存的仍是 deviceCode 那份码（或没有保存任何码）时写入 next：轮询中途别的 `iterx login` 换了新码，旧流程不得把它覆盖回去。
 * @returns {boolean} 是否写入
 */
export function updateDeviceLoginIf(deviceCode, next, env = process.env) {
  const p = deviceLoginPath(env);
  return writeLocked(p, env, () => {
    const stored = parseDeviceLogin(readJsonFile(p));
    if (stored && stored.deviceCode !== deviceCode) return false;
    writePrivateJson(p, next, env);
    return true;
  });
}
/**
 * 清掉进行中的码。给了 deviceCode 时只清那一份（锁内比对后删）：别的流程刚保存的新码不会被误删。
 * @param {Record<string,string|undefined>} [env] @param {string} [deviceCode]
 */
export function clearDeviceLogin(env = process.env, deviceCode = undefined) {
  const p = deviceLoginPath(env);
  if (!existsSync(p)) return;
  writeLocked(p, env, () => {
    if (deviceCode) {
      const stored = parseDeviceLogin(readJsonFile(p));
      if (stored && stored.deviceCode !== deviceCode) return;
    }
    rmSync(p, { force: true });
  });
}

/** 缓存原文 → v2 结构；旧版单条格式迁移成一条；不认识的内容 → null。 */
function parseAuthCheck(c) {
  if (!c || typeof c !== 'object') return null;
  if (c.checks && typeof c.checks === 'object') {
    const checks = {};
    for (const [base, e] of Object.entries(c.checks)) if (e && typeof e.tokenHash === 'string') checks[base] = e;
    return { version: 2, checks };
  }
  if (typeof c.tokenHash === 'string' && typeof c.apiBase === 'string') {
    const { apiBase: base, ...entry } = c;
    return { version: 2, checks: { [base]: entry } };
  }
  return null;
}

/**
 * 登录校验缓存（只存 token 的 sha256 摘要，不存 token 本身），按后端地址分条：
 * { version: 2, checks: { [apiBase]: {tokenHash, validatedAt?, checkedAt?, revoked?, user?} } }。
 * 旧版单条格式（顶层就是 {tokenHash, apiBase, ...}）读入时自动迁移成一条。锁内读；读错误与 LOCK_TIMEOUT 原样抛出。
 * @returns {{version:2, checks:Record<string,{tokenHash:string, validatedAt?:string, checkedAt?:string, revoked?:boolean, user?:object|null}>} | null}
 */
export function readAuthCheck(env = process.env) {
  const p = authCheckPath(env);
  return readLocked(p, () => parseAuthCheck(readJsonFile(p)));
}

/**
 * 在短时独占锁内 mutate(当前缓存 | null) → 新缓存并原子写回。
 * record* 在同步路径上调用，所以用 fsx.withLockSync（持锁几毫秒；排队 10 s 仍抢不到抛 LOCK_TIMEOUT）。
 * 读错误、锁超时、写失败都原样抛出（读错误绝不当作空缓存，否则会抹掉其他后端的条目）：
 * 调用方（capabilities.putCheck）把它变成可见的 AUTH_CACHE_WRITE_FAILED 警告。
 */
export function updateAuthCheck(mutate, env = process.env) {
  const p = authCheckPath(env);
  return writeLocked(p, env, () => writePrivateJson(p, mutate(parseAuthCheck(readJsonFile(p))), env));
}
export function clearAuthCheck(env = process.env) {
  const p = authCheckPath(env);
  if (!existsSync(p)) return;
  writeLocked(p, env, () => rmSync(p, { force: true }));
}

/** 脱敏显示 token。 */
export function maskToken(t) {
  if (!t) return '';
  return t.length <= 8 ? '****' : `${t.slice(0, 4)}…${t.slice(-4)}`;
}
