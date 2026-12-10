/**
 * [INPUT]: 依赖 node:test、src/commands/deliver.mjs、src/project/delivery-offline.mjs、src/project/delivery-board-offline.mjs 与 helpers/delivery-project.mjs。
 * [OUTPUT]: PR-L1（CLI-ACC-07）TDD 回归：禁止未传 --offline 静默降级离线、--offline 显式标 offlineOnly 且不可授权最终交付、
 *           选型快照 JSON 字符串规范化等价与损坏快照 fail-closed、离线板尺寸 dimensionErrors 与 superseded 封装不可绕过。
 * [POS]: test 的 Wave 1 P0 验收门禁加固回归套件（PR-L1）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as runDeliver } from '../src/commands/deliver.mjs';
import { evaluateDeliveryChecklistOffline, inspectBoardConfirmationsOffline } from '../src/project/delivery-offline.mjs';
import { AUTH, createProject, deliver, writeJson } from './helpers/delivery-project.mjs';

function cleanDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test('PR-L1: deliver without --offline fails with EXIT.ENV (3) RUNTIME_UNAVAILABLE instead of silently falling back to offline', async () => {
  const root = createProject();
  try {
    const noHostEnv = {
      ...AUTH,
      ITERX_NO_BRIDGE: '1',
      ITERX_RUNTIME_DIR: join(root, 'missing-runtime-dir'),
      ITERX_NO_AUTO_RUNTIME: '1',
    };
    for (const argv of [
      ['check', '--json'],
      ['ai-prepare', '--target', 'checklist:pin-orientation', '--json'],
      ['confirm', '--item', 'assembleability', '--note', 'verified assembly sequence', '--json'],
      ['ai-verify', '--target', 'checklist:assembleability', '--verdict', 'passed', '--model', 'test-model', '--summary', 'inspected assembly render', '--evidence', 'image:docs/shot.png:assembly view', '--json'],
      ['reset', '--target', 'checklist:assembleability', '--json'],
    ]) {
      // Ensure fake image exists for ai-verify so host check is reached cleanly
      mkdirSync(join(root, 'docs'), { recursive: true });
      writeFileSync(join(root, 'docs/shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));
      const res = await runDeliver({ cwd: root, argv, env: noHostEnv, json: true, flags: {}, io: {} });
      assert.equal(res.ok, false, `${argv[0]} must fail when host unavailable`);
      assert.equal(res.exitCode, 3, `${argv[0]} must exit 3 (EXIT.ENV), got ${res.exitCode}: ${JSON.stringify(res.error)}`);
      assert.equal(res.error.code, 'RUNTIME_UNAVAILABLE', `${argv[0]} must report RUNTIME_UNAVAILABLE`);
      assert.match(res.error.fix, /--offline/);
      assert.notEqual(res.data?.via, 'local-offline');
    }
  } finally {
    cleanDir(root);
  }
});

test('PR-L1: explicit --offline marks offlineOnly: true and finalDeliveryAuthorized: false even when local items pass', async () => {
  const root = createProject();
  try {
    const initial = await deliver(root, ['check']);
    assert.equal(initial.data.offlineOnly, true);
    assert.equal(initial.data.finalDeliveryAuthorized, false);

    for (const item of initial.data.report.items) {
      if (item.status === 'passed') continue;
      const extraPins = item.id === 'pin-orientation'
        ? ['--pin', 'BTN1=rework-planned', '--pin', 'LED1=rework-planned', '--pin', 'RTC1=straight-down']
        : [];
      const res = await deliver(root, [
        'confirm',
        '--item', item.id,
        '--fingerprint', initial.data.deliveryFingerprint,
        '--note', `offline confirm ${item.id}`,
        ...extraPins,
      ]);
      assert.equal(res.ok, true, `${item.id}: ${JSON.stringify(res.error)}`);
      assert.equal(res.data.offlineOnly, true);
    }

    const after = await deliver(root, ['check']);
    assert.equal(after.ok, true);
    assert.equal(after.data.offlineOnly, true);
    assert.equal(after.data.finalDeliveryAuthorized, false);
    assert.ok(
      after.warnings.some((w) => w.code === 'OFFLINE_DELIVERY_NON_AUTHORITATIVE'),
      `expected OFFLINE_DELIVERY_NON_AUTHORITATIVE warning, got ${JSON.stringify(after.warnings)}`,
    );
  } finally {
    cleanDir(root);
  }
});

test('PR-L1: readCatalogSnapshotsLocal normalizes JSON-string pin_groups/purchase_urls identically to parsed objects and fails closed on corrupt snapshots', async () => {
  const parsedRoot = createProject();
  const stringifiedRoot = createProject();
  try {
    // Convert pin_groups and purchase_urls in stringifiedRoot to Raw JSON strings (catalog SQLite raw format)
    for (const rel of [
      '选型/three-pin-high-level-momentary-button/skus/yx-92892.json',
      '选型/rgb-common-cathode-fourpin-LED-module/skus/yx-92874.json',
      '选型/ds3231-rtc/skus/yx-55834.json',
    ]) {
      const full = join(stringifiedRoot, rel);
      const data = JSON.parse(readFileSync(full, 'utf8'));
      data.pin_groups = JSON.stringify(data.pin_groups);
      data.purchase_urls = JSON.stringify(['https://shop.example.com/sku/' + data.sku_id]);
      writeFileSync(full, JSON.stringify(data, null, 2));

      const parsedFull = join(parsedRoot, rel);
      const parsedData = JSON.parse(readFileSync(parsedFull, 'utf8'));
      parsedData.purchase_urls = ['https://shop.example.com/sku/' + parsedData.sku_id];
      writeFileSync(parsedFull, JSON.stringify(parsedData, null, 2));
    }

    const repParsed = await evaluateDeliveryChecklistOffline(parsedRoot);
    const repStringified = await evaluateDeliveryChecklistOffline(stringifiedRoot);
    assert.deepEqual(repStringified.pinOrientationAudit, repParsed.pinOrientationAudit);
    assert.equal(repStringified.deliveryFingerprint, repParsed.deliveryFingerprint);

    // Corrupt snapshot must fail closed (cannot be silently ignored)
    mkdirSync(join(stringifiedRoot, '选型/corrupt-part'), { recursive: true });
    writeFileSync(join(stringifiedRoot, '选型/corrupt-part/part.json'), '{not-valid-json');
    const repCorrupt = await evaluateDeliveryChecklistOffline(stringifiedRoot);
    assert.equal(repCorrupt.ready, false);
    const pinItem = repCorrupt.items.find((i) => i.id === 'pin-orientation');
    assert.equal(pinItem.status, 'failed');
    assert.equal(pinItem.canConfirm, false);
    assert.ok(pinItem.findings.some((f) => f.code === 'CATALOG_SNAPSHOT_CORRUPT'));
  } finally {
    cleanDir(parsedRoot);
    cleanDir(stringifiedRoot);
  }
});

test('PR-L1: offline evaluation enforces validateBoardDimensions (dimensionErrors) and blocks board-manufacturing', async () => {
  const root = createProject();
  try {
    const board = JSON.parse(readFileSync(join(root, 'board/board.json'), 'utf8'));
    // Put BTN1 overhanging past board left edge (x=2 with half-width 5 -> minX=-3 < 0.5)
    board.components[0].placement.x = 2;
    writeJson(root, 'board/board.json', board);

    const report = await evaluateDeliveryChecklistOffline(root);
    const boardItem = report.items.find((i) => i.id === 'board-manufacturing');
    assert.equal(boardItem.status, 'failed');
    assert.equal(boardItem.canConfirm, false);
    assert.ok(
      boardItem.findings.some((f) => /DIM|DIMENSION/i.test(f.code) || /尺寸|dimension/i.test(f.message)),
      `expected dimension error finding, got ${JSON.stringify(boardItem.findings)}`,
    );
  } finally {
    cleanDir(root);
  }
});

test('PR-L1: offline evaluation hard-blocks superseded footprints even when unverified-pad-acceptance exists', async () => {
  const root = createProject();
  try {
    const board = JSON.parse(readFileSync(join(root, 'board/board.json'), 'utf8'));
    // Real desktop superseded case: builtin-profile with outdated version 1.2.0 (current is 1.3.0)
    board.components[0].manufacturing = {
      state: 'resolved',
      source: 'builtin-profile',
      profileId: 'arduino-nano-v3-module-2x15-p2.54',
      profileVersion: '1.2.0',
    };
    writeJson(root, 'board/board.json', board);

    const report = await evaluateDeliveryChecklistOffline(root);
    const boardItem = report.items.find((i) => i.id === 'board-manufacturing');
    assert.equal(boardItem.status, 'failed');
    assert.equal(boardItem.canConfirm, false);
    assert.ok(
      boardItem.findings.some((f) => f.code === 'BOARD_UNVERIFIED_PADS' || /SUPERSEDED/i.test(f.code)),
      `expected BOARD_UNVERIFIED_PADS finding, got ${JSON.stringify(boardItem.findings)}`,
    );

    const confirms = await inspectBoardConfirmationsOffline(root);
    assert.ok(confirms['unverified-pads'].supersededRefs.includes('BTN1'));
    assert.equal(confirms['unverified-pads'].required, true);
    assert.equal(confirms['unverified-pads'].accepted, false);
  } finally {
    cleanDir(root);
  }
});

test('PR-L1+C1: missing simulation receipt hard-blocks physical-simulation and cannot be bypassed via human confirm', async () => {
  const root = createProject({ withSimulationVerified: false });
  try {
    const initial = await deliver(root, ['check']);
    const simItem = initial.data.report.items.find((i) => i.id === 'physical-simulation');
    assert.equal(simItem.canConfirm, false);
    const attempt = await deliver(root, [
      'confirm',
      '--item', 'physical-simulation',
      '--fingerprint', initial.data.deliveryFingerprint,
      '--note', 'attempt to bypass missing simulation receipt',
    ]);
    assert.equal(attempt.ok, false);
    assert.equal(attempt.exitCode, 4);
    assert.equal(attempt.error.code, 'DELIVERY_ITEM_NOT_CONFIRMABLE');
  } finally {
    cleanDir(root);
  }
});
