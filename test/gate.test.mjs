/**
 * test/gate：登录关卡（core/capabilities.mjs requireLogin + 分发器 src/cli.mjs + MCP callTool）。
 * 使用 iterx 需要 IterxAI 账号：未登录 LOGIN_REQUIRED（退出码 3，fix iterx login）；豁免 help/--version/login/logout/whoami/doctor/mcp
 * 与 MCP get_help/whoami/doctor；12 小时内校验过不联网；后端拒绝 → 记为吊销并立即拦截；离线 7 天宽限（LOGIN_OFFLINE_GRACE，按本令牌在任一地址的最近成功校验，换地址不丢），
 * 超过 → LOGIN_CHECK_OFFLINE；v2 /auth/me 401 + v1 404 仍算吊销；凭据属于别的后端（other_backend）或损坏（credentials_corrupt）
 * 时令牌不外发，关卡 / whoami / doctor 同一结论；并发进程写 auth-check.json 不丢条目。在线校验经 deps.verifyLogin / opts.verify / verifyLogin 注入假 /auth/me，不碰网络。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, mkdirSync, statSync, readdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { requireLogin, requiresLogin, localLoginStatus, PUBLIC_COMMANDS, PUBLIC_MCP_TOOLS, REVALIDATE_MS, OFFLINE_GRACE_MS, readAuthCheckFor } from '../src/core/capabilities.mjs';
import { ok, fail } from '../src/core/output.mjs';
import { loggedIn, loggedOut, seedAuthCheck, gateEnv, TEST_TOKEN } from './helpers/auth.mjs';

const BIN = fileURLToPath(new URL('../bin/iterx.mjs', import.meta.url));
const HOUR = 3600_000, DAY = 24 * HOUR;
const home = () => mkdtempSync(join(tmpdir(), 'iterx-gate-'));
const API = 'http://127.0.0.1:1';
/** 子进程（如 doctor 调的 arduino-cli）需要 HOME/PATH，否则会把数据目录落在 cwd。 */
const SYS = { HOME: process.env.HOME, PATH: process.env.PATH };

/** 假 /auth/me：记录调用次数。 */
function fakeMe(result) {
  const calls = [];
  const verify = async (token) => { calls.push(token); return typeof result === 'function' ? result(token) : result; };
  return { verify, calls };
}
const meOk = ok({ id: 'u1', username: 'alice', email: 'alice@example.com' });
const meRejected = fail('TOKEN_INVALID', 'backend rejected the token (HTTP 401)', { fix: 'iterx login' });
const meOffline = fail('NETWORK_ERROR', 'cannot reach https://api.iterx.ai/api/v2/auth/me: ENOTFOUND');

async function cli(argv, env, deps = {}, tty = false) {
  let out = '', err = '';
  const io = { stdout: { isTTY: tty, write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main(argv, io, { ...SYS, ITERX_NO_BRIDGE: '1', ITERX_API_BASE: API, ...env }, deps);
  let json = null; try { json = JSON.parse(out.trim().split('\n').pop()); } catch { /* text */ }
  return { code, out, err, json };
}

describe('dispatcher gate', () => {
  test('logged out: parts search / create / rules → LOGIN_REQUIRED exit 3 with bilingual message, fix and agent hint', async () => {
    const env = loggedOut();
    for (const argv of [['parts', 'search', 'esp32'], ['create', join(env.ITERX_HOME, 'p')], ['rules'], ['build'], ['sim', 'run'], ['setup', 'claude']]) {
      const r = await cli([...argv, '--json'], env);
      assert.equal(r.code, 3, argv.join(' '));
      assert.equal(r.json.ok, false);
      assert.equal(r.json.error.code, 'LOGIN_REQUIRED');
      assert.equal(r.json.error.fix, 'iterx login');
      assert.match(r.json.error.message, /使用 iterx 需要 IterxAI 账号/);
      assert.match(r.json.error.message, /iterx requires an IterxAI account/);
      assert.match(r.json.error.message, /If you are an AI agent/, 'non-TTY/--json runs carry the agent hint');
      assert.equal(r.json.data.reason, 'not_logged_in');
      assert.equal(r.json.data.loginCommand, 'iterx login');
    }
    assert.equal(existsSync(join(env.ITERX_HOME, 'p')), false, 'create did not run');
  });

  test('human TTY output: message without the agent hint, fix line on stderr', async () => {
    const r = await cli(['rules'], loggedOut(), {}, true);
    assert.equal(r.code, 3);
    assert.match(r.err, /error LOGIN_REQUIRED: 使用 iterx 需要 IterxAI 账号/);
    assert.match(r.err, /fix: iterx login/);
    assert.doesNotMatch(r.err, /If you are an AI agent/);
  });

  test('test env never points an exempt command at the real ~/.iterx: gateEnv gives a temp ITERX_HOME when the caller passed none', () => {
    const real = join(homedir(), '.iterx');
    for (const argv of [['logout', '--bogus'], ['login', '--no-wait'], ['whoami'], ['doctor'], ['mcp'], ['help'], ['--version'], ['build', '--help']]) {
      const env = gateEnv(argv, { HOME: homedir() });
      assert.ok(env.ITERX_HOME, argv.join(' '));
      assert.notEqual(env.ITERX_HOME, real, argv.join(' '));
      assert.ok(env.ITERX_HOME.startsWith(tmpdir()), argv.join(' '));
      assert.equal(env.ITERX_TOKEN, undefined, 'exempt commands stay logged out');
    }
    const own = mkdtempSync(join(tmpdir(), 'iterx-own-'));
    assert.equal(gateEnv(['logout'], { ITERX_HOME: own }).ITERX_HOME, own, 'a caller-provided ITERX_HOME is kept');
  });

  test('exempt: help, --help, --version, login --no-wait, logout, whoami, doctor work logged out', async () => {
    const env = loggedOut();
    assert.deepEqual([...PUBLIC_COMMANDS].sort(), ['doctor', 'login', 'logout', 'mcp', 'whoami']);
    for (const n of PUBLIC_COMMANDS) assert.equal(requiresLogin(n), false, n);
    for (const n of ['parts', 'create', 'init', 'setup', 'build', 'flash', 'sim', 'rules', 'status']) assert.equal(requiresLogin(n), true, n);
    assert.equal((await cli(['--version'], env)).code, 0);
    assert.equal((await cli(['help', '--json'], env)).code, 0);
    assert.equal((await cli(['parts', '--help', '--json'], env)).code, 0);
    assert.equal((await cli(['build', '--help'], env)).code, 0);
    const lo = await cli(['logout', '--json'], env);
    assert.equal(lo.code, 0);
    const w = await cli(['whoami', '--json'], env);
    assert.equal(w.code, 0);
    assert.equal(w.json.warnings[0].code, 'LOGIN_REQUIRED');
    const d = await cli(['doctor', '--offline', '--cwd', env.ITERX_HOME, '--json'], { ...env, ITERX_OFFLINE: '1' });
    assert.equal(d.code, 0);
    const login = d.json.data.checks.find((c) => c.id === 'login');
    assert.equal(login.status, 'fail');
    assert.match(login.fix, /^iterx login/);
    // login 不过关卡：后端不可达时报网络错误，而不是 LOGIN_REQUIRED
    const li = await cli(['login', '--no-wait', '--no-open', '--json'], env);
    assert.notEqual(li.json.error?.code, 'LOGIN_REQUIRED');
  });

  test('logged in with a fresh check: no network call, command runs', async () => {
    const env = loggedIn({ ITERX_API_BASE: API });
    const me = fakeMe(meOk);
    const r = await cli(['rules', '--json'], env, { verifyLogin: me.verify });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.ok, true);
    assert.equal(me.calls.length, 0);
  });

  test('stale check (>12h) re-verifies online and refreshes the cache', async () => {
    const env = seedAuthCheck(loggedIn({ ITERX_API_BASE: API }), { validatedAt: Date.now() - REVALIDATE_MS - HOUR });
    const me = fakeMe(meOk);
    const r = await cli(['rules', '--json'], env, { verifyLogin: me.verify });
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(me.calls, [TEST_TOKEN]);
    const c = readAuthCheckFor(env);
    assert.ok(Date.now() - Date.parse(c.validatedAt) < 60_000);
    assert.equal(c.user.username, 'alice');
    assert.equal(readFileSync(join(env.ITERX_HOME, 'auth-check.json'), 'utf8').includes(TEST_TOKEN), false);
    const again = await cli(['rules', '--json'], env, { verifyLogin: me.verify });
    assert.equal(again.code, 0);
    assert.equal(me.calls.length, 1, 'second run is served from the cache');
  });

  test('a token present but never verified is checked online first', async () => {
    const env = { ITERX_HOME: home(), ITERX_TOKEN: 'brand-new-token' };
    const me = fakeMe(meOk);
    assert.equal((await cli(['rules', '--json'], env, { verifyLogin: me.verify })).code, 0);
    assert.equal(me.calls.length, 1);
  });

  test('revoked token: backend 401 → LOGIN_REQUIRED(revoked) now, and later runs block without the network', async () => {
    const env = seedAuthCheck(loggedIn({ ITERX_API_BASE: API }), { validatedAt: Date.now() - REVALIDATE_MS - HOUR });
    const me = fakeMe(meRejected);
    const r = await cli(['status', '--json'], env, { verifyLogin: me.verify });
    assert.equal(r.code, 3);
    assert.equal(r.json.error.code, 'LOGIN_REQUIRED');
    assert.equal(r.json.data.reason, 'revoked');
    assert.match(r.json.error.message, /revoked or rejected/);
    assert.equal(readAuthCheckFor(env).revoked, true);
    const again = await cli(['status', '--json'], env, { verifyLogin: me.verify });
    assert.equal(again.json.data.reason, 'revoked');
    assert.equal(me.calls.length, 1);
    assert.equal(localLoginStatus(env).state, 'revoked');
    // 换了新 token（重新 iterx login）就不再受旧吊销记录影响
    const fresh = await cli(['status', '--json'], { ...env, ITERX_TOKEN: 'another-token' }, { verifyLogin: fakeMe(meOk).verify });
    assert.notEqual(fresh.json.error?.code, 'LOGIN_REQUIRED');
  });

  test('expired stored session → LOGIN_REQUIRED(expired)', async () => {
    const h = home();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(h, 'credentials.json'), JSON.stringify({ token: 'old-session', expiresAt: '2000-01-01T00:00:00Z' }));
    const r = await cli(['rules', '--json'], { ITERX_HOME: h });
    assert.equal(r.code, 3);
    assert.equal(r.json.data.reason, 'expired');
  });

  test('offline grace: backend unreachable within 7 days → runs with LOGIN_OFFLINE_GRACE warning', async () => {
    const env = seedAuthCheck(loggedIn({ ITERX_API_BASE: API }), { validatedAt: Date.now() - 3 * DAY });
    const r = await cli(['rules', '--json'], env, { verifyLogin: fakeMe(meOffline).verify });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.status, 'warn');
    assert.equal(r.json.warnings[0].code, 'LOGIN_OFFLINE_GRACE');
    assert.match(r.json.warnings[0].message, /working offline until/);
    // ITERX_OFFLINE=1 不联网，同样走宽限
    const me = fakeMe(meOk);
    const off = await cli(['rules', '--json'], { ...env, ITERX_OFFLINE: '1' }, { verifyLogin: me.verify });
    assert.equal(off.json.warnings[0].code, 'LOGIN_OFFLINE_GRACE');
    assert.equal(me.calls.length, 0);
  });

  test('offline beyond 7 days → LOGIN_CHECK_OFFLINE exit 3 (go online once)', async () => {
    const env = seedAuthCheck(loggedIn({ ITERX_API_BASE: API }), { validatedAt: Date.now() - OFFLINE_GRACE_MS - HOUR });
    const r = await cli(['rules', '--json'], env, { verifyLogin: fakeMe(meOffline).verify });
    assert.equal(r.code, 3);
    assert.equal(r.json.error.code, 'LOGIN_CHECK_OFFLINE');
    assert.match(r.json.error.message, /需要联网验证一次/);
    assert.equal(r.json.data.offlineGraceDays, 7);
    assert.equal(localLoginStatus(env).state, 'stale');
    // 联网成功一次即恢复
    const back = await cli(['rules', '--json'], env, { verifyLogin: fakeMe(meOk).verify });
    assert.equal(back.code, 0);
  });

  test('future-dated cache (clock tampering) does not count as a check', async () => {
    const env = seedAuthCheck(loggedIn({ ITERX_API_BASE: API }), { validatedAt: Date.now() + 30 * DAY });
    const r = await cli(['rules', '--json'], env, { verifyLogin: fakeMe(meOffline).verify });
    assert.equal(r.json.error.code, 'LOGIN_CHECK_OFFLINE');
  });

  test('cache from another backend does not skip the online check (ITERX_API_BASE is part of the 12h key)', async () => {
    const env = loggedIn({ ITERX_API_BASE: API });
    const me = fakeMe(meOk);
    await cli(['rules', '--json'], { ...env, ITERX_API_BASE: 'http://127.0.0.1:2' }, { verifyLogin: me.verify });
    assert.equal(me.calls.length, 1);
  });

  test('switching ITERX_API_BASE to a dead address right after a successful check → offline grace, not LOGIN_CHECK_OFFLINE', async () => {
    const env = loggedIn({ ITERX_API_BASE: 'http://127.0.0.1:19876' });
    const dead = { ...env, ITERX_API_BASE: API };
    for (const argv of [['rules'], ['status']]) {
      const r = await cli([...argv, '--json'], dead, { verifyLogin: fakeMe(meOffline).verify });
      assert.notEqual(r.code, 3, argv.join(' ') + r.out + r.err);
      assert.ok(!/^LOGIN_/.test(r.json.error?.code ?? ''), 'passed the gate');
      const w = r.json.warnings.find((x) => x.code === 'LOGIN_OFFLINE_GRACE');
      assert.ok(w, 'grace warning present');
      assert.match(w.message, /via http:\/\/127\.0\.0\.1:19876/);
      assert.equal(w.lastValidatedApiBase, 'http://127.0.0.1:19876');
    }
    // 回到原地址：12 小时缓存依然有效，原记录没被换地址冲掉
    const me = fakeMe(meOk);
    assert.equal((await cli(['rules', '--json'], env, { verifyLogin: me.verify })).code, 0);
    assert.equal(me.calls.length, 0);
  });

  test('real unreachable port after a check elsewhere: requireLogin with the default fetch gives grace', async () => {
    const env = loggedIn({ ITERX_API_BASE: 'http://127.0.0.1:19876' });
    const g = await requireLogin({ ...env, ITERX_API_BASE: API });
    assert.equal(g.ok, true);
    assert.equal(g.verified, 'offline-grace');
    assert.equal(g.warnings[0].code, 'LOGIN_OFFLINE_GRACE');
  });

  test('another address rejecting the token does not revoke it for the address that issued it', async () => {
    const env = seedAuthCheck(loggedIn({ ITERX_API_BASE: 'http://127.0.0.1:19876' }), { validatedAt: Date.now() - REVALIDATE_MS - HOUR });
    const prod = { ...env, ITERX_API_BASE: 'https://api.iterx.ai' };
    const r = await cli(['rules', '--json'], prod, { verifyLogin: fakeMe(meRejected).verify });
    assert.equal(r.json.data.reason, 'revoked');
    assert.equal(readAuthCheckFor(prod).revoked, true);
    assert.equal(readAuthCheckFor(env).revoked, undefined, 'local entry kept');
    const back = await cli(['rules', '--json'], env, { verifyLogin: fakeMe(meOk).verify });
    assert.equal(back.code, 0, back.out);
  });

  test('LOGIN_CHECK_OFFLINE reports the real last successful check, from any address', async () => {
    const old = Date.now() - OFFLINE_GRACE_MS - DAY;
    const env = seedAuthCheck(loggedIn({ ITERX_API_BASE: 'http://127.0.0.1:19876' }), { validatedAt: old });
    const r = await cli(['rules', '--json'], { ...env, ITERX_API_BASE: API }, { verifyLogin: fakeMe(meOffline).verify });
    assert.equal(r.code, 3);
    assert.equal(r.json.error.code, 'LOGIN_CHECK_OFFLINE');
    assert.equal(r.json.data.lastValidatedAt, new Date(old).toISOString());
    assert.equal(r.json.data.lastValidatedApiBase, 'http://127.0.0.1:19876');
    assert.match(r.json.error.message, /more than 7 days ago/);
    // 从未校验过：明确说「从未成功校验」，不说「7 天内没有」
    const never = await cli(['rules', '--json'], { ITERX_HOME: home(), ITERX_TOKEN: 'never-checked' }, { verifyLogin: fakeMe(meOffline).verify });
    assert.equal(never.json.data.lastValidatedAt, null);
    assert.match(never.json.error.message, /never been verified/);
  });

  test('a different token does not inherit another token\'s grace', async () => {
    const env = loggedIn({ ITERX_API_BASE: 'http://127.0.0.1:19876' });
    const r = await cli(['rules', '--json'], { ...env, ITERX_API_BASE: API, ITERX_TOKEN: 'other-token' }, { verifyLogin: fakeMe(meOffline).verify });
    assert.equal(r.json.error.code, 'LOGIN_CHECK_OFFLINE');
  });

  test('legacy single-entry auth-check.json is still honoured and migrated on the next write', async () => {
    const { writeFileSync } = await import('node:fs');
    const { tokenHash } = await import('../src/core/capabilities.mjs');
    const h = home();
    writeFileSync(join(h, 'auth-check.json'), JSON.stringify({ tokenHash: tokenHash(TEST_TOKEN), apiBase: API, validatedAt: new Date().toISOString(), user: { id: 'u-old' } }));
    const env = { ITERX_HOME: h, ITERX_TOKEN: TEST_TOKEN, ITERX_API_BASE: API };
    const me = fakeMe(meOk);
    assert.equal((await cli(['rules', '--json'], env, { verifyLogin: me.verify })).code, 0);
    assert.equal(me.calls.length, 0, 'legacy fresh entry served from cache');
    await cli(['rules', '--json'], { ...env, ITERX_API_BASE: 'http://127.0.0.1:2' }, { verifyLogin: me.verify });
    const raw = JSON.parse(readFileSync(join(h, 'auth-check.json'), 'utf8'));
    assert.equal(raw.version, 2);
    assert.deepEqual(Object.keys(raw.checks).sort(), [API, 'http://127.0.0.1:2'].sort());
  });

  test('requireLogin defaults to the real /auth/me with a timeout (unreachable backend → offline path)', async () => {
    const env = { ITERX_HOME: home(), ITERX_TOKEN: 'tok', ITERX_API_BASE: API };
    const g = await requireLogin(env);
    assert.equal(g.ok, false);
    assert.equal(g.error.error.code, 'LOGIN_CHECK_OFFLINE');
  });

  test('real binary: logged out `parts search` exits 3 with LOGIN_REQUIRED; logged in env passes', () => {
    const out = loggedOut({ PATH: process.env.PATH, HOME: process.env.HOME, ITERX_NO_BRIDGE: '1' });
    const r = spawnSync(process.execPath, [BIN, 'parts', 'search', 'esp32', '--json'], { env: out, encoding: 'utf8', timeout: 20_000 });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).error.code, 'LOGIN_REQUIRED');
    const inn = loggedIn({ PATH: process.env.PATH, HOME: process.env.HOME, ITERX_NO_BRIDGE: '1' });
    const ok2 = spawnSync(process.execPath, [BIN, 'rules', '--json'], { env: inn, encoding: 'utf8', timeout: 20_000 });
    assert.equal(ok2.status, 0, ok2.stdout + ok2.stderr);
  });
});

describe('gate: rejected tokens, foreign backends, broken credentials', () => {
  /** 只有 /api/v2/auth/me 拒绝（401）、/api/v1/auth/me 不存在（404）的后端：吊销的令牌不能因 v1 的 404 拿到离线宽限。 */
  async function rejectingBackend() {
    const http = await import('node:http');
    const hits = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(req.url === '/api/v2/auth/me' ? 401 : 404, { 'content-type': 'application/json' }).end('{"success":false}');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { base: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => server.close(r)) };
  }

  test('v2 /auth/me 401 followed by v1 404 → TOKEN_INVALID: revoked, no offline grace', async () => {
    const be = await rejectingBackend();
    try {
      const env = seedAuthCheck(loggedIn({ ITERX_API_BASE: be.base }), { validatedAt: Date.now() - REVALIDATE_MS - HOUR });
      const { fetchMe } = await import('../src/core/capabilities.mjs');
      const me = await fetchMe(TEST_TOKEN, env);
      assert.equal(me.error.code, 'TOKEN_INVALID');
      const g = await requireLogin(env);
      assert.equal(g.ok, false, 'a revoked token must not get the 7-day grace');
      assert.equal(g.error.data.reason, 'revoked');
      assert.equal(readAuthCheckFor(env).revoked, true);
      assert.deepEqual(be.hits.slice(0, 1), ['/api/v2/auth/me']);
      const r = await cli(['rules', '--json'], env);
      assert.equal(r.code, 3);
      assert.equal(r.json.data.reason, 'revoked');
    } finally { await be.close(); }
  });

  test('stored credentials from another backend are never sent there: gate, whoami and doctor all say other_backend', async () => {
    const { writeFileSync } = await import('node:fs');
    const { authState } = await import('../src/core/capabilities.mjs');
    const h = home();
    writeFileSync(join(h, 'credentials.json'), JSON.stringify({ token: 'prod-session-abcdef', apiBase: 'https://api.iterx.ai' }));
    const env = { ITERX_HOME: h, ITERX_API_BASE: API };
    const me = fakeMe(meOk);
    const r = await cli(['rules', '--json'], env, { verifyLogin: me.verify });
    assert.equal(r.code, 3);
    assert.equal(r.json.error.code, 'LOGIN_REQUIRED');
    assert.equal(r.json.data.reason, 'other_backend');
    assert.equal(r.json.data.storedApiBase, 'https://api.iterx.ai');
    assert.match(r.json.error.message, /never sends a token to a backend that did not issue it/);
    assert.equal(me.calls.length, 0, 'the token was not verified against the other backend');
    assert.equal(authState(env).token, null, 'catalog/API callers get no token either');
    const w = await cli(['whoami', '--json'], env);
    assert.equal(w.json.data.loggedIn, false);
    assert.equal(w.json.data.reason, 'other_backend');
    const d = await cli(['doctor', '--offline', '--cwd', h, '--json'], { ...env, ITERX_OFFLINE: '1' });
    const login = d.json.data.checks.find((c) => c.id === 'login');
    assert.equal(login.status, 'fail');
    assert.match(login.message, /belongs to https:\/\/api\.iterx\.ai/);
    // 回到签发它的后端照常可用
    assert.equal(authState({ ...env, ITERX_API_BASE: 'https://api.iterx.ai' }).loggedIn, true);
  });

  test('corrupted credentials.json → credentials_corrupt with the file named, not a silent logout', async () => {
    const { writeFileSync } = await import('node:fs');
    const h = home();
    writeFileSync(join(h, 'credentials.json'), '{"token": "half-writ');
    const env = { ITERX_HOME: h, ITERX_API_BASE: API };
    const r = await cli(['rules', '--json'], env);
    assert.equal(r.code, 3);
    assert.equal(r.json.data.reason, 'credentials_corrupt');
    assert.match(r.json.error.message, /credentials\.json is not a valid iterx credentials file/);
    assert.equal(localLoginStatus(env).state, 'credentials_corrupt');
    const d = await cli(['doctor', '--offline', '--cwd', h, '--json'], { ...env, ITERX_OFFLINE: '1' });
    assert.match(d.json.data.checks.find((c) => c.id === 'login').message, /unreadable/);
  });

  test('doctor agrees with the gate: a check on another address within 7 days is "verified" (gate grants offline grace)', async () => {
    const env = loggedIn({ ITERX_API_BASE: 'http://127.0.0.1:19876' });
    const dead = { ...env, ITERX_API_BASE: API, ITERX_OFFLINE: '1' };
    const g = await requireLogin(dead);
    assert.equal(g.verified, 'offline-grace');
    const l = localLoginStatus(dead);
    assert.equal(l.state, 'verified');
    assert.equal(l.validatedApiBase, 'http://127.0.0.1:19876');
    const d = await cli(['doctor', '--offline', '--cwd', env.ITERX_HOME, '--json'], dead);
    const login = d.json.data.checks.find((c) => c.id === 'login');
    assert.equal(login.status, 'ok');
    assert.match(login.message, /via http:\/\/127\.0\.0\.1:19876/);
  });

  test('concurrent processes recording checks for different backends keep every entry (locked read-modify-write)', async () => {
    const { spawn } = await import('node:child_process');
    const h = home();
    const capUrl = new URL('../src/core/capabilities.mjs', import.meta.url).href;
    const bases = Array.from({ length: 6 }, (_, i) => `http://127.0.0.1:${40000 + i}`);
    await Promise.all(bases.map((base) => new Promise((resolve, reject) => {
      const code = `import { recordValidation } from ${JSON.stringify(capUrl)}; for (let i = 0; i < 20; i++) recordValidation(process.env, 'tok', { id: 'u' });`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...SYS, ITERX_HOME: h, ITERX_API_BASE: base }, stdio: 'inherit' });
      child.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`exit ${c}`))));
    })));
    const raw = JSON.parse(readFileSync(join(h, 'auth-check.json'), 'utf8'));
    assert.deepEqual(Object.keys(raw.checks).sort(), [...bases].sort());
    assert.equal(existsSync(join(h, 'auth-check.json.lock')), false, 'lock released');
  });

  test('an unreadable cache is never treated as empty: the online check still passes, AUTH_CACHE_UNREADABLE + AUTH_CACHE_WRITE_FAILED surface', async () => {
    const env = { ...SYS, ITERX_HOME: home(), ITERX_TOKEN: 'tok-unreadable', ITERX_API_BASE: API };
    // auth-check.json 读不出（这里用目录模拟 EISDIR；Windows 上杀毒占用是 EPERM/EBUSY）。
    // 旧实现：读错误当作空缓存、写失败 catch {} 吞掉 → 命令 ok 且没有任何迹象，别的后端条目会被空缓存覆盖。
    mkdirSync(join(env.ITERX_HOME, 'auth-check.json'));
    const me = fakeMe(meOk);
    const r = await cli(['rules', '--json'], env, { verifyLogin: me.verify });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.status, 'warn');
    assert.deepEqual(r.json.warnings.map((w) => w.code).filter((c) => c.startsWith('AUTH_CACHE')), ['AUTH_CACHE_UNREADABLE', 'AUTH_CACHE_WRITE_FAILED']);
    assert.equal(me.calls.length, 1);
    assert.ok(statSync(join(env.ITERX_HOME, 'auth-check.json')).isDirectory(), 'nothing overwritten');
    assert.deepEqual(readdirSync(env.ITERX_HOME).filter((f) => f.includes('.lock')), [], 'lock released');
  });
});

describe('MCP gate', () => {
  test('logged out: account tools → LOGIN_REQUIRED (ask the user to run iterx login); get_help/whoami/doctor still work', async () => {
    const env = loggedOut({ ...SYS, ITERX_NO_BRIDGE: '1', ITERX_OFFLINE: '1', ITERX_API_BASE: API });
    for (const [name, args] of [['search_parts', { query: 'esp32' }], ['get_rules', {}], ['create_project', { dir: join(env.ITERX_HOME, 'p') }], ['sync_parts_catalog', {}]]) {
      const r = await callTool(name, args, { env, cwd: env.ITERX_HOME });
      assert.equal(r.isError, true, name);
      assert.equal(r.structuredContent.error.code, 'LOGIN_REQUIRED', name);
      assert.match(r.structuredContent.error.fix, /ask the user to run `iterx login` in a terminal/);
      assert.match(r.content[0].text, /LOGIN_REQUIRED/);
    }
    assert.deepEqual([...PUBLIC_MCP_TOOLS].sort(), ['doctor', 'get_help', 'whoami']);
    assert.equal((await callTool('get_help', {}, { env })).isError, false);
    const w = await callTool('whoami', {}, { env, cwd: env.ITERX_HOME });
    assert.equal(w.isError, false);
    assert.equal(w.structuredContent.data.loggedIn, false);
    const d = await callTool('doctor', {}, { env, cwd: env.ITERX_HOME });
    assert.equal(d.isError, false);
    assert.equal(d.structuredContent.data.checks.find((c) => c.id === 'login').status, 'fail');
  });

  test('invalid arguments are reported before the gate', async () => {
    const r = await callTool('search_parts', {}, { env: loggedOut() });
    assert.equal(r.structuredContent.error.code, 'INVALID_ARGUMENTS');
  });

  test('logged in: tools run; offline grace warning is merged into the tool result', async () => {
    const env = seedAuthCheck(loggedIn({ ITERX_NO_BRIDGE: '1', ITERX_API_BASE: API }), { validatedAt: Date.now() - 2 * DAY });
    const r = await callTool('get_rules', {}, { env, cwd: env.ITERX_HOME, verifyLogin: fakeMe(meOffline).verify });
    assert.equal(r.isError, false, JSON.stringify(r.structuredContent));
    assert.equal(r.structuredContent.status, 'warn');
    assert.equal(r.structuredContent.warnings[0].code, 'LOGIN_OFFLINE_GRACE');
  });

  test('server instructions tell agents that iterx needs an account', async () => {
    const { handleMessage } = await import('../src/mcp/server.mjs');
    const r = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { version: '0' });
    assert.match(r.result.instructions, /requires a signed-in IterxAI account/);
    assert.match(r.result.instructions, /iterx login/);
    assert.doesNotMatch(r.result.instructions, /No login is needed/);
  });
});
