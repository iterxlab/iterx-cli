/**
 * [INPUT]: 依赖 node:test、bridge/client、src/cli.mjs、helpers/fake-bridge、helpers/fake-iterb 与 helpers/desktop-contract。
 * [OUTPUT]: 验证 bridge client（含 ITERX_NO_BRIDGE=1 统一跳过 CLI-068、接线 v2 闸门）、open/tool/login/whoami/build/flash 桥接命令、对端身份/代理/取消与桌面合同对照。
 * [POS]: test 的桌面端桥接协议与命令回归。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, statSync, existsSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { startFakeBridge } from './helpers/fake-bridge.mjs';
import { fakeIterbPlatform, fakeIterbSerial, FAKE_PORT } from './helpers/fake-iterb.mjs';
import { discover, call, isAvailable, WIRING_V2_FEATURE } from '../src/bridge/client.mjs';
import { main } from '../src/cli.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { loadDesktopContract, issues } from './helpers/desktop-contract.mjs';
import { flashArtifactArgs, BRIDGE_FLASH_ARTIFACT_FEATURE } from '../src/commands/flash.mjs';
import { PROJECT_MUTATE_FEATURE } from '../src/bridge/project-mutation.mjs';
import { STANDALONE_EQUIVALENT } from '../src/commands/tool.mjs';

const tmpHome = () => mkdtempSync(join(tmpdir(), 'iterx-bridge-'));

async function cli(argv, env) {
  let out = '', err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main(argv, io, gateEnv(argv, env));
  let json = null;
  try { json = JSON.parse(out.trim().split('\n').pop()); } catch { /* text mode */ }
  return { code, out, err, json };
}

describe('client', () => {
  test('no bridge file → BRIDGE_NOT_RUNNING exit 3', async () => {
    const env = { ITERX_HOME: tmpHome() };
    const r = await discover({ env });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'BRIDGE_NOT_RUNNING');
    assert.equal(r.exitCode, 3);
    assert.ok(r.error.fix);
    assert.equal(await isAvailable({ env }), false);
  });

  test('stale pid → BRIDGE_STALE', async () => {
    const home = tmpHome();
    mkdirSync(join(home, 'bridge'), { recursive: true });
    writeFileSync(join(home, 'bridge', 'desktop.json'), JSON.stringify({ version: 1, pid: 2 ** 22 + 12345, port: 1, token: 'x' }), { mode: 0o600 });
    const r = await discover({ env: { ITERX_HOME: home } });
    assert.equal(r.error.code, 'BRIDGE_STALE');
  });

  test('invalid json → BRIDGE_FILE_INVALID', async () => {
    const home = tmpHome();
    mkdirSync(join(home, 'bridge'), { recursive: true });
    writeFileSync(join(home, 'bridge', 'desktop.json'), '{nope', { mode: 0o600 });
    const r = await discover({ env: { ITERX_HOME: home } });
    assert.equal(r.error.code, 'BRIDGE_FILE_INVALID');
  });

  test('ping timeout → BRIDGE_UNREACHABLE within ~1.5s', async () => {
    const home = tmpHome();
    const fb = await startFakeBridge({ home, delayMs: 3000 });
    const t0 = Date.now();
    const r = await discover({ env: { ITERX_HOME: home } });
    assert.equal(r.error.code, 'BRIDGE_UNREACHABLE');
    assert.ok(Date.now() - t0 < 2800);
    await fb.close();
  });

  describe('online', () => {
    let fb, env;
    before(async () => { const home = tmpHome(); env = { ITERX_HOME: home }; fb = await startFakeBridge({ home, appVersion: '9.9.9' }); });
    after(async () => fb.close());

    test('discover pings and reports appVersion', async () => {
      const r = await discover({ env });
      assert.equal(r.ok, true);
      assert.equal(r.data.port, fb.port);
      assert.equal(r.data.appVersion, '9.9.9');
      assert.equal(JSON.stringify(r).includes(fb.token), false, 'token must not leak');
      assert.equal(await isAvailable({ env }), true);
    });

    test('call sends bearer + body, returns envelope', async () => {
      const r = await call('project.open', { path: '/p' }, { env });
      assert.deepEqual(r.data, { opened: '/p' });
      const last = fb.requests.at(-1);
      assert.equal(last.action, 'project.open');
      assert.equal(last.headers.authorization, `Bearer ${fb.token}`);
    });

    test('unknown action → UNKNOWN_ACTION exit 3', async () => {
      const r = await call('nope', {}, { env });
      assert.equal(r.error.code, 'UNKNOWN_ACTION');
      assert.equal(r.exitCode, 3);
    });

    test('onProgress receives ndjson progress lines', async () => {
      const seen = [];
      const r = await call('tool.run', { name: 'echo', args: { a: 1 } }, { env, onProgress: (p) => seen.push(p) });
      assert.equal(r.ok, true);
      assert.deepEqual(r.data.args, { a: 1 });
      assert.equal(seen.length, 1);
    });

    test('wrong token → UNAUTHORIZED exit 3', async () => {
      const home2 = tmpHome();
      mkdirSync(join(home2, 'bridge'), { recursive: true });
      writeFileSync(join(home2, 'bridge', 'desktop.json'), JSON.stringify({ version: 1, pid: process.pid, port: fb.port, token: 'wrong' }), { mode: 0o600 });
      const r = await call('ping', {}, { env: { ITERX_HOME: home2 } });
      assert.equal(r.error.code, 'UNAUTHORIZED');
      assert.equal(r.exitCode, 3);
    });

    test('CLI-068: ITERX_NO_BRIDGE=1 skips discover, isAvailable, call and bridge status without contacting desktop', async () => {
      const before = fb.requests.length;
      const disabledEnv = { ...env, ITERX_NO_BRIDGE: '1' };
      const d = await discover({ env: disabledEnv });
      assert.equal(d.ok, false);
      assert.equal(d.error.code, 'BRIDGE_DISABLED');
      assert.equal(d.exitCode, 3);
      assert.ok(d.error.fix);
      assert.equal(await isAvailable({ env: disabledEnv }), false);
      const c = await call('project.open', { path: '/p' }, { env: disabledEnv });
      assert.equal(c.ok, false);
      assert.equal(c.error.code, 'BRIDGE_DISABLED');
      assert.equal(c.exitCode, 3);
      const st = await cli(['bridge', 'status', '--json'], disabledEnv);
      assert.equal(st.code, 3);
      assert.equal(st.json.error.code, 'BRIDGE_DISABLED');
      assert.equal(fb.requests.length, before, 'ITERX_NO_BRIDGE=1 must never send HTTP requests to the desktop bridge');
    });
  });
});

describe('commands', () => {
  let fb, home, env, proj;
  before(async () => {
    home = tmpHome(); env = { ITERX_HOME: home };
    fb = await startFakeBridge({ home });
    proj = mkdtempSync(join(tmpdir(), 'iterx-proj-'));
    writeFileSync(join(proj, 'iterx.json'), '{"name":"p"}');
  });
  after(async () => fb.close());

  test('bridge status online', async () => {
    const r = await cli(['bridge', 'status', '--json'], env);
    assert.equal(r.code, 0);
    assert.equal(r.json.data.online, true);
  });

  test('bridge status offline → exit 3', async () => {
    const r = await cli(['bridge', 'status', '--json'], { ITERX_HOME: tmpHome() });
    assert.equal(r.code, 3);
    assert.equal(r.json.ok, false);
  });

  test('open path via bridge', async () => {
    const r = await cli(['open', proj, '--json'], env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.data.opened, true);
    // 发给桌面端与返回的路径都是 realpath（macOS tmpdir /var → /private/var）
    assert.equal(fb.requests.at(-1).body.path, realpathSync(proj));
    assert.equal(r.json.data.path, realpathSync(proj));
    assert.equal(r.json.data.requestedPath, proj);
  });

  test('open nonexistent path → exit 1', async () => {
    const r = await cli(['open', join(proj, 'nope'), '--json'], env);
    assert.equal(r.code, 1);
    assert.equal(r.json.error.code, 'PATH_NOT_FOUND');
  });

  test('open --no-launch offline → exit 3', async () => {
    const r = await cli(['open', proj, '--no-launch', '--json'], { ITERX_HOME: tmpHome() });
    assert.equal(r.code, 3);
  });

  test('open launches desktop and waits for bridge', async () => {
    const h = tmpHome();
    // 用自定义启动命令模拟拉起：启动命令真正执行后（写出标记文件）才出现桥接，与 CLI 进程启动快慢无关。
    // 按固定延时出桥时，机器繁忙下 CLI 启动慢于延时会先看到桥在线而不拉起（launched=false）。
    const marker = join(h, 'launched');
    const launchCmd = `"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], '')" "${marker}"`;
    const env2 = { ITERX_HOME: h, ITERX_DESKTOP_LAUNCH_CMD: launchCmd, PATH: process.env.PATH };
    let late;
    let stop = false;
    const bridgeAfterLaunch = (async () => {
      while (!stop && !existsSync(marker)) await new Promise((resolve) => setTimeout(resolve, 20));
      if (!stop) late = await startFakeBridge({ home: h });
    })();
    try {
      const r = await cli(['open', proj, '--wait-for-bridge', '--wait-timeout', '5000', '--json'], env2);
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(r.json.data.launched, true);
      assert.equal(r.json.data.opened, true);
    } finally {
      stop = true;
      await bridgeAfterLaunch;
      await late?.close();
    }
  });

  test('open launch without wait → warn BRIDGE_PENDING', async () => {
    const r = await cli(['open', proj, '--json'], { ITERX_HOME: tmpHome(), ITERX_DESKTOP_LAUNCH_CMD: 'exit 0', PATH: process.env.PATH });
    assert.equal(r.code, 0);
    assert.equal(r.json.status, 'warn');
    assert.equal(r.json.warnings[0].code, 'BRIDGE_PENDING');
    // 只拉起了应用：如实说没打开，并给出真正打开它的命令
    assert.equal(r.json.data.opened, false);
    assert.match(r.json.warnings[0].fix, /--wait-for-bridge/);
    assert.equal(r.json.data.next, r.json.warnings[0].fix);
  });

  test('tool list', async () => {
    const r = await cli(['tool', 'list', '--json'], env);
    assert.equal(r.code, 0);
    assert.ok(r.json.data.tools.some((t) => t.name === 'echo'));
  });

  test('tool run with args and project', async () => {
    const r = await cli(['tool', 'run', 'echo', '--args', '{"x":2}', '--project', proj, '--json'], env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(r.json.data.result.args, { x: 2 });
    assert.equal(r.json.data.projectPath, realpathSync(proj));
  });

  test('tool shorthand + cwd project detection', async () => {
    mkdirSync(join(proj, 'src'), { recursive: true });
    const r = await cli(['tool', 'echo', '--args', '{}', '--cwd', join(proj, 'src'), '--json'], env);
    assert.equal(r.code, 0, r.out + r.err);
    // 从子目录向上找到项目根，并 realpath
    assert.equal(r.json.data.projectPath, realpathSync(proj));
  });

  test('tool run bad json → exit 2', async () => {
    const r = await cli(['tool', 'run', 'echo', '--args', '{bad', '--json'], env);
    assert.equal(r.code, 2);
  });

  test('tool run unknown tool → TOOL_NOT_FOUND with fix', async () => {
    const r = await cli(['tool', 'run', 'ghost', '--json'], env);
    assert.equal(r.code, 1);
    assert.equal(r.json.error.code, 'TOOL_NOT_FOUND');
    assert.equal(r.json.error.fix, 'iterx tool list');
  });

  test('tool offline → exit 3', async () => {
    const r = await cli(['tool', 'list', '--json'], { ITERX_HOME: tmpHome() });
    assert.equal(r.code, 3);
  });
});

describe('login / whoami', () => {
  let api, base;
  before(async () => {
    api = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url !== '/api/v1/auth/me') { res.statusCode = 404; return res.end('{}'); }
      if (req.headers.authorization !== 'Bearer good-token-123') { res.statusCode = 401; return res.end('{"message":"no"}'); }
      res.end(JSON.stringify({ code: 0, data: { id: 'u1', email: 'a@b.c' } }));
    });
    await new Promise((r) => api.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${api.address().port}`;
  });
  after(() => new Promise((r) => api.close(r)));

  test('login without token uses device code; backend without the route → exit 3 DEVICE_LOGIN_UNAVAILABLE', async () => {
    // 不走真实网络：指向本地假后端（只有 /api/v1/auth/me）
    const r = await cli(['login', '--no-wait', '--json'], { ITERX_HOME: tmpHome(), ITERX_API_BASE: base });
    assert.equal(r.code, 3, r.out + r.err);
    assert.equal(r.json.error.code, 'DEVICE_LOGIN_UNAVAILABLE');
    assert.match(r.json.error.fix, /--token/);
  });

  test('login stores 0600 credentials; whoami resolves user', async () => {
    const home = tmpHome();
    const env = { ITERX_HOME: home, ITERX_API_BASE: base };
    const r = await cli(['login', '--token', 'good-token-123', '--verify', '--json'], env);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.data.user.email, 'a@b.c');
    const f = join(home, 'credentials.json');
    if (process.platform !== 'win32') assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.equal(r.out.includes('good-token-123'), false);
    const w = await cli(['whoami', '--json'], env);
    assert.equal(w.code, 0);
    assert.equal(w.json.data.user.id, 'u1');
    assert.equal(w.json.data.tokenSource, 'file');
    const lo = await cli(['login', '--logout', '--json'], env);
    assert.equal(lo.json.data.removed, true);
    assert.equal(existsSync(f), false);
  });

  test('login --verify with bad token fails, nothing stored', async () => {
    const home = tmpHome();
    const r = await cli(['login', '--token', 'bad', '--verify', '--json'], { ITERX_HOME: home, ITERX_API_BASE: base });
    assert.equal(r.json.error.code, 'TOKEN_INVALID');
    assert.equal(existsSync(join(home, 'credentials.json')), false);
  });

  test('login from ITERX_TOKEN env', async () => {
    const home = tmpHome();
    const r = await cli(['login', '--json'], { ITERX_HOME: home, ITERX_TOKEN: 'envtok-abcdef' });
    assert.equal(r.code, 0);
    assert.equal(r.json.status, 'warn');
    assert.ok(existsSync(join(home, 'credentials.json')));
  });

  test('whoami not logged in → ok + LOGIN_REQUIRED warning (whoami is exempt from the gate)', async () => {
    const r = await cli(['whoami', '--json'], { ITERX_HOME: tmpHome() });
    assert.equal(r.code, 0);
    assert.equal(r.json.data.loggedIn, false);
    assert.equal(r.json.warnings[0].code, 'LOGIN_REQUIRED');
  });

  test('whoami network error → ok with unverified warning; --offline ok', async () => {
    const env = { ITERX_HOME: tmpHome(), ITERX_TOKEN: 'tok-12345678', ITERX_API_BASE: 'http://127.0.0.1:1' };
    const r = await cli(['whoami', '--json'], env);
    assert.equal(r.code, 0);
    assert.equal(r.json.data.verified, false);
    assert.equal(r.json.warnings[0].code, 'NETWORK_ERROR');
    const o = await cli(['whoami', '--offline', '--json'], env);
    assert.equal(o.code, 0);
    assert.equal(o.json.data.tokenSource, 'env');
  });
});

// ---- toolchain 经桥接：build / flash 的根目录解析、源码摘要与能力协商（sim 不经桥接：CLI 与桌面同一 iterb 与翻译） ----

/** 带合法回执的 Uno 项目（回执按共享源码摘要规则写入）。 */
async function projectWithReceipt() {
  const { sourceSha256, writeReceipt, collectArtifacts } = await import('../src/toolchain/project.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'iterx-bproj-'));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'build'));
  writeFileSync(join(dir, 'iterx.json'), JSON.stringify({ name: 'b', firmware: { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno' } }));
  writeFileSync(join(dir, 'src', 'main.ino'), 'void setup(){}\nvoid loop(){}\n');
  writeFileSync(join(dir, 'build', 'main.ino.hex'), ':00000001FF\n');
  const src = await sourceSha256(dir);
  await writeReceipt(dir, { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: src.sha256, sourceDigest: src.sourceDigest, firmwareDigest: src.firmwareDigest, artifacts: await collectArtifacts(dir) });
  return dir;
}

describe('toolchain via bridge', () => {
  test('build via bridge from a subdirectory: realpath root, desktop-generated files keep the receipt fresh', async () => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    const fb = await startFakeBridge({ home, handlers: {
      build: (b) => {
        // 模拟桌面端打开/编译时写入 Blockly 投影
        writeFileSync(join(b.path, 'src', 'main.blocks.xml'), '<xml/>');
        return { kind: 'build', generatedFiles: ['src/main.blocks.xml'] };
      },
    } });
    try {
      const r = await cli(['build', '--cwd', join(proj, 'src'), '--json'], { ITERX_HOME: home });
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(fb.requests.at(-1).action, 'build');
      assert.equal(fb.requests.at(-1).body.path, realpathSync(proj));
      assert.equal(r.json.data.via, 'desktop');
      assert.deepEqual(r.json.data.generatedFiles, ['src/main.blocks.xml']);
      assert.equal(r.json.data.receipt.state, 'fresh');
      assert.ok(r.json.warnings.some((w) => w.code === 'RECEIPT_NOT_UPDATED'));
    } finally { await fb.close(); }
  });

  test('设计二: a desktop without bridge feature project.wiring-v2 gets no project action (DESKTOP_TOO_OLD, exit 3); global actions still pass', async () => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    await fakeIterbPlatform(home);
    const fb = await startFakeBridge({ home, wiringV2: false });
    try {
      const r = await cli(['open', proj, '--no-launch', '--json'], { ITERX_HOME: home });
      assert.equal(r.code, 3, r.out + r.err);
      assert.equal(r.json.error.code, 'DESKTOP_TOO_OLD');
      assert.match(r.json.error.message, /project\.wiring-v2/);
      assert.ok(r.json.error.fix);
      // build 的既有策略：桌面端编译失败就本地编译并告警；旧桌面端同样收不到 build
      const built = await cli(['build', '--cwd', proj, '--json'], { ITERX_HOME: home, PATH: process.env.PATH });
      assert.ok(built.json.warnings.some((w) => w.code === 'DESKTOP_BUILD_FAILED' && /project\.wiring-v2/.test(w.message)), built.out);
      assert.equal(fb.requests.some((q) => q.action === 'build' || q.action === 'project.open'), false, 'project actions never reach the old desktop');
      assert.equal((await call('tool.list', {}, { env: { ITERX_HOME: home } })).ok, true, 'actions without a project path are not gated');
    } finally { await fb.close(); }
    const freshHome = tmpHome();
    const fresh = await startFakeBridge({ home: freshHome });
    try {
      assert.equal((await call('project.open', { path: proj }, { env: { ITERX_HOME: freshHome } })).ok, true, 'a wiring-v2 desktop gets the project action (one ping, then the call)');
      assert.deepEqual(fresh.requests.map((q) => q.action), ['ping', 'project.open']);
    } finally { await fresh.close(); }
  });

  test('sim outside a project → NOT_A_PROJECT', async () => {
    const r = await cli(['sim', 'run', '--cwd', tmpHome(), '--json'], { ITERX_HOME: tmpHome(), ITERX_NO_BRIDGE: '1' });
    assert.equal(r.code, 2);
    assert.equal(r.json.error.code, 'NOT_A_PROJECT');
  });

  test('flash stays local when the desktop cannot flash a given artifact, and says so', { skip: process.platform === 'win32' ? 'serial pluggable fakes are scripts; iterb runs the real .exe on Windows' : false }, async () => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    const plat = await fakeIterbPlatform(home); await fakeIterbSerial(home); // 本地烧录走 iterb：假上传配方 + 假端口
    const fb = await startFakeBridge({ home }); // 无 flash.artifact 能力
    try {
      const r = await cli(['flash', '--cwd', proj, '--json'], { ITERX_HOME: home, PATH: process.env.PATH });
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(r.json.data.via, 'local');
      assert.equal(r.json.data.bridge.online, true);
      assert.equal(r.json.data.bridge.used, false);
      assert.match(r.json.data.bridge.reason, /cannot be pinned/);
      assert.ok(r.json.warnings.some((w) => w.code === 'FLASH_LOCAL_ONLY'));
      assert.equal(fb.requests.some((q) => q.action === 'flash'), false);
      assert.match(readFileSync(plat.log, 'utf8'), /^upload \/dev\/cu\.usbmodem1101 /m, 'flashed locally through the platform upload recipe');
    } finally { await fb.close(); }
  });

  test('flash via bridge when the desktop declares flash.artifact: auto port via devices + identity, artifact sha256 sent', { skip: process.platform === 'win32' ? 'serial pluggable fakes are scripts; iterb runs the real .exe on Windows' : false }, async () => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    const plat = await fakeIterbPlatform(home); await fakeIterbSerial(home); // 本机 iterb ports 给端点补 USB 身份
    const receipt = JSON.parse(readFileSync(join(proj, 'build', 'receipt.json'), 'utf8'));
    const hex = receipt.artifacts.find((a) => a.path === 'build/main.ino.hex');
    const fb = await startFakeBridge({ home, features: ['flash.artifact'], handlers: {
      devices: () => ({ transport: 'serial', endpoints: [{ ref: { transport: 'serial', id: '/dev/cu.Bluetooth-Incoming-Port' }, label: 'BT' }, { ref: { transport: 'serial', id: FAKE_PORT }, label: 'USB' }] }),
      flash: (b) => ({ flashed: true, artifactSha256: b.artifact.sha256 }),
    } });
    try {
      const env = { ITERX_HOME: home, PATH: process.env.PATH };
      const r = await cli(['flash', '--cwd', join(proj, 'src'), '--json'], env);
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(r.json.data.via, 'desktop');
      const req = fb.requests.find((q) => q.action === 'flash');
      assert.equal(req.body.port, FAKE_PORT);
      assert.equal(req.body.path, realpathSync(proj));
      assert.deepEqual(req.body.artifact, { path: hex.path, sha256: hex.sha256 });
      assert.equal(req.body.receipt.path, 'build/receipt.json');
      assert.equal(req.body.receipt.sha256.length, 64);
      assert.equal(r.json.status, 'ok');
      assert.equal(/^upload /m.test(existsSync(plat.log) ? readFileSync(plat.log, 'utf8') : ''), false); // 没有本地 upload

      // 端点身份不符：只有被识别为 Mega 的端口
      const fb2 = await startFakeBridge({ home: tmpHome(), features: ['flash.artifact'], handlers: { devices: () => ({ endpoints: [{ ref: { transport: 'serial', id: '/dev/cu.other' }, vidPid: '2341:0042' }] }) } });
      try {
        const m = await cli(['flash', '--cwd', proj, '--json'], { ...env, ITERX_HOME: fb2.file.replace(/\/bridge\/desktop.json$/, '') });
        assert.equal(m.json.error.code, 'BOARD_MISMATCH');
        assert.equal(fb2.requests.some((q) => q.action === 'flash'), false);
      } finally { await fb2.close(); }

      // 源码改了 → 回执过期，桥接也不烧
      writeFileSync(join(proj, 'src', 'main.ino'), '// changed\n');
      const s = await cli(['flash', '--cwd', proj, '--json'], env);
      assert.equal(s.json.error.code, 'RECEIPT_STALE');
    } finally { await fb.close(); }
  });
});

describe('bridge gaps found in E2E round 1', () => {
  test('desktop build without a fresh receipt backfills it locally (via desktop+local)', async () => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    writeFileSync(join(proj, 'src', 'main.ino'), 'void setup(){}\nvoid loop(){ delay(1); }\n'); // 回执过期
    await fakeIterbPlatform(home); // 本地编译走 iterb：离线假平台
    const fb = await startFakeBridge({ home, handlers: { build: () => ({ kind: 'build', job: { state: 'terminal' } }) } });
    try {
      const r = await cli(['build', '--cwd', proj, '--json'], { ITERX_HOME: home, PATH: process.env.PATH });
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(r.json.data.via, 'desktop+local');
      assert.deepEqual(r.json.data.desktop.job, { state: 'terminal' });
      assert.ok(!r.json.warnings.some((w) => w.code === 'RECEIPT_NOT_UPDATED'));
      const st = await (await import('../src/toolchain/project.mjs')).receiptSourceState(proj);
      assert.equal(st.state, 'fresh');
    } finally { await fb.close(); }
  });

});

for (const [name, error] of [
  ['DEPENDENCY_UNDECLARED library refusal', { kind: 'DEPENDENCY_UNDECLARED', message: 'DEPENDENCY_UNDECLARED: header DHT.h is absent' }],
  ['Iter Builder component service outage', { kind: 'PROCESS_EXIT', recoverable: true, message: '无法连接 Iter Builder 组件服务（net::ERR_CONNECTION_REFUSED）' }],
]) {
  test(`desktop build failure (${name}) falls back to a local build`, async () => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    await fakeIterbPlatform(home); // 本地编译走 iterb：离线假平台
    const fb = await startFakeBridge({ home, handlers: {
      build: () => ({ ok: false, status: 'error', data: null, error: { code: 'BUILD_FAILED', message: 'desktop build failed', details: { state: 'terminal', event: { phase: 'failed', error } } }, warnings: [] }),
    } });
    try {
      const r = await cli(['build', '--cwd', proj, '--json'], { ITERX_HOME: home, PATH: process.env.PATH });
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(r.json.data.via, 'local');
      const w = r.json.warnings.find((x) => x.code === 'DESKTOP_BUILD_FAILED');
      assert.ok(w?.message.includes(error.message), JSON.stringify(r.json.warnings));
    } finally { await fb.close(); }
  });
}

test('open launching the desktop from the real binary returns an envelope (no unsettled await)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/iterx.mjs', import.meta.url));
  const proj = await projectWithReceipt();
  const r = spawnSync(process.execPath, [bin, 'open', proj, '--json'], { env: gateEnv(['open'], { ...process.env, ITERX_HOME: tmpHome(), ITERX_DESKTOP_LAUNCH_CMD: 'exit 0', ITERX_NO_BRIDGE: '' }), encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.data.launched, true);
  assert.ok(j.warnings.some((w) => w.code === 'BRIDGE_PENDING'));
});

describe('bridge gaps found in E2E round 1 (open items)', () => {
  test('tool list marks real desktop product tools as chat-thread only', async () => {
    const home = tmpHome();
    const fb = await startFakeBridge({ home, handlers: {
      ping: () => ({ ok: true, status: 'ok', data: { app: 'iterx-desktop', appVersion: '1.0.0', actions: ['ping', 'tool.list', 'tool.run'] }, error: null, warnings: [] }),
      'tool.list': () => ({ ok: true, status: 'ok', data: { tools: [{ name: 'get_project_info', description: 'info' }, { name: 'paint_ui', description: 'x' }] }, error: null, warnings: [] }),
    } });
    try {
      const r = await cli(['tool', 'list', '--json'], { ITERX_HOME: home });
      assert.equal(r.code, 0, r.out + r.err);
      const [info, paint] = r.json.data.tools;
      assert.equal(info.bridgeRunnable, false);
      assert.equal(info.standalone, 'iterx status --json');
      assert.equal(paint.bridgeRunnable, false);
      assert.equal(paint.standalone, undefined);
      assert.ok(r.json.warnings.some((w) => w.code === 'DESKTOP_TOOLS_THREAD_ONLY'));
    } finally { await fb.close(); }
  });

  test('tool list does not annotate other bridge implementations', async () => {
    const home = tmpHome();
    const fb = await startFakeBridge({ home });
    try {
      const r = await cli(['tool', 'list', '--json'], { ITERX_HOME: home });
      assert.ok(r.json.data.tools.every((t) => t.bridgeRunnable === undefined));
      assert.ok(!r.json.warnings.some((w) => w.code === 'DESKTOP_TOOLS_THREAD_ONLY'));
    } finally { await fb.close(); }
  });
});

// ---- E2E round 2 regressions (desktop @ 19d541e6 advertises tool.run.threadless)

test('tool list on a threadless desktop keeps its bridgeRunnable flags and adds standalone hints', async () => {
  const home = tmpHome();
  const fb = await startFakeBridge({ home, handlers: {
    ping: () => ({ ok: true, status: 'ok', data: { app: 'iterx-desktop', appVersion: '1.0.0', actions: ['ping', 'tool.list', 'tool.run'], features: ['tool.run.threadless'] }, error: null, warnings: [] }),
    'tool.list': () => ({ ok: true, status: 'ok', data: { tools: [
      { name: 'get_project_info', description: 'info', bridgeRunnable: true },
      { name: 'compile_current_project', description: 'compile', bridgeRunnable: false },
    ] }, error: null, warnings: [] }),
  } });
  try {
    const r = await cli(['tool', 'list', '--json'], { ITERX_HOME: home });
    assert.equal(r.code, 0, r.out + r.err);
    const [info, compile] = r.json.data.tools;
    assert.equal(info.bridgeRunnable, true);
    assert.equal(info.standalone, undefined);
    assert.equal(compile.bridgeRunnable, false);
    assert.equal(compile.standalone, 'iterx build --json');
    const w = r.json.warnings.find((x) => x.code === 'DESKTOP_TOOLS_THREAD_ONLY');
    assert.match(w.message, /1 of 2/);
    assert.match(w.message, /1 tool\(s\) are bridge-runnable/);
  } finally { await fb.close(); }
});

test('tool run unwraps the desktop {name, projectPath, result} envelope', async () => {
  const home = tmpHome();
  const fb = await startFakeBridge({ home, handlers: {
    'tool.run': (b) => ({ ok: true, status: 'ok', data: { name: b.name, projectPath: null, result: { total: 1 } }, error: null, warnings: [] }),
  } });
  try {
    const r = await cli(['tool', 'run', 'search_catalog_parts', '--args', '{"query":"x"}', '--json'], { ITERX_HOME: home });
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(r.json.data, { name: 'search_catalog_parts', projectPath: null, result: { total: 1 } });
  } finally { await fb.close(); }
});

describe('peer identity, cancellation, proxy and signals', () => {
  test('pid owned by another user (EPERM) is not our desktop → BRIDGE_STALE', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
    const home = tmpHome();
    mkdirSync(join(home, 'bridge'), { recursive: true });
    writeFileSync(join(home, 'bridge', 'desktop.json'), JSON.stringify({ version: 1, pid: 1, port: 1, token: 'x' }), { mode: 0o600 });
    const r = await discover({ env: { ITERX_HOME: home } });
    assert.equal(r.error.code, 'BRIDGE_STALE');
  });

  test('a port answered by something that is not the IterxAI desktop → BRIDGE_PEER_MISMATCH', async () => {
    const home = tmpHome();
    const other = http.createServer((q, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>hi</html>'); });
    await new Promise((r) => other.listen(0, '127.0.0.1', r));
    mkdirSync(join(home, 'bridge'), { recursive: true });
    writeFileSync(join(home, 'bridge', 'desktop.json'), JSON.stringify({ version: 1, pid: process.pid, port: other.address().port, token: 'x' }), { mode: 0o600 });
    const r = await discover({ env: { ITERX_HOME: home } });
    assert.equal(r.error.code, 'BRIDGE_PEER_MISMATCH');
    assert.equal(r.exitCode, 3);
    other.close();
    const fb = await startFakeBridge({ home: tmpHome(), handlers: { ping: () => ({ app: 'some-other-app' }) } });
    const r2 = await discover({ env: { ITERX_HOME: dirnameOf(fb.file) } });
    assert.equal(r2.error.code, 'BRIDGE_PEER_MISMATCH');
    await fb.close();
  });

  test('call honours an abort signal → CANCELLED', async () => {
    const home = tmpHome();
    const fb = await startFakeBridge({ home, handlers: { build: () => new Promise((r) => setTimeout(() => r({}), 3000)) } });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    const r = await call('build', {}, { env: { ITERX_HOME: home }, signal: ac.signal });
    assert.equal(r.error.code, 'CANCELLED');
    assert.ok(r.error.fix);
    assert.ok(Date.now() - t0 < 2000);
    await fb.close();
  });

  test('real binary under http(s)_proxy: bridge and loopback API never go through the proxy; signal exit is 128+n', { timeout: 60_000, skip: process.platform === 'win32' ? 'POSIX signal exit codes' : false }, async () => {
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const bin = fileURLToPath(new URL('../bin/iterx.mjs', import.meta.url));
    const [maj, min] = process.versions.node.split('.').map(Number);
    if (!(maj >= 24 || (maj === 22 && min >= 21))) return; // 无 NODE_USE_ENV_PROXY 的 Node 不会重启
    const hits = [];
    const proxy = http.createServer((q, res) => { hits.push(`${q.method} ${q.url} auth=${q.headers.authorization ?? ''}`); res.writeHead(502); res.end('proxy'); });
    proxy.on('connect', (q, sock) => { hits.push(`CONNECT ${q.url}`); sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    // 本机后端只回业务 404 信封（未发布）：CLI 报 PARTS_CATALOG_UNPUBLISHED 即证明请求到了本机、没走代理
    const reached = [];
    const catalog = http.createServer((q, res) => {
      reached.push(`${q.method} ${new URL(q.url, 'http://x').pathname} auth=${q.headers.authorization ? 'yes' : 'no'}`);
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: false, code: 'ERR_NOT_FOUND', message: 'not published', data: null }));
    });
    await new Promise((r) => catalog.listen(0, '127.0.0.1', r));
    const home = tmpHome();
    const fb = await startFakeBridge({ home });
    const base = { ...process.env };
    for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'ITERX_NO_PROXY_REEXEC', 'ITERX_NO_BRIDGE']) delete base[k];
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    const env = (argv) => gateEnv(argv, { ...base, ITERX_HOME: home, http_proxy: proxyUrl, https_proxy: proxyUrl, no_proxy: 'example.com',
      ITERX_API_BASE: `http://127.0.0.1:${catalog.address().port}`, ITERX_PARTS_DIR: join(home, 'none'), ITERX_PARTS_BACKGROUND: '0', ITERX_PROGRESS: '0' });
    const runBin = (argv) => new Promise((resolve) => {
      const c = spawn(process.execPath, [bin, ...argv], { env: env(argv), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
      c.on('exit', (code) => resolve({ code, out, err }));
    });
    try {
      const st = await runBin(['bridge', 'status', '--json']);
      assert.equal(st.code, 0, st.out + st.err);
      assert.equal(JSON.parse(st.out).data.online, true);
      const ps = await runBin(['parts', 'search', 'relay', '--source', 'api', '--json']);
      assert.equal(JSON.parse(ps.out).error.code, 'PARTS_CATALOG_UNPUBLISHED', ps.out + ps.err);
      assert.deepEqual(reached, ['GET /api/v1/catalog-cloud/release auth=yes']);
      assert.deepEqual(hits, [], 'loopback requests (and the bridge token) must never reach the proxy');

      // 无终端时被单独 kill -INT 的父进程转发给子进程，并以 128+2 退出
      const mcp = spawn(process.execPath, [bin, 'mcp'], { env: env(['mcp']), stdio: ['pipe', 'pipe', 'pipe'] });
      const firstLine = new Promise((r) => mcp.stdout.once('data', r));
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
      await firstLine;
      const exited = new Promise((r) => mcp.on('exit', (code, signal) => r({ code, signal })));
      mcp.kill('SIGINT');
      assert.deepEqual(await exited, { code: 130, signal: null });
    } finally {
      await fb.close(); proxy.close(); catalog.close();
    }
  });
});

function dirnameOf(file) { return join(file, '..', '..'); }

/* ------------------------------------------------------------------ *
 * 桥接请求体与桌面合同（packages/shared/src/ipc/iterx-cli-bridge-contract.ts）逐字段对照
 * ------------------------------------------------------------------ */

const RECEIPT = { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: null, artifacts: [{ path: 'build/main.ino.hex', sha256: 'a'.repeat(64), bytes: 10 }, { path: 'build/main.ino.elf', sha256: 'b'.repeat(64) }] };

test('flash.artifact body: primary artifact always present, optional receipt fields omitted instead of null', () => {
  const body = flashArtifactArgs({ root: '/p/lamp', board: { id: 'arduino-uno', fqbn: 'arduino:avr:uno' }, receipt: RECEIPT, receiptSha256: 'c'.repeat(64), port: 'COM7' });
  assert.deepEqual(body, {
    path: '/p/lamp', port: 'COM7', boardId: 'arduino-uno', fqbn: 'arduino:avr:uno',
    artifact: { path: 'build/main.ino.hex', sha256: 'a'.repeat(64) },
    artifacts: [{ path: 'build/main.ino.hex', sha256: 'a'.repeat(64) }, { path: 'build/main.ino.elf', sha256: 'b'.repeat(64) }],
    receipt: { path: 'build/receipt.json', sha256: 'c'.repeat(64) },
  });
  const withSource = flashArtifactArgs({ root: '/p/lamp', board: { id: 'arduino-uno', fqbn: 'arduino:avr:uno' }, receipt: { ...RECEIPT, sourceSha256: 'd'.repeat(64) }, receiptSha256: 'c'.repeat(64), port: 'COM7' });
  assert.equal(withSource.receipt.sourceSha256, 'd'.repeat(64));
});

const DESKTOP_REPO = process.env.ITERX_DESKTOP_REPO;
test('contract: flash.artifact / sim.scenario bodies and the features iterx negotiates match the desktop bridge contract', { skip: DESKTOP_REPO ? false : 'set ITERX_DESKTOP_REPO=<iterxAI checkout with packages/shared/src/ipc/iterx-cli-bridge-contract.ts>' }, async () => {
  const c = await loadDesktopContract(DESKTOP_REPO);
  assert.ok(c, `${DESKTOP_REPO} has no iterx-cli-bridge-contract.ts`);
  // CLI 协商的每个能力名都是桌面端声明的能力
  for (const f of [BRIDGE_FLASH_ARTIFACT_FEATURE, PROJECT_MUTATE_FEATURE, WIRING_V2_FEATURE, 'sim.scenario', 'tool.run.threadless']) assert.ok(c.ITERX_CLI_BRIDGE_FEATURES.includes(f), f);
  for (const a of ['project.mutate', 'sim.scenario', 'flash', 'devices', 'tool.list', 'tool.run', 'ui.serve']) assert.ok(c.ITERX_CLI_BRIDGE_ACTIONS.includes(a), a);
  const root = process.platform === 'win32' ? 'D:\\p\\lamp' : '/p/lamp';
  for (const receipt of [RECEIPT, { ...RECEIPT, sourceSha256: 'd'.repeat(64) }]) {
    const body = flashArtifactArgs({ root, board: { id: 'arduino-uno', fqbn: 'arduino:avr:uno' }, receipt, receiptSha256: 'c'.repeat(64), port: 'COM7' });
    assert.equal(issues(c.IterxCliBridgeFlashArgsSchema.strict(), body), null);
  }
  for (const recipe of ['blink', 'dht-oled']) {
    // 模板占位符在脚手架时按板型填入（blink 的 LED 引脚标签）；这里填一个真实标签
    const plan = JSON.parse(readFileSync(new URL(`../templates/${recipe}/smoke.plan.json`, import.meta.url), 'utf8').replaceAll('{{LED_LABEL}}', 'D13'));
    assert.equal(issues(c.IterxCliBridgeSimScenarioArgsSchema, { path: root, plan }), null, recipe);
  }
});

// 潜伏缺陷（设计一 bug SOP）：`iterx tool run verify_iterx_project` 一律 ok()，failed 结论也退出 0；正式验收只能走 iterx verify。
test('tool run verify_iterx_project never exits 0 on a non-passed verdict (formal verification is `iterx verify <target>`)', async () => {
  const home = tmpHome();
  const failed = { kind: 'iterx_project_verification', target: 'simulation', verdict: 'failed', verdict_code: 'PROJECT_VERIFICATION_FAILED', checks: [] };
  const fb = await startFakeBridge({ home, features: ['tool.run.threadless'], handlers: {
    'tool.run': (b) => ({ ok: true, status: 'ok', data: { name: b.name, projectPath: null, result: { ok: true, status: 'success', content: JSON.stringify(failed) } }, error: null, warnings: [] }),
  } });
  try {
    const r = await cli(['tool', 'run', 'verify_iterx_project', '--args', '{"target":"simulation"}', '--json'], { ITERX_HOME: home });
    assert.notEqual(r.code, 0, `a failed verification exited ${r.code}: ${JSON.stringify(r.json)}`);
    assert.match(r.json.error?.fix ?? '', /iterx verify/);
  } finally {
    await fb.close();
  }
});

test('tool STANDALONE_EQUIVALENT covers desktop project/board/assembly/feedback/rules tools and surfaces on tool list & TOOL_ROUTE_UNAVAILABLE', async () => {
  const required = {
    write_project_files: /iterx project write/,
    patch_project_files: /iterx project patch/,
    delete_project_files: /iterx project delete/,
    generate_board: /iterx board generate/,
    generate_product_assembly: /iterx assembly generate/,
    search_standard_parts: /iterx assembly standard-parts/,
    report_issue: /iterx feedback report/,
    create_project: /iterx create/,
    get_agent_rules: /iterx rules/,
    write_simulation_tests: /iterx project patch/,
  };
  for (const [toolName, pattern] of Object.entries(required)) {
    assert.match(STANDALONE_EQUIVALENT[toolName] ?? '', pattern, `missing or wrong standalone equivalent for ${toolName}`);
  }
  const home = tmpHome();
  const fb = await startFakeBridge({ home, handlers: {
    ping: () => ({ ok: true, status: 'ok', data: { app: 'iterx-desktop', appVersion: '1.0.0', actions: ['ping', 'tool.list', 'tool.run'], features: ['tool.run.threadless'] }, error: null, warnings: [] }),
    'tool.list': () => ({ ok: true, status: 'ok', data: { tools: Object.keys(required).map((name) => ({ name, description: name, bridgeRunnable: false })) }, error: null, warnings: [] }),
    'tool.run': (b) => ({ ok: false, status: 'error', data: null, error: { code: 'TOOL_ROUTE_UNAVAILABLE', message: `${b.name} is thread-only` }, warnings: [] }),
  } });
  try {
    const listed = await cli(['tool', 'list', '--json'], { ITERX_HOME: home });
    assert.equal(listed.code, 0, listed.out + listed.err);
    for (const [toolName, pattern] of Object.entries(required)) {
      const entry = listed.json.data.tools.find((t) => t.name === toolName);
      assert.match(entry?.standalone ?? '', pattern, `tool list missing standalone for ${toolName}`);
    }
    const refused = await cli(['tool', 'run', 'generate_board', '--args', '{}', '--json'], { ITERX_HOME: home });
    assert.notEqual(refused.code, 0);
    assert.match(refused.json.error.fix, /iterx board generate/);
  } finally {
    await fb.close();
  }
});

test('perf/track1: desktop bridge build with valid .iterx-build receipt adopts artifacts without double-compiling locally', async () => {
  const { createHash } = await import('node:crypto');
  const { sourceSha256, verifyReceipt } = await import('../src/toolchain/project.mjs');
  const home = tmpHome();
  const proj = await projectWithReceipt();
  writeFileSync(join(proj, 'src', 'main.ino'), 'void setup(){}\nvoid loop(){ delay(42); }\n'); // stale CLI receipt
  const plat = await fakeIterbPlatform(home);
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');

  const fb = await startFakeBridge({ home, handlers: {
    build: async (b) => {
      const src = await sourceSha256(b.path);
      const artDir = join(b.path, '.iterx-build', 'artifacts', 'iter-builder', 'arduino-uno');
      mkdirSync(artDir, { recursive: true });
      const hexBytes = Buffer.from(':020000040000FA\n:00000001FF\n');
      const elfBytes = Buffer.from('FAKEELF');
      writeFileSync(join(artDir, 'firmware.hex'), hexBytes);
      writeFileSync(join(artDir, 'firmware.elf'), elfBytes);
      writeFileSync(join(b.path, '.iterx-build', 'firmware-build-receipt.json'), JSON.stringify({
        schemaVersion: 3,
        boardId: 'arduino-uno',
        backend: 'arduino-cli',
        compilerEngine: 'iterb',
        purpose: 'device',
        firmwareDigest: src.firmwareDigest,
        sourceDigest: src.sourceDigest,
        runtime: { resourceId: 'iterb', version: '0.2.5', treeSha256: 'a'.repeat(64) },
        resources: [
          { id: 'iterb', kind: 'runtime', version: '0.2.5', target: `${process.platform}-${process.arch}`, treeSha256: 'a'.repeat(64), components: [] },
          { id: 'iterb.platform', kind: 'platform', version: '1.8.8', coordinate: 'arduino:avr@1.8.8', target: `${process.platform}-${process.arch}`, treeSha256: 'b'.repeat(64), components: [] },
        ],
        data: null,
        files: [
          { path: '.iterx-build/artifacts/iter-builder/arduino-uno/firmware.hex', size: hexBytes.length, sha256: sha(hexBytes) },
          { path: '.iterx-build/artifacts/iter-builder/arduino-uno/firmware.elf', size: elfBytes.length, sha256: sha(elfBytes) },
        ],
      }));
      return { kind: 'build', job: { state: 'terminal' } };
    },
  } });
  try {
    const r = await cli(['build', '--cwd', proj, '--json'], { ITERX_HOME: home, PATH: process.env.PATH });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json.data.via, 'desktop');
    assert.equal(r.json.data.receipt.state, 'fresh');
    assert.equal(r.json.warnings.some((w) => w.code === 'RECEIPT_NOT_UPDATED'), false);
    assert.equal(existsSync(plat.log), false, 'must NOT compile a second time locally when desktop receipt is valid');
    assert.equal((await verifyReceipt(proj, 'arduino-uno')).ok, true);
    assert.equal(existsSync(join(proj, 'build', 'main.ino.hex')), true);
    assert.equal(existsSync(join(proj, 'build', 'main.ino.elf')), true);

    // Lock contention during adoptDesktopBuild must preserve ok:false and status:'error' (never overwrite status to 'ok'/'warn')
    const { adoptDesktopBuild } = await import('../src/toolchain/compile.mjs');
    const { mergeAdoptedDesktop } = await import('../src/commands/build.mjs');
    const { resolveBoard } = await import('../src/core/boards.mjs');
    const locked = await adoptDesktopBuild(proj, resolveBoard('arduino-uno'), null, async () => {
      throw Object.assign(new Error('locked'), { code: 'LOCK_TIMEOUT', holder: { pid: 12345 } });
    });
    assert.equal(locked?.ok, false);
    assert.equal(locked?.status, 'error');
    assert.equal(locked?.error?.code, 'PROJECT_LOCKED');
    assert.equal(locked?.exitCode, 3);
    const mergedLocked = mergeAdoptedDesktop(locked, { warnings: [{ code: 'RECEIPT_NOT_UPDATED', message: 'stale' }] });
    assert.equal(mergedLocked.ok, false);
    assert.equal(mergedLocked.status, 'error');
    assert.equal(mergedLocked.error?.code, 'PROJECT_LOCKED');
    assert.equal(mergedLocked.exitCode, 3);

    // Tampered desktop artifact sha256 must be rejected and safely fall back to local build
    writeFileSync(join(proj, 'src', 'main.ino'), 'void setup(){}\nvoid loop(){ delay(99); }\n');
    writeFileSync(join(proj, '.iterx-build', 'artifacts', 'iter-builder', 'arduino-uno', 'firmware.hex'), 'tampered');
    const fbBad = await startFakeBridge({ home: tmpHome(), handlers: {
      build: async (b) => {
        const src = await sourceSha256(b.path);
        const artDir = join(b.path, '.iterx-build', 'artifacts', 'iter-builder', 'arduino-uno');
        const hexBytes = Buffer.from('tampered');
        writeFileSync(join(artDir, 'firmware.hex'), hexBytes);
        writeFileSync(join(b.path, '.iterx-build', 'firmware-build-receipt.json'), JSON.stringify({
          schemaVersion: 3, boardId: 'arduino-uno', backend: 'arduino-cli', compilerEngine: 'iterb', purpose: 'device',
          firmwareDigest: src.firmwareDigest, sourceDigest: src.sourceDigest, data: null,
          files: [{ path: '.iterx-build/artifacts/iter-builder/arduino-uno/firmware.hex', size: 1, sha256: '0'.repeat(64) }],
        }));
        return { kind: 'build', job: { state: 'terminal' } };
      },
    } });
    try {
      const homeBad = dirnameOf(fbBad.file);
      await fakeIterbPlatform(homeBad);
      const r2 = await cli(['build', '--cwd', proj, '--json'], { ITERX_HOME: homeBad, PATH: process.env.PATH });
      assert.equal(r2.code, 0, r2.out + r2.err);
      assert.equal(r2.json.data.via, 'desktop+local', 'tampered desktop receipt falls back to local build');
    } finally {
      await fbBad.close();
    }
  } finally {
    await fb.close();
  }
});
