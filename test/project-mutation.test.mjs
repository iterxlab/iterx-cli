/**
 * [INPUT]: 依赖 node:test、CLI 测试入口、假桥接（feature project.mutate）、协议 2 假运行时（脚本化 project:apply-tool-mutation）、
 *          bridge/project-mutation 的请求构造与回执映射、ITERX_DESKTOP_REPO 时桌面端真实 zod 合同（helpers/desktop-contract）。
 * [OUTPUT]: 验证 iterx project write|patch|delete|mutate 的路由（桌面端声明能力 → 桥接；在线未声明 → DESKTOP_TOO_OLD；离线 → 运行时 IPC）、
 *           全程不持有 CLI 项目写锁、两条路信封同形与退出码（BAD_REQUEST 2、PROJECT_LOCKED 3、事务/前处理失败 1、旧宿主 3）、
 *           参数投影（--put、位置参数删除、未知键、1–32 个操作），以及请求/回执与桌面合同逐字段一致。
 * [POS]: test 的项目事务回归；不跑真实事务（属于桌面端测试），只锁住 CLI 与桌面桥接/IPC 的契约。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { stopRuntime } from '../src/bridge/runtime.mjs';
import { projectMutateArgs, applyToolMutationRequest, projectMutateEnvelope } from '../src/bridge/project-mutation.mjs';
import { PROJECT_LOCK, PROJECT_LOCK_WAIT_MS, PROJECT_LOCK_STALE_MS } from '../src/project/load.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { startFakeBridge } from './helpers/fake-bridge.mjs';
import { makeFakeRuntime } from './helpers/fake-runtime.mjs';
import { loadDesktopContract, issues } from './helpers/desktop-contract.mjs';

const rmRetry = (d) => rm(d, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
const SHA = `sha256:${'a'.repeat(64)}`;

function makeProject() {
  const home = mkdtempSync(join(tmpdir(), 'iterx-mut-home-'));
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-mut-project-')));
  writeFileSync(join(project, 'iterx.json'), JSON.stringify({ name: 'lamp' }));
  return { home, project };
}

async function cli(argv, env, cwd) {
  let out = '';
  const io = { stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } };
  const code = await main(cwd ? ['--cwd', cwd, ...argv] : argv, io, gateEnv(argv, env));
  return { code, json: JSON.parse(out.trim().split('\n').pop()) };
}

/** 与桌面事务回执同形的成功结果（ProjectApplyToolMutationResSchema 的 applied 分支）。 */
const applied = (paths) => ({
  kind: 'applied',
  result: {
    ok: true, transactionId: 'tx-1',
    changes: paths.map((p) => ({ path: p, action: 'written', bytes: 12, version: SHA })),
    reconciled: ['simulation'],
    warnings: [{ code: 'SELECTION_EXCEPTION_UNVERIFIED', message: '无法核实用户点名', path: 'docs/01-selection.json' }],
    simulation: { ready: true, qualityScore: 1, errors: 0, warnings: 0 },
  },
  hostWarnings: [{ code: 'PIN_ASSIGNMENT_RESTRICTED_PIN', message: 'GPIO0 是启动脚' }],
  receiptIds: [],
});

const FILES = { files: [{ path: 'docs/00-requirement.md', content: '# 台灯\n' }, { path: 'design/constraints.json', content: { version: 1 } }] };
/** FILES 发到宿主的形状：宿主合同的 content 只收字符串，.json 的对象内容由 CLI 按两格缩进 + 末尾换行序列化。 */
const WIRE_FILES = { files: [FILES.files[0], { path: 'design/constraints.json', content: '{\n  "version": 1\n}\n' }] };

/* ------------------------------------------------------------------ *
 * 桌面端在线
 * ------------------------------------------------------------------ */

test('project write: desktop declaring project.mutate gets one bridge call with the contract body, without the CLI lock held', async () => {
  const { home, project } = makeProject();
  let lockSeen = null;
  const fb = await startFakeBridge({
    home, features: ['project.mutate'],
    handlers: {
      'project.mutate': (body) => {
        lockSeen = existsSync(join(project, PROJECT_LOCK));
        return { ok: true, status: 'warn', data: { path: body.path, requestId: body.requestId, transactionId: 'tx-9', changes: [{ path: 'docs/00-requirement.md', action: 'written' }], reconciled: [], warnings: [{ code: 'W', message: 'm', path: 'docs/00-requirement.md' }] }, error: null, warnings: [{ code: 'W', message: 'docs/00-requirement.md: m' }] };
      },
    },
  });
  try {
    writeFileSync(join(project, 'delivery.json'), JSON.stringify(FILES));
    const r = await cli(['project', 'write', '--args-file', 'delivery.json', '--request-id', 'req-1', '--json'], { ITERX_HOME: home }, project);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(lockSeen, false, 'the CLI must not hold .iterx/project.lock while the desktop applies the write');
    assert.equal(r.json.data.via, 'desktop');
    assert.equal(r.json.data.transactionId, 'tx-9');
    assert.deepEqual(r.json.warnings, [{ code: 'W', message: 'docs/00-requirement.md: m' }]);
    const calls = fb.requests.filter((q) => q.action === 'project.mutate');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { path: project, requestId: 'req-1', ...WIRE_FILES });
    // 桌面合同没有 userRequest：载荷键与 --user-request 都在入口按用法错误拒绝，什么都不发
    writeFileSync(join(project, 'with-user-request.json'), JSON.stringify({ ...FILES, userRequest: '做一个台灯' }));
    const k = await cli(['project', 'write', '--args-file', 'with-user-request.json', '--json'], { ITERX_HOME: home }, project);
    assert.equal(k.code, 2, JSON.stringify(k.json));
    assert.match(k.json.error.message, /does not accept "userRequest"/);
    const f = await cli(['project', 'write', '--args-file', 'delivery.json', '--user-request', '做一个台灯', '--json'], { ITERX_HOME: home }, project);
    assert.equal(f.code, 2, JSON.stringify(f.json));
    assert.equal(fb.requests.filter((q) => q.action === 'project.mutate').length, 1, 'nothing else reached the desktop');
  } finally {
    await fb.close();
    await rmRetry(home); await rmRetry(project);
  }
});

test('project mutate via desktop: error codes keep details and map to SPEC exit codes', async () => {
  const { home, project } = makeProject();
  const replies = {
    BAD_REQUEST: { ok: false, status: 'error', data: null, error: { code: 'BAD_REQUEST', message: 'files.0.path: Required', fix: 'pass {...}' }, warnings: [] },
    PROJECT_LOCKED: { ok: false, status: 'error', data: null, error: { code: 'PROJECT_LOCKED', message: 'held', fix: 'wait', details: { lockPath: 'x', holder: { pid: 1, at: 1 } } }, warnings: [] },
    SELECTION_SCHEMA_INVALID: { ok: false, status: 'error', data: null, error: { code: 'SELECTION_SCHEMA_INVALID', message: 'bad', fix: 'fix', details: { stage: 'transaction', path: 'docs/01-selection.json', failure: { code: 'SELECTION_SCHEMA_INVALID', message: 'bad' } } }, warnings: [] },
  };
  let next = 'BAD_REQUEST';
  const fb = await startFakeBridge({ home, features: ['project.mutate'], handlers: { 'project.mutate': () => ({ __status: 400, __envelope: replies[next] }) } });
  try {
    const payload = JSON.stringify({ patches: [{ path: 'src/main.ino', oldText: 'a', newText: 'b' }], deletes: ['docs/old.md'] });
    for (const [code, exit] of [['BAD_REQUEST', 2], ['PROJECT_LOCKED', 3], ['SELECTION_SCHEMA_INVALID', 1]]) {
      next = code;
      const r = await cli(['project', 'mutate', `--args=${payload}`, '--json'], { ITERX_HOME: home }, project);
      assert.equal(r.code, exit, `${code}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.error.code, code);
      assert.equal(r.json.data.via, 'desktop');
      if (code === 'SELECTION_SCHEMA_INVALID') assert.equal(r.json.error.details.stage, 'transaction');
    }
    assert.deepEqual(fb.requests.filter((q) => q.action === 'project.mutate')[0].body.deletes, ['docs/old.md']);
  } finally {
    await fb.close();
    await rmRetry(home); await rmRetry(project);
  }
});

test('project write: a running desktop without project.mutate is DESKTOP_TOO_OLD (no runtime started, nothing written)', async () => {
  const { home, project } = makeProject();
  const fb = await startFakeBridge({ home, features: ['tool.run.threadless'] });
  const rt = await makeFakeRuntime();
  const env = { ITERX_HOME: home, ITERX_RUNTIME_DIR: rt.dir };
  try {
    const r = await cli(['project', 'write', `--args=${JSON.stringify(FILES)}`, '--json'], env, project);
    assert.equal(r.code, 3);
    assert.equal(r.json.error.code, 'DESKTOP_TOO_OLD');
    assert.match(r.json.error.fix, /update the IterxAI desktop app/);
    assert.deepEqual(rt.starts(home), []);
    assert.equal(fb.requests.some((q) => q.action === 'project.mutate'), false);
  } finally {
    await fb.close(); rt.cleanup();
    await rmRetry(home); await rmRetry(project);
  }
});

/* ------------------------------------------------------------------ *
 * 桌面端不在线 → 运行时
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

test('project write without the desktop: runtime session project:open + project:apply-tool-mutation, same envelope as the bridge', async () => {
  const s = await runtimeSetup();
  try {
    s.rt.scriptIpc(s.home, { 'project:open': { value: { status: 'opened', path: s.project } }, 'project:apply-tool-mutation': { value: applied(['docs/00-requirement.md', 'design/constraints.json']) } });
    writeFileSync(join(s.project, 'main.ino'), 'void setup(){}\nvoid loop(){}\n');
    const r = await cli(['project', 'write', `--args=${JSON.stringify(FILES)}`, '--put', 'src/main.ino=main.ino', '--request-id', 'req-2', '--json'], s.env, s.project);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.data.via, 'runtime');
    assert.deepEqual(r.json.data.changes.map((c) => c.path), ['docs/00-requirement.md', 'design/constraints.json']);
    assert.equal(r.json.data.requestId, 'req-2');
    assert.deepEqual(r.json.data.warnings.map((w) => w.code), ['PIN_ASSIGNMENT_RESTRICTED_PIN', 'SELECTION_EXCEPTION_UNVERIFIED'], 'host warnings first, then transaction warnings (bridge order)');
    assert.deepEqual(r.json.warnings.map((w) => w.message), ['GPIO0 是启动脚', 'docs/01-selection.json: 无法核实用户点名']);
    const calls = s.rt.ipcCalls(s.home);
    assert.deepEqual(calls.map((c) => c.channel), ['project:open', 'project:apply-tool-mutation']);
    assert.deepEqual(calls[1].req, {
      projectPath: s.project, requestId: 'req-2', origin: 'cli', action: 'project.mutate',
      mutation: { files: [...WIRE_FILES.files, { path: 'src/main.ino', content: 'void setup(){}\nvoid loop(){}\n' }] },
    });
    assert.equal(existsSync(join(s.project, '.iterx')), false, 'the CLI took no project lock (the host write queue owns it)');
  } finally {
    await s.cleanup();
  }
});

test('project patch/delete via runtime: refusals, transaction failures, old runtimes and schema errors', async () => {
  const s = await runtimeSetup();
  try {
    const cases = [
      [{ value: { kind: 'refused', code: 'AI_EDIT_POLICY_BLOCKED', message: '不是 blockly_driven' } }, 'AI_EDIT_POLICY_BLOCKED', 1, (j) => { assert.equal(j.error.details.stage, 'preprocess'); assert.match(j.error.fix, /iterx open/); }],
      [{ value: { kind: 'applied', result: { ok: false, transactionId: 'tx-3', changes: [], reconciled: [], warnings: [], failure: { code: 'PATCH_ANCHOR_NOT_FOUND', message: 'no anchor', path: 'src/main.ino', transaction: { atomic: true, state: 'aborted', uncommittedPaths: ['src/main.ino'] } } }, hostWarnings: [], receiptIds: [] } }, 'PATCH_ANCHOR_NOT_FOUND', 1, (j) => { assert.deepEqual(j.error.details.stage, 'transaction'); assert.equal(j.error.details.transactionId, 'tx-3'); assert.match(j.error.fix, /resubmit/); }],
      [{ value: { kind: 'cancelled' } }, 'CANCELLED', 1, () => {}],
      [{ reject: "Error: No handler registered for 'project:apply-tool-mutation'" }, 'WORKSPACE_CHANNEL_UNSUPPORTED', 3, (j) => assert.match(j.error.fix, /iterx runtime install/)],
      [{ reject: 'Error: PROJECT_LOCKED: D:/p/.iterx/project.lock is held by another iterx process (pid 7)' }, 'PROJECT_LOCKED', 3, () => {}],
      [{ reject: JSON.stringify([{ code: 'invalid_type', path: ['mutation', 'patches', 0, 'newText'], message: 'Required' }]) }, 'BAD_REQUEST', 2, (j) => assert.match(j.error.message, /mutation\.patches\.0\.newText: Required/)],
    ];
    for (const [reply, code, exit, more] of cases) {
      s.rt.scriptIpc(s.home, { 'project:apply-tool-mutation': reply });
      const r = await cli(['project', 'patch', `--args=${JSON.stringify({ patches: [{ path: 'src/main.ino', oldText: 'a', newText: 'b' }] })}`, '--json'], s.env, s.project);
      assert.equal(r.code, exit, `${code}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.error.code, code);
      more(r.json);
    }
    s.rt.scriptIpc(s.home, { 'project:apply-tool-mutation': { value: applied([]) } });
    const d = await cli(['project', 'delete', 'docs/old.md', 'docs/older.md', '--json'], s.env, s.project);
    assert.equal(d.code, 0, JSON.stringify(d.json));
    assert.deepEqual(s.rt.ipcCalls(s.home).at(-1).req.mutation, { deletes: ['docs/old.md', 'docs/older.md'] });
  } finally {
    await s.cleanup();
  }
});

test('project: usage errors never reach a host', async () => {
  const { home, project } = makeProject();
  const env = { ITERX_HOME: home, ITERX_NO_BRIDGE: '1', ITERX_RUNTIME_DIR: join(home, 'no-runtime') };
  try {
    const bad = [
      [['project', 'write', '--json'], /needs its operations/],
      [['project', 'write', `--args=${JSON.stringify({ patches: [] })}`, '--json'], /does not accept "patches"/],
      [['project', 'patch', `--args=${JSON.stringify({ patches: [] })}`, '--json'], /1–32 operations \(got 0\)/],
      [['project', 'delete', `--args=${JSON.stringify({ paths: Array.from({ length: 33 }, (_, i) => `d/${i}.md`) })}`, '--json'], /got 33/],
      [['project', 'write', '--args', '{oops', '--json'], /not valid JSON/],
      [['project', 'patch', '--put', 'a=b', '--json'], /--put only applies/],
      [['project', 'write', '--put', 'nofile', '--json'], /--put needs/],
      [['project', 'frob', '--json'], /unknown project subcommand/],
      [['project', 'write', '--args', '{}', '--args-file', 'x.json', '--json'], /only one of/],
    ];
    for (const [argv, re] of bad) {
      const r = await cli(argv, env, project);
      assert.equal(r.code, 2, `${argv.join(' ')}: ${JSON.stringify(r.json)}`);
      assert.match(r.json.error.message, re);
    }
    const outside = await cli(['project', 'delete', 'x.md', '--json'], env, home);
    assert.equal(outside.json.error.code, 'PROJECT_NOT_FOUND');
  } finally {
    await rmRetry(home); await rmRetry(project);
  }
});

/* ------------------------------------------------------------------ *
 * 与桌面合同逐字段对照（需 ITERX_DESKTOP_REPO）
 * ------------------------------------------------------------------ */

const DESKTOP = process.env.ITERX_DESKTOP_REPO;
test('contract: project.mutate / project:apply-tool-mutation bodies and the mapped envelope match the desktop schemas', { skip: DESKTOP ? false : 'set ITERX_DESKTOP_REPO=<iterxAI checkout with packages/shared/src/ipc/iterx-cli-bridge-contract.ts>' }, async () => {
  const c = await loadDesktopContract(DESKTOP);
  assert.ok(c, `${DESKTOP} has no iterx-cli-bridge-contract.ts`);
  assert.ok(c.ITERX_CLI_BRIDGE_FEATURES.includes('project.mutate'));
  const root = process.platform === 'win32' ? 'D:\\p\\lamp' : '/p/lamp';
  const requests = [
    { mutation: FILES, requestId: 'r1' },
    { mutation: { patches: [{ path: 'design/constraints.json', json_edits: [{ op: 'set', pointer: '/a', value: 1 }] }, { path: 'src/main.ino', oldText: 'a', newText: 'b' }] }, requestId: 'r2' },
    { mutation: { deletes: ['docs/old.md'] }, requestId: 'r3' },
    { mutation: { files: [], pin_assignment: { maxNodes: 1000 } }, requestId: 'r4' },
  ];
  for (const r of requests) {
    assert.equal(issues(c.IterxCliBridgeProjectMutateArgsSchema, projectMutateArgs(root, r)), null, JSON.stringify(r));
    assert.equal(issues(c.ProjectApplyToolMutationReqSchema, applyToolMutationRequest(root, r)), null, JSON.stringify(r));
  }
  // 回执样例本身符合宿主回执合同，映射后的 data 符合桥接 project.mutate 的 data 合同
  const outcome = applied(['docs/00-requirement.md']);
  assert.equal(issues(c.ProjectApplyToolMutationResSchema, outcome), null);
  const env = projectMutateEnvelope(root, 'r1', outcome);
  assert.equal(issues(c.IterxCliBridgeProjectMutateDataSchema, env.data), null);
  for (const w of env.warnings) assert.equal(issues(c.IterxCliBridgeWarningSchema, w), null);
  const failed = projectMutateEnvelope(root, 'r1', { kind: 'applied', result: { ok: false, transactionId: 't', changes: [], reconciled: [], warnings: [], failure: { code: 'X', message: 'y' } }, hostWarnings: [], receiptIds: [] });
  assert.equal(issues(c.IterxCliBridgeProjectMutateFailureDetailsSchema, failed.error.details), null);
  const refused = projectMutateEnvelope(root, 'r1', { kind: 'refused', code: 'PRODUCT_CANDIDATE_INCREMENTAL_REQUIRED', message: 'm', chosenId: 'c1' });
  assert.equal(issues(c.IterxCliBridgeProjectMutateFailureDetailsSchema, refused.error.details), null);
});

test('contract: CLI withProjectLock uses the desktop project-lock protocol (path, wait, stale)', { skip: DESKTOP ? false : 'set ITERX_DESKTOP_REPO=<iterxAI checkout>' }, async () => {
  const c = await loadDesktopContract(DESKTOP);
  assert.equal(PROJECT_LOCK, c.ITERX_PROJECT_LOCK.path);
  assert.equal(PROJECT_LOCK_WAIT_MS, c.ITERX_PROJECT_LOCK.waitMs);
  assert.equal(PROJECT_LOCK_STALE_MS, c.ITERX_PROJECT_LOCK.staleMs);
  if (c.projectLock) {
    assert.equal(PROJECT_LOCK, c.projectLock.PROJECT_FILE_LOCK_PATH);
    assert.equal(PROJECT_LOCK_WAIT_MS, c.projectLock.PROJECT_FILE_LOCK_WAIT_MS);
    assert.equal(PROJECT_LOCK_STALE_MS, c.projectLock.PROJECT_FILE_LOCK_STALE_MS);
  }
});
