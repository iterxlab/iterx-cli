/**
 * [INPUT]: 依赖共享交付目标、临时工程夹具、工作区 IPC 模拟宿主与 MCP。
 * [OUTPUT]: 验证 AI 证据准备、A/B 两组验证、按轨撤回和在线宿主的交付命令行为。
 * [POS]: 交付双轨回归，继承基础门禁并覆盖离线与宿主模式的一致输入。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stopRuntime } from '../src/bridge/runtime.mjs';
import { main } from '../src/cli.mjs';
import { DELIVERY_CHECKLIST_ITEM_IDS } from '../src/generated/cli-core.generated.js';
import { callTool } from '../src/mcp/tools.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { AUTH, createProject, deliver, writeJson, confirmOnDesktop, confirmAllOnDesktop, FIXTURE_PINS } from './helpers/delivery-project.mjs';
import { makeFakeRuntime } from './helpers/fake-runtime.mjs';

const rmRetry = (dir) => rm(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });

function sampleOnlineReport(ready, { aiVerification } = {}) {
  return {
    schemaVersion: 1,
    ready,
    verdict: ready ? 'ready' : 'blocked',
    deliveryFingerprint: 'fnv1a64:0123456789abcdef',
    staleConfirmationIds: [],
    staleAiVerificationIds: [],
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
      confirmed: ready && id === 'assembleability' && !aiVerification,
      staleConfirmation: false,
      ...(id === 'assembleability' && aiVerification ? { aiVerification } : {}),
      staleAiVerification: false,
      verifiedByTrack:
        id !== 'assembleability'
          ? 'none'
          : !ready
            ? 'none'
            : aiVerification?.verdict === 'passed'
              ? 'ai'
              : 'human',
      summary: ready ? 'all passed' : 'pending confirmation',
      findings: [],
      requiredAction: ready ? 'done' : 'confirm assembleability',
    })),
  };
}

const SAMPLE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function seedTestPhotos(root) {
  for (const rel of [
    '选型/btn/photo.jpg',
    'docs/renders/model-iso.png',
    'docs/renders/web-drawing.png',
    'docs/renders/assembly-iso.png',
  ]) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), SAMPLE_PNG);
  }
}

test('dual-track Group A ai-verify (passed & failed), evidence/hard-fail guards, human priority, and reset --track', async () => {
  const root = createProject();
  seedTestPhotos(root);
  const initial = await deliver(root, ['check']);
  assert.equal(initial.ok, false);
  assert.equal(initial.exitCode, 4);
  assert.equal(initial.data.checklistTracks.length, DELIVERY_CHECKLIST_ITEM_IDS.length);
  assert.ok(initial.data.boardConfirmations['web-geometry']);
  assert.ok(initial.data.boardConfirmations['unverified-pads']);
  assert.ok(initial.data.boardConfirmations['network-design-risk']);

  // 1. 无证据必须被拒（AI_VERIFICATION_EVIDENCE_REQUIRED）
  const noEvidence = await deliver(root, [
    'ai-verify',
    '--target', 'checklist:pin-orientation',
    '--verdict', 'passed',
    '--model', 'claude-sonnet-4-6',
    '--summary', '尝试不带任何查证证据提交 AI 通过',
    '--evidence-json', '[]',
    '--pin', 'BTN1=rework-planned',
    '--pin', 'LED1=rework-planned',
    '--pin', 'RTC1=straight-down',
  ]);
  assert.equal(noEvidence.ok, false);
  assert.equal(noEvidence.exitCode, 4);
  assert.equal(noEvidence.error.code, 'AI_VERIFICATION_EVIDENCE_REQUIRED');

  // 2. pin-orientation 通过时漏模块 --pin 必须被拒
  const incompletePins = await deliver(root, [
    'ai-verify',
    '--target', 'checklist:pin-orientation',
    '--verdict', 'passed',
    '--model', 'claude-sonnet-4-6',
    '--summary', '只给了部分模块的排针形态判定',
    '--evidence', 'image:选型/btn/photo.jpg:已核对按钮实物图为90度弯针',
    '--pin', 'BTN1=rework-planned',
  ]);
  assert.equal(incompletePins.ok, false);
  assert.equal(incompletePins.exitCode, 4);
  assert.equal(incompletePins.error.code, 'DELIVERY_PIN_ORIENTATION_INCOMPLETE');

  // 3. AI 判定 failed 合法落盘（verifiedBy: cli-ai）且继续阻断交付
  const aiFailed = await deliver(root, [
    'ai-verify',
    '--target', 'checklist:pin-orientation',
    '--verdict', 'failed',
    '--model', 'claude-sonnet-4-6',
    '--summary', '查验实物图与规格书确认 BTN1/LED1 均为 90° 弯针，尚未确认换直针方案',
    '--evidence', 'web:https://example.com/yx-92892:规格页明确标注三位90度弯排针',
    '--concerns-json', '["BTN1 出厂90度弯针与上板直插冲突"]',
  ]);
  assert.equal(aiFailed.ok, true, JSON.stringify(aiFailed.error));
  assert.equal(aiFailed.data.verifiedBy, 'cli-ai');
  assert.equal(aiFailed.data.verdict, 'failed');
  assert.equal(aiFailed.data.ready, false);

  const checkAfterFail = await deliver(root, ['check']);
  assert.equal(checkAfterFail.ok, false);
  assert.equal(checkAfterFail.exitCode, 4);
  const pinTrackFail = checkAfterFail.data.checklistTracks.find((t) => t.id === 'pin-orientation');
  assert.equal(pinTrackFail.verifiedByTrack, 'none');
  assert.equal(pinTrackFail.ai.verdict, 'failed');
  assert.equal(pinTrackFail.ai.evidenceCount, 1);
  assert.equal(pinTrackFail.ai.verifiedBy, 'cli-ai');
  assert.equal(pinTrackFail.staleAiVerification, false);

  // 4. 人类确认可覆盖 AI failed，且保留 AI failed 记录供展示
  await confirmOnDesktop(root, {
    itemId: 'pin-orientation',
    note: '人工核对实物并决定装板前全部改焊直排针',
    moduleOrientations: FIXTURE_PINS,
  });
  const humanConfirm = await deliver(root, ['check']);
  const pinTrackHuman = humanConfirm.data.checklistTracks.find((t) => t.id === 'pin-orientation');
  assert.equal(pinTrackHuman.verifiedByTrack, 'human');
  assert.equal(pinTrackHuman.human.confirmed, true);
  assert.equal(pinTrackHuman.ai.verdict, 'failed');

  // 5. AI 补交 passed + 全模块覆盖 → verifiedByTrack === 'both'
  const aiPassed = await deliver(root, [
    'ai-verify',
    '--target', 'checklist:pin-orientation',
    '--verdict', 'passed',
    '--model', 'claude-sonnet-4-6',
    '--summary', '复核全部三个插针模块实物图与换针工艺计划，均已覆盖',
    '--evidence-json', JSON.stringify([
      { kind: 'image', ref: '选型/btn/photo.jpg', summary: '确认 BTN1 为90度弯针需返工换直针' },
      { kind: 'document', ref: '选型/ds3231-rtc/skus/yx-55834.json', summary: '确认 RTC1 采用朝下直排针' },
    ]),
    '--pin', 'BTN1=rework-planned',
    '--pin', 'LED1=rework-planned',
    '--pin', 'RTC1=straight-down',
  ]);
  assert.equal(aiPassed.ok, true, JSON.stringify(aiPassed.error));
  assert.equal(aiPassed.data.verifiedBy, 'cli-ai');
  const pinTrackBoth = aiPassed.data.checklistTracks.find((t) => t.id === 'pin-orientation');
  assert.equal(pinTrackBoth.verifiedByTrack, 'both');
  assert.equal(pinTrackBoth.ai.verdict, 'passed');
  assert.equal(pinTrackBoth.ai.evidenceCount, 2);

  // 6. 命令行 reset 只撤 AI 核对，用户本人的确认留着
  const resetAi = await deliver(root, ['reset', '--target', 'checklist:pin-orientation']);
  assert.equal(resetAi.ok, true, JSON.stringify(resetAi.error));
  assert.equal(resetAi.data.track, 'ai');
  const pinTrackHumanOnly = resetAi.data.checklistTracks.find((t) => t.id === 'pin-orientation');
  assert.equal(pinTrackHumanOnly.verifiedByTrack, 'human');
  assert.equal(pinTrackHumanOnly.human.confirmed, true);
  assert.equal(pinTrackHumanOnly.ai.verdict, null);

  // 7. 其余未过项 AI 可以逐项核对（只有用户能决定的项被拒），但门禁仍等用户本人确认
  const rest = resetAi.data.report.items.filter((item) => item.status !== 'passed');
  assert.ok(rest.some((item) => item.userOnly));
  for (const item of rest) {
    const prepared = await deliver(root, ['ai-prepare', '--target', `checklist:${item.id}`]);
    assert.equal(prepared.data.canVerify, !item.userOnly, item.id);
    const res = await deliver(root, [
      'ai-verify',
      '--target', `checklist:${item.id}`,
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--fingerprint', initial.data.deliveryFingerprint,
      '--summary', `已查验 ${item.id} 全部相关项目资料与渲染实图`,
      '--evidence', `image:docs/renders/model-iso.png:核对 ${item.id} 实物与渲染视觉一致`,
    ]);
    if (item.userOnly) {
      assert.equal(res.ok, false, item.id);
      assert.equal(res.error.code, 'DELIVERY_ITEM_NOT_CONFIRMABLE', item.id);
    } else {
      assert.equal(res.ok, true, `${item.id}: ${JSON.stringify(res.error)}`);
    }
  }
  const aiOnly = await deliver(root, ['check']);
  assert.equal(aiOnly.exitCode, 4);
  assert.equal(aiOnly.data.ready, false);
  await confirmAllOnDesktop(root, aiOnly.data.report);
  const allReady = await deliver(root, ['check']);
  assert.equal(allReady.ok, true, JSON.stringify(allReady.error));
  assert.equal(allReady.data.ready, true);

  // 8. 过期指纹提交被拒（DELIVERY_FINGERPRINT_MISMATCH）
  const badFp = await deliver(root, [
    'ai-verify',
    '--target', 'checklist:assembleability',
    '--verdict', 'passed',
    '--model', 'claude-sonnet-4-6',
    '--fingerprint', 'fnv1a64:0000000000000000',
    '--summary', '使用过期指纹提交 AI 验证',
    '--evidence', 'image:docs/renders/assembly-iso.png:检查装配步骤渲染图',
  ]);
  assert.equal(badFp.ok, false);
  assert.equal(badFp.exitCode, 4);
  assert.equal(badFp.error.code, 'DELIVERY_FINGERPRINT_MISMATCH');

  // 9. 上游设计变更后 AI 验证同步标 stale 并重新阻断
  const sel = JSON.parse(readFileSync(join(root, 'docs/01-selection.json'), 'utf8'));
  sel.items[2].sku_id = 'yx-ai-changed';
  writeJson(root, 'docs/01-selection.json', sel);
  const staleAfterEdit = await deliver(root, ['check']);
  assert.equal(staleAfterEdit.ok, false);
  assert.equal(staleAfterEdit.exitCode, 4);
  assert.ok(staleAfterEdit.data.report.staleAiVerificationIds.includes('assembleability'));

  // 10. 硬失败项绝对禁止 AI 验证绕过
  const hardRoot = createProject({ drcError: true, emptyMounting: true });
  seedTestPhotos(hardRoot);
  const hardBoard = await deliver(hardRoot, [
    'ai-verify',
    '--target', 'checklist:board-manufacturing',
    '--verdict', 'passed',
    '--model', 'claude-sonnet-4-6',
    '--summary', '试图用 AI 验证绕过 DRC 硬失败错误',
    '--evidence', 'image:docs/renders/model-iso.png:核对板图渲染',
  ]);
  assert.equal(hardBoard.ok, false);
  assert.equal(hardBoard.exitCode, 4);
  assert.equal(hardBoard.error.code, 'DELIVERY_ITEM_HARD_FAILED');

  // 11. MCP delivery_ai_verify 端到端写入 cli-ai 轨
  const mcpRoot = createProject();
  seedTestPhotos(mcpRoot);
  const mcpRes = await callTool('delivery_ai_verify', {
    projectPath: mcpRoot,
    target: 'checklist:pin-orientation',
    verdict: 'passed',
    model: 'claude-sonnet-4-6',
    summary: 'MCP 受控工具查验全部模块排针实物图',
    evidences: [{ kind: 'image', ref: '选型/btn/photo.jpg', summary: '确认实物排针与返工计划' }],
    pinOrientations: [
      { ref: 'BTN1', actualPinStyle: 'rework-planned' },
      { ref: 'LED1', actualPinStyle: 'rework-planned' },
      { ref: 'RTC1', actualPinStyle: 'straight-down' },
    ],
    offline: true,
  }, { env: AUTH });
  assert.equal(mcpRes.isError, false, JSON.stringify(mcpRes.structuredContent));
  assert.equal(mcpRes.structuredContent.data.verifiedBy, 'cli-ai');
  assert.equal(mcpRes.structuredContent.data.record.verdict, 'passed');

  for (const d of [root, hardRoot, mcpRoot]) await rmRetry(d);
});

/** 从 deliver confirm 的待确认列表里取一项，并确认给用户看的文字完整。 */
async function pendingEntry(root, target) {
  const listed = await deliver(root, ['confirm']);
  assert.doesNotMatch(listed.data.text, /undefined/);
  const entry = listed.data.pending.find((item) => item.target === target);
  if (entry) assert.ok(entry.findings.length > 0 && entry.findings.every((text) => typeof text === 'string' && text), target);
  return entry;
}

test('Group B (web-geometry, unverified-pads + superseded guard, network-design-risk) dual-track ai-verify and reset --track', async () => {
  // B1: web-geometry
  const webRoot = createProject();
  seedTestPhotos(webRoot);
  const webBoard = JSON.parse(readFileSync(join(webRoot, 'board/board.json'), 'utf8'));
  webBoard.components[0].manufacturing.webGeometry = {
    padIds: ['1'],
    sources: [{ id: 'web-1', url: 'https://example.com/hw-483-drawing.png', title: 'HW-483 尺寸图' }],
  };
  writeJson(webRoot, 'board/board.json', webBoard);

  const webBefore = await deliver(webRoot, ['check']);
  assert.equal(webBefore.data.boardConfirmations['web-geometry'].required, true);
  assert.equal(webBefore.data.boardConfirmations['web-geometry'].confirmed, false);
  assert.equal(webBefore.data.boardConfirmations['web-geometry'].verifiedByTrack, 'none');
  const webFp = webBefore.data.boardConfirmations['web-geometry'].fingerprint;
  assert.match(webFp, /^fnv1a64:/);

  const webFail = await deliver(webRoot, [
    'ai-verify',
    '--target', 'web-geometry',
    '--verdict', 'failed',
    '--model', 'claude-sonnet-4-6',
    '--fingerprint', webFp,
    '--summary', '核对网络尺寸图发现焊盘孔径存在偏差',
    '--evidence', 'web:https://example.com/hw-483-drawing.png:图纸标注孔径与板图不一致',
  ]);
  assert.equal(webFail.ok, true, JSON.stringify(webFail.error));
  assert.equal(webFail.data.boardConfirmations['web-geometry'].confirmed, false);
  assert.equal(webFail.data.boardConfirmations['web-geometry'].ai.verdict, 'failed');

  const webPass = await deliver(webRoot, [
    'ai-verify',
    '--target', 'web-geometry',
    '--verdict', 'passed',
    '--model', 'claude-sonnet-4-6',
    '--fingerprint', webFp,
    '--summary', '对照网络尺寸图复核全部焊盘坐标、孔径与丝印方向一致',
    '--evidence', 'image:docs/renders/web-drawing.png:逐孔核对尺寸图与板图封装完全一致',
  ]);
  assert.equal(webPass.ok, true, JSON.stringify(webPass.error));
  // AI 核对记下了，放行只认用户本人
  assert.equal(webPass.data.boardConfirmations['web-geometry'].confirmed, false);
  assert.equal(webPass.data.boardConfirmations['web-geometry'].ai.verdict, 'passed');
  assert.equal(webPass.data.boardConfirmations['web-geometry'].verifiedByTrack, 'ai');
  assert.notEqual(webPass.data.report.items.find((i) => i.id === 'board-manufacturing').status, 'passed');

  assert.equal((await pendingEntry(webRoot, 'web-geometry'))?.aiVerdict, 'passed', 'AI 核对过仍要用户确认');

  const webReset = await deliver(webRoot, ['reset', '--target', 'web-geometry', '--track', 'ai']);
  assert.equal(webReset.ok, true);
  assert.equal(webReset.data.boardConfirmations['web-geometry'].confirmed, false);
  assert.equal(webReset.data.boardConfirmations['web-geometry'].verifiedByTrack, 'none');
  assert.equal(webReset.data.boardConfirmations['web-geometry'].ai.verdict, null);

  // B2: unverified-pads + superseded 禁止绕过
  const padRoot = createProject();
  seedTestPhotos(padRoot);
  const padBoard = JSON.parse(readFileSync(join(padRoot, 'board/board.json'), 'utf8'));
  delete padBoard.components[0].geometry;
  delete padBoard.components[0].manufacturing;
  writeJson(padRoot, 'board/board.json', padBoard);
  assert.ok(await pendingEntry(padRoot, 'unverified-pads'));

  const padBefore = await deliver(padRoot, ['check']);
  assert.equal(padBefore.data.boardConfirmations['unverified-pads'].required, true);
  assert.equal(padBefore.data.boardConfirmations['unverified-pads'].accepted, false);

  const padPass = await deliver(padRoot, [
    'ai-verify',
    '--target', 'unverified-pads',
    '--verdict', 'passed',
    '--model', 'claude-sonnet-4-6',
    '--summary', '核对名义2.54mm排针间距与实物图尺寸一致，可按现有焊盘打板',
    '--evidence', 'image:选型/btn/photo.jpg:实测三针2.54mm单排与名义焊盘吻合',
  ]);
  assert.equal(padPass.ok, true, JSON.stringify(padPass.error));
  // AI 核对记下了，放行只认用户本人
  assert.equal(padPass.data.boardConfirmations['unverified-pads'].accepted, false);
  assert.equal(padPass.data.boardConfirmations['unverified-pads'].ai.verdict, 'passed');
  assert.equal(padPass.data.boardConfirmations['unverified-pads'].verifiedByTrack, 'ai');
  assert.notEqual(padPass.data.report.items.find((i) => i.id === 'board-manufacturing').status, 'passed');

  // superseded 焊盘不可绕过
  padBoard.drcResult.issues.push({
    code: 'BOARD_SUPERSEDED_PADS',
    severity: 'error',
    domain: 'DRC',
    location: 'BTN1',
    message: 'BTN1 uses superseded builtin profile',
  });
  writeJson(padRoot, 'board/board.json', padBoard);
  assert.equal(await pendingEntry(padRoot, 'unverified-pads'), undefined, '已被取代的焊盘要先更新，用户确认不了');
  const supersededTry = await deliver(padRoot, [
    'ai-verify',
    '--target', 'unverified-pads',
    '--verdict', 'passed',
    '--model', 'claude-sonnet-4-6',
    '--summary', '试图用 AI 验证绕过 superseded 旧版内置封装',
    '--evidence', 'image:选型/btn/photo.jpg:实拍模块照片核对焊盘',
  ]);
  assert.equal(supersededTry.ok, false);
  assert.equal(supersededTry.exitCode, 4);
  assert.equal(supersededTry.error.code, 'DELIVERY_ITEM_HARD_FAILED');

  // B3: network-design-risk
  const netRoot = createProject();
  const netlist = JSON.parse(readFileSync(join(netRoot, 'board/netlist.json'), 'utf8'));
  netlist.nets.push({ id: 'n2', name: 'SIG_BTN', kind: 'signal', pins: ['BTN1.1', 'LED1.1'] });
  writeJson(netRoot, 'board/netlist.json', netlist);
  assert.ok(await pendingEntry(netRoot, 'network-design-risk'));

  const netBefore = await deliver(netRoot, ['check']);
  assert.equal(netBefore.data.boardConfirmations['network-design-risk'].required, true);
  assert.equal(netBefore.data.boardConfirmations['network-design-risk'].overrideValid, false);
  assert.ok(netBefore.data.boardConfirmations['network-design-risk'].staleNetworkIds.includes('n2'));
  const netDigest = netBefore.data.boardConfirmations['network-design-risk'].fingerprint;
  assert.match(netDigest, /^fnv1a64:/);

  const netFail = await deliver(netRoot, [
    'ai-verify',
    '--target', 'network-design-risk',
    '--verdict', 'failed',
    '--model', 'claude-sonnet-4-6',
    '--fingerprint', netDigest,
    '--summary', '新增 SIG_BTN 网络未布线到板图，必须重新成板',
    '--evidence', 'document:board/netlist.json:n2 网络新增连接但板图缺失',
  ]);
  assert.equal(netFail.ok, true, JSON.stringify(netFail.error));
  assert.equal(netFail.data.boardConfirmations['network-design-risk'].overrideValid, false);
  assert.equal(netFail.data.boardConfirmations['network-design-risk'].ai.verdict, 'failed');

  const netPass = await deliver(netRoot, [
    'ai-verify',
    '--target', 'network-design-risk',
    '--verdict', 'passed',
    '--model', 'claude-sonnet-4-6',
    '--fingerprint', netDigest,
    '--summary', '核对网表变更仅涉及飞线测试网络，确认继续按现板打板',
    '--evidence', 'document:board/netlist.json:确认 n2 走板外杜邦飞线不影响载板铜层',
  ]);
  assert.equal(netPass.ok, true, JSON.stringify(netPass.error));
  // AI 核对记下了，放行只认用户本人
  assert.equal(netPass.data.boardConfirmations['network-design-risk'].overrideValid, false);
  assert.equal(netPass.data.boardConfirmations['network-design-risk'].ai.verdict, 'passed');
  assert.equal(netPass.data.boardConfirmations['network-design-risk'].verifiedByTrack, 'ai');
  assert.notEqual(netPass.data.report.items.find((i) => i.id === 'board-manufacturing').status, 'passed');

  const netReset = await deliver(netRoot, ['reset', '--target', 'network-design-risk', '--track', 'ai']);
  assert.equal(netReset.ok, true);
  assert.equal(netReset.data.boardConfirmations['network-design-risk'].overrideValid, false);
  assert.equal(netReset.data.boardConfirmations['network-design-risk'].ai.verdict, null);

  for (const d of [webRoot, padRoot, netRoot]) await rmRetry(d);
});

test('online deliver check / confirm / ai-verify / reset roundtrip via workspace IPC and surface host errors without silent offline fallback', async () => {
  const rt = await makeFakeRuntime({ version: '9.9.9' });
  const home = mkdtempSync(join(tmpdir(), 'iterx-deliver-online-home-'));
  const project = realpathSync(createProject());
  seedTestPhotos(project);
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
    const sampleAiRecord = {
      verdict: 'passed',
      fingerprint: blockedReport.deliveryFingerprint,
      verifiedAt: '2026-12-06T02:00:00.000Z',
      verifiedBy: 'cli-ai',
      modelId: 'claude-sonnet-4-6',
      summary: 'verified assembly sequence via host workspace IPC',
      evidences: [{ kind: 'document', ref: 'design/mounting.json', summary: 'checked mounting steps' }],
    };
    const aiReadyReport = sampleOnlineReport(true, { aiVerification: sampleAiRecord });

    rt.scriptIpc(home, {
      'project:open': { value: { status: 'opened', path: project } },
      'project:inspect-delivery-checklist': { value: blockedReport },
      'project:confirm-delivery-checklist': { reject: '命令行不该调用确认通道' },
      'project:prepare-delivery-verification': {
        value: {
          target: { group: 'checklist', itemId: 'assembleability' },
          fingerprint: blockedReport.deliveryFingerprint,
          canVerify: true,
          title: 'assembleability',
          summary: 'pending confirmation',
          findings: [],
          availableAssets: [],
          existingHumanConfirmed: false,
        },
      },
      'project:submit-delivery-ai-verification': {
        value: {
          ok: true,
          target: { group: 'checklist', itemId: 'assembleability' },
          record: sampleAiRecord,
          checklistReport: aiReadyReport,
        },
      },
      'project:reset-delivery-checklist': { value: { ok: true, report: blockedReport } },
      'board:reset-web-geometry': { value: { ok: true, record: null } },
    });

    const checkRes = await runCli(['deliver', 'check', '--json']);
    assert.equal(checkRes.code, 4);
    assert.equal(checkRes.json.data.via, 'runtime');
    assert.equal(checkRes.json.data.mode, 'online');
    assert.equal(checkRes.json.error.code, 'DELIVERY_GATE_BLOCKED');
    assert.equal(checkRes.json.error.details.mode, 'online');
    assert.equal(checkRes.json.error.details.via, 'runtime');
    assert.equal(checkRes.json.data.checklistTracks.length, DELIVERY_CHECKLIST_ITEM_IDS.length);
    assert.ok(checkRes.json.data.boardConfirmations['web-geometry']);

    const confirmRes = await runCli(['deliver', 'confirm', '--json']);
    assert.equal(confirmRes.code, 4, JSON.stringify(confirmRes.json));
    assert.equal(confirmRes.json.error.code, 'DELIVERY_USER_CONFIRMATION_PENDING');
    assert.equal(confirmRes.json.data.via, 'runtime');
    assert.equal(confirmRes.json.data.written, false);
    assert.ok(confirmRes.json.data.pending.some((entry) => entry.target === 'checklist:assembleability'));

    const aiRes = await runCli([
      'deliver', 'ai-verify',
      '--target', 'checklist:assembleability',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--summary', 'verified assembly sequence via host workspace IPC',
      '--evidence', 'image:docs/renders/assembly-iso.png:checked assembly render',
      '--json',
    ]);
    assert.equal(aiRes.code, 0, JSON.stringify(aiRes.json));
    assert.equal(aiRes.json.data.via, 'runtime');
    assert.equal(aiRes.json.data.mode, 'online');
    assert.equal(aiRes.json.data.verifiedBy, 'cli-ai');
    assert.equal(aiRes.json.data.ready, true);

    const prepRes = await runCli(['deliver', 'ai-prepare', '--target', 'checklist:assembleability', '--json']);
    assert.equal(prepRes.code, 0, JSON.stringify(prepRes.json));
    assert.equal(prepRes.json.data.via, 'runtime');
    assert.equal(prepRes.json.data.mode, 'online');
    assert.equal(prepRes.json.data.targetKey, 'checklist:assembleability');
    assert.equal(prepRes.json.data.fingerprint, blockedReport.deliveryFingerprint);
    assert.equal(prepRes.json.data.canVerify, true);
    assert.ok(Array.isArray(prepRes.json.data.availableAssets));
    assert.ok(Array.isArray(prepRes.json.data.localFiles));
    assert.ok(prepRes.json.data.localFiles.some((f) => f.sourcePath === 'docs/01-selection.json' && f.absolutePath === join(project, 'docs/01-selection.json')));

    const prepAllRes = await runCli(['deliver', 'ai-prepare', '--all', '--json']);
    assert.equal(prepAllRes.code, 0, JSON.stringify(prepAllRes.json));
    assert.equal(prepAllRes.json.data.via, 'runtime');
    assert.equal(prepAllRes.json.data.all, true);
    assert.equal(prepAllRes.json.data.items.length, DELIVERY_CHECKLIST_ITEM_IDS.length + 3);
    assert.ok(Array.isArray(prepAllRes.json.data.pendingTargets));

    const resetRes = await runCli(['deliver', 'reset', '--target', 'checklist:assembleability', '--track', 'ai', '--json']);
    assert.equal(resetRes.code, 0, JSON.stringify(resetRes.json));
    assert.equal(resetRes.json.data.via, 'runtime');
    assert.equal(resetRes.json.data.mode, 'online');
    assert.equal(resetRes.json.data.track, 'ai');
    assert.equal(resetRes.json.data.ready, false);

    const resetWebRes = await runCli(['deliver', 'reset', '--target', 'web-geometry', '--track', 'ai', '--json']);
    assert.equal(resetWebRes.code, 0, JSON.stringify(resetWebRes.json));
    assert.equal(resetWebRes.json.data.resetTarget, 'web-geometry');
    assert.equal(resetWebRes.json.data.track, 'ai');

    // 旧宿主未注册 project:prepare-delivery-verification 时按 WORKSPACE_CHANNEL_UNSUPPORTED 优雅回落本地离线准备
    rt.scriptIpc(home, {
      'project:open': { value: { status: 'opened', path: project } },
      'project:prepare-delivery-verification': { reject: "No handler registered for 'project:prepare-delivery-verification'" },
    });
    const fallbackPrep = await runCli(['deliver', 'ai-prepare', '--target', 'checklist:pin-orientation', '--json']);
    assert.equal(fallbackPrep.code, 0, JSON.stringify(fallbackPrep.json));
    assert.equal(fallbackPrep.json.data.mode, 'offline');
    assert.equal(fallbackPrep.json.data.via, 'local-offline');
    assert.ok(fallbackPrep.json.warnings.some((w) => String(w).includes('fell back to local-offline')));

    // 宿主抛出执行错误时不得静默回退离线写盘
    rt.scriptIpc(home, {
      'project:open': { value: { status: 'opened', path: project } },
      'project:inspect-delivery-checklist': { reject: 'disk read failed on host' },
    });
    const hostErr = await runCli(['deliver', 'confirm', '--json']);
    assert.equal(hostErr.code, 4);
    assert.equal(hostErr.json.error.code, 'DELIVERY_HOST_FAILED');
  } finally {
    await stopRuntime(env);
    rt.cleanup();
    for (const d of [home, project]) await rmRetry(d);
  }
});

test('offline deliver ai-prepare (--target & --all) collects local photos/docs/URLs, Group B contexts, and chains cleanly into ai-verify', async () => {
  const root = createProject();
  try {
    // 补充 SKU 实物图 URL、购买链接与本地图片/仿真截图
    const btnSnapPath = join(root, '选型/three-pin-high-level-momentary-button/skus/yx-92892.json');
    const btnSnap = JSON.parse(readFileSync(btnSnapPath, 'utf8'));
    btnSnap.image_url = 'https://cdn.example.com/yx-92892-photo.jpg';
    btnSnap.purchase_urls = ['https://shop.example.com/item/yx-92892'];
    writeFileSync(btnSnapPath, JSON.stringify(btnSnap, null, 2));
    mkdirSync(join(root, '选型/three-pin-high-level-momentary-button/photos'), { recursive: true });
    writeFileSync(join(root, '选型/three-pin-high-level-momentary-button/photos/front.png'), SAMPLE_PNG);
    mkdirSync(join(root, 'docs/renders'), { recursive: true });
    writeFileSync(join(root, 'docs/renders/sim-preview.png'), SAMPLE_PNG);

    // 用法错误校验：缺少目标或同时传 --all 与 --target
    const missingArg = await deliver(root, ['ai-prepare']);
    assert.equal(missingArg.ok, false);
    assert.equal(missingArg.exitCode, 2);
    const conflictArg = await deliver(root, ['ai-prepare', '--all', '--target', 'checklist:pin-orientation']);
    assert.equal(conflictArg.ok, false);
    assert.equal(conflictArg.exitCode, 2);

    // 单目标 checklist:pin-orientation 准备：返回指纹、pinOrientationAudit、实物图 URL、购买链接与本机绝对路径
    const checkBefore = await deliver(root, ['check']);
    const prepPin = await deliver(root, ['ai-prepare', '--target', 'checklist:pin-orientation']);
    assert.equal(prepPin.ok, true, JSON.stringify(prepPin.error));
    assert.equal(prepPin.data.mode, 'offline');
    assert.equal(prepPin.data.targetKey, 'checklist:pin-orientation');
    assert.equal(prepPin.data.fingerprint, checkBefore.data.deliveryFingerprint);
    assert.equal(prepPin.data.canVerify, true);
    assert.ok(Array.isArray(prepPin.data.pinOrientationAudit) && prepPin.data.pinOrientationAudit.length === 3);
    assert.ok(prepPin.data.availableAssets.some((a) => a.kind === 'image' && a.url === 'https://cdn.example.com/yx-92892-photo.jpg'));
    assert.ok(prepPin.data.availableAssets.some((a) => a.kind === 'web' && a.url === 'https://shop.example.com/item/yx-92892'));
    assert.ok(prepPin.data.availableAssets.some((a) => a.kind === 'image' && a.sourcePath === '选型/three-pin-high-level-momentary-button/photos/front.png'));
    assert.ok(prepPin.data.availableAssets.some((a) => a.kind === 'image' && a.sourcePath === 'docs/renders/sim-preview.png'));
    assert.ok(prepPin.data.availableAssets.some((a) => a.kind === 'tool' && a.sourcePath === '.iterx/verification/firmware.json'));
    assert.ok(prepPin.data.localFiles.some((f) => f.absolutePath === join(realpathSync(root), 'docs/renders/sim-preview.png')));

    // 直接使用 ai-prepare 返回的 fingerprint 串联 ai-verify 通过 pin-orientation
    const verifyPin = await deliver(root, [
      'ai-verify',
      '--target', 'checklist:pin-orientation',
      '--verdict', 'passed',
      '--model', 'claude-sonnet-4-6',
      '--fingerprint', prepPin.data.fingerprint,
      '--summary', '对照实物图与 SKU 链接逐一确认 3 个模块排针方向并记录换针计划',
      '--evidence', 'image:选型/three-pin-high-level-momentary-button/photos/front.png:实测90度弯针并计划换直针',
      '--pin', 'BTN1=rework-planned',
      '--pin', 'LED1=rework-planned',
      '--pin', 'RTC1=straight-down',
    ]);
    assert.equal(verifyPin.ok, true, JSON.stringify(verifyPin.error));
    const pinItem = verifyPin.data.report.items.find((i) => i.id === 'pin-orientation');
    assert.equal(pinItem.aiVerification?.verdict, 'passed');
    assert.equal(pinItem.status, 'needs_confirmation', 'AI 核对过仍要用户确认');

    // 批量 --all 模式：覆盖全部 10 个目标且不重复膨胀每项素材表
    const prepAll = await deliver(root, ['ai-prepare', '--all']);
    assert.equal(prepAll.ok, true, JSON.stringify(prepAll.error));
    assert.equal(prepAll.data.all, true);
    assert.equal(prepAll.data.items.length, DELIVERY_CHECKLIST_ITEM_IDS.length + 3);
    assert.ok(prepAll.data.availableAssets.length > 0);
    assert.ok(prepAll.data.items.every((item) => item.availableAssets === undefined && typeof item.assetCount === 'number'));
    assert.equal(prepAll.data.pendingTargets.includes('checklist:pin-orientation'), false);

    // Group B: web-geometry 来源图纸 URL 自动汇入 availableAssets
    const board = JSON.parse(readFileSync(join(root, 'board/board.json'), 'utf8'));
    board.components[0].manufacturing.webGeometry = {
      padIds: ['1'],
      sources: [{ id: 'web-1', url: 'https://example.com/hw-483-drawing.png', title: 'HW-483 尺寸图' }],
    };
    writeJson(root, 'board/board.json', board);
    const prepWeb = await deliver(root, ['ai-prepare', '--target', 'web-geometry']);
    assert.equal(prepWeb.ok, true, JSON.stringify(prepWeb.error));
    assert.equal(prepWeb.data.canVerify, true);
    assert.ok(prepWeb.data.findings.some((f) => f.code === 'WEB_GEOMETRY_UNCONFIRMED'));
    assert.ok(prepWeb.data.availableAssets.some((a) => a.kind === 'web' && a.url === 'https://example.com/hw-483-drawing.png'));
    assert.ok(prepWeb.data.boardContext.items.length === 1);
  } finally {
    await rmRetry(root);
  }
});
