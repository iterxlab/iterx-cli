/**
 * [INPUT]: 依赖 node:test、src/commands/dev-verify.mjs 与临时测试工程。
 * [OUTPUT]: 验证 iterx dev-verify 的全流程串联（check → build → sim → 可选 board / assembly）、失败阻断、错误码/exitCode/fix 透传及参数校验。
 * [POS]: test 的 dev-verify 命令回归；使用注入 runners 隔离外部工具链/桌面进程。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { command, run } from '../src/commands/dev-verify.mjs';

function makeProject() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-dev-verify-')));
  writeFileSync(join(root, 'iterx.json'), JSON.stringify({ name: 'demo', firmware: { boardId: 'arduino-uno' } }));
  mkdirSync(join(root, 'sim'), { recursive: true });
  writeFileSync(join(root, 'sim', 'smoke.plan.json'), JSON.stringify({ steps: [{ action: 'wait', duration_ms: 100 }] }));
  return root;
}

test('dev-verify runs check -> build -> sim (auto-detecting sim/smoke.plan.json) and returns structured summary', async () => {
  const root = makeProject();
  try {
    const calls = [];
    const runners = {
      check: async (ctx) => { calls.push(['check', ctx.argv]); return { ok: true, status: 'ok', data: { via: 'runtime', verdict: 'passed' }, warnings: [] }; },
      build: async (ctx) => { calls.push(['build', ctx.argv]); return { ok: true, status: 'ok', data: { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', via: 'local' }, warnings: [] }; },
      sim: async (ctx) => { calls.push(['sim', ctx.argv]); return { ok: true, status: 'ok', data: { via: 'local', verdict: 'passed', run: { engine: 'avr8js' } }, warnings: [] }; },
    };
    const res = await run({ argv: [root, '--local'], cwd: root, env: process.env, json: false, flags: {}, io: {}, runners });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.summary.total, 3);
    assert.equal(res.data.summary.passed, 3);
    assert.equal(res.data.summary.failed, 0);
    assert.deepEqual(calls.map((c) => c[0]), ['check', 'build', 'sim']);
    assert.ok(calls[2][1].includes('--plan'));
    assert.ok(calls[2][1].includes('sim/smoke.plan.json'));
    assert.match(res.data.text, /dev-verify: 3\/3 stage\(s\) passed/);
    assert.ok(res.data.next.some((cmd) => cmd.includes('iterx verify firmware')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dev-verify supports --skip-sim, --with-board, --with-assembly, --board and propagates warnings', async () => {
  const root = makeProject();
  try {
    const calls = [];
    const runners = {
      check: async () => { calls.push('check'); return { ok: true, status: 'ok', data: { verdict: 'passed' }, warnings: [] }; },
      build: async (ctx) => {
        calls.push('build');
        assert.ok(ctx.argv.includes('esp32-s3-generic'));
        return { ok: true, status: 'warn', data: { boardId: 'esp32-s3-generic' }, warnings: [{ code: 'COMPILER_WARNING', message: 'unused var' }] };
      },
      board: async (ctx) => {
        calls.push('board');
        assert.deepEqual(ctx.argv.slice(0, 4), ['generate', root, '--mode', 'plan']);
        return { ok: true, status: 'ok', data: { mode: 'plan' }, warnings: [] };
      },
      assembly: async (ctx) => {
        calls.push('assembly');
        assert.deepEqual(ctx.argv, ['inspect', root, '--json']);
        return { ok: true, status: 'ok', data: { host: 'runtime', version: 2 }, warnings: [] };
      },
    };
    const res = await run({ argv: ['--board', 'esp32-s3', '--skip-sim', '--with-board', '--with-assembly', '--json'], cwd: root, env: process.env, json: true, flags: {}, io: {}, runners });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 'warn');
    assert.deepEqual(calls, ['check', 'build', 'board', 'assembly']);
    assert.equal(res.data.summary.skipped, 1);
    assert.equal(res.data.summary.passed, 4);
    assert.equal(res.warnings[0].stage, 'build');
    assert.equal(res.warnings[0].code, 'COMPILER_WARNING');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dev-verify fails fast on stage error, preserves exitCode/error.code, and emits executable fix', async () => {
  const root = makeProject();
  try {
    const calls = [];
    const runners = {
      check: async () => { calls.push('check'); return { ok: true, status: 'ok', data: { verdict: 'passed' }, warnings: [] }; },
      build: async () => {
        calls.push('build');
        return { ok: false, status: 'error', exitCode: 1, error: { code: 'BUILD_FAILED', message: 'src/main.ino:3: error', fix: 'fix src/main.ino:3 and run `iterx build --local --json`' }, warnings: [] };
      },
      sim: async () => { calls.push('sim'); return { ok: true, status: 'ok', data: {} }; },
    };
    const res = await run({ argv: ['--json'], cwd: root, env: process.env, json: true, flags: {}, io: {}, runners });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.error.code, 'BUILD_FAILED');
    assert.match(res.error.fix, /iterx build --local --json/);
    assert.equal(res.data.failedStage, 'build');
    assert.deepEqual(calls, ['check', 'build']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dev-verify validates usage, missing project, unsupported board, and conflicting flags', async () => {
  const root = makeProject();
  try {
    const rMissing = await run({ argv: ['--json'], cwd: tmpdir(), env: process.env, json: true, flags: {}, io: {} });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.error.code, 'PROJECT_NOT_FOUND');
    assert.match(rMissing.error.fix, /iterx create/);

    const rConflict = await run({ argv: ['--skip-sim', '--plan', 'sim/smoke.plan.json', '--json'], cwd: root, env: process.env, json: true, flags: {}, io: {} });
    assert.equal(rConflict.ok, false);
    assert.equal(rConflict.error.code, 'USAGE');
    assert.equal(rConflict.exitCode, 2);

    const rBoard = await run({ argv: ['--board', 'bogus-board-xyz', '--json'], cwd: root, env: process.env, json: true, flags: {}, io: {} });
    assert.equal(rBoard.ok, false);
    assert.equal(rBoard.error.code, 'BOARD_UNSUPPORTED');
    assert.match(rBoard.error.fix, /iterx rules firmware --json/);

    const rBadFlag = await run({ argv: ['--bogus-flag'], cwd: root, env: process.env, json: true, flags: {}, io: {} });
    assert.equal(rBadFlag.ok, false);
    assert.equal(rBadFlag.error.code, 'USAGE');
    assert.equal(rBadFlag.error.fix, command.usage);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
