/**
 * [INPUT]: 依赖 core/config 的凭据与进行中设备码存取，core/capabilities 的 fetchMe/recordValidation/publicUser/displayName，
 *          core/browser 的 safeBrowserUrl/browserSkipReason/launchBrowser，core/output 的信封与 signalExit，bridge/args 的 parse。
 * [OUTPUT]: 对外提供 command、run(ctx)、logout(ctx, local)、DEVICE_GRANT_TYPE。
 * [POS]: commands 的账号登录。唯一的交互登录是 OAuth 设备码（RFC 8628），与 `gh auth login` 同一路线；logout.mjs 复用 logout()。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 *
 * 使用 iterx 需要 IterxAI 账号（关卡见 core/capabilities.mjs）；登录都发生在 IterxAI 社区网站的设备授权页，没有账号就在网页上注册。
 * 登录成功同时写 auth-check.json 校验缓存，logout 一并清除。iterx 自身不含任何 AI 功能；账号只用来归属项目与社区。
 *
 * 为何只有设备码：回环回调（127.0.0.1）要求浏览器点「继续」时 CLI 进程还活着；终端关了、Ctrl+C、旧链接、浏览器与 CLI 不在同一台机器，
 * 用户都会落在一张打不开的 127.0.0.1 页面上，且无人能告诉他发生了什么。设备码由 CLI 主动轮询，进程死了码还在，
 * `iterx login --continue` 接着等；SSH / 远程机器同样可用。
 *
 * - `iterx login`：POST /api/v2/cli/device/code 拿 user_code + verification_uri(_complete)（社区 #/device 页，码已预填），存
 *   $ITERX_HOME/device-login.json（0600）；能打开浏览器就用 core/browser.mjs 打开 verification_uri_complete（--open 强制、--no-open /
 *   ITERX_NO_BROWSER / CI / SSH / 无图形界面不开，可经 ctx.deps.openBrowser 注入），无论开没开都把链接与验证码写到 stderr；
 *   然后按 interval（至少 1 s）轮询 POST /api/v2/cli/device/token（slow_down 加大间隔；断网按指数退避重试直到截止，不因一次断网放弃），
 *   批准后存会话（loginMethod:'device'）并打印登录的账号。
 * - 截止：--timeout（默认等到码过期）→ LOGIN_TIMEOUT；SIGINT/SIGTERM（或 ctx.signal 中止）→ LOGIN_INTERRUPTED，退出码 128+信号号
 *   （Ctrl+C → 130）。两者都保留 device-login.json，并说明可用 `iterx login --continue` 续等到 expiresAt，过期了就重新 `iterx login`。
 * - agent：--json 或 stdout 不是终端时新登录默认等同 --no-wait（立即返回 loginUrl + deviceCode + next，不阻塞）；--wait、--open 或 --timeout 才等。
 *   `--poll <device_code>` 续等任意码，`--continue` 续等本机保存的码；加 --no-wait 只轮询一次。--desktop 已删除，传入返回 USAGE。
 * - `--token <t>`（或 ITERX_TOKEN）：直接保存访问令牌，可选 `--verify` 调 /auth/me 校验。
 * - `--logout`（等同 `iterx logout`）：服务端撤销当前 CLI 会话（GET /api/v2/cli/sessions 找 current → DELETE /api/v2/cli/sessions/:id，
 *   旧后端回退 POST /api/v2/auth/logout；`--local` 跳过）并删除本地凭据。撤销只发往签发该凭据的 apiBase。
 * 永不读取 stdin；等待期间只轮询网络。
 */
import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';
import {
  writeCredentials, clearCredentials, maskToken, apiBase, apiUrl, readCredentials,
  readDeviceLogin, writeDeviceLogin, updateDeviceLoginIf, clearDeviceLogin, clearAuthCheck,
} from '../core/config.mjs';

import { parse } from '../bridge/args.mjs';
import { ok, fail, EXIT, signalExit } from '../core/output.mjs';
import { fetchMe, recordValidation, publicUser, displayName } from '../core/capabilities.mjs';
import { safeBrowserUrl, browserSkipReason, launchBrowser } from '../core/browser.mjs';

export const command = {
  name: 'login',
  summary: 'Sign in on the IterxAI community website with a one-time code (opens the page when it can) or store a token with --token',
  usage: 'iterx login [--wait|--no-wait] [--no-open|--open] [--timeout <sec>] | iterx login --poll <device_code> [--no-wait] | iterx login --continue [--no-wait] | iterx login --token <token> [--verify] | iterx logout [--local] [--json]',
};

export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const CODE_PATH = '/api/v2/cli/device/code';
const TOKEN_PATH = '/api/v2/cli/device/token';
const LOGOUT_PATH = '/api/v2/auth/logout';
const SESSIONS_PATH = '/api/v2/cli/sessions';
const REQUEST_TIMEOUT_MS = 10_000;
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'];

let cliVersion = '0.0.0';
try { cliVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; } catch { /* keep default */ }

/** 可中止的等待：signal 一到立即返回，不留定时器拖住进程。 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** HTTP JSON → { status, body } 或 { network: message }。signal 中止时同样返回 network（调用方先看 signal）。 */
async function requestJson(method, path, payload, env, { headers = {}, signal } = {}) {
  const url = apiUrl(path, env);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      headers: { accept: 'application/json', 'user-agent': `iterx-cli/${cliVersion}`, ...(payload !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: payload !== undefined ? JSON.stringify(payload ?? {}) : undefined,
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, body, url };
  } catch (e) {
    return { network: `cannot reach ${url}: ${e?.cause?.code ?? e?.message}`, url };
  }
}
const postJson = (path, payload, env, opts) => requestJson('POST', path, payload ?? {}, env, opts);

const networkFail = (r, fix = 'check network or set ITERX_API_BASE, then retry') => fail('NETWORK_ERROR', r.network, { fix, exit: EXIT.ENV });

/** 后端给的轮询间隔（秒）→ 至少 1 s；缺失/非法用 dflt。 */
const intervalSec = (v, dflt) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? dflt : Math.max(1, Number(v)));
/** 连续网络失败时的等待（秒）：间隔 × 2^n，封顶 60 s。 */
const backoffSec = (interval, fails) => Math.min(60, interval * 2 ** fails);

const CONTINUE = 'iterx login --continue';
const pollCommand = (p) => `iterx login --poll ${p.deviceCode}`;
/** 本机存着这个码 → --continue 可续；外来的码（--poll 别处发的）只能 --poll。 */
const resumeCommand = (p) => (p.expiryGuessed ? pollCommand(p) : CONTINUE);
const loginUrl = (p) => p.verificationUriComplete ?? p.verificationUri;
const anyDeviceHint = (p) => `在任意设备的浏览器打开 ${loginUrl(p)} 完成登录${p.userCode ? `（验证码 ${p.userCode}）` : ''}`;

/** 中断/超时后告诉用户：码还在，用什么续、续到什么时候，过期了怎么办。 */
function keptHint(p) {
  const until = p.expiryGuessed ? '' : ` until ${p.expiresAt}`;
  return `the pending code is kept: resume with \`${resumeCommand(p)}\`${until}; if it has expired, run \`iterx login\` again`;
}

function pendingData(p, extra = {}) {
  return {
    pending: true,
    userCode: p.userCode ?? null,
    verificationUri: p.verificationUri ?? null,
    verificationUriComplete: p.verificationUriComplete ?? null,
    loginUrl: loginUrl(p) ?? null,
    // 给 agent 原样转告用户的一句话（--json 不带 text）。
    hint: loginUrl(p) ? anyDeviceHint(p) : null,
    deviceCode: p.deviceCode,
    expiresAt: p.expiresAt,
    interval: p.interval,
    apiBase: p.apiBase,
    next: pollCommand(p),
    ...extra,
  };
}

/** 只清掉属于本次流程的进行中设备码（--poll 别的码时不误删）。 */
function clearPending(ctx, pending) {
  clearDeviceLogin(ctx.env, pending?.deviceCode);
}

// ── 申请设备码 ────────────────────────────────────────────────────────────

async function requestDeviceCode(ctx, clientName) {
  const r = await postJson(CODE_PATH, { client_name: clientName }, ctx.env);
  if (r.network) return networkFail(r);
  if (r.status === 404) {
    return fail('DEVICE_LOGIN_UNAVAILABLE', `backend ${apiBase(ctx.env)} has no device-code login route`,
      { fix: 'check ITERX_API_BASE (default https://api.iterx.ai), or store a token: iterx login --token <token>', exit: EXIT.ENV });
  }
  if (r.status === 429) {
    return fail('RATE_LIMITED', 'too many device login requests from this address', { fix: 'wait a minute, then: iterx login', exit: EXIT.ERROR });
  }
  const d = r.body?.data;
  if (r.status !== 200 || !d?.device_code || !d?.user_code) {
    return fail('API_ERROR', `POST ${CODE_PATH} failed (HTTP ${r.status}): ${r.body?.message ?? ''}`.trim(), { fix: 'retry later or check ITERX_API_BASE', exit: EXIT.ENV });
  }
  const pending = {
    deviceCode: d.device_code,
    userCode: d.user_code,
    verificationUri: d.verification_uri,
    verificationUriComplete: d.verification_uri_complete ?? null,
    interval: intervalSec(d.interval, 5),
    expiresAt: new Date(Date.now() + (Number(d.expires_in) || 600) * 1000).toISOString(),
    apiBase: apiBase(ctx.env),
    clientName,
  };
  writeDeviceLogin(pending, ctx.env);
  return ok(pending);
}

// ── 轮询 ──────────────────────────────────────────────────────────────────

/** 单次轮询 → { kind: 'success'|'pending'|'slow_down'|'expired'|'denied'|'invalid'|'unavailable'|'error'|'network', ... } */
async function pollOnce(ctx, pending, signal) {
  const r = await postJson(TOKEN_PATH, { device_code: pending.deviceCode, grant_type: DEVICE_GRANT_TYPE }, ctx.env, { signal });
  if (r.network) return { kind: 'network', raw: r };
  if (r.status === 200 && r.body?.data?.session_token) return { kind: 'success', data: r.body.data };
  if (r.status === 404 && !r.body?.data?.error) return { kind: 'unavailable' };
  const err = r.body?.data?.error ?? String(r.body?.code ?? '').toLowerCase();
  const interval = intervalSec(r.body?.data?.interval, undefined);
  switch (err) {
    case 'authorization_pending': return { kind: 'pending', interval };
    case 'slow_down': return { kind: 'slow_down', interval };
    case 'expired_token': return { kind: 'expired' };
    case 'access_denied': return { kind: 'denied' };
    case 'invalid_grant': return { kind: 'invalid' };
    default: return { kind: 'error', status: r.status, message: r.body?.message ?? '' };
  }
}

/** 终态（拒绝/过期/失效）：码已无用，清掉；重新 `iterx login`。 */
function terminalFail(kind, ctx, pending) {
  clearPending(ctx, pending);
  if (kind === 'expired') return fail('EXPIRED_TOKEN', 'the login code expired before it was approved; run `iterx login` again for a new code', { fix: 'iterx login', exit: EXIT.ERROR });
  if (kind === 'denied') return fail('ACCESS_DENIED', 'the login request was denied on the IterxAI approval page; run `iterx login` again to start over', { fix: 'iterx login  (and approve the code)', exit: EXIT.ERROR });
  return fail('INVALID_GRANT', 'the login code is invalid or was already used; run `iterx login` again for a new code', { fix: 'iterx login', exit: EXIT.ERROR });
}

/** 停止等待但保留码：超时（LOGIN_TIMEOUT，退出码 1）或信号（LOGIN_INTERRUPTED，退出码 128+N）。 */
function stopWaiting(pending, signalName) {
  const data = pendingData(pending, signalName ? { signal: signalName } : {});
  if (!signalName) {
    return fail('LOGIN_TIMEOUT', `stopped waiting before the code was approved; ${keptHint(pending)}`, { fix: resumeCommand(pending), exit: EXIT.ERROR, data });
  }
  return fail('LOGIN_INTERRUPTED', `interrupted by ${signalName} before the code was approved; ${keptHint(pending)}`, { fix: resumeCommand(pending), exit: signalExit(signalName), data });
}

/** 会话落盘：凭据（0600）+ 校验缓存 + 公开用户字段；清掉进行中的码。 */
function storeSession(ctx, data, pending) {
  const user = publicUser(data.user);
  const file = writeCredentials(data.session_token, ctx.env, { loginMethod: 'device', expiresAt: data.expires_at ?? null, scope: data.scope ?? null, user });
  const recorded = recordValidation(ctx.env, data.session_token, user);
  clearPending(ctx, pending);
  return ok({
    loggedIn: true, stored: true, file, token: maskToken(data.session_token), apiBase: apiBase(ctx.env),
    user, expiresAt: data.expires_at ?? null, scope: data.scope ?? null, loginMethod: 'device', userCode: pending.userCode ?? null,
    ...(pending.browser ? { browser: pending.browser, browserOpened: pending.browser.opened } : {}),
    text: `已登录 IterxAI：${displayName(user)}\nlogged in as ${displayName(user)} @ ${apiBase(ctx.env)}; token ${maskToken(data.session_token)} saved to ${file}`,
  }, recorded ? [recorded] : []);
}

/** 运行期字段（browser、expiryGuessed）不写进 device-login.json。 */
function stripRuntime(p) {
  const { expiryGuessed, browser, ...rest } = p;
  return rest;
}

/** 非终态的一次轮询结果 → 新间隔；间隔变了就记下（续等时沿用）。 */
function nextInterval(ctx, pending, r) {
  const interval = r.kind === 'slow_down' ? (r.interval ?? pending.interval + 5) : (r.interval ?? pending.interval);
  if (interval === pending.interval) return pending;
  const next = { ...pending, interval };
  if (!next.expiryGuessed) updateDeviceLoginIf(next.deviceCode, stripRuntime(next), ctx.env);
  return next;
}

/** --no-wait 的单次轮询：还没批准 → ok + AUTHORIZATION_PENDING 警告。 */
function pendingOnce(pending) {
  const where = loginUrl(pending) ? anyDeviceHint(pending) : 'approve the code on the IterxAI web page';
  return ok(pendingData(pending, { text: `waiting for approval: ${where}; then run: ${pollCommand(pending)}` }),
    [{ code: 'AUTHORIZATION_PENDING', message: 'the device code has not been approved yet', fix: pollCommand(pending) }]);
}

/** 轮询结果里的硬失败 → 信封；可继续等的返回 null。 */
function pollFailure(ctx, pending, r) {
  if (r.kind === 'unavailable') return fail('DEVICE_LOGIN_UNAVAILABLE', `backend ${apiBase(ctx.env)} has no device-code login route`, { fix: 'iterx login --token <token>', exit: EXIT.ENV });
  if (r.kind === 'error') return fail('API_ERROR', `POST ${TOKEN_PATH} failed (HTTP ${r.status}): ${r.message}`.trim(), { fix: pollCommand(pending), exit: EXIT.ENV });
  if (r.kind === 'expired' || r.kind === 'denied' || r.kind === 'invalid') return terminalFail(r.kind, ctx, pending);
  return null;
}

/**
 * 轮询直到批准 / 终态 / 截止 / 中断。
 * @param {{once?: boolean, timeoutMs?: number, signal?: AbortSignal}} opts once=true 只轮询一次；signal.reason 为信号名
 */
async function pollDevice(ctx, pending, opts = {}) {
  const { signal } = opts;
  const expiresAtMs = Date.parse(pending.expiresAt);
  const deadline = Math.min(expiresAtMs, opts.timeoutMs ? Date.now() + opts.timeoutMs : Infinity);
  let netFails = 0;
  for (;;) {
    const r = await pollOnce(ctx, pending, signal);
    // 已签发的会话优先于中断：落盘，不浪费一次批准。
    if (r.kind === 'success') return storeSession(ctx, r.data, pending);
    if (signal?.aborted) return stopWaiting(pending, signal.reason);
    let waitSec;
    if (r.kind === 'network') {
      // 十分钟的等待里一次断网不算失败：退避重试，直到截止时间。
      waitSec = backoffSec(pending.interval, netFails++);
      if (opts.once || Date.now() + waitSec * 1000 >= deadline) return networkFail(r.raw, `check the network, then resume: ${resumeCommand(pending)}`);
    } else {
      netFails = 0;
      const failed = pollFailure(ctx, pending, r);
      if (failed) return failed;
      pending = nextInterval(ctx, pending, r);
      if (opts.once) return pendingOnce(pending);
      waitSec = pending.interval;
      if (Date.now() + waitSec * 1000 >= deadline) {
        if (!pending.expiryGuessed && Date.now() + waitSec * 1000 >= expiresAtMs) return terminalFail('expired', ctx, pending);
        return stopWaiting(pending);
      }
    }
    await sleep(waitSec * 1000, signal);
    if (signal?.aborted) return stopWaiting(pending, signal.reason);
  }
}

/**
 * 阻塞等待期间：SIGINT/SIGTERM 与 ctx.signal（MCP 取消、测试注入）汇成一个 AbortSignal，reason 为信号名。
 * 有 ctx.signal 时由调用方负责中止，不挂进程信号（MCP server 的 Ctrl+C 仍归它自己）。监听一次性、用完即摘：第二次 Ctrl+C 走默认行为。
 */
async function waitInterruptible(ctx, pending, opts) {
  const ac = new AbortController();
  const outer = ctx.signal;
  const onOuter = () => ac.abort(STOP_SIGNALS.includes(outer.reason) ? outer.reason : 'SIGINT');
  const handlers = outer ? [] : STOP_SIGNALS.map((sig) => [sig, () => ac.abort(sig)]);
  for (const [sig, h] of handlers) process.once(sig, h);
  if (outer?.aborted) onOuter(); else outer?.addEventListener('abort', onOuter, { once: true });
  try {
    const result = await pollDevice(ctx, pending, { ...opts, signal: ac.signal });
    // ^C 回显后另起一行，错误信息不和 ^C 挤在一起。
    if (result.error?.code === 'LOGIN_INTERRUPTED' && !ctx.json && ctx.io?.stderr?.isTTY) ctx.io.stderr.write('\n');
    return result;
  } finally {
    for (const [sig, h] of handlers) process.removeListener(sig, h);
    outer?.removeEventListener('abort', onOuter);
  }
}

// ── 浏览器：能否打开、怎么打开 ─────────────────────────────────────────────

const BROWSER_SKIP_TEXT = {
  NO_OPEN_FLAG: '--no-open',
  ITERX_NO_BROWSER: 'ITERX_NO_BROWSER=1',
  CI: '检测到 CI 环境',
  SSH: '检测到 SSH 会话',
  NO_DISPLAY: '没有图形界面（DISPLAY/WAYLAND_DISPLAY 未设置）',
  NO_URL: '后端没有返回登录链接',
  UNSAFE_URL: '登录链接不是 http(s)',
  OPEN_FAILED: '启动浏览器失败',
};

/**
 * 决定并执行打开 verification_uri_complete（缺省 verification_uri）→ { opened, url?, reason? }。
 * @param {'auto'|'force'|'never'} mode --open → force（无视环境探测），--no-open → never
 */
async function maybeOpenBrowser(ctx, p, mode) {
  if (mode === 'never') return { opened: false, reason: 'NO_OPEN_FLAG' };
  if (!loginUrl(p)) return { opened: false, reason: 'NO_URL' };
  const url = safeBrowserUrl(loginUrl(p));
  if (!url) return { opened: false, reason: 'UNSAFE_URL' };
  const skip = mode === 'force' ? null : browserSkipReason(ctx.env);
  if (skip) return { opened: false, url, reason: skip };
  return (await launchBrowser(ctx, url)) ? { opened: true, url } : { opened: false, url, reason: 'OPEN_FAILED' };
}

function instructionLines(p) {
  const url = loginUrl(p);
  const lines = [];
  if (p.browser?.opened) {
    lines.push(`已在浏览器打开 IterxAI 登录页：${url}`);
    lines.push(`用 IterxAI 账号登录，核对验证码 ${p.userCode} 后点「授权 iterx CLI」。没有账号？在打开的网页上注册。`);
    lines.push(`浏览器没打开？在任意设备的浏览器打开 ${url} 完成登录。`);
  } else {
    lines.push(`在任意设备的浏览器打开 ${url} 完成登录。没有账号？在打开的网页上注册。`);
    lines.push(`验证码：${p.userCode}${p.verificationUriComplete && p.verificationUri ? `（或打开 ${p.verificationUri} 手动输入）` : ''}`);
    const why = BROWSER_SKIP_TEXT[p.browser?.reason];
    if (why) lines.push(`（未自动打开浏览器：${why}）`);
  }
  return lines;
}

function printInstructions(ctx, p) {
  const lines = [
    ...instructionLines(p),
    `正在等待网页授权，验证码 ${p.userCode} 有效期至 ${p.expiresAt}。`,
    `Waiting for approval (expires ${p.expiresAt}). Ctrl+C stops waiting; resume with: ${CONTINUE}`,
  ];
  ctx.io.stderr.write(lines.join('\n') + '\n');
}

// ── 其他模式 ──────────────────────────────────────────────────────────────

/**
 * 服务端撤销：优先撤销当前 CLI 会话（GET /api/v2/cli/sessions → current → DELETE /api/v2/cli/sessions/:id），
 * 旧后端或非 CLI 会话回退 POST /api/v2/auth/logout。
 * @returns {Promise<{revoked:boolean, via?:string, sessionId?:string, warning?:any}>}
 */
const revokeFailed = (why) => ({ revoked: false, warning: { code: 'REVOKE_FAILED', message: `server-side logout failed: ${why}`, fix: 'revoke the CLI session from the IterxAI account page' } });

async function revokeServerSide(ctx, token) {
  const headers = { authorization: `Bearer ${token}` };
  const list = await requestJson('GET', SESSIONS_PATH, undefined, ctx.env, { headers });
  if (list.network) return revokeFailed(list.network);
  if (list.status === 401) return { revoked: false, via: 'already-invalid' };
  if (list.status === 200) {
    const current = (list.body?.data?.sessions ?? []).find((x) => x && x.current);
    if (current?.id) {
      const del = await requestJson('DELETE', `${SESSIONS_PATH}/${encodeURIComponent(current.id)}`, undefined, ctx.env, { headers });
      if (del.network) return revokeFailed(del.network);
      if (del.status >= 200 && del.status < 300) return { revoked: true, via: 'cli-session', sessionId: current.id };
      if (del.status === 401) return { revoked: false, via: 'already-invalid' };
    }
  }
  const r = await postJson(LOGOUT_PATH, {}, ctx.env, { headers });
  if (r.network) return revokeFailed(r.network);
  if (r.status >= 200 && r.status < 300) return { revoked: true, via: 'auth-logout' };
  if (r.status === 401 || r.status === 403) return { revoked: false, via: 'already-invalid' };
  return revokeFailed(`HTTP ${r.status}`);
}

/** `iterx logout` / `iterx login --logout`。 */
export async function logout(ctx, local) {
  const warnings = [];
  const stored = readCredentials(ctx.env);
  let rv = { revoked: false };
  if (stored?.token && !local) {
    // 撤销发往签发它的后端；当前 ITERX_API_BASE 指向别处时也不把令牌发过去。
    const issuer = stored.apiBase ? { ...ctx, env: { ...ctx.env, ITERX_API_BASE: stored.apiBase } } : ctx;
    rv = await revokeServerSide(issuer, stored.token);
    if (rv.warning) warnings.push(rv.warning);
  }
  const existed = clearCredentials(ctx.env);
  clearDeviceLogin(ctx.env);
  try { clearAuthCheck(ctx.env); } catch (e) {
    // 凭据已删，登出成立；缓存里只有 token 摘要，删不掉要让调用方看到（只读 home、锁排队超时）。
    if (typeof e?.code !== 'string') throw e;
    warnings.push({ code: 'AUTH_CACHE_CLEAR_FAILED', message: `could not remove ${e.path ?? 'the login check cache'}: ${e.message}`, fix: 'make ITERX_HOME writable, then rerun iterx logout' });
  }
  if (ctx.env.ITERX_TOKEN) warnings.push({ code: 'ENV_TOKEN_SET', message: 'ITERX_TOKEN is still set in the environment', fix: 'unset ITERX_TOKEN' });
  return ok({
    loggedOut: true, removed: existed, revoked: rv.revoked, ...(rv.via ? { via: rv.via } : {}), ...(rv.sessionId ? { sessionId: rv.sessionId } : {}),
    text: `${existed ? `logged out (credentials removed${rv.revoked ? ', session revoked' : ''})` : 'no stored credentials'}; iterx needs an IterxAI account: run iterx login to sign in again`,
  }, warnings);
}

async function storeToken(ctx, token, verify) {
  const warnings = [];
  let user = null;
  if (verify) {
    const me = await fetchMe(token, ctx.env);
    if (!me.ok) return me;
    user = me.data;
  }
  const file = writeCredentials(token, ctx.env, { loginMethod: 'token' });
  if (verify) { const recorded = recordValidation(ctx.env, token, user); if (recorded) warnings.push(recorded); }
  if (!verify) warnings.push({ code: 'TOKEN_UNVERIFIED', message: 'token stored without checking it against the backend', fix: 'iterx whoami' });
  return ok({ stored: true, file, token: maskToken(token), apiBase: apiBase(ctx.env), user,
    text: `token ${maskToken(token)} saved to ${file}${user ? ` (user ${displayName(user)})` : ''}` }, warnings);
}

/** 本机保存的码（--continue）或命令行给的码（--poll）→ 可续等的 pending 或失败信封。 */
function resumePending(ctx, deviceCode) {
  const stored = readDeviceLogin(ctx.env);
  const cmd = deviceCode ? pollCommand({ deviceCode }) : CONTINUE;
  if (!deviceCode && !stored) return fail('NO_PENDING_LOGIN', 'no device login in progress', { fix: 'iterx login --no-wait', exit: EXIT.USAGE });
  if (deviceCode && stored?.deviceCode !== deviceCode) {
    // 码来自别处（另一台机器 / 已清的状态文件）：间隔取 RFC 默认 5 s，过期以服务端 expired_token 为准。
    return ok({ deviceCode, interval: 5, expiresAt: new Date(Date.now() + 600_000).toISOString(), apiBase: apiBase(ctx.env), expiryGuessed: true });
  }
  if (stored.apiBase && stored.apiBase !== apiBase(ctx.env)) return apiBaseMismatch(stored, ctx, cmd);
  if (Date.parse(stored.expiresAt) <= Date.now()) return terminalFail('expired', ctx, stored);
  return ok(stored);
}

export async function run(ctx) {
  const { values } = parse(ctx.argv, {
    token: { type: 'string' }, verify: { type: 'boolean' }, logout: { type: 'boolean' }, local: { type: 'boolean' },
    'no-wait': { type: 'boolean' }, continue: { type: 'boolean' }, poll: { type: 'string' }, timeout: { type: 'string' },
    'client-name': { type: 'string' }, open: { type: 'boolean' }, 'no-open': { type: 'boolean' }, wait: { type: 'boolean' },
  });
  if (values.logout) return logout(ctx, Boolean(values.local));
  if (values.desktop !== undefined) {
    return fail('USAGE', '--desktop was removed: the desktop app no longer approves CLI logins; all sign-ins happen on the IterxAI community website', { fix: 'iterx login', exit: EXIT.USAGE });
  }

  if (values.token !== undefined) {
    const token = typeof values.token === 'string' ? values.token.trim() : '';
    if (!token) return fail('USAGE', '--token needs a value', { fix: 'iterx login --token <token>', exit: EXIT.USAGE });
    return storeToken(ctx, token, Boolean(values.verify));
  }

  let timeoutMs;
  if (values.timeout !== undefined) {
    const sec = Number(values.timeout);
    if (!Number.isFinite(sec) || sec <= 0) return fail('USAGE', '--timeout must be a positive number of seconds', { fix: command.usage, exit: EXIT.USAGE });
    timeoutMs = sec * 1000;
  }
  const noWait = Boolean(values['no-wait']);
  // agent（--json / 非 TTY）发起新登录默认不阻塞：除非显式 --wait、--open 或 --timeout 表示要等。
  const agent = ctx.json || !ctx.io?.stdout?.isTTY;
  const startNoWait = noWait || (agent && !values.wait && !values.open && values.timeout === undefined);
  if (values.wait && noWait) return fail('USAGE', '--wait and --no-wait cannot be used together', { fix: command.usage, exit: EXIT.USAGE });
  if (values.open && values['no-open']) return fail('USAGE', '--open and --no-open cannot be used together', { fix: command.usage, exit: EXIT.USAGE });

  if (values.poll !== undefined || values.continue) {
    const deviceCode = values.poll === undefined ? null : (typeof values.poll === 'string' ? values.poll.trim() : '');
    if (deviceCode === '') return fail('USAGE', '--poll needs the device_code from `iterx login --no-wait --json`', { fix: 'iterx login --no-wait --json', exit: EXIT.USAGE });
    const resumed = resumePending(ctx, deviceCode);
    if (!resumed.ok) return resumed;
    return noWait ? pollDevice(ctx, resumed.data, { once: true }) : waitInterruptible(ctx, resumed.data, { timeoutMs });
  }

  // 设置了 ITERX_TOKEN 时 `iterx login` 直接保存它。
  const envToken = (ctx.env.ITERX_TOKEN || '').trim();
  if (envToken) return storeToken(ctx, envToken, Boolean(values.verify));

  const clientName = (typeof values['client-name'] === 'string' && values['client-name'].trim()) || `iterx-cli ${cliVersion} on ${hostname()}`;
  const issued = await requestDeviceCode(ctx, clientName.slice(0, 128));
  if (!issued.ok) return issued;
  const pending = { ...issued.data };
  pending.browser = await maybeOpenBrowser(ctx, pending, values['no-open'] ? 'never' : values.open ? 'force' : 'auto');
  if (startNoWait) {
    return ok(pendingData(pending, {
      browser: pending.browser,
      browserOpened: pending.browser.opened,
      text: [...instructionLines(pending), `After approving, run: ${pollCommand(pending)}   (expires ${pending.expiresAt})`].join('\n'),
    }));
  }
  printInstructions(ctx, pending);
  return waitInterruptible(ctx, pending, { timeoutMs });
}

function apiBaseMismatch(pending, ctx, cmd) {
  return fail('API_BASE_MISMATCH', `pending login was started against ${pending.apiBase}, but ITERX_API_BASE is ${apiBase(ctx.env)}`,
    { fix: `ITERX_API_BASE=${pending.apiBase} ${cmd}  (or start over: iterx login)`, exit: EXIT.USAGE });
}
