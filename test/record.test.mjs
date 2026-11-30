/**
 * [INPUT]: 依赖 test/helpers/fake-bridge、test/helpers/auth、test/helpers/desktop-contract、src/cli、src/mcp/tools 与 src/commands/record。
 * [OUTPUT]: 验证 iterx record start|status|stop 全流程、项目目录自动识别、--out 相对转绝对路径、参数严格校验、DESKTOP_TOO_OLD 拦截、未录制 stop 错误透传、MCP 三工具及桌面端真实 Zod 合同对照。
 * [POS]: test 的桌面窗口无弹窗高清录屏回归与跨仓桥接合同门禁。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startFakeBridge } from './helpers/fake-bridge.mjs';
import { gateEnv, loggedIn } from './helpers/auth.mjs';
import { loadDesktopContract, issues } from './helpers/desktop-contract.mjs';
import { main } from '../src/cli.mjs';
import { callTool, validateArgs, listTools } from '../src/mcp/tools.mjs';
import { WINDOW_RECORD_FEATURE } from '../src/commands/record.mjs';

const tmpDir = (prefix) => mkdtempSync(join(tmpdir(), prefix));

function makeProject() {
  const dir = tmpDir('iterx-rec-proj-');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'iterx.json'), JSON.stringify({ name: 'rec-demo' }));
  return dir;
}

async function cli(argv, env) {
  let out = '';
  let err = '';
  const io = {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  };
  const code = await main(argv, io, gateEnv(argv, env));
  let json = null;
  try { json = JSON.parse(out.trim().split('\n').pop()); } catch { /* text mode */ }
  return { code, out, err, json };
}

describe('iterx record: CLI usage and strict validation', () => {
  test('missing, unknown, or extra subcommand arguments and start-only flags on stop/status → USAGE exit 2', async () => {
    const env = { ITERX_HOME: tmpDir('iterx-rec-home-') };
    for (const argv of [
      ['record', '--json'],
      ['record', 'pause', '--json'],
      ['record', 'stop', 'extra', '--json'],
      ['record', 'stop', '--fps', '30', '--json'],
      ['record', 'status', '--out', 'a.mp4', '--json'],
    ]) {
      const r = await cli(argv, env);
      assert.equal(r.code, 2, argv.join(' '));
      assert.equal(r.json.error.code, 'USAGE', argv.join(' '));
    }
  });

  test('strict integer and string bounds reject out-of-range or non-integer flags with exit 2', async () => {
    const env = { ITERX_HOME: tmpDir('iterx-rec-home-') };
    for (const bad of [
      ['--fps', '9'],
      ['--fps', '61'],
      ['--fps', '29.97'],
      ['--fps', 'abc'],
      ['--crf', '-1'],
      ['--crf', '36'],
      ['--window', '0'],
      ['--window', '-2'],
      ['--width', '159'],
      ['--width', '3841'],
      ['--height', '159'],
      ['--height', '2161'],
      ['--bitrate', '   '],
      ['--crop', '   '],
    ]) {
      const r = await cli(['record', 'start', ...bad, '--no-launch', '--json'], env);
      assert.equal(r.code, 2, bad.join('='));
      assert.equal(r.json.error.code, 'USAGE', bad.join('='));
    }
  });

  test('nonexistent --project fails fast with PATH_NOT_FOUND exit 1 before bridge discovery', async () => {
    const home = tmpDir('iterx-rec-home-');
    const r = await cli(['record', 'start', '--project', join(home, 'missing-proj'), '--no-launch', '--json'], { ITERX_HOME: home });
    assert.equal(r.code, 1);
    assert.equal(r.json.error.code, 'PATH_NOT_FOUND');
  });
});

describe('iterx record: CLI start / status / stop lifecycle and bridge negotiation', () => {
  test('full flow: auto-detects project root from subdirectory, omits unset fields, checks status, prevents duplicate start, stops cleanly', async () => {
    const home = tmpDir('iterx-rec-home-');
    const proj = makeProject();
    const realProj = realpathSync(proj);
    const fb = await startFakeBridge({ home, features: [WINDOW_RECORD_FEATURE] });
    try {
      const env = { ITERX_HOME: home };
      // 启动前查询状态：recording=false
      const idle = await cli(['record', 'status', '--json'], env);
      assert.equal(idle.code, 0, idle.out + idle.err);
      assert.deepEqual(idle.json.data, { recording: false });

      // 在项目子目录内启动且未传 --project / --window / --out：自动传入 realpath 项目根，crf=0 严格保留，未传字段绝不发 null/undefined
      const started = await cli(['record', 'start', '--cwd', join(proj, 'src'), '--fps', '30', '--crf', '0', '--json'], env);
      assert.equal(started.code, 0, started.out + started.err);
      const startReq = fb.requests.find((q) => q.action === 'record.start');
      assert.deepEqual(startReq.body, { path: realProj, fps: 30, crf: 0 });
      assert.equal(started.json.data.recording, true);
      assert.equal(started.json.data.outputPath, join(realProj, 'exports', 'recordings', 'iterx-fake.mp4'));
      assert.equal(started.json.data.fps, 30);

      // 录制中查询状态
      const active = await cli(['record', 'status', '--json'], env);
      assert.equal(active.code, 0);
      assert.equal(active.json.data.recording, true);
      assert.equal(active.json.data.encodedFrames, 15);

      // 重复启动透传桌面端 RECORD_ALREADY_ACTIVE（退出码 1）
      const dup = await cli(['record', 'start', '--cwd', proj, '--json'], env);
      assert.equal(dup.code, 1);
      assert.equal(dup.json.error.code, 'RECORD_ALREADY_ACTIVE');

      // 停止录屏并返回完整编码统计
      const stopped = await cli(['record', 'stop', '--json'], env);
      assert.equal(stopped.code, 0, stopped.out + stopped.err);
      assert.equal(stopped.json.data.recording, false);
      assert.equal(stopped.json.data.outputPath, join(realProj, 'exports', 'recordings', 'iterx-fake.mp4'));
      assert.equal(stopped.json.data.width, 1280);
      assert.equal(stopped.json.data.height, 720);
      assert.equal(stopped.json.data.fps, 30);
      assert.equal(stopped.json.data.durationMs, 1200);
      assert.equal(stopped.json.data.encodedFrames, 36);
      assert.equal(stopped.json.data.sizeBytes, 204800);
    } finally {
      await fb.close();
    }
  });

  test('resolves -o relative to --cwd, omits project path when --window is given outside a project, and formats human text', async () => {
    const home = tmpDir('iterx-rec-home-');
    const work = tmpDir('iterx-rec-work-');
    const fb = await startFakeBridge({ home, features: [WINDOW_RECORD_FEATURE] });
    try {
      const env = { ITERX_HOME: home };
      const startHuman = await cli([
        'record', 'start',
        '-o', 'clips/capture.mp4',
        '--window', '5',
        '--fps', '60',
        '--bitrate', '8M',
        '--width', '1920',
        '--height', '1080',
        '--crop', '#sim-stage',
        '--cwd', work,
      ], env);
      assert.equal(startHuman.code, 0, startHuman.out + startHuman.err);
      const expectedOut = resolve(work, 'clips/capture.mp4');
      const req = fb.requests.find((q) => q.action === 'record.start');
      assert.deepEqual(req.body, {
        outputPath: expectedOut,
        windowId: 5,
        fps: 60,
        bitrate: '8M',
        width: 1920,
        height: 1080,
        cropSelector: '#sim-stage',
      });
      assert.match(startHuman.out, /window 5/);
      assert.match(startHuman.out, /60 fps/);
      assert.ok(startHuman.out.includes(expectedOut));

      const stopHuman = await cli(['record', 'stop'], env);
      assert.equal(stopHuman.code, 0);
      assert.ok(stopHuman.out.includes(expectedOut));
      assert.match(stopHuman.out, /1920x1080/);
      assert.match(stopHuman.out, /204800 bytes/);
    } finally {
      await fb.close();
    }
  });

  test('DESKTOP_TOO_OLD intercepts start, status and stop when the running desktop lacks window.record', async () => {
    const home = tmpDir('iterx-rec-home-');
    const fb = await startFakeBridge({ home }); // 旧桌面：既无 window.record 也无 record.* action
    try {
      const env = { ITERX_HOME: home };
      for (const sub of ['start', 'status', 'stop']) {
        const r = await cli(['record', sub, '--json'], env);
        assert.equal(r.code, 3, sub);
        assert.equal(r.json.error.code, 'DESKTOP_TOO_OLD', sub);
        assert.match(r.json.error.fix, /Update and restart/i);
      }
      assert.equal(fb.requests.some((q) => q.action.startsWith('record.')), false);
    } finally {
      await fb.close();
    }
  });

  test('stop when not recording propagates RECORD_NOT_ACTIVE; stop/status never auto-launch; start launches desktop unless --no-launch', async () => {
    const home = tmpDir('iterx-rec-home-');
    const fb = await startFakeBridge({ home, features: [WINDOW_RECORD_FEATURE] });
    try {
      const notRec = await cli(['record', 'stop', '--json'], { ITERX_HOME: home });
      assert.equal(notRec.code, 1);
      assert.equal(notRec.json.error.code, 'RECORD_NOT_ACTIVE');
      assert.equal(notRec.json.error.fix, 'iterx record start');
    } finally {
      await fb.close();
    }

    // 离线时 stop / status / start --no-launch 均不拉起桌面端，直接返回退出码 3
    const offlineHome = tmpDir('iterx-rec-offline-');
    const marker = join(offlineHome, 'launched');
    const launchCmd = `"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], '')" "${marker}"`;
    const offlineEnv = { ITERX_HOME: offlineHome, ITERX_DESKTOP_LAUNCH_CMD: launchCmd, PATH: process.env.PATH };

    for (const argv of [
      ['record', 'stop', '--json'],
      ['record', 'status', '--json'],
      ['record', 'start', '--no-launch', '--json'],
    ]) {
      const r = await cli(argv, offlineEnv);
      assert.equal(r.code, 3, argv.join(' '));
      assert.equal(existsSync(marker), false, `${argv.join(' ')} must not launch desktop`);
    }

    // 未传 --no-launch 时 start 自动拉起桌面端并等待桥接就绪
    let late;
    let stop = false;
    const bridgeAfterLaunch = (async () => {
      while (!stop && !existsSync(marker)) await new Promise((r) => setTimeout(r, 20));
      if (!stop) late = await startFakeBridge({ home: offlineHome, features: [WINDOW_RECORD_FEATURE] });
    })();
    try {
      const r = await cli(['record', 'start', '--wait-timeout', '5000', '--json'], offlineEnv);
      assert.equal(r.code, 0, r.out + r.err);
      assert.equal(existsSync(marker), true);
      assert.equal(r.json.data.recording, true);
    } finally {
      stop = true;
      await bridgeAfterLaunch;
      await late?.close();
    }
  });
});

describe('MCP window recording tools', () => {
  test('record_window_start / record_window_status / record_window_stop require login, validate schemas, and execute via bridge', async () => {
    const dir = tmpDir('iterx-rec-mcp-');
    const proj = makeProject();
    const realProj = realpathSync(proj);
    const loggedOut = { ...process.env, ITERX_HOME: join(dir, 'out'), ITERX_TOKEN: '' };
    const authHome = join(dir, 'in');
    const authEnv = loggedIn({ ...process.env, ITERX_HOME: authHome, ITERX_TOKEN: '' });

    // account 层级校验
    for (const name of ['record_window_start', 'record_window_status', 'record_window_stop']) {
      const tool = listTools().find((t) => t.name === name);
      assert.ok(tool, `missing MCP tool ${name}`);
      assert.equal(tool._meta['iterx/tier'], 'account');
      const denied = await callTool(name, {}, { env: loggedOut, cwd: dir });
      assert.equal(denied.isError, true);
      assert.equal(denied.structuredContent.error.code, 'LOGIN_REQUIRED');
    }

    // JSON Schema 参数边界校验
    const startSchema = listTools().find((t) => t.name === 'record_window_start').inputSchema;
    assert.match(validateArgs(startSchema, { fps: 5 }), /fps/);
    assert.match(validateArgs(startSchema, { crf: 40 }), /crf/);
    assert.match(validateArgs(startSchema, { windowId: 0 }), /windowId/);
    assert.match(validateArgs(startSchema, { width: 100 }), /width/);
    assert.match(validateArgs(startSchema, { height: 4000 }), /height/);
    assert.match(validateArgs(startSchema, { extra: true }), /unknown/);

    const fb = await startFakeBridge({ home: authHome, features: [WINDOW_RECORD_FEATURE] });
    try {
      // 以 "-" 开头的文件名与选择器经 --opt=value 投影不会被误解析为 flag
      const started = await callTool('record_window_start', {
        outputPath: '-clip.webm',
        project: proj,
        windowId: 3,
        fps: 24,
        crf: 18,
        bitrate: '4M',
        width: 1280,
        height: 720,
        cropSelector: '.viewport',
        noLaunch: true,
      }, { env: authEnv, cwd: dir });
      assert.equal(started.isError, false, JSON.stringify(started.structuredContent));
      const req = fb.requests.find((q) => q.action === 'record.start');
      assert.deepEqual(req.body, {
        outputPath: resolve(dir, '-clip.webm'),
        path: realProj,
        windowId: 3,
        fps: 24,
        crf: 18,
        bitrate: '4M',
        width: 1280,
        height: 720,
        cropSelector: '.viewport',
      });
      assert.equal(started.structuredContent.data.recording, true);

      const status = await callTool('record_window_status', {}, { env: authEnv, cwd: dir });
      assert.equal(status.isError, false);
      assert.equal(status.structuredContent.data.recording, true);
      assert.equal(status.structuredContent.data.windowId, 3);

      const stopped = await callTool('record_window_stop', {}, { env: authEnv, cwd: dir });
      assert.equal(stopped.isError, false);
      assert.equal(stopped.structuredContent.data.recording, false);
      assert.equal(stopped.structuredContent.data.outputPath, resolve(dir, '-clip.webm'));
      assert.equal(stopped.structuredContent.data.sizeBytes, 204800);
    } finally {
      await fb.close();
    }
  });
});

const DESKTOP_REPO = process.env.ITERX_DESKTOP_REPO;
test('contract: record.start / record.status / record.stop requests and responses match the desktop bridge Zod schemas', {
  skip: DESKTOP_REPO ? false : 'set ITERX_DESKTOP_REPO=<iterxAI checkout with packages/shared/src/ipc/iterx-cli-bridge-contract.ts>',
}, async () => {
  const c = await loadDesktopContract(DESKTOP_REPO);
  assert.ok(c, `${DESKTOP_REPO} has no iterx-cli-bridge-contract.ts`);
  assert.ok(c.ITERX_CLI_BRIDGE_FEATURES.includes(WINDOW_RECORD_FEATURE));
  for (const a of ['record.start', 'record.stop', 'record.status']) {
    assert.ok(c.ITERX_CLI_BRIDGE_ACTIONS.includes(a), a);
  }

  const home = tmpDir('iterx-rec-contract-');
  const proj = makeProject();
  const fb = await startFakeBridge({ home, features: [WINDOW_RECORD_FEATURE] });
  try {
    const env = { ITERX_HOME: home };

    // 1) 空闲状态回执校验
    const idle = await cli(['record', 'status', '--json'], env);
    assert.equal(issues(c.IterxCliBridgeRecordStatusDataSchema, idle.json.data), null);

    // 2) 最小参数启动（仅自动推导项目根）与响应校验
    const minStart = await cli(['record', 'start', '--cwd', proj, '--json'], env);
    const minReq = fb.requests.findLast((q) => q.action === 'record.start');
    assert.equal(issues(c.IterxCliBridgeRecordStartArgsSchema, minReq.body), null);
    assert.equal(issues(c.IterxCliBridgeRecordStatusDataSchema, minStart.json.data), null);

    // 3) 录制中状态与停止回执校验
    const active = await cli(['record', 'status', '--json'], env);
    assert.equal(issues(c.IterxCliBridgeRecordStatusDataSchema, active.json.data), null);
    const minStop = await cli(['record', 'stop', '--json'], env);
    assert.equal(issues(c.IterxCliBridgeRecordStopDataSchema, minStop.json.data), null);

    // 4) 全参数启动请求体校验
    const fullStart = await cli([
      'record', 'start',
      '--out', 'full.mp4',
      '--project', proj,
      '--window', '2',
      '--fps', '60',
      '--crf', '0',
      '--bitrate', '10M',
      '--width', '1920',
      '--height', '1080',
      '--crop', '#workspace-root',
      '--cwd', proj,
      '--json',
    ], env);
    const fullReq = fb.requests.findLast((q) => q.action === 'record.start');
    assert.equal(issues(c.IterxCliBridgeRecordStartArgsSchema, fullReq.body), null);
    assert.equal(issues(c.IterxCliBridgeRecordStatusDataSchema, fullStart.json.data), null);
    const fullStop = await cli(['record', 'stop', '--json'], env);
    assert.equal(issues(c.IterxCliBridgeRecordStopDataSchema, fullStop.json.data), null);
  } finally {
    await fb.close();
  }
});
