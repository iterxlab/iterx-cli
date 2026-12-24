/**
 * [INPUT]: 依赖 bridge/client 的 call/discover（桌面端 ui.serve 给网页宿主地址与令牌）、bridge/runtime 的 ensureRuntime/assertLoopbackOrigin、
 *          bridge/wire 的线格式、core/capabilities 的登录令牌、core/config 的后端地址，node:http 直连回环。
 * [OUTPUT]: 对外提供 openWorkspaceProject(ctx, projectPath, {report, host}) → { host, version, warnings, invoke(channel, req, {signal}), on(channel, listener), close() }
 *          （warnings：运行时 iterb 目录不共用等说明；on 订阅宿主经事件流推给本会话的事件，如 project:event:verify-progress）；
 *          host:'runtime' 跳过桌面端直接用运行时（调用方已按桥接能力选好路由）；ITERX_NO_BRIDGE=1 时同样不碰桌面端；
 *          发 x-iterx-web-token 前均通过 assertLoopbackOrigin 严格限制 http 回环地址。
 *          IPC 失败抛带 code 的 Error（code 取自桌面端受控错误码，如 PROTOTYPE_REQUIRED）；宿主没有该通道（旧版本）→ WORKSPACE_CHANNEL_UNSUPPORTED（带升级 fix）。
 * [POS]: bridge 的工作区 IPC 客户端：以一个网页会话的身份调用桌面端同一份 IPC 处理器（成板、三维结构等写项目的能力）。
 *        桌面端开着就连它（与用户眼前的状态、写队列一致），否则连 IterxAI 运行时；会话挂着事件流保活，
 *        否则网页宿主 60 秒后按「浏览器已断开」回收会话并取消进行中的任务；同一事件流也承载宿主推送（进度等）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { call, discover, FULL_REPORT_HEADERS } from './client.mjs';
import { ensureRuntime, assertLoopbackOrigin } from './runtime.mjs';
import { encodeWire, decodeWire } from './wire.mjs';
import { authState } from '../core/capabilities.mjs';
import { apiBase } from '../core/config.mjs';

function workspaceError(code, message, fix) {
  return Object.assign(new Error(message), { code, fix });
}

/* ------------------------------------------------------------------ *
 * 宿主选择：桌面端优先，运行时兜底；两者都是 { origin, token }
 * ------------------------------------------------------------------ */

async function desktopHost(ctx, projectPath) {
  const res = await call('ui.serve', { path: projectPath, stage: 'board' }, { env: ctx.env, timeoutMs: 60_000 });
  if (!res.ok) {
    const old = res.error?.code === 'UNKNOWN_ACTION';
    throw workspaceError(old ? 'DESKTOP_TOO_OLD' : res.error?.code, res.error?.message, old ? 'update the IterxAI desktop app, or quit it so iterx uses the IterxAI runtime' : res.error?.fix);
  }
  const url = new URL(res.data.url);
  return { host: 'desktop', origin: assertLoopbackOrigin(url.origin), token: url.searchParams.get('iterxWebHost'), version: null };
}

async function runtimeHost(ctx, report) {
  const conn = await ensureRuntime(ctx.env, { apiBase: apiBase(ctx.env), token: authState(ctx.env).token, report });
  return { host: 'runtime', origin: assertLoopbackOrigin(conn.origin), token: conn.token, version: conn.version, warnings: conn.warnings ?? [] };
}

/* ------------------------------------------------------------------ *
 * 回环 HTTP：永远直连（agent:false），IPC 不设超时（布线可跑数分钟），signal 中止
 * ------------------------------------------------------------------ */

function send(conn, method, path, { session, body, signal } = {}) {
  const safeOrigin = assertLoopbackOrigin(conn.origin);
  const url = new URL(path, safeOrigin);
  assertLoopbackOrigin(url.origin);
  return new Promise((resolve, reject) => {
    const headers = { 'x-iterx-web-token': conn.token, 'content-type': 'application/json', ...FULL_REPORT_HEADERS };
    if (session) headers['x-iterx-web-session'] = session;
    const req = request(url, { method, agent: false, headers, signal }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (e) => reject(e.name === 'AbortError' ? workspaceError('CANCELLED', 'cancelled') : e));
    req.end(body);
  });
}

/**
 * 事件流：保活会话，并把宿主推给本会话的事件（SSE 帧 `data: {"channel", "payload": <线格式>}`）分发给 dispatch(channel, payload)。
 * 桌面端 web-host/sessions.ts 的 frame() 是唯一写端；解析不了的帧丢弃（只影响进度显示，不影响 IPC 回执）。
 */
function holdEvents(conn, session, dispatch) {
  const safeOrigin = assertLoopbackOrigin(conn.origin);
  const url = new URL(`/web-host/events?session=${encodeURIComponent(session)}`, safeOrigin);
  assertLoopbackOrigin(url.origin);
  const abort = new AbortController();
  const req = request(url, {
    agent: false, headers: { 'x-iterx-web-token': conn.token }, signal: abort.signal,
  }, (res) => {
    res.setEncoding('utf8');
    let buffer = '';
    res.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
        if (!data) continue;
        let frame;
        try { frame = JSON.parse(data); } catch { continue; }
        if (typeof frame?.channel !== 'string') continue;
        let payload;
        try { payload = typeof frame.payload === 'string' ? decodeWire(frame.payload) : frame.payload; } catch { continue; }
        dispatch(frame.channel, payload);
      }
    });
    res.on('error', () => {});
  });
  req.on('error', () => {});
  req.end();
  return () => abort.abort();
}

/** 桌面端拒绝文案形如 "Error invoking remote method 'x': Error: CODE: 说明"，受控错误码原样取出。 */
function ipcError(channel, text, host) {
  let message = text;
  try { message = JSON.parse(text).message ?? text; } catch { /* 非 JSON 原样保留 */ }
  const detail = String(message).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
  // 宿主没注册该通道：版本早于这项能力，不是业务失败
  if (/^No handler registered for '/.test(detail)) {
    return Object.assign(new Error(`the IterxAI ${host} does not provide ${channel} (older version)`), {
      code: 'WORKSPACE_CHANNEL_UNSUPPORTED', channel: null,
      fix: host === 'desktop' ? 'update the IterxAI desktop app, or quit it so iterx uses the IterxAI runtime; then retry' : 'iterx runtime stop && iterx runtime install --json  # then retry',
    });
  }
  const coded = /^([A-Z][A-Z0-9_]{2,})(?::\s*|$)/.exec(detail);
  return Object.assign(new Error(coded ? detail.slice(coded[0].length) || detail : detail), { code: coded?.[1] ?? 'WORKSPACE_IPC_FAILED', channel });
}

/**
 * 打开项目并返回会话：桌面端在线用桌面端，否则启动/复用运行时。
 * @param {{env:object, signal?:AbortSignal}} ctx
 * @param {string} projectPath 已 realpath 的项目根
 * @param {{report?:Function, host?:'runtime'}} [o]
 */
export async function openWorkspaceProject(ctx, projectPath, { report = () => {}, host } = {}) {
  const desktop = host !== 'runtime' && ctx.env.ITERX_NO_BRIDGE !== '1' && (await discover({ env: ctx.env })).ok;
  const conn = desktop ? await desktopHost(ctx, projectPath) : await runtimeHost(ctx, report);
  const created = await send(conn, 'POST', '/web-host/session');
  if (created.status !== 200) throw workspaceError('WORKSPACE_SESSION_FAILED', `the IterxAI ${conn.host} refused a workspace session (HTTP ${created.status})`, 'rerun; if it persists run `iterx runtime stop` and retry');
  const session = JSON.parse(created.text).sessionId;
  /** @type {Map<string, Set<(payload:any)=>void>>} */
  const listeners = new Map();
  const release = holdEvents(conn, session, (channel, payload) => {
    for (const listener of listeners.get(channel) ?? []) { try { listener(payload); } catch { /* 监听器只做展示 */ } }
  });
  /** 订阅宿主推给本会话的事件（如 project:event:verify-progress）；返回退订函数。 */
  const on = (channel, listener) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(listener);
    return () => listeners.get(channel)?.delete(listener);
  };

  /** signal 默认 ctx.signal；传 null 表示不随中止断开（调用方自己发取消 IPC 并等待宿主的终态回执）。 */
  const invoke = async (channel, req, { signal = ctx.signal } = {}) => {
    const res = await send(conn, 'POST', `/web-host/ipc/${encodeURIComponent(channel)}`, { session, body: encodeWire(req), signal: signal ?? undefined });
    if (res.status === 200) return decodeWire(res.text);
    throw ipcError(channel, res.text, conn.host);
  };
  try {
    await invoke('project:open', { path: projectPath, documentId: randomUUID() });
  } catch (e) {
    release();
    throw e;
  }
  return { host: conn.host, version: conn.version, warnings: conn.warnings ?? [], invoke, on, close: release };
}
