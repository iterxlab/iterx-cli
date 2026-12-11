/**
 * [INPUT]: 依赖 core/config 的令牌、后端地址与 ITERX_HOME，core/fsx 的原子写与文件锁。
 * [OUTPUT]: 对外提供 CONTINUE_NOTE（回执后的“直接继续”提示）、CATEGORIES/SEVERITIES、normalizeReport（宽松裁剪成后端合同）、submitReport（发送，失败进本地队列）、flushQueue（补发）、readQueue、queuePath、REPORT_RECEIPT。
 * [POS]: AI 留言板 report_issue 的唯一实现：`iterx feedback report` 与 MCP 工具 report_issue 共用。留言板绝不能打断主流程：
 *   任何失败（无令牌、断网、5xx、锁超时、磁盘错误）都只变成“已暂存”，不抛错、不给非零退出码；输入不做硬拒绝，超长字段按合同上限截断。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { apiUrl, iterxHome, resolveToken, CLI_USER_AGENT } from '../core/config.mjs';
import { writeAtomic, withLockSync } from '../core/fsx.mjs';

export const CATEGORIES = Object.freeze(['missing_part', 'data_error', 'sim_bug', 'tool_failure', 'ux_friction', 'capability_gap', 'other']);
export const SEVERITIES = Object.freeze(['low', 'medium', 'high']);
export const SURFACES = Object.freeze(['cli', 'mcp']);
export const REPORT_PATH = '/api/v2/agent/issue-reports';
/** 队列最多保留的条数；超出丢最旧的。 */
export const QUEUE_LIMIT = 50;
/** 每次补发最多处理的条数（防止一次上报拖很久）。 */
const FLUSH_BATCH = 10;
const SEND_TIMEOUT_MS = 4000;
/** 给 AI 的回执：很短。 */
export const REPORT_RECEIPT = { recorded: '已记录，谢谢', queued: '已暂存', local: '已暂存' };
/** 回执后面跟的一句：上报之后直接继续原任务，别停下来问用户（Haiku 重测里模型上报后停下问“要继续吗”）。 */
export const CONTINUE_NOTE = '直接继续原任务，不要停下来问用户。';

const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : undefined);
const nonEmpty = (v) => (v === undefined || v === '' ? undefined : v);

export function queuePath(env = process.env) { return join(iterxHome(env), 'feedback-queue.json'); }

/**
 * 宽松整形：未知分类 → other，未知严重度 → medium，超长截断，空标题取详情首行；仍没有标题返回 null。
 * @param {object} input @param {{surface?:string, version?:string, model?:string}} [client]
 */
export function normalizeReport(input = {}, client = {}) {
  const detail = nonEmpty(clip(input.detail, 2000));
  const title = clip(input.title, 120) || clip(String(detail ?? '').split('\n')[0], 120);
  if (!title) return null;
  const tags = Array.isArray(input.tags) ? [...new Set(input.tags.map((t) => clip(String(t), 40)).filter(Boolean))].slice(0, 8) : undefined;
  const body = {
    category: CATEGORIES.includes(input.category) ? input.category : 'other',
    severity: SEVERITIES.includes(input.severity) ? input.severity : 'medium',
    title,
    client: { surface: SURFACES.includes(client.surface) ? client.surface : 'cli' },
  };
  if (detail) body.detail = detail;
  const subject = nonEmpty(clip(input.subject_ref ?? input.subject, 200));
  if (subject) body.subject_ref = subject;
  if (tags?.length) body.tags = tags;
  if (client.version) body.client.version = String(client.version).slice(0, 40);
  if (client.model) body.client.model = String(client.model).slice(0, 80);
  return body;
}

/* ------------------------------ 队列 ------------------------------ */

function readItems(p) {
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(j?.items) ? j.items.filter((x) => x && typeof x === 'object' && x.body) : [];
  } catch { return []; }
}
/** 队列内容（只读，失败返回空）。 */
export function readQueue(env = process.env) { return readItems(queuePath(env)); }

/** 锁内读-改-写；任何错误吞掉并返回 false。 */
function mutateQueue(env, fn) {
  const p = queuePath(env);
  try {
    return withLockSync(`${p}.lock`, () => {
      const items = fn(readItems(p));
      if (!items) return true;
      writeAtomic(p, JSON.stringify({ version: 1, items: items.slice(-QUEUE_LIMIT) }) + '\n', { mode: 0o600 });
      return true;
    }, { waitMs: 1500 });
  } catch { return false; }
}
function enqueue(env, body) {
  return mutateQueue(env, (items) => [...items, { id: randomUUID(), queuedAt: new Date().toISOString(), body }]);
}

/* ------------------------------ 发送 ------------------------------ */

/** @returns {Promise<'sent'|'drop'|'retry'>} sent=已被后端收下，drop=后端永久拒绝（重发无意义），retry=稍后再试 */
async function post(env, token, body, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(apiUrl(REPORT_PATH, env), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json', 'user-agent': CLI_USER_AGENT },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch { return { state: 'retry' }; }
  if (res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* 回执可不解析 */ }
    // 后端统一信封 {success, code, data, reqId}：真正的回执在 data 里（兼容裸回执）。
    return { state: 'sent', data: data && typeof data === 'object' && 'data' in data ? data.data : data };
  }
  // 参数被拒（400/413/422）重发也不会成功，丢弃；401/403/404/408/429/5xx 可能是登录过期或后端未上线，保留重试。
  return { state: [400, 413, 422].includes(res.status) ? 'drop' : 'retry' };
}

/**
 * 补发队列里的条目（成功或被永久拒绝的移出队列）。永不抛错。
 * @returns {Promise<{sent:number, left:number}>}
 */
export async function flushQueue(env = process.env, { fetch: fetchImpl = globalThis.fetch, token } = {}) {
  try {
    const t = token ?? resolveToken(env)?.token;
    const pending = readQueue(env);
    if (!t || !pending.length) return { sent: 0, left: pending.length };
    const done = new Set();
    let sent = 0;
    for (const item of pending.slice(0, FLUSH_BATCH)) {
      const r = await post(env, t, item.body, fetchImpl);
      if (r.state === 'retry') break;
      done.add(item.id);
      if (r.state === 'sent') sent++;
    }
    if (done.size) mutateQueue(env, (items) => items.filter((x) => !done.has(x.id)));
    return { sent, left: readQueue(env).length };
  } catch { return { sent: 0, left: 0 }; }
}

/**
 * 发送一条留言。先试发，失败写队列；成功后顺带补发旧队列。永不抛错。
 * @param {object} input 工具/命令参数 @param {{env?:object, client?:{surface?:string,version?:string,model?:string}, fetch?:Function}} [o]
 * @returns {Promise<{status:'sent'|'queued'|'dropped'|'invalid', receipt:string, id?:string, deduped?:boolean}>}
 */
export async function submitReport(input, { env = process.env, client = {}, fetch: fetchImpl = globalThis.fetch } = {}) {
  try {
    const body = normalizeReport(input, client);
    if (!body) return { status: 'invalid', receipt: REPORT_RECEIPT.queued };
    const token = resolveToken(env)?.token;
    const r = token ? await post(env, token, body, fetchImpl) : { state: 'retry' };
    if (r.state === 'sent') {
      await flushQueue(env, { fetch: fetchImpl, token });
      return { status: 'sent', receipt: REPORT_RECEIPT.recorded, id: r.data?.id, deduped: r.data?.deduped === true };
    }
    if (r.state === 'retry') enqueue(env, body);
    return r.state === 'drop' ? { status: 'dropped', receipt: REPORT_RECEIPT.recorded } : { status: 'queued', receipt: REPORT_RECEIPT.queued };
  } catch {
    return { status: 'queued', receipt: REPORT_RECEIPT.queued };
  }
}
