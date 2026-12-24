/**
 * [INPUT]: 依赖 node:test、node:crypto、src/commands/deliver.mjs、src/mcp/tools.mjs 与 helpers/delivery-project.mjs。
 * [OUTPUT]: PR-L3（CLI-ACC-03、CLI-ACC-21）及 CLI-070 双保险 TDD 回归：ai-prepare 输出 localFiles.sha256/sizeBytes/synthetic 与 evidencePolicy；
 *           ai-verify 在线前检与离线兜底强验本地文件存在/非空/防越界/SHA-256、视觉目标必带图片、禁衍生 JSON 循环自证、
 *           禁程序/AI 合成部件图（路径归约 + SHA-256 黑名单防改名拷贝 + 远程 URL 防绕过，AI_SYNTHETIC_PART_IMAGE_FORBIDDEN）、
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
import {
  collectSyntheticPartImageHashes,
  isSyntheticPartImageRef,
  validateAiVerificationEvidence,
} from '../src/project/delivery-cli-helpers.mjs';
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
    // AI 核对记下了，但放行只认用户本人确认
    const goodPassItem = goodPass.data.report.items.find((i) => i.id === 'pin-orientation');
    assert.equal(goodPassItem.aiVerification?.verdict, 'passed');
    assert.equal(goodPassItem.verifiedByTrack, 'ai');
    assert.equal(goodPassItem.status, 'needs_confirmation');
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

test('CLI-070: isSyntheticPartImageRef blocks synthetic paths, traversal, uppercase, percent-encoded URLs, and allows real photos', () => {
  const blocked = [
    '选型/Arduino_UNO/assets/virtual.png',
    '选型\\Arduino_UNO\\assets\\VIRTUAL.PNG',
    '选型/Arduino_UNO/assets/../assets/VIRTUAL.PNG',
    './选型/U1/assets/./virtual.svg',
    'docs/virtual.webp',
    'docs/placeholder-oled.jpg',
    'docs/Generated-Preview_01.PNG',
    'docs/virtual_preview.png',
    'docs/virtual-preview.jpg',
    'docs/synthetic_module.png',
    'docs/rendered-part-front.jpg',
    'https://cdn.iterx.ai/parts/uno/assets/virtual.png?v=2#top',
    'https://cdn.iterx.ai/parts/uno/assets/%76irtual.png',
    'https://cdn.iterx.ai/parts/uno/real/../assets/VIRTUAL.JPG',
    'https://cdn.iterx.ai/parts/placeholder_board.webp',
    'https://cdn.iterx.ai/parts/rendered-part.png',
  ];
  for (const ref of blocked) {
    assert.equal(isSyntheticPartImageRef(ref), true, `must classify "${ref}" as synthetic`);
  }

  const allowed = [
    '选型/btn/photo.png',
    '选型/oled/sku_images/img_01.jpg',
    'docs/real_sku_photo.png',
    'exports/verify/pcb-top.png',
    'exports/verify/assembly-iso.png',
    'docs/my-virtual-assistant-enclosure.png',
    'https://cdn.example.com/whitelisted-btn.png',
    'https://img.alicdn.com/imgextra/i1/real_sku_01.jpg',
  ];
  for (const ref of allowed) {
    assert.equal(isSyntheticPartImageRef(ref), false, `must NOT falsely flag real asset "${ref}"`);
  }
});

test('CLI-070 dual-layer guard: blocks virtual.png, traversal/uppercase, renamed copy via SHA-256 blacklist, pin.photoRef, remote synthetic URLs, and marks ai-prepare localFiles', async () => {
  const root = createProject();
  try {
    const virtualBytes = Buffer.concat([PNG_BYTES, Buffer.from('synthetic-apiyi-virtual-part-preview')]);
    const virtualSha = createHash('sha256').update(virtualBytes).digest('hex');
    const virtual2Bytes = Buffer.concat([PNG_BYTES, Buffer.from('disk-only-virtual-without-json-sha')]);
    const virtual2Sha = createHash('sha256').update(virtual2Bytes).digest('hex');
    // Genuine WebP-in-.jpg SKU photo (CLI-040 compatible, distinct hash)
    const realWebpInJpg = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]);
    const realPhotoSha = addPhoto(root, '选型/btn/sku_images/img_01.jpg', realWebpInJpg);

    // Seed part.json with top-level source:"iterxai" (must NOT poison real taobao URL!) + visual_assets.virtual.sha256 + opaque virtual URL
    mkdirSync(join(root, '选型/uno/assets'), { recursive: true });
    writeFileSync(join(root, '选型/uno/assets/virtual.png'), virtualBytes);
    writeFileSync(join(root, '选型/uno/assets/virtual.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    writeFileSync(
      join(root, '选型/uno/part.json'),
      JSON.stringify({
        part_id: 'arduino-uno-test',
        display_name: 'Arduino UNO',
        source: 'iterxai',
        taobao_image_urls: ['https://img.alicdn.com/real_sku_01.jpg'],
        visual_assets: {
          virtual: {
            path: 'assets/virtual.png',
            sha256: virtualSha,
            source: 'apiyi',
            url: 'https://cdn.apiyi.invalid/opaque-8f9e0a.png',
          },
        },
      }),
    );

    // Seed a second part with disk assets/virtual.png ONLY (no sha256 in JSON) + renamed copies in docs/
    addPhoto(root, '选型/sensor2/assets/virtual.png', virtual2Bytes);
    const renamedFromJsonSha = addPhoto(root, 'docs/real_sku_photo.png', virtualBytes);
    const renamedFromDiskOnly = addPhoto(root, 'docs/disguised_copy_2.png', virtual2Bytes);
    assert.equal(renamedFromJsonSha, virtualSha);
    assert.equal(renamedFromDiskOnly, virtual2Sha);

    // Verify collectSyntheticPartImageHashes captures both JSON-declared and disk-scanned synthetic hashes
    const hashSet = await collectSyntheticPartImageHashes(root);
    assert.equal(hashSet.has(virtualSha), true, 'must collect visual_assets.virtual.sha256');
    assert.equal(hashSet.has(virtual2Sha), true, 'must collect disk assets/virtual.png sha256');
    assert.equal(hashSet.has(realPhotoSha), false, 'must NOT blacklist genuine SKU photo');

    // 0. ai-prepare purifies synthetic assets: marks localFiles synthetic:true (including renamed copy!), excludes opaque synthetic URL, keeps real URL
    const prep = await deliver(root, ['ai-prepare', '--target', 'checklist:pin-orientation']);
    assert.equal(prep.ok, true, JSON.stringify(prep.error));
    assert.equal(prep.data.evidencePolicy.forbidSyntheticPartImages, true);
    const prepVirtual = prep.data.localFiles.find((f) => f.sourcePath === '选型/uno/assets/virtual.png');
    const prepRenamed = prep.data.localFiles.find((f) => f.sourcePath === 'docs/real_sku_photo.png');
    const prepReal = prep.data.localFiles.find((f) => f.sourcePath === '选型/btn/sku_images/img_01.jpg');
    assert.equal(prepVirtual?.synthetic, true, 'ai-prepare must tag virtual.png as synthetic:true');
    assert.equal(prepVirtual?.forbiddenForPhysicalPhotoAudit, true);
    assert.equal(prepRenamed?.synthetic, true, 'ai-prepare must tag renamed virtual copy as synthetic:true via SHA-256 blacklist');
    assert.equal(prepReal?.synthetic, false, 'ai-prepare must tag genuine SKU photo as synthetic:false');
    assert.equal(
      prep.data.availableAssets.some((a) => a.url === 'https://cdn.apiyi.invalid/opaque-8f9e0a.png'),
      false,
      'ai-prepare must exclude synthetic visual_assets.virtual.url from availableAssets',
    );
    assert.equal(
      prep.data.availableAssets.some((a) => a.url === 'https://img.alicdn.com/real_sku_01.jpg'),
      true,
      'ai-prepare must preserve genuine taobao_image_urls even when part.json root has source:"iterxai"',
    );

    const allValidPins = JSON.stringify([
      { ref: 'BTN1', actualPinStyle: 'rework-planned', photoRef: '选型/btn/sku_images/img_01.jpg', photoSha256: realPhotoSha, matchesCatalog: true },
      { ref: 'LED1', actualPinStyle: 'rework-planned', matchesCatalog: true },
      { ref: 'RTC1', actualPinStyle: 'straight-down', matchesCatalog: true },
    ]);

    // 1. Direct submission of 选型/uno/assets/virtual.png -> AI_SYNTHETIC_PART_IMAGE_FORBIDDEN (exit 4)
    const directVirtual = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'attempting circular self-attestation with assets/virtual.png',
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: '选型/uno/assets/virtual.png', sha256: virtualSha, summary: 'virtual part render' }]),
      '--pins-json', allValidPins,
    ]);
    assert.equal(directVirtual.ok, false);
    assert.equal(directVirtual.exitCode, 4);
    assert.equal(directVirtual.error.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 2. Path traversal + uppercase variant (选型/uno/assets/../assets/VIRTUAL.PNG) -> AI_SYNTHETIC_PART_IMAGE_FORBIDDEN
    // Write uppercase alias file on disk for cross-platform case-sensitive compatibility too
    writeFileSync(join(root, '选型/uno/assets/VIRTUAL.PNG'), virtualBytes);
    const traversalVirtual = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'attempting traversal uppercase bypass with VIRTUAL.PNG',
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: '选型/uno/assets/../assets/VIRTUAL.PNG', sha256: virtualSha, summary: 'uppercase traversal virtual' }]),
      '--pins-json', allValidPins,
    ]);
    assert.equal(traversalVirtual.ok, false);
    assert.equal(traversalVirtual.exitCode, 4);
    assert.equal(traversalVirtual.error.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 3. Renamed copy (docs/real_sku_photo.png with matching sha256) caught by part.json visual_assets.virtual.sha256 blacklist!
    // Even if original assets/virtual.png is deleted from disk, JSON hash still catches it!
    rmSync(join(root, '选型/uno/assets/virtual.png'), { force: true });
    rmSync(join(root, '选型/uno/assets/VIRTUAL.PNG'), { force: true });
    const renamedCopyJsonBlacklist = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'attempting renamed copy bypass after deleting virtual.png',
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: 'docs/real_sku_photo.png', sha256: virtualSha, summary: 'disguised as real sku photo' }]),
      '--pins-json', allValidPins,
    ]);
    assert.equal(renamedCopyJsonBlacklist.ok, false);
    assert.equal(renamedCopyJsonBlacklist.exitCode, 4);
    assert.equal(renamedCopyJsonBlacklist.error.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');
    assert.equal(renamedCopyJsonBlacklist.error.details.reason, 'synthetic_sha256_blacklist');

    // 3b. Renamed copy caught by disk-scanned assets/virtual.png hash even without JSON sha256
    const renamedCopyDiskBlacklist = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'attempting renamed copy bypass from part without json sha',
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: 'docs/disguised_copy_2.png', sha256: virtual2Sha, summary: 'disguised copy 2' }]),
      '--pins-json', allValidPins,
    ]);
    assert.equal(renamedCopyDiskBlacklist.ok, false);
    assert.equal(renamedCopyDiskBlacklist.exitCode, 4);
    assert.equal(renamedCopyDiskBlacklist.error.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 3c. virtual.svg specifically reports AI_SYNTHETIC_PART_IMAGE_FORBIDDEN (not generic raster error)
    const virtualSvg = await validateAiVerificationEvidence(root, {
      targetKey: 'checklist:pin-orientation',
      verdict: 'passed',
      evidences: [{ kind: 'image', ref: '选型/uno/assets/virtual.svg', summary: 'synthetic vector svg' }],
    });
    assert.equal(virtualSvg.ok, false);
    assert.equal(virtualSvg.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 4. pin.photoRef pointing to synthetic file OR renamed synthetic copy -> AI_SYNTHETIC_PART_IMAGE_FORBIDDEN
    const badPinPhotoRenamed = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'real evidence image but pin.photoRef points to renamed virtual copy',
      '--evidence-json', JSON.stringify([{ kind: 'image', ref: '选型/btn/sku_images/img_01.jpg', sha256: realPhotoSha, summary: 'real photo' }]),
      '--pins-json', JSON.stringify([
        { ref: 'BTN1', actualPinStyle: 'rework-planned', photoRef: 'docs/real_sku_photo.png', photoSha256: virtualSha, matchesCatalog: true },
        { ref: 'LED1', actualPinStyle: 'rework-planned', matchesCatalog: true },
        { ref: 'RTC1', actualPinStyle: 'straight-down', matchesCatalog: true },
      ]),
    ]);
    assert.equal(badPinPhotoRenamed.ok, false);
    assert.equal(badPinPhotoRenamed.exitCode, 4);
    assert.equal(badPinPhotoRenamed.error.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 5. Group B targets (web-geometry & unverified-pads) & remote opaque visual_assets.virtual.url -> AI_SYNTHETIC_PART_IMAGE_FORBIDDEN
    for (const targetKey of ['web-geometry', 'unverified-pads']) {
      const resLocal = await validateAiVerificationEvidence(root, {
        targetKey,
        verdict: 'passed',
        evidences: [{ kind: 'image', ref: 'docs/real_sku_photo.png', sha256: virtualSha, summary: 'renamed synthetic on board gate' }],
      });
      assert.equal(resLocal.ok, false, targetKey);
      assert.equal(resLocal.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN', targetKey);

      const resOpaqueUrl = await validateAiVerificationEvidence(root, {
        targetKey,
        verdict: 'passed',
        evidences: [{ kind: 'image', ref: 'https://cdn.apiyi.invalid/opaque-8f9e0a.png', summary: 'opaque virtual url from part.json' }],
      });
      assert.equal(resOpaqueUrl.ok, false, `${targetKey} opaque url`);
      assert.equal(resOpaqueUrl.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN', `${targetKey} opaque url`);
    }

    // 5b. Online pre-check rejects renamed synthetic copy BEFORE contacting host (exit 4, not exit 3)
    const onlineBlocked = await runDeliver({
      cwd: root,
      argv: [
        'ai-verify',
        '--target', 'web-geometry',
        '--verdict', 'passed',
        '--model', 'claude-sonnet-4-6',
        '--summary', 'online pre-check must reject renamed virtual copy before host IPC',
        '--evidence-json', JSON.stringify([{ kind: 'image', ref: 'docs/real_sku_photo.png', sha256: virtualSha, summary: 'renamed virtual' }]),
        '--json',
      ],
      env: { ...AUTH, ITERX_NO_BRIDGE: '1', ITERX_NO_AUTO_RUNTIME: '1', ITERX_RUNTIME_DIR: join(root, 'missing-rt') },
      json: true,
      flags: {},
      io: {},
    });
    assert.equal(onlineBlocked.ok, false);
    assert.equal(onlineBlocked.exitCode, 4);
    assert.equal(onlineBlocked.error.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 6. Genuine WebP-in-.jpg SKU photo (NOT in blacklist, non-synthetic path) passes cleanly!
    const genuinePass = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'verified genuine SKU photo silkscreen and header style across all 3 modules',
      '--evidence-json', JSON.stringify([
        { kind: 'image', ref: '选型/btn/sku_images/img_01.jpg', sha256: realPhotoSha, summary: 'genuine taobao WebP-in-jpg SKU photo' },
      ]),
      '--pins-json', allValidPins,
    ]);
    assert.equal(genuinePass.ok, true, JSON.stringify(genuinePass.error));
    // AI 核对记下了，但放行只认用户本人确认
    const genuinePassItem = genuinePass.data.report.items.find((i) => i.id === 'pin-orientation');
    assert.equal(genuinePassItem.aiVerification?.verdict, 'passed');
    assert.equal(genuinePassItem.verifiedByTrack, 'ai');
    assert.equal(genuinePassItem.status, 'needs_confirmation');

    // 7. Genuine whitelisted remote taobao photo URL still passes cleanly!
    const genuineRemote = await validateAiVerificationEvidence(root, {
      targetKey: 'web-geometry',
      verdict: 'passed',
      evidences: [{ kind: 'image', ref: 'https://img.alicdn.com/real_sku_01.jpg', summary: 'genuine SKU product image url' }],
    });
    assert.equal(genuineRemote.ok, true, JSON.stringify(genuineRemote));

    // 8. MCP delivery_ai_verify rejects renamed synthetic copy with AI_SYNTHETIC_PART_IMAGE_FORBIDDEN
    const mcpRejected = await callTool('delivery_ai_verify', {
      projectPath: root,
      target: 'checklist:pin-orientation',
      verdict: 'passed',
      model: 'claude-sonnet-4-6',
      summary: 'MCP tool trying to pass with renamed virtual.png copy',
      evidences: [{ kind: 'image', ref: 'docs/real_sku_photo.png', sha256: virtualSha, summary: 'renamed virtual image' }],
      pinOrientations: [
        { ref: 'BTN1', actualPinStyle: 'rework-planned', matchesCatalog: true },
        { ref: 'LED1', actualPinStyle: 'rework-planned', matchesCatalog: true },
        { ref: 'RTC1', actualPinStyle: 'straight-down', matchesCatalog: true },
      ],
      offline: true,
    }, { env: AUTH });
    assert.equal(mcpRejected.isError, true);
    assert.equal(mcpRejected.structuredContent.error.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 9. Standalone synthetic filenames (placeholder/generated-preview/synthetic/rendered-part) & 3D target abuse blocked
    for (const badName of ['docs/placeholder-btn.png', 'docs/generated-preview.png', 'docs/synthetic_top.png', 'docs/rendered-part.png']) {
      const badSha = addPhoto(root, badName, Buffer.concat([PNG_BYTES, Buffer.from(badName)]));
      const res = await validateAiVerificationEvidence(root, {
        targetKey: 'checklist:pin-orientation',
        verdict: 'passed',
        evidences: [{ kind: 'image', ref: badName, sha256: badSha, summary: 'synthetic filename check' }],
      });
      assert.equal(res.ok, false, badName);
      assert.equal(res.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN', badName);
    }

    const misuseOn3d = await validateAiVerificationEvidence(root, {
      targetKey: 'checklist:assembleability',
      verdict: 'passed',
      evidences: [{ kind: 'image', ref: 'docs/real_sku_photo.png', sha256: virtualSha, summary: 'reusing synthetic part preview on 3D target' }],
    });
    assert.equal(misuseOn3d.ok, false);
    assert.equal(misuseOn3d.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 10. Honest verdict=failed with non-synthetic document evidence when only virtual.png exists is allowed
    const honestFail = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'failed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'part snapshot only contains synthetic virtual.png without genuine physical photos',
      '--evidence-json', JSON.stringify([{ kind: 'document', ref: '选型/uno/part.json', summary: 'snapshot lacks real SKU photos' }]),
    ]);
    assert.equal(honestFail.ok, true, JSON.stringify(honestFail.error));
    assert.equal(honestFail.data.verdict, 'failed');

    // 11. Uppercase sha256: prefix + custom visual_assets key with source:"apiyi" (JSON stringified) still blocks renamed copy
    const synthBytes = Buffer.concat([PNG_BYTES, Buffer.from('synthetic-diagram-bytes')]);
    const synthSha = createHash('sha256').update(synthBytes).digest('hex');
    addPhoto(root, 'docs/synth_renamed.png', synthBytes);
    mkdirSync(join(root, '选型/synth_part'), { recursive: true });
    writeFileSync(
      join(root, '选型/synth_part/part.json'),
      JSON.stringify({
        part_id: 'iterx-oled-test',
        visual_assets: JSON.stringify({
          preview: { source: 'apiyi', sha256: `SHA256:${synthSha.toUpperCase()}` },
        }),
      }),
    );
    const synthBlocked = await validateAiVerificationEvidence(root, {
      targetKey: 'unverified-pads',
      verdict: 'passed',
      evidences: [{ kind: 'image', ref: 'docs/synth_renamed.png', sha256: synthSha, summary: 'renamed synthetic diagram' }],
    });
    assert.equal(synthBlocked.ok, false);
    assert.equal(synthBlocked.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 12. P1-1: board/board.json embedded part_model.visual_assets.virtual (no 选型/ snapshot) must block both opaque URL & renamed copy
    const boardSynthBytes = Buffer.concat([PNG_BYTES, Buffer.from('board-embedded-synthetic-999')]);
    const boardSynthSha = createHash('sha256').update(boardSynthBytes).digest('hex');
    addPhoto(root, 'docs/board_renamed_copy.png', boardSynthBytes);
    const boardPath = join(root, 'board/board.json');
    const boardJson = JSON.parse(readFileSync(boardPath, 'utf8'));
    boardJson.components = Array.isArray(boardJson.components) ? boardJson.components : [];
    boardJson.components.push({
      ref: 'U99',
      part_model: {
        visual_assets: {
          virtual: {
            url: 'https://cdn.iterx.ai/opaque/synth-999',
            sha256: boardSynthSha,
            source: 'iterxai',
          },
        },
      },
    });
    writeFileSync(boardPath, JSON.stringify(boardJson, null, 2));

    const boardOpaqueUrlBlocked = await validateAiVerificationEvidence(root, {
      targetKey: 'web-geometry',
      verdict: 'passed',
      evidences: [{ kind: 'image', ref: 'https://cdn.iterx.ai/opaque/synth-999', summary: 'board embedded opaque synthetic url' }],
    });
    assert.equal(boardOpaqueUrlBlocked.ok, false);
    assert.equal(boardOpaqueUrlBlocked.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    const boardRenamedBlocked = await validateAiVerificationEvidence(root, {
      targetKey: 'unverified-pads',
      verdict: 'passed',
      evidences: [{ kind: 'image', ref: 'docs/board_renamed_copy.png', sha256: boardSynthSha, summary: 'renamed copy of board synthetic sha' }],
    });
    assert.equal(boardRenamedBlocked.ok, false);
    assert.equal(boardRenamedBlocked.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');

    // 13. P1-2: Nested urls array / sub-objects inside visual_assets.virtual must be recursively blacklisted
    mkdirSync(join(root, '选型/nested_synth'), { recursive: true });
    writeFileSync(
      join(root, '选型/nested_synth/part.json'),
      JSON.stringify({
        part_id: 'nested-synth-part',
        visual_assets: {
          virtual: {
            source: 'apiyi',
            urls: ['https://cdn.iterx.ai/opaque/nested-synth-1'],
            variants: { preview: { href: 'https://cdn.iterx.ai/opaque/nested-synth-2' } },
          },
        },
      }),
    );
    for (const nestedUrl of ['https://cdn.iterx.ai/opaque/nested-synth-1', 'https://cdn.iterx.ai/opaque/nested-synth-2']) {
      const nestedBlocked = await validateAiVerificationEvidence(root, {
        targetKey: 'web-geometry',
        verdict: 'passed',
        evidences: [{ kind: 'image', ref: nestedUrl, summary: 'nested synthetic url bypass attempt' }],
      });
      assert.equal(nestedBlocked.ok, false, nestedUrl);
      assert.equal(nestedBlocked.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN', nestedUrl);
    }

    // 14. P1-3: Genuine SKU image inside images[] with source:"iterxai" must NOT be falsely blocked, while visual_assets.virtual with source:"iterxai" stays blocked
    const realIterxBytes = Buffer.concat([PNG_BYTES, Buffer.from('real-iterx-sku-front-photo')]);
    const realIterxSha = addPhoto(root, '选型/iterx_real_sku/sku_images/img_01.png', realIterxBytes);
    const virtualIterxBytes = Buffer.concat([PNG_BYTES, Buffer.from('virtual-iterx-render')]);
    const virtualIterxSha = createHash('sha256').update(virtualIterxBytes).digest('hex');
    addPhoto(root, 'docs/iterx_virtual_copy.png', virtualIterxBytes);
    writeFileSync(
      join(root, '选型/iterx_real_sku/sku.json'),
      JSON.stringify({
        sku_id: 'sku-iterx-real',
        images: [
          {
            path: 'sku_images/img_01.png',
            url: 'https://cdn.iterx.ai/sku/real_front.png',
            sha256: realIterxSha,
            source: 'iterxai',
          },
        ],
        visual_assets: {
          virtual: {
            sha256: virtualIterxSha,
            source: 'iterxai',
          },
        },
      }),
    );
    const realIterxLocalOk = await validateAiVerificationEvidence(root, {
      targetKey: 'checklist:pin-orientation',
      verdict: 'passed',
      evidences: [{ kind: 'image', ref: '选型/iterx_real_sku/sku_images/img_01.png', sha256: realIterxSha, summary: 'real sku front photo tagged source:iterxai' }],
    });
    assert.equal(realIterxLocalOk.ok, true, JSON.stringify(realIterxLocalOk));

    const realIterxUrlOk = await validateAiVerificationEvidence(root, {
      targetKey: 'web-geometry',
      verdict: 'passed',
      evidences: [{ kind: 'image', ref: 'https://cdn.iterx.ai/sku/real_front.png', summary: 'real sku url tagged source:iterxai' }],
    });
    assert.equal(realIterxUrlOk.ok, true, JSON.stringify(realIterxUrlOk));

    const virtualIterxBlocked = await validateAiVerificationEvidence(root, {
      targetKey: 'checklist:pin-orientation',
      verdict: 'passed',
      evidences: [{ kind: 'image', ref: 'docs/iterx_virtual_copy.png', sha256: virtualIterxSha, summary: 'virtual under visual_assets with source:iterxai' }],
    });
    assert.equal(virtualIterxBlocked.ok, false);
    assert.equal(virtualIterxBlocked.code, 'AI_SYNTHETIC_PART_IMAGE_FORBIDDEN');
  } finally {
    cleanDir(root);
  }
});
