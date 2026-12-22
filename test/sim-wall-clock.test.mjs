/**
 * [INPUT]: 依赖 node:test、src/cli.mjs、src/generated/cli-core.generated.js、test/helpers/fake-iterb-sim.mjs 与 test/helpers/auth.mjs。
 * [OUTPUT]: 验证墙钟仿真引擎（如经典 ESP32 QEMU，clock.controlled=false）的两条核心契约（CLI-052）：
 *           1) 带断言的 --plan / --scenario 在拿到 capabilities 后毫秒级前置拒绝（SIM_SCENARIO_REJECTED: firmware-cycle-scenario-unsupported），绝不触发 prepareSimulation 或 simulate；
 *           2) 无断言自由运行（mode='free'）不走受控时钟专用的 runIterbScenario，直接按实际供电网络执行冒烟仿真并完整返回串口日志、boot.setup、屏幕文本与外设输出，同时正确暴露没进 setup() 或 CPU 故障停机。
 * [POS]: test 的墙钟仿真引擎编排回归；离线复刻经典 ESP32 / QEMU 能力合同。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SIM_SCENARIO_REJECTION } from '../src/generated/cli-core.generated.js';
import { main } from '../src/cli.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { fakeSimulation } from './helpers/fake-iterb-sim.mjs';

const FIXTURE = new URL('./fixtures/nano-button-counter/', import.meta.url);

async function runCli(args, env = {}) {
  let out = '';
  let err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main([...args, '--json'], io, gateEnv(args, { ...process.env, ITERX_NO_BRIDGE: '1', ITERX_PROGRESS: '0', ...env }));
  return { code, env: JSON.parse(out.trim().split('\n').pop()), err };
}

async function projectCopy() {
  const dir = join(mkdtempSync(join(tmpdir(), 'iterx-sim-wall-')), 'proj');
  await cp(FIXTURE, dir, { recursive: true });
  return dir;
}

const QEMU_WALL_CLOCK = {
  clock: { controlled: false, reason: 'Espressif QEMU runs on host wall-clock time' },
};

test('CLI-052 (1): sim run --plan and --scenario on wall-clock engine (clock.controlled=false) reject BEFORE prepareSimulation or simulate', async (t) => {
  const dir = await projectCopy();
  mkdirSync(join(dir, 'sim'), { recursive: true });
  const planRel = 'sim/rangefinder.plan.json';
  writeFileSync(join(dir, planRel), JSON.stringify({
    steps: [{ action: 'wait', duration_ms: 1000, expect: [{ ref: 'oled-ssd1306', path: 'display_on', equals: true }] }],
  }));
  const legacyRel = 'sim/legacy.yaml';
  writeFileSync(join(dir, legacyRel), 'duration: 1s\nsteps:\n  - at: 200ms\n    expect: { gpio: { D2: 1 }, within: 200ms }\n');

  const fake = fakeSimulation({}, { engine: 'qemu', capabilities: QEMU_WALL_CLOCK });
  t.after(fake.restore);

  const planRes = await runCli(['sim', 'run', '--plan', planRel, '--local', '--cwd', dir]);
  assert.equal(planRes.code, 3, JSON.stringify(planRes.env));
  assert.equal(planRes.env.error.code, 'SIM_SCENARIO_REJECTED');
  assert.equal(planRes.env.error.details.rejection, SIM_SCENARIO_REJECTION.controlledClockUnsupported);
  assert.equal(fake.calls.filter((c) => c.kind === 'prepare' || c.kind === 'simulate').length, 0, 'must not compile or simulate when clock.controlled=false');

  const legacyRes = await runCli(['sim', 'run', '--scenario', join(dir, legacyRel), '--local', '--cwd', dir]);
  assert.equal(legacyRes.code, 3, JSON.stringify(legacyRes.env));
  assert.equal(legacyRes.env.error.code, 'SIM_SCENARIO_REJECTED');
  assert.equal(legacyRes.env.error.details.rejection, SIM_SCENARIO_REJECTION.controlledClockUnsupported);
  assert.equal(fake.calls.filter((c) => c.kind === 'prepare' || c.kind === 'simulate').length, 0, 'legacy scenario must also short-circuit before prepare/simulate');
});

test('CLI-052 (2): sim run --duration (free mode) on wall-clock engine runs QEMU smoke simulation and returns serial, boot, text and device outputs', async (t) => {
  const dir = await projectCopy();
  const frameBytes = Buffer.alloc(1024);
  frameBytes.fill(0xff, 0, 128);
  const oledState = {
    on: true,
    inverted: false,
    allOn: false,
    frame: { format: 'mono1-msb-rows', width: 128, height: 64, sha256: 'c'.repeat(64), data: frameBytes.toString('base64'), on: true, inverted: false },
  };
  const fake = fakeSimulation({
    serial: '[TLR_BOOT] rangefinder online\r\nTLR dist=420mm f/2.8\r\n',
    deviceState: (id) => (id === 'oled-ssd1306' ? oledState : {}),
  }, {
    engine: 'qemu',
    capabilities: QEMU_WALL_CLOCK,
    boot: { level: 'library', via: 'hal-shim', setup: true, starts: 1 },
    text: { level: 'library', via: 'gfx-shim', lines: ['420mm'] },
  });
  t.after(fake.restore);

  const res = await runCli(['sim', 'run', '--duration', '2600ms', '--local', '--cwd', dir]);
  assert.equal(res.code, 0, JSON.stringify(res.env));
  assert.equal(res.env.ok, true);
  const d = res.env.data;
  assert.equal(d.mode, 'free');
  assert.equal(d.verdict, 'not_judged');
  assert.equal(d.scenario.verdict, 'passed');
  assert.equal(d.scenario.clock, 'wall-clock');
  assert.deepEqual(d.scenario.serial.lines, ['[TLR_BOOT] rangefinder online', 'TLR dist=420mm f/2.8']);
  assert.equal(d.run.engine, 'qemu');
  assert.equal(d.run.clock.controlled, false);
  assert.equal(d.run.boot.setup, true);
  assert.deepEqual(d.run.text, { level: 'library', via: 'gfx-shim', lines: ['420mm'] });
  const oledOut = d.scenario.steps[0].outputs.find((o) => o.ref === 'oled-ssd1306');
  assert.ok(oledOut, `expected oled-ssd1306 output in ${JSON.stringify(d.scenario.steps[0].outputs)}`);
  assert.equal(oledOut.props.display_on, true);
  assert.equal(fake.calls.filter((c) => c.kind === 'prepare').length, 1);
  const simCalls = fake.calls.filter((c) => c.kind === 'simulate');
  assert.equal(simCalls.length, 1);
  assert.equal(simCalls[0].req.duration, '3800ms', 'adds 1200ms ROM/bootloader allowance so 2600ms covers actual sketch execution');
});

test('CLI-052 (3): wall-clock free mode still surfaces boot.setup===false and stoppedBy==="fault" as firmware failures (exit 4)', async (t) => {
  const dir = await projectCopy();
  const bootFail = fakeSimulation({ serial: '' }, {
    engine: 'qemu',
    capabilities: QEMU_WALL_CLOCK,
    boot: { level: 'library', via: 'hal-shim', setup: false, starts: 1 },
  });
  try {
    const r = await runCli(['sim', 'run', '--duration', '1s', '--local', '--cwd', dir]);
    assert.equal(r.code, 4, JSON.stringify(r.env));
    assert.equal(r.env.error.code, 'SIM_FIRMWARE_NOT_REACHED_SETUP');
  } finally {
    bootFail.restore();
  }

  const faultFail = fakeSimulation({
    serial: '',
    fault: { at: 200, reason: 'LoadProhibited', pc: '0x400d1234', backtrace: [], report: 'Guru Meditation' },
  }, {
    engine: 'qemu',
    capabilities: QEMU_WALL_CLOCK,
    boot: { level: 'library', via: 'hal-shim', setup: true, starts: 1 },
  });
  t.after(faultFail.restore);
  const r2 = await runCli(['sim', 'run', '--duration', '1s', '--local', '--cwd', dir]);
  assert.equal(r2.code, 4, JSON.stringify(r2.env));
  assert.equal(r2.env.error.code, 'SIM_FIRMWARE_FAULT');
});
