/**
 * [INPUT]: 依赖 node:fs 临时目录、交付命令与独立测试登录态。
 * [OUTPUT]: 提供带元件快照、网表、板图、装配和固件证据的临时工程，离线交付调用，以及照桌面端规则写入的用户确认。
 * [POS]: 两组交付回归复用同一工程与输入证据，避免因夹具差异误判门禁。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../src/commands/deliver.mjs';
import { evaluateDeliveryChecklistOffline } from '../../src/project/delivery-offline.mjs';
import {
  applyDeliveryConfirmation,
  DELIVERY_CHECKLIST_PATH,
  PROJECT_TRUTH_PATHS_BY_TARGET,
  validateDeliveryConfirmation,
} from '../../src/generated/cli-core.generated.js';
import { loggedIn } from './auth.mjs';

export const AUTH = loggedIn({ ...process.env, ITERX_HOME: '' });

export function writeJson(root, rel, value) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, JSON.stringify(value, null, 2));
}

function sha256File(root, rel) {
  return createHash('sha256').update(readFileSync(join(root, rel))).digest('hex');
}

export function writeFirmwareVerificationEvidence(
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

export function writeSimulationVerificationEvidence(
  root,
  { includeEvidenceFiles = true, inputDigest = 'sha256:test-simulation-digest', verdict = 'passed' } = {},
) {
  const candidates = PROJECT_TRUTH_PATHS_BY_TARGET?.simulation ?? ['docs/01-selection.json', 'board/netlist.json', 'src/main.ino', 'iterx.json'];
  const trackedPaths = candidates.filter((rel) => existsSync(join(root, rel)));
  writeJson(root, '.iterx/verification/simulation.json', {
    schema_version: 2,
    target: 'simulation',
    verdict,
    verdict_message: 'simulation passed cleanly',
    input_digest: inputDigest,
    checks: includeEvidenceFiles
      ? [
          {
            check: 'consistency',
            status: verdict === 'passed' ? 'passed' : 'failed',
            evidence: {
              files: trackedPaths.map((path) => ({
                path,
                present: true,
                bytes: readFileSync(join(root, path)).length,
                sha256: sha256File(root, path),
              })),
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

export function createProject({ drcError = false, emptyMounting = false, withFirmwareVerified = true, withSimulationVerified = true } = {}) {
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
  if (withSimulationVerified) {
    writeSimulationVerificationEvidence(root);
  }
  return root;
}

export const deliver = (cwd, argv) => run({ cwd, argv: [...argv, '--offline', '--json'], env: AUTH });

/** 照桌面端的规则写一条用户确认；命令行没有这条路。confirmedBy 传 'cli-user' 可造出旧版命令行留下的记录（现行规则已拒写，照旧格式直接落盘）。 */
export async function confirmOnDesktop(root, { itemId, note, moduleOrientations, confirmedBy = 'desktop-ui' }) {
  const report = await evaluateDeliveryChecklistOffline(root);
  const checked = validateDeliveryConfirmation(report, {
    itemId,
    fingerprint: report.deliveryFingerprint,
    confirmedBy: 'desktop-ui',
    note,
    ...(moduleOrientations ? { moduleOrientations } : {}),
  });
  if (!checked.ok) throw new Error(`${itemId}: ${checked.code} ${checked.message}`);
  const file = join(root, DELIVERY_CHECKLIST_PATH);
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  writeJson(root, DELIVERY_CHECKLIST_PATH, applyDeliveryConfirmation(saved, report.deliveryFingerprint, { ...checked.entry, confirmedBy }));
}

/** 夹具工程三个插针模块的排针形态。 */
export const FIXTURE_PINS = [
  { ref: 'BTN1', actualPinStyle: 'rework-planned' },
  { ref: 'LED1', actualPinStyle: 'rework-planned' },
  { ref: 'RTC1', actualPinStyle: 'straight-down' },
];

/** 用户在桌面端把清单里没过的项逐项确认完。 */
export async function confirmAllOnDesktop(root, report) {
  for (const item of report.items) {
    if (item.status === 'passed') continue;
    await confirmOnDesktop(root, {
      itemId: item.id,
      note: `已逐一核对 ${item.id} 实物与工艺要求`,
      ...(item.id === 'pin-orientation' ? { moduleOrientations: FIXTURE_PINS } : {}),
    });
  }
}
