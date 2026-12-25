/**
 * [INPUT]: 依赖离线桌面桥、假串口、假编译器与带有效回执的临时项目。
 * [OUTPUT]: 验证长任务等待、主动停止和断线后不重放，以及允许本地补编的终态。
 * [POS]: 桌面固件桥接回归。通过实际请求与假上传器日志核实没有二次写入。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { call } from '../src/bridge/client.mjs';
import { cli, projectWithReceipt, tmpHome } from './helpers/bridge-cli.mjs';
import { startFakeBridge } from './helpers/fake-bridge.mjs';
import { fakeIterbPlatform, fakeIterbSerial, FAKE_PORT } from './helpers/fake-iterb.mjs';

describe('firmware delivery', () => {
  test('firmware bridge: a quiet task gets one waiting notice and keeps its result', async (t) => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fb = await startFakeBridge({ home, handlers: { build: () => {
      t.mock.timers.tick(12 * 60_000);
      t.mock.timers.tick(70 * 60_000);
      return { kind: 'build' };
    } } });
    try {
      const env = { ITERX_HOME: home };
      const human = await cli(['build', '--cwd', proj], env);
      assert.equal(human.code, 0, human.err);
      assert.equal(human.err.match(/still waiting/ig)?.length, 1, human.err);
      const machine = await cli(['build', '--cwd', proj, '--json'], env);
      assert.equal(machine.json.data.via, 'desktop');
      assert.doesNotMatch(machine.err, /still waiting/i);
    } finally { await fb.close(); }
  });

  test('firmware bridge: caller-supplied HTTP deadline is respected', async () => {
    const home = tmpHome();
    const fb = await startFakeBridge({ home, handlers: { build: () => new Promise(() => {}) } });
    try {
      const r = await call('build', {}, { env: { ITERX_HOME: home }, timeoutMs: 50 });
      assert.equal(r.error.code, 'BRIDGE_TIMEOUT');
    } finally { await fb.close(); }
  });

  test('firmware bridge: an unconfirmed, canceled or stalled build cannot start a second compile', async () => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    const plat = await fakeIterbPlatform(home);
    for (const details of [{ jobId: '123' }, { state: 'terminal', event: { phase: 'canceled' } }, { state: 'terminal', event: { phase: 'failed', error: { kind: 'TIMEOUT' } } }]) {
      const fb = await startFakeBridge({ home, handlers: { build: () => ({ ok: false, error: { code: 'BUILD_FAILED', message: 'desktop build failed', details } }) } });
      try {
        const r = await cli(['build', '--cwd', proj, '--json'], { ITERX_HOME: home, PATH: process.env.PATH });
        assert.equal(r.json.error.code, 'BUILD_FAILED');
        assert.deepEqual(r.json.error.details, details);
        assert.ok(!existsSync(plat.log));
      } finally { await fb.close(); }
    }
  });

  test('desktop tools and scenarios: iterx waits for the desktop to finish, and a caller deadline never advises a blind rerun', async (t) => {
    const home = tmpHome();
    const fb = await startFakeBridge({ home, handlers: { 'tool.run': (b) => ({ name: b.name, projectPath: null, result: 'done' }) } });
    try {
      const timeout = t.mock.method(AbortSignal, 'timeout');
      const ran = await cli(['tool', 'run', 'get_project_info', '--json'], { ITERX_HOME: home });
      assert.equal(ran.code, 0, ran.out + ran.err);
      assert.deepEqual(timeout.mock.calls.map((c) => c.arguments[0]).filter((ms) => ms > 10_000), [], 'no deadline of our own on a running desktop tool');
    } finally { await fb.close(); }
    const slow = await startFakeBridge({ home, handlers: { 'tool.run': () => new Promise(() => {}) } });
    try {
      const r = await call('tool.run', { name: 'x' }, { env: { ITERX_HOME: home }, timeoutMs: 50 });
      assert.equal(r.error.code, 'BRIDGE_TIMEOUT');
      assert.match(r.error.fix, /may still be running/);
      assert.doesNotMatch(r.error.fix, /retry with a larger/);
    } finally { await slow.close(); }
  });

  test('local flash: a quiet upload keeps running without a five-minute cutoff', { skip: process.platform === 'win32' && 'serial discovery fake requires a POSIX script' }, async (t) => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    const plat = await fakeIterbPlatform(home);
    await fakeIterbSerial(home);
    const timeout = t.mock.method(AbortSignal, 'timeout');
    const r = await cli(['flash', '--local', '--cwd', proj, '--json'], { ITERX_HOME: home, PATH: process.env.PATH });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(readFileSync(plat.log, 'utf8'), /^upload /m);
    assert.ok(!timeout.mock.calls.some((c) => c.arguments[0] === 300_000), 'local upload installed a fixed deadline');
  });

  test('local flash: stopping a running upload reports possible partial write and does not restart', { skip: process.platform === 'win32' && 'serial discovery fake requires a POSIX script' }, async () => {
    const home = tmpHome();
    const proj = await projectWithReceipt();
    const plat = await fakeIterbPlatform(home);
    await fakeIterbSerial(home);
    // 假上传器写入启动标记后保持运行。确认它已收到写入请求再停止。
    const program = join(plat.dir, 'cc.mjs');
    writeFileSync(program, readFileSync(program, 'utf8') + '\nawait new Promise(resolve => setTimeout(resolve, 3000));\n');
    const controller = new AbortController();
    const stop = setInterval(() => {
      if (existsSync(plat.log) && readFileSync(plat.log, 'utf8').includes('upload ')) controller.abort();
    }, 20);
    try {
      const r = await cli(['flash', '--local', '--cwd', proj, '--json'], { ITERX_HOME: home, PATH: process.env.PATH }, { signal: controller.signal });
      assert.equal(r.json.error.code, 'CANCELLED', r.out);
      assert.match(r.json.error.message, /partial image/);
      assert.equal(readFileSync(plat.log, 'utf8').match(/^upload /gm)?.length, 1);
    } finally { clearInterval(stop); }
  });

  for (const action of ['flash', 'build']) {
    const skip = action === 'flash' && process.platform === 'win32' && 'serial discovery fake requires a POSIX script';
    for (const outcome of ['disconnect', 'cancel', 'complete']) {
      test(`firmware bridge: ${action} ${outcome} after dispatch never replays locally`, { skip }, async (t) => {
        const home = tmpHome();
        const proj = await projectWithReceipt();
        const plat = await fakeIterbPlatform(home);
        if (action === 'flash') await fakeIterbSerial(home);
        const controller = new AbortController();
        const timeout = t.mock.method(AbortSignal, 'timeout');
        const fb = await startFakeBridge({ home, features: ['flash.artifact'], handlers: {
          devices: () => ({ endpoints: [{ ref: { transport: 'serial', id: FAKE_PORT } }] }),
          [action]: (body, req) => {
            if (outcome === 'disconnect') req.socket.destroy();
            if (outcome === 'cancel') controller.abort();
            return action === 'flash' ? { flashed: true, artifactSha256: body.artifact.sha256 } : { kind: 'build' };
          },
        } });
        try {
          const r = await cli([action, '--cwd', proj, '--json'], { ITERX_HOME: home, PATH: process.env.PATH }, { signal: controller.signal });
          assert.equal(fb.requests.filter((q) => q.action === action).length, 1);
          assert.doesNotMatch(existsSync(plat.log) ? readFileSync(plat.log, 'utf8') : '', /^(?:upload|compile) /m);
          assert.equal(r.json.data.via, 'desktop', r.out);
          if (outcome === 'complete') {
            assert.equal(r.json.ok, true);
            assert.ok(!timeout.mock.calls.some((c) => c.arguments[0] === (action === 'flash' ? 300_000 : 900_000)), 'CLI installed a second deadline for a desktop job');
          } else {
            assert.equal(r.json.error.code, outcome === 'cancel' ? 'CANCELLED' : 'BRIDGE_UNREACHABLE');
            assert.match(r.json.error.fix, /check.*desktop.*before/i);
          }
        } finally { await fb.close(); }
      });
    }
  }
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
