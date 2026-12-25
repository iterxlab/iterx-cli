/**
 * [INPUT]: 依赖 node:test、CLI 测试入口、假桥接（project.verify-report 按桌面端 actions.ts 回答：跑完的验收一律成功信封 + 类型化运行）、
 *          协议 3 假运行时（脚本化 project:verify / project:cancel-verify 与进度事件）、bridge/project-verify 的请求构造与 verificationOutcome、
 *          cli-core verificationDecision、MCP 工具表、ITERX_DESKTOP_REPO 时桌面端真实 zod 合同（helpers/desktop-contract）。
 * [OUTPUT]: 验证 iterx verify / iterx check 的路由（声明 project.verify-report → 桥接；在线但没有该能力 → DESKTOP_TOO_OLD 且不起运行时、不走 tool.run；
 *           桌面端不在线或 ITERX_NO_BRIDGE=1 → 运行时 IPC project:verify，含进度事件、超时取消、旧运行时），请求体，
 *           结论与退出码只由报告判定（passed 0；failed/blocked/partial/unverifiable/重复失败/断言属性不存在 4，码与下一步 = verificationDecision；
 *           target 不合法 2；宿主不可用、回执读不懂 3；取消 1），iterx check = verify project，MCP isError 与 CLI 信封同一判定，
 *           以及请求/回执与桌面合同逐字段一致。
 * [POS]: test 的正式验收回归；验收编排在桌面端主进程，这里只锁住 CLI 与桌面桥接/运行时 IPC 的契约。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { stopRuntime } from '../src/bridge/runtime.mjs';
import { projectVerifyArgs, projectVerifyRequest, projectSimulationTrialRequest, verificationOutcome, trialOutcome } from '../src/bridge/project-verify.mjs';
import {
  ProjectSimulationTrialReqSchema,
  ProjectSimulationTrialResSchema,
  verificationDecision,
} from '../src/generated/cli-core.generated.js';
import { gateEnv } from './helpers/auth.mjs';
import { startFakeBridge, verificationRun } from './helpers/fake-bridge.mjs';
import { makeFakeRuntime } from './helpers/fake-runtime.mjs';
import { loadDesktopContract, issues } from './helpers/desktop-contract.mjs';

const rmRetry = (d) => rm(d, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });

function makeProject() {
  const home = mkdtempSync(join(tmpdir(), 'iterx-verify-home-'));
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-verify-project-')));
  writeFileSync(join(project, 'iterx.json'), JSON.stringify({ name: 'lamp' }));
  return { home, project };
}

async function cli(argv, env, cwd, { signal } = {}) {
  let out = '', err = '';
  const io = { stdout: { write: (x) => { out += x; } }, stderr: { write: (x) => { err += x; } } };
  const code = await main(['--cwd', cwd, ...argv], io, gateEnv(argv, env), ...(signal ? [{ signal }] : []));
  return { code, json: JSON.parse(out.trim().split('\n').pop()), stderr: err };
}

const okEnv = (data) => ({ ok: true, status: 'ok', data, error: null, warnings: [] });
/** 桌面端 project.verify-report 的回答：跑完的验收一律成功信封，data = {path, target, run, changedFiles}。 */
const reportReply = (path, target, run, changedFiles = []) => okEnv({ path, target, run, changedFiles });

/** 每种未通过结论的运行与期望的码（码由 cli-core verificationDecision 与桌面 pipeline 同一函数给出）。 */
const NOT_PASSED = [
  ['failed', () => verificationRun('simulation', 'failed'), 'PROJECT_VERIFICATION_FAILED'],
  ['blocked', () => verificationRun('simulation', 'blocked'), 'PROJECT_VERIFICATION_BLOCKED'],
  ['partial', () => verificationRun('simulation', 'partial'), 'PROJECT_VERIFICATION_PARTIAL'],
  ['unverifiable', () => verificationRun('simulation', 'unverifiable'), 'PROJECT_VERIFICATION_UNVERIFIABLE'],
  ['assertion property unknown', () => verificationRun('simulation', 'blocked', { checks: [{ check: 'simulation', status: 'blocked', reasonCode: 'ASSERTION_PROPERTY_UNKNOWN', summary: '断言写了元件没有的属性' }] }), 'PROJECT_VERIFICATION_ASSERTION_PROPERTY_UNKNOWN'],
];

/** 旧版桌面端“同样失败两次就停”的报告；现行合同已删掉该字段和停手结论码。 */
const OLD_REPEATED = [
  verificationRun('simulation', 'failed', { repeated: { code: 'REPEATED_FAILURE_STOP', instruction: '已连续第 2 次同样失败，停止重试。' } }),
  verificationRun('simulation', 'blocked', { repeated: { code: 'REPEATED_FAILURE_REFUSED', instruction: '没有改动，拒绝再执行。' } }),
];

/** 旧报告照样读得出来：按结论给码和下一步、退出 4，不再叫停；原结论码留在 data.report.verdict_code。 */
function assertOldRepeated(json, run) {
  const { repeated_failure: _removed, ...report } = run.report;
  assert.equal(json.error.code, `PROJECT_VERIFICATION_${report.verdict.toUpperCase()}`);
  assert.equal(json.error.fix, verificationDecision(report).next);
  assert.deepEqual(json.data.report, report);
}

/* ------------------------------------------------------------------ *
 * 唯一判定：同一份报告 → CLI 信封、退出码、MCP isError
 * ------------------------------------------------------------------ */

test('verificationOutcome: only a passed report is ok/exit 0; every other verdict is the decision code, its next step and exit 4', () => {
  const passed = verificationOutcome({ via: 'desktop', target: 'simulation', run: verificationRun('simulation', 'passed') });
  assert.equal(passed.ok, true);
  assert.equal(passed.data.verdict, 'passed');
  for (const [name, run, code] of NOT_PASSED) {
    const r = run();
    const out = verificationOutcome({ via: 'runtime', target: 'simulation', run: r });
    const decision = verificationDecision(r.report);
    assert.equal(out.ok, false, name);
    assert.equal(out.exitCode, 4, name);
    assert.equal(out.error.code, code, name);
    assert.equal(decision.code, code, name);
    assert.equal(out.error.fix, decision.next, name);
    assert.equal(out.error.message, r.report.verdict_message, name);
    assert.equal(out.data.report, r.report, `${name}: the full report is in data.report`);
  }
  const notRun = verificationOutcome({ via: 'runtime', target: 'everything', run: { execution: { notExecuted: true, code: 'PROJECT_VERIFICATION_TARGET_REQUIRED', message: 'target 必须明确' } } });
  assert.equal(notRun.exitCode, 2);
  const cancelled = verificationOutcome({ via: 'runtime', target: 'firmware', run: { ...verificationRun('firmware', 'blocked'), execution: 'cancelled' } });
  assert.equal(cancelled.error.code, 'CANCELLED');
  assert.equal(cancelled.exitCode, 1);
});

/* ------------------------------------------------------------------ *
 * 桌面端在线：project.verify-report（无窗口）
 * ------------------------------------------------------------------ */

test('verify: desktop declaring project.verify-report gets one bridge call with the contract body; passed exits 0 with the report', async () => {
  const { home, project } = makeProject();
  const fb = await startFakeBridge({ home, features: ['project.verify-report', 'tool.run.threadless'], handlers: {
    'project.verify-report': (b) => reportReply(b.path, b.target, verificationRun(b.target, 'passed'), ['.iterx/verification/simulation.json']),
  } });
  try {
    const r = await cli(['verify', 'simulation', '--require-simulation-change', 'false', '--json'], { ITERX_HOME: home }, project);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.data.via, 'desktop');
    assert.equal(r.json.data.verdict, 'passed');
    assert.equal(r.json.data.report.kind, 'iterx_project_verification');
    assert.deepEqual(r.json.data.changedFiles, ['.iterx/verification/simulation.json']);
    assert.deepEqual(fb.requests.filter((q) => q.action === 'project.verify-report').map((q) => q.body), [{ path: project, target: 'simulation', requireSimulationChange: false }]);
    assert.equal(fb.requests.some((q) => q.action === 'tool.run'), false, 'no windowed tool.run route');
    assert.equal(existsSync(join(project, '.iterx')), false, 'the CLI holds no project lock (the host does)');
  } finally {
    await fb.close(); await rmRetry(home); await rmRetry(project);
  }
});

test('verify via project.verify-report: every non-passing verdict exits 4 with the decision code and the full report; BAD_REQUEST 2; PROJECT_LOCKED 3; unreadable report 3', async () => {
  const { home, project } = makeProject();
  let reply;
  const fb = await startFakeBridge({ home, features: ['project.verify-report'], handlers: { 'project.verify-report': () => reply } });
  try {
    for (const [name, run, code] of NOT_PASSED) {
      reply = reportReply(project, 'simulation', run(), ['.iterx/verification/simulation.json']);
      const r = await cli(['verify', 'simulation', '--json'], { ITERX_HOME: home }, project);
      assert.equal(r.code, 4, `${name}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.error.code, code);
      assert.ok(r.json.error.fix, name);
      assert.equal(r.json.data.report.verdict_code, code);
      assert.deepEqual(r.json.data.changedFiles, ['.iterx/verification/simulation.json']);
    }
    for (const run of OLD_REPEATED) {
      reply = reportReply(project, 'simulation', run);
      const r = await cli(['verify', 'simulation', '--json'], { ITERX_HOME: home }, project);
      assert.equal(r.code, 4, JSON.stringify(r.json));
      assertOldRepeated(r.json, run);
    }
    reply = { __status: 400, __envelope: { ok: false, status: 'error', data: null, error: { code: 'BAD_REQUEST', message: 'target: Invalid enum value', fix: 'pass {...}' }, warnings: [] } };
    const bad = await cli(['verify', 'everything', '--json'], { ITERX_HOME: home }, project);
    assert.equal(bad.code, 2);
    assert.equal(bad.json.error.code, 'BAD_REQUEST');
    reply = { __status: 400, __envelope: { ok: false, status: 'error', data: null, error: { code: 'PROJECT_LOCKED', message: 'held', fix: 'wait' }, warnings: [] } };
    const locked = await cli(['verify', 'firmware', '--json'], { ITERX_HOME: home }, project);
    assert.equal(locked.code, 3);
    assert.equal(locked.json.data.via, 'desktop');
    // 旧形状（工具信封 + verdict）读不懂就如实说，不按 ok 猜结论
    reply = okEnv({ path: project, target: 'firmware', verdict: 'failed', report: { verdict: 'failed' }, envelope: { status: 'success' }, changedFiles: [] });
    const legacy = await cli(['verify', 'firmware', '--json'], { ITERX_HOME: home }, project);
    assert.equal(legacy.code, 3);
    assert.equal(legacy.json.error.code, 'VERIFY_REPORT_INVALID');
  } finally {
    await fb.close(); await rmRetry(home); await rmRetry(project);
  }
});

test('verify: a desktop without project.verify-report (older desktop, project.verify or tool.run only) is DESKTOP_TOO_OLD — no tool.run, no runtime; usage errors exit 2', async () => {
  const { home, project } = makeProject();
  const rt = await makeFakeRuntime();
  const env = { ITERX_HOME: home, ITERX_RUNTIME_DIR: rt.dir };
  const fb = await startFakeBridge({ home, features: ['project.verify', 'tool.run.threadless'] });
  try {
    const old = await cli(['verify', 'firmware', '--json'], env, project);
    assert.equal(old.code, 3);
    assert.equal(old.json.error.code, 'DESKTOP_TOO_OLD');
    assert.equal(fb.requests.some((q) => q.action === 'tool.run' || q.action === 'project.verify'), false);
    assert.deepEqual(rt.starts(home), []);
    for (const argv of [['verify'], ['verify', 'a', 'b'], ['verify', 'simulation', '--require-simulation-change', 'maybe'], ['verify', 'firmware', '--timeout', 'soon'], ['check', '--local'], ['check', 'extra']]) {
      const r = await cli([...argv, '--json'], env, project);
      assert.equal(r.code, 2, argv.join(' '));
    }
  } finally {
    await fb.close(); rt.cleanup(); await rmRetry(home); await rmRetry(project);
  }
});

test('check: iterx check is iterx verify project — same route, same decision', async () => {
  const { home, project } = makeProject();
  let verdict = 'passed';
  const fb = await startFakeBridge({ home, features: ['project.verify-report'], handlers: {
    'project.verify-report': (b) => reportReply(b.path, b.target, verificationRun(b.target, verdict)),
  } });
  try {
    const passed = await cli(['check', '--json'], { ITERX_HOME: home }, project);
    assert.equal(passed.code, 0, JSON.stringify(passed.json));
    assert.equal(passed.json.data.target, 'project');
    verdict = 'failed';
    const failed = await cli(['check', '--json'], { ITERX_HOME: home }, project);
    assert.equal(failed.code, 4);
    assert.equal(failed.json.error.code, 'PROJECT_VERIFICATION_FAILED');
    assert.deepEqual(fb.requests.filter((q) => q.action === 'project.verify-report').map((q) => q.body.target), ['project', 'project']);
    assert.equal(fb.requests.some((q) => q.action === 'project.check'), false, 'project.check no longer exists');
  } finally {
    await fb.close(); await rmRetry(home); await rmRetry(project);
  }
});

test('check offline: no desktop and no usable runtime is an environment error (exit 3), never a local verdict', async () => {
  const { home, project } = makeProject();
  const empty = mkdtempSync(join(tmpdir(), 'iterx-no-runtime-'));
  try {
    const r = await cli(['check', '--json'], { ITERX_HOME: home, ITERX_NO_BRIDGE: '1', ITERX_RUNTIME_DIR: empty }, project);
    assert.equal(r.code, 3, JSON.stringify(r.json));
    assert.match(r.json.error.code, /^RUNTIME_/);
  } finally {
    await rmRetry(home); await rmRetry(project); await rmRetry(empty);
  }
});

/* ------------------------------------------------------------------ *
 * 桌面端不在线 → 运行时 IPC project:verify
 * ------------------------------------------------------------------ */

async function runtimeSetup() {
  const { home, project } = makeProject();
  const rt = await makeFakeRuntime({ version: '9.9.9' });
  const env = { ITERX_HOME: home, ITERX_RUNTIME_DIR: rt.dir };
  return {
    home, project, rt, env,
    async cleanup() { await stopRuntime(env); rt.cleanup(); await rmRetry(home); await rmRetry(project); },
  };
}

const progress = (check, phase, status) => ({ channel: 'project:event:verify-progress', payload: { requestId: '$requestId', projectPath: 'x', check, phase, ...(status ? { status } : {}) } });
const runtimeReply = (run, changedFiles = []) => ({ value: { requestId: '$requestId', run, changedFiles } });

test('verify without the desktop: runtime session project:open + project:verify, progress events streamed, same decision as the bridge', async () => {
  const s = await runtimeSetup();
  try {
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'project:verify': { events: [progress('compile', 'started'), progress('compile', 'finished', 'passed'), { channel: 'project:event:verify-progress', payload: { requestId: 'someone-else', projectPath: 'x', check: 'drc', phase: 'started' } }], ...runtimeReply(verificationRun('simulation', 'passed'), ['.iterx/verification/simulation.json']) },
    });
    const r = await cli(['verify', 'simulation', '--require-simulation-change', 'true', '--json'], { ...s.env, ITERX_NO_BRIDGE: '1' }, s.project);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.data.via, 'runtime');
    assert.equal(r.json.data.verdict, 'passed');
    assert.deepEqual(r.json.data.changedFiles, ['.iterx/verification/simulation.json']);
    const calls = s.rt.ipcCalls(s.home);
    assert.deepEqual(calls.map((c) => c.channel), ['project:open', 'project:verify']);
    const req = calls[1].req;
    assert.match(req.requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(req, { requestId: req.requestId, projectPath: s.project, target: 'simulation', require_simulation_change: true });
    const events = r.stderr.trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.phase === 'verify');
    assert.deepEqual(events.map((e) => [e.id, e.message]), [['compile', 'compile started'], ['compile', 'compile passed']], 'only this request’s progress, in order');
    assert.equal(existsSync(join(s.project, '.iterx')), false, 'the CLI took no project lock (the host owns it)');
  } finally {
    await s.cleanup();
  }
});

test('verify via runtime: non-passing verdicts 4, not executed 2, protocol-2 envelope 3, old runtime 3, timeout cancels', async (t) => {
  const s = await runtimeSetup();
  const env = { ...s.env, ITERX_NO_BRIDGE: '1' };
  try {
    for (const [name, run, code] of NOT_PASSED) {
      s.rt.scriptIpc(s.home, { 'project:verify': runtimeReply(run()) });
      const r = await cli(['verify', 'simulation', '--json'], env, s.project);
      assert.equal(r.code, 4, `${name}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.error.code, code);
      assert.equal(r.json.data.via, 'runtime');
    }
    for (const run of OLD_REPEATED) {
      s.rt.scriptIpc(s.home, { 'project:verify': runtimeReply(run) });
      const r = await cli(['verify', 'simulation', '--json'], env, s.project);
      assert.equal(r.code, 4, JSON.stringify(r.json));
      assertOldRepeated(r.json, run);
    }
    s.rt.scriptIpc(s.home, { 'project:verify': runtimeReply({ execution: { notExecuted: true, code: 'PROJECT_VERIFICATION_TARGET_REQUIRED', message: 'target 必须明确' } }) });
    const bad = await cli(['verify', 'everything', '--json'], env, s.project);
    assert.equal(bad.code, 2);
    assert.equal(bad.json.error.code, 'PROJECT_VERIFICATION_TARGET_REQUIRED');

    // 协议 2 的回执（工具信封）：读不懂就是环境错误，不能把 ok:true 当通过
    s.rt.scriptIpc(s.home, { 'project:verify': { value: { requestId: '$requestId', envelope: { ok: true, status: 'success', content: '{"verdict":"failed"}' }, changedFiles: [] } } });
    const legacy = await cli(['verify', 'firmware', '--json'], env, s.project);
    assert.equal(legacy.code, 3);
    assert.equal(legacy.json.error.code, 'VERIFY_REPORT_INVALID');

    s.rt.scriptIpc(s.home, { 'project:verify': { reject: "Error: No handler registered for 'project:verify'" } });
    const old = await cli(['verify', 'firmware', '--json'], env, s.project);
    assert.equal(old.code, 3);
    assert.equal(old.json.error.code, 'WORKSPACE_CHANNEL_UNSUPPORTED');
    assert.match(old.json.error.fix, /iterx runtime install/);

    // 不给 --timeout 就一直等宿主跑完，不自设截止时间
    s.rt.scriptIpc(s.home, { 'project:verify': runtimeReply(verificationRun('firmware', 'passed')) });
    const timers = t.mock.method(globalThis, 'setTimeout');
    const patient = await cli(['verify', 'firmware', '--json'], env, s.project);
    assert.equal(patient.code, 0, JSON.stringify(patient.json));
    assert.ok(!timers.mock.calls.some((c) => c.arguments[1] === 21 * 60_000), 'verify installed its own 21-minute deadline');
    timers.mock.restore();

    // 超时：发 project:cancel-verify（同一 requestId），等宿主交回终态回执后报 VERIFY_TIMEOUT
    s.rt.scriptIpc(s.home, { 'project:verify': { events: [progress('compile', 'started')], ...runtimeReply({ ...verificationRun('firmware', 'blocked'), execution: 'cancelled' }) }, 'project:cancel-verify': { value: { cancelled: true } } });
    const slow = await cli(['verify', 'firmware', '--timeout', '1ms', '--json'], env, s.project);
    assert.equal(slow.code, 3, JSON.stringify(slow.json));
    assert.equal(slow.json.error.code, 'VERIFY_TIMEOUT');
    const calls = s.rt.ipcCalls(s.home);
    const cancel = calls.filter((c) => c.channel === 'project:cancel-verify');
    assert.equal(cancel.length, 1);
    assert.equal(cancel[0].req.requestId, calls.filter((c) => c.channel === 'project:verify').at(-1).req.requestId);
  } finally {
    await s.cleanup();
  }
});

test('mcp: verify_project / check_project project onto `iterx verify` / `iterx check`; isError follows the same envelope', () => {
  const tool = TOOLS.find((t) => t.name === 'verify_project');
  assert.equal(tool.command, 'verify');
  assert.deepEqual(tool.toArgv({ target: 'simulation', requireSimulationChange: false, timeout: '20m' }), ['--require-simulation-change=false', '--timeout=20m', '--', 'simulation']);
  assert.deepEqual(tool.toArgv({ target: 'firmware' }), ['--', 'firmware']);
  assert.doesNotMatch(tool.description, /VERIFY_DESKTOP_REQUIRED|ASSEMBLY_WINDOW_REQUIRED/);
  assert.equal(TOOLS.find((t) => t.name === 'check_project').command, 'check');
  assert.doesNotMatch(TOOLS.find((t) => t.name === 'tool_run').description, /e\.g\. verify_iterx_project/);
});

/* ------------------------------------------------------------------ *
 * 与桌面合同逐字段对照（需 ITERX_DESKTOP_REPO）
 * ------------------------------------------------------------------ */

const DESKTOP = process.env.ITERX_DESKTOP_REPO;
test('contract: project.verify-report / project:verify bodies, typed runs and progress match the desktop schemas', { skip: DESKTOP ? false : 'set ITERX_DESKTOP_REPO=<iterxAI checkout>' }, async () => {
  const c = await loadDesktopContract(DESKTOP);
  assert.ok(c?.ProjectVerifyReqSchema, `${DESKTOP} has no packages/shared/src/ipc/project-verify.ts`);
  assert.ok(c.ITERX_CLI_BRIDGE_FEATURES.includes('project.verify-report'));
  assert.ok(c.ITERX_CLI_BRIDGE_ACTIONS.includes('project.verify-report'));
  assert.equal(c.ITERX_CLI_BRIDGE_FEATURES.includes('project.verify'), false, 'the old name is no longer declared');
  assert.equal(c.ITERX_CLI_BRIDGE_ACTIONS.includes('project.check'), false, 'project.check is gone');
  const root = process.platform === 'win32' ? 'D:\\p\\lamp' : '/p/lamp';
  for (const r of [{ target: 'simulation', requireSimulationChange: false }, { target: 'firmware' }, { target: 'board', requireSimulationChange: true }, { target: 'project' }]) {
    assert.equal(issues(c.IterxCliBridgeProjectVerifyReportArgsSchema, projectVerifyArgs(root, r)), null, JSON.stringify(r));
    assert.equal(issues(c.ProjectVerifyReqSchema, projectVerifyRequest(root, '0b6f3d6e-6a55-4a8e-9a0e-0f1d2c3b4a59', r)), null, JSON.stringify(r));
  }
  assert.equal(issues(c.ProjectCancelVerifyReqSchema, { requestId: '0b6f3d6e-6a55-4a8e-9a0e-0f1d2c3b4a59' }), null);
  // 假桥接/假运行时的运行本身符合桌面合同（测试替身不漂移），且桌面的判定与 CLI 生成包给出同一个码
  for (const [name, run, code] of [['passed', () => verificationRun('simulation', 'passed'), 'PROJECT_VERIFICATION_PASSED'], ...NOT_PASSED]) {
    const r = run();
    assert.equal(issues(c.IterxCliBridgeProjectVerifyReportDataSchema, { path: root, target: 'simulation', run: r, changedFiles: [] }), null, name);
    assert.equal(issues(c.ProjectVerifyResSchema, { requestId: 'r', run: r, changedFiles: [] }), null, name);
    assert.equal(c.verificationDecision(r.report).code, code, name);
  }
  assert.equal(issues(c.ProjectVerifyProgressEventSchema, { ...progress('compile', 'finished', 'passed').payload, requestId: 'r' }), null);
});

/* ------------------------------------------------------------------ *
 * 仿真试跑：iterx verify simulation --trial [--test-ids <id,...>]
 * ------------------------------------------------------------------ */

test('verify --trial: argument validation rejects invalid target, missing --trial for --test-ids, duplicates and --require-simulation-change', async () => {
  const { home, project } = makeProject();
  const env = { ITERX_HOME: home, ITERX_NO_BRIDGE: '1' };
  try {
    for (const argv of [
      ['verify', 'firmware', '--trial'],
      ['verify', 'simulation', '--test-ids', 't1'],
      ['verify', 'simulation', '--trial', '--test-ids', 't1,t1'],
      ['verify', 'simulation', '--trial', '--test-ids', ''],
      ['verify', 'simulation', '--trial', '--test-ids', 't1,'],
      ['verify', 'simulation', '--trial', '--require-simulation-change', 'false'],
      ['check', '--trial'],
    ]) {
      const r = await cli([...argv, '--json'], env, project);
      assert.equal(r.code, 2, `${argv.join(' ')}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.error.code, 'USAGE', argv.join(' '));
    }
  } finally {
    await rmRetry(home); await rmRetry(project);
  }
});

test('verify simulation --trial [--test-ids]: routes through workspace IPC project:trial-simulation without touching official receipts or repeat-failure ledger', async () => {
  const s = await runtimeSetup();
  const env = { ...s.env, ITERX_NO_BRIDGE: '1' };
  const trialPayload = {
    kind: 'iterx_simulation_trial',
    acceptance: false,
    scope: { mode: 'selected-tests', test_ids: ['btn-inc', 'btn-dec'] },
    verdict: 'would-pass',
    tests: [
      { pulse: 0, test: 'btn-inc', outcome: 'would-pass', expectations: [] },
      { pulse: 1, test: 'btn-dec', outcome: 'would-pass', expectations: [] },
    ],
    next_action: '所选用例均 would-pass。',
  };
  try {
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'project:trial-simulation': {
        value: {
          requestId: '$requestId',
          envelope: { ok: true, status: 'success', content: JSON.stringify(trialPayload) },
        },
      },
    });
    const r = await cli(['verify', 'simulation', '--trial', '--test-ids', 'btn-inc, btn-dec', '--json'], env, s.project);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    assert.equal(r.json.data.via, 'runtime');
    assert.equal(r.json.data.trial, true);
    assert.equal(r.json.data.acceptance, false);
    assert.equal(r.json.data.verdict, 'would-pass');
    assert.deepEqual(r.json.data.result.scope.test_ids, ['btn-inc', 'btn-dec']);
    assert.equal(existsSync(join(s.project, '.iterx')), false, 'trial writes no local receipt or lock');
    const calls = s.rt.ipcCalls(s.home);
    assert.deepEqual(calls.map((c) => c.channel), ['project:open', 'project:trial-simulation']);
    const req = calls[1].req;
    assert.equal(ProjectSimulationTrialReqSchema.safeParse(req).success, true);
    assert.deepEqual(req, { requestId: req.requestId, projectPath: s.project, target: 'simulation', testIds: ['btn-inc', 'btn-dec'] });

    // Non-ok trial envelopes map to appropriate exit codes
    for (const [code, expectedExit] of [
      ['SIMULATION_TRIAL_NO_PLAN', 1],
      ['SIMULATION_TRIAL_TEST_ID_UNKNOWN', 2],
      ['SIMULATION_TRIAL_UNAVAILABLE', 3],
      ['SIMULATION_TRIAL_COMPILE_FAILED', 4],
    ]) {
      s.rt.scriptIpc(s.home, {
        'project:trial-simulation': {
          value: { requestId: '$requestId', envelope: { ok: false, status: 'error', error: { code, message: `${code} msg` } } },
        },
      });
      const errRes = await cli(['verify', 'simulation', '--trial', '--json'], env, s.project);
      assert.equal(errRes.code, expectedExit, `${code}: ${JSON.stringify(errRes.json)}`);
      assert.equal(errRes.json.error.code, code);
      assert.equal(errRes.json.data.trial, true);
    }

    // Invalid response schema → TRIAL_RESULT_INVALID (exit 3)
    s.rt.scriptIpc(s.home, { 'project:trial-simulation': { value: { requestId: '$requestId', bad: true } } });
    const badRes = await cli(['verify', 'simulation', '--trial', '--json'], env, s.project);
    assert.equal(badRes.code, 3);
    assert.equal(badRes.json.error.code, 'TRIAL_RESULT_INVALID');

    // Timeout cancels via project:cancel-verify with the same requestId
    s.rt.scriptIpc(s.home, {
      'project:trial-simulation': {
        events: [progress('simulation', 'started')],
        value: { requestId: '$requestId', envelope: { ok: false, status: 'cancelled', error: { code: 'CANCELLED', message: 'cancelled' } } },
      },
      'project:cancel-verify': { value: { cancelled: true } },
    });
    const slow = await cli(['verify', 'simulation', '--trial', '--timeout', '1ms', '--json'], env, s.project);
    assert.equal(slow.code, 3, JSON.stringify(slow.json));
    assert.equal(slow.json.error.code, 'VERIFY_TIMEOUT');
    const allCalls = s.rt.ipcCalls(s.home);
    assert.equal(allCalls.filter((c) => c.channel === 'project:cancel-verify').at(-1).req.requestId, allCalls.filter((c) => c.channel === 'project:trial-simulation').at(-1).req.requestId);
  } finally {
    await s.cleanup();
  }
});

test('projectSimulationTrialRequest & trialOutcome match cli-core schemas', () => {
  const reqId = '0b6f3d6e-6a55-4a8e-9a0e-0f1d2c3b4a59';
  const reqAll = projectSimulationTrialRequest('/p/lamp', reqId, { target: 'simulation' });
  const reqSel = projectSimulationTrialRequest('/p/lamp', reqId, { target: 'simulation', testIds: ['t1'] });
  assert.equal(ProjectSimulationTrialReqSchema.safeParse(reqAll).success, true);
  assert.equal(ProjectSimulationTrialReqSchema.safeParse(reqSel).success, true);
  const res = { requestId: reqId, envelope: { ok: true, status: 'success', content: JSON.stringify({ kind: 'iterx_simulation_trial', acceptance: false, verdict: 'would-fail', tests: [{ pulse: 0, test: 't1', outcome: 'would-fail' }] }) } };
  assert.equal(ProjectSimulationTrialResSchema.safeParse(res).success, true);
  const out = trialOutcome({ via: 'runtime', target: 'simulation', envelope: res.envelope });
  assert.equal(out.ok, true);
  assert.equal(out.data.verdict, 'would-fail');
  assert.match(out.data.text, /would-fail/);
});

test('iterx check --json emits strictly one pure JSON envelope line on stdout even when console/progress diagnostics occur', async () => {
  const s = await runtimeSetup();
  try {
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'project:verify': {
        events: [progress('consistency', 'started'), progress('consistency', 'finished', 'passed')],
        ...runtimeReply(verificationRun('project', 'passed'), ['.iterx/verification/project.json']),
      },
    });
    const runStrict = async (argv, deps) => {
      let out = '', err = '';
      const io = { stdout: { write: (x) => { out += x; } }, stderr: { write: (x) => { err += x; } } };
      const code = await main(['--cwd', s.project, ...argv], io, gateEnv(argv, { ...s.env, ITERX_NO_BRIDGE: '1' }), deps);
      const nonEmptyLines = out.trimEnd().split(/\r?\n/).filter(Boolean);
      assert.equal(nonEmptyLines.length, 1, `expected single JSON line on stdout, got:\n${out}`);
      const parsed = JSON.parse(out);
      return { code, json: parsed, out, err };
    };

    // Passed check with streamed runtime progress events -> progress on stderr, pure single-line JSON on stdout
    const passed = await runStrict(['check', '--json']);
    assert.equal(passed.code, 0);
    assert.equal(passed.json.ok, true);
    assert.equal(passed.json.data.target, 'project');
    assert.ok(passed.err.includes('"phase":"verify"'));

    // Stray console.log/info/debug during --json (e.g. from auth/deps) is diverted to stderr, never polluting stdout
    const noisy = await runStrict(['check', '--json'], {
      verifyLogin: async () => {
        console.log('STRAY_CONSOLE_LOG_DIAGNOSTIC');
        console.info('STRAY_CONSOLE_INFO_DIAGNOSTIC');
        console.debug('STRAY_CONSOLE_DEBUG_DIAGNOSTIC');
        return { ok: true, data: { id: 'u1', email: 'a@b.test' } };
      },
    });
    assert.equal(noisy.code, 0);
    assert.equal(noisy.json.ok, true);
    assert.doesNotMatch(noisy.out, /STRAY_CONSOLE/);
    // When token check cache is fresh, verifyLogin might be skipped; also verify with uncached login env
    const uncachedHome = mkdtempSync(join(tmpdir(), 'iterx-noisy-check-'));
    try {
      let out2 = '', err2 = '';
      const io2 = { stdout: { write: (x) => { out2 += x; } }, stderr: { write: (x) => { err2 += x; } } };
      const code2 = await main(
        ['--cwd', s.project, 'check', '--json'],
        io2,
        { ITERX_HOME: uncachedHome, ITERX_TOKEN: 'tok', ITERX_NO_BRIDGE: '1', ITERX_RUNTIME_DIR: s.rt.dir },
        {
          verifyLogin: async () => {
            console.log('STRAY_DIAG_LINE');
            console.info('STRAY_INFO_LINE');
            return { ok: true, data: { id: 'u1', email: 'a@b.test' } };
          },
        },
      );
      const lines2 = out2.trimEnd().split(/\r?\n/).filter(Boolean);
      assert.equal(lines2.length, 1, `expected single JSON line on stdout, got:\n${out2}`);
      assert.doesNotMatch(out2, /STRAY_DIAG_LINE|STRAY_INFO_LINE/);
      assert.match(err2, /STRAY_DIAG_LINE/);
      assert.match(err2, /STRAY_INFO_LINE/);
      assert.equal(typeof JSON.parse(out2).ok, 'boolean');
      assert.ok([0, 3, 4].includes(code2));
    } finally {
      await stopRuntime({ ITERX_HOME: uncachedHome });
      await rmRetry(uncachedHome);
    }

    // Usage error on check --json is also strictly single-line JSON
    const bad = await runStrict(['check', '--local', '--json']);
    assert.equal(bad.code, 2);
    assert.equal(bad.json.error.code, 'USAGE');
  } finally {
    await s.cleanup();
  }
});
