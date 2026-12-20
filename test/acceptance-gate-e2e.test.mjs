/**
 * [INPUT]: 依赖 node:test、node:crypto、node:fs、commands/deliver.mjs、commands/publish.mjs、commands/dev-verify.mjs、
 *          commands/render.mjs、commands/verify.mjs、mcp/tools.mjs 与 helpers/delivery-project.mjs。
 * [OUTPUT]: PR-L5 黄金负向与全链路门禁回归套件：完整锁死 12 类高危越权/造假/静默降级场景（假图路径、SHA-256 篡改、
 *           衍生 JSON 循环自证、视觉必核无图、matchesCatalog=false 放行、未验收 publish、有装配缺 community-preview、
 *           未显式 --offline 拒绝静默降级、pin_groups 字符串兼容 + superseded 硬阻断、dev-verify 干涉拦截、
 *           render 多模态实图 + 诚实跳过/报错、verify all 全链路串联与非零退出守卫）。
 * [POS]: test 的全链路防线黄金回归套件（PR-L5），任何单点倒退即立刻红灯阻断。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as runDeliver } from '../src/commands/deliver.mjs';
import { run as runPublish } from '../src/commands/publish.mjs';
import { run as runDevVerify } from '../src/commands/dev-verify.mjs';
import { run as runRender } from '../src/commands/render.mjs';
import { run as runVerify } from '../src/commands/verify.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { collectArtifacts, sourceSha256, writeReceipt } from '../src/toolchain/project.mjs';
import { PROJECT_TRUTH_PATHS_BY_TARGET } from '../src/generated/cli-core.generated.js';
import { AUTH, createProject, deliver, writeJson } from './helpers/delivery-project.mjs';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function cleanDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function writeRealEvidenceImage(root, rel = 'exports/verify/photo-real.png') {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, PNG_1X1);
  return { rel, abs, sha256: sha256(PNG_1X1) };
}

async function createFreshBuildProject({ withAssembly = false, withCommunityPreview = false, withReceipts = false } = {}) {
  const root = createProject();
  writeJson(root, 'iterx.json', {
    id: '11111111-2222-4333-8444-555555555555',
    name: 'golden-gate-project',
    version: '1.0.0',
    description: 'Golden negative acceptance test project',
    firmware: { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', dependencies: [] },
  });
  writeFileSync(join(root, 'README.md'), '# Golden Gate Project\n\nComplete hardware acceptance test.\n');
  writeFileSync(join(root, 'docs/00-requirement.md'), '# 需求\n\n黄金门禁验证工程。\n');
  mkdirSync(join(root, 'build'), { recursive: true });
  writeFileSync(join(root, 'build/main.ino.hex'), ':00000001FF\n');
  if (withAssembly) {
    writeJson(root, 'design/structure/assembly.json', { version: 1, modules: [] });
  }
  if (withCommunityPreview) {
    writeJson(root, 'design/community-preview.json', { schema: 'iterx.community-preview/1', meshes: [] });
  }
  const src = await sourceSha256(root);
  await writeReceipt(root, {
    boardId: 'arduino-uno',
    fqbn: 'arduino:avr:uno',
    sourceSha256: src.sha256,
    sourceDigest: src.sourceDigest,
    firmwareDigest: src.firmwareDigest,
    artifacts: await collectArtifacts(root),
  });
  if (withReceipts) {
    for (const target of ['firmware', 'simulation', 'board', ...(withAssembly ? ['assembly'] : [])]) {
      const candidates = PROJECT_TRUTH_PATHS_BY_TARGET[target] ?? ['src/main.ino', 'iterx.json'];
      const files = [];
      for (const rel of candidates) {
        try {
          const bytes = readFileSync(join(root, rel));
          files.push({ path: rel, present: true, bytes: bytes.length, sha256: sha256(bytes) });
        } catch {
          files.push({ path: rel, present: false });
        }
      }
      writeJson(root, `.iterx/verification/${target}.json`, {
        schema_version: 2,
        target,
        verdict: 'passed',
        verdict_message: `${target} passed`,
        input_digest: `sha256:golden-${target}`,
        checks: [{ check: 'consistency', status: 'passed', evidence: { files } }],
        unverifiable: [],
      });
    }
  }
  return root;
}

test('E2E Gate 1-5: ai-verify rejects fake image path, SHA-256 mismatch, circular JSON, missing visual image, and matchesCatalog=false', async () => {
  const root = createProject();
  try {
    const img = writeRealEvidenceImage(root);
    const prep = await deliver(root, ['ai-prepare', '--target', 'checklist:pin-orientation']);
    assert.equal(prep.ok, true, JSON.stringify(prep.error));
    const fp = prep.data.fingerprint;
    const validPins = [
      { ref: 'BTN1', actualPinStyle: 'rework-planned', observedSilkscreenOrder: ['GND', 'VCC', 'OUT'], photoRef: img.rel, photoSha256: img.sha256, matchesCatalog: true },
      { ref: 'LED1', actualPinStyle: 'rework-planned', photoRef: img.rel, photoSha256: img.sha256, matchesCatalog: true },
      { ref: 'RTC1', actualPinStyle: 'straight-down', photoRef: img.rel, photoSha256: img.sha256, matchesCatalog: true },
    ];

    // 1. Fake image path -> AI_EVIDENCE_FILE_NOT_FOUND (exit 4)
    const rFakePath = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'golden-auditor',
      '--summary', 'Attempted submission with nonexistent image path',
      '--fingerprint', fp,
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: 'exports/verify/ghost.png', summary: 'Nonexistent photo', sha256: img.sha256 }]),
      '--pins-json', JSON.stringify(validPins),
    ]);
    assert.equal(rFakePath.ok, false);
    assert.equal(rFakePath.exitCode, 4);
    assert.equal(rFakePath.error.code, 'AI_EVIDENCE_FILE_NOT_FOUND');

    // 2. SHA-256 mismatch -> AI_EVIDENCE_HASH_MISMATCH (exit 4)
    const rBadHash = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'golden-auditor',
      '--summary', 'Attempted submission with tampered SHA-256 digest',
      '--fingerprint', fp,
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: img.rel, summary: 'Real photo with wrong hash', sha256: '0'.repeat(64) }]),
      '--pins-json', JSON.stringify(validPins),
    ]);
    assert.equal(rBadHash.ok, false);
    assert.equal(rBadHash.exitCode, 4);
    assert.equal(rBadHash.error.code, 'AI_EVIDENCE_HASH_MISMATCH');

    // 3. Circular derived JSON self-attestation -> AI_CIRCULAR_EVIDENCE_FORBIDDEN (exit 4)
    const rCircular = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-connections',
      '--verdict', 'passed',
      '--model', 'golden-auditor',
      '--summary', 'Attempted circular proof using generated board/board.json',
      '--fingerprint', fp,
      '--evidence-json', JSON.stringify([{ kind: 'document', ref: 'board/board.json', summary: 'Self-citing board JSON' }]),
    ]);
    assert.equal(rCircular.ok, false);
    assert.equal(rCircular.exitCode, 4);
    assert.equal(rCircular.error.code, 'AI_CIRCULAR_EVIDENCE_FORBIDDEN');

    // 4. Visual-mandatory target submitted as passed without real image -> AI_VISUAL_EVIDENCE_REQUIRED (exit 4)
    const rNoImage = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'golden-auditor',
      '--summary', 'Attempted visual target pass with text URL only',
      '--fingerprint', fp,
      '--evidence-json', JSON.stringify([{ kind: 'web', ref: 'https://example.com/datasheet', summary: 'Text-only web citation' }]),
      '--pins-json', JSON.stringify(validPins),
    ]);
    assert.equal(rNoImage.ok, false);
    assert.equal(rNoImage.exitCode, 4);
    assert.equal(rNoImage.error.code, 'AI_VISUAL_EVIDENCE_REQUIRED');

    // 5. matchesCatalog: false submitted as passed -> AI_PIN_CATALOG_MISMATCH (exit 4)
    const mismatchPins = validPins.map((p, idx) => (idx === 0 ? { ...p, matchesCatalog: false } : p));
    const rMismatch = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'golden-auditor',
      '--summary', 'Attempted pass despite catalog pin order mismatch',
      '--fingerprint', fp,
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: img.rel, summary: 'Verified real photo', sha256: img.sha256 }]),
      '--pins-json', JSON.stringify(mismatchPins),
    ]);
    assert.equal(rMismatch.ok, false);
    assert.equal(rMismatch.exitCode, 4);
    assert.equal(rMismatch.error.code, 'AI_PIN_CATALOG_MISMATCH');
  } finally {
    cleanDir(root);
  }
});

test('E2E Gate 6-7: publish blocks unverified delivery (exit 4) and blocks assembly without community-preview.json (exit 4)', async () => {
  const rootNoDelivery = await createFreshBuildProject({ withAssembly: false, withReceipts: true });
  const rootNoPreview = await createFreshBuildProject({ withAssembly: true, withCommunityPreview: false, withReceipts: true });
  try {
    // 6. Unverified deliver gate blocks publish with DELIVERY_GATE_BLOCKED (exit 4)
    const rBlocked = await runPublish({
      cwd: rootNoDelivery,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: AUTH,
      json: true,
      deliverCheck: async () => ({
        ok: false,
        status: 'error',
        exitCode: 4,
        data: { ready: false },
        error: { code: 'DELIVERY_GATE_BLOCKED', message: 'pin-orientation unresolved', fix: 'iterx deliver check --json' },
        warnings: [],
      }),
    });
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.exitCode, 4);
    assert.equal(rBlocked.error.code, 'DELIVERY_GATE_BLOCKED');

    // 7. Has assembly.json without design/community-preview.json -> hard block COMMUNITY_PREVIEW_MISSING (exit 4)
    const rMissingPreview = await runPublish({
      cwd: rootNoPreview,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: AUTH,
      json: true,
      deliverCheck: async () => ({
        ok: true,
        status: 'ok',
        data: { ready: true, offlineOnly: false, finalDeliveryAuthorized: true },
        error: null,
        warnings: [],
      }),
    });
    assert.equal(rMissingPreview.ok, false);
    assert.equal(rMissingPreview.exitCode, 4);
    assert.equal(rMissingPreview.error.code, 'COMMUNITY_PREVIEW_MISSING');
  } finally {
    cleanDir(rootNoDelivery);
    cleanDir(rootNoPreview);
  }
});

test('E2E Gate 8-9: deliver refuses silent offline fallback without --offline (exit 3), parses JSON-string pin_groups identically, and hard-blocks superseded pad profiles', async () => {
  const rootObj = createProject();
  const rootStr = createProject();
  try {
    // 8. Without explicit --offline and without available host -> RUNTIME_UNAVAILABLE (exit 3), never silent fallback
    const noHostEnv = { ...AUTH, ITERX_NO_BRIDGE: '1', ITERX_NO_AUTO_RUNTIME: '1', ITERX_RUNTIME_DIR: join(rootObj, 'missing-rt') };
    const rNoFallback = await runDeliver({
      cwd: rootObj,
      argv: ['check', '--json'],
      env: noHostEnv,
      json: true,
    });
    assert.equal(rNoFallback.ok, false);
    assert.equal(rNoFallback.exitCode, 3);
    assert.equal(rNoFallback.error.code, 'RUNTIME_UNAVAILABLE');

    // 9a. JSON-string pin_groups yields identical pinOrientationAudit & deliveryFingerprint as parsed array
    const skuRel = '选型/three-pin-high-level-momentary-button/skus/yx-92892.json';
    const skuObj = JSON.parse(readFileSync(join(rootStr, skuRel), 'utf8'));
    skuObj.pin_groups = JSON.stringify(skuObj.pin_groups);
    writeJson(rootStr, skuRel, skuObj);

    const checkObj = await deliver(rootObj, ['check']);
    const checkStr = await deliver(rootStr, ['check']);
    assert.deepEqual(checkStr.data.report.pinOrientationAudit, checkObj.data.report.pinOrientationAudit);
    assert.equal(checkStr.data.deliveryFingerprint, checkObj.data.deliveryFingerprint);

    // 9b. Superseded pad profile -> hard unbypassable block
    const board = JSON.parse(readFileSync(join(rootObj, 'board/board.json'), 'utf8'));
    board.components[0].manufacturing = {
      state: 'resolved',
      source: 'builtin-profile',
      profileId: 'arduino-nano-v3-module-2x15-p2.54',
      profileVersion: '1.2.0',
    };
    writeJson(rootObj, 'board/board.json', board);
    const prepSuperseded = await deliver(rootObj, ['ai-prepare', '--target', 'unverified-pads']);
    assert.equal(prepSuperseded.ok, true, JSON.stringify(prepSuperseded.error));
    assert.equal(prepSuperseded.data.canVerify, false);
    assert.ok(prepSuperseded.data.findings.some((f) => f.code === 'SUPERSEDED_PAD_PROFILE_UNBYPASSABLE'));
  } finally {
    cleanDir(rootObj);
    cleanDir(rootStr);
  }
});

test('E2E Gate 10: dev-verify --with-assembly blocks on 3D interference failure (exit 4)', async () => {
  const root = createProject();
  try {
    const res = await runDevVerify({
      cwd: root,
      argv: ['--skip-sim', '--with-assembly', '--json'],
      env: AUTH,
      json: true,
      runners: {
        check: async () => ({ ok: true, status: 'ok', data: { verdict: 'passed' }, error: null, warnings: [] }),
        build: async () => ({ ok: true, status: 'ok', data: { boardId: 'arduino-uno' }, error: null, warnings: [] }),
        assembly: async () => ({
          ok: true,
          status: 'ok',
          data: { version: 3, interference: { status: 'failed', conflictCount: 2 } },
          error: null,
          warnings: [],
        }),
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 4);
    assert.equal(res.error.code, 'ASSEMBLY_INTERFERENCE_FAILED');
  } finally {
    cleanDir(root);
  }
});

test('E2E Gate 11: render produces valid SVGs + lossless PNG + SHA-256 visual-manifest and integrates host 3D IPC', async () => {
  const root = createProject();
  try {
    mkdirSync(join(root, 'design/structure'), { recursive: true });
    writeJson(root, 'design/structure/assembly.json', { version: 1, modules: [] });
    writeJson(root, '.iterx/verification/simulation.json', {
      schema_version: 2,
      target: 'simulation',
      verdict: 'passed',
      frames: [{ step: 'active', ref: 'OLED1', format: 'mono', width: 8, height: 4, pixels: new Array(32).fill(1) }],
    });

    const hostPng = join(root, 'exports/verify/assembly-iso.png');
    const res = await runRender({
      cwd: root,
      argv: ['--view', 'all-verify', '--json'],
      env: AUTH,
      json: true,
      renderHost: async ({ views, outDir }) => {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(hostPng, PNG_1X1);
        return {
          ok: true,
          via: 'runtime',
          payload: {
            files: [
              { view: views[0], kind: 'image', path: hostPng, width: 1, height: 1, description: 'Host 3D iso render' },
            ],
          },
        };
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    const views = new Set(res.data.files.map((f) => f.view));
    for (const v of ['wiring', 'pcb-top', 'pcb-bottom', 'pcb-drill', 'pcb-pinmap', 'sim-frames', 'assembly-pack']) {
      assert.ok(views.has(v), `missing view ${v}`);
    }
    const simPng = res.data.files.find((f) => f.view === 'sim-frames');
    assert.deepEqual(readFileSync(simPng.path).subarray(0, 8), PNG_MAGIC);
    assert.equal(existsSync(res.data.manifestPath), true);
    for (const f of res.data.files) {
      assert.equal(f.sha256, sha256(readFileSync(f.path)), `SHA-256 mismatch on ${f.relativePath}`);
    }
  } finally {
    cleanDir(root);
  }
});

test('E2E Gate 12: iterx verify all chains every stage + visuals + deliver check, returning 0 only on full pass and 4/3 on any blocker', async () => {
  const root = await createFreshBuildProject({ withAssembly: true, withCommunityPreview: true, withReceipts: true });
  try {
    // 12a. Full pass -> exit 0 with ordered stages[], visualManifest, empty blockers[]
    const seenOrder = [];
    const passRes = await runVerify({
      cwd: root,
      argv: ['all', '--json'],
      env: AUTH,
      json: true,
      verifyAllRunners: {
        verifyProject: async (target) => {
          seenOrder.push(target);
          return { ok: true, status: 'ok', data: { verdict: 'passed', via: 'runtime' }, error: null, warnings: [] };
        },
        render: async () => {
          seenOrder.push('render');
          return runRender({
            cwd: root,
            argv: ['--view', 'pcb-top,pcb-drill', '--project', root, '--json'],
            env: AUTH,
            json: true,
          });
        },
        deliver: async () => {
          seenOrder.push('deliver');
          return { ok: true, status: 'ok', data: { ready: true, offlineOnly: false, finalDeliveryAuthorized: true, verdict: 'passed', via: 'runtime' }, error: null, warnings: [] };
        },
      },
    });
    assert.equal(passRes.ok, true, JSON.stringify(passRes.error));
    assert.deepEqual(seenOrder, [
      'requirements',
      'selection',
      'connection',
      'project',
      'firmware',
      'pin-consistency',
      'simulation',
      'board',
      'assembly',
      'procurement',
      'render',
      'deliver',
    ]);
    assert.equal(passRes.data.passed, true);
    assert.equal(passRes.data.blockers.length, 0);
    assert.ok(passRes.data.visualManifest && passRes.data.visualManifest.files.length === 2);

    // 12a-2. Missing procurement or selection pass blocks verify all with exit 4 VERIFY_ALL_BLOCKED
    for (const failTarget of ['selection', 'procurement']) {
      const targetFailRes = await runVerify({
        cwd: root,
        argv: ['all', '--render-visuals', 'false', '--json'],
        env: AUTH,
        json: true,
        verifyAllRunners: {
          verifyProject: async (target) => {
            if (target === failTarget) {
              return {
                ok: false,
                status: 'error',
                exitCode: 4,
                data: { verdict: 'failed' },
                error: { code: 'PROJECT_VERIFICATION_FAILED', message: `${failTarget} check failed`, fix: `iterx verify ${failTarget} --json` },
                warnings: [],
              };
            }
            return { ok: true, status: 'ok', data: { verdict: 'passed', via: 'runtime' }, error: null, warnings: [] };
          },
          deliver: async () => ({ ok: true, status: 'ok', data: { ready: true, offlineOnly: false, finalDeliveryAuthorized: true }, error: null, warnings: [] }),
        },
      });
      assert.equal(targetFailRes.ok, false);
      assert.equal(targetFailRes.exitCode, 4);
      assert.equal(targetFailRes.error.code, 'VERIFY_ALL_BLOCKED');
      assert.ok(
        targetFailRes.data.blockers.some((b) => b.stage === `verify:${failTarget}` && b.code === 'PROJECT_VERIFICATION_FAILED'),
        `verify all must report blocker for verify:${failTarget}`,
      );
    }

    // 12b. Single stage fails (simulation partial) -> exit 4 VERIFY_ALL_BLOCKED with full stages + visualManifest + blockers
    const failStageRes = await runVerify({
      cwd: root,
      argv: ['all', '--json'],
      env: AUTH,
      json: true,
      verifyAllRunners: {
        verifyProject: async (target) => {
          if (target === 'simulation') {
            return {
              ok: false,
              status: 'error',
              exitCode: 4,
              data: { verdict: 'partial' },
              error: { code: 'PROJECT_VERIFICATION_PARTIAL', message: 'uncovered output LED1', fix: 'iterx verify simulation --json' },
              warnings: [],
            };
          }
          return { ok: true, status: 'ok', data: { verdict: 'passed', via: 'runtime' }, error: null, warnings: [] };
        },
        render: async () => ({
          ok: true,
          status: 'ok',
          data: { outDir: 'exports/verify', manifestPath: join(root, 'exports/verify/visual-manifest.json'), manifestRelativePath: 'exports/verify/visual-manifest.json', files: [], skipped: [] },
          error: null,
          warnings: [],
        }),
        deliver: async () => ({
          ok: false,
          status: 'error',
          exitCode: 4,
          data: { ready: false },
          error: { code: 'DELIVERY_GATE_BLOCKED', message: 'simulation not passed', fix: 'iterx deliver check --json' },
          warnings: [],
        }),
      },
    });
    assert.equal(failStageRes.ok, false);
    assert.equal(failStageRes.exitCode, 4);
    assert.equal(failStageRes.error.code, 'VERIFY_ALL_BLOCKED');
    assert.equal(failStageRes.data.passed, false);
    assert.ok(failStageRes.data.blockers.some((b) => b.stage === 'verify:simulation' && b.code === 'PROJECT_VERIFICATION_PARTIAL'));
    assert.ok(failStageRes.data.blockers.some((b) => b.stage === 'deliver:check' && b.code === 'DELIVERY_GATE_BLOCKED'));

    // 12c. All verify stages pass but deliver check is offline-only -> exit 4 VERIFY_ALL_BLOCKED (never passes on non-authoritative offline)
    const offlineDeliverRes = await runVerify({
      cwd: root,
      argv: ['all', '--render-visuals', 'false', '--json'],
      env: AUTH,
      json: true,
      verifyAllRunners: {
        verifyProject: async () => ({ ok: true, status: 'ok', data: { verdict: 'passed' }, error: null, warnings: [] }),
        deliver: async () => ({ ok: true, status: 'warn', data: { ready: true, offlineOnly: true, finalDeliveryAuthorized: false }, error: null, warnings: [] }),
      },
    });
    assert.equal(offlineDeliverRes.ok, false);
    assert.equal(offlineDeliverRes.exitCode, 4);
    assert.equal(offlineDeliverRes.error.code, 'VERIFY_ALL_BLOCKED');
    assert.ok(offlineDeliverRes.data.blockers.some((b) => b.stage === 'deliver:check' && b.code === 'DELIVERY_GATE_BLOCKED'));
    assert.ok(offlineDeliverRes.data.stages.some((s) => s.stage === 'render:all-verify' && s.skipped === true));

    // 12d. Host environment unavailable -> exit 3 VERIFY_ALL_ENV_BLOCKED
    const envBlockedRes = await runVerify({
      cwd: root,
      argv: ['all', '--render-visuals', 'false', '--json'],
      env: AUTH,
      json: true,
      verifyAllRunners: {
        verifyProject: async () => ({
          ok: false,
          status: 'error',
          exitCode: 3,
          data: null,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'desktop/runtime offline', fix: 'iterx runtime install --json' },
          warnings: [],
        }),
      },
    });
    assert.equal(envBlockedRes.ok, false);
    assert.equal(envBlockedRes.exitCode, 3);
    assert.equal(envBlockedRes.error.code, 'VERIFY_ALL_ENV_BLOCKED');

    // 12e. Invalid option combinations rejected with USAGE (exit 2)
    const badTrial = await runVerify({ cwd: root, argv: ['all', '--trial', '--json'], env: AUTH, json: true });
    assert.equal(badTrial.exitCode, 2);
    const badRvTarget = await runVerify({ cwd: root, argv: ['firmware', '--render-visuals', 'false', '--json'], env: AUTH, json: true });
    assert.equal(badRvTarget.exitCode, 2);
    const badRvVal = await runVerify({ cwd: root, argv: ['all', '--render-visuals', 'maybe', '--json'], env: AUTH, json: true });
    assert.equal(badRvVal.exitCode, 2);

    // 12f. MCP verify_project(target="all") forwards to verify all cleanly
    const mcpRes = await callTool('verify_project', { projectPath: root, target: 'all', renderVisuals: false }, {
      env: AUTH,
      load: async () => ({
        run: (ctx) => runVerify({
          ...ctx,
          verifyAllRunners: {
            verifyProject: async () => ({ ok: true, status: 'ok', data: { verdict: 'passed' }, error: null, warnings: [] }),
            deliver: async () => ({ ok: true, status: 'ok', data: { ready: true, offlineOnly: false, finalDeliveryAuthorized: true }, error: null, warnings: [] }),
          },
        }),
      }),
    });
    assert.equal(mcpRes.isError, false, JSON.stringify(mcpRes.structuredContent));
    assert.equal(mcpRes.structuredContent.data.target, 'all');
    assert.equal(mcpRes.structuredContent.data.passed, true);
  } finally {
    cleanDir(root);
  }
});
