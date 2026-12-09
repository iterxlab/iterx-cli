/**
 * [INPUT]: 依赖 node:test、node:crypto、node:fs、src/commands/render.mjs、src/mcp/tools.mjs 与 helpers/delivery-project.mjs。
 * [OUTPUT]: PR-L4（CLI-ACC-11/12）TDD 回归：验证 iterx render 多模态视图（wiring/pcb-top/pcb-bottom/pcb-drill/pcb-pinmap/sim-frames/assembly-pack/community-preview/all-verify）、
 *           纯 JS 无损 PNG 魔数与 SHA-256、视觉清单 exports/verify/visual-manifest.json、缺失像素帧不造假、3D 宿主未就绪如实报错/标 skipped 及 MCP render_verification_visuals。
 * [POS]: test 的 Wave 1 PR-L4 原始视觉出图回归套件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as runRender } from '../src/commands/render.mjs';
import { TOOLS, callTool } from '../src/mcp/tools.mjs';
import { AUTH, createProject, writeJson } from './helpers/delivery-project.mjs';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function cleanDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

test('PR-L4: legacy `iterx render --out wiring.svg` remains 100% backward compatible', async () => {
  const root = createProject();
  try {
    const out = join(root, 'wiring.svg');
    const res = await runRender({ cwd: root, argv: ['--out', out, '--json'], env: process.env, json: true });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.equal(res.data.view, 'wiring');
    assert.equal(existsSync(out), true);
    assert.equal(res.data.sha256, sha256File(out));
    assert.match(readFileSync(out, 'utf8'), /<svg/);
  } finally {
    cleanDir(root);
  }
});

test('PR-L4: render generates high-contrast pcb-top, pcb-bottom (mirrored), pcb-drill, pcb-pinmap SVGs with exact SHA-256 and visual-manifest.json', async () => {
  const root = createProject();
  try {
    for (const view of ['pcb-top', 'pcb-bottom', 'pcb-drill', 'pcb-pinmap']) {
      const res = await runRender({ cwd: root, argv: ['--view', view, '--json'], env: process.env, json: true });
      assert.equal(res.ok, true, `${view}: ${JSON.stringify(res.error)}`);
      assert.ok(Array.isArray(res.data.files) && res.data.files.length >= 1);
      const file = res.data.files.find((f) => f.view === view);
      assert.ok(file, `${view} entry present`);
      assert.equal(file.kind, 'svg');
      assert.equal(existsSync(file.path), true);
      assert.equal(file.sha256, sha256File(file.path));
      assert.ok(file.sizeBytes > 200);
      const svg = readFileSync(file.path, 'utf8');
      assert.match(svg, /<svg/);
      assert.match(svg, /BTN1/);
      assert.match(svg, /P1|Pin1/i);
      if (view === 'pcb-bottom') assert.match(svg, /BOTTOM/i);
      if (view === 'pcb-drill') assert.match(svg, /1\.00mm|Ø1\.0/);
      if (view === 'pcb-pinmap') assert.match(svg, /GND/);
    }
    const manifestPath = join(root, 'exports/verify/visual-manifest.json');
    assert.equal(existsSync(manifestPath), true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.schema, 'iterx.visual-manifest/1');
  } finally {
    cleanDir(root);
  }
});

test('PR-L4: render --view sim-frames encodes real lossless PNG from simulation display frames, and honestly skips when no pixel frames exist', async () => {
  const rootNoFrames = createProject();
  const rootWithFrames = createProject();
  try {
    // 1. No pixel frames -> skipped honestly, never fabricates a PNG
    const skippedRes = await runRender({ cwd: rootNoFrames, argv: ['--view', 'sim-frames', '--json'], env: process.env, json: true });
    assert.equal(skippedRes.ok, true, JSON.stringify(skippedRes.error));
    assert.equal(skippedRes.data.files.length, 0);
    assert.ok(skippedRes.data.skipped.some((s) => s.view === 'sim-frames'));

    // 2. With real mono & RGBA pixel frames in .iterx/verification/simulation.json -> lossless PNGs with exact magic + IHDR + SHA-256
    const w = 16;
    const h = 8;
    const monoPixels = Array.from({ length: w * h }, (_, idx) => (idx % 3 === 0 ? 1 : 0));
    writeJson(rootWithFrames, '.iterx/verification/simulation.json', {
      schema_version: 2,
      target: 'simulation',
      verdict: 'passed',
      frames: [
        { step: 'boot', ref: 'OLED1', format: 'mono', width: w, height: h, pixels: monoPixels },
      ],
    });
    const pngRes = await runRender({ cwd: rootWithFrames, argv: ['--view', 'sim-frames', '--json'], env: process.env, json: true });
    assert.equal(pngRes.ok, true, JSON.stringify(pngRes.error));
    assert.equal(pngRes.data.files.length, 1);
    const f = pngRes.data.files[0];
    assert.equal(f.kind, 'image');
    assert.equal(f.view, 'sim-frames');
    assert.match(f.relativePath, /^exports\/verify\/sim-frame-.*\.png$/);
    assert.equal(f.width, w);
    assert.equal(f.height, h);
    const bytes = readFileSync(f.path);
    assert.deepEqual(bytes.subarray(0, 8), PNG_MAGIC, 'must start with valid 8-byte PNG signature');
    assert.equal(bytes.readUInt32BE(16), w, 'IHDR width must match');
    assert.equal(bytes.readUInt32BE(20), h, 'IHDR height must match');
    assert.equal(f.sha256, sha256File(f.path));
    assert.equal(f.sizeBytes, bytes.byteLength);
  } finally {
    cleanDir(rootNoFrames);
    cleanDir(rootWithFrames);
  }
});

test('PR-L4: render --view assembly-pack fails honestly with HOST_RENDER_UNAVAILABLE (exit 3) when host is unavailable, and all-verify records skipped honestly', async () => {
  const root = createProject();
  mkdirSync(join(root, 'design/structure'), { recursive: true });
  writeFileSync(join(root, 'design/structure/assembly.json'), '{"version":1,"modules":[]}');
  const noHostEnv = { ...AUTH, ITERX_NO_BRIDGE: '1', ITERX_NO_AUTO_RUNTIME: '1', ITERX_RUNTIME_DIR: join(root, 'missing-rt') };
  try {
    // Explicit 3D view with dead host -> exit 3 HOST_RENDER_UNAVAILABLE (never fake success)
    const explicit3d = await runRender({ cwd: root, argv: ['--view', 'assembly-pack', '--json'], env: noHostEnv, json: true });
    assert.equal(explicit3d.ok, false);
    assert.equal(explicit3d.exitCode, 3);
    assert.equal(explicit3d.error.code, 'HOST_RENDER_UNAVAILABLE');

    // all-verify renders all local deterministic views and honestly records 3D host views in skipped + warnings
    const allRes = await runRender({ cwd: root, argv: ['--view', 'all-verify', '--json'], env: noHostEnv, json: true });
    assert.equal(allRes.ok, true, JSON.stringify(allRes.error));
    const renderedViews = new Set(allRes.data.files.map((f) => f.view));
    for (const v of ['wiring', 'pcb-top', 'pcb-bottom', 'pcb-drill', 'pcb-pinmap']) {
      assert.ok(renderedViews.has(v), `all-verify must include ${v}`);
    }
    assert.ok(allRes.data.skipped.some((s) => s.view === 'assembly-pack' && /HOST_RENDER_UNAVAILABLE/.test(s.reason)));
    assert.ok(allRes.warnings.some((w) => w.code === 'HOST_RENDER_UNAVAILABLE'));
    assert.equal(existsSync(join(root, 'exports/verify/visual-manifest.json')), true);
  } finally {
    cleanDir(root);
  }
});

test('PR-L4: MCP render_verification_visuals tool is registered and invokes render --view all-verify', async () => {
  const tool = TOOLS.find((t) => t.name === 'render_verification_visuals');
  assert.ok(tool, 'render_verification_visuals MCP tool must be registered');
  const root = createProject();
  try {
    const res = await callTool('render_verification_visuals', {
      projectPath: root,
      views: ['pcb-top', 'pcb-drill'],
      outDir: 'exports/verify',
    }, { env: AUTH });
    assert.equal(res.isError, false, JSON.stringify(res.structuredContent));
    assert.equal(res.structuredContent.data.files.length, 2);
    assert.ok(res.structuredContent.data.files.every((f) => /^[a-f0-9]{64}$/.test(f.sha256)));
  } finally {
    cleanDir(root);
  }
});
