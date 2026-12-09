/**
 * [INPUT]: 依赖 node:test、node:crypto、src/commands/deliver.mjs、src/mcp/tools.mjs 与 helpers/delivery-project.mjs。
 * [OUTPUT]: PR-L3（CLI-ACC-03、CLI-ACC-21）TDD 回归：ai-prepare 输出 localFiles.sha256/sizeBytes 与 evidencePolicy；
 *           ai-verify 在线前检与离线兜底强验本地文件存在/非空/防越界/SHA-256、视觉目标必带图片、禁衍生 JSON 循环自证、
 *           pin-orientation 扩展字段 observedSilkscreenOrder/photoRef/photoSha256/matchesCatalog 校验及 MCP schema 对齐。
 * [POS]: test 的 Wave 1 P0 验收门禁加固回归套件（PR-L3）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as runDeliver } from '../src/commands/deliver.mjs';
import { TOOLS, callTool } from '../src/mcp/tools.mjs';
import { AUTH, createProject, deliver } from './helpers/delivery-project.mjs';

function cleanDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const PNG_SHA = createHash('sha256').update(PNG_BYTES).digest('hex');

function addPhoto(root, rel = '选型/btn/photo.png', bytes = PNG_BYTES) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, bytes);
  return createHash('sha256').update(bytes).digest('hex');
}

test('PR-L3: ai-prepare emits sha256 + sizeBytes on localFiles and attaches target evidencePolicy (single & --all)', async () => {
  const root = createProject();
  try {
    const photoSha = addPhoto(root, '选型/three-pin-high-level-momentary-button/photos/front.png');
    const verifyImgSha = addPhoto(root, '.iterx/verification/pcb-top.png', Buffer.concat([PNG_BYTES, Buffer.from('pcb')]));

    const single = await deliver(root, ['ai-prepare', '--target', 'checklist:pin-orientation']);
    assert.equal(single.ok, true, JSON.stringify(single.error));
    assert.ok(single.data.evidencePolicy, 'single ai-prepare must include evidencePolicy');
    assert.equal(single.data.evidencePolicy.requireImageEvidence, true);
    assert.equal(single.data.evidencePolicy.forbidCircularDerivedJson, true);
    assert.ok(single.data.evidencePolicy.forbiddenCircularPaths.includes('docs/01-selection.json'));

    const frontFile = single.data.localFiles.find((f) => f.sourcePath === '选型/three-pin-high-level-momentary-button/photos/front.png');
    assert.ok(frontFile, 'localFiles must include module photo');
    assert.equal(frontFile.sha256, photoSha);
    assert.equal(frontFile.sizeBytes, PNG_BYTES.length);

    const verifyFile = single.data.localFiles.find((f) => f.sourcePath === '.iterx/verification/pcb-top.png');
    assert.ok(verifyFile, 'localFiles must scan .iterx/verification/ images');
    assert.equal(verifyFile.sha256, verifyImgSha);

    const all = await deliver(root, ['ai-prepare', '--all']);
    assert.equal(all.ok, true, JSON.stringify(all.error));
    assert.ok(all.data.evidencePolicies, '--all must expose evidencePolicies map');
    assert.equal(all.data.evidencePolicies['checklist:pin-orientation'].requireImageEvidence, true);
    assert.equal(all.data.items.every((it) => it.evidencePolicy && typeof it.evidencePolicy.requireImageEvidence === 'boolean'), true);
    assert.equal(all.data.localFiles.every((f) => /^[a-f0-9]{64}$/.test(f.sha256) && f.sizeBytes > 0), true);
  } finally {
    cleanDir(root);
  }
});

test('PR-L3: ai-verify rejects missing files, empty files, path traversal, and wrong SHA-256 (even before online host call)', async () => {
  const root = createProject();
  try {
    addPhoto(root, '选型/btn/photo.png');
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs/empty.png'), '');

    // 1. Non-existent local file (offline)
    const missing = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'fabricated nonexistent image evidence',
      '--evidence', 'image:docs/does-not-exist.png:claimed to inspect nonexistent render',
    ]);
    assert.equal(missing.ok, false);
    assert.equal(missing.exitCode, 4);
    assert.equal(missing.error.code, 'AI_EVIDENCE_FILE_NOT_FOUND');

    // 2. Empty file
    const empty = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'submitted empty zero-byte image file',
      '--evidence', 'image:docs/empty.png:zero byte fake file',
    ]);
    assert.equal(empty.ok, false);
    assert.equal(empty.exitCode, 4);
    assert.equal(empty.error.code, 'AI_EVIDENCE_FILE_NOT_FOUND');

    // 3. Path traversal outside root
    const escape = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'path traversal outside project root',
      '--evidence', 'image:../outside.png:escaped project directory',
    ]);
    assert.equal(escape.ok, false);
    assert.equal(escape.exitCode, 4);
    assert.equal(escape.error.code, 'AI_EVIDENCE_FILE_NOT_FOUND');

    // 4. Wrong SHA-256
    const badHash = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'wrong sha256 digest for real image',
      '--evidence-json', JSON.stringify([
        { kind: 'image', ref: '选型/btn/photo.png', sha256: 'f'.repeat(64), summary: 'tampered hash' },
      ]),
    ]);
    assert.equal(badHash.ok, false);
    assert.equal(badHash.exitCode, 4);
    assert.equal(badHash.error.code, 'AI_EVIDENCE_HASH_MISMATCH');

    // 5. Online pre-check rejects missing file BEFORE contacting host (exit 4, not exit 3 RUNTIME_UNAVAILABLE)
    const onlinePreCheck = await runDeliver({
      cwd: root,
      argv: [
        'ai-verify',
        '--target', 'checklist:assembleability',
        '--verdict', 'passed',
        '--model', 'claude-sonnet-4-6',
        '--summary', 'online mode pre-check must reject missing image before host IPC',
        '--evidence', 'image:docs/missing-online.png:missing file',
        '--json',
      ],
      env: { ...AUTH, ITERX_NO_BRIDGE: '1', ITERX_NO_AUTO_RUNTIME: '1', ITERX_RUNTIME_DIR: join(root, 'missing-rt') },
      json: true,
      flags: {},
      io: {},
    });
    assert.equal(onlinePreCheck.ok, false);
    assert.equal(onlinePreCheck.exitCode, 4);
    assert.equal(onlinePreCheck.error.code, 'AI_EVIDENCE_FILE_NOT_FOUND');
  } finally {
    cleanDir(root);
  }
});

test('PR-L3: ai-verify blocks circular derived JSON self-attestation and non-image passes on visual-required targets', async () => {
  const root = createProject();
  try {
    // 1. Circular derived JSON (docs/01-selection.json) as sole evidence -> AI_CIRCULAR_EVIDENCE_FORBIDDEN
    const circular = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'trying to self-attest using only selection JSON',
      '--evidence', 'document:docs/01-selection.json:read selection json only',
    ]);
    assert.equal(circular.ok, false);
    assert.equal(circular.exitCode, 4);
    assert.equal(circular.error.code, 'AI_CIRCULAR_EVIDENCE_FORBIDDEN');

    // 2. Non-circular document without image on visual-required target -> AI_VISUAL_EVIDENCE_REQUIRED
    const noImage = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'trying to pass visual target with only mounting json',
      '--evidence', 'document:design/mounting.json:read mounting json without image',
    ]);
    assert.equal(noImage.ok, false);
    assert.equal(noImage.exitCode, 4);
    assert.equal(noImage.error.code, 'AI_VISUAL_EVIDENCE_REQUIRED');

    // 3. Real local image with matching sha256 passes cleanly
    const photoSha = addPhoto(root, 'docs/assembly-iso.png');
    const passed = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'inspected 3D assembly isometric render and verified clearance',
      '--evidence-json', JSON.stringify([
        { kind: 'image', ref: 'docs/assembly-iso.png', sha256: photoSha, summary: 'isometric assembly render verified' },
      ]),
    ]);
    assert.equal(passed.ok, true, JSON.stringify(passed.error));
    assert.equal(passed.data.record.evidences[0].sha256, photoSha);
  } finally {
    cleanDir(root);
  }
});

test('PR-L3: pin-orientation validates observedSilkscreenOrder, photoRef, photoSha256, and rejects matchesCatalog === false on passed', async () => {
  const root = createProject();
  try {
    const photoSha = addPhoto(root, '选型/btn/photo.png');
    const evJson = JSON.stringify([
      { kind: 'image', ref: '选型/btn/photo.png', sha256: photoSha, summary: 'inspected module photo silkscreen' },
    ]);

    // 1. matchesCatalog: false with verdict: passed -> AI_PIN_CATALOG_MISMATCH (exit 4)
    const mismatchPass = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'attempting to pass even though silkscreen conflicts with catalog',
      '--evidence-json', evJson,
      '--pins-json', JSON.stringify([
        { ref: 'BTN1', actualPinStyle: 'rework-planned', observedSilkscreenOrder: ['VCC', 'GND', 'OUT'], photoRef: '选型/btn/photo.png', photoSha256: photoSha, matchesCatalog: false },
        { ref: 'LED1', actualPinStyle: 'rework-planned', matchesCatalog: true },
        { ref: 'RTC1', actualPinStyle: 'straight-down', matchesCatalog: true },
      ]),
    ]);
    assert.equal(mismatchPass.ok, false);
    assert.equal(mismatchPass.exitCode, 4);
    assert.equal(mismatchPass.error.code, 'AI_PIN_CATALOG_MISMATCH');

    // 2. matchesCatalog: false with verdict: failed -> allowed (honest failure report)
    const mismatchFail = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'failed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'detected silkscreen VCC/GND reversal vs catalog snapshot on BTN1',
      '--evidence-json', evJson,
      '--pins-json', JSON.stringify([
        { ref: 'BTN1', actualPinStyle: 'rework-planned', observedSilkscreenOrder: ['VCC', 'GND', 'OUT'], photoRef: '选型/btn/photo.png', photoSha256: photoSha, matchesCatalog: false },
      ]),
    ]);
    assert.equal(mismatchFail.ok, true, JSON.stringify(mismatchFail.error));
    assert.equal(mismatchFail.data.verdict, 'failed');

    // 3. photoSha256 mismatch -> AI_EVIDENCE_HASH_MISMATCH
    const badPhotoSha = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'photoSha256 does not match disk',
      '--evidence-json', evJson,
      '--pins-json', JSON.stringify([
        { ref: 'BTN1', actualPinStyle: 'rework-planned', photoRef: '选型/btn/photo.png', photoSha256: 'a'.repeat(64), matchesCatalog: true },
        { ref: 'LED1', actualPinStyle: 'rework-planned', matchesCatalog: true },
        { ref: 'RTC1', actualPinStyle: 'straight-down', matchesCatalog: true },
      ]),
    ]);
    assert.equal(badPhotoSha.ok, false);
    assert.equal(badPhotoSha.exitCode, 4);
    assert.equal(badPhotoSha.error.code, 'AI_EVIDENCE_HASH_MISMATCH');

    // 4. All valid with matchesCatalog: true -> passes!
    const goodPass = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'verified silkscreen order and header orientation on all 3 modules',
      '--evidence-json', evJson,
      '--pins-json', JSON.stringify([
        { ref: 'BTN1', actualPinStyle: 'rework-planned', observedSilkscreenOrder: ['GND', 'VCC', 'OUT'], photoRef: '选型/btn/photo.png', photoSha256: photoSha, matchesCatalog: true },
        { ref: 'LED1', actualPinStyle: 'rework-planned', matchesCatalog: true },
        { ref: 'RTC1', actualPinStyle: 'straight-down', matchesCatalog: true },
      ]),
    ]);
    assert.equal(goodPass.ok, true, JSON.stringify(goodPass.error));
    assert.equal(goodPass.data.report.items.find((i) => i.id === 'pin-orientation').status, 'passed');
  } finally {
    cleanDir(root);
  }
});

test('PR-L3: MCP delivery_ai_prepare & delivery_ai_verify expose visual evidence & pin cross-check fields in schema', async () => {
  const prepTool = TOOLS.find((t) => t.name === 'delivery_ai_prepare');
  const verTool = TOOLS.find((t) => t.name === 'delivery_ai_verify');
  assert.ok(prepTool && verTool);
  assert.match(prepTool.description, /sha256/i);
  assert.match(prepTool.description, /evidencePolicy/);
  assert.ok(verTool.inputSchema.properties.pinOrientations.items.properties.observedSilkscreenOrder);
  assert.ok(verTool.inputSchema.properties.pinOrientations.items.properties.photoRef);
  assert.ok(verTool.inputSchema.properties.pinOrientations.items.properties.photoSha256);
  assert.ok(verTool.inputSchema.properties.pinOrientations.items.properties.matchesCatalog);
  assert.ok(verTool.inputSchema.properties.evidences.items.properties.sha256);

  const root = createProject();
  try {
    const photoSha = addPhoto(root, '选型/btn/photo.png');
    const rejected = await callTool('delivery_ai_verify', {
      projectPath: root,
      target: 'checklist:pin-orientation',
      verdict: 'passed',
      model: 'claude-sonnet-4-6',
      summary: 'MCP tool rejects matchesCatalog false on passed',
      evidences: [{ kind: 'image', ref: '选型/btn/photo.png', sha256: photoSha, summary: 'module front photo' }],
      pinOrientations: [
        { ref: 'BTN1', actualPinStyle: 'rework-planned', observedSilkscreenOrder: ['VCC', 'GND'], photoRef: '选型/btn/photo.png', photoSha256: photoSha, matchesCatalog: false },
        { ref: 'LED1', actualPinStyle: 'rework-planned', matchesCatalog: true },
        { ref: 'RTC1', actualPinStyle: 'straight-down', matchesCatalog: true },
      ],
      offline: true,
    }, { env: AUTH });
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.error.code, 'AI_PIN_CATALOG_MISMATCH');
  } finally {
    cleanDir(root);
  }
});

test('PR-L3 adversarial: blocks spoofed kind=image JSON, unnormalized circular paths, fake remote URLs, non-URL web refs, and non-image magic bytes', async () => {
  const root = createProject();
  try {
    addPhoto(root, '选型/btn/photo.png');
    mkdirSync(join(root, 'docs'), { recursive: true });
    // Spoofed .png containing JSON text (invalid image magic)
    writeFileSync(join(root, 'docs/fake-image.png'), '{"not":"a real png"}');
    // Seed a whitelisted image URL in a catalog snapshot
    mkdirSync(join(root, '选型/btn'), { recursive: true });
    writeFileSync(
      join(root, '选型/btn/part.json'),
      JSON.stringify({ id: 'btn', image_url: 'https://cdn.example.com/whitelisted-btn.png' }),
    );

    // 1. Spoofing kind:"image" with docs/01-selection.json must be blocked (AI_CIRCULAR_EVIDENCE_FORBIDDEN)
    const spoofedImage = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'spoofing selection json as image evidence',
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: 'docs/01-selection.json', summary: 'pretend json is image' }]),
      '--pin', 'BTN1=rework-planned',
      '--pin', 'LED1=rework-planned',
      '--pin', 'RTC1=straight-down',
    ]);
    assert.equal(spoofedImage.ok, false);
    assert.equal(spoofedImage.exitCode, 4);
    assert.equal(spoofedImage.error.code, 'AI_CIRCULAR_EVIDENCE_FORBIDDEN');

    // 2. Spoofing pin.photoRef with docs/01-selection.json must also be blocked
    const spoofedPinPhoto = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'spoofing pin photoRef with selection json',
      '--evidence', 'image:选型/btn/photo.png:real photo evidence',
      '--pins-json', JSON.stringify([
        { ref: 'BTN1', actualPinStyle: 'rework-planned', photoRef: 'docs/01-selection.json', matchesCatalog: true },
        { ref: 'LED1', actualPinStyle: 'rework-planned', matchesCatalog: true },
        { ref: 'RTC1', actualPinStyle: 'straight-down', matchesCatalog: true },
      ]),
    ]);
    assert.equal(spoofedPinPhoto.ok, false);
    assert.equal(spoofedPinPhoto.exitCode, 4);
    assert.equal(spoofedPinPhoto.error.code, 'AI_CIRCULAR_EVIDENCE_FORBIDDEN');

    // 3. Spoofed .png with non-image magic bytes must be rejected (AI_VISUAL_EVIDENCE_REQUIRED)
    const fakePngMagic = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'renamed json to fake-image.png',
      '--evidence', 'image:docs/fake-image.png:text file masquerading as png',
    ]);
    assert.equal(fakePngMagic.ok, false);
    assert.equal(fakePngMagic.exitCode, 4);
    assert.equal(fakePngMagic.error.code, 'AI_VISUAL_EVIDENCE_REQUIRED');

    // 4. Unnormalized paths (docs/../docs/01-selection.json and ././docs/01-selection.json) must still hit AI_CIRCULAR_EVIDENCE_FORBIDDEN
    for (const trickyRef of ['docs/../docs/01-selection.json', '././docs/01-selection.json']) {
      const tricky = await deliver(root, [
        'ai-verify',
        '--target', 'checklist:assembleability',
        '--verdict', 'passed',
        '--model', 'claude-sonnet-4-6',
        '--summary', 'trying unnormalized circular path bypass',
        '--evidence-json', JSON.stringify([{ kind: 'document', ref: trickyRef, summary: 'tricky circular path' }]),
      ]);
      assert.equal(tricky.ok, false, trickyRef);
      assert.equal(tricky.exitCode, 4, trickyRef);
      assert.equal(tricky.error.code, 'AI_CIRCULAR_EVIDENCE_FORBIDDEN', trickyRef);
    }

    // 5. Fabricated external https:// image URL (not in project snapshot whitelist) must be rejected
    const fakeRemote = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'fabricated external image url',
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: 'https://bogus.invalid/fake.png', summary: 'made up url' }]),
    ]);
    assert.equal(fakeRemote.ok, false);
    assert.equal(fakeRemote.exitCode, 4);
    assert.equal(fakeRemote.error.code, 'AI_VISUAL_EVIDENCE_REQUIRED');

    // 6. Non-URL path with kind:"web" (../../etc/passwd) must be rejected
    const badWeb = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'failed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'sneaking filesystem path into web evidence',
      '--evidence-json', JSON.stringify([{ kind: 'web', ref: '../../etc/passwd', summary: 'not a url at all' }]),
    ]);
    assert.equal(badWeb.ok, false);
    assert.equal(badWeb.exitCode, 4);
    assert.equal(badWeb.error.code, 'AI_VERIFICATION_EVIDENCE_REQUIRED');

    // 7. Whitelisted snapshot image URL passes cleanly on visual target
    const whitelistedRemote = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'verified using whitelisted catalog snapshot photo url',
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: 'https://cdn.example.com/whitelisted-btn.png', summary: 'official snapshot photo' }]),
    ]);
    assert.equal(whitelistedRemote.ok, true, JSON.stringify(whitelistedRemote.error));
  } finally {
    cleanDir(root);
  }
});
