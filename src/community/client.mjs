/**
 * [INPUT]: 依赖 core/config 的 apiBase，core/output 的 fail/EXIT，Node 22 全局 fetch/FormData/Blob。
 * [OUTPUT]: 对外提供 communityBase、communityWebUrl、createClient（request/upload（内存字节或文件 Blob，超时按大小放宽），失败抛 CommunityError 并解析 Retry-After）、step（给失败标步骤名）、enrichInvalidCategory（INVALID_CATEGORY 附合法分类表）与 communityFailure（CommunityError → 信封，429/WRITE_RATE_LIMITED 给出等待重试说明而非字段修改提示）。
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

/** @param {{api:string}} base @param {string} [token] */
export function createClient(base, token) {
  const authHeader = token ? { authorization: `Bearer ${token}` } : {};
  const send = async (path, init, timeoutMs = REQUEST_TIMEOUT_MS) => {
    let res;
    try {
      res = await fetch(`${base.api}/api/v1${path}`, { ...init, headers: { ...authHeader, ...init.headers }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new CommunityError('COMMUNITY_UNREACHABLE', `cannot reach ${base.api} (${e.cause?.code ?? e.message})`);
    }
    const body = await res.json().catch(() => null);
    if (res.ok) return body?.data;
    const message = body?.error?.message || body?.message || `HTTP ${res.status}`;
    const err = new CommunityError(res.status === 401 ? 'LOGIN_REQUIRED' : body?.error?.code || 'COMMUNITY_REQUEST_FAILED', message, res.status);
    const retryAfter = parseRetryAfter(res.headers?.get?.('retry-after'));
    if (retryAfter !== null) err.details = { retryAfter };
    throw err;
  };
  return {
    /** JSON 请求；成功返回信封里的 data。 */
    request: (path, method = 'GET', body) => send(path, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
    /**
     * 下载一个版本的工程（GET /versions/:id/download）：按“停滞”而非总时长中止（连续 30 秒收不到字节才放弃），
     * 超过 maxBytes 立即中止；返回字节与服务端声明的 x-content-sha256。
     * @param {string} path @param {number} maxBytes @returns {Promise<{bytes:Buffer, sha256:string|null}>}
     */
    download: async (path, maxBytes) => {
      const controller = new AbortController();
      let stall = setTimeout(() => controller.abort(), DOWNLOAD_STALL_MS);
      try {
        let res;
        try {
          res = await fetch(`${base.api}/api/v1${path}`, { headers: { ...authHeader }, redirect: 'error', signal: controller.signal });
        } catch (e) { throw new CommunityError('COMMUNITY_UNREACHABLE', `cannot reach ${base.api} (${e.cause?.code ?? e.message})`); }
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          const err = new CommunityError(res.status === 401 ? 'LOGIN_REQUIRED' : body?.error?.code || 'COMMUNITY_REQUEST_FAILED', body?.error?.message || `HTTP ${res.status}`, res.status);
          const retryAfter = parseRetryAfter(res.headers?.get?.('retry-after'));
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
        throw new CommunityError('COMMUNITY_UNREACHABLE', controller.signal.aborted ? 'download stalled: no data for 30 s' : `download failed (${e.cause?.code ?? e.message})`);
      } finally { clearTimeout(stall); }
    },
    /**
     * multipart 上传一个附件（项目快照、图片或版本附件），带 SHA-256 供服务端校验。
     * data 可以是内存字节，也可以是 fs.openAsBlob 的文件 Blob（边读边传，此时必须给出事先算好的 sha256）。
     * 超时按大小放宽：100 MB 的附件在慢隧道上传不完 60 秒。
     * @param {string} filename @param {Buffer|Uint8Array|Blob} data @param {string} type @param {string} [sha256]
     */
    upload: (filename, data, type, sha256) => {
      const blob = data instanceof Blob ? data : new Blob([data], { type });
      const form = new FormData();
      form.append('file', blob, filename);
      const digest = sha256 ?? createHash('sha256').update(data).digest('hex');
      return send('/assets', { method: 'POST', body: form, headers: { 'x-content-sha256': digest } }, REQUEST_TIMEOUT_MS + Math.ceil(blob.size / UPLOAD_FLOOR_BYTES_PER_MS));
    },
  };
}
