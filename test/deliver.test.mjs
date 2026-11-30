/**
 * [INPUT]: 依赖 node:test、src/commands/deliver.mjs、src/mcp/tools.mjs、临时项目目录与 helpers/auth.mjs。
 * [OUTPUT]: 验证 `iterx deliver check|confirm|reset` 的 7 项强阻断清单：真实 SKU 90° 弯针/未标明排针检出、硬失败禁止 confirm 绕过、全项确认后 exit 0 放行、设计变更后指纹失效自动重阻断、重置以及 MCP 只读 delivery_check 映射。
 * [POS]: test 的最终交付前强阻断确认层端到端 CLI 回归。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stopRuntime } from '../src/bridge/runtime.mjs';
import { main } from '../src/cli.mjs';
import { run } from '../src/commands/deliver.mjs';
import { DELIVERY_CHECKLIST_ITEM_IDS } from '../src/generated/cli-core.generated.js';
import { callTool } from '../src/mcp/tools.mjs';
import { readProjectComponentSnapshots } from '../src/project/catalog-snapshots.mjs';
import { gateEnv, loggedIn } from './helpers/auth.mjs';
import { makeFakeRuntime } from './helpers/fake-runtime.mjs';

const AUTH = loggedIn({ ...process.env, ITERX_HOME: '' });
const rmRetry = (d) => rm(d, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });

function writeJson(root, rel, value) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, JSON.stringify(value, null, 2));
}

function sha256File(root, rel) {
  return createHash('sha256').update(readFileSync(join(root, rel))).digest('hex');
}

function writeFirmwareVerificationEvidence(
  root,
  { includeEvidenceFiles = true, inputDigest = 'sha256:test-firmware-digest', catalogDigest = null } = {},
) {
  const trackedPaths = ['docs/01-selection.json', 'src/main.ino', 'iterx.json'];
  writeJson(root, '.iterx/verification/firmware.json', {
    schema_version: 2,
    target: 'firmware',
    verdict: 'passed',
    verdict_message: 'firmware compiled cleanly',
    input_digest: inputDigest,
    checks: includeEvidenceFiles
      ? [
          {
            check: 'consistency',
            status: 'passed',
            evidence: {
              files: trackedPaths.map((path) => ({
                path,
                present: true,
                bytes: readFileSync(join(root, path)).length,
                sha256: sha256File(root, path),
              })),
              ...(catalogDigest
                ? {
                    checks: [
                      {
                        id: 'selection_manifest_firmware',
                        status: 'passed',
                        details: { catalog_revision: { revision: 0, etag: `${catalogDigest}:`, isSyncing: false } },
                      },
                    ],
                  }
                : {}),
            },
          },
        ]
      : [],
    unverifiable: [],
  });
}

function resolvedComponent(ref, model, kind, x, partId, skuId, partPinId) {
  return {
    ref,
    model,
    kind,
    placement: { origin: 'center', x, y: 20, z: 1, rotation: 0 },
    pads: [{ id: '1', x: 0, y: 0, shape: 'circle', size: [1.8, 1.8], drill: 1.0, plated: true, functions: [], partPinId }],
    geometry: {
      source: 'catalog',
      bodyBounds: { minX: -5, maxX: 5, minY: -5, maxY: 5 },
      coordinateBasis: { mirrorAxisX: 0 },
    },
    catalog: {
      partId,
      skuId,
      footprint: { size_mm: { w: 10, h: 10 } },
    },
    manufacturing: {
      state: 'resolved',
      source: 'catalog-footprint',
      profileId: skuId,
      profileVersion: '3.0.0',
    },
  };
}

function createProject({ drcError = false, emptyMounting = false, withFirmwareVerified = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'iterx-deliver-'));
  writeJson(root, 'iterx.json', {
    id: '11111111-2222-4333-8444-555555555555',
    name: 'xuanji-compass',
    version: '1.0.0',
  });
  writeJson(root, 'docs/01-selection.json', {
    items: [
      {
        source: 'catalog',
        id: 'three-pin-high-level-momentary-button',
        sku_id: 'yx-92892',
        instance_id: 'BTN1',
        qty: 1,
        notes: '三针轻触按键（yx-92892，出厂为 90° 弯针，装板前换朝下直排针）',
      },
      {
        source: 'catalog',
        id: 'rgb-common-cathode-fourpin-LED-module',
        sku_id: 'yx-92874',
        instance_id: 'LED1',
        qty: 1,
        notes: 'RGB LED 模块（yx-92874，出厂 90° 弯针）',
      },
      {
        source: 'catalog',
        id: 'ds3231-rtc',
        sku_id: 'yx-55834',
        instance_id: 'RTC1',
        qty: 1,
        notes: 'DS3231 时钟模块',
      },
    ],
  });
  writeJson(root, '选型/three-pin-high-level-momentary-button/skus/yx-92892.json', {
    id: 'yx-92892',
    slug: 'yx-92892',
    part_id: 'three-pin-high-level-momentary-button',
    sku_id: 'yx-92892',
    display_name: '三针高电平轻触按键板',
    source_note: '本板已装轻触开关、103电阻与三位弯排针',
    pin_groups: [{ id: 'main', pitch_mm: 2.54, pinout: [{ index: 1, name: 'GND', part_pin_id: 'gnd' }] }],
  });
  writeJson(root, '选型/rgb-common-cathode-fourpin-LED-module/skus/yx-92874.json', {
    id: 'yx-92874',
    slug: 'yx-92874',
    part_id: 'rgb-common-cathode-fourpin-LED-module',
    sku_id: 'yx-92874',
    display_name: '四针共阴 RGB 模块',
    source_note: '出厂预焊 90° 弯排针',
    pin_groups: [{ id: 'main', pitch_mm: 2.54, pinout: [{ index: 1, name: 'GND', part_pin_id: 'gnd' }] }],
  });
  writeJson(root, '选型/ds3231-rtc/skus/yx-55834.json', {
    id: 'yx-55834',
    slug: 'yx-55834',
    part_id: 'ds3231-rtc',
    sku_id: 'yx-55834',
    display_name: 'DS3231 时钟模块',
    source_note: '四针 I2C 时钟，未标明排针方向',
    pin_groups: [{ id: 'main', pitch_mm: 2.54, pinout: [{ index: 1, name: 'GND', part_pin_id: 'GND' }] }],
  });
  writeJson(root, 'board/netlist.json', {
    version: '1.0.0',
    components: [
      { ref: 'BTN1', model: 'HW-483', kind: 'button' },
      { ref: 'LED1', model: 'RGB', kind: 'actuator' },
      { ref: 'RTC1', model: 'DS3231', kind: 'sensor' },
    ],
    nets: [{ id: 'n1', name: 'GND', kind: 'ground', pins: ['BTN1.1', 'LED1.1', 'RTC1.1'] }],
  });
  writeJson(root, 'board/board.json', {
    version: '1.0.0',
    meta: { units: 'mm', angleUnit: 'deg', origin: 'bottom-left' },
    outline: { shape: 'rect', width: 60, height: 40, cornerRadius: 0, cutouts: [] },
    layers: ['top', 'bottom'],
    designRules: { traceWidth: 0.25, clearance: 0.2, viaDiameter: 0.6, viaDrill: 0.3 },
    components: [
      resolvedComponent('BTN1', 'HW-483', 'button', 15, 'three-pin-high-level-momentary-button', 'yx-92892', 'gnd'),
      resolvedComponent('LED1', 'RGB', 'actuator', 30, 'rgb-common-cathode-fourpin-LED-module', 'yx-92874', 'gnd'),
      resolvedComponent('RTC1', 'DS3231', 'sensor', 45, 'ds3231-rtc', 'yx-55834', 'GND'),
    ],
    nets: [{ id: 'n1', name: 'GND', kind: 'ground', pins: ['BTN1.1', 'LED1.1', 'RTC1.1'] }],
    traces: [],
    vias: [],
    drills: [],
    drcResult: {
      ok: !drcError,
      issues: drcError
        ? [{ code: 'CLEARANCE_VIOLATION', severity: 'error', domain: 'DRC', message: 'pad clearance < 0.2mm' }]
        : [],
    },
  });
  writeJson(root, 'design/mounting.json', {
    schemaVersion: 1,
    mates: [],
    fasteners: [],
    harnesses: [],
    installations: emptyMounting
      ? []
      : [
          { instanceRef: 'BTN1', method: 'direct-solder', evidenceRefs: [] },
          { instanceRef: 'LED1', method: 'direct-solder', evidenceRefs: [] },
          { instanceRef: 'RTC1', method: 'direct-solder', evidenceRefs: [] },
        ],
  });
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/main.ino'), 'void setup(){}\nvoid loop(){}\n');
  if (withFirmwareVerified) {
    writeFirmwareVerificationEvidence(root);
  }
  return root;
}

const deliver = (cwd, argv) => run({ cwd, argv: [...argv, '--offline', '--json'], env: AUTH });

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

function sampleOnlineReport(ready) {
  return {
    schemaVersion: 1,
    ready,
    verdict: ready ? 'ready' : 'blocked',
    deliveryFingerprint: 'fnv1a64:0123456789abcdef',
    staleConfirmationIds: [],
    summary: {
      total: DELIVERY_CHECKLIST_ITEM_IDS.length,
      passed: ready ? DELIVERY_CHECKLIST_ITEM_IDS.length : DELIVERY_CHECKLIST_ITEM_IDS.length - 1,
      failed: 0,
      blocked: 0,
      needsConfirmation: ready ? 0 : 1,
    },
    pinOrientationAudit: [],
    items: DELIVERY_CHECKLIST_ITEM_IDS.map((id) => ({
      id,
      title: id,
      status: !ready && id === 'assembleability' ? 'needs_confirmation' : 'passed',
      canConfirm: !ready && id === 'assembleability',
      confirmed: ready && id === 'assembleability',
      staleConfirmation: false,
      summary: ready ? 'all passed' : 'pending confirmation',
      findings: [],
      requiredAction: ready ? 'done' : 'confirm assembleability',
    })),
  };
}

test('online deliver check / confirm / reset roundtrip via workspace IPC and surface host errors without silent offline fallback', async () => {
  const rt = await makeFakeRuntime({ version: '9.9.9' });
  const home = mkdtempSync(join(tmpdir(), 'iterx-deliver-online-home-'));
  const project = realpathSync(createProject());
  const env = { ITERX_HOME: home, ITERX_RUNTIME_DIR: rt.dir, ITERX_NO_BRIDGE: '1' };

  async function runCli(argv) {
    let out = '';
    const io = { stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } };
    const args = ['--cwd', project, ...argv];
    const code = await main(args, io, gateEnv(args, env));
    return { code, json: JSON.parse(out.trim().split('\n').pop()) };
  }

  try {
    const blockedReport = sampleOnlineReport(false);
    const readyReport = sampleOnlineReport(true);

    rt.scriptIpc(home, {
      'project:open': { value: { status: 'opened', path: project } },
      'project:inspect-delivery-checklist': { value: blockedReport },
      'project:confirm-delivery-checklist': { value: { ok: true, report: readyReport } },
      'project:reset-delivery-checklist': { value: { ok: true, report: blockedReport } },
    });

    const checkRes = await runCli(['deliver', 'check', '--json']);
    assert.equal(checkRes.code, 4);
    assert.equal(checkRes.json.data.via, 'runtime');
    assert.equal(checkRes.json.data.mode, 'online');
    assert.equal(checkRes.json.error.code, 'DELIVERY_GATE_BLOCKED');
    assert.equal(checkRes.json.error.details.mode, 'online');
    assert.equal(checkRes.json.error.details.via, 'runtime');

    const confirmRes = await runCli([
      'deliver', 'confirm',
      '--item', 'assembleability',
      '--note', 'verified assembly sequence on runtime host',
      '--json',
    ]);
    assert.equal(confirmRes.code, 0, JSON.stringify(confirmRes.json));
    assert.equal(confirmRes.json.data.via, 'runtime');
    assert.equal(confirmRes.json.data.mode, 'online');
    assert.equal(confirmRes.json.data.ready, true);

    const resetRes = await runCli(['deliver', 'reset', '--item', 'assembleability', '--json']);
    assert.equal(resetRes.code, 0, JSON.stringify(resetRes.json));
    assert.equal(resetRes.json.data.via, 'runtime');
    assert.equal(resetRes.json.data.mode, 'online');
    assert.equal(resetRes.json.data.ready, false);

    // 宿主抛出执行错误时不得静默回退离线写盘
    rt.scriptIpc(home, {
      'project:open': { value: { status: 'opened', path: project } },
      'project:inspect-delivery-checklist': { value: blockedReport },
      'project:confirm-delivery-checklist': { reject: 'disk write failed on host' },
    });
    const hostErr = await runCli([
      'deliver', 'confirm',
      '--item', 'assembleability',
      '--fingerprint', blockedReport.deliveryFingerprint,
      '--note', 'should surface host error instead of writing offline',
      '--json',
    ]);
    assert.equal(hostErr.code, 4);
    assert.equal(hostErr.json.error.code, 'DELIVERY_HOST_FAILED');
  } finally {
    await stopRuntime(env);
    rt.cleanup();
    for (const d of [home, project]) await rmRetry(d);
  }
});
