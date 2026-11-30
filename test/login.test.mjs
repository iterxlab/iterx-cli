/**
 * login / logout / whoami 测试，对进程内 fake 后端运行。设备码（RFC 8628）是唯一的交互登录：
 * 交互流程（注入的 opener 打开 verification_uri_complete、--no-open / CI / SSH / 打开失败时只打印链接与验证码、批准后打印账号、
 * 凭据 loginMethod:'device'）、等待批准、slow_down、间隔至少 1 s、--no-wait + --poll <device_code>、--continue、拒绝/过期/失效、
 * --timeout 与中断（注入 AbortSignal；真实子进程收 SIGINT/SIGTERM → 130/143，device-login.json 保留，--continue 续上同一个码）、
 * 旧后端无路由、轮询中途断网退避重试；agent 流程（--json / 非 TTY 的新登录默认等同 --no-wait；--wait / --open / --timeout 才等）；
 * 共享浏览器打开器 core/browser.mjs（等 spawn/error 事件，ENOENT 如实失败），--desktop 已删除（USAGE），回环授权码流程已删除；
 * `iterx logout` 服务端撤销（DELETE /cli/sessions/:id，旧后端回退 /auth/logout，只发往签发凭据的后端）并清校验缓存、
 * whoami 未登录态（ok + LOGIN_REQUIRED 警告）；AI 脚手架已彻底删除（ai 命令、parts import 不存在）。
 * 关卡本身（豁免清单、吊销、离线宽限、别的后端、坏凭据）见 gate.test.mjs。
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, existsSync, readFileSync, writeFileSync, chmodSync, readdirSync } from 'node:fs';
import { readDeviceLogin, writeDeviceLogin, updateDeviceLoginIf, clearDeviceLogin } from '../src/core/config.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { main } from '../src/cli.mjs';
import { EventEmitter } from 'node:events';
import { browserSkipReason, safeBrowserUrl, openBrowser } from '../src/core/browser.mjs';
import { NOT_LOGGED_IN_SUMMARY, readAuthCheckFor } from '../src/core/capabilities.mjs';
import { loggedIn as gateLoggedIn } from './helpers/auth.mjs';

const tmpHome = () => mkdtempSync(join(tmpdir(), 'iterx-login-'));
const BIN = fileURLToPath(new URL('../bin/iterx.mjs', import.meta.url));
const COMPLETE = 'https://iterx.test/device?user_code=BCDF-GHJK';

/**
 * 测试永不启动真实浏览器：默认注入记录 url 的假 opener（deps.openBrowser 可覆盖，undefined 用真实 opener）。
 * env 里没有 DISPLAY/CI/SSH 变量，所以 Linux 上自动检测会报 NO_DISPLAY；需要「有图形界面」的用例显式给 DISPLAY。
 */
async function cli(argv, env, deps = {}) {
  let out = '', err = '';
  const opened = [];
  const { tty = false, ...rest } = deps;
  const io = { stdout: { isTTY: tty, write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main(argv, io, env, { openBrowser: (url) => { opened.push(url); return true; }, ...rest });
  let json = null;
  try { json = JSON.parse(out.trim().split('\n').pop()); } catch { /* text mode */ }
  return { code, out, err, json, opened };
}
/** 模拟有图形界面的桌面会话（Linux 需 DISPLAY；macOS/Windows 忽略）。 */
const GUI = { DISPLAY: ':0' };

/**
 * fake 后端：/api/v2/cli/device/{code,token}（state.dropPolls 个轮询直接断开连接，模拟网络抖动）、/api/v2/cli/sessions[/:id]、
 * /api/v2/auth/{me,logout}、/api/v1/auth/me；state.bearers 记录收到的每个 Bearer 令牌（验证令牌不发往别的后端）。
 * script：每次 token 轮询依次返回的结果（'pending' | 'slow_down' | 'approve' | 'denied' | 'expired' | 'used'），用尽后保持最后一个。
 * state.hits 记录每个请求的路径（验证不再有授权码兑换）。
 */
function createFakeBackend() {
  const state = {
    script: ['approve'], polls: 0, codes: 0, revoked: [], revokedIds: [], lastClientName: null, deviceRoutes: true, sessionRoutes: true,
    dropPolls: 0, bearers: [], sessions: new Map(), pollTimes: [], polledCodes: [], hits: [],
  };
  const send = (res, status, body) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  const failBody = (code, error, extra = {}) => ({ success: false, code, message: error, data: { error, ...extra } });
  const bearer = (req) => (req.headers.authorization ?? '').replace(/^Bearer /, '');
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const token = bearer(req);
    if (token) state.bearers.push(token);
    state.hits.push(`${req.method} ${req.url}`);
    if (req.method === 'POST' && req.url === '/api/v2/cli/device/code' && state.deviceRoutes) {
      state.codes++;
      state.lastClientName = body.client_name;
      state.lastUserAgent = req.headers['user-agent'];
      return send(res, 200, { success: true, code: 'OK', data: {
        device_code: `dev-${state.codes}`, user_code: 'BCDF-GHJK', verification_uri: 'https://iterx.test/device',
        verification_uri_complete: 'https://iterx.test/device?user_code=BCDF-GHJK', expires_in: 600, interval: 0,
      } });
    }
    if (req.method === 'POST' && req.url === '/api/v2/cli/device/token' && state.deviceRoutes) {
      if (state.dropPolls > 0) { state.dropPolls--; return req.socket.destroy(); }
      state.pollTimes.push(Date.now());
      state.polledCodes.push(body.device_code);
      assert.equal(body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
      const step = state.script[Math.min(state.polls, state.script.length - 1)];
      state.polls++;
      if (step === 'pending') return send(res, 400, failBody('AUTHORIZATION_PENDING', 'authorization_pending', { interval: 0 }));
      if (step === 'slow_down') return send(res, 400, failBody('SLOW_DOWN', 'slow_down', { interval: 0.05 }));
      if (step === 'denied') return send(res, 400, failBody('ACCESS_DENIED', 'access_denied'));
      if (step === 'expired') return send(res, 400, failBody('EXPIRED_TOKEN', 'expired_token'));
      if (step === 'used') return send(res, 400, failBody('INVALID_GRANT', 'invalid_grant'));
      const t = `cli-session-${body.device_code}-abcdef`;
      state.sessions.set(t, `00000000-0000-4000-8000-${String(state.sessions.size + 1).padStart(12, '0')}`);
      return send(res, 200, { success: true, code: 'OK', data: {
        session_token: t, access_token: t, token_type: 'Bearer', scope: 'cli', expires_at: '2099-11-06T00:00:00.000Z',
        user: { id: 'u-1', username: 'maker', email: 'maker@example.com', nickname: 'Maker', entitlements: { secret: true } },
      } });
    }
    if (req.method === 'GET' && req.url === '/api/v2/cli/sessions' && state.sessionRoutes) {
      if (!state.sessions.has(token)) return send(res, 401, { success: false, code: 'ERR_JWT_UNAUTHORIZED', message: 'no' });
      return send(res, 200, { success: true, code: 'OK', data: { sessions: [...state.sessions].map(([t, id]) => ({ id, client_name: 'x', current: t === token })) } });
    }
    const del = /^\/api\/v2\/cli\/sessions\/([^/]+)$/.exec(req.url);
    if (req.method === 'DELETE' && del && state.sessionRoutes) {
      if (!state.sessions.has(token)) return send(res, 401, { success: false, code: 'ERR_JWT_UNAUTHORIZED', message: 'no' });
      const entry = [...state.sessions].find(([, id]) => id === del[1]);
      if (!entry) return send(res, 404, { success: false, code: 'BUSINESS_ERROR', message: 'CLI session not found' });
      state.sessions.delete(entry[0]);
      state.revokedIds.push(del[1]);
      state.revoked.push(entry[0]);
      return send(res, 200, { success: true, code: 'OK', data: null });
    }
    if (req.url === '/api/v2/auth/me') {
      if (!state.sessions.has(token)) return send(res, 401, { success: false, code: 'ERR_JWT_UNAUTHORIZED', message: 'no' });
      return send(res, 200, { success: true, code: 'OK', data: { user: { id: 'u-1', username: 'maker', email: 'maker@example.com' } } });
    }
    if (req.url === '/api/v1/auth/me') {
      if (token !== 'legacy-jwt-123456') return send(res, 401, { message: 'no' });
      return send(res, 200, { success: true, data: { id: 'u-legacy', email: 'legacy@example.com' } });
    }
    if (req.method === 'POST' && req.url === '/api/v2/auth/logout') {
      if (!state.sessions.delete(token)) return send(res, 401, { message: 'no' });
      state.revoked.push(token);
      return send(res, 200, { success: true, code: 'OK', data: null });
    }
    return send(res, 404, { success: false, code: 'NOT_FOUND', message: 'not found' });
  });
  return { server, state };
}

function useBackend() {
  const ref = { fake: null, base: '' };
  before(async () => {
    ref.fake = createFakeBackend();
    await new Promise((r) => ref.fake.server.listen(0, '127.0.0.1', r));
    ref.base = `http://127.0.0.1:${ref.fake.server.address().port}`;
  });
  after(() => new Promise((r) => ref.fake.server.close(r)));
  beforeEach(() => {
    Object.assign(ref.fake.state, {
      script: ['approve'], polls: 0, deviceRoutes: true, sessionRoutes: true, dropPolls: 0, bearers: [], pollTimes: [], polledCodes: [], hits: [],
    });
  });
  return ref;
}

describe('iterx login (device code)', () => {
  const b = useBackend();
  const envFor = (home = tmpHome()) => ({ ITERX_HOME: home, ITERX_API_BASE: b.base, ...GUI });

  test('--no-open: device code, waits for approval, prints the complete link + code to stderr, stores a 0600 device session', async () => {
    b.fake.state.script = ['pending', 'pending', 'approve'];
    const env = envFor();
    const r = await cli(['login', '--no-open', '--wait', '--json'], env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.err, /https:\/\/iterx\.test\/device\?user_code=BCDF-GHJK/);
    assert.match(r.err, /BCDF-GHJK/);
    assert.match(r.err, /Ctrl\+C stops waiting; resume with: iterx login --continue/);
    assert.equal(r.json.data.loggedIn, true);
    assert.equal(r.json.data.loginMethod, 'device');
    assert.equal(r.json.data.user.email, 'maker@example.com');
    assert.equal(r.json.data.user.entitlements, undefined, 'only public user fields are kept');
    assert.equal(r.json.data.scope, 'cli');
    assert.equal(r.json.data.desktopApproval, undefined, 'desktop approval is gone');
    assert.deepEqual(r.opened, []);
    assert.equal(r.json.data.browserOpened, false);
    assert.equal(r.out.includes('cli-session-'), false, 'token is masked in output');
    assert.equal(b.fake.state.polls, 3);
    assert.match(b.fake.state.lastClientName, /^iterx-cli \S+ on /);
    assert.match(b.fake.state.lastUserAgent, /^iterx-cli\//);
    const cred = join(env.ITERX_HOME, 'credentials.json');
    if (process.platform !== 'win32') assert.equal(statSync(cred).mode & 0o777, 0o600);
    const saved = JSON.parse(readFileSync(cred, 'utf8'));
    assert.equal(saved.loginMethod, 'device');
    assert.equal(saved.expiresAt, '2099-11-06T00:00:00.000Z');
    assert.equal(existsSync(join(env.ITERX_HOME, 'device-login.json')), false, 'pending device code is cleared');

    const w = await cli(['whoami', '--json'], env);
    assert.equal(w.code, 0, w.out + w.err);
    assert.equal(w.json.data.loggedIn, true);
    assert.equal(w.json.data.user.username, 'maker');
    assert.equal(w.json.data.loginMethod, 'device');
  });

  test('slow_down raises the polling interval; backend intervals below 1 s are clamped to 1 s', async () => {
    b.fake.state.script = ['slow_down', 'pending', 'approve'];
    const r = await cli(['login', '--no-open', '--wait', '--json'], envFor());
    assert.equal(r.code, 0, r.out + r.err);
    const [first, second, third] = b.fake.state.pollTimes;
    assert.ok(second - first >= 950, `gap ${second - first}ms: slow_down interval 0.05 s is clamped to 1 s`);
    assert.ok(third - second >= 950, `gap ${third - second}ms: interval 0 is clamped to 1 s`);
  });

  test('a dropped connection during the wait is retried with backoff, not a NETWORK_ERROR', async () => {
    b.fake.state.script = ['approve'];
    b.fake.state.dropPolls = 1;
    const r = await cli(['login', '--no-open', '--wait', '--json'], envFor());
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.data.loggedIn, true);
    assert.equal(b.fake.state.dropPolls, 0, 'the dropped poll happened');
  });

  test('single poll (--no-wait) hitting the network → NETWORK_ERROR whose fix resumes with --continue', async () => {
    const env = envFor();
    await cli(['login', '--no-wait', '--json'], env);
    b.fake.state.dropPolls = 1;
    const r = await cli(['login', '--continue', '--no-wait', '--json'], env);
    assert.equal(r.code, 3, r.out);
    assert.equal(r.json.error.code, 'NETWORK_ERROR');
    assert.match(r.json.error.fix, /iterx login --continue/);
    b.fake.state.dropPolls = 1;
    const foreign = await cli(['login', '--poll', 'dev-elsewhere', '--no-wait', '--json'], env);
    assert.match(foreign.json.error.fix, /iterx login --poll dev-elsewhere/);
  });

  test('--no-wait returns the code + `iterx login --poll <device_code>`; --poll finishes later', async () => {
    const env = envFor();
    const r = await cli(['login', '--no-wait', '--json'], env);
    assert.equal(r.code, 0, r.out + r.err);
    const d = r.json.data;
    assert.equal(d.pending, true);
    assert.equal(d.userCode, 'BCDF-GHJK');
    assert.equal(d.verificationUri, 'https://iterx.test/device');
    assert.equal(d.verificationUriComplete, 'https://iterx.test/device?user_code=BCDF-GHJK');
    assert.match(d.deviceCode, /^dev-\d+$/);
    assert.equal(d.next, `iterx login --poll ${d.deviceCode}`);
    assert.equal(d.browserOpened, true, '--no-wait is the agent flow: device code, and the device page opens when it can');
    assert.deepEqual(r.opened, [d.verificationUriComplete]);
    const human = await cli(['login', '--no-wait'], envFor());
    assert.match(human.out, /已在浏览器打开 IterxAI 登录页/);
    // 按钮名与社区网页设备授权页一致（页面按钮是“授权 iterx CLI”，不是“同意”）。
    assert.match(human.out, /点「授权 iterx CLI」/);
    assert.doesNotMatch(human.out, /「同意」/);
    assert.equal(b.fake.state.polls, 0);
    const pendingFile = join(env.ITERX_HOME, 'device-login.json');
    if (process.platform !== 'win32') assert.equal(statSync(pendingFile).mode & 0o777, 0o600);

    b.fake.state.script = ['pending'];
    const once = await cli(['login', '--poll', d.deviceCode, '--no-wait', '--json'], env);
    assert.equal(once.code, 0);
    assert.equal(once.json.status, 'warn');
    assert.equal(once.json.warnings[0].code, 'AUTHORIZATION_PENDING');
    assert.equal(once.json.warnings[0].fix, `iterx login --poll ${d.deviceCode}`);
    assert.equal(b.fake.state.polls, 1);
    assert.match(once.json.warnings[0].message + (once.json.data.hint ?? ''), /在任意设备的浏览器打开 https:\/\/iterx\.test\/device/);
    assert.deepEqual(once.opened, [], '--poll never opens the browser again');

    b.fake.state.script = ['approve'];
    b.fake.state.polls = 0;
    const done = await cli(['login', '--poll', d.deviceCode, '--json'], env);
    assert.equal(done.code, 0, done.out + done.err);
    assert.equal(done.json.data.loggedIn, true);
    assert.equal(existsSync(pendingFile), false);
    assert.deepEqual(b.fake.state.polledCodes.slice(-1), [d.deviceCode]);
  });

  test('--poll works without local state (code from another shell); --poll without a value is a usage error', async () => {
    const r = await cli(['login', '--poll', 'dev-foreign', '--json'], envFor());
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.data.loggedIn, true);
    assert.deepEqual(b.fake.state.polledCodes, ['dev-foreign']);
    const bad = await cli(['login', '--poll', '', '--json'], envFor());
    assert.equal(bad.code, 2);
  });

  test('--continue still resumes the stored code', async () => {
    const env = envFor();
    await cli(['login', '--no-wait', '--json'], env);
    const done = await cli(['login', '--continue', '--json'], env);
    assert.equal(done.code, 0, done.out + done.err);
    assert.equal(done.json.data.loggedIn, true);
    const again = await cli(['login', '--continue', '--json'], env);
    assert.equal(again.code, 2);
    assert.equal(again.json.error.code, 'NO_PENDING_LOGIN');
  });

  test('--continue refuses a different API base', async () => {
    const env = envFor();
    await cli(['login', '--no-wait', '--json'], env);
    const r = await cli(['login', '--continue', '--json'], { ...env, ITERX_API_BASE: 'http://127.0.0.1:1' });
    assert.equal(r.code, 2);
    assert.equal(r.json.error.code, 'API_BASE_MISMATCH');
  });

  for (const [step, code] of [['denied', 'ACCESS_DENIED'], ['expired', 'EXPIRED_TOKEN'], ['used', 'INVALID_GRANT']]) {
    test(`${step} → ${code}, pending code cleared, nothing stored`, async () => {
      b.fake.state.script = ['pending', step];
      const env = envFor();
      const r = await cli(['login', '--no-open', '--wait', '--json'], env);
      assert.equal(r.code, 1, r.out + r.err);
      assert.equal(r.json.error.code, code);
      assert.ok(r.json.error.fix);
      if (code === 'ACCESS_DENIED') assert.match(r.json.error.message, /approval page/);
      assert.equal(existsSync(join(env.ITERX_HOME, 'credentials.json')), false);
      assert.equal(existsSync(join(env.ITERX_HOME, 'device-login.json')), false);
    });
  }

  test('--timeout stops waiting but keeps the pending code for --poll', async () => {
    b.fake.state.script = ['slow_down'];
    const env = envFor();
    const r = await cli(['login', '--no-open', '--timeout', '0.12', '--json'], env);
    assert.equal(r.code, 1, r.out + r.err);
    assert.equal(r.json.error.code, 'LOGIN_TIMEOUT');
    assert.equal(r.json.error.fix, 'iterx login --continue', 'the code is stored locally, so --continue resumes it');
    assert.match(r.json.error.message, /resume with `iterx login --continue` until /);
    assert.ok(existsSync(join(env.ITERX_HOME, 'device-login.json')));
    const bad = await cli(['login', '--timeout', 'soon', '--json'], env);
    assert.equal(bad.code, 2);
  });

  test('backend without device routes → DEVICE_LOGIN_UNAVAILABLE with --token fix', async () => {
    b.fake.state.deviceRoutes = false;
    const r = await cli(['login', '--no-open', '--json'], envFor());
    assert.equal(r.code, 3);
    assert.equal(r.json.error.code, 'DEVICE_LOGIN_UNAVAILABLE');
    assert.match(r.json.error.fix, /--token/);
  });

  test('unreachable backend → NETWORK_ERROR exit 3', async () => {
    const r = await cli(['login', '--json'], { ITERX_HOME: tmpHome(), ITERX_API_BASE: 'http://127.0.0.1:1' });
    assert.equal(r.code, 3);
    assert.equal(r.json.error.code, 'NETWORK_ERROR');
  });

  test('--no-open skips the browser and prints 「在任意设备的浏览器打开 <url> 完成登录」', async () => {
    const r = await cli(['login', '--no-open', '--wait', '--json'], envFor());
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(r.opened, []);
    assert.equal(r.json.data.browserOpened, false);
    assert.equal(r.json.data.browser.reason, 'NO_OPEN_FLAG');
    assert.match(r.err, /在任意设备的浏览器打开 https:\/\/iterx\.test\/device\?user_code=BCDF-GHJK 完成登录/);
    assert.match(r.err, /BCDF-GHJK/);
    const both = await cli(['login', '--open', '--no-open', '--json'], envFor());
    assert.equal(both.code, 2);
    const waits = await cli(['login', '--wait', '--no-wait', '--json'], envFor());
    assert.equal(waits.code, 2);
  });

  for (const [name, extra, reason] of [
    ['CI', { CI: 'true' }, 'CI'],
    ['SSH', { SSH_CONNECTION: '10.0.0.2 51000 10.0.0.1 22' }, 'SSH'],
    ['ITERX_NO_BROWSER', { ITERX_NO_BROWSER: '1' }, 'ITERX_NO_BROWSER'],
  ]) {
    test(`${name} → no browser, link printed for any device`, async () => {
      const r = await cli(['login', '--no-wait', '--json'], { ...envFor(), ...extra });
      assert.equal(r.code, 0, r.out + r.err);
      assert.deepEqual(r.opened, []);
      assert.equal(r.json.data.browser.reason, reason);
      assert.match(r.json.data.hint, /在任意设备的浏览器打开 https:\/\/iterx\.test\/device\?user_code=BCDF-GHJK 完成登录/);
      assert.equal(r.json.data.verificationUriComplete, 'https://iterx.test/device?user_code=BCDF-GHJK');
    });
  }

  test('--open forces the opener even when headless; a failing opener only degrades to the printed link', async () => {
    const forced = await cli(['login', '--no-wait', '--open', '--json'], { ...envFor(), CI: '1' });
    assert.deepEqual(forced.opened, ['https://iterx.test/device?user_code=BCDF-GHJK']);
    assert.equal(forced.json.data.browserOpened, true);
    const broken = await cli(['login', '--no-wait', '--json'], envFor(), { openBrowser: () => { throw new Error('boom'); } });
    assert.equal(broken.code, 0, broken.out + broken.err);
    assert.equal(broken.json.data.browser.reason, 'OPEN_FAILED');
    assert.match(broken.json.data.hint, /在任意设备的浏览器打开/);
  });

  test('browserSkipReason: env detection', () => {
    assert.equal(browserSkipReason({}, 'darwin'), null);
    assert.equal(browserSkipReason({}, 'win32'), null);
    assert.equal(browserSkipReason({}, 'linux'), 'NO_DISPLAY');
    assert.equal(browserSkipReason({ DISPLAY: ':0' }, 'linux'), null);
    assert.equal(browserSkipReason({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), null);
    assert.equal(browserSkipReason({ CI: 'true' }, 'darwin'), 'CI');
    assert.equal(browserSkipReason({ CI: 'false' }, 'darwin'), null);
    assert.equal(browserSkipReason({ CI: '0' }, 'darwin'), null);
    assert.equal(browserSkipReason({ SSH_CONNECTION: 'a b c d' }, 'darwin'), 'SSH');
    assert.equal(browserSkipReason({ SSH_TTY: '/dev/pts/1', DISPLAY: ':0' }, 'linux'), 'SSH');
    assert.equal(browserSkipReason({ ITERX_NO_BROWSER: '1' }, 'darwin'), 'ITERX_NO_BROWSER');
  });

  test('safeBrowserUrl only allows http(s); openBrowser spawns detached without a shell and reports the real spawn result', async () => {
    assert.equal(safeBrowserUrl('https://iterxmaker.com/#/device?user_code=AB-CD'), 'https://iterxmaker.com/#/device?user_code=AB-CD');
    assert.equal(safeBrowserUrl('file:///etc/passwd'), null);
    assert.equal(safeBrowserUrl('iterx://device'), null);
    assert.equal(safeBrowserUrl('not a url'), null);
    const url = 'https://x.test/device?user_code=A&b=1';
    for (const [platform, cmd, args] of [
      ['darwin', 'open', [url]],
      ['linux', 'xdg-open', [url]],
      ['win32', 'rundll32', ['url.dll,FileProtocolHandler', url]],
    ]) {
      const calls = [];
      const spawnFn = (c, a, o) => {
        const call = { c, a, o }; calls.push(call);
        const child = Object.assign(new EventEmitter(), { unref() { call.unref = true; } });
        setImmediate(() => child.emit('spawn'));
        return child;
      };
      assert.equal(await openBrowser(url, {}, { platform, spawnFn }), true);
      assert.equal(calls[0].c, cmd);
      assert.deepEqual(calls[0].a, args, 'url passed as one argv element');
      assert.equal(calls[0].o.detached, true);
      assert.equal(calls[0].o.shell, false);
      assert.equal(calls[0].unref, true);
    }
    assert.equal(await openBrowser(url, {}, { platform: 'linux', spawnFn: () => { throw new Error('EACCES'); } }), false);
    // ENOENT 是异步 'error' 事件：以前被吞掉、恒返回 true
    const asyncFail = () => { const c = Object.assign(new EventEmitter(), { unref() {} }); setImmediate(() => c.emit('error', Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }))); return c; };
    assert.equal(await openBrowser(url, {}, { platform: 'linux', spawnFn: asyncFail }), false);
    assert.equal(await openBrowser(url, { ITERX_BROWSER: '/nonexistent/iterx-browser' }), false, 'real spawn ENOENT → false');
    let spawned = false;
    assert.equal(await openBrowser('file:///etc/passwd', {}, { spawnFn: () => { spawned = true; } }), false);
    assert.equal(spawned, false, 'non-http(s) is never spawned');
  });

  test('ITERX_BROWSER override launches the given command with the link', { skip: process.platform === 'win32' }, async () => {
    const home = tmpHome();
    const mark = join(home, 'opened.txt');
    const opener = join(home, 'open.sh');
    writeFileSync(opener, `#!/bin/sh\necho "$1" > "${mark}"\n`);
    chmodSync(opener, 0o755);
    // 用真实 openBrowser（不注入），命令被 ITERX_BROWSER 换成脚本。
    const r = await cli(['login', '--no-wait', '--json'], { ...envFor(home), ITERX_BROWSER: opener }, { openBrowser: undefined });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.data.browserOpened, true);
    // The opener is detached; under load it can take seconds to start, and the
    // shell creates the file before writing it, so wait for non-empty content.
    for (let i = 0; i < 500 && !(existsSync(mark) && readFileSync(mark, 'utf8').trim()); i++) await new Promise((res) => setTimeout(res, 20));
    assert.equal(readFileSync(mark, 'utf8').trim(), 'https://iterx.test/device?user_code=BCDF-GHJK');
  });
});

describe('iterx login (interactive: device code is the only login)', () => {
  const b = useBackend();
  const envFor = (home = tmpHome()) => ({ ITERX_HOME: home, ITERX_API_BASE: b.base, ...GUI });
  const pendingFile = (env) => join(env.ITERX_HOME, 'device-login.json');

  test('human `iterx login` (TTY): opens verification_uri_complete via the injected opener, prints link + code, approval prints the user', async () => {
    b.fake.state.script = ['pending', 'approve'];
    const env = envFor();
    const r = await cli(['login'], env, { tty: true });
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(r.opened, [COMPLETE], 'the complete URL (code prefilled) is opened, nothing else');
    assert.match(r.err, new RegExp(`已在浏览器打开 IterxAI 登录页：${COMPLETE.replace(/[?.]/g, '\\$&')}`));
    assert.match(r.err, /核对验证码 BCDF-GHJK 后点「授权 iterx CLI」/);
    assert.match(r.err, /浏览器没打开？在任意设备的浏览器打开 https:\/\/iterx\.test\/device\?user_code=BCDF-GHJK 完成登录/);
    assert.match(r.err, /Ctrl\+C stops waiting; resume with: iterx login --continue/);
    assert.match(r.out, /已登录 IterxAI：maker@example\.com/);
    assert.match(r.out, /logged in as maker@example\.com @ http:\/\/127\.0\.0\.1:\d+/);
    assert.equal(JSON.parse(readFileSync(join(env.ITERX_HOME, 'credentials.json'), 'utf8')).loginMethod, 'device');
    assert.equal(existsSync(pendingFile(env)), false);
    assert.ok(b.fake.state.hits.every((h) => !h.includes('/auth/token')), 'no authorization-code exchange');
    assert.ok(existsSync(join(env.ITERX_HOME, 'auth-check.json')), 'records a successful login check');
  });

  test('--wait --json: device flow with the browser opened; data carries loginMethod device + browser', async () => {
    const r = await cli(['login', '--wait', '--json'], envFor());
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(r.opened, [COMPLETE]);
    assert.equal(r.json.data.loginMethod, 'device');
    assert.equal(r.json.data.browserOpened, true);
    assert.equal(r.json.data.browser.url, COMPLETE);
    assert.equal(r.json.data.userCode, 'BCDF-GHJK');
  });

  test('no browser (--no-open / CI / SSH / ITERX_NO_BROWSER / opener fails) → still the device flow, link + code printed, nothing opened', async () => {
    for (const [argv, extra, reason, opener] of [
      [['--no-open'], {}, 'NO_OPEN_FLAG'],
      [[], { CI: 'true' }, 'CI'],
      [[], { SSH_TTY: '/dev/pts/1' }, 'SSH'],
      [[], { ITERX_NO_BROWSER: '1' }, 'ITERX_NO_BROWSER'],
      [[], {}, 'OPEN_FAILED', () => { throw new Error('no browser'); }],
    ]) {
      const r = await cli(['login', ...argv], { ...envFor(), ...extra }, { tty: true, ...(opener ? { openBrowser: opener } : {}) });
      assert.equal(r.code, 0, `${reason}: ${r.out}${r.err}`);
      if (!opener) assert.deepEqual(r.opened, [], reason);
      assert.match(r.err, /在任意设备的浏览器打开 https:\/\/iterx\.test\/device\?user_code=BCDF-GHJK 完成登录/, reason);
      assert.match(r.err, /验证码：BCDF-GHJK（或打开 https:\/\/iterx\.test\/device 手动输入）/, reason);
      assert.match(r.err, /（未自动打开浏览器：/, reason);
      assert.match(r.out, /已登录 IterxAI：/, reason);
    }
  });

  test('the real opener failing with ENOENT only degrades to the printed link', { skip: process.platform === 'win32' }, async () => {
    const r = await cli(['login', '--wait', '--json'], { ...envFor(), ITERX_BROWSER: '/nonexistent/iterx-browser' }, { openBrowser: undefined });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.data.loginMethod, 'device');
    assert.equal(r.json.data.browser.reason, 'OPEN_FAILED');
    assert.match(r.err, /启动浏览器失败/);
  });

  test('agent flow: `iterx login --json` (or non-TTY stdout) returns loginUrl + deviceCode + next at once instead of blocking', async () => {
    for (const [argv, tty] of [[['login', '--json'], true], [['login'], false]]) {
      const codesBefore = b.fake.state.codes;
      const t0 = Date.now();
      const r = await cli(argv, envFor(), { tty });
      assert.equal(r.code, 0, r.out + r.err);
      assert.ok(Date.now() - t0 < 5000, 'did not wait');
      assert.equal(b.fake.state.codes, codesBefore + 1, 'a device code was issued');
      assert.equal(b.fake.state.polls, 0, 'nothing polled');
      assert.deepEqual(r.opened, [COMPLETE]);
      if (r.json) {
        assert.equal(r.json.data.pending, true);
        assert.equal(r.json.data.loginUrl, COMPLETE);
        assert.match(r.json.data.next, /^iterx login --poll dev-\d+$/);
      } else assert.match(r.out, /After approving, run: iterx login --poll dev-\d+/);
    }
  });

  test('denied / expired in human mode: clear message telling the user to run `iterx login` again', async () => {
    for (const [step, code] of [['denied', 'ACCESS_DENIED'], ['expired', 'EXPIRED_TOKEN']]) {
      b.fake.state.script = [step];
      b.fake.state.polls = 0;
      const env = envFor();
      const r = await cli(['login', '--no-open'], env, { tty: true });
      assert.equal(r.code, 1, r.out + r.err);
      assert.match(r.err, new RegExp(`error ${code}: .*run \`iterx login\` again`));
      assert.match(r.err, /fix: iterx login/);
      assert.equal(existsSync(pendingFile(env)), false, 'a dead code is not kept');
    }
  });

  test('timeout in human mode: the code is kept, the message names --continue and the expiry', async () => {
    b.fake.state.script = ['pending'];
    const env = envFor();
    const r = await cli(['login', '--no-open', '--timeout', '0.2'], env, { tty: true });
    assert.equal(r.code, 1, r.out + r.err);
    const { expiresAt } = JSON.parse(readFileSync(pendingFile(env), 'utf8'));
    assert.ok(r.err.includes(`error LOGIN_TIMEOUT: stopped waiting before the code was approved; the pending code is kept: resume with \`iterx login --continue\` until ${expiresAt}; if it has expired, run \`iterx login\` again`), r.err);
    assert.match(r.err, /fix: iterx login --continue/);
  });

  test('interrupt (ctx.signal) while waiting → LOGIN_INTERRUPTED exit 130 promptly, code kept; --continue finishes the same code', async () => {
    b.fake.state.script = ['pending'];
    const env = envFor();
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort('SIGINT'), 300);
    const r = await cli(['login', '--no-open', '--wait', '--json'], env, { signal: ac.signal });
    assert.ok(Date.now() - t0 < 950, `stopped within the 1 s poll interval (${Date.now() - t0} ms)`);
    assert.equal(r.code, 130, r.out + r.err);
    assert.equal(r.json.error.code, 'LOGIN_INTERRUPTED');
    assert.equal(r.json.error.fix, 'iterx login --continue');
    assert.match(r.json.error.message, /interrupted by SIGINT .*resume with `iterx login --continue` until \d{4}-.*; if it has expired, run `iterx login` again/);
    assert.equal(r.json.data.signal, 'SIGINT');
    const kept = JSON.parse(readFileSync(pendingFile(env), 'utf8'));
    assert.equal(kept.deviceCode, r.json.data.deviceCode);
    assert.equal(r.json.data.expiresAt, kept.expiresAt);

    const term = new AbortController();
    term.abort('SIGTERM');
    const t = await cli(['login', '--continue', '--json'], env, { signal: term.signal });
    assert.equal(t.code, 143, 'SIGTERM → 128 + 15');
    assert.ok(existsSync(pendingFile(env)));

    b.fake.state.script = ['approve'];
    const codesBefore = b.fake.state.codes;
    const done = await cli(['login', '--continue'], env, { tty: true });
    assert.equal(done.code, 0, done.out + done.err);
    assert.match(done.out, /已登录 IterxAI：maker@example\.com/);
    assert.equal(b.fake.state.codes, codesBefore, 'no new code: the same pending code was resumed');
    assert.equal(b.fake.state.polledCodes.at(-1), kept.deviceCode);
    assert.equal(existsSync(pendingFile(env)), false);
  });

  for (const [sig, exit] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    test(`real process: ${sig} while waiting exits ${exit} promptly, prints the --continue hint and keeps device-login.json`, { skip: process.platform === 'win32' }, async () => {
      b.fake.state.script = ['pending'];
      const home = tmpHome();
      const env = { PATH: process.env.PATH, HOME: home, ITERX_HOME: home, ITERX_API_BASE: b.base, ITERX_NO_PROXY_REEXEC: '1' };
      const child = spawn(process.execPath, [BIN, 'login', '--no-open', '--wait'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      const exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
      for (let i = 0; i < 500 && !(err.includes('resume with: iterx login --continue') && b.fake.state.polls > 0); i++) await new Promise((r) => setTimeout(r, 20));
      assert.match(err, /resume with: iterx login --continue/);
      const t0 = Date.now();
      child.kill(sig);
      const { code, signal } = await exited;
      assert.ok(Date.now() - t0 < 3000, `exited within 3 s (${Date.now() - t0} ms)`);
      assert.equal(signal, null, 'handled the signal and exited with a code');
      assert.equal(code, exit, err);
      const { expiresAt } = JSON.parse(readFileSync(join(home, 'device-login.json'), 'utf8'));
      assert.ok(err.includes(`error LOGIN_INTERRUPTED: interrupted by ${sig} before the code was approved; the pending code is kept: resume with \`iterx login --continue\` until ${expiresAt}`), err);
      assert.match(err, /fix: iterx login --continue/);
    });
  }

  test('--desktop was removed → USAGE (exit 2), no flow started', async () => {
    const codesBefore = b.fake.state.codes;
    const r = await cli(['login', '--desktop', '--json'], envFor());
    assert.equal(r.code, 2, r.out + r.err);
    assert.equal(r.json.error.code, 'USAGE');
    assert.match(r.json.error.message, /--desktop was removed/);
    assert.deepEqual(r.opened, []);
    assert.equal(b.fake.state.codes, codesBefore);
  });
});

describe('iterx logout', () => {
  const b = useBackend();
  const b2 = useBackend();
  const envFor = (home = tmpHome()) => ({ ITERX_HOME: home, ITERX_API_BASE: b.base });

  test('revokes the current CLI session (DELETE /cli/sessions/:id), then deletes local credentials', async () => {
    const env = envFor();
    await cli(['login', '--wait', '--json'], env);
    const [token, id] = [...b.fake.state.sessions].slice(-1)[0];
    const lo = await cli(['logout', '--json'], env);
    assert.equal(lo.code, 0, lo.out + lo.err);
    assert.equal(lo.json.data.revoked, true);
    assert.equal(lo.json.data.via, 'cli-session');
    assert.equal(lo.json.data.sessionId, id);
    assert.equal(lo.json.data.removed, true);
    assert.ok(b.fake.state.revoked.includes(token));
    assert.equal(existsSync(join(env.ITERX_HOME, 'credentials.json')), false);
    assert.equal(existsSync(join(env.ITERX_HOME, 'auth-check.json')), false, 'logout clears the login check cache');
    const w = await cli(['whoami', '--json'], env);
    assert.equal(w.json.data.loggedIn, false);
    assert.equal(w.json.warnings[0].code, 'LOGIN_REQUIRED');
    const blocked = await cli(['rules', '--json'], env);
    assert.equal(blocked.code, 3);
    assert.equal(blocked.json.error.code, 'LOGIN_REQUIRED');
  });

  test('older backend without /cli/sessions → falls back to POST /auth/logout; --local skips the server', async () => {
    const env = envFor();
    await cli(['login', '--wait', '--json'], env);
    const [token] = [...b.fake.state.sessions].slice(-1)[0];
    b.fake.state.sessionRoutes = false;
    const lo = await cli(['login', '--logout', '--json'], env);
    assert.equal(lo.json.data.revoked, true);
    assert.equal(lo.json.data.via, 'auth-logout');
    assert.ok(b.fake.state.revoked.includes(token));

    await cli(['login', '--wait', '--json'], env);
    const local = await cli(['logout', '--local', '--json'], env);
    assert.equal(local.json.data.revoked, false);
    assert.equal(local.json.data.removed, true);
  });

  test('ITERX_API_BASE pointing elsewhere: whoami/logout never send the stored token there; logout revokes at the issuing backend', async () => {
    const env = envFor();
    await cli(['login', '--wait', '--json'], env);
    const [token] = [...b.fake.state.sessions].slice(-1)[0];
    const other = { ...env, ITERX_API_BASE: b2.base };
    const w = await cli(['whoami', '--json'], other);
    assert.equal(w.json.data.loggedIn, false);
    assert.equal(w.json.data.reason, 'other_backend');
    assert.equal(w.json.data.storedApiBase, b.base);
    const lo = await cli(['logout', '--json'], other);
    assert.equal(lo.code, 0, lo.out + lo.err);
    assert.equal(lo.json.data.revoked, true);
    assert.ok(b.fake.state.revoked.includes(token), 'revoked at the backend that issued it');
    assert.deepEqual(b2.fake.state.bearers, [], 'the other backend never saw the token');
  });

  test('logged out already → ok, nothing to remove', async () => {
    const r = await cli(['logout', '--json'], envFor());
    assert.equal(r.code, 0);
    assert.equal(r.json.data.removed, false);
  });
});

describe('iterx login --token / whoami', () => {
  const b = useBackend();

  test('--token --verify falls back to /api/v1/auth/me for legacy tokens', async () => {
    const env = { ITERX_HOME: tmpHome(), ITERX_API_BASE: b.base };
    const r = await cli(['login', '--token', 'legacy-jwt-123456', '--verify', '--json'], env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.data.user.id, 'u-legacy');
    const w = await cli(['whoami', '--json'], env);
    assert.equal(w.json.data.user.email, 'legacy@example.com');
    assert.equal(w.json.data.loginMethod, 'token');
  });

  test('--token with an empty value is a usage error; bad token is rejected', async () => {
    const env = { ITERX_HOME: tmpHome(), ITERX_API_BASE: b.base };
    const empty = await cli(['login', '--token', '', '--json'], env);
    assert.equal(empty.code, 2);
    const bad = await cli(['login', '--token', 'nope', '--verify', '--json'], env);
    assert.equal(bad.json.error.code, 'TOKEN_INVALID');
    assert.equal(existsSync(join(env.ITERX_HOME, 'credentials.json')), false);
  });

  test('ITERX_TOKEN set → `iterx login` stores it without starting a device flow', async () => {
    const env = { ITERX_HOME: tmpHome(), ITERX_API_BASE: b.base, ITERX_TOKEN: 'envtok-abcdef' };
    const before = b.fake.state.codes;
    const r = await cli(['login', '--json'], env);
    assert.equal(r.code, 0);
    assert.equal(b.fake.state.codes, before);
  });

  test('whoami without credentials → ok + LOGIN_REQUIRED warning; text says iterx needs an account', async () => {
    const env = { ITERX_HOME: tmpHome(), ITERX_API_BASE: b.base };
    const r = await cli(['whoami', '--json'], env);
    assert.equal(r.code, 0);
    assert.equal(r.json.status, 'warn');
    assert.equal(r.json.data.loggedIn, false);
    assert.equal(r.json.data.reason, 'not_logged_in');
    assert.equal(r.json.data.next, 'iterx login');
    assert.equal(r.json.warnings[0].code, 'LOGIN_REQUIRED');
    assert.equal(r.json.warnings[0].fix, 'iterx login');
    const t = await cli(['whoami'], env);
    assert.equal(t.code, 0);
    assert.equal(t.out.trim(), NOT_LOGGED_IN_SUMMARY);
    assert.match(NOT_LOGGED_IN_SUMMARY, /requires an IterxAI account/);
  });

  test('whoami with an expired or rejected session → loggedIn:false + LOGIN_REQUIRED; rejection is cached as revoked', async () => {
    const home = tmpHome();
    writeFileSync(join(home, 'credentials.json'), JSON.stringify({ token: 'cli-old-abcdef', expiresAt: '2000-01-01T00:00:00.000Z' }));
    const exp = await cli(['whoami', '--json'], { ITERX_HOME: home, ITERX_API_BASE: b.base });
    assert.equal(exp.code, 0);
    assert.equal(exp.json.data.loggedIn, false);
    assert.equal(exp.json.data.reason, 'expired');
    assert.equal(exp.json.warnings[0].code, 'LOGIN_REQUIRED');
    const env = { ITERX_HOME: tmpHome(), ITERX_API_BASE: b.base, ITERX_TOKEN: 'revoked-abcdef' };
    const rej = await cli(['whoami', '--json'], env);
    assert.equal(rej.code, 0);
    assert.equal(rej.json.data.loggedIn, false);
    assert.equal(rej.json.data.reason, 'revoked');
    assert.equal(rej.json.data.tokenRejected, true);
    assert.equal(readAuthCheckFor(env).revoked, true);
    const blocked = await cli(['status', '--json'], env);
    assert.equal(blocked.json.error.code, 'LOGIN_REQUIRED');
    assert.equal(blocked.json.data.reason, 'revoked');
  });

  test('whoami online success refreshes the login check cache (token hash only)', async () => {
    const env = { ITERX_HOME: tmpHome(), ITERX_API_BASE: b.base };
    await cli(['login', '--token', 'legacy-jwt-123456', '--json'], env);
    assert.equal(existsSync(join(env.ITERX_HOME, 'auth-check.json')), false, 'unverified --token does not count as a check');
    const w = await cli(['whoami', '--json'], env);
    assert.equal(w.json.data.verified, true);
    const raw = readFileSync(join(env.ITERX_HOME, 'auth-check.json'), 'utf8');
    assert.equal(raw.includes('legacy-jwt-123456'), false, 'the token itself is never cached');
    assert.equal(readAuthCheckFor(env).user.id, 'u-legacy');
    if (process.platform !== 'win32') assert.equal(statSync(join(env.ITERX_HOME, 'auth-check.json')).mode & 0o777, 0o600);
  });
});

describe('device-login.json: conditional updates under its lock', () => {
  const pending = (deviceCode) => ({ deviceCode, userCode: deviceCode.toUpperCase(), verificationUri: 'https://iterx.ai/device', interval: 5, expiresAt: new Date(Date.now() + 600_000).toISOString(), apiBase: 'http://127.0.0.1:1' });

  test('an older flow finishing (clear) or slowing down (interval update) never removes or overwrites a newer code', () => {
    const env = { ITERX_HOME: mkdtempSync(join(tmpdir(), 'iterx-devlogin-')) };
    writeDeviceLogin(pending('old'), env);
    // 另一个 iterx login 申请了新码 → 旧流程随后成功/失败（清自己的码）、或收到 slow_down（记新间隔）：都不得动新码。
    writeDeviceLogin(pending('new'), env);
    clearDeviceLogin(env, 'old');
    assert.equal(readDeviceLogin(env)?.deviceCode, 'new');
    assert.equal(updateDeviceLoginIf('old', { ...pending('old'), interval: 10 }, env), false);
    assert.equal(readDeviceLogin(env)?.deviceCode, 'new');
    assert.equal(updateDeviceLoginIf('new', { ...pending('new'), interval: 10 }, env), true);
    assert.equal(readDeviceLogin(env)?.interval, 10);
    clearDeviceLogin(env, 'new');
    assert.equal(readDeviceLogin(env), null);
    assert.deepEqual(readdirSync(env.ITERX_HOME), [], 'file and lock gone');
  });
});

describe('no AI scaffolding: iterx is a tool for AI agents, not an AI', () => {
  test('`iterx ai` and `parts import` do not exist; help never mentions an AI quota', async () => {
    const env = gateLoggedIn({ ITERX_API_BASE: 'http://127.0.0.1:1', ITERX_NO_BRIDGE: '1' });
    const ai = await cli(['ai', 'status', '--json'], env);
    assert.equal(ai.code, 2);
    assert.equal(ai.json.error.code, 'UNKNOWN_COMMAND');
    const imp = await cli(['parts', 'import', 'ds.pdf', '--json'], env);
    assert.equal(imp.code, 2);
    assert.match(imp.json.error.message, /unknown subcommand: parts import/);
    for (const argv of [['help'], ['login', '--help'], ['parts', '--help']]) {
      const h = await cli(argv, env);
      assert.doesNotMatch(h.out, /uses your (IterxAI )?AI quota|IterxAI AI quota|AI 额度|cloud AI|parts import/i, argv.join(' '));
    }
    assert.match((await cli(['login', '--help'], env)).out, /no AI features of its own, never calls an LLM/);
  });
});
