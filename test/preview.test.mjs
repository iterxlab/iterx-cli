/**
 * [INPUT]: 依赖 node:test、preview 纯函数、CLI 测试入口和假桥接。
 * [OUTPUT]: 验证 SVG 确定性、资产匹配，以及网页预览的 ui.serve 委托、sim/connection → #/stage/connection 路由归一（CLI-032）与 ITERX_NO_BRIDGE=1 跳过旧桌面桥接回落无头运行时（CLI-068）。
 * [POS]: test 的预览回归；浏览器工作台和静态渲染分别验证。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/** preview/render 模块测试：布局确定性、资产匹配、render 命令、preview 经桥接 ui.serve 打开桌面端网页工作台。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadModel } from '../src/preview/model.mjs';
import { layoutModel, renderSvg } from '../src/preview/layout.mjs';
import { matchAsset } from '../src/preview/assets.mjs';
import { startFakeBridge } from './helpers/fake-bridge.mjs';
import { makeFakeRuntime } from './helpers/fake-runtime.mjs';
import { stopRuntime } from '../src/bridge/runtime.mjs';
import { main } from '../src/cli.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { run as renderRun } from '../src/commands/render.mjs';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'iterx-preview-'));
  mkdirSync(join(dir, 'docs')); mkdirSync(join(dir, 'board')); mkdirSync(join(dir, 'sim'));
  writeFileSync(join(dir, 'iterx.json'), JSON.stringify({ name: 'blink-demo', firmware: { boardId: 'arduino-uno' } }));
  writeFileSync(join(dir, 'docs', '01-selection.json'), JSON.stringify({ items: [{ id: 'arduino-uno', qty: 1 }, { id: 'dht22', sku_id: 'dht22-mod', qty: 1 }], connections: [] }));
  writeFileSync(join(dir, 'board', 'netlist.json'), JSON.stringify({
    version: '2.0.0',
    components: [{ ref: 'U1', model: 'Arduino Uno', kind: 'mcu', slug: 'arduino-uno' }, { ref: 'S1', model: 'DHT22', kind: 'sensor', slug: 'dht22' }, { ref: 'D1', model: 'LED', kind: 'led' }],
    nets: [
      { name: '5V', kind: 'power', pins: ['U1.5V', 'S1.VCC'] },
      { name: 'GND', kind: 'ground', pins: ['U1.GND', 'S1.GND', 'D1.K'] },
      { id: 'n3', name: 'DATA', endpoints: [{ id: 'a', binding: { componentRef: 'U1', partPinId: 'D2' } }, { id: 'b', binding: { componentRef: 'S1', partPinId: 'DATA' } }] },
      { name: 'BAD', pins: ['U1.D3', 'X9.IN'] },
    ],
  }));
  return dir;
}
const io = () => { const out = []; return { out, io: { stdout: { write: (s) => out.push(s) }, stderr: { write: () => {} } } }; };

test('model: parses v1 pins and v2 endpoints, reports issues', () => {
  const dir = fixture();
  try {
    const m = loadModel(dir);
    assert.equal(m.name, 'blink-demo');
    assert.equal(m.boardId, 'arduino-uno');
    assert.deepEqual(m.components.find((c) => c.ref === 'U1').pins, ['5V', 'GND', 'D2', 'D3']);
    assert.equal(m.selection.length, 2);
    assert.ok(m.issues.some((i) => i.code === 'UNKNOWN_COMPONENT'));
    assert.ok(m.issues.some((i) => i.code === 'NET_UNDERCONNECTED'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('render: deterministic SVG (byte-identical across runs)', () => {
  const dir = fixture();
  try {
    const assets = [{ stem: 'dht22', svg: null, image: true, i: 0 }];
    const a = renderSvg(layoutModel(loadModel(dir), { assets }));
    const b = renderSvg(layoutModel(loadModel(dir), { assets }));
    assert.equal(a, b);
    assert.match(a, /^<svg /);
    assert.match(a, /data-net="n3"/);
    assert.match(a, />DATA</);
    assert.ok(!/NaN|undefined/.test(a), 'no NaN/undefined in geometry');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('assets: exact stem beats substring, generic short stems ignored', () => {
  const idx = [{ stem: 'arduinouno', svg: 'a', image: true, i: 0 }, { stem: 'arduinounoboard', svg: 'b', image: true, i: 1 }, { stem: 'led', svg: 'c', image: true, i: 2 }];
  assert.equal(matchAsset(['arduino-uno'], idx).svg, 'a');
  assert.equal(matchAsset(['Arduino Uno Board R3'], idx).svg, 'b');
  assert.equal(matchAsset(['ledstrip'], idx), null);
  assert.equal(matchAsset(['LED'], idx).svg, 'c');
});

test('render command writes file and returns envelope', async () => {
  const dir = fixture();
  try {
    const { io: cio } = io();
    const env = await renderRun({ argv: ['--out', 'out/wiring.svg'], flags: {}, cwd: dir, env: { ITERX_SIM_ASSETS_DIR: '' }, io: cio, json: true });
    assert.equal(env.ok, true);
    assert.equal(env.status, 'warn');
    const svg = readFileSync(join(dir, 'out', 'wiring.svg'), 'utf8');
    assert.equal(env.data.bytes, Buffer.byteLength(svg));
    const env2 = await renderRun({ argv: ['--out', 'out/w2.svg'], flags: {}, cwd: dir, env: { ITERX_SIM_ASSETS_DIR: '' }, io: cio, json: true });
    assert.equal(env2.data.sha256, env.data.sha256);
    const bad = await renderRun({ argv: ['--out', 'x.svg', '--view', 'pcb'], flags: {}, cwd: dir, env: {}, io: cio, json: true });
    assert.equal(bad.exitCode, 2);
    const none = await renderRun({ argv: ['--out', 'x.svg'], flags: {}, cwd: tmpdir(), env: {}, io: cio, json: true });
    assert.equal(none.error.code, 'NOT_A_PROJECT');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function cli(argv, env) {
  let out = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
  const code = await main(argv, io, gateEnv(argv, env));
  return { code, json: JSON.parse(out.trim().split('\n').pop()) };
}

test('preview asks the desktop web host for the stage URL via ui.serve', async () => {
  const dir = fixture();
  const home = mkdtempSync(join(tmpdir(), 'iterx-preview-home-'));
  const fb = await startFakeBridge({ home, handlers: {
    'ui.serve': (b) => ({ url: `http://127.0.0.1:9/?iterxWebHost=t#/stage/${b.stage}?project=${encodeURIComponent(b.path)}`, stage: b.stage }),
  } });
  try {
    const r = await cli(['preview', dir, '--stage', 'code', '--json'], { ITERX_HOME: home });
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.data.stage, 'code');
    assert.match(r.json.data.url, /^http:\/\/127\.0\.0\.1:9\/\?iterxWebHost=t#\/stage\/code\?project=/);
    const req = fb.requests.find((x) => x.action === 'ui.serve');
    assert.equal(req.body.stage, 'code');
    assert.equal(req.body.path, realpathSync(dir));
    const def = await cli(['preview', dir, '--json'], { ITERX_HOME: home });
    assert.equal(def.json.data.stage, 'sim');
    assert.match(def.json.data.url, /#\/stage\/connection\?project=/, 'CLI-032: --stage sim must open #/stage/connection, never non-existent #/stage/sim');
    const conn = await cli(['preview', dir, '--stage', 'connection', '--json'], { ITERX_HOME: home });
    assert.equal(conn.code, 0, JSON.stringify(conn.json));
    assert.equal(conn.json.data.stage, 'connection');
    assert.match(conn.json.data.url, /#\/stage\/connection\?project=/);
    assert.equal(fb.requests.at(-1).body.stage, 'sim', 'desktop/runtime WEB_HOST_STAGES keys use sim for /stage/connection');
    const st = await cli(['preview', dir, '--stage', 'structure', '--json'], { ITERX_HOME: home });
    assert.equal(st.code, 0, JSON.stringify(st.json));
    assert.equal(st.json.data.stage, 'structure');
    assert.match(st.json.data.url, /#\/stage\/structure\?project=/);
  } finally {
    await fb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview: bad stage is a usage error, old desktop maps to DESKTOP_TOO_OLD, offline --no-launch exits 3', async () => {
  const dir = fixture();
  const home = mkdtempSync(join(tmpdir(), 'iterx-preview-home-'));
  try {
    const bad = await cli(['preview', dir, '--stage', 'wiring', '--json'], { ITERX_HOME: home });
    assert.equal(bad.code, 2);
    const offline = await cli(['preview', dir, '--no-launch', '--json'], { ITERX_HOME: home });
    assert.equal(offline.code, 3);
    const fb = await startFakeBridge({ home });
    try {
      const old = await cli(['preview', dir, '--json'], { ITERX_HOME: home });
      assert.equal(old.code, 3);
      assert.equal(old.json.error.code, 'DESKTOP_TOO_OLD');
    } finally { await fb.close(); }
    const none = await cli(['preview', tmpdir(), '--no-launch', '--json'], { ITERX_HOME: home });
    assert.equal(none.json.error.code, 'NOT_A_PROJECT');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI-068: ITERX_NO_BRIDGE=1 makes preview skip a running old desktop (missing project.wiring-v2) and fall back to headless runtime', async () => {
  const dir = fixture();
  const home = mkdtempSync(join(tmpdir(), 'iterx-preview-nobridge-'));
  const rt = await makeFakeRuntime({ version: '1.2.3' });
  const fb = await startFakeBridge({ home, wiringV2: false });
  const env = { ITERX_HOME: home, ITERX_NO_BRIDGE: '1', ITERX_RUNTIME_DIR: rt.dir };
  try {
    const r = await cli(['preview', dir, '--stage', 'sim', '--json'], env);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.data.host, 'runtime');
    assert.match(r.json.data.url, /#\/stage\/connection\?path=/);
    assert.equal(fb.requests.length, 0, 'ITERX_NO_BRIDGE=1 must skip desktop bridge discovery completely');

    const noLaunch = await cli(['preview', dir, '--no-launch', '--json'], env);
    assert.equal(noLaunch.code, 3, JSON.stringify(noLaunch.json));
    assert.equal(noLaunch.json.error.code, 'BRIDGE_DISABLED');

    const desktopFlag = await cli(['preview', dir, '--desktop', '--json'], { ...env, ITERX_DESKTOP_LAUNCH_CMD: 'exit 0' });
    assert.equal(desktopFlag.code, 3, JSON.stringify(desktopFlag.json));
    assert.equal(desktopFlag.json.error.code, 'BRIDGE_DISABLED');
    assert.equal(fb.requests.length, 0, 'desktop bridge must remain untouched under ITERX_NO_BRIDGE=1');
  } finally {
    await stopRuntime(env);
    rt.cleanup();
    await fb.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
    await rm(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
  }
});
