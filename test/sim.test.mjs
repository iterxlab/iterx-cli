/**
 * sim 模块测试：旧场景 YAML 子集与规范化、旧场景 → SimScenarioPlan 转换（能转的精确转换、不能转的明确拒绝），
 * 以及 `iterx sim run|devices|capabilities` 的完整编排（项目文件 → 运行网表 → iterb 电路 → 时间表 → iterb → SimScenarioResult），
 * iterb 引擎本身用 test/helpers/fake-iterb-sim.mjs 替换（默认离线）；ITERX_E2E=1 时用真 iterb 跑 Nano 按键 + OLED 与 ESP32-S3；
 * ITERX_DESKTOP_REPO 时与桌面主进程的运行网表组装和一次运行输入（prepareIterbProjectRun：网表/电路/控件/提示）逐字节比对。
 * 设计二：网表不存 part_model/part_pins，用例新增的元件把身份与针脚写进 选型/ 采用快照（adoptSnapshot），运行网表由 shared 水合。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { parseYaml } from '../src/sim/yaml.mjs';
import { normalizeScenario, parseDuration, loadScenarioFile } from '../src/sim/scenario.mjs';
import { legacyScenarioToPlan } from '../src/sim/legacy-scenario.mjs';
import { validatePlan, loadRuntimeNetlist, prepareProjectRun } from '../src/sim/iterb-sim.mjs';
import { setIterbEngine, ITERB_REQUIRED_FEATURES } from '../src/toolchain/iterb.mjs';
import { REPEATED_FAILURE_STOP_COUNT, SIMULATION_VERIFICATION_SEED, SIM_SCENARIO_REJECTION } from '../src/generated/cli-core.generated.js';
import { runtimeInfo } from '@iterx/builder';
import { main } from '../src/cli.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { migrateProjectWiring } from '../src/project/migrate.mjs';
import { fakeSimulation, FAKE_CAPABILITIES, FAST_FORWARD_DEEP_SLEEP } from './helpers/fake-iterb-sim.mjs';
import { loadDesktopTranslation } from './helpers/desktop-translation.mjs';

const FIXTURE = new URL('./fixtures/nano-button-counter/', import.meta.url);
const E2E = process.env.ITERX_E2E === '1';
/** 真 iterb 的工具链/库/模拟器缓存：E2E 复用本机已有的 ITERB_HOME（默认 ~/.iterx/runtime/iterb），不每次重下。 */
const E2E_ITERB_HOME = process.env.ITERB_HOME ?? join(homedir(), '.iterx', 'runtime', 'iterb');

async function runCli(args, env = {}) {
  let out = '', err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main([...args, '--json'], io, gateEnv(args, { ...process.env, ITERX_NO_BRIDGE: '1', ITERX_PROGRESS: '0', ...env }));
  return { code, env: JSON.parse(out.trim().split('\n').pop()), err };
}

/**
 * 桌面验收夹具 nano-button-counter 的临时副本（两个按键 + 手写驱动的 SSD1306）。
 * 用 fs/promises.cp 而不是 cpSync：Node 22/24 的 cpSync（recursive、无 filter）走原生 std::filesystem 快路径，
 * Windows 上源路径含非 ASCII 字符（如检出在「我的工作目录」下）时整个进程 0xC0000409 崩溃，try/catch 接不住。
 * FIXME(nodejs/node#58768)：Node 修复后 cpSync 才可再用于可能含非 ASCII 的路径；src/ 里同样不要用递归 cpSync。
 */
async function nanoProject({ legacy = false } = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), 'iterx-sim-')), 'nano');
  await cp(FIXTURE, dir, { recursive: true });
  // 夹具是旧接线格式（constraints v1）；宿主打开或本地写命令取锁时先迁移。直接调运行网表的用例拿迁移后的项目，legacy 保留原样。
  if (!legacy) await migrateProjectWiring(dir);
  return dir;
}

/** 网表成员的身份与针脚只在采用快照：写 选型/<slug>/part.json，返回落盘形状的成员（不含 part_model/part_pins）。 */
function adoptSnapshot(dir, { part_model, part_pins, ...component }, kind) {
  const id = component.catalog_ref;
  const at = '2026-11-24T00:00:00Z';
  mkdirSync(join(dir, '选型', component.slug ?? id), { recursive: true });
  writeFileSync(join(dir, '选型', component.slug ?? id, 'part.json'), JSON.stringify({ id, slug: component.slug ?? id, display_name: component.model, kind, created_at: at, updated_at: at, part_model, part_pins }, null, 2));
  return component;
}
const writePlan = (dir, plan, name = 'sim/plan.json') => { mkdirSync(join(dir, 'sim'), { recursive: true }); writeFileSync(join(dir, name), JSON.stringify(plan)); return name; };

/** 按键计数器的“世界”：按下 button-increment 后屏幕点亮、串口打出 1。 */
const counterWorld = (displayOn = true) => {
  // SSD1306 的 iterb state：on 开关与整帧（HOST_CONTRACT §9 frame：mono1-msb-rows，显存 base64）
  const data = Buffer.alloc(1024); data.fill(0xff, 300, 340);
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

// ---------------------------------------------------------------- 旧场景格式

test('yaml subset: maps, lists, flow, scalars, comments', () => {
  const v = parseYaml(`name: blink # comment
duration: 2s
steps:
  - at: 0
    expect: { serial: "ready", within: 500ms }
  - at: 1s
    input:
      button: SW1
      action: press
  - snapshot: true
    tags: [a, 'b c', 3]
`);
  assert.equal(v.name, 'blink');
  assert.equal(v.duration, '2s');
  assert.equal(v.steps.length, 3);
  assert.deepEqual(v.steps[0], { at: 0, expect: { serial: 'ready', within: '500ms' } });
  assert.deepEqual(v.steps[1].input, { button: 'SW1', action: 'press' });
  assert.deepEqual(v.steps[2].tags, ['a', 'b c', 3]);
  assert.throws(() => parseYaml('a: 1\n   b: 2'), /YAML line/);
});

test('durations and scenario normalization', () => {
  assert.equal(parseDuration('5s'), 5000);
  assert.equal(parseDuration('250ms'), 250);
  assert.equal(parseDuration(1.5), 1500);
  assert.ok(Number.isNaN(parseDuration('soon')));
  const s = normalizeScenario({ steps: [{ at: '1s', expect: { gpio: { D13: 'high' }, within: '100ms' } }, { at: 0, input: { pin: 'D2', value: 'low' } }] });
  assert.equal(s.steps[0].at, 0);
  assert.deepEqual(s.steps[0].input, { pin: 'D2', value: 0 });
  assert.deepEqual(s.steps[1].expect, { within: 100, gpio: { D13: 1 } });
  assert.throws(() => normalizeScenario({ steps: [{ input: { foo: 1 } }] }), /input needs/);
});

test('scenario input validation: pressed alias, unknown keys and contradictions are rejected', () => {
  const step = (input) => normalizeScenario({ steps: [{ at: '300ms', input }] }).steps[0].input;
  assert.equal(step({ button: 'SW1', pressed: false }).action, 'release');
  assert.equal(step({ button: 'SW1', pressed: true }).action, 'press');
  assert.equal(step({ button: 'SW1', pressed: 'false' }).action, 'release');
  assert.equal(step({ button: 'SW1', press: false }).action, 'release');
  assert.equal(step({ button: 'SW1' }).action, 'press');
  assert.equal(step({ button: 'SW1', action: 'RELEASE' }).action, 'release');
  assert.deepEqual(step({ button: 'SW1', action: 'click', hold: '200ms' }), { button: 'SW1', action: 'click', holdMs: 200 });
  const bad = (input, re) => assert.throws(() => normalizeScenario({ steps: [{ at: 0, input }] }), (e) => e.code === 'SCENARIO_INVALID' && re.test(e.message));
  bad({ button: 'SW1', state: 'up' }, /unknown key "state".*allowed: button, action, pressed, press, hold/);
  bad({ button: 'SW1', pressed: 'maybe' }, /pressed must be true or false/);
  bad({ button: 'SW1', action: 'press', pressed: false }, /conflict|keep only "action"/);
  bad({ button: 'SW1', action: 'press', hold: '200ms' }, /"hold" only applies to action: click/);
  bad({ button: 'SW1', pin: 'D2' }, /mixes button \+ pin/);
  bad('press', /input must be a mapping/);
});

test('scenario structure validation: unknown step/expect/top-level keys', () => {
  const bad = (raw, re) => assert.throws(() => normalizeScenario(raw), (e) => e.code === 'SCENARIO_INVALID' && re.test(e.message));
  bad({ steps: [{ at: 0, wait: '1s', expect: { serial: 'x' } }] }, /step 1: unknown key "wait"/);
  bad({ steps: [{ at: 0, expect: { serial: 'x', timeout: '1s' } }] }, /expect: unknown key "timeout"/);
  bad({ steps: [{ at: 0, expect: { within: '1s' } }] }, /expect needs serial, gpio or telemetry/);
  bad({ steps: [{ at: 0, expect: { serial: 'x' } }], timeout: '5s' }, /unknown key "timeout"/);
  assert.equal(normalizeScenario({ name: 'n', description: 'd', duration: '1s', steps: [{ at: 0, name: 'boot', note: 'n', expect: { serial: 'x' } }] }).steps.length, 1);
});

test('yaml: 1.2 core scalars only, serial keeps source text, __proto__ is a plain key', () => {
  const v = parseYaml('a: yes\nb: on\ne: 007\nf: 1.50\ng: 0x10\ni: True\nj: ~\n');
  assert.deepEqual({ ...v }, { a: 'yes', b: 'on', e: 7, f: 1.5, g: 16, i: true, j: null });
  const raw = parseYaml('input: { serial: yes }\nexpect:\n  serial: 007\n  within: 100ms\n', { rawKeys: ['serial'] });
  assert.equal(raw.input.serial, 'yes');
  assert.equal(raw.expect.serial, '007');
  const evil = parseYaml('__proto__:\n  polluted: 1\nname: x\n');
  assert.equal(({}).polluted, undefined);
  assert.throws(() => normalizeScenario({ ...evil, steps: [{ expect: { serial: 'x' } }] }), /unknown key "__proto__"/);
  assert.throws(() => parseYaml('a: 1\na: 2'), /duplicate key "a"/);
});

test('scenario file: serial input/expect text survives YAML (yes / 007 / 1.50 are not coerced)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iterx-yaml-'));
  const f = join(dir, 's.yaml');
  writeFileSync(f, 'steps:\n  - at: 0\n    input: { serial: yes }\n  - at: 10ms\n    expect: { serial: 007, within: 100ms }\n');
  const s = loadScenarioFile(f);
  assert.deepEqual(s.steps[0].input, { serial: 'yes' });
  assert.deepEqual(s.steps[1].expect.serial, ['007']);
});

// ---------------------------------------------------------------- 旧场景 → SimScenarioPlan

test('legacy scenario → SimScenarioPlan: buttons, clicks, serial input, pin levels at a time and within a window', () => {
  const scenario = normalizeScenario({ duration: '2s', steps: [
    { at: 0, expect: { serial: 'ready', within: '500ms' } },
    { at: '500ms', input: { button: 'SW1', action: 'click', hold: '200ms' } },
    { at: '500ms', expect: { gpio: { D13: 1 }, within: '200ms' } },
    { at: '1s', input: { serial: 'go' } },
    { at: '1500ms', expect: { gpio: { D13: 0 } } },
    { at: '1800ms', snapshot: true },
  ] });
  const { plan, notes } = legacyScenarioToPlan(scenario, { boardRef: 'U1', durationMs: 2000 });
  assert.deepEqual(plan.steps, [
    { action: 'wait', duration_ms: 500 },
    { action: 'press', component_ref: 'SW1', duration_ms: 200, expect: [{ ref: 'U1', path: 'pins.D13', equals: true, ever: true }] },
    { action: 'release', component_ref: 'SW1', duration_ms: 300 },
    { action: 'serial', bytes: [103, 111], duration_ms: 500, expect: [{ ref: 'U1', path: 'pins.D13', equals: false }] },
    { action: 'wait', duration_ms: 500 },
  ]);
  assert.deepEqual(plan.serial_expect, [{ text: 'ready', count: 1 }]);
  assert.deepEqual(notes.map((n) => n.code).sort(), ['LEGACY_SERIAL_COUNT', 'LEGACY_SNAPSHOT_IGNORED']);
  assert.equal(validatePlan(plan).error, undefined);
  assert.equal(plan.steps.reduce((t, s) => t + s.duration_ms, 0), 2000);
});

test('legacy scenario → SimScenarioPlan refuses what has no exact equivalent, naming the step and the plan form', () => {
  const refuse = (raw, re) => assert.throws(() => legacyScenarioToPlan(normalizeScenario(raw), { boardRef: 'U1', durationMs: 3000 }), (e) => e.code === 'SCENARIO_UNCONVERTIBLE' && re.test(e.message));
  refuse({ steps: [{ at: 0, input: { pin: 'D2', value: 0 } }] }, /step 1: input \{pin: D2\}.*component_ref.*--plan/);
  refuse({ steps: [{ at: 0, input: { analog: 'A0', volts: 1.2 } }] }, /step 1: input \{analog: A0\}.*"action":"set"/);
  refuse({ steps: [{ at: 0, expect: { serial: '/^temp:/' } }] }, /serial regex/);
  refuse({ steps: [{ at: 0, expect: { telemetry: { ref: 'L1' } } }] }, /telemetry/);
  refuse({ steps: [{ at: 0, expect: { gpio: { D13: 1 }, within: '1s' } }, { at: '500ms', input: { button: 'SW1' } }] }, /0–1000ms window for D13 spans another input or check at 500ms/);
  // 只有串口断言的旧场景转换后不满足桌面场景合同（至少一个原生输出断言）
  const { plan } = legacyScenarioToPlan(normalizeScenario({ steps: [{ at: 0, expect: { serial: 'ready' } }] }), { boardRef: 'U1', durationMs: 1000 });
  assert.match(validatePlan(plan).error.error.message, /at least one output assertion/);
});

// ---------------------------------------------------------------- iterx sim run（iterb 替身）

test('sim run --plan: Nano button press drives the OLED; one prepareSimulation, simulate runs the artifact with the shared timeline', async (t) => {
  const dir = await nanoProject();
  const fake = fakeSimulation(counterWorld());
  t.after(fake.restore);
  const plan = writePlan(dir, PRESS_PLAN);
  const r = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir]);
  assert.equal(r.code, 0, JSON.stringify(r.env));
  const d = r.env.data;
  assert.equal(d.mode, 'plan');
  assert.equal(d.verdict, 'passed');
  assert.equal(d.scenario.verdict, 'passed');
  assert.equal(d.scenario.engine, 'avr8js');
  assert.equal(d.scenario.steps.length, 3);
  assert.deepEqual(d.scenario.steps[1].assertions.map((a) => [a.ref, a.path, a.actual, a.passed]), [['oled-ssd1306', 'display_on', true, true]]);
  assert.deepEqual(d.scenario.serial.assertions, [{ text: '1', expected: 1, actual: 1, passed: true }]);
  assert.equal(d.circuit.boardRef, 'nano-mcu');
  assert.deepEqual(d.lockedLibraries, []);
  // 构建一次：prepareSimulation（接电路、锁定库为空闭包、构建目录在项目 .iterx/sim），simulate 只跑产物
  const prepares = fake.calls.filter((c) => c.kind === 'prepare');
  const runs = fake.calls.filter((c) => c.kind === 'simulate');
  assert.equal(prepares.length, 1);
  assert.equal(prepares[0].req.wired, true);
  assert.deepEqual(prepares[0].req.lockedLibraries, []);
  assert.equal(prepares[0].req.fqbn, 'arduino:avr:nano:cpu=atmega328');
  assert.match(prepares[0].req.buildDir.replaceAll('\\', '/'), /\.iterx\/sim\/build$/);
  assert.equal(runs.length, 1);
  assert.ok(runs[0].req.artifact, 'simulate runs the prepared artifact');
  assert.equal(runs[0].req.unsupported, 'report');
  assert.equal(runs[0].req.seed, SIMULATION_VERIFICATION_SEED, 'the shared run seed reaches iterb (HOST_CONTRACT §17)');
  assert.ok(Number.parseInt(runs[0].req.duration, 10) >= 800, runs[0].req.duration); // 时间表在最后一步后留了取值余量（shared buildIterbScenario）
  assert.ok(runs[0].req.circuit.stimuli.some((s) => s.device === 'button-increment' && s.at === 300), JSON.stringify(runs[0].req.circuit.stimuli));
  assert.deepEqual(runs[0].req.circuit.devices.map((x) => x.id).sort(), ['button-decrement', 'button-increment', 'oled-ssd1306']);
});

test('sim run --plan: a failed output assertion exits 4 with expected vs actual; serial count failures too', async (t) => {
  const dir = await nanoProject();
  const fake = fakeSimulation(counterWorld(false));
  t.after(fake.restore);
  const r = await runCli(['sim', 'run', '--plan', writePlan(dir, PRESS_PLAN), '--cwd', dir]);
  assert.equal(r.code, 4, JSON.stringify(r.env));
  assert.equal(r.env.error.code, 'SIM_ASSERTION_FAILED');
  assert.equal(r.env.data.scenario.verdict, 'failed');
  const a = r.env.data.scenario.steps[1].assertions[0];
  assert.deepEqual([a.expected, a.actual, a.passed], [true, false, false]);
});

test('sim run: plan contract, usage and rejection errors are actionable', async (t) => {
  const dir = await nanoProject();
  const fake = fakeSimulation(counterWorld());
  t.after(fake.restore);
  // 没有原生输出断言：桌面场景合同拒绝（退出码 2）
  let r = await runCli(['sim', 'run', '--plan', writePlan(dir, { steps: [{ action: 'wait', duration_ms: 100 }], serial_expect: [{ text: '0', count: 1 }] }), '--cwd', dir]);
  assert.equal(r.code, 2);
  assert.equal(r.env.error.code, 'SCENARIO_INVALID');
  assert.match(r.env.error.message, /at least one output assertion/);
  r = await runCli(['sim', 'run', '--plan', 'sim/nope.json', '--cwd', dir]);
  assert.equal(r.env.error.code, 'SCENARIO_NOT_FOUND');
  r = await runCli(['sim', 'run', '--plan', 'a.json', '--scenario', 'b.yaml', '--cwd', dir]);
  assert.equal(r.code, 2);
  r = await runCli(['sim', 'frobnicate', '--cwd', dir]);
  assert.equal(r.env.error.code, 'USAGE');
  // 断言了网表里没有的元件：运行前拒绝（共享 buildIterbScenario 的原因码），不是失败
  r = await runCli(['sim', 'run', '--plan', writePlan(dir, { steps: [{ action: 'wait', duration_ms: 100, expect: [{ ref: 'LED9', path: 'value', equals: 255 }] }] }), '--cwd', dir]);
  assert.equal(r.code, 2, JSON.stringify(r.env));
  assert.equal(r.env.error.code, 'SIM_SCENARIO_REJECTED');
  assert.equal(r.env.error.details.rejection, 'scenario-output-ref-unknown');
  assert.equal(fake.calls.filter((c) => c.kind === 'simulate').length, 0, 'nothing ran');
});

test('sim run --local requires the numeric range to cite the current project requirement', async (t) => {
  const dir = await nanoProject();
  const fake = fakeSimulation(counterWorld());
  t.after(fake.restore);
  const quote = '显示屏亮点数量应在 300 到 340 之间。';
  const plan = writePlan(dir, { steps: [{ action: 'wait', duration_ms: 100, expect: [{
    ref: 'oled-ssd1306', path: 'display_active_pixels',
    between: { min: 300, max: 340, basis: 'requirement', source: quote },
  }] }] });
  const run = () => runCli(['sim', 'run', '--local', '--plan', plan, '--cwd', dir]);
  const rejected = await run();
  assert.equal(rejected.code, 2, JSON.stringify(rejected.env));
  assert.equal(rejected.env.error.code, 'SIM_SCENARIO_REJECTED');
  assert.equal(rejected.env.error.details.rejection, 'scenario-requirement-quote-invalid');
  assert.equal(fake.calls.length, 0, 'a fabricated quotation is rejected before using the engine');

  writeFileSync(join(dir, 'docs', '00-requirement.md'), `# 计数器\n\n${quote}\n`);
  const accepted = await run();
  assert.equal(accepted.code, 0, JSON.stringify(accepted.env));
  assert.equal(accepted.env.data.scenario.steps[0].assertions[0].actual, 320);
});

test('sim run: no simulator for the board → SIM_ENGINE_UNAVAILABLE (exit 3); incompatible iterb runtime → ITERB_RUNTIME_INCOMPATIBLE', async (t) => {
  const dir = await nanoProject();
  const fake = fakeSimulation(counterWorld(), { capabilities: { engine: null, clock: null, reason: 'no simulator for this chip' } });
  t.after(fake.restore);
  let r = await runCli(['sim', 'run', '--plan', writePlan(dir, PRESS_PLAN), '--cwd', dir]);
  assert.equal(r.code, 3);
  assert.equal(r.env.error.code, 'SIM_ENGINE_UNAVAILABLE');
  assert.match(r.env.error.message, /no simulator for this chip/);
  const undo = setIterbEngine({ runtimeInfo: async () => ({ schema: 'iterb.runtime/1', apiVersion: 1, package: { name: '@iterx/builder', version: '0.2.1' }, implementation: { algorithm: 'sha256', scope: 'package-runtime/v1', digest: 'a'.repeat(64) }, features: ['signal.abort'] }) });
  try {
    r = await runCli(['sim', 'run', '--plan', 'sim/plan.json', '--cwd', dir]);
    assert.equal(r.code, 3);
    assert.equal(r.env.error.code, 'ITERB_RUNTIME_INCOMPATIBLE');
    // 替身只报 signal.abort：缺的就是 cli-core 必需清单里其余各项（清单来自生成包，不在这里抄一份）
    assert.deepEqual(r.env.error.details.missing, ITERB_REQUIRED_FEATURES.filter((f) => f !== 'signal.abort'));
    r = await runCli(['sim', 'devices']);
    assert.equal(r.code, 3);
    assert.equal(r.env.error.code, 'ITERB_RUNTIME_INCOMPATIBLE');
    assert.deepEqual(r.env.error.details.missing, ITERB_REQUIRED_FEATURES.filter((f) => f !== 'signal.abort'));
  } finally { undo(); }
});

test('sim run without a plan: free run reports outputs; legacy --scenario runs as a converted plan', async (t) => {
  const dir = await nanoProject();
  const fake = fakeSimulation(counterWorld());
  t.after(fake.restore);
  let r = await runCli(['sim', 'run', '--duration', '1s', '--cwd', dir]);
  assert.equal(r.code, 0, JSON.stringify(r.env));
  assert.equal(r.env.data.mode, 'free');
  assert.deepEqual(r.env.data.plan, { steps: [{ action: 'wait', duration_ms: 1000 }] });
  assert.deepEqual(r.env.data.scenario.serial.lines, ['0', '1']);
  mkdirSync(join(dir, 'sim'), { recursive: true });
  writeFileSync(join(dir, 'sim', 'old.yaml'), 'duration: 1s\nsteps:\n  - at: 200ms\n    input: { button: button-increment, action: click, hold: 300ms }\n  - at: 200ms\n    expect: { gpio: { D2: 1 }, within: 300ms }\n');
  r = await runCli(['sim', 'run', '--scenario', join(dir, 'sim', 'old.yaml'), '--cwd', dir]);
  assert.equal(r.code, 0, JSON.stringify(r.env));
  assert.equal(r.env.data.mode, 'legacy');
  assert.deepEqual(r.env.data.plan.steps.map((s) => s.action), ['wait', 'press', 'release']);
  assert.deepEqual(r.env.data.plan.steps[1].expect, [{ ref: 'nano-mcu', path: 'pins.D2', equals: true, ever: true }]);
});

test('sim devices / capabilities expose the iterb catalogue and the board capability table', async (t) => {
  const fake = fakeSimulation({});
  t.after(fake.restore);
  const dev = await runCli(['sim', 'devices']);
  assert.equal(dev.code, 0);
  const oled = dev.env.data.devices.find((d) => d.type === 'ssd1306');
  assert.equal(oled.schema, 'iterb.device-description/1');
  assert.deepEqual(oled.buses, ['i2c']);
  assert.ok(oled.observations.some((o) => o.path === 'frame.width' && o.type === 'number'));
  assert.equal(dev.env.data.count, dev.env.data.devices.length);
  const cap = await runCli(['sim', 'capabilities', '--board', 'uno']);
  assert.equal(cap.code, 0, JSON.stringify(cap.env));
  assert.equal(cap.env.data.boardId, 'arduino-uno');
  assert.equal(cap.env.data.engine, 'avr8js');
  assert.equal(cap.env.data.lifecycle.powerCycle.supported, true);
  assert.equal(fake.calls.at(-1).req.fqbn, 'arduino:avr:uno');
  assert.equal(fake.calls.at(-1).req.platformVersion, '1.8.8');
});

test('the bundled iterb satisfies every runtime feature cli-core requires', async () => {
  const info = await runtimeInfo();
  const missing = ITERB_REQUIRED_FEATURES.filter((f) => !info.features.includes(f));
  assert.deepEqual(missing, [], `bundled @iterx/builder@${info.package.version} missing required features: ${missing.join(', ')}`);
});

// ---------------------------------------------------------------- 模拟器停机（iterb stoppedBy 'fault'）

test('sim run: a run the emulator stopped on a firmware CPU fault is a firmware failure with where it crashed, not a rejected plan', async (t) => {
  const dir = await nanoProject();
  const fault = {
    at: 412.5, reason: 'Store access fault', pc: '0x42000a3c',
    backtrace: [{ pc: '0x42000a3c', function: 'loop', file: '/sketch/nano.ino', line: 21 }],
    report: 'Firmware abort: Store access fault\nPC=0x42000a3c\n#0 0x42000a3c in loop () at /sketch/nano.ino:21',
  };
  const fake = fakeSimulation({ ...counterWorld(), fault });
  t.after(fake.restore);
  const r = await runCli(['sim', 'run', '--plan', writePlan(dir, PRESS_PLAN), '--cwd', dir]);
  assert.equal(r.code, 4, JSON.stringify(r.env));
  assert.equal(r.env.error.code, 'SIM_FIRMWARE_FAULT');
  assert.equal(r.env.error.details.rejection, SIM_SCENARIO_REJECTION.firmwareFault);
  assert.match(r.env.error.details.reason, /固件在第 412\.5 ms 让模拟器停机（Store access fault，pc 0x42000a3c；回溯 loop \/sketch\/nano\.ino:21）/);
  const [run] = fake.calls.filter((c) => c.kind === 'simulate');
  assert.equal(run.result.stoppedBy, 'fault');
});

// ---------------------------------------------------------------- 主控深睡快进：开销按醒着时间计

/** 能力表声明深睡按定时器快进（esp-emu 接电路时 iterb 报的 lifecycle.deepSleep）；时长预算与醒着计量只按这条事实。 */
const FAST_FORWARD_CAPABILITIES = { lifecycle: { ...FAKE_CAPABILITIES.lifecycle, deepSleep: FAST_FORWARD_DEEP_SLEEP } };
const displayPlan = (durationMs) => ({ steps: [{ action: 'wait', duration_ms: durationMs, expect: [{ ref: 'oled-ssd1306', path: 'display_on', equals: true }] }] });

test('sim run: firmware that never sleeps is stopped once it is awake past the step limit; the reason is structured', async (t) => {
  const dir = await nanoProject();
  const fake = fakeSimulation(counterWorld(), { capabilities: FAST_FORWARD_CAPABILITIES });
  t.after(fake.restore);
  const r = await runCli(['sim', 'run', '--plan', writePlan(dir, displayPlan(400_000)), '--cwd', dir]);
  assert.equal(r.code, 4, JSON.stringify(r.env));
  assert.equal(r.env.error.code, 'SIM_AWAKE_BUDGET_EXCEEDED');
  assert.equal(r.env.error.details.rejection, SIM_SCENARIO_REJECTION.awakeBudgetExceeded);
  assert.match(r.env.error.details.reason, /第 1 步醒着执行超过上限 300000ms/);
  // iterb 收到的是并入了醒着计量的 signal：停在越过上限后的第一次 simtime，原因原样进 stoppedBy
  const [run] = fake.calls.filter((c) => c.kind === 'simulate');
  assert.equal(run.req.signal.aborted, true);
  assert.equal(run.result.stoppedBy, 'awake-budget-exceeded');
  assert.ok(run.result.simulatedMs > 300_000 && run.result.simulatedMs < 400_000, String(run.result.simulatedMs));
  assert.equal(r.env.error.details.awake.sleptMs, 0);
  assert.ok(r.env.error.details.awake.awakeMs > 300_000, JSON.stringify(r.env.error.details.awake));
});

test('sim run: fast-forwarded deep sleep is not awake time — an hour of mostly sleeping firmware passes', async (t) => {
  const dir = await nanoProject();
  // 每分钟醒 1 s，其余深睡（定时器唤醒）：虚拟一小时，醒着约 60 s
  const sleeps = Array.from({ length: 60 }, (_, k) => ({ fromMs: k * 60_000 + 1000, toMs: (k + 1) * 60_000 }));
  const fake = fakeSimulation({ ...counterWorld(), sleeps }, { capabilities: FAST_FORWARD_CAPABILITIES });
  t.after(fake.restore);
  const plan = writePlan(dir, displayPlan(3_600_000));
  const r = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir]);
  assert.equal(r.code, 0, JSON.stringify(r.env));
  assert.equal(r.env.data.verdict, 'passed');
  const [run] = fake.calls.filter((c) => c.kind === 'simulate');
  assert.equal(run.result.stoppedBy, 'duration');
  assert.equal(run.req.signal.aborted, false);
  const { awakeMs, sleptMs } = r.env.data.run.awake;
  assert.equal(sleptMs, 60 * 59_000);
  assert.equal(awakeMs, run.result.simulatedMs - sleptMs);
  assert.ok(awakeMs < 300_000, String(awakeMs));
  // 同一计划在不能快进深睡的引擎上按虚拟时间口径，运行前就被时长上限拒绝
  fake.restore();
  const plain = fakeSimulation({ ...counterWorld(), sleeps });
  t.after(plain.restore);
  const refused = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir]);
  assert.equal(refused.env.error.code, 'SIM_SCENARIO_REJECTED', JSON.stringify(refused.env));
  assert.equal(plain.calls.filter((c) => c.kind === 'simulate').length, 0);
});

// ---------------------------------------------------------------- 重复失败账本与桌面场景服务

test('sim run --plan: the same assertion failing twice stops, the 3rd run is refused without running; a requirement change reopens it; a pass clears the ledger (same ledger file as the desktop)', async (t) => {
  const dir = await nanoProject();
  const fake = fakeSimulation(counterWorld(false));
  t.after(fake.restore);
  const plan = writePlan(dir, PRESS_PLAN);
  const runs = () => fake.calls.filter((c) => c.kind === 'simulate').length;
  const first = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir]);
  assert.equal(first.env.error.code, 'SIM_ASSERTION_FAILED');
  const second = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir]);
  assert.equal(second.code, 4);
  assert.equal(second.env.error.code, 'SIM_SCENARIO_REPEATED_FAILURE_STOP');
  assert.equal(second.env.data.repeatedFailure.code, 'REPEATED_FAILURE_STOP');
  assert.equal(second.env.data.repeatedFailure.occurrences, 2);
  const record = JSON.parse(readFileSync(join(dir, '.iterx', 'verification-repeat-failures.json'), 'utf8'));
  assert.equal(record.entries[0].source, 'run_project_simulation_scenario');
  assert.deepEqual(record.entries[0].assertions.map((a) => `${a.ref}.${a.path}`), ['oled-ssd1306.display_on']);
  const before = runs();
  const refused = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir]);
  assert.equal(refused.code, 4);
  assert.equal(refused.env.error.code, 'SIM_SCENARIO_REPEATED_FAILURE_REFUSED');
  assert.equal(refused.env.data.repeatedFailure.code, 'REPEATED_FAILURE_REFUSED');
  assert.equal(runs(), before, 'a refused plan is not simulated');
  // 需求正文改了：断言与需求身份变化，闸门放行
  writeFileSync(join(dir, 'docs', '00-requirement.md'), '# 计数器\n\n按下加一，OLED 显示计数。\n');
  const reopened = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir]);
  assert.equal(reopened.env.error.code, 'SIM_ASSERTION_FAILED');
  assert.equal(runs(), before + 1);
  fake.restore();
  const passing = fakeSimulation(counterWorld(true));
  t.after(passing.restore);
  const pass = await runCli(['sim', 'run', '--plan', plan, '--cwd', dir]);
  assert.equal(pass.code, 0, JSON.stringify(pass.env));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.iterx', 'verification-repeat-failures.json'), 'utf8')).entries, []);
});

test('CLI-030 / 设计二: netlist components carry no part_model/part_pins; the shared runtime netlist restores them from 选型/<catalog_ref>/part.json (legacy project migrated by the first locked command, then sim run --local)', async (t) => {
  const { part, writeCatalogBundleDir } = await import('./helpers/catalog-v5.mjs');
  const dir = await nanoProject({ legacy: true });
  const bundleRoot = mkdtempSync(join(tmpdir(), 'iterx-sim-cli030-'));
  const enc = part('lc-encode-ec11-ab-common', { name: 'LC-ENCODE EC11 双相编码器板' });
  enc.modules.identity.category = 'INPUT';
  enc.modules.identity.subcategory = 'encoder';
  enc.modules.pins.pins = {
    VCC: { name: 'VCC', type: 'power_in', order: 0 },
    GND: { name: 'GND', type: 'ground', order: 1 },
    A: { name: 'A', type: 'io', order: 2 },
    B: { name: 'B', type: 'io', order: 3 },
    SW: { name: 'SW', type: 'io', order: 4 },
  };
  const bundle = writeCatalogBundleDir(join(bundleRoot, 'v1'), { parts: [enc], skus: [] });
  const addEnv = { ITERX_CATALOG_V5_BUNDLE: bundle.dir, ITERX_PARTS_DIR: join(bundleRoot, 'none') };
  const added = await runCli(['parts', 'add', 'lc-encode-ec11-ab-common', '--ref', 'ENC1', '--cwd', dir], addEnv);
  assert.equal(added.code, 0, JSON.stringify(added.env));
  assert.ok(added.env.warnings.some((w) => w.code === 'PROJECT_WIRING_MIGRATED'), 'parts add migrates the legacy project inside the lock');
  assert.equal((await runCli(['netlist', 'connect', 'nano-mcu.D4', 'ENC1.A', '--name', 'ENC_A', '--cwd', dir], addEnv)).code, 0);
  assert.equal((await runCli(['netlist', 'connect', 'nano-mcu.D5', 'ENC1.B', '--name', 'ENC_B', '--cwd', dir], addEnv)).code, 0);
  assert.equal((await runCli(['netlist', 'connect', 'nano-mcu.D6', 'ENC1.SW', '--name', 'ENC_SW', '--cwd', dir], addEnv)).code, 0);

  // 落盘网表只存连接实例引用：身份与针脚都在 选型/lc-encode-ec11-ab-common/part.json
  const net = JSON.parse(readFileSync(join(dir, 'board', 'netlist.json'), 'utf8'));
  assert.ok(net.components.every((c) => !('part_model' in c) && !('part_pins' in c)), JSON.stringify(net.components));

  const rtNet = await loadRuntimeNetlist(dir);
  const hydratedEnc = rtNet.components.find((c) => c.ref === 'ENC1');
  assert.equal(hydratedEnc?.part_model?.category_id, 'encoder');
  const prepared = prepareProjectRun(rtNet, 'arduino:avr:nano:cpu=atmega328', null);
  assert.deepEqual(prepared.circuit.gaps, []);
  assert.ok(prepared.circuit.devices.some((d) => d.id === 'ENC1' && d.type === 'rotary-encoder'));

  const fake = fakeSimulation(counterWorld(true), {
    capabilities: { deviceTypes: [...FAKE_CAPABILITIES.deviceTypes, 'rotary-encoder'] },
  });
  t.after(fake.restore);
  const encPlan = writePlan(dir, {
    steps: [
      { action: 'wait', duration_ms: 200 },
      { action: 'press', component_ref: 'ENC1', control_id: 'push', duration_ms: 200, expect: [{ ref: 'oled-ssd1306', path: 'display_on', equals: true }] },
      { action: 'release', component_ref: 'ENC1', control_id: 'push', duration_ms: 200 },
    ],
    serial_expect: [{ text: '1', count: 1 }],
  }, 'sim/enc.plan.json');
  const run = await runCli(['sim', 'run', '--plan', encPlan, '--local', '--cwd', dir]);
  assert.equal(run.code, 0, JSON.stringify(run.env));
  assert.equal(run.env.data.verdict, 'passed');
  assert.ok(run.env.data.circuit.devices.some((d) => d.id === 'ENC1' && d.type === 'rotary-encoder'));
});

/** 给 nano 项目接上一只三针有源按键模块（GND/VCC/S 接 nano-mcu.GND1/5V/D4）。 */
function withThreePinButton(dir, component) {
  const file = join(dir, 'board', 'netlist.json');
  const net = JSON.parse(readFileSync(file, 'utf8'));
  const wire = (id, kind, mcuPin, pin) => ({ id, name: id, kind, endpoints: [{ id: `${id}-u`, label: `nano-mcu.${mcuPin}`, binding: { componentRef: 'nano-mcu', partPinId: mcuPin } }, { id: `${id}-b`, label: `BTN1.${pin}`, binding: { componentRef: 'BTN1', partPinId: pin } }] });
  net.components.push(adoptSnapshot(dir, component, 'INPUT'));
  net.nets.push(wire('BTN1_GND', 'ground', 'GND1', 'gnd'), wire('BTN1_VCC', 'power', '5V', 'vcc'), wire('BTN1_SIG', 'signal', 'D4', 's'));
  writeFileSync(file, JSON.stringify(net, null, 2));
}

test('CLI-039: a 3-pin active button module is a button only when design/constraints.json declares its digitalInputs — no invented on-board bias (same entry as the desktop)', async (t) => {
  const button = { ref: 'BTN1', model: '三针高电平轻触按键板', kind: 'button', catalog_ref: 'three-pin-high-level-momentary-button', slug: 'three-pin-high-level-momentary-button',
    part_model: { id: 'three-pin-high-level-momentary-button', schema_version: '2.5.0', category_id: 'button', active_level: 'high', form_factor: 'module', product_identity: 'finished_module' },
    part_pins: { part_id: 'three-pin-high-level-momentary-button', version: '2.3.0', pins: [
      { id: 'gnd', name: 'GND', type: 'ground', functions: ['GND'], electrical: { role: 'GND', direction: 'ground' } },
      { id: 'vcc', name: 'VCC', type: 'power_in', functions: ['VCC'], electrical: { role: 'POWER_IN', direction: 'power_in' } },
      { id: 's', name: 'S', type: 'output', functions: [], electrical: { role: 'GPIO', direction: 'output' } },
    ] } };
  const netlist = { version: '2.0.0',
    components: [
      { ref: 'U1', model: 'WeAct ESP32-C3 Core', kind: 'mcu', catalog_ref: 'esp32-c3-weact-15gpio-blueled', slug: 'esp32-c3-weact-15gpio-blueled',
        part_model: { id: 'esp32-c3-weact-15gpio-blueled', schema_version: '2.5.0', category_id: 'mcu' },
        part_pins: { part_id: 'esp32-c3-weact-15gpio-blueled', version: '2.3.0', pins: [{ id: 'GND', name: 'GND', type: 'ground', functions: ['GND'] }, { id: '3V3', name: '3V3', type: 'power_out', functions: ['3V3'] }, { id: 'GPIO10', name: 'GPIO10', type: 'io', functions: ['GPIO'] }] } },
      button,
    ],
    nets: [
      { id: 'n-gnd', name: 'GND', kind: 'ground', pins: ['U1.GND', 'BTN1.gnd'] },
      { id: 'n-3v3', name: '3V3', kind: 'power', pins: ['U1.3V3', 'BTN1.vcc'] },
      { id: 'n-sig', name: 'BTN_SIG', kind: 'signal', pins: ['U1.GPIO10', 'BTN1.s'] },
    ],
  };
  // 目录只有 active_level、信号针没有 pull：不声明 digitalInputs 时与桌面同样如实报接线缺口，不按 active_level 编造板载偏置。
  const undeclared = prepareProjectRun(netlist, 'esp32:esp32:esp32c3', null);
  assert.equal(undeclared.ok, true);
  assert.ok(undeclared.warnings.some((w) => w.code === 'COMPONENT_NOT_WIRED' && /^BTN1 .*button-contact-level-unresolved/.test(w.message)), JSON.stringify(undeclared.warnings));
  assert.deepEqual(undeclared.controls.filter((c) => c.ref === 'BTN1'), []);

  // 端到端：项目声明三针有源模块的 digitalInputs（schema 文档的写法：referencePinId=VCC、external）后，sim run --local 把 BTN1 当按键按下，没有 COMPONENT_NOT_WIRED
  const dir = await nanoProject();
  withThreePinButton(dir, button);
  const constraintsPath = join(dir, 'design', 'constraints.json');
  const constraints = JSON.parse(readFileSync(constraintsPath, 'utf8'));
  constraints.digitalInputs.push({ id: 'btn1-key', signalId: 'btn1-input', contact: { componentRef: 'BTN1', signalPinId: 's', referencePinId: 'vcc' }, activeLevel: 'high', bias: 'external', reference: 'power', referenceEndpoint: { componentRef: 'nano-mcu', partPinId: '5V' } });
  writeFileSync(constraintsPath, JSON.stringify(constraints, null, 2));

  const declared = prepareProjectRun(await loadRuntimeNetlist(dir), 'arduino:avr:nano:cpu=atmega328', null);
  assert.deepEqual(declared.circuit.gaps, []);
  const btnDev = declared.circuit.devices.find((d) => d.id === 'BTN1' && d.type === 'button');
  assert.ok(btnDev, `expected button device for BTN1, got ${JSON.stringify(declared.circuit.devices)}`);
  assert.equal(btnDev.to, 'vcc');
  assert.equal(btnDev.pull, 'down');

  const fake = fakeSimulation(counterWorld(true));
  t.after(fake.restore);
  const btnPlan = writePlan(dir, {
    steps: [
      { action: 'wait', duration_ms: 200 },
      { action: 'press', component_ref: 'BTN1', duration_ms: 200, expect: [{ ref: 'oled-ssd1306', path: 'display_on', equals: true }] },
      { action: 'release', component_ref: 'BTN1', duration_ms: 200 },
    ],
    serial_expect: [{ text: '1', count: 1 }],
  }, 'sim/btn3p.plan.json');
  const simRes = await runCli(['sim', 'run', '--plan', btnPlan, '--local', '--cwd', dir]);
  assert.equal(simRes.code, 0, JSON.stringify(simRes.env));
  assert.equal(simRes.env.warnings.some((w) => w.code === 'COMPONENT_NOT_WIRED'), false, JSON.stringify(simRes.env.warnings));
  assert.ok(simRes.env.data.circuit.devices.some((d) => d.id === 'BTN1' && d.type === 'button'));
});

test('CLI-036 & CLI-037: iterx sim projects rgb-common-cathode-fourpin-LED-module without WS2812 warning and max7219-matrix-16x8 with count: 2', async (t) => {
  const rgbComp = {
    ref: 'RGB1',
    model: '共阴RGB四针灯光模块',
    kind: 'led',
    catalog_ref: 'rgb-common-cathode-fourpin-LED-module',
    slug: 'rgb-common-cathode-fourpin-LED-module',
    part_model: {
      id: 'rgb-common-cathode-fourpin-LED-module',
      schema_version: '2.5.0',
      category_id: 'rgb',
      display_name: '共阴RGB四针灯光模块',
      technical_specs: { specs: [{ key: 'led_type', name: '类型', value: 'RGB 共阴' }, { key: 'control', name: '控制', value: '数字电平' }] },
      form_factor: 'module',
      product_identity: 'finished_module',
    },
    part_pins: {
      part_id: 'rgb-common-cathode-fourpin-LED-module',
      version: '2.3.0',
      pins: [
        { id: 'R', name: 'R', type: 'input', functions: ['LED'], signals: [{ signal: 'LED' }], electrical: { role: 'GPIO', direction: 'input' } },
        { id: 'G', name: 'G', type: 'input', functions: ['LED'], signals: [{ signal: 'LED' }], electrical: { role: 'GPIO', direction: 'input' } },
        { id: 'B', name: 'B', type: 'input', functions: ['LED'], signals: [{ signal: 'LED' }], electrical: { role: 'GPIO', direction: 'input' } },
        { id: 'GND', name: 'GND', type: 'ground', functions: ['GND'], signals: [{ signal: 'GND' }], electrical: { role: 'GND', direction: 'ground' } },
      ],
    },
  };
  const matComp = {
    ref: 'MAT1',
    model: 'MAX7219 16×8级联点阵模块',
    kind: 'display',
    catalog_ref: 'max7219-matrix-16x8',
    slug: 'max7219-matrix-16x8',
    part_model: {
      id: 'max7219-matrix-16x8',
      schema_version: '2.5.0',
      category_id: 'led_matrix',
      display_name: 'MAX7219 16×8级联点阵模块',
      chip: 'MAX7219',
      technical_specs: { specs: [{ key: 'display_type', name: '屏类型', value: 'LED 点阵' }, { key: 'resolution_px', name: '分辨率', value: '16×8' }, { key: 'controller', name: '驱动芯片', value: 'MAX7219' }] },
      form_factor: 'module',
      product_identity: 'finished_module',
      interfaces: [{ bus: 'spi', pins: ['DIN', 'CS', 'CLK'], protocol: 'spi', type: 'spi', kind: 'spi' }],
    },
    part_pins: {
      part_id: 'max7219-matrix-16x8',
      version: '2.3.0',
      pins: [
        { id: 'VCC', name: 'VCC', type: 'power_in', functions: [], signals: [], electrical: { role: 'POWER_IN', direction: 'power_in' } },
        { id: 'GND', name: 'GND', type: 'ground', functions: [], signals: [], electrical: { role: 'GND', direction: 'ground' } },
        { id: 'DIN', name: 'DIN', type: 'input', functions: ['SPI_MOSI'], signals: [{ signal: 'SPI_MOSI' }], electrical: { role: 'SPI_MOSI', direction: 'input' } },
        { id: 'CS', name: 'CS', type: 'input', functions: ['REG_UPDATE'], signals: [{ signal: 'REG_UPDATE' }], electrical: { role: 'GPIO', direction: 'input' } },
        { id: 'CLK', name: 'CLK', type: 'input', functions: ['SPI_SCK'], signals: [{ signal: 'SPI_SCK' }], electrical: { role: 'SPI_SCK', direction: 'input' } },
      ],
    },
  };

  const dir = await nanoProject();
  const netPath = join(dir, 'board', 'netlist.json');
  const net = JSON.parse(readFileSync(netPath, 'utf8'));
  net.components.push(adoptSnapshot(dir, rgbComp, 'LED'), adoptSnapshot(dir, matComp, 'DISPLAY'));
  net.nets.push(
    { id: 'n-rgb-gnd', name: 'RGB_GND', kind: 'ground', endpoints: [{ id: 'rg1', label: 'nano-mcu.GND1', binding: { componentRef: 'nano-mcu', partPinId: 'GND1' } }, { id: 'rg2', label: 'RGB1.GND', binding: { componentRef: 'RGB1', partPinId: 'GND' } }, { id: 'rg3', label: 'MAT1.GND', binding: { componentRef: 'MAT1', partPinId: 'GND' } }] },
    { id: 'n-mat-vcc', name: 'MAT_VCC', kind: 'power', endpoints: [{ id: 'mv1', label: 'nano-mcu.5V', binding: { componentRef: 'nano-mcu', partPinId: '5V' } }, { id: 'mv2', label: 'MAT1.VCC', binding: { componentRef: 'MAT1', partPinId: 'VCC' } }] },
    { id: 'n-rgb-r', name: 'RGB_R', kind: 'signal', endpoints: [{ id: 'rr1', label: 'nano-mcu.D4', binding: { componentRef: 'nano-mcu', partPinId: 'D4' } }, { id: 'rr2', label: 'RGB1.R', binding: { componentRef: 'RGB1', partPinId: 'R' } }] },
    { id: 'n-rgb-g', name: 'RGB_G', kind: 'signal', endpoints: [{ id: 'gg1', label: 'nano-mcu.D5', binding: { componentRef: 'nano-mcu', partPinId: 'D5' } }, { id: 'gg2', label: 'RGB1.G', binding: { componentRef: 'RGB1', partPinId: 'G' } }] },
    { id: 'n-rgb-b', name: 'RGB_B', kind: 'signal', endpoints: [{ id: 'bb1', label: 'nano-mcu.D6', binding: { componentRef: 'nano-mcu', partPinId: 'D6' } }, { id: 'bb2', label: 'RGB1.B', binding: { componentRef: 'RGB1', partPinId: 'B' } }] },
    { id: 'n-mat-mosi', name: 'MAT_MOSI', kind: 'bus', endpoints: [{ id: 'mm1', label: 'nano-mcu.D11', binding: { componentRef: 'nano-mcu', partPinId: 'D11' } }, { id: 'mm2', label: 'MAT1.DIN', binding: { componentRef: 'MAT1', partPinId: 'DIN' } }] },
    { id: 'n-mat-cs', name: 'MAT_CS', kind: 'signal', endpoints: [{ id: 'mc1', label: 'nano-mcu.D10', binding: { componentRef: 'nano-mcu', partPinId: 'D10' } }, { id: 'mc2', label: 'MAT1.CS', binding: { componentRef: 'MAT1', partPinId: 'CS' } }] },
    { id: 'n-mat-clk', name: 'MAT_CLK', kind: 'bus', endpoints: [{ id: 'mk1', label: 'nano-mcu.D13', binding: { componentRef: 'nano-mcu', partPinId: 'D13' } }, { id: 'mk2', label: 'MAT1.CLK', binding: { componentRef: 'MAT1', partPinId: 'CLK' } }] },
  );
  writeFileSync(netPath, JSON.stringify(net, null, 2));

  const rtNet = await loadRuntimeNetlist(dir);
  const prepared = prepareProjectRun(rtNet, 'arduino:avr:nano:cpu=atmega328', null);
  assert.equal(prepared.ok, true);
  const { circuit } = prepared;
  assert.deepEqual(circuit.gaps, []);
  assert.equal(circuit.warnings.some((w) => /WS2812/i.test(w)), false, JSON.stringify(circuit.warnings));
  for (const ch of ['R', 'G', 'B']) {
    const dev = circuit.devices.find((d) => d.id === `RGB1:${ch}`);
    assert.ok(dev, `missing RGB1:${ch}`);
    assert.equal(dev.type, 'led');
    assert.equal(dev.activeLow, false);
  }
  const matDev = circuit.devices.find((d) => d.id === 'MAT1');
  assert.ok(matDev, 'missing MAT1 max7219 device');
  assert.equal(matDev.type, 'max7219');
  assert.equal(matDev.count, 2);

  const fake = fakeSimulation(counterWorld(true), {
    capabilities: { deviceTypes: [...FAKE_CAPABILITIES.deviceTypes, 'max7219'] },
  });
  t.after(fake.restore);
  const run = await runCli(['sim', 'run', '--plan', writePlan(dir, PRESS_PLAN), '--local', '--cwd', dir]);
  assert.equal(run.code, 0, JSON.stringify(run.env));
  assert.equal(run.env.warnings.some((w) => /WS2812/i.test(w.message)), false, JSON.stringify(run.env.warnings));
  const simMat = fake.calls.find((c) => c.kind === 'simulate')?.req?.circuit?.devices?.find((d) => d.id === 'MAT1');
  assert.equal(simMat?.type, 'max7219');
  assert.equal(simMat?.count, 2);
});

// ---------------------------------------------------------------- 跨仓：与桌面主进程同一翻译

test('runtime netlist and the run inputs (prepareIterbProjectRun: netlist, circuit, controls, warnings) are byte-identical to the desktop main process (migrated nano-button-counter without part_model/part_pins on disk, undeclared 3-pin button, blink/esp32-s3, dht-oled/esp32-devkit)', { skip: process.env.ITERX_DESKTOP_REPO ? false : 'set ITERX_DESKTOP_REPO=<iterxAI checkout> to compare with the desktop translation' }, async () => {
  const desktop = await loadDesktopTranslation(process.env.ITERX_DESKTOP_REPO);
  const nano = 'arduino:avr:nano:cpu=atmega328';
  // 迁移后的网表（元件不存 part_model/part_pins）：两边同一份 shared 采用身份从 选型/ 恢复
  const migrated = await nanoProject();
  const projects = [[migrated, nano]];
  // 没声明 digitalInputs 的三针有源按键：两边给出同一条接线缺口
  const button = await nanoProject();
  withThreePinButton(button, { ref: 'BTN1', model: '三针高电平轻触按键板', kind: 'button', catalog_ref: 'three-pin-high-level-momentary-button', part_model: { category_id: 'button', active_level: 'high', form_factor: 'module' }, part_pins: { pins: [{ id: 'gnd', name: 'GND', type: 'ground' }, { id: 'vcc', name: 'VCC', type: 'power_in' }, { id: 's', name: 'S', type: 'output' }] } });
  projects.push([button, nano]);
  for (const [recipe, board, fqbn] of [['blink', 'esp32-s3-generic', 'esp32:esp32:esp32s3'], ['dht-oled', 'esp32-devkit', 'esp32:esp32:esp32']]) {
    const dir = join(mkdtempSync(join(tmpdir(), 'iterx-xrepo-')), recipe);
    const c = await runCli(['create', dir, '--recipe', recipe, '--board', board, '--harness', 'codex']);
    assert.equal(c.code, 0, JSON.stringify(c.env));
    projects.push([dir, fqbn]);
  }
  const facts = (run) => JSON.stringify(run.ok ? { netlist: run.netlist, circuit: run.circuit, controls: run.controls, warnings: run.warnings } : run);
  for (const [dir, fqbn] of projects) {
    const mine = await loadRuntimeNetlist(dir);
    const theirs = await desktop.loadBoardNetlist(dir);
    assert.equal(JSON.stringify(mine), JSON.stringify(theirs), `${dir}: runtime netlist`);
    const network = (await desktop.readFunctionalConstraints(dir))?.simulationNetwork ?? null;
    // 桌面无窗口场景服务开会话：不接虚拟手机；CLI 没有设备构建记录，固件链接 Wi-Fi 的事实为 null
    const desktopRun = desktop.prepareIterbProjectRun({ netlist: theirs, fqbn, network, firmwareLinksWifi: null });
    const run = prepareProjectRun(mine, fqbn, network);
    assert.equal(facts(run), facts(desktopRun), `${dir}: run inputs`);
    assert.ok(run.ok && run.circuit.devices.length > 0, dir);
  }
  const migratedRun = prepareProjectRun(await loadRuntimeNetlist(migrated), nano, null);
  assert.ok(migratedRun.ok && migratedRun.netlist.components.every((c) => c.part_model && c.part_pins), 'the netlist gets part_model/part_pins back from the adopted snapshots');
  const buttonRun = prepareProjectRun(await loadRuntimeNetlist(button), nano, null);
  assert.ok(buttonRun.warnings.some((w) => w.code === 'COMPONENT_NOT_WIRED' && w.message.startsWith('BTN1 ')), JSON.stringify(buttonRun.warnings));
});

// ---------------------------------------------------------------- 真 iterb（联网装平台/库/模拟器）

test('E2E: Nano button counter on real iterb — press increments the counter, OLED is on, serial prints 1', { skip: E2E ? false : 'set ITERX_E2E=1 (network: iterb installs arduino:avr and the simulator)', timeout: 900_000 }, async () => {
  const dir = await nanoProject();
  const r = await runCli(['sim', 'run', '--plan', writePlan(dir, PRESS_PLAN), '--cwd', dir], { ITERB_HOME: E2E_ITERB_HOME });
  assert.equal(r.code, 0, JSON.stringify(r.env, null, 1).slice(0, 6000));
  assert.equal(r.env.data.scenario.verdict, 'passed');
  assert.equal(r.env.data.run.engine, 'avr8js');
  assert.equal(r.env.data.run.clock.controlled, true);
  assert.ok(r.env.data.scenario.serial.lines.includes('1'), r.env.data.scenario.serial.lines.join('|'));
  writeFileSync(join(dir, 'e2e-result.json'), JSON.stringify(r.env.data, null, 1));
});

test('E2E: ESP32-S3 blink project on real iterb — the smoke plan passes on esp-emu', { skip: E2E ? false : 'set ITERX_E2E=1 (network: iterb installs esp32:esp32 and esp-emu)', timeout: 1_800_000 }, async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'iterx-s3-')), 'blink-s3');
  const c = await runCli(['create', dir, '--recipe', 'blink', '--board', 'esp32-s3-generic', '--harness', 'codex']);
  assert.equal(c.code, 0, JSON.stringify(c.env));
  const r = await runCli(['sim', 'run', '--plan', 'sim/smoke.plan.json', '--cwd', dir], { ITERB_HOME: E2E_ITERB_HOME });
  assert.equal(r.code, 0, JSON.stringify(r.env, null, 1).slice(0, 6000));
  assert.equal(r.env.data.run.engine, 'esp-emu');
  assert.equal(r.env.data.scenario.verdict, 'passed');
  assert.match(readFileSync(join(dir, 'sim', 'smoke.plan.json'), 'utf8'), /pins\.GPIO48/);
});

// ---------------------------------------------------------------- Parity: observe-only / runs+changes / repeat-count / timeout / facts & preview-tests

test('sim run --plan: observe-only plan marks judged:false and does NOT clear an existing repeat-failure ledger; stop fix uses REPEATED_FAILURE_STOP_COUNT', async (t) => {
  const dir = await nanoProject();
  const failing = fakeSimulation(counterWorld(false));
  t.after(failing.restore);
  const judgePlan = writePlan(dir, PRESS_PLAN, 'sim/judge.plan.json');
  const first = await runCli(['sim', 'run', '--plan', judgePlan, '--cwd', dir]);
  assert.equal(first.code, 4);
  const second = await runCli(['sim', 'run', '--plan', judgePlan, '--cwd', dir]);
  assert.equal(second.code, 4);
  assert.equal(second.env.error.code, 'SIM_SCENARIO_REPEATED_FAILURE_STOP');
  assert.match(second.env.error.fix, new RegExp(`${REPEATED_FAILURE_STOP_COUNT} times`));
  assert.doesNotMatch(second.env.error.fix, /\b4 times\b/);
  const ledgerFile = join(dir, '.iterx', 'verification-repeat-failures.json');
  const beforeLedger = readFileSync(ledgerFile, 'utf8');
  assert.ok(JSON.parse(beforeLedger).entries.length > 0);

  // Pure observe plan: passes without judging and MUST NOT clear the ledger
  const observePlan = writePlan(dir, {
    steps: [{ action: 'wait', duration_ms: 200, expect: [{ ref: 'oled-ssd1306', path: 'display_on', observe: true }] }],
  }, 'sim/observe.plan.json');
  const obs = await runCli(['sim', 'run', '--plan', observePlan, '--cwd', dir]);
  assert.equal(obs.code, 0, JSON.stringify(obs.env));
  assert.equal(obs.env.data.judged, false);
  assert.match(obs.env.data.note, /observe/);
  assert.equal(readFileSync(ledgerFile, 'utf8'), beforeLedger, 'observe-only run must not mutate or clear the repeat-failure ledger');
});

test('perf/track1: iterx sim run reuses .iterx/stage/main and passes .iterx/device-build.json to prepareSimulation', async (t) => {
  const { fakeIterbPlatform } = await import('./helpers/fake-iterb.mjs');
  const dir = await nanoProject();
  const mf = JSON.parse(readFileSync(join(dir, 'iterx.json'), 'utf8'));
  mf.firmware = { boardId: 'arduino-uno' };
  writeFileSync(join(dir, 'iterx.json'), JSON.stringify(mf));
  writeFileSync(join(dir, 'src', 'main.ino'), 'void setup(){}\nvoid loop(){}\n');
  const home = mkdtempSync(join(tmpdir(), 'iterx-sim-reuse-'));
  await fakeIterbPlatform(home);
  const env = { ITERX_HOME: home };
  const built = await runCli(['build', '--local', '--cwd', dir], env);
  assert.equal(built.code, 0, JSON.stringify(built.env));

  const fake = fakeSimulation(counterWorld(true));
  t.after(fake.restore);
  const plan = writePlan(dir, PRESS_PLAN);
  const sim = await runCli(['sim', 'run', '--plan', plan, '--local', '--cwd', dir], env);
  assert.equal(sim.code, 0, JSON.stringify(sim.env));
  const prep = fake.calls.find((c) => c.kind === 'prepare');
  assert.ok(prep);
  assert.match(prep.req.sketch.replaceAll('\\', '/'), /\.iterx\/stage\/main$/);
  assert.ok(prep.req.deviceBuild?.identity?.schema, 'sim run forwards .iterx/device-build.json');
});
