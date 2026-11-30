/**
 * [INPUT]: 依赖 node:test、bridge/runtime 的 ensureRuntime/runtimeProjectUrl/runtimeStatus/stopRuntime、CLI 测试入口与假运行时目录。
 * [OUTPUT]: 验证运行时的启动握手、令牌只经标准输入、工作目录不锁版本目录、不在项目里时打开工作台首页、按登录/后端复用或重启、阶段地址、停止，以及 preview 在桌面端未开时走运行时。
 * [POS]: test 的运行时回归；用协议 2 的假运行时替代 @iterx/runtime（握手带 iterb 身份），不联网、不安装 npm 包；
 *        覆盖 iterb 目录规则：随包 iterb 与 CLI 同一实现时共用 ITERB_HOME，不同时用 runtime/iterb-<摘要> 并给警告。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, existsSync, realpathSync, mkdirSync, chmodSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
/* Windows 句柄释放滞后（杀毒扫描新文件）：异步 rm 才有 EBUSY 退避重试（Node 22 的 rmSync 是 C++ 实现，忽略 maxRetries） */
const rmRetry = (d) => rm(d, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureRuntime,
  resolveRuntime,
  runtimeHomeUrl,
  runtimeProjectUrl,
  runtimeStatus,
  stopRuntime,
  connectionPath,
  assertLoopbackOrigin,
  readRuntimeConnection,
  validateRuntimeVersion,
  validateRuntimePackage,
} from '../src/bridge/runtime.mjs';
import { openWorkspaceProject } from '../src/bridge/workspace.mjs';
import { main } from '../src/cli.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { makeFakeRuntime } from './helpers/fake-runtime.mjs';
import { startFakeBridge } from './helpers/fake-bridge.mjs';

const API = 'https://api.example.test';
const digest = (t) => createHash('sha256').update(t).digest('hex').slice(0, 16);

async function setup(version, opts = {}) {
  const rt = await makeFakeRuntime({ version, ...opts });
  const home = mkdtempSync(join(tmpdir(), 'iterx-runtime-home-'));
  const env = { ITERX_HOME: home, ITERX_RUNTIME_DIR: rt.dir };
  return {
    rt, home, env,
    async cleanup() {
      await stopRuntime(env);
      rt.cleanup();
      await rmRetry(home);
    },
  };
}

test('runtime: starts with the token on stdin only, reuses while login and backend match, restarts when they change', async () => {
  const s = await setup('1.2.3');
  try {
    const first = await ensureRuntime(s.env, { apiBase: API, token: 'secret-a' });
    assert.equal(first.reused, false);
    assert.equal(first.version, '1.2.3');
    assert.match(first.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const [start] = s.rt.starts(s.home);
    assert.deepEqual(start.argv, ['--home', s.home, '--api-base', API]);
    assert.ok(!JSON.stringify(start.argv).includes('secret-a'), 'token must not appear on the command line');
    assert.equal(start.sessionDigest, digest('secret-a'));
    // 工作目录不能是版本目录：Windows 锁住进程工作目录，升级时旧版本删不掉。
    assert.equal(realpathSync(start.cwd), realpathSync(join(s.home, 'app')));
    // 随包 iterb 与 CLI 同一实现：共用 CLI 的 ITERB_HOME，没有警告
    assert.equal(start.iterbHome, join(s.home, 'runtime', 'iterb'));
    assert.deepEqual([first.iterb.shared, first.iterb.home, first.warnings], [true, join(s.home, 'runtime', 'iterb'), []]);
    assert.equal(first.iterb.runtimeDigest, first.iterb.cliDigest);

    const again = await ensureRuntime(s.env, { apiBase: API, token: 'secret-a' });
    assert.equal(again.reused, true);
    assert.equal(again.origin, first.origin);

    const relogin = await ensureRuntime(s.env, { apiBase: API, token: 'secret-b' });
    assert.equal(relogin.reused, false);
    const otherBackend = await ensureRuntime(s.env, { apiBase: 'https://dev.example.test', token: 'secret-b' });
    assert.equal(otherBackend.reused, false);
    const starts = s.rt.starts(s.home);
    assert.equal(starts.length, 3);
    assert.equal(new Set(starts.map((x) => x.pid)).size, 3, 'each restart is a fresh process');

    const status = await runtimeStatus(s.env);
    assert.equal(status.running, true);
    assert.equal(status.apiBaseUrl, 'https://dev.example.test');
  } finally { await s.cleanup(); }
});

test('runtime: stage URL comes from the runtime, unknown stage is a typed error, stop clears the connection file', async () => {
  const s = await setup('1.2.3');
  try {
    const conn = await ensureRuntime(s.env, { apiBase: API, token: null });
    const url = await runtimeProjectUrl(conn, '/p/blink', 'code');
    assert.equal(url, `${conn.origin}/?iterxWebHost=w#/stage/code?path=%2Fp%2Fblink`);
    await assert.rejects(runtimeProjectUrl(conn, '/p/blink', 'nope'), { code: 'RUNTIME_STAGE_UNKNOWN' });
    assert.equal(await stopRuntime(s.env), true);
    assert.equal(existsSync(connectionPath(s.env)), false);
    assert.deepEqual(await runtimeStatus(s.env), { running: false });
    assert.equal(await stopRuntime(s.env), false);
  } finally { await s.cleanup(); }
});

test('runtime: iterb implementations that differ get separate ITERB_HOME directories, with a warning that says why', async () => {
  const s = await setup('1.2.3', { iterbDigest: 'c'.repeat(64) });
  try {
    const first = await ensureRuntime(s.env, { apiBase: API, token: null });
    const separate = join(s.home, 'runtime', `iterb-${'c'.repeat(12)}`);
    assert.equal(s.rt.starts(s.home)[0].iterbHome, separate);
    assert.deepEqual([first.iterb.shared, first.iterb.home, first.iterb.runtimeDigest], [false, separate, 'c'.repeat(64)]);
    assert.equal(first.warnings[0].code, 'RUNTIME_ITERB_SEPARATE_HOME');
    assert.match(first.warnings[0].message, /different implementations do not share toolchain, library and simulator caches/);
    const again = await ensureRuntime(s.env, { apiBase: API, token: null });
    assert.equal(again.reused, true, 'the separate home is the expected one, so the runtime is reused');
    assert.equal(again.warnings[0].code, 'RUNTIME_ITERB_SEPARATE_HOME');
  } finally { await s.cleanup(); }
});

test('runtime: an older protocol (2: verify replies were tool envelopes) asks to upgrade the runtime; a newer protocol asks to upgrade the CLI; a broken dir is typed', async () => {
  const old = await setup('0.9.0', { protocol: 2 });
  try {
    await assert.rejects(ensureRuntime(old.env, { apiBase: API, token: null }), (e) => e.code === 'RUNTIME_PROTOCOL_MISMATCH' && /speaks protocol 2; this CLI needs protocol 3/.test(e.message) && /iterx runtime install/.test(e.fix));
    assert.equal(old.rt.starts(old.home).length, 0, 'an old runtime is refused before it starts');
  } finally { await old.cleanup(); }
  const s = await setup('9.0.0');
  process.env.FAKE_RUNTIME_PROTOCOL = '4';
  try {
    await assert.rejects(ensureRuntime(s.env, { apiBase: API, token: null }), (e) => e.code === 'RUNTIME_PROTOCOL_MISMATCH' && /npm i -g github:iterxlab\/iterx-cli/.test(e.fix));
    assert.equal(existsSync(connectionPath(s.env)), false, 'mismatched runtime is stopped');
  } finally {
    delete process.env.FAKE_RUNTIME_PROTOCOL;
    await s.cleanup();
  }
  const empty = mkdtempSync(join(tmpdir(), 'iterx-empty-runtime-'));
  try {
    await assert.rejects(ensureRuntime({ ITERX_HOME: empty, ITERX_RUNTIME_DIR: empty }, { apiBase: API, token: null }), { code: 'RUNTIME_DIR_INVALID' });
  } finally { await rmRetry(empty); }
});

async function cli(argv, env) {
  let out = '';
  const io = { stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } };
  const code = await main(argv, io, gateEnv(argv, env));
  return { code, json: JSON.parse(out.trim().split('\n').pop()) };
}

test('preview: without a running desktop it serves the project from the IterxAI runtime', async () => {
  const s = await setup('1.2.3');
  const project = mkdtempSync(join(tmpdir(), 'iterx-runtime-project-'));
  writeFileSync(join(project, 'iterx.json'), JSON.stringify({ name: 'blink' }));
  try {
    const r = await cli(['preview', project, '--stage', 'board', '--json'], s.env);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.data.host, 'runtime');
    assert.deepEqual({ ...r.json.data.runtime, iterb: undefined }, { version: '1.2.3', reused: false, iterb: undefined });
    assert.equal(r.json.data.runtime.iterb.shared, true);
    assert.match(r.json.data.url, /^http:\/\/127\.0\.0\.1:\d+\/\?iterxWebHost=w#\/stage\/board\?path=/);
    assert.ok(r.json.data.url.endsWith(encodeURIComponent(realpathSync(project))));

    const again = await cli(['preview', project, '--json'], s.env);
    assert.equal(again.json.data.runtime.reused, true);
    assert.match(again.json.data.url, /#\/stage\/connection\?path=/, 'CLI-032: default --stage sim resolves to #/stage/connection');

    const byConn = await cli(['preview', project, '--stage', 'connection', '--json'], s.env);
    assert.equal(byConn.code, 0, JSON.stringify(byConn.json));
    assert.equal(byConn.json.data.stage, 'connection');
    assert.match(byConn.json.data.url, /#\/stage\/connection\?path=/);

    const status = await cli(['runtime', 'status', '--json'], s.env);
    assert.equal(status.json.data.running, true);
    assert.equal(status.json.data.version, '1.2.3');
    const stopped = await cli(['runtime', 'stop', '--json'], s.env);
    assert.equal(stopped.json.data.stopped, true);
  } finally {
    await s.cleanup();
    await rmRetry(project);
  }
});

test('preview: outside a project it opens the runtime workspace home; an explicit non-project path is still an error', async () => {
  const s = await setup('1.2.3');
  const loose = mkdtempSync(join(tmpdir(), 'iterx-no-project-'));
  try {
    const home = await cli(['preview', '--cwd', loose, '--json'], s.env);
    assert.equal(home.code, 0, JSON.stringify(home.json));
    assert.equal(home.json.data.host, 'runtime');
    assert.equal(home.json.data.path, null);
    assert.match(home.json.data.url, /^http:\/\/127\.0\.0\.1:\d+\/\?iterxWebHost=[0-9a-f]+$/);
    assert.equal(home.json.warnings[0].code, 'NO_PROJECT');

    const explicit = await cli(['preview', loose, '--json'], s.env);
    assert.equal(explicit.json.error.code, 'NOT_A_PROJECT');
    const desktopOnly = await cli(['preview', '--cwd', loose, '--no-launch', '--json'], s.env);
    assert.equal(desktopOnly.json.error.code, 'NOT_A_PROJECT');
  } finally {
    await s.cleanup();
    await rmRetry(loose);
  }
});

test('CLI-059: switching ITERX_RUNTIME_DIR under the same ITERX_HOME stops the old daemon instead of reusing it even when version matches', async () => {
  const rtA = await makeFakeRuntime({ version: '1.2.3' });
  const rtB = await makeFakeRuntime({ version: '1.2.3' });
  const home = mkdtempSync(join(tmpdir(), 'iterx-runtime-switch-'));
  const envA = { ITERX_HOME: home, ITERX_RUNTIME_DIR: rtA.dir };
  const envB = { ITERX_HOME: home, ITERX_RUNTIME_DIR: rtB.dir };
  try {
    const first = await ensureRuntime(envA, { apiBase: API, token: 'secret-a' });
    assert.equal(first.reused, false);
    assert.equal(rtA.starts(home).length, 1);
    const pidA = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(connectionPath(envA), 'utf8'))).pid;

    const sameDir = await ensureRuntime(envA, { apiBase: API, token: 'secret-a' });
    assert.equal(sameDir.reused, true, 'same ITERX_RUNTIME_DIR must still be reused');

    const switched = await ensureRuntime(envB, { apiBase: API, token: 'secret-a' });
    assert.equal(switched.reused, false, 'switching ITERX_RUNTIME_DIR must restart the runtime even if version is identical');
    const starts = rtB.starts(home);
    assert.equal(starts.length, 2, 'second start must come from the new ITERX_RUNTIME_DIR');
    assert.notEqual(starts[1].pid, pidA, 'new daemon pid must differ from old daemon pid');
    assert.equal(realpathSync(starts[1].entry), realpathSync(join(rtB.dir, 'main.mjs')), 'second daemon must run from rtB.dir');
  } finally {
    await stopRuntime(envB);
    rtA.cleanup();
    rtB.cleanup();
    await rmRetry(home);
  }
});

test('runtime security: assertLoopbackOrigin only allows http loopback hosts and blocks token exfiltration', async () => {
  assert.equal(assertLoopbackOrigin('http://127.0.0.1:43210'), 'http://127.0.0.1:43210');
  assert.equal(assertLoopbackOrigin('http://localhost:43210'), 'http://localhost:43210');
  assert.equal(assertLoopbackOrigin('http://[::1]:43210'), 'http://[::1]:43210');

  for (const bad of [
    'https://127.0.0.1:43210',
    'https://localhost:43210',
    'http://evil.example.com:43210',
    'http://127.0.0.1.evil.example:43210',
    'http://0.0.0.0:43210',
    'http://user:pass@127.0.0.1:43210',
    'file:///etc/passwd',
    'not-a-url',
    '',
  ]) {
    assert.throws(() => assertLoopbackOrigin(bad), { code: 'RUNTIME_ORIGIN_INSECURE' }, `must reject ${bad}`);
  }

  assert.throws(() => runtimeHomeUrl({ origin: 'http://evil.example:8080', token: 'secret' }), { code: 'RUNTIME_ORIGIN_INSECURE' });
  await assert.rejects(
    runtimeProjectUrl({ origin: 'http://evil.example:8080', token: 'secret' }, '/p/demo', 'code'),
    { code: 'RUNTIME_ORIGIN_INSECURE' },
  );

  // Tampered runtime.json with non-loopback origin must fail closed before sending x-iterx-web-token
  const home = mkdtempSync(join(tmpdir(), 'iterx-runtime-sec-origin-'));
  try {
    mkdirSync(join(home, 'app'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, 'app', 'runtime.json'),
      JSON.stringify({ pid: process.pid, origin: 'http://evil.example:9999', token: 'secret-token' }),
      { mode: 0o600 },
    );
    await assert.rejects(runtimeStatus({ ITERX_HOME: home }), { code: 'RUNTIME_ORIGIN_INSECURE' });
  } finally {
    await rmRetry(home);
  }

  // Desktop ui.serve returning non-loopback URL must be rejected by workspace.mjs
  const bridgeHome = mkdtempSync(join(tmpdir(), 'iterx-bridge-sec-origin-'));
  const bridge = await startFakeBridge({
    home: bridgeHome,
    handlers: {
      'ui.serve': () => ({ url: 'http://evil.example:9999/?iterxWebHost=leak' }),
    },
  });
  try {
    await assert.rejects(
      openWorkspaceProject({ env: { ITERX_HOME: bridgeHome } }, '/tmp/demo'),
      { code: 'RUNTIME_ORIGIN_INSECURE' },
    );
  } finally {
    await bridge.close();
    await rmRetry(bridgeHome);
  }
});

test('runtime security: appDir is created 0700 and runtime.json rejects group/other permissions on non-Windows', async (t) => {
  if (process.platform === 'win32') { t.skip('POSIX file mode check applies on non-Windows'); return; }
  const s = await setup('1.2.3');
  try {
    await ensureRuntime(s.env, { apiBase: API, token: 'secret-a' });
    const appMode = statSync(join(s.home, 'app')).mode & 0o777;
    assert.equal(appMode, 0o700, 'appDir must be created with mode 0700');

    const connFile = connectionPath(s.env);
    assert.equal(statSync(connFile).mode & 0o077, 0, 'runtime.json must not be group/other accessible');

    chmodSync(connFile, 0o644);
    assert.throws(() => readRuntimeConnection(s.env), { code: 'RUNTIME_FILE_INSECURE' });
    await assert.rejects(runtimeStatus(s.env), { code: 'RUNTIME_FILE_INSECURE' });
    await assert.rejects(ensureRuntime(s.env, { apiBase: API, token: 'secret-a' }), { code: 'RUNTIME_FILE_INSECURE' });

    // Restore 0600 so cleanup can stop the fake runtime cleanly
    chmodSync(connFile, 0o600);
  } finally {
    await s.cleanup();
  }
});

test('runtime security: ITERX_RUNTIME_VERSION and ITERX_RUNTIME_PACKAGE enforce strict character allowlists', async () => {
  for (const okVer of ['protocol-3', '0.1.107', '0.1.107-beta.1', '1.0.0+build.1']) {
    assert.equal(validateRuntimeVersion(okVer), okVer);
  }
  assert.throws(() => validateRuntimeVersion(''), { code: 'RUNTIME_SPEC_INVALID' });
  for (const badVer of [
    'protocol-3 & calc',
    '0.1.107; whoami',
    '$(id)',
    'protocol-3|cat',
    '%COMSPEC%',
    '--registry=http://evil',
    '../escape',
    '1.0.0\ncalc',
  ]) {
    assert.throws(() => validateRuntimeVersion(badVer), { code: 'RUNTIME_SPEC_INVALID' }, `must reject version ${badVer}`);
    await assert.rejects(
      resolveRuntime({ ITERX_HOME: tmpdir(), ITERX_RUNTIME_VERSION: badVer }),
      { code: 'RUNTIME_SPEC_INVALID' },
    );
  }

  for (const okPkg of [
    '/tmp/iterx-runtime-0.1.107.tgz',
    'C:\\Users\\dev\\iterx-runtime.tgz',
    'https://registry.example.test/iterx-runtime-0.1.107.tgz',
    '@iterx/runtime@0.1.107',
  ]) {
    assert.equal(validateRuntimePackage(okPkg), okPkg);
  }
  for (const badPkg of [
    'pkg.tgz & calc.exe',
    'pkg.tgz; id',
    'pkg`id`.tgz',
    'pkg $(id)',
    '--global',
    'C:\\path with spaces\\pkg.tgz',
    'pkg^&calc',
    '%TEMP%\\pkg.tgz',
    'pkg.tgz\r\ncalc',
  ]) {
    assert.throws(() => validateRuntimePackage(badPkg), { code: 'RUNTIME_SPEC_INVALID' }, `must reject package ${badPkg}`);
    await assert.rejects(
      resolveRuntime({ ITERX_HOME: tmpdir(), ITERX_RUNTIME_PACKAGE: badPkg }),
      { code: 'RUNTIME_SPEC_INVALID' },
    );
  }
});
