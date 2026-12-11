/**
 * test/helpers/auth：登录关卡的测试夹具。使用 iterx 需要 IterxAI 账号（core/capabilities.mjs requireLogin），
 * 测试里用「ITERX_TOKEN + 临时 ITERX_HOME 下新鲜的 auth-check.json」模拟已登录且 12 小时内校验过，
 * 关卡命中缓存、不联网；子进程继承同一 env 也同样放行。
 * 任何经 gateEnv 的测试都拿到临时 ITERX_HOME（含 login/logout/whoami 等豁免命令），绝不读写、删除真实 ~/.iterx。
 *
 *   const env = loggedIn({ ITERX_HOME: home })   // 保留已有 ITERX_HOME / ITERX_TOKEN，补齐缺的
 *   seedAuthCheck(env, { validatedAt, revoked }) // 自定校验缓存（离线宽限/吊销用例）
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordValidation, recordRevoked } from '../../src/core/capabilities.mjs';

export const TEST_TOKEN = 'test-session-token-0123456789';
export const TEST_USER = { id: 'u-test', username: 'tester', email: 'tester@example.com' };

/** 写 auth-check.json：默认「刚刚在线校验成功」。 */
export function seedAuthCheck(env, { validatedAt = Date.now(), revoked = false, user = TEST_USER } = {}) {
  const token = env.ITERX_TOKEN ?? TEST_TOKEN;
  if (revoked) recordRevoked(env, token, validatedAt);
  else recordValidation(env, token, user, validatedAt);
  return env;
}

/**
 * 已登录的 env：没有 ITERX_HOME 就建一个临时目录（绝不写真实 ~/.iterx），没有 ITERX_TOKEN 就用 TEST_TOKEN。
 * @param {Record<string,string|undefined>} [env]
 */
export function loggedIn(env = {}) {
  const out = { ...env };
  if (!out.ITERX_HOME) out.ITERX_HOME = mkdtempSync(join(tmpdir(), 'iterx-auth-'));
  if (!out.ITERX_TOKEN) out.ITERX_TOKEN = TEST_TOKEN;
  // 已知信号上的自动留言默认关：测试不该向任何后端发请求；feedback-auto 测试自己显式打开。
  if (out.ITERX_AUTO_FEEDBACK === undefined) out.ITERX_AUTO_FEEDBACK = '0';
  // 每日心跳同理默认关：ping 测试自己显式打开并注入假后端。
  if (out.ITERX_NO_PING === undefined) out.ITERX_NO_PING = '1';
  return seedAuthCheck(out);
}

/** 未登录的 env：去掉 ITERX_TOKEN，给一个空的临时 ITERX_HOME（除非指定）。 */
export function loggedOut(env = {}) {
  const { ITERX_TOKEN, ...rest } = env;
  if (!rest.ITERX_HOME) rest.ITERX_HOME = mkdtempSync(join(tmpdir(), 'iterx-noauth-'));
  return rest;
}

const PUBLIC = new Set(['login', 'logout', 'whoami', 'doctor', 'mcp', 'help']);
/**
 * CLI 测试运行器用：要过关卡的命令 → loggedIn(env)；豁免命令（login/logout/whoami/doctor/mcp/help、--help/--version）不补令牌，
 * 让它们各自的登录态用例不受影响。
 * 两种情况都保证 ITERX_HOME 指向临时目录：调用方传 { ...process.env } 却没给 ITERX_HOME 时，豁免命令会落到真实 ~/.iterx——
 * 2026-11-24 usage-hints 表驱动探针跑 `logout <未知参数>`，吊销了开发者真实会话并删掉 credentials.json。
 * @param {string[]} argv @param {Record<string,string|undefined>} [env]
 */
export function gateEnv(argv, env = {}) {
  const firstIdx = argv.findIndex((a) => !a.startsWith('-'));
  const first = firstIdx >= 0 ? argv[firstIdx] : undefined;
  const topVersion = argv.some((a, i) => (a === '--version' || a === '-v') && (firstIdx === -1 || i < firstIdx));
  if (!first || PUBLIC.has(first) || argv.includes('--help') || argv.includes('-h') || topVersion) {
    return env.ITERX_HOME ? env : { ...env, ITERX_HOME: mkdtempSync(join(tmpdir(), 'iterx-public-')) };
  }
  return loggedIn(env);
}
