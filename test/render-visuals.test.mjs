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
import { decodeDisplayFrameToRgba, encodePngRgba, extractSimFramesFromProject } from '../src/preview/png-encoder.mjs';
import { computeComponentLabelLayout, renderPcbViewPng, resolveTraceLayer } from '../src/preview/pcb-png.mjs';
import { renderPcbViewSvg } from '../src/preview/pcb-svg.mjs';
import { TOOLS, callTool } from '../src/mcp/tools.mjs';
import { inflateSync } from 'node:zlib';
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

/** 轻量无依赖解码纯色 RGB/RGBA PNG（filter type 0），用于像素级颜色回归断言。 */
function decodePngRgbaUnfiltered(buf) {
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const idatParts = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    if (type === 'IDAT') idatParts.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
    if (type === 'IEND') break;
  }
  const raw = inflateSync(Buffer.concat(idatParts));
  const rgba = new Uint8Array(width * height * 4);
  const stride = 1 + width * 4;
  for (let y = 0; y < height; y += 1) {
    rgba.set(raw.subarray(y * stride + 1, (y + 1) * stride), y * width * 4);
  }
  return { width, height, rgba };
}

test('CLI-049: resolveTraceLayer handles canonical BoardTraceSchema z=1/-1 as well as layer/side aliases', () => {
  assert.equal(resolveTraceLayer({ z: 1 }), 'top');
  assert.equal(resolveTraceLayer({ z: -1 }), 'bottom');
  assert.equal(resolveTraceLayer({ layer: 'bottom' }), 'bottom');
  assert.equal(resolveTraceLayer({ layer: 'B.Cu' }), 'bottom');
  assert.equal(resolveTraceLayer({ side: 'bottom' }), 'bottom');
  assert.equal(resolveTraceLayer({ layer: 'F.Cu' }), 'top');
  assert.equal(resolveTraceLayer({}), 'top');
});

test('CLI-049: pcb-top/pcb-bottom PNG & SVG render z=1 top copper in red, z=-1 bottom copper in distinct blue, and externalize narrow header labels off pads', () => {
  const board = {
    outline: { shape: 'rect', width: 56, height: 38 },
    components: [
      {
        ref: 'U1',
        model: 'MCU-WIDE',
        placement: { x: 24, y: 18, rotation: 0 },
        geometry: { bodyBounds: { minX: -14, maxX: 14, minY: -9, maxY: 9 } },
        pads: [
          { id: '1', x: -10, y: -7, size: [1.8, 1.8], drill: 1.0, shape: 'rect' },
          { id: '2', x: 10, y: 7, size: [1.8, 1.8], drill: 1.0, shape: 'circle' },
        ],
      },
      {
        ref: 'J_OLED',
        model: 'HDR-1X4 2.54MM',
        placement: { x: 26, y: 4, rotation: 0 },
        geometry: { bodyBounds: { minX: -5, maxX: 5, minY: -1.4, maxY: 1.4 } },
        pads: [
          { id: '1', x: -3.81, y: 0, size: [1.8, 1.8], drill: 1.0, shape: 'rect' },
          { id: '2', x: -1.27, y: 0, size: [1.8, 1.8], drill: 1.0, shape: 'circle' },
          { id: '3', x: 1.27, y: 0, size: [1.8, 1.8], drill: 1.0, shape: 'circle' },
          { id: '4', x: 3.81, y: 0, size: [1.8, 1.8], drill: 1.0, shape: 'circle' },
        ],
      },
    ],
    traces: [
      { net: 'SIG_TOP', z: 1, width: 0.5, path: [[10, 30], [45, 30]] },
      { net: 'SIG_BOT', z: -1, width: 0.5, path: [[10, 34], [45, 34]] },
    ],
    vias: [],
    drills: [],
  };

  // 1. SVG asserts distinct top/bottom copper colors, legend, and narrow-header label externalization
  const topSvg = renderPcbViewSvg(board, 'pcb-top').svg;
  assert.match(topSvg, /data-layer="top"[^>]*stroke="#f85149"/);
  assert.match(topSvg, /data-layer="bottom"[^>]*stroke="#38bdf8"/);
  assert.match(topSvg, /TOP=RED \| BOT=BLUE/);
  assert.match(topSvg, /data-comp-label="U1" data-placement="inside"/);
  assert.match(topSvg, /data-comp-label="J_OLED" data-placement="outside-/);

  // 2. PNG pixel assertion: pcb-top must contain BOTH vivid warm-red top trace pixels AND distinct cyan-blue bottom trace pixels inside board region
  const topPng = renderPcbViewPng(board, 'pcb-top');
  const decoded = decodePngRgbaUnfiltered(topPng.png);
  let redTopPx = 0;
  let blueBotPx = 0;
  for (let y = 76; y < decoded.height - 56; y += 1) {
    for (let x = 64; x < decoded.width - 64; x += 1) {
      const idx = (y * decoded.width + x) * 4;
      const r = decoded.rgba[idx];
      const g = decoded.rgba[idx + 1];
      const b = decoded.rgba[idx + 2];
      if (r > 190 && g < 110 && b < 110) redTopPx += 1;
      if (b > 140 && g > 110 && r < 90) blueBotPx += 1;
    }
  }
  assert.ok(redTopPx >= 80, `expected warm-red top copper pixels in pcb-top, got ${redTopPx}`);
  assert.ok(blueBotPx >= 80, `expected cyan-blue bottom copper pixels in pcb-top, got ${blueBotPx}`);

  // 3. computeComponentLabelLayout guarantees zero overlap between narrow header label and its pads
  const padObs = [
    { x0: 100, y0: 200, x1: 118, y1: 218 },
    { x0: 122, y0: 200, x1: 140, y1: 218 },
    { x0: 144, y0: 200, x1: 162, y1: 218 },
  ];
  const layout = computeComponentLabelLayout({
    cx: 131,
    cy: 209,
    corners: [[96, 198], [166, 198], [166, 220], [96, 220]],
    obstacles: padObs,
    ref: 'J_OLED',
    sku: 'HDR-1X3',
    showSku: true,
    canvasBounds: { minX: 6, maxX: 500, minY: 48, maxY: 400 },
  });
  assert.ok(layout.placement.startsWith('outside-'), `expected outside placement, got ${layout.placement}`);
  for (const obs of padObs) {
    const overlapX = Math.min(layout.ref.rect.x1, obs.x1) - Math.max(layout.ref.rect.x0, obs.x0);
    const overlapY = Math.min(layout.ref.rect.y1, obs.y1) - Math.max(layout.ref.rect.y0, obs.y0);
    assert.ok(overlapX <= 0 || overlapY <= 0, 'externalized header label must not overlap any pad');
  }
});

test('sim-frames decoder: mono1-msb-rows (including non-multiple-of-8 stride), mono1-lsb-rows, rgb565be/le, bgr channel swap, invert, and panel-off', () => {
  // 1. mono1-msb-rows with 10x2 (stride = ceil(10/8) = 2 bytes per row, MSB = leftmost pixel)
  // Row 0: pixel 0 (0x80) and pixel 9 (second byte 0x40) ON; Row 1: pixel 7 (0x01) ON
  const monoMsbBytes = Buffer.from([0x80, 0x40, 0x01, 0x00]);
  const monoMsb = decodeDisplayFrameToRgba({
    format: 'mono1-msb-rows',
    width: 10,
    height: 2,
    data: monoMsbBytes.toString('base64'),
  });
  assert.ok(monoMsb);
  assert.equal(monoMsb.width, 10);
  assert.equal(monoMsb.height, 2);
  const pxAt = (img, x, y) => Array.from(img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4));
  // Lit pixel = #e6f7ff, unlit pixel = #0a1018
  assert.deepEqual(pxAt(monoMsb, 0, 0), [0xe6, 0xf7, 0xff, 255], 'bit7 must map to x=0 (leftmost, not LSB mirrored)');
  assert.deepEqual(pxAt(monoMsb, 1, 0), [0x0a, 0x10, 0x18, 255]);
  assert.deepEqual(pxAt(monoMsb, 7, 0), [0x0a, 0x10, 0x18, 255]);
  assert.deepEqual(pxAt(monoMsb, 8, 0), [0x0a, 0x10, 0x18, 255]);
  assert.deepEqual(pxAt(monoMsb, 9, 0), [0xe6, 0xf7, 0xff, 255], 'row stride must pad to 2 bytes so pixel (9,0) is byte[1] bit6');
  assert.deepEqual(pxAt(monoMsb, 7, 1), [0xe6, 0xf7, 0xff, 255], 'row 1 must start at byte[2] (pixel (7,1) is byte[2] bit0)');

  // 1b. mono1-lsb-rows: bit0 = leftmost pixel
  const monoLsb = decodeDisplayFrameToRgba({
    format: 'mono1-lsb-rows',
    width: 8,
    height: 1,
    data: Buffer.from([0x01]).toString('base64'),
  });
  assert.deepEqual(pxAt(monoLsb, 0, 0), [0xe6, 0xf7, 0xff, 255]);
  assert.deepEqual(pxAt(monoLsb, 7, 0), [0x0a, 0x10, 0x18, 255]);

  // 2. rgb565be normal vs bgr: true (0xf800 = pure red in RGB, pure blue in BGR; 0x07e0 = pure green; 0x001f = pure blue in RGB, pure red in BGR)
  const rgb565Bytes = Buffer.from([0xf8, 0x00, 0x07, 0xe0, 0x00, 0x1f]);
  const rgbNormal = decodeDisplayFrameToRgba({
    format: 'rgb565be',
    width: 3,
    height: 1,
    data: rgb565Bytes.toString('base64'),
  });
  assert.deepEqual(pxAt(rgbNormal, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(pxAt(rgbNormal, 1, 0), [0, 255, 0, 255]);
  assert.deepEqual(pxAt(rgbNormal, 2, 0), [0, 0, 255, 255]);

  const rgbBgr = decodeDisplayFrameToRgba({
    format: 'rgb565be',
    width: 3,
    height: 1,
    bgr: true,
    data: rgb565Bytes.toString('base64'),
  });
  assert.deepEqual(pxAt(rgbBgr, 0, 0), [0, 0, 255, 255], 'bgr=true must swap R and B on 0xf800');
  assert.deepEqual(pxAt(rgbBgr, 1, 0), [0, 255, 0, 255], 'bgr=true must preserve G on 0x07e0');
  assert.deepEqual(pxAt(rgbBgr, 2, 0), [255, 0, 0, 255], 'bgr=true must swap R and B on 0x001f');

  // 2b. rgb565le (0x00, 0xf8 -> 0xf800 = red) + invert + panel off
  const rgbLe = decodeDisplayFrameToRgba({
    format: 'rgb565le',
    width: 1,
    height: 1,
    data: Buffer.from([0x00, 0xf8]).toString('base64'),
  });
  assert.deepEqual(pxAt(rgbLe, 0, 0), [255, 0, 0, 255]);

  const rgbInv = decodeDisplayFrameToRgba({
    format: 'rgb565be',
    width: 1,
    height: 1,
    inverted: true,
    data: Buffer.from([0xf8, 0x00]).toString('base64'),
  });
  assert.deepEqual(pxAt(rgbInv, 0, 0), [0, 255, 255, 255], 'inverted red must become cyan');

  const panelOff = decodeDisplayFrameToRgba({
    format: 'rgb565be',
    width: 1,
    height: 1,
    on: false,
    data: Buffer.from([0xff, 0xff]).toString('base64'),
  });
  assert.deepEqual(pxAt(panelOff, 0, 0), [0, 0, 0, 255], 'on=false must render dark blank panel');

  // 3. gray8 + rgb888 + rgba8888 with bgr
  const gray = decodeDisplayFrameToRgba({ format: 'gray8', width: 2, height: 1, data: Buffer.from([0x10, 0xe0]).toString('base64') });
  assert.deepEqual(pxAt(gray, 0, 0), [0x10, 0x10, 0x10, 255]);
  assert.deepEqual(pxAt(gray, 1, 0), [0xe0, 0xe0, 0xe0, 255]);
  const rgb888Bgr = decodeDisplayFrameToRgba({ format: 'rgb888', width: 1, height: 1, bgr: true, data: Buffer.from([0xaa, 0x55, 0x11]).toString('base64') });
  assert.deepEqual(pxAt(rgb888Bgr, 0, 0), [0x11, 0x55, 0xaa, 255]);

  // 4. Truncated RGB565 byte streams must fail closed (return null, never synthesize corrupted image) & Uint16Array must decode cleanly
  const trunc4 = Buffer.from([0xf8, 0x00, 0x07, 0xe0]);
  assert.equal(decodeDisplayFrameToRgba({ format: 'rgb565be', width: 2, height: 2, data: trunc4.toString('base64') }), null, 'truncated rgb565be base64 must fail closed');
  assert.equal(decodeDisplayFrameToRgba({ format: 'rgb565le', width: 2, height: 2, data: trunc4 }), null, 'truncated rgb565le Buffer must fail closed');
  assert.equal(decodeDisplayFrameToRgba({ format: 'rgb565', width: 2, height: 2, data: trunc4 }), null, 'truncated rgb565 Buffer must fail closed');
  assert.equal(decodeDisplayFrameToRgba({ format: 'rgb565be', width: 2, height: 2, data: [0xf8, 0x00, 0x07, 0xe0] }), null, 'truncated rgb565be array must fail closed');
  assert.equal(decodeDisplayFrameToRgba({ format: 'rgb565', width: 2, height: 2, data: new Uint16Array([0xf800, 0x001f]) }), null, 'truncated Uint16Array must fail closed');

  const u16Normal = decodeDisplayFrameToRgba({ format: 'rgb565', width: 2, height: 1, data: new Uint16Array([0xf800, 0x001f]) });
  assert.ok(u16Normal, 'valid Uint16Array must decode');
  assert.deepEqual(pxAt(u16Normal, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(pxAt(u16Normal, 1, 0), [0, 0, 255, 255]);

  const u16Bgr = decodeDisplayFrameToRgba({ format: 'rgb565be', width: 2, height: 1, bgr: true, data: new Uint16Array([0xf800, 0x001f]) });
  assert.ok(u16Bgr, 'valid Uint16Array with rgb565be+bgr must decode');
  assert.deepEqual(pxAt(u16Bgr, 0, 0), [0, 0, 255, 255]);
  assert.deepEqual(pxAt(u16Bgr, 1, 0), [255, 0, 0, 255]);

  const plain16 = decodeDisplayFrameToRgba({ format: 'rgb565', width: 2, height: 1, pixels: [0xf800, 0x07e0] });
  assert.ok(plain16, 'valid plain 16-bit Array with format=rgb565 must decode');
  assert.deepEqual(pxAt(plain16, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(pxAt(plain16, 1, 0), [0, 255, 0, 255]);
});

test('sim-frames decoder: max7219 digits-only fallback honors test=true (overrides shutdown), scanLimit, and Code B decode', () => {
  const pxAt = (img, x, y) => Array.from(img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4));

  // Display Test = true overrides shutdown = true and lights all 64 LEDs even when digits are 0
  const testMode = decodeDisplayFrameToRgba({
    modules: [{ digits: [0, 0, 0, 0, 0, 0, 0, 0], test: true, shutdown: true, intensity: 15 }],
  });
  assert.ok(testMode);
  for (const [col, row] of [[0, 0], [7, 0], [3, 4], [7, 7]]) {
    const px = pxAt(testMode, col * 12 + 6, row * 12 + 6);
    assert.ok(px[0] >= 230 && px[1] < 120 && px[2] < 100, `test=true must light (${col},${row}), got ${JSON.stringify(px)}`);
  }

  // scanLimit = 1: rows 0 and 1 lit, row 2..7 dark regardless of digits = 0xff
  const limited = decodeDisplayFrameToRgba({
    modules: [{ digits: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], shutdown: false, scanLimit: 1, intensity: 15 }],
  });
  assert.ok(limited);
  assert.ok(pxAt(limited, 6, 0 * 12 + 6)[0] >= 230, 'row 0 within scanLimit must be lit');
  assert.ok(pxAt(limited, 6, 1 * 12 + 6)[0] >= 230, 'row 1 within scanLimit must be lit');
  assert.deepEqual(pxAt(limited, 6, 2 * 12 + 6), [0x26, 0x14, 0x16, 255], 'row 2 beyond scanLimit=1 must be unlit');
  assert.deepEqual(pxAt(limited, 6, 7 * 12 + 6), [0x26, 0x14, 0x16, 255], 'row 7 beyond scanLimit=1 must be unlit');

  // shutdown = true (without test) forces all LEDs off
  const offMode = decodeDisplayFrameToRgba({
    modules: [{ digits: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], shutdown: true, scanLimit: 7, intensity: 15 }],
  });
  assert.deepEqual(pxAt(offMode, 6, 6), [0x26, 0x14, 0x16, 255], 'shutdown=true must keep LEDs dark');
});

test('sim-frames decoder: max7219 8x8 & cascaded modules and ssd1680 B/W + BWR e-paper frames', () => {
  const pxAt = (img, x, y) => Array.from(img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4));

  // 1. MAX7219 cascaded 2 modules (module 0 has col0/row0 lit; module 1 is shutdown/off)
  const matrix = decodeDisplayFrameToRgba({
    loads: 4,
    modules: [
      { on: true, intensity: 15, segments: [0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00] },
      { on: false, intensity: 15, segments: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff] },
    ],
  });
  assert.ok(matrix);
  assert.equal(matrix.height, 8 * 12);
  assert.equal(matrix.width, 2 * 8 * 12 + 4);
  // Center of cell (0,0) in module 0 must be bright red LED
  const litDot = pxAt(matrix, 6, 6);
  assert.ok(litDot[0] >= 230 && litDot[1] < 120 && litDot[2] < 100, `expected bright red lit dot, got ${JSON.stringify(litDot)}`);
  // Center of cell (1,0) in module 0 must be dark unlit socket
  const offDot = pxAt(matrix, 12 + 6, 6);
  assert.deepEqual(offDot, [0x26, 0x14, 0x16, 255]);
  // Module 1 is off even though segments=0xff
  const mod1Dot = pxAt(matrix, 8 * 12 + 4 + 6, 6);
  assert.deepEqual(mod1Dot, [0x26, 0x14, 0x16, 255]);

  // 2. SSD1680 3-color BWR e-paper: bw bit 1 = paper white, bit 0 = black ink; red bit 1 = red ink override
  // 8x1 row: bw = 0b10100000 (x=0 white, x=1 black, x=2 white, x=3 black), red = 0b00110000 (x=2,3 red ink override)
  const epd = decodeDisplayFrameToRgba({
    refreshes: 1,
    bw: { format: 'mono1-msb-rows', width: 8, height: 1, data: Buffer.from([0xa0]).toString('base64') },
    red: { format: 'mono1-msb-rows', width: 8, height: 1, data: Buffer.from([0x30]).toString('base64') },
  });
  assert.ok(epd);
  assert.equal(epd.width, 8);
  assert.equal(epd.height, 1);
  assert.deepEqual(pxAt(epd, 0, 0), [0xf4, 0xf1, 0xea, 255], 'bw=1 red=0 -> e-paper white');
  assert.deepEqual(pxAt(epd, 1, 0), [0x14, 0x16, 0x18, 255], 'bw=0 red=0 -> e-paper black ink');
  assert.deepEqual(pxAt(epd, 2, 0), [0xd1, 0x24, 0x2f, 255], 'red=1 overrides white to e-paper red ink');
  assert.deepEqual(pxAt(epd, 3, 0), [0xd1, 0x24, 0x2f, 255], 'red=1 overrides black to e-paper red ink');
});

test('sim-frames E2E: render --view sim-frames extracts iter-builder native events (mono1-msb-rows, rgb565be+bgr, max7219, ssd1680) into verified lossless PNGs', async () => {
  const root = createProject();
  try {
    writeJson(root, '.iterx/verification/simulation.json', {
      schema_version: 2,
      target: 'simulation',
      verdict: 'passed',
      run: {
        events: [
          {
            device: 'OLED1',
            step: 'boot',
            kind: 'frame',
            data: {
              format: 'mono1-msb-rows',
              width: 8,
              height: 2,
              on: true,
              inverted: false,
              data: Buffer.from([0x80, 0x01]).toString('base64'),
            },
          },
          {
            device: 'TFT1',
            step: 'color',
            kind: 'frame',
            data: {
              format: 'rgb565be',
              width: 2,
              height: 1,
              on: true,
              bgr: true,
              data: Buffer.from([0xf8, 0x00, 0x00, 0x1f]).toString('base64'),
            },
          },
          {
            device: 'MATRIX1',
            step: 'matrix',
            kind: 'segments',
            data: {
              loads: 2,
              modules: [{ on: true, intensity: 12, segments: [0x81, 0, 0, 0, 0, 0, 0, 0x81] }],
            },
          },
          {
            device: 'EPD1',
            step: 'epaper',
            kind: 'refresh',
            data: {
              refreshes: 1,
              bw: { format: 'mono1-msb-rows', width: 8, height: 1, data: Buffer.from([0xf0]).toString('base64') },
              red: { format: 'mono1-msb-rows', width: 8, height: 1, data: Buffer.from([0x0f]).toString('base64') },
            },
          },
        ],
      },
    });

    const extracted = extractSimFramesFromProject(root);
    assert.equal(extracted.length, 4);

    const res = await runRender({ cwd: root, argv: ['--view', 'sim-frames', '--json'], env: process.env, json: true });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.equal(res.data.files.length, 4);

    // Verify every PNG has valid magic, matching SHA-256, and exact decoded RGBA pixel values
    for (const f of res.data.files) {
      const buf = readFileSync(f.path);
      assert.deepEqual(buf.subarray(0, 8), PNG_MAGIC);
      assert.equal(f.sha256, sha256File(f.path));
    }

    const tftFile = res.data.files.find((f) => f.relativePath.includes('TFT1'));
    assert.ok(tftFile, 'TFT1 PNG must be generated');
    const tftDecoded = decodePngRgbaUnfiltered(readFileSync(tftFile.path));
    assert.equal(tftDecoded.width, 2);
    assert.equal(tftDecoded.height, 1);
    // Pixel 0 was 0xf800 with bgr=true -> pure blue; Pixel 1 was 0x001f with bgr=true -> pure red
    assert.deepEqual(Array.from(tftDecoded.rgba.subarray(0, 4)), [0, 0, 255, 255]);
    assert.deepEqual(Array.from(tftDecoded.rgba.subarray(4, 8)), [255, 0, 0, 255]);

    const oledFile = res.data.files.find((f) => f.relativePath.includes('OLED1'));
    assert.ok(oledFile, 'OLED1 PNG must be generated');
    const oledDecoded = decodePngRgbaUnfiltered(readFileSync(oledFile.path));
    assert.deepEqual(Array.from(oledDecoded.rgba.subarray(0, 4)), [0xe6, 0xf7, 0xff, 255]);

    const epdFile = res.data.files.find((f) => f.relativePath.includes('EPD1'));
    assert.ok(epdFile, 'EPD1 PNG must be generated');
    const epdDecoded = decodePngRgbaUnfiltered(readFileSync(epdFile.path));
    assert.deepEqual(Array.from(epdDecoded.rgba.subarray(0, 4)), [0xf4, 0xf1, 0xea, 255]);
    assert.deepEqual(Array.from(epdDecoded.rgba.subarray(4 * 4, 4 * 4 + 4)), [0xd1, 0x24, 0x2f, 255]);

    // Sanity check direct encodePngRgba round-trip
    const rt = encodePngRgba(2, 1, tftDecoded.rgba);
    assert.deepEqual(rt.subarray(0, 8), PNG_MAGIC);
  } finally {
    cleanDir(root);
  }
});
