/**
 * [INPUT]: 依赖 src/sim/engine-fit、src/cli 的 `sim run`、test/helpers/fake-iterb-sim 与 toolchain/iterb 的测试接缝。
 * [OUTPUT]: 装到的引擎比电路合同旧时的回归：收不了的器件整台摘下并说明原因、其余照常运行、对它的断言不放行。
 * [POS]: 默认离线套件；引擎目录在用例里给定，不随装到的 iterb 版本变化。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fitCircuitToEngine } from '../src/sim/engine-fit.mjs';
import { setIterbEngine } from '../src/toolchain/iterb.mjs';
import { main } from '../src/cli.mjs';
import { migrateProjectWiring } from '../src/project/migrate.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { fakeSimulation } from './helpers/fake-iterb-sim.mjs';

const entry = (type, pins, params = {}, optionalPins = []) => ({ type, pins, optionalPins, params });
const CATALOG = [
  entry('servo', ['signal'], { range: { default: 180, hint: 'number 1..720' } }),
  entry('dc-motor', [], {}, ['m1', 'm2']),
  entry('h-bridge', [], { chip: { default: 'tb6612fng', hint: 'tb6612fng | l298n' } }, ['in1', 'in2', 'out1', 'out2']),
  entry('ads1110', ['sda', 'scl'], { address: { default: 72, hint: '0x48 | 0x49' } }),
  entry('gc9a01', ['mosi'], {}),
];
const device = (id, type, pins, params = {}) => ({ id, type, pins, ...params });
const circuitOf = (devices) => ({
  devices,
  bindings: devices.map((d) => ({ id: d.id, ref: d.id.split(':')[0], type: d.type, inputs: d.type === 'cst816d' ? [{ controlId: 'touch' }] : [] })),
  modelControls: devices.filter((d) => d.type === 'cst816d').map((d) => ({ ref: d.id.split(':')[0], id: 'touch' })),
  gaps: [],
});
const dropped = (devices) => fitCircuitToEngine(circuitOf(devices), CATALOG).unsupported.map((u) => `${u.ref}:${u.type}`);

test('engine-fit：认识的电路原样交回', () => {
  const circuit = circuitOf([device('S1', 'servo', { signal: 'D9' }, { range: 180 }), device('A1', 'ads1110', { sda: 'A4', scl: 'A5' }, { address: 72 })]);
  assert.equal(fitCircuitToEngine(circuit, CATALOG).circuit, circuit);
});

test('engine-fit：不认识的类型、字段、取值、引脚都整台摘下并记进 gaps', () => {
  const out = fitCircuitToEngine(circuitOf([
    device('F1', 'pwm-fan', { pwm: 'D3' }),
    device('S1', 'servo', { signal: 'D9' }, { mode: 'continuous' }),
    device('H1', 'h-bridge', { in1: 'D4', in2: 'D5' }, { chip: 'at8236' }),
    device('M1', 'dc-motor', { m1: 'D6', m2: 'D7', encA: 'D2' }),
    device('S2', 'servo', { signal: 'D10' }),
  ]), CATALOG);
  assert.deepEqual(out.circuit.devices.map((d) => d.id), ['S2']);
  assert.deepEqual(out.circuit.bindings.map((b) => b.id), ['S2']);
  assert.deepEqual(out.circuit.gaps.map((g) => g.ref), ['F1', 'S1', 'H1', 'M1']);
  assert.match(out.unsupported[1].reason, /"mode" of servo/);
  assert.match(out.unsupported[2].reason, /chip "at8236"/);
  assert.match(out.unsupported[3].reason, /"encA" pin/);
});

test('engine-fit：只靠被摘器件驱动的负载一起摘，不留一个永远不动的电机', () => {
  assert.deepEqual(dropped([
    device('H1', 'h-bridge', { in1: 'D4', in2: 'D5', out1: 'net:H1_out1', out2: 'net:H1_out2' }, { chip: 'at8236' }),
    device('M1', 'dc-motor', { m1: 'net:H1_out1', m2: 'net:H1_out2' }),
  ]), ['H1:h-bridge', 'M1:dc-motor']);
  // 反过来只摘负载，驱动照常
  assert.deepEqual(dropped([
    device('H1', 'h-bridge', { in1: 'D4', in2: 'D5', out1: 'net:H1_out1' }),
    device('P1', 'linear-actuator', { m1: 'net:H1_out1' }),
  ]), ['P1:linear-actuator']);
});

test('engine-fit：同一位号只摘装不上的那一台，连同它的输入控件', () => {
  const out = fitCircuitToEngine(circuitOf([
    device('LCD', 'gc9a01', { mosi: 'D11' }),
    device('LCD:touch', 'cst816d', { sda: 'A4' }),
  ]), CATALOG);
  assert.deepEqual(out.circuit.bindings.map((b) => b.id), ['LCD']);
  assert.deepEqual(out.circuit.modelControls, []);
});

// ---------------------------------------------------------------- sim run 整条链
const FIXTURE = new URL('./fixtures/nano-button-counter/', import.meta.url);

async function runWithout(type, args, plan) {
  const dir = join(mkdtempSync(join(tmpdir(), 'iterx-fit-')), 'nano');
  await cp(FIXTURE, dir, { recursive: true });
  await migrateProjectWiring(dir);
  if (plan) { mkdirSync(join(dir, 'sim'), { recursive: true }); writeFileSync(join(dir, 'sim/plan.json'), JSON.stringify(plan)); }
  const real = await import('@iterx/builder');
  const catalog = await real.simDevices();
  const restoreCatalog = setIterbEngine({ simDevices: async () => catalog.filter((d) => d.type !== type) });
  const fake = fakeSimulation({ serial: 'ready\r\n', device: () => null, pin: () => 1 });
  try {
    let out = '';
    const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
    const argv = ['sim', 'run', ...args, '--cwd', dir, '--json'];
    await main(argv, io, gateEnv(argv, { ...process.env, ITERX_NO_BRIDGE: '1', ITERX_PROGRESS: '0' }));
    return { result: JSON.parse(out.trim().split('\n').pop()), calls: fake.calls };
  } finally { fake.restore(); restoreCatalog(); }
}

test('sim run：引擎没有某个器件时其余照跑，回执写明哪台没法验证', async () => {
  const { result, calls } = await runWithout('ssd1306', ['--duration', '500ms']);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.data.verdict, 'not_judged');
  assert.deepEqual(result.data.unverifiable.map((u) => u.type), ['ssd1306']);
  assert.ok(result.warnings.some((w) => w.code === 'DEVICE_CAPABILITY_MISSING' && /unverifiable/.test(w.message)));
  const sent = calls.find((c) => c.req?.circuit)?.req.circuit.devices ?? [];
  assert.ok(sent.length > 0 && sent.every((d) => d.type !== 'ssd1306'), JSON.stringify(sent));
});

test('sim run：对摘下器件的断言不放行，并带上原因', async () => {
  const { result } = await runWithout('ssd1306', ['--plan', 'sim/plan.json'], {
    steps: [{ action: 'wait', duration_ms: 300, expect: [{ ref: 'oled-ssd1306', path: 'display_on', equals: true }] }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'SIM_SCENARIO_REJECTED');
  assert.ok(result.warnings.some((w) => /oled-ssd1306 \(ssd1306\)/.test(w.message)), JSON.stringify(result.warnings));
});
