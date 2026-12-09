/**
 * [INPUT]: 依赖 node:test、src/commands/publish.mjs、src/commands/dev-verify.mjs、src/toolchain/project.mjs 与 helpers/auth.mjs。
 * [OUTPUT]: PR-L2（CLI-ACC-01、CLI-ACC-17、CLI-ACC-20）TDD 回归：publish 强制 deliver check、COMMUNITY_PREVIEW_MISSING 硬阻断、
 *           四阶段验证回执新鲜度校验、禁止离线放行；dev-verify --with-assembly 检出干涉失败、无 plan 仿真标 judged: false 与 --strict 全量验收串联。
 * [POS]: test 的 Wave 1 P0 验收门禁加固回归套件（PR-L2）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as runPublish } from '../src/commands/publish.mjs';
import { run as runDevVerify } from '../src/commands/dev-verify.mjs';
import { collectArtifacts, sourceSha256, writeReceipt } from '../src/toolchain/project.mjs';
import { PROJECT_TRUTH_PATHS_BY_TARGET } from '../src/generated/cli-core.generated.js';
import { loggedIn } from './helpers/auth.mjs';

const ID = '11111111-2222-4333-8444-555555555555';

function cleanDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function shaFile(root, rel) {
  return createHash('sha256').update(readFileSync(join(root, rel))).digest('hex');
}

function writeVerificationReceipt(root, target, { verdict = 'passed', mutateSha = false } = {}) {
  const candidates = PROJECT_TRUTH_PATHS_BY_TARGET[target] ?? ['src/main.ino', 'iterx.json'];
  const files = [];
  for (const rel of candidates) {
    try {
      const bytes = readFileSync(join(root, rel));
      const hash = createHash('sha256').update(bytes).digest('hex');
      files.push({ path: rel, present: true, bytes: bytes.length, sha256: mutateSha ? '0'.repeat(64) : hash });
    } catch {
      files.push({ path: rel, present: false });
    }
  }
  mkdirSync(join(root, '.iterx/verification'), { recursive: true });
  writeFileSync(
    join(root, `.iterx/verification/${target}.json`),
    JSON.stringify({
      schema_version: 2,
      target,
      verdict,
      verdict_message: `${target} ${verdict}`,
      input_digest: `sha256:test-${target}`,
      checks: [{ check: 'consistency', status: verdict, evidence: { files } }],
      unverifiable: [],
    }, null, 2),
  );
}

async function makePublishProject({ withAssembly = true, withPreview = true, receipts = ['firmware', 'simulation', 'board', 'assembly'] } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-pub-l2-')));
  const files = {
    'iterx.json': JSON.stringify({ id: ID, name: 'verified-lamp', version: '1.0.0', description: '实测验证台灯', firmware: { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno' } }),
    'README.md': '# Verified Lamp\n',
    'docs/00-requirement.md': '# 需求\n',
    'docs/01-selection.json': '{"items":[]}',
    'board/netlist.json': '{"version":"1.0.0","components":[],"nets":[]}',
    'src/main.ino': 'void setup(){}\nvoid loop(){}\n',
    'build/main.ino.hex': ':00000001FF\n',
  };
  if (withAssembly) {
    files['design/structure/assembly.json'] = '{"version":1,"modules":[]}';
  }
  if (withPreview) {
    files['design/community-preview.json'] = JSON.stringify({ format: 'iterx-model-v1', meshes: [] });
  }
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  const src = await sourceSha256(dir);
  await writeReceipt(dir, {
    boardId: 'arduino-uno',
    fqbn: 'arduino:avr:uno',
    sourceSha256: src.sha256,
    sourceDigest: src.sourceDigest,
    firmwareDigest: src.firmwareDigest,
    artifacts: await collectArtifacts(dir),
  });
  for (const target of receipts) {
    writeVerificationReceipt(dir, target);
  }
  return dir;
}

const okDeliverCheck = async () => ({
  ok: true,
  status: 'ok',
  data: { mode: 'online', via: 'runtime', offlineOnly: false, finalDeliveryAuthorized: true, ready: true, verdict: 'ready', report: { ready: true, items: [], summary: { passed: 7, total: 7 } } },
  error: null,
  warnings: [],
});

const envBase = () => loggedIn({
  ITERX_COMMUNITY_API_BASE: 'http://127.0.0.1:9',
  ITERX_COMMUNITY_WEB_BASE: 'https://community.test',
  ITERX_NO_BRIDGE: '1',
  ITERX_NO_AUTO_RUNTIME: '1',
});

test('PR-L2: publish hard-blocks COMMUNITY_PREVIEW_MISSING (exit 4) when assembly.json exists without design/community-preview.json', async () => {
  const dir = await makePublishProject({ withAssembly: true, withPreview: false });
  try {
    const res = await runPublish({
      cwd: dir,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: okDeliverCheck,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 4);
    assert.equal(res.error.code, 'COMMUNITY_PREVIEW_MISSING');
  } finally {
    cleanDir(dir);
  }
});

test('PR-L2: publish hard-blocks missing, failed, or stale stage verification receipts (exit 4)', async () => {
  // Missing board & assembly receipts
  const dirMissing = await makePublishProject({ withAssembly: true, withPreview: true, receipts: ['firmware', 'simulation'] });
  try {
    const res = await runPublish({
      cwd: dirMissing,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: okDeliverCheck,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 4);
    assert.equal(res.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
    assert.ok(res.error.details.blockers.some((b) => b.target === 'board' && b.reason === 'missing'));
    assert.ok(res.error.details.blockers.some((b) => b.target === 'assembly' && b.reason === 'missing'));
  } finally {
    cleanDir(dirMissing);
  }

  // Stale simulation receipt (hash mismatch)
  const dirStale = await makePublishProject({ withAssembly: false, withPreview: false, receipts: ['firmware', 'board'] });
  try {
    writeVerificationReceipt(dirStale, 'simulation', { verdict: 'passed', mutateSha: true });
    const res = await runPublish({
      cwd: dirStale,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: okDeliverCheck,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 4);
    assert.equal(res.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
    assert.ok(res.error.details.blockers.some((b) => b.target === 'simulation' && b.reason === 'stale'));
  } finally {
    cleanDir(dirStale);
  }
});

test('PR-L2: publish enforces online deliver check ready===true, blocks DELIVERY_GATE_BLOCKED (exit 4), and rejects offlineOnly green light', async () => {
  const dir = await makePublishProject();
  try {
    // 1. deliver check blocked -> exit 4 DELIVERY_GATE_BLOCKED
    const blockedRes = await runPublish({
      cwd: dir,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: async () => ({
        ok: false,
        status: 'error',
        exitCode: 4,
        error: {
          code: 'DELIVERY_GATE_BLOCKED',
          message: 'final delivery is blocked: 5/7 passed',
          fix: 'run iterx deliver check --json',
          details: { failedIds: [], blockedIds: ['physical-simulation'], confirmableIds: ['pin-orientation'] },
        },
        data: { ready: false, offlineOnly: false },
        warnings: [],
      }),
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.exitCode, 4);
    assert.equal(blockedRes.error.code, 'DELIVERY_GATE_BLOCKED');
    assert.ok(blockedRes.error.fix);

    // 2. offline-only ready===true must NOT authorize publish
    const offlineRes = await runPublish({
      cwd: dir,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: async () => ({
        ok: true,
        status: 'warn',
        data: { mode: 'offline', via: 'local-offline', offlineOnly: true, finalDeliveryAuthorized: false, ready: true },
        error: null,
        warnings: [],
      }),
    });
    assert.equal(offlineRes.ok, false);
    assert.equal(offlineRes.exitCode, 4);
    assert.equal(offlineRes.error.code, 'DELIVERY_GATE_BLOCKED');

    // 3. No injected deliverCheck and runtime unavailable -> exit 3 RUNTIME_UNAVAILABLE (never silent skip)
    const noHostRes = await runPublish({
      cwd: dir,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: { ...envBase(), ITERX_RUNTIME_DIR: join(dir, 'missing-rt') },
    });
    assert.equal(noHostRes.ok, false);
    assert.equal(noHostRes.exitCode, 3);
    assert.equal(noHostRes.error.code, 'RUNTIME_UNAVAILABLE');

    // 4. All gates green + online ready===true -> dry-run passes
    const passRes = await runPublish({
      cwd: dir,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: okDeliverCheck,
    });
    assert.equal(passRes.ok, true, JSON.stringify(passRes.error));
    assert.equal(passRes.data.dryRun, true);
  } finally {
    cleanDir(dir);
  }
});

test('PR-L2: dev-verify --with-assembly fails exit 4 when assembly inspect reports interference.status === failed', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-dv-l2-')));
  writeFileSync(join(root, 'iterx.json'), JSON.stringify({ name: 'demo', firmware: { boardId: 'arduino-uno' } }));
  try {
    const runners = {
      check: async () => ({ ok: true, status: 'ok', data: { verdict: 'passed' }, warnings: [] }),
      build: async () => ({ ok: true, status: 'ok', data: { boardId: 'arduino-uno' }, warnings: [] }),
      assembly: async () => ({
        ok: true,
        status: 'ok',
        data: { host: 'runtime', version: 1, interference: { status: 'failed', collisionCount: 2 } },
        warnings: [],
      }),
    };
    const res = await runDevVerify({
      argv: ['--skip-sim', '--with-assembly', '--json'],
      cwd: root,
      env: process.env,
      json: true,
      flags: {},
      io: {},
      runners,
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 4);
    assert.equal(res.error.code, 'ASSEMBLY_INTERFERENCE_FAILED');
    assert.equal(res.data.failedStage, 'assembly');
  } finally {
    cleanDir(root);
  }
});

test('PR-L2: dev-verify without simulation plan marks 2s free-run sim as judged: false and emits SIM_FREE_RUN_UNJUDGED warning', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-dv-free-')));
  writeFileSync(join(root, 'iterx.json'), JSON.stringify({ name: 'demo', firmware: { boardId: 'arduino-uno' } }));
  try {
    const runners = {
      check: async () => ({ ok: true, status: 'ok', data: { verdict: 'passed' }, warnings: [] }),
      build: async () => ({ ok: true, status: 'ok', data: { boardId: 'arduino-uno' }, warnings: [] }),
      sim: async () => ({ ok: true, status: 'ok', data: { via: 'local', run: { engine: 'avr8js' } }, warnings: [] }),
    };
    const res = await runDevVerify({
      argv: [root],
      cwd: root,
      env: process.env,
      json: false,
      flags: {},
      io: {},
      runners,
    });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    const simStage = res.data.stages.find((s) => s.stage === 'sim');
    assert.equal(simStage.judged, false);
    assert.equal(res.data.judged, false);
    assert.ok(res.warnings.some((w) => w.code === 'SIM_FREE_RUN_UNJUDGED'));
    assert.match(res.data.text, /unjudged/i);
  } finally {
    cleanDir(root);
  }
});

test('PR-L2: dev-verify --strict runs project -> firmware -> pin-consistency -> simulation -> board -> assembly -> deliver check in order and fails fast', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-dv-strict-')));
  writeFileSync(join(root, 'iterx.json'), JSON.stringify({ name: 'demo', firmware: { boardId: 'arduino-uno' } }));
  mkdirSync(join(root, 'design/structure'), { recursive: true });
  writeFileSync(join(root, 'design/structure/assembly.json'), '{"version":1,"modules":[]}');
  try {
    // Reject --strict + --skip-sim
    const conflict = await runDevVerify({
      argv: ['--strict', '--skip-sim', '--json'],
      cwd: root,
      env: process.env,
      json: true,
      flags: {},
      io: {},
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.exitCode, 2);
    assert.equal(conflict.error.code, 'USAGE');

    // Full strict chain passes when all stages pass and online deliver check is ready
    const calls = [];
    const runners = {
      verify: async (ctx) => {
        calls.push(`verify:${ctx.argv[0]}`);
        return { ok: true, status: 'ok', data: { verdict: 'passed', via: 'runtime' }, warnings: [] };
      },
      deliver: async (ctx) => {
        calls.push(`deliver:${ctx.argv[0]}`);
        return okDeliverCheck();
      },
    };
    const okRes = await runDevVerify({
      argv: ['--strict', '--json'],
      cwd: root,
      env: process.env,
      json: true,
      flags: {},
      io: {},
      runners,
    });
    assert.equal(okRes.ok, true, JSON.stringify(okRes.error));
    assert.equal(okRes.data.strict, true);
    assert.deepEqual(calls, [
      'verify:project',
      'verify:firmware',
      'verify:pin-consistency',
      'verify:simulation',
      'verify:board',
      'verify:assembly',
      'deliver:check',
    ]);

    // Fails fast when simulation returns verdict !== passed (even if runner returned ok:true) or deliver check blocked
    const callsFail = [];
    const failRes = await runDevVerify({
      argv: ['--strict', '--json'],
      cwd: root,
      env: process.env,
      json: true,
      flags: {},
      io: {},
      runners: {
        verify: async (ctx) => {
          callsFail.push(`verify:${ctx.argv[0]}`);
          if (ctx.argv[0] === 'simulation') {
            return { ok: false, status: 'error', exitCode: 4, error: { code: 'VERIFY_FAILED', message: 'simulation failed', fix: 'iterx verify simulation --json' }, warnings: [] };
          }
          return { ok: true, status: 'ok', data: { verdict: 'passed' }, warnings: [] };
        },
        deliver: async () => {
          callsFail.push('deliver:check');
          return okDeliverCheck();
        },
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 4);
    assert.equal(failRes.data.failedStage, 'verify:simulation');
    assert.deepEqual(callsFail, ['verify:project', 'verify:firmware', 'verify:pin-consistency', 'verify:simulation']);
  } finally {
    cleanDir(root);
  }
});
