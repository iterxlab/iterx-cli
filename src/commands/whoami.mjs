/**
 * commands/whoami：显示当前 IterxAI 账号。token 来自 ITERX_TOKEN 或 credentials.json；
 * 调后端 GET {ITERX_API_BASE}/api/v2/auth/me（404 回退 v1，实现见 core/capabilities.mjs 的 fetchMe）。
 * whoami 不过登录关卡：未登录 / 过期 / 被拒 / 凭据属于别的后端 / 凭据文件损坏都返回 ok + loggedIn:false + LOGIN_REQUIRED 警告
 * （原因与关卡同源 authState/reasonText，fix `iterx login`）；在线校验成功写入 auth-check.json 缓存，后端拒绝令牌记为吊销；
 * 网络不可达报告未校验 + 警告。--offline 只看本地（localLoginStatus，与关卡同一判定）。
 */
import { resolveToken, apiBase, maskToken } from '../core/config.mjs';
import { authState, fetchMe, localLoginStatus, recordValidation, recordRevoked, reasonText, displayName, publicUser, NOT_LOGGED_IN_SUMMARY, LOGIN_REQUIRED_MESSAGE } from '../core/capabilities.mjs';
import { parse } from '../bridge/args.mjs';
import { ok } from '../core/output.mjs';

export const command = {
  name: 'whoami',
  summary: 'Show the signed-in IterxAI account (iterx requires one: register/sign in on the web via iterx login)',
  usage: 'iterx whoami [--offline] [--json]',
};

/** s：authState 结果或 { reason }。 */
function loggedOut(ctx, s, extra = {}, more = []) {
  const prefix = reasonText(s);
  const detail = s.storedApiBase ? { storedApiBase: s.storedApiBase } : {};
  return ok({
    loggedIn: false, reason: s.reason, apiBase: apiBase(ctx.env), next: 'iterx login', ...detail, ...extra, text: prefix + NOT_LOGGED_IN_SUMMARY,
  }, [{ code: 'LOGIN_REQUIRED', message: prefix + LOGIN_REQUIRED_MESSAGE, fix: 'iterx login' }, ...more]);
}
/** record* 的结果：null 或 AUTH_CACHE_WRITE_FAILED 警告。 */
const asList = (w) => (w ? [w] : []);

export async function run(ctx) {
  const { values } = parse(ctx.argv, { offline: { type: 'boolean' } });
  const state = authState(ctx.env);
  const t = resolveToken(ctx.env);
  if (!state.loggedIn) return loggedOut(ctx, state, t?.expiresAt ? { expiresAt: t.expiresAt } : {});
  const base = { loggedIn: true, tokenSource: t.source, token: maskToken(t.token), apiBase: apiBase(ctx.env) };
  if (t.source === 'file') {
    if (t.loginMethod) base.loginMethod = t.loginMethod;
    if (t.expiresAt) base.expiresAt = t.expiresAt;
  }
  if (values.offline) {
    const local = localLoginStatus(ctx.env);
    const cacheWarnings = asList(local.cacheWarning);
    if (local.state === 'revoked') return loggedOut(ctx, { reason: 'revoked' }, { tokenSource: t.source }, cacheWarnings);
    return ok({ ...base, user: local.user ?? null, verified: false, lastValidatedAt: local.validatedAt ?? null, text: `token ${base.token} (from ${t.source}), not verified (--offline)` }, cacheWarnings);
  }
  const me = await fetchMe(t.token, ctx.env);
  if (!me.ok) {
    if (me.error.code === 'TOKEN_INVALID') {
      return loggedOut(ctx, { reason: 'revoked' }, { tokenRejected: true, tokenSource: t.source }, asList(recordRevoked(ctx.env, t.token)));
    }
    return ok({ ...base, user: null, verified: false, text: `token ${base.token} (from ${t.source}), not verified: ${me.error.message}` },
      [{ code: me.error.code, message: me.error.message, fix: me.error.fix }]);
  }
  const u = me.data || {};
  const recorded = recordValidation(ctx.env, t.token, u);
  return ok({ ...base, user: publicUser(u) ?? u, verified: true, text: `${displayName(u)} @ ${base.apiBase} (token from ${t.source})` }, asList(recorded));
}
