/**
 * [INPUT]: 依赖 node:test、CLI 测试入口、协议 3 假运行时（脚本化工作区 IPC）与 ITERX_DESKTOP_REPO 跨仓桌面端 Zod Schema。
 * [OUTPUT]: 验证 iterx assembly prepare|read|inspect|simulate|generate|undo|candidates|preview-candidate|installation-choices|inspect-installation|standard-parts
 *           经工作区会话调用对应桌面/运行时 IPC 通道、V3 代码包按需经 product-cad:prepare-source 冻结 source、
 *           生成无失败冲突返回 0、存在失败冲突返回退出码 4 (ASSEMBLY_CHECK_FAILED)、标准件库搜索排序与配孔规格 holeSpec（含 set-screw 警示与英制隔离）、
 *           锁与宿主拒绝分类、参数错误返回 2，以及全部请求体与桌面端严格 IPC Schema 同形。
 * [POS]: test 的三维结构、装配与标准件命令回归；三维引擎在桌面/运行时宿主执行，此处锁住 CLI 与 IPC 的契约。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { stopRuntime } from '../src/bridge/runtime.mjs';
import { main } from '../src/cli.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { loadDesktopContract, issues } from './helpers/desktop-contract.mjs';
import { makeFakeRuntime } from './helpers/fake-runtime.mjs';

const rmRetry = (d) => rm(d, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
const HEX64_A = 'a'.repeat(64);
const HEX64_B = 'b'.repeat(64);
const CTX_HANDLE = 'ctx_0123456789abcdefghijkl';

async function setup() {
  const rt = await makeFakeRuntime({ version: '9.9.9' });
  const home = mkdtempSync(join(tmpdir(), 'iterx-assembly-home-'));
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-assembly-project-')));
  writeFileSync(join(project, 'iterx.json'), JSON.stringify({ name: 'enclosure-demo' }));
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

async function cli(argv, env, cwd) {
  let out = '';
  const io = { stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } };
  const args = cwd ? ['--cwd', cwd, ...argv] : argv;
  const code = await main(args, io, gateEnv(args, env));
  return { code, json: JSON.parse(out.trim().split('\n').pop()) };
}

/** 补充加载 desktop-contract.mjs 尚未导出的装配/标准件 IPC Schema（不改共享 helper）。 */
async function loadExtraAssemblySchemas(repo) {
  const require = createRequire(path.join(repo, 'apps/desktop/package.json'));
  const { build } = require(require.resolve('esbuild', { paths: [path.dirname(require.resolve('vite'))] }));
  const ipc = path.join(repo, 'packages/shared/src/ipc');
  const built = await build({
    absWorkingDir: repo,
    stdin: {
      contents: [
        "export { ProductAssemblyCandidatePreviewRequestSchema } from '../product-assembly/schema.ts';",
        "export { ProductInstallationChoicesReadReqSchema } from './product-installation-choices.ts';",
        "export { ProductLibraryInspectionReqSchema } from './product-library-inspection.ts';",
        "export { StandardFamilyGetReqSchema } from '../standard-parts/schema.ts';",
      ].join('\n'),
      resolveDir: ipc,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
}

test('assembly prepare / read / inspect / simulate invoke the exact workspace IPC channels without holding a CLI lock', async () => {
  const s = await setup();
  try {
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'product-assembly:prepare': { value: { contextHandle: CTX_HANDLE, inputDigest: HEX64_A, cadFactsDigest: HEX64_B, version: null, cadRuntime: { status: 'ready', message: 'ok', nextAction: 'apply' }, modules: [] } },
      'product-assembly:read': { value: { version: 'v1', stale: false, assembly: { units: 'mm', modules: [] } } },
      'product-assembly:inspect': { value: { version: 'v1', stale: false, interference: { status: 'passed', issues: [], allowed: [] } } },
      'product-assembly:simulate': { value: { status: 'passed', reports: [{ id: 'gravity-tip', status: 'passed' }] } },
    });

    const prep = await cli(['assembly', 'prepare', '--json'], s.env, s.project);
    assert.equal(prep.code, 0, JSON.stringify(prep.json));
    assert.equal(prep.json.data.host, 'runtime');
    assert.equal(prep.json.data.contextHandle, CTX_HANDLE);

    const rd = await cli(['assembly', 'read', '--json'], s.env, s.project);
    assert.equal(rd.code, 0, JSON.stringify(rd.json));
    assert.equal(rd.json.data.version, 'v1');

    const ins = await cli(['assembly', 'inspect', '--json'], s.env, s.project);
    assert.equal(ins.code, 0, JSON.stringify(ins.json));
    assert.equal(ins.json.data.interference.status, 'passed');

    const sim = await cli(['assembly', 'simulate', '--json'], s.env, s.project);
    assert.equal(sim.code, 0, JSON.stringify(sim.json));
    assert.equal(sim.json.data.reports[0].id, 'gravity-tip');

    const calls = s.rt.ipcCalls(s.home).filter((c) => c.channel !== 'project:open');
    assert.deepEqual(calls.map((c) => c.channel), [
      'product-assembly:prepare',
      'product-assembly:read',
      'product-assembly:inspect',
      'product-assembly:simulate',
    ]);
    assert.deepEqual(calls[0].req, { projectPath: s.project });
    assert.deepEqual(calls[1].req, { projectPath: s.project });
    assert.equal(calls[2].req.projectPath, s.project);
    assert.match(calls[2].req.requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(calls[3].req, { projectPath: s.project });
    assert.equal(existsSync(join(s.project, '.iterx')), false, 'CLI must not hold .iterx/project.lock');
  } finally {
    await s.cleanup();
  }
});

test('assembly undo / candidates / preview-candidate / installation-choices / inspect-installation invoke the exact runtime IPC channels', async () => {
  const s = await setup();
  try {
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'product-assembly:undo': { value: { version: 'v0', stale: false, assembly: null } },
      'product-assembly:candidates': {
        value: {
          candidates: [{ id: 'slim-box', direction: 'minimalist', chosen: true, designSha256: HEX64_A }],
          chosenId: 'slim-box',
          sha256: HEX64_B,
        },
      },
      'product-assembly:preview-candidate': {
        value: {
          candidateId: 'slim-box',
          direction: 'minimalist',
          chosen: true,
          designSha256: HEX64_A,
          candidatesSha256: HEX64_B,
          savedVersion: 'v1',
          previewHandle: 'pv_0123456789abcdefghijkl',
          interference: { status: 'passed', issues: [], allowed: [] },
        },
      },
      'product-assembly:installation-choices-read': {
        value: {
          document: { version: 2, choices: [{ id: 'ch-pcb', instanceIds: ['carrier', 'shell'] }] },
          version: HEX64_A,
          sourceVersion: HEX64_A,
          stale: false,
        },
      },
      'product-assembly:read': { value: { version: 'v2', stale: false, assembly: null } },
      'product-assembly:inspect-installation': {
        value: {
          policy: 'project-library-inspection-v1',
          snapshotKey: HEX64_A,
          version: 'v2',
          inputDigest: HEX64_B,
          relationsVersion: HEX64_A,
          status: 'passed',
          checks: [{ id: 'chk-1', choiceId: 'ch-pcb', targetIds: ['carrier', 'shell'], kind: 'fastener-stack', status: 'passed', gaps: [] }],
          notCovered: [],
        },
      },
    });

    const undone = await cli(['assembly', 'undo', '--json'], s.env, s.project);
    assert.equal(undone.code, 0, JSON.stringify(undone.json));
    assert.equal(undone.json.data.version, 'v0');

    const cands = await cli(['assembly', 'candidates', '--json'], s.env, s.project);
    assert.equal(cands.code, 0, JSON.stringify(cands.json));
    assert.equal(cands.json.data.chosenId, 'slim-box');
    assert.equal(cands.json.data.candidates.length, 1);

    const prev = await cli(['assembly', 'preview-candidate', '--candidate-id', 'slim-box', '--json'], s.env, s.project);
    assert.equal(prev.code, 0, JSON.stringify(prev.json));
    assert.equal(prev.json.data.candidateId, 'slim-box');
    assert.equal(prev.json.data.previewHandle, 'pv_0123456789abcdefghijkl');

    const choices = await cli(['assembly', 'installation-choices', '--json'], s.env, s.project);
    assert.equal(choices.code, 0, JSON.stringify(choices.json));
    assert.equal(choices.json.data.document.choices.length, 1);

    // 省略 --expected-version 时自动先读 product-assembly:read 拿当前版本
    const inspAuto = await cli(['assembly', 'inspect-installation', '--choice-ids', 'ch-pcb', '--json'], s.env, s.project);
    assert.equal(inspAuto.code, 0, JSON.stringify(inspAuto.json));
    assert.equal(inspAuto.json.data.status, 'passed');
    assert.equal(inspAuto.json.data.checks.length, 1);

    // 显式传 --expected-version 时不再多调 product-assembly:read
    const inspExplicit = await cli(['assembly', 'inspect-installation', '--expected-version', 'v2', '--json'], s.env, s.project);
    assert.equal(inspExplicit.code, 0, JSON.stringify(inspExplicit.json));

    const calls = s.rt.ipcCalls(s.home).filter((c) => c.channel !== 'project:open');
    assert.deepEqual(calls.map((c) => c.channel), [
      'product-assembly:undo',
      'product-assembly:candidates',
      'product-assembly:preview-candidate',
      'product-assembly:installation-choices-read',
      'product-assembly:read',
      'product-assembly:inspect-installation',
      'product-assembly:inspect-installation',
    ]);
    assert.deepEqual(calls[0].req, { projectPath: s.project });
    assert.deepEqual(calls[1].req, { projectPath: s.project });
    assert.deepEqual(calls[2].req, { projectPath: s.project, candidateId: 'slim-box' });
    assert.deepEqual(calls[3].req, { projectPath: s.project });
    assert.equal(calls[5].req.projectPath, s.project);
    assert.equal(calls[5].req.expectedVersion, 'v2');
    assert.deepEqual(calls[5].req.choiceIds, ['ch-pcb']);
    assert.match(calls[5].req.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(calls[6].req.expectedVersion, 'v2');
    assert.equal(calls[6].req.choiceIds, undefined);
  } finally {
    await s.cleanup();
  }
});

test('assembly standard-parts: lists/filters with enclosure-screw ranking, set-screw warning, and enriches --id with fastener holeSpec', async () => {
  const s = await setup();
  try {
    const holes = {
      schemaVersion: 1,
      source: 'iso-273',
      clearance: { M3: { close: 3.2, normal: 3.4, loose: 3.6 } },
      tap: { M3: { soft: 2.5, hard: 2.5 } },
    };
    const snapshot = {
      version: 'std-v1',
      families: [
        {
          id: 'iso-4026', standard: 'ISO 4026', category: 'screw', shape: 'set-screw',
          title: { en: 'Hexagon socket set screws', zh: '内六角平端紧定螺钉' },
          aliases: ['DIN 913'], sources: ['iso'], sizes: [{ size: 'M3' }], conflicts: 0, origin: 'builtin',
        },
        {
          id: 'iso-4762', standard: 'ISO 4762', category: 'screw', shape: 'socket-head-screw',
          title: { en: 'Hexagon socket head cap screws', zh: '内六角圆柱头螺钉' },
          aliases: ['DIN 912'], sources: ['iso'], sizes: [{ size: 'M3' }, { size: 'M4' }], conflicts: 0, origin: 'builtin',
        },
        {
          id: 'data-only-screw', standard: null, category: 'screw', shape: null,
          title: { en: 'Unplaceable data-only screw' },
          aliases: [], sources: ['vendor'], sizes: [{ size: 'M3' }], conflicts: 0, origin: 'builtin',
        },
        {
          id: 'ruthex-m3', standard: null, category: 'insert', shape: 'heat-insert',
          title: { en: 'Heat-set brass insert', zh: '热熔铜螺母' },
          aliases: ['M3'], sources: ['ruthex'], sizes: [{ size: 'M3' }], conflicts: 0, origin: 'builtin',
        },
      ],
      hidden: [],
      sources: [],
      holes,
    };
    const iso4762Family = {
      id: 'iso-4762', standard: 'ISO 4762', category: 'screw', shape: 'socket-head-screw',
      title: { en: 'Hexagon socket head cap screws', zh: '内六角圆柱头螺钉' },
      aliases: ['DIN 912'], sources: ['iso'],
      length: { kind: 'series', values: [6, 8, 10, 12] },
      sizes: [
        { size: 'M3', dims: { d: 3, dk: 5.5, k: 3, s: 2.5 }, conflicts: [] },
        { size: '#4-40', dims: { d: 2.84, dk: 4.65, k: 2.84 }, conflicts: [] },
      ],
    };

    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'standard-parts:list': { value: snapshot },
      'standard-parts:get': { value: { entry: { family: iso4762Family, origin: 'builtin' }, version: 'std-v1' } },
    });

    // 1) 通用查螺钉：常用内六角机螺钉排在 set-screw 前面，无几何族默认隐藏，set-screw 带警示
    const listScrews = await cli(['assembly', 'standard-parts', '--category', 'screw', '--json'], s.env, s.project);
    assert.equal(listScrews.code, 0, JSON.stringify(listScrews.json));
    assert.deepEqual(listScrews.json.data.families.map((f) => f.id), ['iso-4762', 'iso-4026']);
    assert.equal(listScrews.json.data.families[0].usageWarning, undefined);
    assert.match(listScrews.json.data.families[1].usageWarning, /set-screw|顶丝/);

    // 2) --include-unplaceable 显示无几何族；--query "DIN 912" 命中 iso-4762
    const withUnplaceable = await cli(['assembly', 'standard-parts', '--category', 'screw', '--include-unplaceable', '--json'], s.env, s.project);
    assert.equal(withUnplaceable.code, 0);
    assert.equal(withUnplaceable.json.data.total, 3);

    const byAlias = await cli(['assembly', 'standard-parts', '--query', 'DIN 912', '--json'], s.env, s.project);
    assert.equal(byAlias.code, 0);
    assert.deepEqual(byAlias.json.data.families.map((f) => f.id), ['iso-4762']);

    // 3) --id iso-4762 详情返回完整配孔规格 holeSpec、displayName 与 geometry（M3 走公制表，#4-40 隔离英制不读公制表）
    const detail = await cli(['assembly', 'standard-parts', '--id', 'iso-4762', '--json'], s.env, s.project);
    assert.equal(detail.code, 0, JSON.stringify(detail.json));
    assert.equal(detail.json.data.family.id, 'iso-4762');
    assert.equal(detail.json.data.family.displayName, '内六角圆柱头螺钉');
    assert.equal(typeof detail.json.data.geometry, 'string');
    assert.ok(detail.json.data.geometry.length > 0);
    assert.equal(listScrews.json.data.families[0].displayName, '内六角圆柱头螺钉');
    const m3 = detail.json.data.family.sizes.find((sz) => sz.size === 'M3');
    assert.deepEqual(m3.holeSpec.clearanceMm, { close: 3.2, normal: 3.4, loose: 3.6 });
    assert.deepEqual(m3.holeSpec.metalTapMm, { soft: 2.5, hard: 2.5 });
    assert.deepEqual(m3.holeSpec.plasticPilotMm, { min: 2.4, recommended: 2.5, max: 2.6 });
    assert.equal(m3.holeSpec.counterboreMm, 6.1);
    assert.equal(m3.holeSpec.counterboreDepthMm, 3.3);
    assert.equal(m3.holeSpec.roleHint, 'enclosure-screw');
    assert.deepEqual(m3.lengths, { kind: 'series', values: [6, 8, 10, 12] });
    const imp = detail.json.data.family.sizes.find((sz) => sz.size === '#4-40');
    assert.equal(imp.holeSpec.nominalDiameterMm, 2.84);
    assert.notEqual(imp.holeSpec.clearanceMm.normal, 3.4);

    // 4) 误传 shape 名 → exit 4 STANDARD_PART_FAMILY_UNKNOWN 并提示候选 family id
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'standard-parts:list': { value: snapshot },
      'standard-parts:get': { value: { entry: null, version: 'std-v1' } },
    });
    const byShapeId = await cli(['assembly', 'standard-parts', '--id', 'socket-head-screw', '--json'], s.env, s.project);
    assert.equal(byShapeId.code, 4);
    assert.equal(byShapeId.json.error.code, 'STANDARD_PART_FAMILY_UNKNOWN');
    assert.deepEqual(byShapeId.json.error.details.candidateIds, ['iso-4762']);
    assert.match(byShapeId.json.error.message, /iso-4762/);

    // 5) 未知族 id → exit 4 STANDARD_PART_FAMILY_UNKNOWN
    const missing = await cli(['assembly', 'standard-parts', '--id', 'no-such-family', '--json'], s.env, s.project);
    assert.equal(missing.code, 4);
    assert.equal(missing.json.error.code, 'STANDARD_PART_FAMILY_UNKNOWN');
  } finally {
    await s.cleanup();
  }
});

test('assembly standard-parts: supports all 15 categories, actuatorRatings, gearmotorReference and --motor-selection parity with desktop', async () => {
  const s = await setup();
  try {
    const servoFamily = {
      id: 'rc-servo-micro',
      standard: null,
      category: 'actuator',
      shape: 'servo-motor',
      title: { en: 'Micro RC servo', zh: '微型航模舵机' },
      aliases: ['SG90', 'ES08A-II'],
      sources: ['curated'],
      sizes: [
        {
          size: 'ES08A-II',
          partNumber: 'EMAX-ES08A-II',
          dims: { bodyLength: 23, bodyWidth: 11.5, bodyHeight: 24 },
          conflicts: [],
        },
      ],
    };
    const gearmotorFamily = {
      id: 'dc-gearmotor-37gb',
      standard: null,
      category: 'actuator',
      shape: 'rotary-motor',
      title: { en: '37mm DC gearmotor (JGB37-520)', zh: '37mm 直流减速电机' },
      aliases: ['JGB37-520'],
      sources: ['curated'],
      sizes: [
        {
          size: '37GB-L24',
          dims: { bodyDiameter: 37, bodyLength: 54 },
          conflicts: [],
        },
      ],
    };
    const snapshot = {
      version: 'std-v2',
      families: [
        { ...servoFamily, sizes: [{ size: 'ES08A-II' }], conflicts: 0, origin: 'builtin' },
        { ...gearmotorFamily, sizes: [{ size: '37GB-L24' }], conflicts: 0, origin: 'builtin' },
      ],
      hidden: [],
      sources: [],
      holes: null,
    };

    // 1) --category actuator（15 类之一）可检索
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'standard-parts:list': { value: snapshot },
      'standard-parts:get': { value: { entry: { family: servoFamily, origin: 'builtin' }, version: 'std-v2' } },
    });
    const listActuators = await cli(['assembly', 'standard-parts', '--category', 'actuator', '--json'], s.env, s.project);
    assert.equal(listActuators.code, 0, JSON.stringify(listActuators.json));
    assert.deepEqual(listActuators.json.data.families.map((f) => f.id), ['dc-gearmotor-37gb', 'rc-servo-micro']);
    assert.equal(listActuators.json.data.families[1].displayName, '舵机');

    // 2) --id rc-servo-micro 返回已核对的 actuatorRatings 与 geometry
    const servoDetail = await cli(['assembly', 'standard-parts', '--id', 'rc-servo-micro', '--json'], s.env, s.project);
    assert.equal(servoDetail.code, 0, JSON.stringify(servoDetail.json));
    assert.equal(servoDetail.json.data.family.sizes[0].actuatorRatings.partNumber, 'EMAX-ES08A-II');
    assert.equal(servoDetail.json.data.family.sizes[0].actuatorRatings.massG, 8.5);
    assert.ok(servoDetail.json.data.geometry.length > 0);

    // 3) --id dc-gearmotor-37gb 返回 gearmotorReference 分档表
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'standard-parts:list': { value: snapshot },
      'standard-parts:get': { value: { entry: { family: gearmotorFamily, origin: 'builtin' }, version: 'std-v2' } },
    });
    const gmDetail = await cli(['assembly', 'standard-parts', '--id', 'dc-gearmotor-37gb', '--json'], s.env, s.project);
    assert.equal(gmDetail.code, 0, JSON.stringify(gmDetail.json));
    assert.equal(gmDetail.json.data.family.gearmotorReference.referenceOnly, true);
    assert.ok(gmDetail.json.data.family.gearmotorReference.series.length > 0);

    // 4) --motor-selection 调 motorCatalog + selectMotor 返回合格候选
    const req = {
      family: 'dc-gearmotor-37gb',
      variant: 'encoder',
      voltageV: 12,
      loadTorqueNm: 0.03,
      requiredTorqueNm: 0.04,
      minRpm: 100,
      reference: 'wheel drive requirement from chassis mass calc',
    };
    const selRes = await cli(['assembly', 'standard-parts', '--motor-selection', JSON.stringify(req), '--json'], s.env, s.project);
    assert.equal(selRes.code, 0, JSON.stringify(selRes.json));
    assert.equal(selRes.json.data.motorSelection.status, 'candidate');
    assert.equal(selRes.json.data.motorSelection.selected.family, 'dc-gearmotor-37gb');
    assert.ok(selRes.json.data.motorSelection.eligible >= 1);

    // 5) --motor-selection 参数非法或与搜索参数混用返回退出码 2
    for (const bad of [
      ['assembly', 'standard-parts', '--motor-selection', '{bad-json'],
      ['assembly', 'standard-parts', '--motor-selection', JSON.stringify({ voltageV: 12 })],
      ['assembly', 'standard-parts', '--motor-selection', JSON.stringify(req), '--query', '37gb'],
      ['assembly', 'standard-parts', '--motor-selection', JSON.stringify(req), '--category', 'screw'],
    ]) {
      const r = await cli([...bad, '--json'], s.env, s.project);
      assert.equal(r.code, 2, bad.join(' '));
    }
  } finally {
    await s.cleanup();
  }
});

test('assembly generate: prepares CAD source when codePackage lacks factsDigest, forwards --preview, and passes cleanly when no failed conflicts', async () => {
  const s = await setup();
  try {
    const rawDesign = {
      schemaVersion: 3,
      title: 'Desktop Sensor Box',
      rationale: 'Compact two-piece enclosure around carrier PCB',
      sizeMm: [40, 30, 15],
      materials: [{ id: 'matte-white', color: '#f4f4f6', roughness: 0.65, metalness: 0.02 }],
      modules: [{ ref: 'U1', placement: { kind: 'carrier' }, explodeMm: [0, 0, 0] }],
      codePackage: {
        files: [{ path: 'cad/shell.mjs', content: "import * as r from 'replicad';\nexport function build() { return r.makeBaseBox(40, 30, 15); }\n" }],
      },
      construction: {
        schemaVersion: 1,
        nodes: [{
          kind: 'absolute',
          part: {
            id: 'shell',
            label: 'Shell',
            group: 'rear',
            materialId: 'matte-white',
            positionMm: [0, 0, 0],
            rotation: [0, 0, 0],
            explodeMm: [0, 0, -12],
            geometry: { kind: 'cad-code', source: 'cad/shell.mjs', entrypoint: 'build', output: 'shell', parameters: {} },
          },
        }],
      },
    };
    const frozenSource = {
      ...rawDesign,
      codePackage: {
        schemaVersion: 1,
        units: 'mm',
        angleUnits: 'rad',
        factsDigest: HEX64_B,
        files: [{ ...rawDesign.codePackage.files[0], sha256: HEX64_A }],
      },
    };
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'product-assembly:prepare': { value: { contextHandle: CTX_HANDLE, inputDigest: HEX64_A, cadFactsDigest: HEX64_B, version: null } },
      'product-cad:prepare-source': { value: { cadFacts: {}, cadFactsDigest: HEX64_B, source: frozenSource } },
      'product-assembly:generate': { value: { version: null, contextHandle: CTX_HANDLE, previewHandle: 'pv_0123456789abcdefghijkl', conflicts: [{ id: 'c0', status: 'passed' }], interference: { status: 'passed', issues: [], allowed: [] } } },
    });

    const payloadFile = join(s.project, 'draft.json');
    writeFileSync(payloadFile, JSON.stringify({ contextHandle: CTX_HANDLE, design: rawDesign }));

    const previewRes = await cli(['assembly', 'generate', '--args-file', payloadFile, '--preview', '--json'], s.env, s.project);
    assert.equal(previewRes.code, 0, JSON.stringify(previewRes.json));
    assert.equal(previewRes.json.ok, true);
    assert.equal(previewRes.json.data.preview, true);
    assert.equal(previewRes.json.data.previewHandle, 'pv_0123456789abcdefghijkl');

    const calls = s.rt.ipcCalls(s.home).filter((c) => c.channel !== 'project:open');
    assert.deepEqual(calls.map((c) => c.channel), [
      'product-assembly:prepare',
      'product-cad:prepare-source',
      'product-assembly:generate',
    ]);
    const prepSourceReq = calls[1].req;
    assert.equal(prepSourceReq.projectPath, s.project);
    assert.equal(prepSourceReq.inputDigest, HEX64_A);
    assert.equal(prepSourceReq.design.codePackage.factsDigest, HEX64_B);
    assert.match(prepSourceReq.design.codePackage.files[0].sha256, /^[a-f0-9]{64}$/);

    const genReq = calls[2].req;
    assert.equal(genReq.projectPath, s.project);
    assert.match(genReq.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(genReq.preview, true);
    assert.equal(genReq.contextHandle, CTX_HANDLE);
    assert.deepEqual(genReq.design, frozenSource);

    // factsDigest 已齐全时不重复调用 product-cad:prepare-source
    const frozenFile = join(s.project, 'frozen.json');
    writeFileSync(frozenFile, JSON.stringify({ contextHandle: CTX_HANDLE, design: frozenSource }));
    const commitRes = await cli(['assembly', 'generate', '--args-file', frozenFile, '--json'], s.env, s.project);
    assert.equal(commitRes.code, 0, JSON.stringify(commitRes.json));
    const afterCalls = s.rt.ipcCalls(s.home).slice(-2);
    assert.deepEqual(afterCalls.map((c) => c.channel), ['project:open', 'product-assembly:generate']);
    assert.equal(afterCalls[1].req.preview, false);
  } finally {
    await s.cleanup();
  }
});

test('assembly generate: exits 4 with ASSEMBLY_CHECK_FAILED when conflicts or interference has failed items; surfaces host rejections and usage errors', async () => {
  const s = await setup();
  try {
    const frozenPayload = JSON.stringify({
      contextHandle: CTX_HANDLE,
      design: {
        schemaVersion: 3,
        title: 'Desktop Sensor Box',
        rationale: 'Compact two-piece enclosure around carrier PCB',
        sizeMm: [40, 30, 15],
        materials: [{ id: 'matte-white', color: '#f4f4f6', roughness: 0.65, metalness: 0.02 }],
        modules: [{ ref: 'U1', placement: { kind: 'carrier' }, explodeMm: [0, 0, 0] }],
        codePackage: { schemaVersion: 1, units: 'mm', angleUnits: 'rad', factsDigest: HEX64_B, files: [{ path: 'cad/shell.mjs', content: 'export function build(){}', sha256: HEX64_A }] },
        construction: {
          schemaVersion: 1,
          nodes: [{
            kind: 'absolute',
            part: {
              id: 'shell',
              label: 'Shell',
              group: 'rear',
              materialId: 'matte-white',
              positionMm: [0, 0, 0],
              rotation: [0, 0, 0],
              explodeMm: [0, 0, -12],
              geometry: { kind: 'cad-code', source: 'cad/shell.mjs', entrypoint: 'build', output: 'shell', parameters: {} },
            },
          }],
        },
      },
    });

    // 1) conflicts[] 含 failed 条目 → exit 4 ASSEMBLY_CHECK_FAILED
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'product-assembly:generate': { value: { version: null, conflicts: [{ code: 'SHELL_COLLISION', status: 'failed', message: 'shell collides with U1' }] } },
    });
    const failedConflicts = await cli(['assembly', 'generate', '--args', frozenPayload, '--json'], s.env, s.project);
    assert.equal(failedConflicts.code, 4, JSON.stringify(failedConflicts.json));
    assert.equal(failedConflicts.json.ok, false);
    assert.equal(failedConflicts.json.error.code, 'ASSEMBLY_CHECK_FAILED');
    assert.equal(failedConflicts.json.error.details.conflicts.length, 1);

    // 2) 桌面真实 ProductAssemblyReadResult 的 interference.issues 含 severity='failed' / adoptionRejected → exit 4 ASSEMBLY_CHECK_FAILED
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'product-assembly:generate': {
        value: {
          version: null,
          adoptionRejected: { code: 'PRODUCT_INTERFERENCE_FAILED', failed: 1 },
          interference: { status: 'failed', issues: [{ code: 'PART_COLLISION', severity: 'failed', objects: [{ kind: 'part', id: 'shell' }, { kind: 'module', id: 'U1' }], depthMm: 1.4, suggestedAction: 'widen cavity' }], allowed: [] },
        },
      },
    });
    const failedInterf = await cli(['assembly', 'generate', '--args', frozenPayload, '--json'], s.env, s.project);
    assert.equal(failedInterf.code, 4, JSON.stringify(failedInterf.json));
    assert.equal(failedInterf.json.error.code, 'ASSEMBLY_CHECK_FAILED');
    assert.equal(failedInterf.json.error.details.conflicts[0].code, 'PART_COLLISION');

    // 3) 宿主抛出受控错误与锁冲突
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'product-assembly:generate': { reject: 'Error: CAD_CODE_SYNTAX_ERROR: Unexpected token in cad/shell.mjs' },
    });
    const rejected = await cli(['assembly', 'generate', '--args', frozenPayload, '--json'], s.env, s.project);
    assert.equal(rejected.code, 4);
    assert.equal(rejected.json.error.code, 'CAD_CODE_SYNTAX_ERROR');

    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'product-assembly:generate': { reject: 'Error: PROJECT_LOCKED: held by another writer' },
    });
    const locked = await cli(['assembly', 'generate', '--args', frozenPayload, '--json'], s.env, s.project);
    assert.equal(locked.code, 3);
    assert.equal(locked.json.error.code, 'PROJECT_LOCKED');

    // 4) 参数错误全部返回 2
    for (const bad of [
      ['assembly'],
      ['assembly', 'unknown'],
      ['assembly', 'generate'],
      ['assembly', 'read', '--preview'],
      ['assembly', 'generate', '--args', 'not-json'],
      ['assembly', 'undo', '--preview'],
      ['assembly', 'preview-candidate'],
      ['assembly', 'inspect-installation', '--choice-ids', ''],
      ['assembly', 'standard-parts', '--id', 'iso-4762', '--query', 'M3'],
      ['assembly', 'standard-parts', '--category', 'invalid-cat'],
      ['assembly', 'standard-parts', '--limit', '0'],
    ]) {
      const r = await cli([...bad, '--json'], s.env, s.project);
      assert.equal(r.code, 2, bad.join(' '));
    }
  } finally {
    await s.cleanup();
  }
});

const DESKTOP = process.env.ITERX_DESKTOP_REPO;
test('contract: assembly and standard-parts IPC requests match the desktop IPC schemas', { skip: DESKTOP ? false : 'set ITERX_DESKTOP_REPO=<iterxAI checkout>' }, async () => {
  const c = await loadDesktopContract(DESKTOP);
  const extra = await loadExtraAssemblySchemas(DESKTOP);
  assert.ok(c?.ProductAssemblyGenerateReqSchema);
  assert.ok(extra?.ProductAssemblyCandidatePreviewRequestSchema);
  assert.ok(extra?.ProductInstallationChoicesReadReqSchema);
  assert.ok(extra?.ProductLibraryInspectionReqSchema);
  assert.ok(extra?.StandardFamilyGetReqSchema);
  const s = await setup();
  try {
    const rawDesign = {
      schemaVersion: 3,
      title: 'Desktop Sensor Box',
      rationale: 'Compact two-piece enclosure around carrier PCB',
      sizeMm: [40, 30, 15],
      materials: [{ id: 'matte-white', color: '#f4f4f6', roughness: 0.65, metalness: 0.02 }],
      modules: [{ ref: 'U1', placement: { kind: 'carrier' }, explodeMm: [0, 0, 0] }],
      codePackage: {
        files: [{ path: 'cad/shell.mjs', content: "import * as r from 'replicad';\nexport function build() { return r.makeBaseBox(40, 30, 15); }\n" }],
      },
      construction: {
        schemaVersion: 1,
        nodes: [{
          kind: 'absolute',
          part: {
            id: 'shell',
            label: 'Shell',
            group: 'rear',
            materialId: 'matte-white',
            positionMm: [0, 0, 0],
            rotation: [0, 0, 0],
            explodeMm: [0, 0, -12],
            geometry: { kind: 'cad-code', source: 'cad/shell.mjs', entrypoint: 'build', output: 'shell', parameters: {} },
          },
        }],
      },
    };
    const frozenSource = {
      ...rawDesign,
      codePackage: {
        schemaVersion: 1,
        units: 'mm',
        angleUnits: 'rad',
        factsDigest: HEX64_B,
        files: [{ ...rawDesign.codePackage.files[0], sha256: HEX64_A }],
      },
    };
    s.rt.scriptIpc(s.home, {
      'project:open': { value: { status: 'opened', path: s.project } },
      'product-assembly:prepare': { value: { contextHandle: CTX_HANDLE, inputDigest: HEX64_A, cadFactsDigest: HEX64_B, version: null } },
      'product-assembly:read': { value: { version: 'v1', stale: false, assembly: null } },
      'product-assembly:inspect': { value: { version: 'v1', stale: false } },
      'product-assembly:simulate': { value: { status: 'passed', reports: [] } },
      'product-assembly:undo': { value: { version: null, stale: false, assembly: null } },
      'product-assembly:candidates': { value: { candidates: [], chosenId: null, sha256: null } },
      'product-assembly:preview-candidate': { value: { candidateId: 'cand-a', direction: 'box', chosen: false, designSha256: HEX64_A, candidatesSha256: HEX64_B, savedVersion: 'v1' } },
      'product-assembly:installation-choices-read': { value: { document: null, version: null, sourceVersion: null, stale: false } },
      'product-assembly:inspect-installation': { value: { policy: 'project-library-inspection-v1', snapshotKey: HEX64_A, version: 'v1', inputDigest: HEX64_B, relationsVersion: null, status: 'passed', checks: [], notCovered: [] } },
      'standard-parts:list': { value: { version: 'v1', families: [], hidden: [], sources: [], holes: null } },
      'standard-parts:get': { value: { entry: { family: { id: 'iso-4762', standard: 'ISO 4762', category: 'screw', shape: 'socket-head-screw', title: { en: 'Screw' }, aliases: [], sources: [], sizes: [] }, origin: 'builtin' }, version: 'v1' } },
      'product-cad:prepare-source': { value: { cadFacts: {}, cadFactsDigest: HEX64_B, source: frozenSource } },
      'product-assembly:generate': { value: { version: null, contextHandle: CTX_HANDLE } },
    });

    await cli(['assembly', 'prepare', '--json'], s.env, s.project);
    await cli(['assembly', 'read', '--json'], s.env, s.project);
    await cli(['assembly', 'inspect', '--json'], s.env, s.project);
    await cli(['assembly', 'simulate', '--json'], s.env, s.project);
    await cli(['assembly', 'undo', '--json'], s.env, s.project);
    await cli(['assembly', 'candidates', '--json'], s.env, s.project);
    await cli(['assembly', 'preview-candidate', '--candidate-id', 'cand-a', '--json'], s.env, s.project);
    await cli(['assembly', 'installation-choices', '--json'], s.env, s.project);
    await cli(['assembly', 'inspect-installation', '--choice-ids', 'ch-1', '--json'], s.env, s.project);
    await cli(['assembly', 'standard-parts', '--id', 'iso-4762', '--json'], s.env, s.project);
    await cli(['assembly', 'generate', '--args', JSON.stringify({ contextHandle: CTX_HANDLE, design: rawDesign }), '--preview', '--json'], s.env, s.project);

    const byChannel = new Map(s.rt.ipcCalls(s.home).map((call) => [call.channel, call.req]));
    assert.equal(issues(c.ProductAssemblyReadReqSchema, byChannel.get('product-assembly:prepare')), null);
    assert.equal(issues(c.ProductAssemblyReadReqSchema, byChannel.get('product-assembly:read')), null);
    assert.equal(issues(c.ProductAssemblyInspectReqSchema, byChannel.get('product-assembly:inspect')), null);
    assert.equal(issues(c.ProductAssemblySimulateReqSchema, byChannel.get('product-assembly:simulate')), null);
    assert.equal(issues(c.ProductAssemblyReadReqSchema, byChannel.get('product-assembly:undo')), null);
    assert.equal(issues(c.ProductAssemblyReadReqSchema, byChannel.get('product-assembly:candidates')), null);
    assert.equal(issues(extra.ProductAssemblyCandidatePreviewRequestSchema, byChannel.get('product-assembly:preview-candidate')), null);
    assert.equal(issues(extra.ProductInstallationChoicesReadReqSchema, byChannel.get('product-assembly:installation-choices-read')), null);
    assert.equal(issues(extra.ProductLibraryInspectionReqSchema, byChannel.get('product-assembly:inspect-installation')), null);
    assert.equal(issues(extra.StandardFamilyGetReqSchema, byChannel.get('standard-parts:get')), null);
    assert.equal(issues(c.ProductCadPrepareSourceReqSchema, byChannel.get('product-cad:prepare-source')), null);
    assert.equal(issues(c.ProductAssemblyGenerateReqSchema, byChannel.get('product-assembly:generate')), null);
  } finally {
    await s.cleanup();
  }
});
