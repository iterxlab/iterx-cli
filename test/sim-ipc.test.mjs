/**
 * [INPUT]: 依赖 node:test、src/cli.mjs、src/sim/iterb-sim.mjs（scenarioText/validatePlan）、
 *          src/bridge/runtime.mjs（stopRuntime）、src/project/migrate.mjs、test/helpers/fake-bridge.mjs、test/helpers/fake-runtime.mjs、
 *          test/helpers/fake-iterb-sim.mjs 与 test/helpers/auth.mjs。
 * [OUTPUT]: 验证 `iterx sim` 与桌面端/运行时的桥接与工作区 IPC 契约：
 *           1) `iterx sim facts` / `iterx sim preview-tests` 经工作区 IPC（project:simulation-facts / project:preview-simulation-tests）路由与 cli-core Schema 校验；
 *           2) `iterx sim run --plan` 在线桥接 `sim.scenario`（不持本地项目写锁、`--local` 与旧桌面回落、终端短摘要与 `--json` 完整回执）；
 *           4) `scenarioText` / `validatePlan` 对 `runs` / `changes` 节奏断言经 `simRhythmSpecText` 格式化。
 * [POS]: test 的仿真桌面桥接与工作区 IPC 回归，从 sim.test.mjs 拆出以保持单文件 <= 800 行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 ../CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { validatePlan, scenarioText } from '../src/sim/iterb-sim.mjs';
import { stopRuntime } from '../src/bridge/runtime.mjs';
import { migrateProjectWiring } from '../src/project/migrate.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { startFakeBridge } from './helpers/fake-bridge.mjs';
import { makeFakeRuntime } from './helpers/fake-runtime.mjs';
import { fakeSimulation } from './helpers/fake-iterb-sim.mjs';

const FIXTURE = new URL('./fixtures/nano-button-counter/', import.meta.url);

async function runCli(args, env = {}) {
  let out = '';
  let err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main([...args, '--json'], io, gateEnv(args, { ...process.env, ITERX_NO_BRIDGE: '1', ITERX_PROGRESS: '0', ...env }));
  return { code, env: JSON.parse(out.trim().split('\n').pop()), err };
}

async function nanoProject() {
  const dir = join(mkdtempSync(join(tmpdir(), 'iterx-sim-ipc-')), 'nano');
  await cp(FIXTURE, dir, { recursive: true });
  await migrateProjectWiring(dir);
  return dir;
}

const writePlan = (dir, plan, name = 'sim/plan.json') => {
  mkdirSync(join(dir, 'sim'), { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(plan));
  return name;
};

const counterWorld = (displayOn = true) => {
  const data = Buffer.alloc(1024);
  data.fill(0xff, 300, 340);
  const frame = { format: 'mono1-msb-rows', width: 128, height: 64, sha256: 'b'.repeat(64), data: data.toString('base64'), on: displayOn, inverted: false };
  const state = { on: displayOn, inverted: false, allOn: false, frame };
  return { serial: '0\r\n1\r\n', device: (id, path) => (id === 'oled-ssd1306' ? state[path] ?? null : null), pin: () => 1 };
};

const PRESS_PLAN = {
  steps: [
    { action: 'wait', duration_ms: 300 },
    { action: 'press', component_ref: 'button-increment', duration_ms: 300, expect: [{ ref: 'oled-ssd1306', path: 'display_on', equals: true }] },
    { action: 'release', component_ref: 'button-increment', duration_ms: 200 },
  ],
  serial_expect: [{ text: '1', count: 1 }],
};

test('sim run --plan routes to the desktop scenario service when the bridge advertises sim.scenario, without holding the project lock; --local and older desktops run here', async (t) => {
  const dir = await nanoProject();
  const home = mkdtempSync(join(tmpdir(), 'iterx-sim-bridge-'));
  const fake = fakeSimulation(counterWorld());
  t.after(fake.restore);
  const plan = writePlan(dir, PRESS_PLAN);
  const seen = [];
  const fb = await startFakeBridge({ home, features: ['sim.scenario'], handlers: {
    'sim.scenario': (b) => {
      seen.push({ path: b.path, plan: b.plan, lockHeld: existsSync(join(b.path, '.iterx', 'project.lock')) });
      return { ok: false, status: 'error', data: { path: b.path, kind: 'completed', verdict: 'failed' }, error: { code: 'SIMULATION_SCENARIO_FAILED', message: 'LED1.value 期望 255，实际 0' }, warnings: [], exitCode: 4 };
    },
  } });
  try {
    const env = { ITERX_HOME: home, ITERX_NO_BRIDGE: '' };
    const r = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir], env);
    assert.equal(r.code, 4, JSON.stringify(r.env));
    assert.equal(r.env.error.code, 'SIMULATION_SCENARIO_FAILED');
    assert.equal(r.env.data.via, 'desktop');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].path, realpathSync(dir));
    assert.deepEqual(seen[0].plan, PRESS_PLAN);
    assert.equal(seen[0].lockHeld, false, 'the desktop takes the same project lock; the CLI must not hold it while calling');
    assert.equal(fake.calls.filter((c) => c.kind === 'simulate').length, 0, 'nothing simulated locally');
    const local = await runCli(['sim', 'run', '--plan', plan, '--local', '--cwd', dir], env);
    assert.equal(local.code, 0, JSON.stringify(local.env));
    assert.equal(local.env.data.via, 'local');
    assert.equal(seen.length, 1);
  } finally { await fb.close(); }
  const old = await startFakeBridge({ home, features: ['tool.run.threadless'] });
  try {
    const r = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir], { ITERX_HOME: home, ITERX_NO_BRIDGE: '' });
    assert.equal(r.code, 0, JSON.stringify(r.env));
    assert.equal(r.env.data.via, 'local');
    assert.ok(!old.requests.some((q) => q.action === 'sim.scenario' || q.action === 'sim.run'));
  } finally { await old.close(); }
});

test('sim run --plan via the desktop prints a short human summary on a terminal, not the raw result JSON; --json keeps the full result', async () => {
  const dir = await nanoProject();
  const home = mkdtempSync(join(tmpdir(), 'iterx-sim-human-'));
  const plan = writePlan(dir, PRESS_PLAN);
  const lines = ['ESP-ROM:esp32c3-api1-20210207', 'trae:boot', 'trae:ready', 'trae:face=idle', 'trae:button', 'trae:theme=1'];
  const scenario = {
    verdict: 'passed', elapsedMs: 4200,
    steps: [
      { index: 0, action: 'wait', serialText: lines.slice(0, 4).join('\n') + '\n', assertions: [{ ref: 'U1', path: 'serial.text', contains: 'ready', actual: true, passed: true }] },
      { index: 1, action: 'press', serialText: 'trae:button\ntrae:theme=1\n', assertions: [{ ref: 'LED1', path: 'changed', expected: true, actual: true, passed: true }] },
    ],
    serial: { lines, assertions: [{ text: 'trae:ready', expected: 1, actual: 1, passed: true }, { text: 'trae:button', expected: 1, actual: 1, passed: true }] },
  };
  const filler = Array.from({ length: 400 }, (_, i) => ({ id: `m${i}`, state: 'active', drivers: [] }));
  const fb = await startFakeBridge({ home, features: ['sim.scenario'], handlers: {
    'sim.scenario': (b) => ({ ok: true, status: 'ok', data: { path: b.path, kind: 'completed', verdict: 'passed', runtime: { engine: 'iterb', family: 'esp32', mode: 'firmware', boardRef: 'U1', modules: filler }, scenario }, warnings: [] }),
  } });
  try {
    let out = '';
    const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
    const code = await main(['sim', 'run', '--plan', plan, '--cwd', dir], io, gateEnv(['sim', 'run'], { ...process.env, ITERX_HOME: home, ITERX_NO_BRIDGE: '', ITERX_PROGRESS: '0' }));
    assert.equal(code, 0, out);
    assert.ok(!out.trimStart().startsWith('{'), `terminal output must not be raw JSON:\n${out.slice(0, 300)}`);
    assert.ok(out.split('\n').length < 25, `summary must be short, got ${out.split('\n').length} lines`);
    assert.match(out, /passed/);
    assert.match(out, /iterb/);
    assert.match(out, /desktop/);
    assert.match(out, /4\/4 assertions passed/);
    assert.match(out, /trae:face=idle/);
    assert.match(out, /trae:theme=1/);
    const json = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir], { ITERX_HOME: home, ITERX_NO_BRIDGE: '' });
    assert.equal(json.code, 0);
    assert.equal(json.env.data.via, 'desktop');
    assert.equal(json.env.data.runtime.modules.length, 400, '--json keeps the full desktop result');
    assert.equal(json.env.data.text, undefined, '--json strips the human summary');
  } finally { await fb.close(); }
});

test('scenarioText & validatePlan: runs and changes rhythm assertions format with simRhythmSpecText (never "expected undefined")', () => {
  const bad = validatePlan({ steps: [] });
  assert.match(bad.error.error.fix, /runs\|changes/);
  const text = scenarioText({
    head: 'sim plan: failed',
    scenario: {
      elapsedMs: 1200,
      steps: [
        {
          index: 0,
          assertions: [
            {
              ref: 'BZ1', path: 'intervals', passed: false, actual: { kind: 'runs', runs: [] },
              runs: { count: 3, onMs: { min: 450, max: 550 }, source: '响 3 声每声 0.5 秒' },
            },
            {
              ref: 'OLED1', path: 'display_frame_digest', passed: false, actual: { kind: 'changes', changesMs: [] },
              changeTimes: { count: { min: 2, max: 4 }, intervalMs: { min: 200, max: 400 }, source: '每秒刷新 2-4 次' },
            },
          ],
        },
      ],
      serial: { lines: [], assertions: [] },
    },
  });
  assert.doesNotMatch(text, /expected undefined/);
  assert.match(text, /共 3 段/);
  assert.match(text, /450–550ms/);
  assert.match(text, /共 2–4 次/);
  assert.match(text, /200–400ms/);
});

test('scenarioText lists every failed assertion, not just the first eight', () => {
  const text = scenarioText({ head: 'h', scenario: { steps: [{ index: 0, assertions: Array.from({ length: 11 }, (_, k) => ({ ref: `LED${k}`, path: 'on', expected: true, actual: false, passed: false })) }], serial: { lines: [], assertions: [] } } });
  assert.match(text, /LED10\.on/);
});

test('sim facts & sim preview-tests: route via workspace IPC and validate against cli-core schemas', async () => {
  const dir = await nanoProject();
  const home = mkdtempSync(join(tmpdir(), 'iterx-sim-facts-home-'));
  const rt = await makeFakeRuntime({ version: '9.9.9' });
  const env = { ITERX_HOME: home, ITERX_RUNTIME_DIR: rt.dir, ITERX_NO_BRIDGE: '1' };
  const sampleFacts = {
    controllerRef: 'nano-mcu',
    inputs: [{ ref: 'button-increment', control: 'press', kind: 'press' }],
    observables: [{
      ref: 'oled-ssd1306', path: 'display_on', kind: 'boolean', meaning: '屏幕是否点亮',
      forms: ['equals', 'differsFromControl', 'sameAsControl', 'observe'], ever: true,
      example: { ref: 'oled-ssd1306', path: 'display_on', equals: true },
    }],
    displays: [{ ref: 'oled-ssd1306', width: 128, height: 64, mapCell: 8 }],
    peers: { ble: false, wifi: false, mqtt: false },
  };
  try {
    rt.scriptIpc(home, {
      'project:open': { value: { status: 'opened', path: realpathSync(dir) } },
      'project:simulation-facts': { value: { facts: sampleFacts } },
      'project:preview-simulation-tests': { value: { ok: true, warnings: [{ code: 'SIM_TEST_HINT', message: 'check timing' }] } },
    });

    const factsRes = await runCli(['sim', 'facts', '--cwd', dir], env);
    assert.equal(factsRes.code, 0, JSON.stringify(factsRes.env));
    assert.equal(factsRes.env.data.via, 'runtime');
    assert.equal(factsRes.env.data.facts.controllerRef, 'nano-mcu');
    assert.equal(factsRes.env.data.facts.inputs.length, 1);

    // 新桌面端多给的字段：能否按下、最短保持、上电稳定时间，以及没接好的输入
    const newerFacts = {
      ...sampleFacts,
      inputs: [{ ...sampleFacts.inputs[0], pressable: true, minHoldMs: 220, readyAfterMs: 500 }],
      unrouted: [{ ref: 'U2', control: 'motion', reason: '没有接到主控' }],
      inputGaps: [{ ref: 'U3', reason: '没有供电' }],
    };
    rt.scriptIpc(home, {
      'project:simulation-facts': { value: { facts: newerFacts } },
      'project:preview-simulation-tests': { value: { ok: true, warnings: [{ code: 'SIM_TEST_HINT', message: 'check timing' }] } },
    });
    const newerRes = await runCli(['sim', 'facts', '--cwd', dir], env);
    assert.equal(newerRes.code, 0, JSON.stringify(newerRes.env));
    assert.deepEqual(newerRes.env.data.facts, newerFacts);

    // 更新的桌面端再多带字段：忽略，不让整份清单读不了
    rt.scriptIpc(home, {
      'project:simulation-facts': { value: { facts: { ...newerFacts, thermal: [], inputs: [{ ...newerFacts.inputs[0], torque: 1 }] } } },
      'project:preview-simulation-tests': { value: { ok: true, warnings: [{ code: 'SIM_TEST_HINT', message: 'check timing' }] } },
    });
    const futureRes = await runCli(['sim', 'facts', '--cwd', dir], env);
    assert.equal(futureRes.code, 0, JSON.stringify(futureRes.env));
    assert.deepEqual(futureRes.env.data.facts, newerFacts);

    // preview-tests: auto-computes sha256 constraintsVersion from design/constraints.json when omitted
    const draftPath = join(dir, 'sim', 'tests-draft.json');
    mkdirSync(join(dir, 'sim'), { recursive: true });
    writeFileSync(draftPath, JSON.stringify({ version: 1, tests: [{ id: 't1', inputs: [{ press: 'button-increment' }], expect: [{ ref: 'oled-ssd1306', path: 'display_on', equals: true }] }] }));
    const prevRes = await runCli(['sim', 'preview-tests', '--args-file', draftPath, '--cwd', dir], env);
    assert.equal(prevRes.code, 0, JSON.stringify(prevRes.env));
    assert.equal(prevRes.env.data.preview, true);
    assert.equal(prevRes.env.data.persisted, false);
    assert.match(prevRes.env.data.constraintsVersion, /^sha256:[a-f0-9]{64}$/);
    assert.equal(prevRes.env.data.warnings.length, 1);
    const previewCall = rt.ipcCalls(home).find((c) => c.channel === 'project:preview-simulation-tests');
    assert.equal(previewCall.req.projectPath, realpathSync(dir));
    assert.equal(previewCall.req.constraintsVersion, prevRes.env.data.constraintsVersion);
    assert.equal(previewCall.req.simulationTests.version, 1);

    // Invalid --constraints-version rejected before contacting runtime (exit 2)
    const badVer = await runCli(['sim', 'preview-tests', '--args-file', draftPath, '--constraints-version', 'not-a-sha', '--cwd', dir], env);
    assert.equal(badVer.code, 2, JSON.stringify(badVer.env));
    assert.equal(badVer.env.error.code, 'BAD_REQUEST');

    // Host preview failure returns structured error without persisting
    rt.scriptIpc(home, {
      'project:preview-simulation-tests': {
        value: { ok: false, failure: { code: 'PROJECT_FILE_VERSION_CONFLICT', message: 'constraints changed', path: 'design/constraints.json' } },
      },
    });
    const failRes = await runCli(['sim', 'preview-tests', '--args', '{"simulationTests":{"version":1,"tests":[]},"constraintsVersion":"missing"}', '--cwd', dir], env);
    assert.equal(failRes.code, 1, JSON.stringify(failRes.env));
    assert.equal(failRes.env.error.code, 'PROJECT_FILE_VERSION_CONFLICT');
    assert.equal(failRes.env.data.persisted, false);
  } finally {
    await stopRuntime(env);
    rt.cleanup();
  }
});
