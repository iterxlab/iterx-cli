/**
 * [INPUT]: 依赖 core/config 的 apiBase，core/output 的 fail/EXIT，Node 22 全局 fetch/FormData/Blob。
 * [OUTPUT]: 对外提供 communityBase、communityWebUrl、createClient（request/upload/download：读取、上传与显式幂等动作支持 502/503/504 和瞬断退避，普通写请求只按限流提示重试（默认 5 次 2s/4s/8s/15s/25s、尊重 Retry-After）、每次重试重建 FormData/Blob 防止流耗尽、连续上传 300ms 串行缓冲，超时按大小放宽，失败抛 CommunityError 并解析 Retry-After）、step（给失败标步骤名）、enrichInvalidCategory（INVALID_CATEGORY 附合法分类表）与 communityFailure（CommunityError → 信封，429/WRITE_RATE_LIMITED 给出等待重试说明而非字段修改提示）。
 * [POS]: community 模块的 HTTP 边界；公开接口可不带令牌，写操作身份只用 iterx login 得到的主账号 v2 会话 Bearer，作者由社区服务端判定。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { apiBase } from '../core/config.mjs';
import { fail, EXIT } from '../core/output.mjs';

// 主后端 → 社区 API / 网页；自定义或本地测试后端请显式通过 ITERX_COMMUNITY_API_URL / ITERX_COMMUNITY_WEB_URL（或 ITERX_COMMUNITY_API_BASE / ITERX_COMMUNITY_WEB_BASE）指定。
const KNOWN = {
  'https://api.iterx.ai': { api: 'https://api.iterxmaker.com', web: 'https://iterxmaker.com' },
};

const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_STALL_MS = 30_000;
// 上传按最慢 64 KB/s 估时：100 MB 约再放宽 27 分钟，仍是有限的上界。
const UPLOAD_FLOOR_BYTES_PER_MS = 64;
// 社区网关/单节点 Pod 抖动（502/503/504/瞬断/短 429）指数退避重试与串行上传缓冲。
const DEFAULT_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 25_000];
const DEFAULT_UPLOAD_PACING_MS = 300;
const MAX_AUTO_RETRY_AFTER_SEC = 25;
const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);
const TRANSIENT_NET_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseRetryDelays(opts, env) {
  if (Array.isArray(opts?.retryDelaysMs)) {
    return opts.retryDelaysMs.map((n) => Math.max(0, Math.floor(Number(n) || 0)));
  }
  const raw = env?.ITERX_COMMUNITY_RETRY_DELAYS_MS;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = raw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0);
    if (parsed.length) return parsed.map((n) => Math.floor(n));
  }
  return DEFAULT_RETRY_DELAYS_MS;
}

function parseUploadPacing(opts, env) {
  if (typeof opts?.uploadPacingMs === 'number' && Number.isFinite(opts.uploadPacingMs) && opts.uploadPacingMs >= 0) {
    return Math.floor(opts.uploadPacingMs);
  }
  const raw = env?.ITERX_COMMUNITY_UPLOAD_PACING_MS;
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return DEFAULT_UPLOAD_PACING_MS;
}

function isTransientNetworkError(e) {
  const code = e?.cause?.code ?? e?.code;
  if (typeof code === 'string' && TRANSIENT_NET_CODES.has(code)) return true;
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return true;
  const msg = String(e?.cause?.message ?? e?.message ?? '');
  return /fetch failed|socket hang up|other side closed|timed? ?out|econnreset|network/i.test(msg);
}

function retryDelayMsForHttp(status, retryAfter, attempt, retryDelaysMs, allowBare429) {
  if (attempt >= retryDelaysMs.length) return null;
  const backoff = retryDelaysMs[attempt];
  if (TRANSIENT_HTTP_STATUSES.has(status)) {
    const raMs = typeof retryAfter === 'number' && retryAfter > 0 && retryAfter <= 30 ? retryAfter * 1000 : 0;
    return Math.max(backoff, raMs);
  }
  if (status === 429) {
    if (typeof retryAfter === 'number') {
      return retryAfter <= MAX_AUTO_RETRY_AFTER_SEC ? Math.max(backoff, retryAfter * 1000) : null;
    }
    return allowBare429 ? backoff : null;
  }
  return null;
}

export class CommunityError extends Error {
  /** @param {string} code @param {string} message @param {number} [status] */
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

/** 当前后端对应的社区地址；ITERX_COMMUNITY_API_URL / ITERX_COMMUNITY_WEB_URL（及兼容别名 *_BASE）显式覆盖，未知后端返回 null。 */
export function communityBase(env = process.env) {
  const known = KNOWN[apiBase(env)];
  const api = env.ITERX_COMMUNITY_API_URL || env.ITERX_COMMUNITY_API_BASE || known?.api;
  if (!api) return null;
  const web = env.ITERX_COMMUNITY_WEB_URL || env.ITERX_COMMUNITY_WEB_BASE || known?.web || api;
  return { api: api.replace(/\/+$/, ''), web: web.replace(/\/+$/, '') };
}

export const communityWebUrl = (base, workId) => `${base.web}/#/work/${workId}`;

/** 每一步失败都带上步骤名，社区服务端出错时能直接定位到哪个接口。 */
export const step = (name, promise) => promise.catch((e) => { if (e instanceof CommunityError) e.step = name; throw e; });

function parseRetryAfter(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isSafeInteger(sec) && sec > 0 ? sec : trimmed;
  }
  return trimmed;
}

/**
 * CommunityError → 失败信封。登录/网络是环境问题（exit 3）；429 限流明确提示等待后原样重试（绝不误导改字段）；
 * 服务端 5xx 不是项目问题：说清卡在哪一步，便于对照社区服务端日志；其余是字段问题，用调用方给的修复说明。
 * @param {CommunityError} e @param {string} retry 重试命令 @param {string} fieldFix 字段问题的修复说明
 */
export function communityFailure(e, retry, fieldFix) {
  const env = e.code === 'LOGIN_REQUIRED' || e.code === 'COMMUNITY_UNREACHABLE';
  const rateLimited = e.status === 429 || e.code === 'WRITE_RATE_LIMITED';
  const retryHint = e.details?.retryAfter !== undefined
    ? ` (retry after ${typeof e.details.retryAfter === 'number' ? `${e.details.retryAfter}s` : e.details.retryAfter})`
    : '';
  const fix = e.fix ?? (env ? `iterx whoami --json, then iterx login if needed (behind a proxy: NODE_USE_ENV_PROXY=1); retry ${retry}`
    : rateLimited ? `rate limited${e.step ? ` at "${e.step}"` : ''}${retryHint}; wait before retrying ${retry} without changing valid input fields`
      : e.status >= 500 ? `community server failed at "${e.step}"; report the step and time to the community maintainers, then retry ${retry}`
        : fieldFix);
  return fail(e.code, `${e.step ? `${e.step}: ` : ''}${e.message}`, {
    fix,
    details: { step: e.step ?? null, status: e.status ?? null, ...(e.details ?? {}) },
    exit: env ? EXIT.ENV : EXIT.ERROR,
  });
}

/**
 * 分类被社区拒收（INVALID_CATEGORY）时拉取公开分类列表，把合法名称与 slug 写进 details 与 fix，
 * 若误传了 slug 则直接指出对应中文分类名。
 * @param {ReturnType<typeof createClient>} client @param {unknown} err @param {string} [attempted] @param {'work'|'topic'} [kind]
 */
export async function enrichInvalidCategory(client, err, attempted, kind = 'work') {
  if (!(err instanceof CommunityError) || err.code !== 'INVALID_CATEGORY') return;
  const res = await client.request(`/categories?kind=${kind}`).catch(() => null);
  const items = Array.isArray(res?.items) ? res.items : [];
  if (!items.length) return;
  const categories = items.map(({ name, slug, description }) => ({ name, slug, ...(description ? { description } : {}) }));
  err.details = { ...err.details, categories };
  const listText = categories.map((c) => (c.slug ? `${c.name}/${c.slug}` : c.name)).join(', ');
  const needle = String(attempted ?? '').trim().toLowerCase();
  const matchedSlug = needle ? categories.find((c) => c.slug?.toLowerCase() === needle) : null;
  const hint = matchedSlug
    ? `use category name "${matchedSlug.name}" instead of slug "${matchedSlug.slug}" (--category ${matchedSlug.name}); valid ${kind} categories: ${listText} (iterx work categories --json)`
    : `choose a valid ${kind} category with --category <name>: ${listText} (or run iterx work categories --json)`;
  err.fix = err.fix ? `${err.fix}; ${hint}` : hint;
}

/** @param {{api:string}} base @param {string} [token] @param {{env?:Record<string,string|undefined>, retryDelaysMs?:number[], uploadPacingMs?:number}} [opts] */
export function createClient(base, token, opts = {}) {
  const authHeader = token ? { authorization: `Bearer ${token}` } : {};
  const retryDelaysMs = parseRetryDelays(opts, opts.env ?? process.env);
  const uploadPacingMs = parseUploadPacing(opts, opts.env ?? process.env);
  let lastUploadAt = 0;

  /** 执行单次或带退避重试的 JSON/multipart 请求；每次尝试重新调用 buildInit，确保 FormData/Blob 流绝不复用耗尽。 */
  const send = async (path, buildInit, timeoutMs = REQUEST_TIMEOUT_MS, { retryAmbiguous = false, allowBare429 = false } = {}) => {
    for (let attempt = 0; ; attempt += 1) {
      const init = typeof buildInit === 'function' ? await buildInit() : buildInit;
      let res;
      try {
        res = await fetch(`${base.api}/api/v1${path}`, { ...init, headers: { ...authHeader, ...init.headers }, signal: AbortSignal.timeout(timeoutMs) });
      } catch (e) {
        if (retryAmbiguous && attempt < retryDelaysMs.length && isTransientNetworkError(e)) {
          await sleep(retryDelaysMs[attempt]);
          continue;
        }
        throw new CommunityError('COMMUNITY_UNREACHABLE', `cannot reach ${base.api} (${e.cause?.code ?? e.message})`);
      }
      const body = await res.json().catch(() => null);
      if (res.ok) return body?.data;
      const retryAfter = parseRetryAfter(res.headers?.get?.('retry-after'));
      const waitMs = retryAmbiguous || res.status === 429
        ? retryDelayMsForHttp(res.status, retryAfter, attempt, retryDelaysMs, allowBare429)
        : null;
      if (waitMs !== null) {
        await sleep(waitMs);
        continue;
      }
      const message = body?.error?.message || body?.message || `HTTP ${res.status}`;
      const err = new CommunityError(res.status === 401 ? 'LOGIN_REQUIRED' : body?.error?.code || 'COMMUNITY_REQUEST_FAILED', message, res.status);
      if (retryAfter !== null) err.details = { retryAfter };
      throw err;
    }
  };
  return {
    /** JSON 请求。读取与显式幂等动作可重试响应不明的故障，普通写请求只按明确限流提示重试。 */
    request: (path, method = 'GET', body, { retryAmbiguous = method === 'GET' } = {}) => send(
      path,
      () => ({
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      }),
      REQUEST_TIMEOUT_MS,
      { retryAmbiguous, allowBare429: method === 'GET' },
    ),
    /**
     * 下载一个版本的工程（GET /versions/:id/download）：按“停滞”而非总时长中止（连续 30 秒收不到字节才放弃），
     * 超过 maxBytes 立即中止；502/503/504/瞬断自动退避重试；返回字节与服务端声明的 x-content-sha256。
     * @param {string} path @param {number} maxBytes @returns {Promise<{bytes:Buffer, sha256:string|null}>}
     */
    download: async (path, maxBytes) => {
      for (let attempt = 0; ; attempt += 1) {
        const controller = new AbortController();
        let stall = setTimeout(() => controller.abort(), DOWNLOAD_STALL_MS);
        try {
          let res;
          try {
            res = await fetch(`${base.api}/api/v1${path}`, { headers: { ...authHeader }, redirect: 'error', signal: controller.signal });
          } catch (e) {
            if (attempt < retryDelaysMs.length && isTransientNetworkError(e)) {
              clearTimeout(stall);
              await sleep(retryDelaysMs[attempt]);
              continue;
            }
            throw new CommunityError('COMMUNITY_UNREACHABLE', `cannot reach ${base.api} (${e.cause?.code ?? e.message})`);
          }
          if (!res.ok) {
            const body = await res.json().catch(() => null);
            const retryAfter = parseRetryAfter(res.headers?.get?.('retry-after'));
            const waitMs = retryDelayMsForHttp(res.status, retryAfter, attempt, retryDelaysMs, true);
            if (waitMs !== null) {
              clearTimeout(stall);
              await sleep(waitMs);
              continue;
            }
            const err = new CommunityError(res.status === 401 ? 'LOGIN_REQUIRED' : body?.error?.code || 'COMMUNITY_REQUEST_FAILED', body?.error?.message || `HTTP ${res.status}`, res.status);
            if (retryAfter !== null) err.details = { retryAfter };
            throw err;
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of res.body) {
            clearTimeout(stall);
            stall = setTimeout(() => controller.abort(), DOWNLOAD_STALL_MS);
            size += chunk.byteLength;
            if (size > maxBytes) { controller.abort(); throw new CommunityError('DOWNLOAD_TOO_LARGE', `the project is larger than ${maxBytes} B`); }
            chunks.push(chunk);
          }
          return { bytes: Buffer.concat(chunks), sha256: res.headers.get('x-content-sha256') };
        } catch (e) {
          if (e instanceof CommunityError) throw e;
          if (attempt < retryDelaysMs.length && !controller.signal.aborted && isTransientNetworkError(e)) {
            clearTimeout(stall);
            await sleep(retryDelaysMs[attempt]);
            continue;
          }
          throw new CommunityError('COMMUNITY_UNREACHABLE', controller.signal.aborted ? 'download stalled: no data for 30 s' : `download failed (${e.cause?.code ?? e.message})`);
        } finally { clearTimeout(stall); }
      }
    },
    /**
     * multipart 上传一个附件（项目快照、图片或版本附件），带 SHA-256 供服务端校验。
     * data 可以是内存字节、Blob，或每次重试按需重建 Blob 的工厂函数 `() => Promise<Blob|Buffer>`（保证重试不复用已消费的 multipart 流）。
     * 连续上传间自动保留温和串行缓冲（默认 300ms），避免压垮单节点社区 Pod；超时按大小放宽。
     * @param {string} filename @param {Buffer|Uint8Array|Blob|(()=>Promise<Buffer|Uint8Array|Blob>|Buffer|Uint8Array|Blob)} data @param {string} type @param {string} [sha256]
     */
    upload: async (filename, data, type, sha256) => {
      if (uploadPacingMs > 0 && lastUploadAt > 0) {
        const remaining = uploadPacingMs - (Date.now() - lastUploadAt);
        if (remaining > 0) await sleep(remaining);
      }
      const makeBlob = async () => {
        const raw = typeof data === 'function' ? await data() : data;
        return raw instanceof Blob ? raw : new Blob([raw], { type });
      };
      const firstBlob = await makeBlob();
      const digest = sha256 ?? (typeof data === 'function' || data instanceof Blob
        ? createHash('sha256').update(Buffer.from(await firstBlob.arrayBuffer())).digest('hex')
        : createHash('sha256').update(data).digest('hex'));
      const timeoutMs = REQUEST_TIMEOUT_MS + Math.ceil(firstBlob.size / UPLOAD_FLOOR_BYTES_PER_MS);
      let attemptIdx = 0;
      try {
        return await send(
          '/assets',
          async () => {
            const blob = attemptIdx === 0 ? firstBlob : await makeBlob();
            attemptIdx += 1;
            const form = new FormData();
            form.append('file', blob, filename);
            return { method: 'POST', body: form, headers: { 'x-content-sha256': digest } };
          },
          timeoutMs,
          { retryAmbiguous: true, allowBare429: true },
        );
      } finally {
        lastUploadAt = Date.now();
      }
    },
  };
}
