/**
 * [INPUT]: 依赖 node:http（agent:false 直连回环）、core/config 的 bridgeFile、core/output 的信封构造。
 * [OUTPUT]: 对外提供 isBridgeDisabled、bridgeDisabledError、pidAlive、readConnection、post、discover、isAvailable、call、waitForBridge、WIRING_V2_FEATURE、PING_TIMEOUT_MS 与 FULL_REPORT_HEADERS。
 * [POS]: bridge 的协议客户端（协议见 SPEC.md「桌面端桥接协议」），被 open/preview/sim/tool/build/check 等命令与 desktop.mjs 消费。
 *   - ITERX_NO_BRIDGE=1 闸门：discover / isAvailable / call / waitForBridge 统一跳过桌面桥接探测与调用，直接返回 BRIDGE_DISABLED（退出码 3），避免旧桌面进程触发 DESKTOP_TOO_OLD 或阻断无头 runtime 回落（CLI-068）。
 *   - discover()：读 $ITERX_HOME/bridge/desktop.json → 校验属主/0600、pid 是本用户的活进程 → ping（默认 1.5s）→
 *     核对对端身份（ping 声明的 app 必须是 iterx-desktop）；data 带桌面端声明的 actions[] / features[]（能力协商）。
 *   - call(action, body, {timeoutMs, onProgress, signal})：POST http://127.0.0.1:<port>/v1/<action>，Bearer token；
 *     停滞由桌面端依据真实进度判断。未指定 timeoutMs 时只等终态、断线或调用方停止，不自设截止时间。
 *     传 onProgress 时带 `Accept: application/x-ndjson`，桌面端可逐行回 `{"progress":{...}}`，最后一行为信封。
 *     signal 中止 → CANCELLED；调用方给的 timeoutMs 到时 → BRIDGE_TIMEOUT（桌面端可能还在执行，先读回状态，不提示重跑）；连不上 → BRIDGE_UNREACHABLE。
 *     接线 v2 闸门：请求体带项目路径（path / projectPath）的动作只发给 ping 声明 project.wiring-v2 的桌面端，否则 DESKTOP_TOO_OLD（退出码 3）；
 *     能力取自本进程对同一连接（端口 + 令牌）最近一次 discover，没有就先 ping 一次。
 *   - 传输永远直连：不经全局 fetch/http Agent，http(s)_proxy 与 NODE_USE_ENV_PROXY 都影响不到回环请求与令牌。
 *   所有失败都返回信封（exitCode 3 = 环境缺失），不抛异常。
 *   协议缺口：桥接没有免令牌的身份挑战，ping 本身就要带 token；pid 复用且端口被别的程序占用时，令牌（已失效的旧令牌）
 *   仍会发给那个程序一次——对端不回 iterx-desktop 信封即判 BRIDGE_PEER_MISMATCH。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import http from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { bridgeFile } from '../core/config.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';

export const PING_TIMEOUT_MS = 1500;
/** 声明本版读得全新版验收报告（与 cli-core ITERX_CLI_FULL_REPORT_HEADERS 同值）；不带的话桌面端按已发布的旧版改写回执。 */
export const FULL_REPORT_HEADERS = Object.freeze({ 'x-iterx-full-report': '1' });
/** 设计二：桌面端按“网表是唯一接线真相”读写项目（constraints version 2）。旧桌面端会误读迁移后的项目，项目动作一律拒绝。 */
export const WIRING_V2_FEATURE = 'project.wiring-v2';
const DESKTOP_APP = 'iterx-desktop';
const FIX_START = 'start the IterxAI desktop app (or run `iterx open --wait-for-bridge`), then retry; check with `iterx bridge status`';

/** 是否通过环境变量显式禁用桌面端桥接（ITERX_NO_BRIDGE=1）。 */
export function isBridgeDisabled(env = process.env) {
  return env?.ITERX_NO_BRIDGE === '1';
}

/** 桌面端桥接被 ITERX_NO_BRIDGE=1 禁用时的统一失败信封（退出码 3）。 */
export function bridgeDisabledError() {
  return fail('BRIDGE_DISABLED', 'desktop bridge disabled by ITERX_NO_BRIDGE=1', {
    fix: 'unset ITERX_NO_BRIDGE to connect to the IterxAI desktop app',
    exit: EXIT.ENV,
  });
}

/** 本用户的活进程才算：EPERM 说明 pid 属于别的用户（桌面端与连接文件同属当前用户），即 pid 已被复用。 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 读取连接文件；返回 {info} 或 {error 信封}。 */
export function readConnection(env = process.env) {
  const file = bridgeFile(env);
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch {
    return { error: fail('BRIDGE_NOT_RUNNING', `desktop bridge file not found: ${file}`, { fix: FIX_START, exit: EXIT.ENV, details: { file } }) };
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    try {
      const st = statSync(file);
      if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
        return { error: fail('BRIDGE_FILE_INSECURE', `desktop bridge file must be owned by you and mode 0600: ${file}`, { fix: `chmod 600 ${file}  # or restart the IterxAI desktop app`, exit: EXIT.ENV, details: { file } }) };
      }
    } catch { /* raced away; JSON parse below handles it */ }
  }
  let info;
  try { info = JSON.parse(raw); } catch {
    return { error: fail('BRIDGE_FILE_INVALID', `desktop bridge file is not valid JSON: ${file}`, { fix: 'restart the IterxAI desktop app to rewrite it', exit: EXIT.ENV, details: { file } }) };
  }
  if (!info || !Number.isInteger(info.port) || typeof info.token !== 'string') {
    return { error: fail('BRIDGE_FILE_INVALID', `desktop bridge file missing port/token: ${file}`, { fix: 'restart the IterxAI desktop app to rewrite it', exit: EXIT.ENV, details: { file } }) };
  }
  if (info.version !== undefined && info.version !== 1) {
    return { error: fail('BRIDGE_VERSION_UNSUPPORTED', `bridge protocol version ${info.version} not supported (expected 1)`, { fix: 'upgrade iterx: npm i -g github:iterxlab/iterx-cli', exit: EXIT.ENV }) };
  }
  if (info.pid !== undefined && !pidAlive(info.pid)) {
    return { error: fail('BRIDGE_STALE', `desktop process ${info.pid} is not running (stale ${file})`, { fix: FIX_START, exit: EXIT.ENV, details: { file, pid: info.pid } }) };
  }
  return { info, file };
}

/* ------------------------------------------------------------------ *
 * 传输：node:http + agent:false —— 永远直连回环
 * 不用全局 fetch：NODE_USE_ENV_PROXY=1 时它走 http(s)_proxy，Bearer 令牌会交给代理、桥接看起来离线；
 * 全局 http Agent 同样受代理环境影响，所以每个请求用独立的无代理 Agent（Connection: close，不留长连接）。
 * ------------------------------------------------------------------ */

/** @returns {Promise<import('node:http').IncomingMessage>} */
function postRaw(url, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, agent: false, signal }, resolve);
    req.on('error', reject);
    req.end(body);
  });
}

async function readText(res) {
  let text = '';
  res.setEncoding('utf8');
  for await (const chunk of res) text += chunk;
  return text;
}

/** 失败原因 → 信封：调用方取消 / 超时 / 连不上。 */
function transportFailure(action, url, timeoutMs, e, { cancelled, timedOut }) {
  if (cancelled) return fail('CANCELLED', `bridge ${action} was cancelled`, { fix: 'retry the command when ready', exit: EXIT.ERROR });
  if (timedOut) return fail('BRIDGE_TIMEOUT', `bridge ${action} timed out after ${timeoutMs}ms`, { fix: 'the desktop may still be running it: read the current state back first (`iterx status --json`, or the desktop window) and do not start it again until you know it ended; omit --timeout to wait until it finishes', exit: EXIT.ENV });
  return fail('BRIDGE_UNREACHABLE', `cannot reach desktop bridge at ${url}: ${e?.code ?? e?.message}`, { fix: FIX_START, exit: EXIT.ENV });
}

/**
 * 低层 POST。
 * @param {{port:number, token:string}} info
 * @param {string} action
 * @param {any} body
 * @param {{timeoutMs?:number, onProgress?:(p:any)=>void, signal?:AbortSignal}} [opts]
 */
export async function post(info, action, body, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? null;
  const url = `http://127.0.0.1:${info.port}/v1/${action}`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${info.token}`, ...FULL_REPORT_HEADERS };
  if (opts.onProgress) headers.accept = 'application/x-ndjson, application/json';
  const timer = timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs);
  const signal = timer && opts.signal ? AbortSignal.any([timer, opts.signal]) : timer ?? opts.signal;
  const why = () => ({ cancelled: Boolean(opts.signal?.aborted), timedOut: timer?.aborted });
  let res;
  try { res = await postRaw(url, headers, JSON.stringify(body ?? {}), signal); } catch (e) {
    return transportFailure(action, url, timeoutMs, e, why());
  }
  let envelope;
  try {
    const ctype = String(res.headers['content-type'] || '');
    envelope = ctype.includes('ndjson') ? await readNdjson(res, opts.onProgress) : JSON.parse(await readText(res));
  } catch (e) {
    if (signal?.aborted) return transportFailure(action, url, timeoutMs, e, why());
    return fail('BRIDGE_BAD_RESPONSE', `bridge ${action} returned non-JSON (HTTP ${res.statusCode})`, { fix: 'update the IterxAI desktop app', exit: EXIT.ENV });
  }
  return normalize(envelope, res.statusCode, action);
}

async function readNdjson(res, onProgress) {
  const decoder = new TextDecoder();
  let buf = '';
  let last = null;
  const handle = (line) => {
    if (!line.trim()) return;
    const obj = JSON.parse(line);
    if (obj && obj.progress !== undefined && obj.ok === undefined) { try { onProgress?.(obj.progress); } catch { /* ignore */ } }
    else last = obj;
  };
  for await (const chunk of res) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  handle(buf);
  if (!last) throw new Error('no envelope');
  return last;
}

/** 把桌面端响应规整为本地信封，并给失败补退出码。 */
function normalize(e, httpStatus, action) {
  if (!e || typeof e !== 'object' || typeof e.ok !== 'boolean') {
    return fail('BRIDGE_BAD_RESPONSE', `bridge ${action} returned an unexpected payload (HTTP ${httpStatus})`, { fix: 'update the IterxAI desktop app', exit: EXIT.ENV });
  }
  const warnings = Array.isArray(e.warnings) ? e.warnings : [];
  if (e.ok) return ok(e.data ?? null, warnings);
  const err = e.error || { code: 'BRIDGE_ERROR', message: `bridge ${action} failed (HTTP ${httpStatus})` };
  let exit = EXIT.ERROR;
  if (httpStatus === 401 || err.code === 'UNAUTHORIZED') exit = EXIT.ENV;
  if (err.code === 'UNKNOWN_ACTION' || String(err.code).startsWith('BRIDGE_')) exit = EXIT.ENV;
  if (err.code === 'CHECK_FAILED' || err.code === 'SIM_ASSERTION_FAILED') exit = EXIT.CHECK;
  if (typeof e.exitCode === 'number') exit = e.exitCode;
  const out = fail(err.code || 'BRIDGE_ERROR', err.message || 'bridge error', {
    fix: err.fix ?? (err.code === 'UNKNOWN_ACTION' ? 'update the IterxAI desktop app to a version that supports this action' : err.code === 'UNAUTHORIZED' ? 'restart the IterxAI desktop app (bridge token rotated)' : undefined),
    details: err.details, data: e.data ?? null, exit,
  });
  out.warnings = warnings;
  return out;
}

/** ping 的对端：回非信封 → 不是桌面端；声明了 app 以它为准；旧桌面端不声明 app → 视为桌面端。 */
function peerOf(pong) {
  if (!pong.ok) return pong.error.code === 'BRIDGE_BAD_RESPONSE' ? 'non-iterx service' : DESKTOP_APP;
  return pong.data?.app ?? DESKTOP_APP;
}

/**
 * 发现在线桌面端。成功信封 data = {port,pid,appVersion,startedAt,latencyMs,file}；
 * 内部 token 通过不可枚举属性 `_conn` 挂在信封上供 call 复用，不会被渲染。
 * @param {{env?:Record<string,string|undefined>, timeoutMs?:number, signal?:AbortSignal}} [opts]
 */
export async function discover(opts = {}) {
  const env = opts.env ?? process.env;
  if (isBridgeDisabled(env)) return bridgeDisabledError();
  const { info, file, error } = readConnection(env);
  if (error) return error;
  const t0 = Date.now();
  const pong = await post(info, 'ping', {}, { timeoutMs: opts.timeoutMs ?? PING_TIMEOUT_MS, signal: opts.signal });
  const peer = peerOf(pong);
  if (peer !== DESKTOP_APP) {
    return fail('BRIDGE_PEER_MISMATCH', `127.0.0.1:${info.port} is answered by ${JSON.stringify(peer)}, not the IterxAI desktop (stale ${file}: desktop gone, pid and port reused)`, { fix: FIX_START, exit: EXIT.ENV, details: { file, port: info.port, pid: info.pid ?? null } });
  }
  if (!pong.ok) {
    if (pong.error.code === 'BRIDGE_TIMEOUT' || pong.error.code === 'BRIDGE_UNREACHABLE') {
      return fail('BRIDGE_UNREACHABLE', `desktop bridge did not answer ping on 127.0.0.1:${info.port}`, { fix: FIX_START, exit: EXIT.ENV, details: { file, cause: pong.error.code } });
    }
    return pong;
  }
  const data = {
    port: info.port, pid: info.pid ?? null, app: typeof pong.data?.app === 'string' ? pong.data.app : null, appVersion: pong.data?.appVersion ?? info.appVersion ?? null,
    startedAt: info.startedAt ?? null, latencyMs: Date.now() - t0, file,
    // 能力协商：桌面端 ping 可声明 actions[] 与 features[]（如 'flash.artifact'）
    actions: Array.isArray(pong.data?.actions) ? pong.data.actions : null,
    features: Array.isArray(pong.data?.features) ? pong.data.features : [],
  };
  peerFeatures.set(connectionKey(info), data.features);
  const env2 = ok(data, pong.warnings);
  Object.defineProperty(env2, '_conn', { value: info, enumerable: false });
  return env2;
}

/** 本进程见过的桌面端能力：连接（端口 + 令牌）→ ping 声明的 features；桌面端重启换令牌即是新连接。 */
const peerFeatures = new Map();
const connectionKey = (info) => `${info.port}\u0000${info.token}`;
const touchesProject = (body) => typeof body?.path === 'string' || typeof body?.projectPath === 'string';

/** 项目动作的接线 v2 闸门：对端没有声明 project.wiring-v2 → DESKTOP_TOO_OLD；ping 失败原样返回。 */
async function wiringGate(info, action, opts) {
  let features = peerFeatures.get(connectionKey(info));
  let appVersion = null;
  if (!features) {
    const found = await discover({ env: opts.env, signal: opts.signal });
    if (!found.ok) return found;
    features = found.data.features;
    appVersion = found.data.appVersion;
  }
  if (features.includes(WIRING_V2_FEATURE)) return null;
  return fail('DESKTOP_TOO_OLD', `the running IterxAI desktop app${appVersion ? ` ${appVersion}` : ''} predates wiring v2 (bridge feature ${WIRING_V2_FEATURE} missing): it would misread this project's board/netlist.json and design/constraints.json, so iterx does not send it ${action}`, {
    fix: 'update the IterxAI desktop app, or quit it so iterx runs this locally / in the IterxAI runtime', exit: EXIT.ENV, details: { action, feature: WIRING_V2_FEATURE },
  });
}

/** @param {{env?:Record<string,string|undefined>}} [opts] */
export async function isAvailable(opts = {}) {
  return (await discover(opts)).ok;
}

/**
 * 调用桌面端 action。桌面端不在线 → BRIDGE_* 失败信封（退出码 3）；带项目路径的动作先过接线 v2 闸门（DESKTOP_TOO_OLD）。
 * @param {string} action
 * @param {any} [body]
 * @param {{timeoutMs?:number, onProgress?:(p:any)=>void, signal?:AbortSignal, env?:Record<string,string|undefined>}} [opts]
 */
export async function call(action, body = {}, opts = {}) {
  const env = opts.env ?? process.env;
  if (isBridgeDisabled(env)) return bridgeDisabledError();
  const { info, error } = readConnection(env);
  if (error) return error;
  const refused = touchesProject(body) ? await wiringGate(info, action, { ...opts, env }) : null;
  return refused ?? post(info, action, body, opts);
}

/**
 * 轮询直到桥接可用或超时。
 * @param {{env?:Record<string,string|undefined>, timeoutMs?:number, intervalMs?:number}} [opts]
 */
export async function waitForBridge(opts = {}) {
  if (isBridgeDisabled(opts.env ?? process.env)) return bridgeDisabledError();
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  let last;
  do {
    last = await discover({ env: opts.env });
    if (last.ok) return last;
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 500));
  } while (Date.now() < deadline);
  return last;
}
