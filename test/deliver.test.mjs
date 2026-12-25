/**
 * [INPUT]: 依赖离线交付工程夹具、CLI、MCP 和元件快照读取。
 * [OUTPUT]: 验证最终交付清单硬失败、命令行只列待确认项不代签、固件证据新鲜度、带走线要求 route 的装配文件照常核对、不认识的字段只提醒而像写错的仍不通过，以及 MCP 只读检查。
 * [POS]: 交付基础门禁回归，与 deliver-dual-track.test.mjs 共用工程夹具。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { readProjectComponentSnapshots } from '../src/project/catalog-snapshots.mjs';
import { AUTH, confirmAllOnDesktop, confirmOnDesktop, createProject, deliver, writeFirmwareVerificationEvidence, writeJson } from './helpers/delivery-project.mjs';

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

  // 用户在桌面端逐项确认
  await confirmAllOnDesktop(root, initial.data.report);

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

  // 命令行只撤 AI 核对，用户在桌面端写下的确认原样留着
  const before = readFileSync(join(root, 'design/delivery-checklist.json'), 'utf8');
  const reset = await deliver(root, ['reset']);
  assert.equal(reset.ok, true);
  assert.equal(reset.data.track, 'ai');
  assert.deepEqual(
    JSON.parse(readFileSync(join(root, 'design/delivery-checklist.json'), 'utf8')).confirmations,
    JSON.parse(before).confirmations,
  );
});

test('deliver confirm 只列出待用户确认的项并指向桌面端，不写任何文件', async () => {
  const root = createProject();
  const listed = await deliver(root, ['confirm']);
  assert.equal(listed.ok, false);
  assert.equal(listed.exitCode, 4);
  assert.equal(listed.error.code, 'DELIVERY_USER_CONFIRMATION_PENDING');
  assert.equal(listed.data.written, false);
  assert.match(listed.error.fix, /桌面端.*交付页/);
  const ids = listed.data.pending.map((entry) => entry.target);
  assert.ok(ids.includes('checklist:pin-orientation'), ids.join(', '));
  assert.ok(listed.data.pending.every((entry) => entry.title && entry.summary));
  assert.equal(existsSync(join(root, 'design/delivery-checklist.json')), false);
});

test('deliver confirm 收到代签参数一律拒绝，不写用户确认', async () => {
  const root = createProject();
  for (const extra of [
    ['--item', 'assembleability', '--note', '已核对装机顺序'],
    ['--note', '已核对装机顺序'],
    ['--pin', 'BTN1=rework-planned'],
    ['--fingerprint', 'fnv1a64:0000000000000000'],
    ['--target', 'web-geometry'],
  ]) {
    const res = await deliver(root, ['confirm', ...extra]);
    assert.equal(res.ok, false, extra.join(' '));
    assert.equal(res.exitCode, 2, extra.join(' '));
    assert.match(res.error.message, /用户本人/);
    assert.match(res.error.message, /桌面端/);
  }
  assert.equal(existsSync(join(root, 'design/delivery-checklist.json')), false);
});

test('AI 核对过的项和旧版命令行代签的项，仍列为等用户确认', async () => {
  const root = createProject();
  writeJson(root, 'docs/renders/note.json', { ok: true });
  writeFileSync(join(root, 'docs/renders/iso.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]));
  const ai = await deliver(root, [
    'ai-verify', '--target', 'checklist:structural-integrity', '--verdict', 'passed', '--model', 'test-model',
    '--summary', '看过装配渲染图，结构连成一体', '--evidence', 'image:docs/renders/iso.png:装配渲染图',
  ]);
  assert.equal(ai.ok, true, JSON.stringify(ai.error));
  assert.match(ai.data.text, /AI 核对过，用户还没确认/);
  await confirmOnDesktop(root, { itemId: 'assembleability', note: '旧版命令行写下的确认', confirmedBy: 'cli-user' });

  const listed = await deliver(root, ['confirm']);
  const byTarget = new Map(listed.data.pending.map((entry) => [entry.target, entry]));
  assert.equal(byTarget.get('checklist:structural-integrity')?.aiVerdict, 'passed');
  assert.ok(byTarget.has('checklist:assembleability'));

  await confirmOnDesktop(root, { itemId: 'assembleability', note: '用户在桌面端确认过' });
  const again = await deliver(root, [
    'ai-verify', '--target', 'checklist:assembleability', '--verdict', 'passed', '--model', 'test-model',
    '--summary', '看过装配渲染图，装机顺序可行', '--evidence', 'image:docs/renders/iso.png:装配渲染图',
  ]);
  assert.equal(again.ok, true, JSON.stringify(again.error));
  assert.doesNotMatch(again.data.text, /用户还没确认/);
  const after = await deliver(root, ['confirm']);
  assert.equal(after.data.pending.some((entry) => entry.target === 'checklist:assembleability'), false);
});

test('离线写 AI 核对或 reset 时，用户确认原样留着，新桌面端加的字段也不丢', async () => {
  const root = createProject();
  await confirmOnDesktop(root, { itemId: 'assembleability', note: '用户在桌面端确认过' });
  const file = join(root, 'design/delivery-checklist.json');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(record.confirmations.assembleability, { itemFingerprint: 'fnv1a64:0000000000000001', acknowledged: true });
  writeFileSync(file, JSON.stringify(record));
  writeFileSync(join(root, 'iso.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]));
  const saved = () => JSON.parse(readFileSync(file, 'utf8'));

  const ai = await deliver(root, [
    'ai-verify', '--target', 'checklist:structural-integrity', '--verdict', 'passed', '--model', 'test-model',
    '--summary', '看过装配渲染图，结构连成一体', '--evidence', 'image:iso.png:装配渲染图',
  ]);
  assert.equal(ai.ok, true, JSON.stringify(ai.error));
  assert.deepEqual(saved().confirmations, record.confirmations);
  assert.equal(saved().aiVerifications['structural-integrity'].verdict, 'passed');

  assert.equal((await deliver(root, ['reset'])).ok, true);
  assert.deepEqual(saved().confirmations, record.confirmations);
  assert.equal(saved().aiVerifications?.['structural-integrity'], undefined);
});

test('没有待确认项时 confirm 正常退出，硬失败另外说明', async () => {
  const root = createProject();
  const initial = await deliver(root, ['check']);
  await confirmAllOnDesktop(root, initial.data.report);
  const done = await deliver(root, ['confirm']);
  assert.equal(done.ok, true, JSON.stringify(done.error));
  assert.deepEqual(done.data.pending, []);

  const broken = await deliver(createProject({ drcError: true, emptyMounting: true }), ['confirm']);
  assert.ok(broken.data.unconfirmable.includes('board-manufacturing'));
  assert.equal(broken.data.pending.some((entry) => entry.target === 'checklist:board-manufacturing'), false);
  // 硬失败项只另外说明，一项都不混进待确认；板上插针元件默认直焊，连接项不再因此硬失败
  assert.equal(broken.data.pending.some((entry) => broken.data.unconfirmable.includes(entry.target.slice('checklist:'.length))), false);
  assert.equal(broken.data.unconfirmable.includes('pin-connections'), false);
});

test('reset 不能撤用户本人的确认', async () => {
  const root = createProject();
  await confirmOnDesktop(root, { itemId: 'assembleability', note: '用户在桌面端确认过' });
  const before = readFileSync(join(root, 'design/delivery-checklist.json'), 'utf8');
  for (const track of ['human', 'all']) {
    const res = await deliver(root, ['reset', '--track', track]);
    assert.equal(res.ok, false, track);
    assert.equal(res.exitCode, 2, track);
    assert.match(res.error.message, /用户本人/);
  }
  assert.equal(readFileSync(join(root, 'design/delivery-checklist.json'), 'utf8'), before);
});

test('deliver check reports hard failures (DRC errors and missing pin connections)', async () => {
  const root = createProject({ drcError: true, emptyMounting: true });
  const check = await deliver(root, ['check']);
  assert.equal(check.ok, false);
  assert.equal(check.exitCode, 4);
  assert.equal(check.error.code, 'DELIVERY_GATE_FAILED');
  assert.equal(check.error.details.mode, 'offline');
  assert.equal(check.error.details.via, 'local-offline');
  assert.equal(check.data.mode, 'offline');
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

  const fwItem = check.data.report.items.find((i) => i.id === 'physical-simulation');
  assert.equal(fwItem.status, 'blocked');
  assert.equal(fwItem.canConfirm, false);
  assert.ok(fwItem.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_MISSING'));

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
  const staleFw = staleCheck.data.report.items.find((i) => i.id === 'physical-simulation');
  assert.equal(staleFw.status, 'blocked');
  assert.equal(staleFw.canConfirm, false);
  assert.ok(staleFw.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_STALE'));

  // 2. 固件验证报告缺少文件哈希证据 → 离线无法证明新鲜度，必须 fail-closed 受阻
  const unprovableRoot = createProject({ withFirmwareVerified: false });
  writeFirmwareVerificationEvidence(unprovableRoot, { includeEvidenceFiles: false });
  const unprovableCheck = await deliver(unprovableRoot, ['check']);
  assert.equal(unprovableCheck.ok, false);
  const unprovableFw = unprovableCheck.data.report.items.find((i) => i.id === 'physical-simulation');
  assert.equal(unprovableFw.status, 'blocked');
  assert.equal(unprovableFw.canConfirm, false);
  assert.ok(unprovableFw.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_FRESHNESS_UNVERIFIED'));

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
  const freshFw = freshCheck.data.report.items.find((i) => i.id === 'physical-simulation');
  assert.equal(freshFw.findings.some((f) => f.code.startsWith('FIRMWARE_VERIFICATION_')), false);
  // 改动 选型/ 下的快照
  const snapPath = join(catalogDriftRoot, '选型/ds3231-rtc/skus/yx-55834.json');
  const snapData = JSON.parse(readFileSync(snapPath, 'utf8'));
  snapData.source_note = '修改了快照内容但未动 docs/01-selection.json';
  writeFileSync(snapPath, JSON.stringify(snapData, null, 2));
  const afterSnapEdit = await deliver(catalogDriftRoot, ['check']);
  const afterSnapFw = afterSnapEdit.data.report.items.find((i) => i.id === 'physical-simulation');
  assert.equal(afterSnapFw.status, 'blocked');
  assert.equal(afterSnapFw.canConfirm, false);
  assert.ok(afterSnapFw.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_STALE'));

  // 7. firmware.json 缺少 input_digest（null）→ 必须 fail-closed 报 FIRMWARE_VERIFICATION_FRESHNESS_UNVERIFIED
  const nullDigestRoot = createProject({ withFirmwareVerified: false });
  writeFirmwareVerificationEvidence(nullDigestRoot, { inputDigest: null });
  const nullDigestCheck = await deliver(nullDigestRoot, ['check']);
  const nullDigestFw = nullDigestCheck.data.report.items.find((i) => i.id === 'physical-simulation');
  assert.equal(nullDigestFw.status, 'blocked');
  assert.equal(nullDigestFw.canConfirm, false);
  assert.ok(nullDigestFw.findings.some((f) => f.code === 'FIRMWARE_VERIFICATION_FRESHNESS_UNVERIFIED'));

  // 8. jlc-workflow.json 标 ok=false（即便无 blockers 列表）→ 必须硬失败 BOARD_JLC_PREFLIGHT_BLOCKED
  const jlcFailRoot = createProject();
  writeJson(jlcFailRoot, 'jlc-workflow.json', { ok: false });
  const jlcFailCheck = await deliver(jlcFailRoot, ['check']);
  const jlcFailBoard = jlcFailCheck.data.report.items.find((i) => i.id === 'board-manufacturing');
  assert.equal(jlcFailBoard.status, 'failed');
  assert.equal(jlcFailBoard.canConfirm, false);
  assert.ok(jlcFailBoard.findings.some((f) => f.code === 'BOARD_JLC_PREFLIGHT_BLOCKED'));
});

test('deliver check --offline: mounting.json with harnesses[].route is read as a valid file, and a wrong route value still fails', async () => {
  const root = createProject();
  const file = join(root, 'design/mounting.json');
  const mounting = JSON.parse(readFileSync(file, 'utf8'));
  const end = (instanceRef) => ({ instanceRef, interfaceKind: 'pin-header', cableEnd: 'female' });
  const harness = { id: 'h-led', kind: 'dupont-jumper', from: end('LED1'), to: end('RTC1'), wires: [{ fromPinId: '1', toPinId: '1', net: 'GND' }], evidenceRefs: [] };
  const route = {
    alongWall: 'right',
    fixAt: [{ name: '右侧线夹', atMm: [76.5, 32, 20] }],
    through: [{ name: '过线孔', centerMm: [75, 35, 50], sizeMm: [2, 10, 6] }],
    avoid: [{ ref: 'BTN1' }],
    slackMm: 15,
  };
  const check = async (value) => {
    writeJson(root, 'design/mounting.json', { ...mounting, harnesses: [{ ...harness, ...(value ? { route: value } : {}) }] });
    const { items } = (await deliver(root, ['check'])).data.report;
    return { pins: items.find((i) => i.id === 'pin-connections'), all: items.flatMap((i) => i.findings.map((f) => f.code)) };
  };

  const plain = await check();
  const routed = await check(route);
  assert.equal(routed.pins.status, 'passed', JSON.stringify(routed.pins.findings));
  assert.ok(plain.all.includes('ASSEMBLE_HARNESS_CLEARANCE_REVIEW'));
  assert.deepEqual(routed.all, plain.all, 'the harness is still checked, not dropped with the file');

  const wrong = await check({ slackMm: -3 });
  assert.equal(wrong.pins.status, 'failed');
  assert.ok(wrong.pins.findings.some((f) => f.code === 'MOUNTING_DOCUMENT_CORRUPT'));
});

test('deliver check --offline: a field this CLI does not know is a warning that names file and field; a misspelled one still fails', async () => {
  const mountingBase = (root) => JSON.parse(readFileSync(join(root, 'design/mounting.json'), 'utf8'));
  const root = createProject();
  const before = (await deliver(root, ['check'])).data.report;
  writeJson(root, 'design/mounting.json', { ...mountingBase(root), splices: [{ id: 'sp1' }], wall: 'right' });
  const newer = await deliver(root, ['check']);
  const unknown = newer.warnings.filter((w) => w.code === 'UNKNOWN_FIELD');
  assert.deepEqual(unknown.map((w) => w.diagnostic.at), [
    { path: 'design/mounting.json', jsonPath: ['splices'] },
    { path: 'design/mounting.json', jsonPath: ['wall'] },
  ]);
  assert.match(unknown[1].message, /^design\/mounting\.json#wall：这个版本的 iterx-cli 不认识.*wall/u);
  assert.match(unknown[1].fix, /升级 iterx-cli.*fasteners/u);
  assert.equal(unknown[1].diagnostic.severity, 'warning');
  assert.deepEqual(newer.data.report.items, before.items, 'everything else is checked exactly as before');

  // 命令行原样输出与 MCP 都带着提醒
  const mcp = await callTool('delivery_check', { projectPath: root, offline: true }, { env: AUTH });
  assert.match(JSON.stringify(mcp), /UNKNOWN_FIELD/);

  writeJson(root, 'design/mounting.json', { ...mountingBase(createProject()), fastners: [] });
  const typo = await deliver(root, ['check']);
  const pins = typo.data.report.items.find((i) => i.id === 'pin-connections');
  assert.equal(pins.status, 'failed');
  assert.ok(pins.findings.some((f) => f.code === 'MOUNTING_DOCUMENT_CORRUPT' && /mounting\.json#fastners.*fasteners/u.test(f.message)));
});

test('deliver check --offline: board, netlist, constraints and mechanical relations follow the same rule', async () => {
  const root = createProject();
  const edit = (rel, change) => {
    const value = existsSync(join(root, rel)) ? JSON.parse(readFileSync(join(root, rel), 'utf8')) : {};
    writeJson(root, rel, change(value));
  };
  edit('board/netlist.json', (v) => ({ ...v, source: { selectionDigest: 'fnv1a64:0123456789abcdef', planRevision: 3 } }));
  edit('board/board.json', (v) => ({ ...v, components: v.components.map((c, i) => (i ? c : { ...c, accessUnassessed: [{ id: 'a', source: 'catalog-envelope', reason: 'unsupported-shape', torque: 1 }] })) }));
  edit('design/constraints.json', () => ({ version: 2, thermalBudget: {} }));
  edit('design/mechanical-relations.json', (v) => ({ schemaVersion: 1, version: 1, units: 'mm', angleUnits: 'rad', choices: [], relations: [], ...v, acoustics: {} }));
  const newer = await deliver(root, ['check']);
  assert.deepEqual(
    newer.warnings.filter((w) => w.code === 'UNKNOWN_FIELD').map((w) => w.message.split('：')[0]).sort(),
    ['board/board.json#components[0].accessUnassessed[0].torque', 'board/netlist.json#source.planRevision', 'design/constraints.json#thermalBudget', 'design/mechanical-relations.json#acoustics'],
  );
  assert.doesNotMatch(JSON.stringify(newer.data.report), /_CORRUPT/u);
});
