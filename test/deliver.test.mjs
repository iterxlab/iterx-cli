/**
 * [INPUT]: 依赖离线交付工程夹具、CLI、MCP 和元件快照读取。
 * [OUTPUT]: 验证最终交付清单硬失败、人工确认、固件证据新鲜度和 MCP 只读检查。
 * [POS]: 交付基础门禁回归，与 deliver-dual-track.test.mjs 共用工程夹具。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { readProjectComponentSnapshots } from '../src/project/catalog-snapshots.mjs';
import { AUTH, createProject, deliver, writeFirmwareVerificationEvidence, writeJson } from './helpers/delivery-project.mjs';

test('deliver check detects 90-deg bent pins, blocks until all 7 pass, and invalidates on design change', async () => {
  const root = createProject();
  const initial = await deliver(root, ['check']);
  assert.equal(initial.ok, false);
  assert.equal(initial.exitCode, 4);
  assert.equal(initial.error.code, 'DELIVERY_GATE_BLOCKED');

  const audit = initial.data.report.pinOrientationAudit;
  assert.equal(audit.find((e) => e.ref === 'BTN1')?.riskLevel, 'high');
  assert.equal(audit.find((e) => e.ref === 'LED1')?.riskLevel, 'high');
  assert.equal(audit.find((e) => e.ref === 'RTC1')?.riskLevel, 'medium');

  // 完全省略 --pin 必须被拒（禁止绕过逐模块排针确认）
  const omittedPins = await deliver(root, [
    'confirm',
    '--item', 'pin-orientation',
    '--note', '试图完全不传 --pin 蒙混过关',
  ]);
  assert.equal(omittedPins.ok, false);
  assert.equal(omittedPins.exitCode, 4);
  assert.equal(omittedPins.error.code, 'DELIVERY_PIN_ORIENTATION_INCOMPLETE');

  // 重复 --pin 必须报用法错误
  const dupPins = await deliver(root, [
    'confirm',
    '--item', 'pin-orientation',
    '--pin', 'BTN1=rework-planned',
    '--pin', 'BTN1=straight-down',
    '--note', '重复提交 BTN1',
  ]);
  assert.equal(dupPins.ok, false);
  assert.equal(dupPins.exitCode, 2);

  // 缺模块的 --pin 必须被拒
  const badPins = await deliver(root, [
    'confirm',
    '--item', 'pin-orientation',
    '--pin', 'BTN1=rework-planned',
    '--note', '只写了 BTN1 漏了 LED1 和 RTC1',
  ]);
  assert.equal(badPins.ok, false);
  assert.equal(badPins.error.code, 'DELIVERY_PIN_ORIENTATION_INCOMPLETE');

  // 逐项合法确认
  for (const item of initial.data.report.items) {
    if (item.status === 'passed') continue;
    const extraPins = item.id === 'pin-orientation'
      ? ['--pin', 'BTN1=rework-planned', '--pin', 'LED1=rework-planned', '--pin', 'RTC1=straight-down']
      : [];
    const res = await deliver(root, [
      'confirm',
      '--item', item.id,
      '--fingerprint', initial.data.deliveryFingerprint,
      '--note', `已逐一核对 ${item.id} 实物与工艺要求`,
      ...extraPins,
    ]);
    assert.equal(res.ok, true, `${item.id}: ${JSON.stringify(res.error)}`);
  }

  // 全部通过后 exit 0 放行
  const ready = await deliver(root, ['check']);
  assert.equal(ready.ok, true, JSON.stringify(ready.error));
  assert.equal(ready.data.ready, true);
  assert.equal(ready.data.report.summary.passed, 7);

  // 确认文件落盘在 design/delivery-checklist.json
  const saved = JSON.parse(readFileSync(join(root, 'design/delivery-checklist.json'), 'utf8'));
  assert.equal(saved.deliveryFingerprint, initial.data.deliveryFingerprint);

  // 修改设计后历史确认自动失效并重阻断
  const sel = JSON.parse(readFileSync(join(root, 'docs/01-selection.json'), 'utf8'));
  sel.items[2].sku_id = 'yx-changed';
  writeJson(root, 'docs/01-selection.json', sel);

  const afterEdit = await deliver(root, ['check']);
  assert.equal(afterEdit.ok, false);
  assert.equal(afterEdit.exitCode, 4);
  assert.ok(afterEdit.data.report.staleConfirmationIds.length > 0);

  // reset 清理
  const reset = await deliver(root, ['reset']);
  assert.equal(reset.ok, true);
  assert.equal(reset.data.report.staleConfirmationIds.length, 0);
});

test('deliver confirm refuses to bypass hard failures (DRC errors and missing pin connections)', async () => {
  const root = createProject({ drcError: true, emptyMounting: true });
  const check = await deliver(root, ['check']);
  assert.equal(check.ok, false);
  assert.equal(check.exitCode, 4);
  assert.equal(check.error.code, 'DELIVERY_GATE_FAILED');
  assert.equal(check.error.details.mode, 'offline');
  assert.equal(check.error.details.via, 'local-offline');
  assert.equal(check.data.mode, 'offline');

  const tryBoard = await deliver(root, [
    'confirm',
    '--item', 'board-manufacturing',
    '--note', '试图强制确认绕过 DRC 错误',
  ]);
  assert.equal(tryBoard.ok, false);
  assert.equal(tryBoard.exitCode, 4);
  assert.equal(tryBoard.error.code, 'DELIVERY_ITEM_HARD_FAILED');

  const tryPins = await deliver(root, [
    'confirm',
    '--item', 'pin-connections',
    '--note', '试图强制确认绕过插针连接缺失',
  ]);
  assert.equal(tryPins.ok, false);
  assert.equal(tryPins.exitCode, 4);
  assert.equal(tryPins.error.code, 'DELIVERY_ITEM_HARD_FAILED');
});

test('MCP delivery_check invokes `iterx deliver check` read-only and preserves exit-4 error envelope', async () => {
  const root = createProject();
  const res = await callTool('delivery_check', { projectPath: root, offline: true }, { env: AUTH });
  assert.equal(res.isError, true);
  assert.equal(res.structuredContent.error.code, 'DELIVERY_GATE_BLOCKED');
  assert.equal(res.structuredContent.data.report.pinOrientationAudit.length, 3);
});

test('offline deliver check fails closed on missing firmware verification and corrupt assembly.json', async () => {
  const root = createProject({ withFirmwareVerified: false });
  mkdirSync(join(root, 'design/structure'), { recursive: true });
  writeFileSync(join(root, 'design/structure/assembly.json'), '{broken');

  const check = await deliver(root, ['check']);
  assert.equal(check.ok, false);
  assert.equal(check.exitCode, 4);

  const boardItem = check.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(boardItem.status, 'blocked');
  assert.equal(boardItem.canConfirm, false);
  assert.ok(boardItem.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_MISSING'));

  const modelItem = check.data.report.items.find((i) => i.id === 'model-structure');
  assert.equal(modelItem.status, 'failed');
  assert.equal(modelItem.canConfirm, false);
  assert.ok(modelItem.findings.some((f) => f.code === 'ASSEMBLY_ARTIFACT_CORRUPT'));
  assert.equal(check.error.code, 'DELIVERY_GATE_FAILED');
  assert.equal(check.error.details.mode, 'offline');
});

test('offline deliver check fails closed on stale firmware evidence, missing hash evidence, constraint drift (DRC invalidated), and corrupt constraints', async () => {
  // 1. 固件验证后源码或选型变更 → 必须检出 FIRMWARE_VERIFICATION_STALE 且不可确认绕过
  const staleRoot = createProject();
  writeFileSync(join(staleRoot, 'src/main.ino'), 'void setup(){ Serial.begin(115200); }\nvoid loop(){}\n');
  const staleCheck = await deliver(staleRoot, ['check']);
  assert.equal(staleCheck.ok, false);
  assert.equal(staleCheck.exitCode, 4);
  assert.equal(staleCheck.error.details.mode, 'offline');
  const staleBoard = staleCheck.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(staleBoard.status, 'blocked');
  assert.equal(staleBoard.canConfirm, false);
  assert.ok(staleBoard.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_STALE'));

  // 2. 固件验证报告缺少文件哈希证据 → 离线无法证明新鲜度，必须 fail-closed 受阻
  const unprovableRoot = createProject({ withFirmwareVerified: false });
  writeFirmwareVerificationEvidence(unprovableRoot, { includeEvidenceFiles: false });
  const unprovableCheck = await deliver(unprovableRoot, ['check']);
  const unprovableBoard = unprovableCheck.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(unprovableBoard.status, 'blocked');
  assert.equal(unprovableBoard.canConfirm, false);
  assert.ok(unprovableBoard.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_FRESHNESS_UNVERIFIED'));

  // 3. design/constraints.json 修改板图相关约束（如 boardOutline）→ 旧 board.drcResult 失效，必须报 BOARD_DRC_NOT_RUN
  const driftRoot = createProject();
  writeJson(driftRoot, 'design/constraints.json', {
    version: 2,
    boardOutline: { shape: 'rect', width: 70, height: 50, cornerRadius: 2, cutouts: [] },
  });
  const driftCheck = await deliver(driftRoot, ['check']);
  const driftBoard = driftCheck.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(driftBoard.status, 'blocked');
  assert.equal(driftBoard.canConfirm, false);
  assert.ok(driftBoard.findings.some((f) => f.code === 'BOARD_DRC_NOT_RUN'));

  // 4. design/constraints.json 损坏 → 硬失败 board-manufacturing 且错误详情明确标出 offline
  const corruptRoot = createProject();
  writeFileSync(join(corruptRoot, 'design/constraints.json'), '{broken constraints');
  const corruptCheck = await deliver(corruptRoot, ['check']);
  assert.equal(corruptCheck.ok, false);
  assert.equal(corruptCheck.error.code, 'DELIVERY_GATE_FAILED');
  assert.equal(corruptCheck.error.details.mode, 'offline');
  const corruptBoard = corruptCheck.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(corruptBoard.status, 'failed');
  assert.equal(corruptBoard.canConfirm, false);
  assert.ok(corruptBoard.findings.some((f) => f.code === 'BOARD_ARTIFACT_CORRUPT'));

  // 5. 未核实名义焊盘且无 board/unverified-pad-acceptance.json → 离线也必须硬失败 BOARD_UNVERIFIED_PADS
  const nominalRoot = createProject();
  const nominalBoardJson = JSON.parse(readFileSync(join(nominalRoot, 'board/board.json'), 'utf8'));
  delete nominalBoardJson.components[0].geometry;
  delete nominalBoardJson.components[0].manufacturing;
  writeJson(nominalRoot, 'board/board.json', nominalBoardJson);
  const nominalCheck = await deliver(nominalRoot, ['check']);
  const nominalBoard = nominalCheck.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(nominalBoard.status, 'failed');
  assert.equal(nominalBoard.canConfirm, false);
  assert.ok(nominalBoard.findings.some((f) => f.code === 'BOARD_UNVERIFIED_PADS'));

  // 6. 仅修改 选型/ 采用快照（不改 docs/01-selection.json）→ 必须检出 FIRMWARE_VERIFICATION_STALE
  const catalogDriftRoot = createProject({ withFirmwareVerified: false });
  const snaps = await readProjectComponentSnapshots(catalogDriftRoot);
  const beforeCatalogDigest = createHash('sha256')
    .update(JSON.stringify([...snaps].sort((a, b) => a.path.localeCompare(b.path, 'en-US'))))
    .digest('hex');
  writeFirmwareVerificationEvidence(catalogDriftRoot, { catalogDigest: beforeCatalogDigest });
  const freshCheck = await deliver(catalogDriftRoot, ['check']);
  assert.equal(freshCheck.data.report.items.find((i) => i.id === 'board-manufacturing').status, 'passed');
  // 改动 选型/ 下的快照
  const snapPath = join(catalogDriftRoot, '选型/ds3231-rtc/skus/yx-55834.json');
  const snapData = JSON.parse(readFileSync(snapPath, 'utf8'));
  snapData.source_note = '修改了快照内容但未动 docs/01-selection.json';
  writeFileSync(snapPath, JSON.stringify(snapData, null, 2));
  const afterSnapEdit = await deliver(catalogDriftRoot, ['check']);
  const afterSnapBoard = afterSnapEdit.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(afterSnapBoard.status, 'blocked');
  assert.equal(afterSnapBoard.canConfirm, false);
  assert.ok(afterSnapBoard.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_STALE'));

  // 7. firmware.json 缺少 input_digest（null）→ 必须 fail-closed 报 FIRMWARE_VERIFICATION_FRESHNESS_UNVERIFIED
  const nullDigestRoot = createProject({ withFirmwareVerified: false });
  writeFirmwareVerificationEvidence(nullDigestRoot, { inputDigest: null });
  const nullDigestCheck = await deliver(nullDigestRoot, ['check']);
  const nullDigestBoard = nullDigestCheck.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(nullDigestBoard.status, 'blocked');
  assert.equal(nullDigestBoard.canConfirm, false);
  assert.ok(nullDigestBoard.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_FRESHNESS_UNVERIFIED'));

  // 8. jlc-workflow.json 标 ok=false（即便无 blockers 列表）→ 必须硬失败 BOARD_JLC_PREFLIGHT_BLOCKED
  const jlcFailRoot = createProject();
  writeJson(jlcFailRoot, 'jlc-workflow.json', { ok: false });
  const jlcFailCheck = await deliver(jlcFailRoot, ['check']);
  const jlcFailBoard = jlcFailCheck.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(jlcFailBoard.status, 'failed');
  assert.equal(jlcFailBoard.canConfirm, false);
  assert.ok(jlcFailBoard.findings.some((f) => f.code === 'BOARD_JLC_PREFLIGHT_BLOCKED'));
});
