/**
 * [INPUT]: 依赖 ./tools.mjs 的 listTools/callTool，feedback/auto 的上报开关与 feedback/report 的离线补发。
 * [OUTPUT]: 对外提供 PROTOCOL_VERSION、handleMessage(msg, opts)、serve(opts)。
 * [POS]: mcp 的传输层：无 SDK 的 stdio MCP 服务器，JSON-RPC 2.0，换行分隔，协议版本 2025-06-18；被 commands/mcp.mjs 启动。初始化提示声明桌面聊天的额度与确认边界。
 * 方法：initialize、notifications/initialized、notifications/cancelled、ping、tools/list、tools/call。
 * 取消：每个进行中的 tools/call 按 id 持有一个 AbortController，signal 经 callTool opts.signal 交给命令（ctx.signal）；
 *   notifications/cancelled 中止对应请求且不再回响应（MCP 规范）；stdin 关闭或进程退出时中止全部进行中的请求
 *   （断开导致的中止仍写出命令返回的信封，管道里排队的请求不会无声消失）。
 * 进度：请求 params._meta.progressToken 存在时，命令的进度事件（opts.onProgress）变成 notifications/progress。
 * 空批处理 `[]` → -32600 Invalid Request。stdout 只写协议消息；日志走 stderr。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { listTools, callTool as defaultCallTool } from './tools.mjs';
import { autoFeedbackEnabled } from '../feedback/auto.mjs';
import { flushQueue } from '../feedback/report.mjs';

export const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const PROGRESS_MIN_INTERVAL_MS = 200;
const INSTRUCTIONS = 'IterxAI hardware toolchain. For a new project always call create_project first (never hand-write iterx.json); if the main board the user named has no starter template (e.g. arduino-leonardo), scaffold with arduino-uno and then swap the core board in docs/01-selection.json and run sync. Call get_rules first, then search_parts/get_part, write canonical project files only with write_project_files/patch_project_files/delete_project_files (one atomic project transaction each), then check_project, build_project, sim_run. Every result carries the iterx envelope {ok,status,data,error,warnings}; on error follow error.fix. iterx requires a signed-in IterxAI account: if a tool returns LOGIN_REQUIRED, ask the user to run `iterx login` in a terminal (it opens a browser to register/sign in), then retry; get_help, whoami and doctor work while logged out. Part choice: parts the user names are used as named (pool tier only decides what to tell them is unverified, never a swap); search_parts rows carry pool.tier (1 best verified .. 4; NOT the same as maturity L1-L5) and pool.missing: when the user named nothing and the scheme is common, prefer tier 1; niche needs go by relevance. Never swap a part or board only to get simulation or a template. When the catalog has nothing suitable, use your own knowledge/web or a project virtual part, and call report_issue (category missing_part, once, briefly) without stopping the work; also report unexpected tool failures or wrong catalog data the same way. iterx logs known gaps itself (no catalog hit, a board without a template, an engine limit, a tool failing 3 times in a row) and says so in the result (AUTO_FEEDBACK warning): do not report those again. After any report, continue the original task immediately and never stop to ask the user whether to continue. For desktop automation use desktop_control status then windows, pin windowId and inspect snapshot. The CLI never calls a model itself. Sending messages via the desktop uses its real account and can incur charges. Exclude desktop control calls, chats and screenshots from issue reports. Only act with user permission. Never approve sensitive or hardware operations on the user’s behalf. After an ambiguous send, inspect chat.status and never automatically resend.';

/**
 * 处理一条已解析的 JSON-RPC 消息；返回响应对象（通知、被取消的请求返回 null）。
 * @param {any} msg
 * @param {{version:string, cwd?:string, env?:object, load?:any, state?:any, callTool?:Function,
 *   inflight?:Map<any, AbortController>, notify?:(m:object)=>void}} opts
 */
export async function handleMessage(msg, opts) {
  const state = opts.state || (opts.state = {});
  const isObj = msg && typeof msg === 'object' && !Array.isArray(msg);
  if (!isObj || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    // 客户端对我们请求的响应（我们不发请求）→ 忽略
    if (isObj && msg.jsonrpc === '2.0' && msg.method === undefined && 'id' in msg) return null;
    return rpcError(isObj && 'id' in msg ? msg.id : null, -32600, 'Invalid Request');
  }
  const isNotification = !('id' in msg);
  const { id, method, params } = msg;
  const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  try {
    switch (method) {
      case 'initialize': {
        const req = params?.protocolVersion;
        state.initialized = true;
        return reply({
          protocolVersion: SUPPORTED.includes(req) ? req : PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'iterx', title: 'IterxAI CLI', version: opts.version },
          instructions: INSTRUCTIONS,
        });
      }
      case 'notifications/initialized':
        return null;
      case 'notifications/cancelled':
        opts.inflight?.get(params?.requestId)?.abort(abortReason('CLIENT_CANCELLED', params?.reason ?? 'cancelled by client'));
        return null;
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: listTools({ env: opts.env }) });
      case 'tools/call':
        if (!params || typeof params.name !== 'string') return isNotification ? null : rpcError(id, -32602, 'Invalid params: tools/call requires {name, arguments}');
        return isNotification ? null : await runToolCall(id, params, opts);
      default:
        return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    return isNotification ? null : rpcError(id, -32603, `Internal error: ${e?.message ?? e}`);
  }
}

/** tools/call：登记 AbortController，带上 signal 与进度回调执行；被取消则不回响应。 */
async function runToolCall(id, params, opts) {
  const ac = new AbortController();
  opts.inflight?.set(id, ac);
  try {
    const call = opts.callTool || defaultCallTool;
    const onProgress = progressSender(params._meta?.progressToken, opts.notify);
    const result = await call(params.name, params.arguments ?? {}, { ...opts, signal: ac.signal, ...(onProgress ? { onProgress } : {}) });
    // 客户端主动取消：按规范不回响应；断开导致的中止照常写出结果（管道里排队的请求仍有回音）
    return ac.signal.reason?.code === 'CLIENT_CANCELLED' ? null : { jsonrpc: '2.0', id, result };
  } finally {
    if (opts.inflight?.get(id) === ac) opts.inflight.delete(id);
  }
}

/** progressToken + 通知通道 → 进度回调（进度值单调递增，字节进度节流，完成事件总是发送）；无 token 返回 null。 */
function progressSender(token, notify) {
  if ((typeof token !== 'string' && typeof token !== 'number') || !notify) return null;
  let n = 0; let last = 0;
  return (evt = {}) => {
    const now = Date.now();
    if (!evt.done && now - last < PROGRESS_MIN_INTERVAL_MS) return;
    last = now;
    notify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++n, message: progressMessage(evt) } });
  };
}

function progressMessage(evt) {
  const mb = (b) => (b / 1048576).toFixed(1);
  const size = typeof evt.bytes === 'number' ? ` ${mb(evt.bytes)}${evt.total ? `/${mb(evt.total)}` : ''} MB` : '';
  return `${evt.phase ?? 'progress'}${evt.id ? ` ${evt.id}` : ''}${size}${evt.message ? ` — ${evt.message}` : ''}${evt.done ? ' (done)' : ''}`;
}

const abortReason = (code, message) => Object.assign(new Error(String(message)), { code });

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/**
 * 在给定流上运行服务器，直到输入结束；输入结束或进程退出时中止全部进行中的工具调用。
 * @param {{input:NodeJS.ReadableStream, output:{write:(s:string)=>any}, log?:{write:(s:string)=>any}, version:string, cwd?:string, env?:object, load?:any, callTool?:Function}} opts
 */
export async function serve(opts) {
  const { input, output } = opts;
  // 启动时的自动补发遵循同一开关。显式 feedback flush 独立执行。
  const env = opts.env ?? process.env;
  if (env.ITERX_OFFLINE !== '1' && autoFeedbackEnabled(env)) void flushQueue(env);
  const inflight = new Map();
  const pending = new Set();
  const send = (obj) => { if (obj) output.write(JSON.stringify(obj) + '\n'); };
  const ctx = { ...opts, state: {}, inflight, notify: send };
  const abortAll = () => { for (const ac of inflight.values()) ac.abort(abortReason('CLIENT_DISCONNECTED', 'MCP client disconnected')); };
  const track = (p) => { pending.add(p); p.finally(() => pending.delete(p)); };
  const handleLine = (line) => {
    line = line.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { send(rpcError(null, -32700, 'Parse error')); return; }
    if (Array.isArray(msg) && !msg.length) { send(rpcError(null, -32600, 'Invalid Request')); return; }
    if (Array.isArray(msg)) { // 批处理（旧版协议）兼容
      track(Promise.all(msg.map((m) => handleMessage(m, ctx))).then((rs) => { const out = rs.filter(Boolean); if (out.length) send(out); }));
      return;
    }
    track(handleMessage(msg, ctx).then(send, (e) => opts.log?.write(`mcp: ${e?.stack ?? e}\n`)));
  };
  process.once('exit', abortAll);
  input.setEncoding?.('utf8');
  let buf = '';
  await new Promise((resolveDone) => {
    input.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); handleLine(line); }
    });
    input.on('end', () => { if (buf.trim()) handleLine(buf); buf = ''; resolveDone(); });
    input.on('error', resolveDone);
  });
  // 客户端已断开：进行中的工具没人等了，中止它们（子进程随 signal 收尾），再等已发出的处理结束
  abortAll();
  while (pending.size) await Promise.allSettled([...pending]);
  process.removeListener('exit', abortAll);
}
