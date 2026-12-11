/**
 * test/ping：每日心跳（core/ping.mjs dailyPing + 分发器 src/cli.mjs）。全部用临时 ITERX_HOME 与本机假后端（127.0.0.1 随机端口），绝不碰真实 ~/.iterx 或 api.iterx.ai。
 * 锁住：带 Bearer 与 iterx-cli/<版本> UA 发 GET /api/v2/cli/ping；成功后 24 h 内不再发、失败后 1 h 内不重试，状态按后端地址分条写 $ITERX_HOME/ping.json；
 * ITERX_NO_PING=1 / ITERX_OFFLINE=1 / 无令牌不发；超时 2 s 内结束、任何失败都不影响命令退出码；后端给的版本更新时非 --json 在 stderr 提示一行，--json 不提示；isNewerVersion 的 semver 判定。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { main } from '../src/cli.mjs';
import { CLI_USER_AGENT, CLI_VERSION } from '../src/core/config.mjs';
import { dailyPing, isNewerVersion, pingStatePath, PING_PATH, PING_INTERVAL_MS, PING_RETRY_MS } from '../src/core/ping.mjs';
import { loggedIn, TEST_TOKEN } from './helpers/auth.mjs';

const HOUR = 3600_000;
const SYS = { HOME: process.env.HOME, PATH: process.env.PATH };

/** 本机假后端：记录请求；handler 决定回什么（hang=true 时永不回复）。 */
async function fakeBackend(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    const r = handler(req);
    if (r.hang) return;
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, requests, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}
const latest = (version) => () => ({ body: { success: true, data: { latest_version: version } } });
/** 已登录、打开心跳的临时环境。 */
const pingEnv = (base, extra = {}) => {
  const { ITERX_NO_PING, ...env } = loggedIn({ ITERX_API_BASE: base });
  return { ...env, ...extra };
};

async function cli(argv, env) {
  let out = '', err = '';
  const io = { stdout: { isTTY: false, write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main(argv, io, { ...SYS, ITERX_NO_BRIDGE: '1', ...env });
  return { code, out, err };
}

describe('dailyPing', () => {
  test('sends bearer + iterx-cli UA, then waits 24 h after success', async () => {
    const be = await fakeBackend(latest('0.12.0'));
    try {
      const env = pingEnv(be.base);
      const now = Date.now();
      assert.deepEqual(await dailyPing({ env, token: TEST_TOKEN, now }), { latestVersion: '0.12.0' });
      assert.equal(be.requests.length, 1);
      assert.equal(be.requests[0].url, PING_PATH);
      assert.equal(be.requests[0].headers.authorization, `Bearer ${TEST_TOKEN}`);
      assert.equal(be.requests[0].headers['user-agent'], CLI_USER_AGENT);
      assert.match(CLI_USER_AGENT, /^iterx-cli\/\d+\.\d+\.\d+/);
      const state = JSON.parse(readFileSync(pingStatePath(env), 'utf8'));
      assert.equal(state[be.base].latestVersion, '0.12.0');
      assert.equal(state[be.base].lastSuccessAt, new Date(now).toISOString());

      assert.equal(await dailyPing({ env, token: TEST_TOKEN, now: now + PING_INTERVAL_MS - 1000 }), null);
      assert.equal(be.requests.length, 1, 'no second ping within 24 h');
      assert.ok(await dailyPing({ env, token: TEST_TOKEN, now: now + PING_INTERVAL_MS + 1000 }));
      assert.equal(be.requests.length, 2);
      // 时钟回拨（上次成功在未来）不算数。
      assert.ok(await dailyPing({ env, token: TEST_TOKEN, now: now - HOUR }));
    } finally { await be.close(); }
  });

  test('failures are silent and retried only after an hour', async () => {
    const be = await fakeBackend(() => ({ status: 500, body: { message: 'boom' } }));
    try {
      const env = pingEnv(be.base);
      const now = Date.now();
      assert.equal(await dailyPing({ env, token: TEST_TOKEN, now }), null);
      assert.equal(JSON.parse(readFileSync(pingStatePath(env), 'utf8'))[be.base].lastAttemptAt, new Date(now).toISOString());
      assert.equal(await dailyPing({ env, token: TEST_TOKEN, now: now + PING_RETRY_MS - 1000 }), null);
      assert.equal(be.requests.length, 1);
      await dailyPing({ env, token: TEST_TOKEN, now: now + PING_RETRY_MS + 1000 });
      assert.equal(be.requests.length, 2);
      // 不可达地址与坏 JSON 同样只是 null。
      assert.equal(await dailyPing({ env: pingEnv('http://127.0.0.1:1'), token: TEST_TOKEN }), null);
      assert.equal(await dailyPing({ env, token: TEST_TOKEN, fetchImpl: async () => new Response('not json'), now: now + 2 * PING_RETRY_MS }), null);
    } finally { await be.close(); }
  });

  test('ITERX_NO_PING, ITERX_OFFLINE and a missing token never send', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls += 1; return Response.json({ data: { latest_version: '9.9.9' } }); };
    for (const extra of [{ ITERX_NO_PING: '1' }, { ITERX_NO_PING: 'true' }, { ITERX_OFFLINE: '1' }]) {
      assert.equal(await dailyPing({ env: pingEnv('http://127.0.0.1:1', extra), token: TEST_TOKEN, fetchImpl }), null);
    }
    assert.equal(await dailyPing({ env: pingEnv('http://127.0.0.1:1'), token: null, fetchImpl }), null);
    assert.equal(calls, 0);
  });

  test('state is per backend address', async () => {
    const a = await fakeBackend(latest('0.12.0'));
    const b = await fakeBackend(latest('0.13.0'));
    try {
      const env = pingEnv(a.base);
      await dailyPing({ env, token: TEST_TOKEN });
      assert.deepEqual(await dailyPing({ env: { ...env, ITERX_API_BASE: b.base }, token: TEST_TOKEN }), { latestVersion: '0.13.0' });
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(pingStatePath(env), 'utf8'))).sort(), [a.base, b.base].sort());
    } finally { await a.close(); await b.close(); }
  });

  test('isNewerVersion', () => {
    assert.equal(isNewerVersion('0.12.0', '0.11.0'), true);
    assert.equal(isNewerVersion('0.11.10', '0.11.9'), true);
    assert.equal(isNewerVersion('1.0.0', '0.99.99'), true);
    assert.equal(isNewerVersion('0.11.0', '0.11.0'), false);
    assert.equal(isNewerVersion('0.10.0', '0.11.0'), false);
    assert.equal(isNewerVersion('0.11.0', '0.11.0-beta.1'), true);
    assert.equal(isNewerVersion('0.12.0-beta.1', '0.11.0'), true);
    assert.equal(isNewerVersion(null, '0.11.0'), false);
    assert.equal(isNewerVersion('latest', '0.11.0'), false);
  });
});

describe('dispatcher ping', () => {
  test('logged-in command pings once a day and prints one update line on stderr', async () => {
    const be = await fakeBackend(latest('99.0.0'));
    try {
      const env = pingEnv(be.base);
      const first = await cli(['rules'], env);
      assert.equal(first.code, 0, first.err);
      assert.equal(be.requests.filter((r) => r.url === PING_PATH).length, 1);
      const notice = first.err.split('\n').filter((line) => line.includes('有新版本'));
      assert.equal(notice.length, 1);
      assert.match(notice[0], new RegExp(`99\\.0\\.0.*${CLI_VERSION.replace(/\./g, '\\.')}`));

      const second = await cli(['rules'], env);
      assert.equal(be.requests.filter((r) => r.url === PING_PATH).length, 1, 'second run the same day does not ping');
      assert.doesNotMatch(second.err, /有新版本/, 'the notice is tied to the daily ping, not repeated every command');
    } finally { await be.close(); }
  });

  test('--json never prints the notice and stdout stays one JSON envelope', async () => {
    const be = await fakeBackend(latest('99.0.0'));
    try {
      const r = await cli(['rules', '--json'], pingEnv(be.base));
      assert.equal(r.code, 0, r.err);
      assert.equal(be.requests.length, 1);
      assert.doesNotMatch(r.err, /有新版本/);
      assert.doesNotThrow(() => JSON.parse(r.out.trim()));
    } finally { await be.close(); }
  });

  test('no notice when already up to date; ITERX_NO_PING=1 sends nothing', async () => {
    const be = await fakeBackend(latest(CLI_VERSION));
    try {
      const r = await cli(['rules'], pingEnv(be.base));
      assert.equal(be.requests.length, 1);
      assert.doesNotMatch(r.err, /有新版本/);
      const off = await cli(['rules'], pingEnv(be.base, { ITERX_NO_PING: '1' }));
      assert.equal(off.code, 0);
      assert.equal(be.requests.length, 1);
    } finally { await be.close(); }
  });

  test('a hanging backend never blocks the command beyond the 2 s timeout', async () => {
    const be = await fakeBackend(() => ({ hang: true }));
    try {
      const started = Date.now();
      const r = await cli(['rules'], pingEnv(be.base));
      assert.equal(r.code, 0, r.err);
      assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`);
      assert.doesNotMatch(r.err, /有新版本/);
    } finally { await be.close(); }
  });

});
