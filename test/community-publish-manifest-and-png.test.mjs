/**
 * [INPUT]: 依赖 node:test、node:crypto、node:fs、src/commands/publish.mjs、src/commands/render.mjs、src/commands/work.mjs、
 *   src/community/manifest-projection.mjs、src/toolchain/project.mjs 与 helpers/auth.mjs。
 * [OUTPUT]: 验证 CLI-028（CLI 侧 --theme 与真实工程/验收元数据向 manifest 投影、严格白名单防未知字段）与
 *   CLI-027（iterx render --format png|both 输出真 PNG、与 publish 内嵌图/--images 无缝对接、.svg 清晰报 SVG_IMAGE_UNSUPPORTED 并给出可执行 fix）。
 * [POS]: test 的 CLI-027 / CLI-028 回归套件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as runPublish } from '../src/commands/publish.mjs';
import { run as runRender } from '../src/commands/render.mjs';
import { run as runWork } from '../src/commands/work.mjs';
import { projectVerificationSummary, projectWorkHighlights, stableJsonEqual } from '../src/community/manifest-projection.mjs';
import { collectArtifacts, sourceSha256, writeReceipt } from '../src/toolchain/project.mjs';
import { PROJECT_TRUTH_PATHS_BY_TARGET } from '../src/generated/cli-core.generated.js';
import { loggedIn } from './helpers/auth.mjs';

const ID = '22222222-3333-4444-8555-666666666666';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ALLOWED_MANIFEST_KEYS = new Set([
  'projectId', 'projectVersion', 'board', 'license', 'showcaseTheme', 'verificationSummary', 'highlights',
]);
const ALLOWED_HIGHLIGHT_KEYS = new Set([
  'mcu', 'display', 'peripherals', 'power', 'bomCount', 'estimatedCostCny', 'enclosureProcess', 'difficulty', 'tagline',
]);

function cleanDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

function writeVerificationReceipt(root, target, { verdict = 'passed', verifiedAt = '2026-12-10T06:00:00Z' } = {}) {
  const candidates = PROJECT_TRUTH_PATHS_BY_TARGET[target] ?? ['src/main.ino', 'iterx.json'];
  const files = [];
  for (const rel of candidates) {
    try {
      const bytes = readFileSync(join(root, rel));
      const hash = createHash('sha256').update(bytes).digest('hex');
      files.push({ path: rel, present: true, bytes: bytes.length, sha256: hash });
    } catch {
      files.push({ path: rel, present: false });
    }
  }
  mkdirSync(join(root, '.iterx/verification'), { recursive: true });
  writeFileSync(
    join(root, `.iterx/verification/${target}.json`),
    JSON.stringify({
      schema_version: 2,
      target,
      verdict,
      verifiedAt,
      verdict_message: `${target} ${verdict}`,
      input_digest: `sha256:test-${target}`,
      checks: [{ check: 'consistency', status: verdict, evidence: { files } }],
      unverifiable: [],
    }, null, 2),
  );
}

async function makeRichProject({ readme = '# Smart Weather Desk\n\n桌面微气候仪说明。\n', withAssembly = true } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-comm-027-')));
  const files = {
    'iterx.json': JSON.stringify({
      id: ID,
      name: 'Smart Weather Desk',
      version: '1.2.0',
      description: '带实体旋钮与 OLED 曲线的桌面微气候仪',
      firmware: { boardId: 'esp32-s3-generic', fqbn: 'esp32:esp32:esp32s3' },
    }, null, 2),
    'README.md': readme,
    'docs/00-requirement.md': '# 需求\n\n制作一台桌面级微气候监测仪。\n',
    'docs/01-selection.json': JSON.stringify({
      items: [
        { instance_id: 'U1', category: 'MCU', model: 'ESP32-S3 DevKit', firmware_board_id: 'esp32-s3-generic', price_cny: 22 },
        { instance_id: 'D1', category: 'DISPLAY', model: '0.96" SSD1306 OLED', price_cny: 12 },
        { instance_id: 'S1', category: 'SENSOR', model: 'DHT22 温湿度传感器', price_cny: 9.5 },
        { instance_id: 'ENC1', category: 'INPUT', model: 'EC11 旋转编码器', price_cny: 3 },
        { instance_id: 'PWR1', category: 'POWER', model: 'USB-C 5V / 3.3V LDO', price_cny: 2 },
      ],
    }, null, 2),
    'board/netlist.json': JSON.stringify({
      version: '1.0.0',
      components: [
        { ref: 'U1', model: 'ESP32-S3', kind: 'mcu', pins: ['3V3', 'GND', 'GPIO4', 'GPIO5'] },
        { ref: 'D1', model: 'SSD1306', kind: 'display', pins: ['VCC', 'GND', 'SDA', 'SCL'] },
      ],
      nets: [
        { id: 'n1', name: '3V3', kind: 'power', pins: ['U1.3V3', 'D1.VCC'] },
        { id: 'n2', name: 'GND', kind: 'ground', pins: ['U1.GND', 'D1.GND'] },
        { id: 'n3', name: 'I2C_SDA', kind: 'bus', pins: ['U1.GPIO4', 'D1.SDA'] },
      ],
    }, null, 2),
    'board/board.json': JSON.stringify({
      outline: { shape: 'rect', width: 64, height: 42 },
      components: [
        {
          ref: 'U1',
          model: 'ESP32-S3',
          placement: { x: 20, y: 21, rotation: 0 },
          pads: [
            { id: '1', x: -5, y: 5, size: [1.8, 1.8], drill: 1.0, shape: 'rect' },
            { id: '2', x: -5, y: 2.46, size: [1.8, 1.8], drill: 0.85, shape: 'circle' },
          ],
        },
        {
          ref: 'D1',
          model: 'SSD1306',
          placement: { x: 48, y: 21, rotation: 0 },
          pads: [
            { id: '1', x: -4, y: 4, size: [1.8, 1.8], drill: 1.0, shape: 'rect' },
          ],
        },
      ],
      traces: [
        { layer: 'top', width: 0.35, path: [[15, 26], [30, 26], [44, 25]] },
        { layer: 'bottom', width: 0.35, path: [[15, 23.46], [32, 16], [44, 25]] },
      ],
      vias: [{ x: 30, y: 26, diameter: 0.7, drill: 0.3 }],
      drills: [{ x: 4, y: 4, diameter: 3.2 }],
      nets: [
        { name: '3V3', kind: 'power', pins: ['U1.1', 'D1.1'] },
        { name: 'GND', kind: 'ground', pins: ['U1.2'] },
      ],
    }, null, 2),
    'src/main.ino': 'void setup(){}\nvoid loop(){}\n',
    'build/main.ino.bin': 'BIN',
  };
  if (withAssembly) {
    files['design/structure/assembly.json'] = JSON.stringify({ version: 1, process: 'FDM 3D 打印 (PLA)', modules: [] });
    files['design/community-preview.json'] = JSON.stringify({ format: 'iterx-model-v1', meshes: [] });
  }
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  const src = await sourceSha256(dir);
  await writeReceipt(dir, {
    boardId: 'esp32-s3-generic',
    fqbn: 'esp32:esp32:esp32s3',
    sourceSha256: src.sha256,
    sourceDigest: src.sourceDigest,
    firmwareDigest: src.firmwareDigest,
    artifacts: await collectArtifacts(dir),
  });
  for (const target of ['firmware', 'simulation', 'board', ...(withAssembly ? ['assembly'] : [])]) {
    writeVerificationReceipt(dir, target);
  }
  return dir;
}

const okDeliverCheck = async () => ({
  ok: true,
  status: 'ok',
  data: {
    mode: 'online',
    via: 'runtime',
    offlineOnly: false,
    finalDeliveryAuthorized: true,
    ready: true,
    verdict: 'ready',
    report: { ready: true, items: [], summary: { passed: 7, total: 7 }, evaluatedAt: '2026-12-10T06:05:00Z' },
  },
  error: null,
  warnings: [],
});

const envBase = () => loggedIn({
  ITERX_COMMUNITY_API_BASE: 'http://127.0.0.1:9',
  ITERX_COMMUNITY_WEB_BASE: 'https://community.test',
  ITERX_NO_BRIDGE: '1',
  ITERX_NO_AUTO_RUNTIME: '1',
});

test('CLI-028: publish --theme validates enum and projects real verificationSummary & highlights into manifest without unknown keys', async () => {
  const dir = await makeRichProject();
  try {
    // 1. Invalid --theme is rejected with exit 2 USAGE
    const badTheme = await runPublish({
      cwd: dir,
      argv: ['--category', '工具', '--theme', 'cyberpunk', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: okDeliverCheck,
    });
    assert.equal(badTheme.ok, false);
    assert.equal(badTheme.exitCode, 2);
    assert.equal(badTheme.error.code, 'USAGE');

    // 2. Valid --theme blueprint + dry-run returns projected manifest aligned with backend VersionManifestSchema
    const res = await runPublish({
      cwd: dir,
      argv: ['--category', '工具', '--theme', 'blueprint', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: okDeliverCheck,
    });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.equal(res.data.theme, 'blueprint');
    const m = res.data.manifest;
    assert.ok(m, 'manifest must be present in dry-run summary');
    for (const k of Object.keys(m)) {
      assert.ok(ALLOWED_MANIFEST_KEYS.has(k), `unexpected manifest key "${k}" would fail backend additionalProperties:false`);
    }
    assert.equal(m.showcaseTheme, 'blueprint');
    assert.equal(m.verificationSummary.firmware.status, 'passed');
    assert.equal(m.verificationSummary.simulation.status, 'passed');
    assert.equal(m.verificationSummary.board.status, 'passed');
    assert.equal(m.verificationSummary.assembly.status, 'passed');
    assert.equal(m.verificationSummary.deliveryGate.status, 'passed');
    assert.equal(m.verificationSummary.verifiedAt, '2026-12-10T06:05:00Z');

    for (const hk of Object.keys(m.highlights)) {
      assert.ok(ALLOWED_HIGHLIGHT_KEYS.has(hk), `unexpected highlights key "${hk}"`);
    }
    assert.equal(m.highlights.mcu, 'ESP32-S3 DevKit');
    assert.equal(m.highlights.display, '0.96" SSD1306 OLED');
    assert.deepEqual(m.highlights.peripherals, ['DHT22 温湿度传感器', 'EC11 旋转编码器']);
    assert.equal(m.highlights.power, 'USB-C 5V / 3.3V LDO');
    assert.equal(m.highlights.bomCount, 5);
    assert.equal(m.highlights.estimatedCostCny, 48.5);
    assert.equal(m.highlights.enclosureProcess, 'FDM 3D 打印 (PLA)');
    assert.equal(m.highlights.tagline, '带实体旋钮与 OLED 曲线的桌面微气候仪');

    // 3. Never fabricates verificationSummary when receipts are absent
    const emptyDir = realpathSync(mkdtempSync(join(tmpdir(), 'iterx-empty-proj-')));
    try {
      assert.equal(projectVerificationSummary(emptyDir, null), undefined);
      assert.equal(projectWorkHighlights(emptyDir, {}), undefined);
    } finally {
      cleanDir(emptyDir);
    }

    // 4. stableJsonEqual treats reordered object keys as equal
    assert.equal(stableJsonEqual({ b: 2, a: { y: 1, x: 0 } }, { a: { x: 0, y: 1 }, b: 2 }), true);
    assert.equal(stableJsonEqual({ a: 1 }, { a: 2 }), false);

    // 5. Deterministic verificationSummary across retries when deliverCheck report has no evaluatedAt (no wall-clock drift)
    const noTsDeliver = async () => ({
      ok: true,
      status: 'ok',
      data: {
        mode: 'online',
        via: 'runtime',
        offlineOnly: false,
        finalDeliveryAuthorized: true,
        ready: true,
        verdict: 'ready',
        report: { ready: true, items: [], summary: { passed: 7, total: 7 } },
      },
      error: null,
      warnings: [],
    });
    const run1 = await runPublish({ cwd: dir, argv: ['--category', '工具', '--dry-run', '--json'], env: envBase(), deliverCheck: noTsDeliver });
    const run2 = await runPublish({ cwd: dir, argv: ['--category', '工具', '--dry-run', '--json'], env: envBase(), deliverCheck: noTsDeliver });
    assert.equal(run1.ok, true);
    assert.equal(run2.ok, true);
    assert.equal(run1.data.manifest.verificationSummary.deliveryGate.verifiedAt, undefined);
    assert.equal(stableJsonEqual(run1.data.manifest, run2.data.manifest), true);

    // 6. Residual assembly.json receipt is NOT projected when project has no assembly (hasAssembly: false)
    const noAsmDir = await makeRichProject({ withAssembly: false });
    try {
      writeVerificationReceipt(noAsmDir, 'assembly', { verdict: 'failed' });
      const projSummary = projectVerificationSummary(noAsmDir, await noTsDeliver(), { hasAssembly: false });
      assert.equal(projSummary.assembly, undefined);
      assert.equal(projSummary.firmware.status, 'passed');
    } finally {
      cleanDir(noAsmDir);
    }
  } finally {
    cleanDir(dir);
  }
});

test('CLI-027: render --format png|both generates real lossless raster PNGs that publish embeds seamlessly, while .svg links return SVG_IMAGE_UNSUPPORTED with actionable fix', async () => {
  const dir = await makeRichProject();
  try {
    // 1. render --view wiring,pcb-top,pcb-bottom,pcb-drill,pcb-pinmap --format png
    const pngPack = await runRender({
      cwd: dir,
      argv: ['--view', 'wiring,pcb-top,pcb-bottom,pcb-drill,pcb-pinmap', '--format', 'png', '--json'],
      env: process.env,
      json: true,
    });
    assert.equal(pngPack.ok, true, JSON.stringify(pngPack.error));
    assert.equal(pngPack.data.files.length, 5);
    for (const f of pngPack.data.files) {
      assert.equal(f.kind, 'image');
      assert.match(f.relativePath, /^exports\/verify\/.*\.png$/);
      assert.equal(existsSync(f.path), true);
      const bytes = readFileSync(f.path);
      assert.deepEqual(bytes.subarray(0, 8), PNG_MAGIC, `${f.relativePath} must be valid PNG`);
      assert.equal(bytes.readUInt32BE(16), f.width);
      assert.equal(bytes.readUInt32BE(20), f.height);
      assert.equal(f.sha256, sha256File(f.path));
    }

    // 2. render --view pcb-top --format both outputs both .svg and .png
    const bothRes = await runRender({
      cwd: dir,
      argv: ['--view', 'pcb-top', '--format', 'both', '--json'],
      env: process.env,
      json: true,
    });
    assert.equal(bothRes.ok, true, JSON.stringify(bothRes.error));
    assert.equal(bothRes.data.files.length, 2);
    assert.ok(bothRes.data.files.some((f) => f.kind === 'svg' && f.relativePath.endsWith('pcb-top.svg')));
    assert.ok(bothRes.data.files.some((f) => f.kind === 'image' && f.relativePath.endsWith('pcb-top.png')));

    // 3. Single-file --out wiring.png automatically renders PNG
    const singleOut = join(dir, 'exports/verify/single-wiring.png');
    const singleRes = await runRender({
      cwd: dir,
      argv: ['--out', singleOut, '--json'],
      env: process.env,
      json: true,
    });
    assert.equal(singleRes.ok, true, JSON.stringify(singleRes.error));
    assert.equal(singleRes.data.format, 'png');
    assert.deepEqual(readFileSync(singleOut).subarray(0, 8), PNG_MAGIC);

    // 4. End-to-end: README referencing rendered PNG + --images pcb-top.png passes publish --dry-run cleanly!
    writeFileSync(
      join(dir, 'README.md'),
      '# Smart Weather Desk\n\n![接线图](exports/verify/wiring.png)\n\n![PCB 顶层](exports/verify/pcb-top.png)\n',
    );
    const okPub = await runPublish({
      cwd: dir,
      argv: ['--category', '工具', '--images', 'exports/verify/pcb-top.png', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: okDeliverCheck,
    });
    assert.equal(okPub.ok, true, JSON.stringify(okPub.error));
    assert.equal(okPub.data.inlineImages.length, 2);
    assert.equal(okPub.data.images.length, 1);

    // 5. README referencing .svg returns SVG_IMAGE_UNSUPPORTED with clear fix guiding --format png
    writeFileSync(join(dir, 'README.md'), '# Smart Weather Desk\n\n![PCB](exports/verify/pcb-top.svg)\n');
    const badSvgInline = await runPublish({
      cwd: dir,
      argv: ['--category', '工具', '--dry-run', '--json'],
      env: envBase(),
      deliverCheck: okDeliverCheck,
    });
    assert.equal(badSvgInline.ok, false);
    assert.equal(badSvgInline.exitCode, 2);
    assert.equal(badSvgInline.error.code, 'SVG_IMAGE_UNSUPPORTED');
    assert.match(badSvgInline.error.fix, /iterx render .*--format png/);

    // 6. work edit --cover pcb-top.svg also returns SVG_IMAGE_UNSUPPORTED with clear fix
    const badSvgCover = await runWork({
      cwd: dir,
      argv: ['edit', '--work', ID, '--cover', 'exports/verify/pcb-top.svg', '--dry-run', '--json'],
      env: envBase(),
    });
    assert.equal(badSvgCover.ok, false);
    assert.equal(badSvgCover.exitCode, 2);
    assert.equal(badSvgCover.error.code, 'SVG_IMAGE_UNSUPPORTED');
    assert.match(badSvgCover.error.fix, /iterx render .*--format png/);
  } finally {
    cleanDir(dir);
  }
});
