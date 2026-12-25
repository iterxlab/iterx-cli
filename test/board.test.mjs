/**
 * [INPUT]: 依赖 node:test、bridge/wire 的线格式、CLI 测试入口、MCP 工具表与假运行时（脚本化工作区 IPC）。
 * [OUTPUT]: 验证线格式与桌面端 codec 同形、board generate 经运行时以网页会话调用 project:open 与 board:generate、
 *           桌面回执完整投影（prototype 细节、boardMounting、qualityHandoff、webGeometryConfirmation、unverifiedPadAcceptance、
 *           blockingIssues、manufacturingContinuation 与非阻断 FIRMWARE_EVIDENCE / BOARD_FOOTPRINT_UPDATED warnings）、
 *           多段中文阻断码拆解（CLI-054）、CLI-060 摆放与缩放参数、桌面端拒绝的信封与退出码，以及 generate_board 的 MCP 参数投影。
 * [POS]: test 的成板回归；不跑真实成板引擎（那属于桌面端测试），只锁住 CLI 与桌面 IPC 的契约。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
/* Windows 句柄释放滞后（杀毒扫描新文件）：异步 rm 才有 EBUSY 退避重试（Node 22 的 rmSync 是 C++ 实现，忽略 maxRetries） */
const rmRetry = (d) => rm(d, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeWire, decodeWire } from '../src/bridge/wire.mjs';
import { stopRuntime } from '../src/bridge/runtime.mjs';
import { main } from '../src/cli.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { boardGenerateRequest, boardPlanRequest, summarizeBoardResult, MODES } from '../src/commands/board.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { loadDesktopContract, issues } from './helpers/desktop-contract.mjs';
import { makeFakeRuntime } from './helpers/fake-runtime.mjs';

async function setup() {
  const rt = await makeFakeRuntime({ version: '9.9.9' });
  const home = mkdtempSync(join(tmpdir(), 'iterx-board-home-'));
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-board-project-')));
  writeFileSync(join(project, 'iterx.json'), JSON.stringify({ name: 'lamp' }));
  const env = { ITERX_HOME: home, ITERX_RUNTIME_DIR: rt.dir, ITERX_NO_BRIDGE: '1' };
  return {
    rt, home, project, env,
    async cleanup() {
      await stopRuntime(env);
      rt.cleanup();
      for (const d of [home, project]) await rmRetry(d);
    },
  };
}

async function cli(argv, env) {
  let out = '';
  let err = '';
  const io = { stdout: { write: (x) => { out += x; } }, stderr: { write: (x) => { err += x; } } };
  const code = await main(argv, io, gateEnv(argv, env));
  const json = argv.includes('--json') ? JSON.parse(out.trim().split('\n').pop()) : null;
  return { code, json, out, err };
}

const file = (project, rel, kind) => ({ path: join(project, rel), relativePath: rel, kind, bytes: 10 });

test('wire: same tagged format as the desktop codec; untagged objects stay objects', () => {
  const value = { a: 1, bytes: new Uint8Array([1, 2]), when: new Date('2026-01-02T03:04:05.000Z'), m: new Map([['k', 1]]), s: new Set(['x']), list: [1, undefined], gone: undefined };
  const text = encodeWire(value);
  assert.equal(text, '{"v":{"a":1,"bytes":{"$iterxWire":"bytes","b64":"AQI="},"when":{"$iterxWire":"date","iso":"2026-01-02T03:04:05.000Z"},"m":{"$iterxWire":"map","entries":[["k",1]]},"s":{"$iterxWire":"set","values":["x"]},"list":[1,{"$iterxWire":"undefined"}]}}');
  const back = decodeWire(text);
  assert.deepEqual({ ...back, bytes: [...back.bytes] }, { a: 1, bytes: [1, 2], when: value.when, m: value.m, s: value.s, list: [1, undefined] });
  assert.deepEqual(decodeWire('{"v":{"ok":true,"files":[]}}'), { ok: true, files: [] });
  assert.equal(decodeWire('{"v":null,"u":1}'), undefined);
});

test('board generate: runs board:generate in the runtime as a workspace session and summarizes the result', async () => {
  const s = await setup();
  try {
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'board:generate': { value: {
        ok: true, mode: 'generate', generatedAt: '2026-10-24T00:00:00.000Z',
        files: [file(s.project, 'board/board.json', 'board'), file(s.project, 'board/jlc/iterxai-jlc-ready.zip', 'jlc')],
        jlcPipeline: { stages: [{ id: 'board', status: 'ready', summary: { traces: 18, drcErrors: 0 } }] },
        report: { routingCompletion: { status: 'passed', requiredNets: 6, connectedNets: 6 }, physicalConsistency: { status: 'passed', issues: [] } },
        board: { huge: true },
      } },
    });
    const r = await cli(['board', 'generate', s.project, '--process', 'single-top', '--double-sided', '--json'], s.env);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.data.host, 'runtime');
    assert.deepEqual(r.json.data.files.map((f) => f.path), ['board/board.json', 'board/jlc/iterxai-jlc-ready.zip']);
    assert.equal(r.json.data.routing.connectedNets, 6);
    assert.equal(r.json.data.board, undefined, 'full board JSON stays on disk, not in the envelope');

    const calls = s.rt.ipcCalls(s.home);
    assert.deepEqual(calls.map((c) => c.channel), ['project:open', 'board:generate']);
    assert.ok(calls.every((c) => c.session === 'fake-session'));
    assert.equal(calls[0].req.path, s.project);
    assert.match(calls[0].req.documentId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(calls[1].req, { projectPath: s.project, mode: 'generate', manufacturing: { processMode: 'single-top' }, componentSideMode: 'double-auto' });
  } finally {
    await s.cleanup();
  }
});

test('board generate: non-blocking FIRMWARE_EVIDENCE and BOARD_FOOTPRINT_UPDATED warnings pass through without triggering auto-verify', async () => {
  const s = await setup();
  try {
    const fwWarning = 'FIRMWARE_EVIDENCE: 固件编译=missing，交互仿真=not-verified，引擎不支持=1。这些是事实，不阻断制造。';
    const fpWarning = 'BOARD_FOOTPRINT_UPDATED: U1 焊盘派生自已更新封装，建议重新布线。';
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'board:generate': { value: {
        ok: true,
        mode: 'generate',
        generatedAt: '2026-11-25T00:00:00.000Z',
        boardFileVersion: 'sha256:board-v1',
        qualityEvidence: {
          path: 'board/routing-quality-evidence.json',
          fileVersion: 'sha256:ev-v1',
          boardFileVersion: 'sha256:board-v1',
          documentVersion: 'routing-quality-evidence/v1',
          inputVersions: { 'board/netlist.json': 'sha256:net-v1' },
        },
        unverifiedPadAcceptance: { required: true, accepted: true, items: [{ ref: 'U1' }] },
        files: [file(s.project, 'board/board.json', 'board'), file(s.project, 'board/jlc/iterxai-jlc-ready.zip', 'jlc')],
        jlcPipeline: { stages: [{ id: 'board', status: 'ready' }, { id: 'jlc', status: 'ready' }] },
        report: {
          routingCompletion: { status: 'passed', requiredNets: 4, connectedNets: 4 },
          physicalConsistency: { status: 'passed', issues: [] },
          routingQuality: {
            version: 'routing-quality/v1',
            state: 'complete',
            policy: 'standard',
            nextAction: 'review-and-manufacture',
            candidates: [{ id: 'c0', selected: true }],
            nets: [
              { name: 'VCC', kind: 'power', priority: 10, connected: true, componentRefs: ['U1'], missingPins: [] },
              { name: 'GND', kind: 'ground', priority: 10, connected: true, componentRefs: ['U1'], missingPins: [] },
            ],
            issues: [],
          },
        },
        warnings: [fwWarning, fpWarning],
      } },
    });

    const r = await cli(['board', 'generate', s.project, '--json'], s.env);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    assert.equal(r.json.status, 'warn');
    assert.deepEqual(r.json.data.warnings, [fwWarning, fpWarning]);
    assert.deepEqual(r.json.warnings.map((w) => w.code), ['FIRMWARE_EVIDENCE', 'BOARD_FOOTPRINT_UPDATED']);
    assert.equal(r.json.data.unverifiedPadAcceptance.accepted, true);
    assert.equal(r.json.data.qualityHandoff.version, 'board-routing-handoff/v1');
    assert.equal(r.json.data.qualityHandoff.quality.status, 'available');
    assert.equal(r.json.data.qualityHandoff.quality.state, 'complete');
    assert.equal(r.json.data.qualityHandoff.quality.unconnected.connectedNets, 2);
    // 只有 project:open 与一次 board:generate，不自动触发任何固件验收
    assert.deepEqual(s.rt.ipcCalls(s.home).map((c) => c.channel), ['project:open', 'board:generate']);
  } finally {
    await s.cleanup();
  }
});

test('board generate: preserves prototype details and boardMounting from docs/01-selection.json', async () => {
  const s = await setup();
  try {
    mkdirSync(join(s.project, 'docs'), { recursive: true });
    writeFileSync(join(s.project, 'docs/01-selection.json'), JSON.stringify({
      items: [
        { source: 'catalog', id: 'esp32-s3', instance_id: 'U1', qty: 1 },
        { source: 'virtual_design', instance_id: 'OLED1', model: 'SSD1306', kind: 'display', qty: 1, board_mounting: { mode: 'off_board', reason: '贴外壳面板', detail: '4P 排线引出' } },
        { source: 'catalog', id: 'btn-1', instance_id: 'SW1', qty: 1, board_mounting: 'off_board' },
      ],
    }));
    const proto = {
      candidateCount: 4,
      exploredNodes: 120,
      routing: 'not-performed',
      receiptPath: 'design/prototype-receipt.json',
      nominalGeometryRefs: ['OLED1'],
      nominalGeometryEdits: [{ ref: 'OLED1', file: '选型/OLED1/part.json', template: { widthMm: null } }],
      ercErrors: [{ code: 'ERC_UNCONNECTED_POWER', message: 'U1 VCC missing source', location: 'U1.VCC', fix: 'connect 3V3' }],
      exposedPortGaps: [{ ref: 'U1', part: 'USB-C', edge: 'bottom', offEdgeMm: 4.2, facingInward: true }],
      padRuleConflicts: [{ ref: 'U2', pad: '1', actualMm: 0.1, requiredMm: 0.15 }],
      padRuleNote: 'U2 焊盘间距小于当前板规则',
      pinChanges: [{ signalId: 'sig_led', symbol: 'LED_PIN', from: 'D2', to: 'D5' }],
      simulationEvidence: '仿真证据已失效，需要重新验收 simulation',
      facts: ['PROTOTYPE_ADJUST: moved U1 by 2mm'],
      stageTimingsMs: { hostPrepare: 12, total: 85 },
    };
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'board:generate': { value: {
        ok: true,
        mode: 'prototype',
        generatedAt: '2026-11-25T00:00:00.000Z',
        files: [file(s.project, 'board/board.json', 'board'), file(s.project, 'design/prototype-receipt.json', 'prototype-receipt')],
        prototype: proto,
      } },
    });

    const r = await cli(['board', 'generate', s.project, '--mode', 'prototype', '--json'], s.env);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.deepEqual(r.json.data.prototype, proto);
    assert.deepEqual(r.json.data.boardMounting, [
      { ref: 'U1', placement: 'on_board' },
      { ref: 'OLED1', placement: 'off_board', reason: '贴外壳面板', detail: '4P 排线引出' },
      { ref: 'SW1', placement: 'off_board' },
    ]);

    // 人类可读输出简洁清晰且不崩溃
    const human = await cli(['board', 'generate', s.project, '--mode', 'prototype'], s.env);
    assert.equal(human.code, 0);
    assert.match(human.out, /prototype: 4 candidate\(s\)/);
    assert.match(human.out, /pinChanges: 1 signal\(s\) reassigned/);
    assert.match(human.out, /nominalGeometry: OLED1/);
    assert.match(human.out, /ercErrors: 1/);
    assert.match(human.out, /exposedPortGaps: 1/);
    assert.match(human.out, /padRuleConflicts: 1/);
    assert.match(human.out, /mounting: 1 on-board, 2 off-board/);
  } finally {
    await s.cleanup();
  }
});

test('board generate: manufacturing gate preserves continuation, webGeometryConfirmation, unverifiedPadAcceptance, blockingIssues and exits 4', async () => {
  const s = await setup();
  try {
    const drcIssues = Array.from({ length: 14 }, (_, i) => ({
      domain: 'DRC',
      code: `DRC_CLEARANCE_${i}`,
      severity: 'error',
      message: `trace clearance violation #${i}`,
      location: `net-${i}`,
      path: 'board/board.json',
      fix: 'widen spacing',
    }));
    drcIssues.push({ domain: 'DRC', code: 'DRC_SILK', severity: 'warn', message: 'silk overlap' });

    const webConfirm = {
      required: true,
      confirmed: false,
      items: [{ ref: 'U1', part: 'esp32', sources: [{ url: 'https://example.com/ds.pdf' }] }],
    };
    const padAccept = { required: true, accepted: false, items: [{ ref: 'TFT1' }] };
    const continuation = {
      status: 'blocked',
      boardSaved: true,
      blockedTargets: [{ target: 'gerber', blockers: ['web-pad-geometry-unconfirmed'], errors: ['web pad needs confirmation'], warnings: [] }],
      continuation: 'await-user-confirmation',
      instruction: '请用户在打板页核对来源链接并确认后再生成下单文件。',
    };

    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'board:generate': { value: {
        ok: false,
        mode: 'generate',
        generatedAt: '2026-11-25T00:00:00.000Z',
        files: [file(s.project, 'board/board.json', 'board')],
        board: { drcResult: { issues: drcIssues } },
        manufacturingContinuation: continuation,
        webGeometryConfirmation: webConfirm,
        unverifiedPadAcceptance: padAccept,
        error: {
          code: 'JLC_PREFLIGHT_FAILED',
          message: 'JLC_PREFLIGHT_FAILED targets=gerber blockers=web-pad-geometry-unconfirmed',
          blockers: ['web-pad-geometry-unconfirmed'],
          errors: ['gerber: 网络来源焊盘待确认'],
          warnings: ['FIRMWARE_EVIDENCE: 固件编译=current，交互仿真=not-verified'],
          targets: [{ target: 'gerber', blockers: ['web-pad-geometry-unconfirmed'], errors: ['网络来源焊盘待确认'], warnings: [] }],
        },
      } },
    });

    const r = await cli(['board', 'generate', s.project, '--json'], s.env);
    assert.equal(r.code, 4);
    assert.equal(r.json.error.code, 'web-pad-geometry-unconfirmed');
    assert.match(r.json.error.fix, /webGeometryConfirmation|resume-manufacturing/);
    assert.deepEqual(r.json.error.details.errors, ['gerber: 网络来源焊盘待确认']);
    assert.deepEqual(r.json.data.files.map((f) => f.path), ['board/board.json']);
    assert.equal(r.json.data.board, undefined, 'full board stays on disk');
    assert.deepEqual(r.json.data.manufacturingContinuation, continuation);
    assert.deepEqual(r.json.data.webGeometryConfirmation, webConfirm);
    assert.deepEqual(r.json.data.unverifiedPadAcceptance, padAccept);
    assert.equal(r.json.data.blockingIssues.length, 14, 'every blocking issue is listed');
    assert.equal(r.json.data.omittedBlockingIssues, undefined);
    assert.equal(r.json.data.blockingIssues[0].code, 'DRC_CLEARANCE_0');
    assert.deepEqual(r.json.data.warnings, ['FIRMWARE_EVIDENCE: 固件编译=current，交互仿真=not-verified']);
  } finally {
    await s.cleanup();
  }
});

test('summarizeBoardResult: a desktop that trimmed its list is completed from the board it returned', () => {
  const issues = Array.from({ length: 14 }, (_, k) => ({ domain: 'DRC', code: `DRC_${k}`, severity: 'error', message: `m${k}` }));
  const base = { ok: false, mode: 'generate', files: [], blockingIssues: issues.slice(0, 12), omittedBlockingIssues: 2 };
  const full = summarizeBoardResult('/p', { ...base, board: { drcResult: { issues } } });
  assert.equal(full.blockingIssues.length, 14);
  assert.equal(full.omittedBlockingIssues, undefined);
  const trimmed = summarizeBoardResult('/p', base);
  assert.equal(trimmed.blockingIssues.length, 12);
  assert.equal(trimmed.omittedBlockingIssues, 2, 'when the rest is not in the receipt, say how many are missing');
});

test('board generate: a desktop rejection surfaces its controlled code once, with the next step', async () => {
  const s = await setup();
  try {
    s.rt.scriptIpc(s.home, { 'board:generate': { reject: 'Error: PROTOTYPE_REQUIRED: 初版回执过期；请重新采用初版。' } });
    const r = await cli(['board', 'generate', s.project, '--json'], s.env);
    assert.equal(r.code, 4);
    assert.equal(r.json.error.code, 'PROTOTYPE_REQUIRED');
    assert.equal(r.json.error.message, '初版回执过期；请重新采用初版。');
    assert.match(r.json.error.fix, /--mode prototype/);
  } finally {
    await s.cleanup();
  }
});

test('board generate: bad flags are usage errors and nothing is invoked', async () => {
  const s = await setup();
  try {
    for (const argv of [['board'], ['board', 'route'], ['board', 'generate', '--mode', 'connection'], ['board', 'generate', '--process', 'triple']]) {
      const r = await cli([...argv, '--json'], s.env);
      assert.equal(r.code, 2, argv.join(' '));
    }
    assert.deepEqual(s.rt.ipcCalls(s.home), []);
  } finally {
    await s.cleanup();
  }
});

test('mcp: generate_board projects its arguments onto `iterx board generate`', () => {
  const tool = TOOLS.find((t) => t.name === 'generate_board');
  assert.equal(tool.command, 'board');
  assert.deepEqual(tool.toArgv({ mode: 'prototype', process: 'double', doubleSided: true, handoffOnly: true }), ['generate', '--mode=prototype', '--process=double', '--double-sided', '--resume-manufacturing=true']);
  assert.deepEqual(tool.toArgv({ mode: 'prototype', prototypePlacement: 'search' }), ['generate', '--mode=prototype', '--prototype-placement=search']);
  assert.deepEqual(tool.toArgv({ mode: 'plan', outlines: [{ id: 'a' }], planningPlacement: 'search' }), ['generate', '--mode=plan', '--planning-placement=search', '--outlines=[{"id":"a"}]']);
  assert.deepEqual(tool.toArgv({}), ['generate']);
});

test('board generate: same IPC projection as the desktop generate_board tool (layout autoroutes, placement search, resume manufacturing), no CLI lock', async () => {
  const s = await setup();
  try {
    const result = { ok: true, mode: 'layout', generatedAt: '2026-11-09T00:00:00.000Z', files: [file(s.project, 'board/board.json', 'board')] };
    s.rt.scriptIpc(s.home, { 'board:generate': { value: result } });
    for (const argv of [['--mode', 'layout'], ['--mode', 'prototype', '--prototype-placement', 'search'], ['--mode', 'board', '--resume-manufacturing', 'true'], ['--mode', 'board', '--resume-manufacturing'], ['--handoff-only']]) {
      const r = await cli(['board', 'generate', s.project, ...argv, '--json'], s.env);
      assert.equal(r.code, 0, `${argv.join(' ')}: ${JSON.stringify(r.json)}`);
    }
    const reqs = s.rt.ipcCalls(s.home).filter((c) => c.channel === 'board:generate').map((c) => c.req);
    assert.deepEqual(reqs, [
      { projectPath: s.project, mode: 'layout', autoroute: true },
      { projectPath: s.project, mode: 'prototype', prototypePlacement: 'search' },
      { projectPath: s.project, mode: 'board', step: 'manufacturing', handoffOnly: true },
      { projectPath: s.project, mode: 'board', step: 'manufacturing', handoffOnly: true },
      { projectPath: s.project, mode: 'generate', step: 'manufacturing', handoffOnly: true },
    ]);
    assert.equal(existsSync(join(s.project, '.iterx')), false, 'the host write queue owns .iterx/project.lock; the CLI must not take it');
  } finally {
    await s.cleanup();
  }
});

test('board generate --mode plan: read-only board:plan-space with outlines and placement, nothing generated', async () => {
  const s = await setup();
  try {
    const plan = { status: 'feasible', scope: 'pcb-contour-placement-proposal', inputDigest: 'a'.repeat(64), files: [], adopted: false, routingVerified: false, manufacturingVerified: false, optimalityProven: false, lockedRefs: [], issues: [], candidates: [{ id: 'round', status: 'feasible', layouts: [{}] }], nextAction: 'write boardOutline, then prototype search' };
    s.rt.scriptIpc(s.home, { 'board:plan-space': { value: plan } });
    const outlines = [{ id: 'round', outline: { kind: 'circle' } }];
    writeFileSync(join(s.project, 'outlines.json'), JSON.stringify({ outlines }));
    const r = await cli(['board', 'generate', s.project, '--mode', 'plan', '--outlines-file', join(s.project, 'outlines.json'), '--planning-placement', 'search', '--json'], s.env);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.data.status, 'feasible');
    assert.equal(r.json.data.adopted, false);
    const calls = s.rt.ipcCalls(s.home);
    assert.deepEqual(calls.map((c) => c.channel), ['project:open', 'board:plan-space']);
    const { requestId, ...req } = calls[1].req;
    assert.match(requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(req, { projectPath: s.project, outlines, placement: 'search' });
  } finally {
    await s.cleanup();
  }
});

test('board generate: plan/generate option conflicts are usage errors; a held project lock is environment (3)', async () => {
  const s = await setup();
  try {
    for (const argv of [['--mode', 'plan', '--resume-manufacturing'], ['--mode', 'plan', '--prototype-placement', 'search'], ['--outlines', '[]'], ['--planning-placement', 'search'], ['--prototype-placement', 'nowhere'], ['--resume-manufacturing=maybe'], ['--mode', 'plan', '--outlines', '{}']]) {
      const r = await cli(['board', 'generate', s.project, ...argv, '--json'], s.env);
      assert.equal(r.code, 2, `${argv.join(' ')}: ${JSON.stringify(r.json)}`);
    }
    assert.deepEqual(s.rt.ipcCalls(s.home), []);
    s.rt.scriptIpc(s.home, { 'board:generate': { reject: 'Error: PROJECT_LOCKED: /p/.iterx/project.lock is held by another iterx process (pid 7)' } });
    const locked = await cli(['board', 'generate', s.project, '--json'], s.env);
    assert.equal(locked.code, 3);
    assert.equal(locked.json.error.code, 'PROJECT_LOCKED');
  } finally {
    await s.cleanup();
  }
});

const DESKTOP = process.env.ITERX_DESKTOP_REPO;
test('contract: board:generate / board:plan-space requests match the desktop IPC schemas', { skip: DESKTOP ? false : 'set ITERX_DESKTOP_REPO=<iterxAI checkout>' }, async () => {
  const c = await loadDesktopContract(DESKTOP);
  assert.ok(c);
  const root = '/p/lamp';
  for (const o of [
    { mode: 'layout' },
    { mode: 'layout', layoutPlacement: 'adjust' },
    { mode: 'prototype', prototypePlacement: 'search' },
    { mode: 'prototype', prototypePlacement: 'adjust', outlineScale: 1.1 },
    { mode: 'board', resumeManufacturing: true },
    { mode: 'reroute', process: 'single-top', doubleSided: true },
  ]) {
    assert.equal(issues(c.BoardGenerateReqSchema.strict(), boardGenerateRequest(root, o)), null, JSON.stringify(o));
  }
  assert.equal(issues(c.BoardSpacePlanReqSchema, boardPlanRequest(root, { planningPlacement: 'search' })), null);
  assert.equal(issues(c.BoardSpacePlanReqSchema, boardPlanRequest(root, { planningPlacement: 'adjust', outlineScales: [1.05, 1.1, 1.2] })), null);
  for (const m of MODES.filter((x) => x !== 'plan')) assert.ok(c.BoardGenerateReqSchema.shape.mode.removeDefault().options.includes(m), m);
});

test('CLI-054: board generate extracts stable machine error.code from multi-code/multi-line Chinese blockers and maps PLACEMENT_CONSTRAINTS_INFEASIBLE to --mode plan guidance', async () => {
  const s = await setup();
  try {
    const blockedLine = 'PROTOTYPE_BLOCKED: PLACEMENT_CONSTRAINTS_INFEASIBLE: 有界搜索未找到满足机械硬约束的候选：组合搜索在 3000 个节点内未找到候选';
    const reusedLine = 'PROTOTYPE_FAILURE_REUSED: 这次的计算输入与上次失败逐项相同，已直接返回上次结论。';
    s.rt.scriptIpc(s.home, {
      'board:generate': {
        value: {
          ok: false,
          mode: 'prototype',
          generatedAt: '2026-11-24T11:47:29.775Z',
          files: [],
          error: {
            code: 'PROTOTYPE_BLOCKED',
            message: `${blockedLine}\n${reusedLine}`,
            blockers: [`${blockedLine}\n${reusedLine}`],
            errors: [`${blockedLine}\n${reusedLine}`],
            warnings: [],
            targets: [],
          },
        },
      },
    });
    const r1 = await cli(['board', 'generate', s.project, '--mode', 'prototype', '--json'], s.env);
    assert.equal(r1.code, 4);
    assert.equal(r1.json.error.code, 'PLACEMENT_CONSTRAINTS_INFEASIBLE');
    assert.doesNotMatch(r1.json.error.code, /\s|[\u4e00-\u9fff]/);
    assert.match(r1.json.error.message, /^有界搜索未找到满足机械硬约束的候选/);
    assert.match(r1.json.error.message, /PROTOTYPE_FAILURE_REUSED/);
    assert.match(r1.json.error.fix, /--mode plan/);
    assert.match(r1.json.error.fix, /boardOutline/);

    // 短码 kebab-case 门禁（如 unverified-pad-geometry）同样原样保留短码并给针对性指引
    s.rt.scriptIpc(s.home, {
      'board:generate': {
        value: {
          ok: false,
          mode: 'generate',
          generatedAt: '2026-11-24T11:48:00.000Z',
          files: [file(s.project, 'board/board.json', 'board')],
          error: {
            code: 'JLC_PREFLIGHT_FAILED',
            message: 'JLC_PREFLIGHT_FAILED: unverified-pad-geometry',
            blockers: ['unverified-pad-geometry'],
            errors: ['TFT1 (yx-94535): pad coordinates are estimate'],
            warnings: [],
            targets: ['gerber'],
          },
        },
      },
    });
    const r2 = await cli(['board', 'generate', s.project, '--json'], s.env);
    assert.equal(r2.code, 4);
    assert.equal(r2.json.error.code, 'unverified-pad-geometry');
    assert.match(r2.json.error.fix, /verified|layout/);
  } finally {
    await s.cleanup();
  }
});

test('CLI-060: board generate and MCP generate_board accept desktop adjust placement, outlineScale, outlineScales and layoutPlacement', async () => {
  const s = await setup();
  try {
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { ok: true } },
      'board:generate': {
        value: {
          ok: true, mode: 'prototype', generatedAt: '2026-11-24T00:00:00Z',
          files: [file(s.project, 'board/board.json', 'board')],
          jlcPipeline: { stages: [] },
        },
      },
      'board:plan-space': {
        value: {
          status: 'feasible', scope: 'pcb-contour-placement-proposal', inputDigest: 'a'.repeat(64),
          files: [], adopted: false, routingVerified: false, manufacturingVerified: false, optimalityProven: false,
          lockedRefs: [], issues: [], candidates: [{ id: 'scale-1.1', status: 'feasible', layouts: [] }],
        },
      },
    });

    const protoAdjust = await cli(['board', 'generate', s.project, '--mode', 'prototype', '--prototype-placement', 'adjust', '--outline-scale', '1.1', '--json'], s.env);
    assert.equal(protoAdjust.code, 0, JSON.stringify(protoAdjust.json));

    const layoutAdjust = await cli(['board', 'generate', s.project, '--mode', 'layout', '--layout-placement', 'adjust', '--json'], s.env);
    assert.equal(layoutAdjust.code, 0, JSON.stringify(layoutAdjust.json));

    const planAdjust = await cli(['board', 'generate', s.project, '--mode', 'plan', '--planning-placement', 'adjust', '--outline-scales', '[1.05,1.1,1.2]', '--json'], s.env);
    assert.equal(planAdjust.code, 0, JSON.stringify(planAdjust.json));

    // outline-scale without adjust is a usage error, matching desktop generate_board
    const badScale = await cli(['board', 'generate', s.project, '--mode', 'prototype', '--prototype-placement', 'search', '--outline-scale', '1.1', '--json'], s.env);
    assert.equal(badScale.code, 2, JSON.stringify(badScale.json));

    const calls = s.rt.ipcCalls(s.home).filter((c) => c.channel !== 'project:open');
    assert.equal(calls[0].req.prototypePlacement, 'adjust');
    assert.equal(calls[0].req.outlineScale, 1.1);
    assert.equal(calls[1].req.layoutPlacement, 'adjust');
    assert.equal(calls[2].req.placement, 'adjust');
    assert.deepEqual(calls[2].req.outlineScales, [1.05, 1.1, 1.2]);

    const tool = TOOLS.find((t) => t.name === 'generate_board');
    assert.ok(tool.inputSchema.properties.prototypePlacement.enum.includes('adjust'));
    assert.ok(tool.inputSchema.properties.planningPlacement.enum.includes('adjust'));
    assert.deepEqual(
      tool.toArgv({ mode: 'prototype', prototypePlacement: 'adjust', outlineScale: 1.15 }),
      ['generate', '--mode=prototype', '--prototype-placement=adjust', '--outline-scale=1.15'],
    );
  } finally {
    await s.cleanup();
  }
});

test('board generate explicitly distinguishes prototype-only, routed, and jlc-ready in JSON data (boardStatus/traceCount/jlcReady)', async () => {
  const s = await setup();
  try {
    // 1. prototype mode -> always prototype-only (traceCount 0, jlcReady false) even if stale jlc zip exists on disk
    mkdirSync(join(s.project, 'board', 'jlc'), { recursive: true });
    writeFileSync(join(s.project, 'board', 'jlc', 'iterxai-jlc-ready.zip'), 'stale-zip');
    writeFileSync(join(s.project, 'board', 'board.json'), JSON.stringify({ traces: [], vias: [] }));
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'board:generate': {
        value: {
          ok: true,
          mode: 'prototype',
          generatedAt: '2026-12-04T00:00:00.000Z',
          files: [file(s.project, 'board/board.json', 'board')],
          prototype: { candidateCount: 2, routing: 'not-performed' },
        },
      },
    });
    const proto = await cli(['board', 'generate', s.project, '--mode', 'prototype', '--json'], s.env);
    assert.equal(proto.code, 0);
    assert.equal(proto.json.data.boardStatus, 'prototype-only');
    assert.equal(proto.json.data.traceCount, 0);
    assert.equal(proto.json.data.jlcReady, false);

    // 2. layout mode with traces > 0 but no JLC zip written -> routed (jlcReady false, ignoring stale zip on disk)
    writeFileSync(join(s.project, 'board', 'board.json'), JSON.stringify({ traces: [{ id: 't1' }, { id: 't2' }, { id: 't3' }], vias: [], drcResult: { issues: [] } }));
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'board:generate': {
        value: {
          ok: true,
          mode: 'layout',
          generatedAt: '2026-12-04T00:01:00.000Z',
          files: [file(s.project, 'board/board.json', 'board')],
          jlcPipeline: { stages: [{ id: 'board', status: 'ready', summary: { traces: 3, drcErrors: 0 } }] },
          report: { routingCompletion: { status: 'passed', requiredNets: 2, connectedNets: 2 } },
        },
      },
    });
    const routed = await cli(['board', 'generate', s.project, '--mode', 'layout', '--json'], s.env);
    assert.equal(routed.code, 0);
    assert.equal(routed.json.data.boardStatus, 'routed');
    assert.equal(routed.json.data.traceCount, 3);
    assert.equal(routed.json.data.jlcReady, false);

    // 3. generate mode with traces > 0, 0 DRC errors, and JLC zip written -> jlc-ready (jlcReady true)
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'board:generate': {
        value: {
          ok: true,
          mode: 'generate',
          generatedAt: '2026-12-04T00:02:00.000Z',
          files: [file(s.project, 'board/board.json', 'board'), file(s.project, 'board/jlc/iterxai-jlc-ready.zip', 'jlc')],
          jlcPipeline: { stages: [{ id: 'board', status: 'ready', summary: { traces: 12, drcErrors: 0 } }, { id: 'jlc', status: 'ready' }] },
          report: { routingCompletion: { status: 'passed', requiredNets: 4, connectedNets: 4 } },
        },
      },
    });
    const jlc = await cli(['board', 'generate', s.project, '--json'], s.env);
    assert.equal(jlc.code, 0);
    assert.equal(jlc.json.data.boardStatus, 'jlc-ready');
    assert.equal(jlc.json.data.traceCount, 12);
    assert.equal(jlc.json.data.jlcReady, true);

    // 4. generate mode returning 0 traces must still report prototype-only (never routed/jlc-ready)
    writeFileSync(join(s.project, 'board', 'board.json'), JSON.stringify({ traces: [], vias: [] }));
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'board:generate': {
        value: {
          ok: true,
          mode: 'generate',
          generatedAt: '2026-12-04T00:03:00.000Z',
          files: [file(s.project, 'board/board.json', 'board'), file(s.project, 'board/jlc/iterxai-jlc-ready.zip', 'jlc')],
          jlcPipeline: { stages: [{ id: 'board', status: 'ready', summary: { traces: 0, drcErrors: 0 } }] },
        },
      },
    });
    const zeroTraces = await cli(['board', 'generate', s.project, '--json'], s.env);
    assert.equal(zeroTraces.code, 0);
    assert.equal(zeroTraces.json.data.boardStatus, 'prototype-only');
    assert.equal(zeroTraces.json.data.traceCount, 0);
    assert.equal(zeroTraces.json.data.jlcReady, false);
  } finally {
    await s.cleanup();
  }
});
