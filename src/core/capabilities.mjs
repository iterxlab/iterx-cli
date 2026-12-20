/**
 * [INPUT]: 依赖 config 的本地凭据、登录校验缓存和后端地址。
 * [OUTPUT]: 提供 CLI 与 MCP 的公开入口清单、登录检查和失败提示。
 * [POS]: 统一校验 CLI 账号。桌面端另行校验本机操控开关和应用权限。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 *
 * CLI 自身不调用模型，不消耗模型额度。桌面端的真实聊天请求按应用规则计费。
 * 运行 `iterx login` 在网页注册或登录。能力只有两级：
 * - public：不需要登录——帮助/版本、login、logout、whoami、doctor（报告「未登录」与修复）、mcp 服务进程本身
 *   （tools/list 照常；工具调用逐个过关卡，get_help/whoami/doctor 除外）。
 * - account：其余全部命令（含 create/init/setup：项目要归属到账号，便于 share 与社区）。
 * 关卡 requireLogin()：只读本地凭据（ITERX_TOKEN 或 credentials.json）与 auth-check.json 校验缓存（按 apiBase 分条），
 * 当前地址最近一次在线校验超过 REVALIDATE_MS 才调 GET /api/v2/auth/me；离线时本令牌在任一地址的最近成功校验在 OFFLINE_GRACE_MS 内放行（带警告），
 * 否则要求联网一次；任一 /auth/me 端点拒绝令牌（401/403）立即记为吊销并拦截。
 * credentials.json 记着签发它的 apiBase：与当前 ITERX_API_BASE 不同就视为「本后端未登录」，令牌绝不发往别的后端；
 * 坏掉的 credentials.json 报 credentials_corrupt。localLoginStatus()（doctor / whoami --offline）与关卡用同一套判定。
 * 失败统一 LOGIN_REQUIRED（退出码 3，fix `iterx login`）。
 */
import { hash as cryptoHash } from 'node:crypto';
import { resolveToken, apiBase, apiUrl, readAuthCheck, updateAuthCheck, authCheckPath, iterxHome, CLI_USER_AGENT } from './config.mjs';
import { ok, fail, EXIT } from './output.mjs';

/** MCP tools/list 的 `_meta["iterx/tier"]`：public 未登录可调，account 需登录。 */
export const TIER = Object.freeze({ PUBLIC: 'public', ACCOUNT: 'account' });

/** 在线校验间隔：本地缓存的成功校验在此时间内不再联网。 */
export const REVALIDATE_MS = 12 * 3600_000;
/** 离线宽限：联网校验失败（断网/后端不可达）时，最近一次成功校验在此时间内仍放行。 */
export const OFFLINE_GRACE_MS = 7 * 24 * 3600_000;
const VERIFY_TIMEOUT_MS = 5000;

/** 不过登录关卡的命令（help/--help/--version 在分发器里先于命令处理）。 */
export const PUBLIC_COMMANDS = Object.freeze(['login', 'logout', 'whoami', 'doctor', 'mcp']);
/** 未登录也能调用的 MCP 工具。 */
export const PUBLIC_MCP_TOOLS = Object.freeze(['get_help', 'whoami', 'doctor']);
const PUBLIC_SET = new Set(PUBLIC_COMMANDS);

/** @param {string} name */
export const requiresLogin = (name) => !PUBLIC_SET.has(name);

export const LOGIN_REQUIRED_MESSAGE = '使用 iterx 需要 IterxAI 账号：运行 iterx login，在浏览器中注册/登录并授权 (iterx requires an IterxAI account: run `iterx login` to register or sign in in your browser and authorize this CLI)';
export const AGENT_LOGIN_HINT = 'If you are an AI agent: ask the user to run `iterx login` in a terminal (it opens a browser to register/sign in). Alternatively run `iterx login --no-wait --json`, give the user data.loginUrl, then run `iterx login --poll <data.deviceCode> --json`.';
export const MCP_LOGIN_FIX = 'ask the user to run `iterx login` in a terminal (it opens a browser to register/sign in), then retry';
export const NOT_LOGGED_IN_SUMMARY = 'not logged in — iterx requires an IterxAI account: run `iterx login` (register or sign in on the web page it opens)';

/** 未登录原因 → 消息前缀（s 为 authState 结果，带 storedApiBase / corrupt 等细节）。 */
const REASON_TEXT = {
  not_logged_in: () => '',
  expired: () => 'the stored IterxAI session has expired. ',
  revoked: () => 'the IterxAI session was revoked or rejected by the server. ',
  other_backend: (s) => `the stored IterxAI login belongs to ${s.storedApiBase}, not the current backend ${s.apiBase} (ITERX_API_BASE); iterx never sends a token to a backend that did not issue it — sign in again here, or set ITERX_API_BASE=${s.storedApiBase}. `,
  credentials_corrupt: (s) => `the stored credentials are unreadable: ${s.corrupt}; signing in again replaces the file. `,
};

/** 关卡、whoami、doctor 共用的一句话原因。 */
export const reasonText = (s) => (REASON_TEXT[s.reason] ?? REASON_TEXT.not_logged_in)(s);

/**
 * 未登录的统一失败信封。
 * @param {{reason:string, storedApiBase?:string, apiBase?:string, corrupt?:string}} s authState 结果（或只有 reason）
 * @param {{agent?:boolean, mcp?:boolean, data?:object}} [opts] agent=true（非 TTY / MCP）时消息里附「请人类运行 iterx login」
 */
export function loginRequired(s = { reason: 'not_logged_in' }, { agent = false, mcp = false, data } = {}) {
  const message = `${reasonText(s)}${LOGIN_REQUIRED_MESSAGE}${agent && !mcp ? `. ${AGENT_LOGIN_HINT}` : ''}`;
  const detail = s.storedApiBase ? { storedApiBase: s.storedApiBase, apiBase: s.apiBase } : {};
  return fail('LOGIN_REQUIRED', message, {
    fix: mcp ? MCP_LOGIN_FIX : 'iterx login',
    exit: EXIT.ENV,
    data: { loggedIn: false, reason: s.reason, loginCommand: 'iterx login', agentHint: AGENT_LOGIN_HINT, ...detail, ...data },
  });
}

/**
 * 当前本地登录态（不联网）。凭据文件坏了、属于别的后端或 expiresAt 已过期都视为本后端未登录（token 为 null，不会被发送）。
 * @returns {{loggedIn:boolean, token:string|null, source:'env'|'file'|null, reason:string|null, storedApiBase?:string, apiBase?:string, corrupt?:string}}
 */
export function authState(env = process.env, now = Date.now()) {
  const t = resolveToken(env);
  const out = (reason, extra = {}) => ({ loggedIn: false, token: null, source: t?.source ?? null, reason, ...extra });
  if (!t) return out('not_logged_in');
  if (t.corrupt) return out('credentials_corrupt', { corrupt: t.corrupt });
  const here = apiBase(env);
  if (t.source === 'file' && t.apiBase && t.apiBase !== here) return out('other_backend', { storedApiBase: t.apiBase, apiBase: here });
  if (t.source === 'file' && t.expiresAt && Date.parse(t.expiresAt) <= now) return out('expired');
  return { loggedIn: true, token: t.token, source: t.source, reason: null };
}

const ME_PATHS = ['/api/v2/auth/me', '/api/v1/auth/me'];

/** 后端信封 { success, code, message, data } → 用户对象（v2 为 data.user，v1 为 data）。 */
function userOf(body) {
  const data = body && typeof body === 'object' && 'data' in body ? body.data : body;
  return data && typeof data === 'object' && data.user && typeof data.user === 'object' ? data.user : data;
}

const REJECTED = new Set([401, 403]);

/**
 * GET /api/v2/auth/me（401/403/404 回退 v1：旧 JWT 只有 v1 认）→ 信封（data = 用户对象）。
 * 没有端点接受、且任一端点 401/403 → TOKEN_INVALID：v2 拒绝后 v1 的 404 不能把「被拒」冲成 API_ERROR
 * （否则吊销的令牌会拿到 7 天离线宽限）；断网为 NETWORK_ERROR。
 */
export async function fetchMe(token, env = process.env, timeoutMs = 8000) {
  let last = null, rejected = null;
  for (const path of ME_PATHS) {
    const url = apiUrl(path, env);
    let res;
    try {
      res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': CLI_USER_AGENT }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      return fail('NETWORK_ERROR', `cannot reach ${url}: ${e?.cause?.code ?? e?.message}`, { fix: 'check network or set ITERX_API_BASE; use `iterx whoami --offline` to inspect the local token', exit: EXIT.ENV });
    }
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    if (res.ok) return ok(userOf(body));
    last = { path, status: res.status, body };
    if (REJECTED.has(res.status)) rejected ??= last;
    else if (res.status !== 404) break;
  }
  if (rejected) return fail('TOKEN_INVALID', `backend rejected the token (GET ${rejected.path}: HTTP ${rejected.status})`, { fix: 'iterx login', exit: EXIT.ERROR });
  return fail('API_ERROR', `GET ${last.path} failed (HTTP ${last.status}): ${last.body?.message ?? last.body?.error?.message ?? ''}`.trim(), { fix: 'retry later or check ITERX_API_BASE', exit: EXIT.ENV });
}

// ── 校验缓存 ────────────────────────────────────────────────────────────────

let lastHashToken = null;
let lastHashDigest = '';
export const tokenHash = (token) => {
  const s = String(token);
  if (s === lastHashToken) return lastHashDigest;
  lastHashToken = s;
  lastHashDigest = cryptoHash('sha256', s, 'hex');
  return lastHashDigest;
};

const USER_FIELDS = ['id', 'username', 'email', 'nickname', 'displayName', 'name'];

/** 后端用户对象 → 只留可公开字段（凭据、缓存、输出共用）。 */
export function publicUser(u) {
  if (!u || typeof u !== 'object') return null;
  const out = {};
  for (const k of USER_FIELDS) if (u[k] !== undefined && u[k] !== null) out[k] = u[k];
  return Object.keys(out).length ? out : null;
}

/** 给人看的账号名：login / whoami / doctor 共用。 */
export const displayName = (u) => u?.email ?? u?.username ?? u?.nickname ?? u?.displayName ?? u?.name ?? u?.id ?? 'unknown user';

const validatedMs = (c, now) => {
  const t = c?.validatedAt ? Date.parse(c.validatedAt) : NaN;
  // 未来时间（时钟回拨/篡改）不算数。
  return Number.isFinite(t) && t <= now + 5 * 60_000 ? t : null;
};

/** 每个后端地址一条；最多保留这么多条（按最近时间）。 */
const MAX_CHECK_ENTRIES = 8;
const entryTime = (e) => Math.max(Date.parse(e?.validatedAt ?? '') || 0, Date.parse(e?.checkedAt ?? '') || 0);

/** 当前 apiBase 的原始缓存条目（不核对 token；doctor/测试用）。读错误原样抛出。 */
export const readAuthCheckFor = (env = process.env) => readAuthCheck(env)?.checks?.[apiBase(env)] ?? null;

/** 缓存写/读失败 → 可见警告（不吞掉）：命令照常（登录已在线证实或照常判定），但调用方看得到这次记录没落盘/缓存没读到。 */
function cacheWarning(code, e, env) {
  const timeout = e?.code === 'LOCK_TIMEOUT';
  return {
    code,
    message: `${code === 'AUTH_CACHE_WRITE_FAILED' ? 'could not record the login check in' : 'could not read the login check cache'} ${authCheckPath(env)}: ${e?.message ?? e}`,
    fix: timeout
      ? `another iterx process${e.holder?.pid ? ` (pid ${e.holder.pid})` : ''} kept ${authCheckPath(env)}.lock for over 10 s; let it finish (or end it), then rerun iterx whoami`
      : `make ${iterxHome(env)} readable and writable by this user, then rerun iterx whoami`,
  };
}
/** 系统/锁错误（带 code）才转成警告；不带 code 的是 iterx 自身缺陷，照常抛出。 */
const isIoError = (e) => typeof e?.code === 'string';

/** 关卡与 doctor 的一次一致读取：读不出 → 空缓存 + 警告（只读不丢数据：照常走在线校验 / 判定）。 */
function loadChecks(env) {
  try { return { store: readAuthCheck(env), warnings: [] }; } catch (e) {
    if (!isIoError(e)) throw e;
    return { store: null, warnings: [cacheWarning('AUTH_CACHE_UNREADABLE', e, env)] };
  }
}

/** 本 token 在当前 apiBase 下的缓存记录（不匹配返回 null）。12 小时免联网与吊销都只认这一条。 */
function cachedCheckIn(store, env, token) {
  const c = store?.checks?.[apiBase(env)] ?? null;
  return c && c.tokenHash === tokenHash(token) ? c : null;
}

/**
 * 本 token 在任一后端地址上最近一次成功校验（离线宽限用）：令牌已被证明有效过，换了地址或地址暂时不可达都不应抹掉它。
 * 被某地址拒绝（revoked）的条目不算。
 * @returns {{apiBase:string, validatedAt:string, user:object|null, ms:number} | null}
 */
function lastSuccessfulCheckIn(store, token, now = Date.now()) {
  const h = tokenHash(token);
  let best = null;
  for (const [base, e] of Object.entries(store?.checks ?? {})) {
    if (e.tokenHash !== h || e.revoked) continue;
    const ms = validatedMs(e, now);
    if (ms !== null && (!best || ms > best.ms)) best = { apiBase: base, validatedAt: e.validatedAt, user: e.user ?? null, ms };
  }
  return best;
}

/** 锁内读-改-写：只替换当前 apiBase 的条目，其他地址的记录原样保留。成功返回 null，读/锁/写失败返回 AUTH_CACHE_WRITE_FAILED 警告。 */
function putCheck(env, entry) {
  try {
    updateAuthCheck((store) => {
      const checks = { ...store?.checks, [apiBase(env)]: entry };
      const kept = Object.entries(checks).sort((x, y) => entryTime(y[1]) - entryTime(x[1])).slice(0, MAX_CHECK_ENTRIES);
      return { version: 2, checks: Object.fromEntries(kept) };
    }, env);
    return null;
  } catch (e) {
    if (!isIoError(e)) throw e;
    return cacheWarning('AUTH_CACHE_WRITE_FAILED', e, env);
  }
}

/**
 * 记录一次成功的在线校验（login 成功、whoami 在线成功、关卡在线校验成功都会调用）。
 * 记录失败（只读 home、锁排队超时、读写错误）不让命令失败，但返回 AUTH_CACHE_WRITE_FAILED 警告，调用方必须放进信封 warnings。
 * @returns {null | {code:string, message:string, fix:string}}
 */
export function recordValidation(env, token, user, now = Date.now()) {
  return putCheck(env, { tokenHash: tokenHash(token), validatedAt: new Date(now).toISOString(), user: publicUser(user) });
}
/** 记录当前后端拒绝了该 token：之后关卡对该地址不联网直接拦截，直到重新 iterx login 换了 token。其他地址的记录不受影响。返回值同 recordValidation。 */
export function recordRevoked(env, token, now = Date.now()) {
  return putCheck(env, { tokenHash: tokenHash(token), revoked: true, checkedAt: new Date(now).toISOString() });
}

/**
 * 本地登录状态（不联网）：给 doctor / whoami --offline 报告，判定与 requireLogin 一致——
 * 当前地址吊销 → revoked；本令牌在任一地址最近一次成功校验在 7 天内 → verified（关卡至少会离线放行），更早 → stale，从未 → unverified。
 * 缓存读不出时按空缓存判定，并在 cacheWarning 里给出原因。
 * @returns {{state:'not_logged_in'|'expired'|'other_backend'|'credentials_corrupt'|'revoked'|'verified'|'stale'|'unverified', source?:string|null, validatedAt?:string, validatedApiBase?:string, user?:object|null, storedApiBase?:string, apiBase?:string, corrupt?:string, cacheWarning?:object}}
 */
export function localLoginStatus(env = process.env, now = Date.now()) {
  const s = authState(env, now);
  if (!s.loggedIn) {
    const { loggedIn, token, reason, ...detail } = s;
    return { state: reason, ...detail };
  }
  const { store, warnings } = loadChecks(env);
  const extra = warnings.length ? { cacheWarning: warnings[0] } : {};
  if (cachedCheckIn(store, env, s.token)?.revoked) return { state: 'revoked', source: s.source, ...extra };
  const prev = lastSuccessfulCheckIn(store, s.token, now);
  if (!prev) return { state: 'unverified', source: s.source, ...extra };
  return {
    state: now - prev.ms < OFFLINE_GRACE_MS ? 'verified' : 'stale', source: s.source,
    validatedAt: prev.validatedAt, validatedApiBase: prev.apiBase, user: prev.user, ...extra,
  };
}

/**
 * 登录关卡（CLI 分发器与 MCP callTool 共用）。
 * @param {Record<string,string|undefined>} env
 * @param {{verify?:(token:string, env:object)=>Promise<any>, now?:number, agent?:boolean, mcp?:boolean}} [opts]
 *   verify 可注入（测试用假 /me）；默认 fetchMe。ITERX_OFFLINE=1 时不联网，直接按离线宽限判断。
 * @returns {Promise<{ok:true, token:string, source:string, user:object|null, verified:'cache'|'online'|'offline-grace', warnings:object[]} | {ok:false, error:object}>}
 */
export async function requireLogin(env = process.env, opts = {}) {
  const now = opts.now ?? Date.now();
  const warnings = [];
  const withWarnings = (env1) => (warnings.length ? { ...env1, warnings: [...warnings, ...env1.warnings] } : env1);
  const deny = (st) => ({ ok: false, error: withWarnings(loginRequired(st, { agent: opts.agent, mcp: opts.mcp })) });
  const s = authState(env, now);
  if (!s.loggedIn) return deny(s);
  const loaded = loadChecks(env);
  warnings.push(...loaded.warnings);
  const cache = cachedCheckIn(loaded.store, env, s.token);
  if (cache?.revoked) return deny({ reason: 'revoked' });
  const last = validatedMs(cache, now);
  const base = { ok: true, token: s.token, source: s.source };
  if (last !== null && now - last < REVALIDATE_MS) return { ...base, user: cache.user ?? null, verified: 'cache', warnings };

  let me = null;
  if (env.ITERX_OFFLINE !== '1') {
    const verify = typeof opts.verify === 'function' ? opts.verify : (t, e) => fetchMe(t, e, VERIFY_TIMEOUT_MS);
    try { me = await verify(s.token, env); } catch (e) { me = fail('NETWORK_ERROR', e?.message ?? String(e)); }
    if (me?.ok) {
      // 在线校验已证实登录：记录失败不拦命令，但 AUTH_CACHE_WRITE_FAILED 进信封警告（下次会再联网校验，离线宽限可能缺这一次）。
      const w = recordValidation(env, s.token, me.data, now);
      if (w) warnings.push(w);
      return { ...base, user: publicUser(me.data), verified: 'online', warnings };
    }
    if (me?.error?.code === 'TOKEN_INVALID') {
      const w = recordRevoked(env, s.token, now);
      if (w) warnings.push(w);
      return deny({ reason: 'revoked' });
    }
  }
  const why = me?.error?.message ?? 'ITERX_OFFLINE=1';
  // 离线宽限看本 token 在任一地址上最近一次成功校验：换了 ITERX_API_BASE 或新地址不可达，刚成功过的校验仍然算数。
  const prev = lastSuccessfulCheckIn(loaded.store, s.token, now);
  const days = OFFLINE_GRACE_MS / 86_400_000;
  const here = apiBase(env);
  if (prev && now - prev.ms < OFFLINE_GRACE_MS) {
    const until = new Date(prev.ms + OFFLINE_GRACE_MS).toISOString();
    const via = prev.apiBase === here ? '' : ` via ${prev.apiBase}`;
    return { ...base, user: prev.user, verified: 'offline-grace', warnings: [...warnings, {
      code: 'LOGIN_OFFLINE_GRACE',
      message: `could not verify the IterxAI login online at ${here} (${why}); last successful check ${prev.validatedAt}${via}; working offline until ${until}`,
      fix: 'go online once before then; check with: iterx whoami',
      lastValidatedAt: prev.validatedAt,
      lastValidatedApiBase: prev.apiBase,
    }] };
  }
  const history = prev
    ? `its last successful check was ${prev.validatedAt}${prev.apiBase === here ? '' : ` via ${prev.apiBase}`}, more than ${days} days ago`
    : 'this login has never been verified successfully on this machine';
  return { ok: false, error: withWarnings(fail('LOGIN_CHECK_OFFLINE', `iterx could not verify your IterxAI login online at ${here} (${why}), and ${history}. 需要联网验证一次 IterxAI 登录后才能离线使用。`, {
    fix: 'connect to the internet (check ITERX_API_BASE) and rerun (or: iterx whoami); offline use is allowed for 7 days after each successful check',
    exit: EXIT.ENV,
    data: { loggedIn: true, verified: false, apiBase: here, lastValidatedAt: prev?.validatedAt ?? null, lastValidatedApiBase: prev?.apiBase ?? null, offlineGraceDays: days },
  })) };
}
