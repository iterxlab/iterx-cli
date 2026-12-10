/**
 * [INPUT]: 依赖 preview 的接线模型/布局/SVG、preview/pcb-svg 的确定性 PCB 视觉渲染、preview/png-encoder 的无损仿真帧 PNG 编码与 bridge/workspace 的 3D 宿主视觉 IPC（project:render-verification-visuals）。
 * [OUTPUT]: 提供 render 命令：完全兼容旧 `--out wiring.svg`，并支持 `--view wiring|pcb-top|pcb-bottom|pcb-drill|pcb-pinmap|sim-frames|assembly-pack|community-preview|all-verify` 与 `--out-dir <dir>`（默认 exports/verify），写出带精确 SHA-256 的视觉文件与 `visual-manifest.json`。
 * [POS]: commands 的多模态原始视觉出图入口（PR-L4 / CLI-ACC-11/12），为第一性原理 AI 视觉核验提供不可篡改的一手图像/工程图证据包。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { hash as cryptoHash } from 'node:crypto';
import { ok, fail, EXIT } from '../core/output.mjs';
import { findProjectRoot, loadModel } from '../preview/model.mjs';
import { layoutModel, renderSvg } from '../preview/layout.mjs';
import { findAssetsDir, loadAssetIndex } from '../preview/assets.mjs';
import { renderPcbViewSvg } from '../preview/pcb-svg.mjs';
import { renderPcbViewPng, renderWiringPng } from '../preview/pcb-png.mjs';
import { encodePngRgba, extractSimFramesFromProject } from '../preview/png-encoder.mjs';

export const RENDER_VIEWS = Object.freeze([
  'wiring',
  'pcb-top',
  'pcb-bottom',
  'pcb-drill',
  'pcb-pinmap',
  'sim-frames',
  'assembly-pack',
  'community-preview',
  'all-verify',
]);

export const RENDER_FORMATS = Object.freeze(['svg', 'png', 'both']);

const PCB_VIEWS = new Set(['pcb-top', 'pcb-bottom', 'pcb-drill', 'pcb-pinmap']);
const HOST_3D_VIEWS = new Set(['assembly-pack', 'community-preview']);
const RENDER_VISUALS_CHANNEL = 'project:render-verification-visuals';

export const command = {
  name: 'render',
  summary: 'Render deterministic verification visuals (wiring/PCB SVG or raster PNG, lossless simulation frame PNGs, and host 3D renders) with SHA-256 visual-manifest.json',
  usage: 'iterx render --out wiring.svg|wiring.png [--view wiring] [--format svg|png] [--json]\niterx render --view <wiring|pcb-top|pcb-bottom|pcb-drill|pcb-pinmap|sim-frames|assembly-pack|community-preview|all-verify> [--format svg|png|both] [--out-dir exports/verify] [--project <dir>] [--json]',
};

function toPosixRel(root, absPath) {
  return relative(root, absPath).replaceAll('\\', '/');
}

function sha256Buffer(buf) {
  return cryptoHash('sha256', buf, 'hex');
}

function readOptionalJsonSync(root, rel) {
  const full = join(root, rel);
  if (!existsSync(full)) return null;
  try {
    return JSON.parse(readFileSync(full, 'utf8').replace(/^\uFEFF/u, ''));
  } catch {
    return null;
  }
}

function isUnsupportedChannelError(error) {
  if (error?.code === 'WORKSPACE_CHANNEL_UNSUPPORTED') return true;
  const msg = String(error?.message ?? error ?? '').toLowerCase();
  return msg.includes('unknown ipc channel') || msg.includes('no handler registered') || msg.includes('not implemented');
}

function writeVisualFile(root, absPath, content, { view, kind, width, height, description }) {
  mkdirSync(dirname(absPath), { recursive: true });
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  writeFileSync(absPath, buf);
  return {
    view,
    kind,
    path: absPath,
    relativePath: toPosixRel(root, absPath),
    sha256: sha256Buffer(buf),
    sizeBytes: buf.byteLength,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(description ? { description } : {}),
  };
}

function expandViews(rawView) {
  const parts = String(rawView ?? 'wiring')
    .split(/[,，]/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return { ok: false, message: 'missing --view value' };
  for (const p of parts) {
    if (!RENDER_VIEWS.includes(p)) {
      return { ok: false, message: `unknown view "${p}" (available: ${RENDER_VIEWS.join(', ')})` };
    }
  }
  const expanded = [];
  const pushUnique = (v) => { if (!expanded.includes(v)) expanded.push(v); };
  for (const p of parts) {
    if (p === 'all-verify') {
      for (const v of ['wiring', 'pcb-top', 'pcb-bottom', 'pcb-drill', 'pcb-pinmap', 'sim-frames', 'assembly-pack', 'community-preview']) {
        pushUnique(v);
      }
    } else {
      pushUnique(p);
    }
  }
  return { ok: true, requested: parts, views: expanded, isAllVerify: parts.includes('all-verify') };
}

async function invokeHost3dRender(ctx, root, hostViews, outDir) {
  if (typeof ctx.renderHost === 'function') {
    return ctx.renderHost({ projectPath: root, views: hostViews, outDir });
  }
  let ws;
  try {
    const { openWorkspaceProject } = await import('../bridge/workspace.mjs');
    ws = await openWorkspaceProject(ctx, root, { report: () => {} });
  } catch (error) {
    return {
      ok: false,
      code: 'HOST_RENDER_UNAVAILABLE',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const res = await ws.invoke(RENDER_VISUALS_CHANNEL, {
      projectPath: root,
      views: hostViews,
      outDir,
    });
    return { ok: true, via: ws.host, payload: res };
  } catch (error) {
    const code = isUnsupportedChannelError(error) ? 'WORKSPACE_CHANNEL_UNSUPPORTED' : 'HOST_RENDER_UNAVAILABLE';
    return {
      ok: false,
      code,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    ws.close();
  }
}

export async function run(ctx) {
  let values;
  try {
    ({ values } = parseArgs({
      args: ctx.argv,
      strict: true,
      allowPositionals: false,
      options: {
        out: { type: 'string', short: 'o' },
        view: { type: 'string' },
        format: { type: 'string' },
        'out-dir': { type: 'string' },
        project: { type: 'string' },
        json: { type: 'boolean' },
        cwd: { type: 'string' },
        verbose: { type: 'boolean' },
      },
    }));
  } catch (e) {
    return fail('USAGE', e.message, { fix: command.usage, exit: EXIT.USAGE });
  }

  const explicitFormat = values.format ? String(values.format).trim().toLowerCase() : null;
  if (explicitFormat && !RENDER_FORMATS.includes(explicitFormat)) {
    return fail('USAGE', `unknown --format "${values.format}" (expected: ${RENDER_FORMATS.join(', ')})`, {
      fix: command.usage,
      exit: EXIT.USAGE,
    });
  }
  const format = explicitFormat ?? (values.out && /\.png$/i.test(values.out) ? 'png' : 'svg');
  if (values.out && format === 'both') {
    return fail('USAGE', '--format both requires --out-dir (cannot write both SVG and PNG to a single --out file)', {
      fix: 'iterx render --view wiring,pcb-top --format both --out-dir exports/verify --json',
      exit: EXIT.USAGE,
    });
  }

  const explicitView = values.view;
  const effectiveView = explicitView ?? 'wiring';
  const expanded = expandViews(effectiveView);
  if (!expanded.ok) {
    return fail('USAGE', expanded.message, { fix: command.usage, exit: EXIT.USAGE });
  }

  // Legacy single-file mode: `--out <file>` (with omitted --view or single wiring/pcb view and no --out-dir)
  if (!values.out && !values['out-dir'] && explicitView === undefined) {
    return fail('USAGE', '--out <file.svg|file.png> or --view <name> is required', {
      fix: 'iterx render --out wiring.svg  # or: iterx render --view all-verify --format png --json',
      exit: EXIT.USAGE,
    });
  }
  if (values.out && values['out-dir']) {
    return fail('USAGE', 'cannot combine --out and --out-dir', { fix: command.usage, exit: EXIT.USAGE });
  }
  if (values.out && (expanded.views.length > 1 || expanded.views[0] === 'sim-frames' || HOST_3D_VIEWS.has(expanded.views[0]))) {
    return fail('USAGE', `--out only supports a single static wiring/PCB view; use --out-dir for "${effectiveView}"`, {
      fix: `iterx render --view ${effectiveView} --out-dir exports/verify --json`,
      exit: EXIT.USAGE,
    });
  }

  const startDir = resolve(ctx.cwd, values.project ?? '.');
  const root = findProjectRoot(startDir);
  if (!root) {
    return fail('NOT_A_PROJECT', `no iterx.json or board/netlist.json at or above ${startDir}`, {
      fix: 'cd into a project or pass --project <dir>; create one with `iterx create <dir>`',
    });
  }

  // Single-file wiring path (SVG legacy 100% backward compatible; PNG supported via --out *.png or --format png)
  if (values.out && expanded.views[0] === 'wiring') {
    const model = loadModel(root, { includeSim: false });
    const layout = layoutModel(model, { assets: loadAssetIndex(findAssetsDir({ env: ctx.env })) });
    const out = resolve(ctx.cwd, values.out);
    const warnings = model.issues.filter((i) => i.severity !== 'info').map((i) => ({ code: i.code, message: i.message, fix: 'iterx check' }));
    if (format === 'png') {
      const { png, width, height } = renderWiringPng(layout);
      const fileEntry = writeVisualFile(root, out, png, { view: 'wiring', kind: 'image', width, height });
      return ok({
        out,
        view: 'wiring',
        format: 'png',
        bytes: fileEntry.sizeBytes,
        sha256: fileEntry.sha256,
        width,
        height,
        components: model.components.length,
        nets: model.nets.length,
        issues: model.issues.length,
        files: [fileEntry],
        text: `wrote ${out} (wiring PNG ${width}x${height}, ${model.components.length} components, ${model.nets.length} nets)`,
      }, warnings);
    }
    const svg = renderSvg(layout);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, svg);
    return ok({
      out,
      view: 'wiring',
      bytes: Buffer.byteLength(svg),
      sha256: sha256Buffer(Buffer.from(svg, 'utf8')),
      components: model.components.length,
      nets: model.nets.length,
      issues: model.issues.length,
      text: `wrote ${out} (${model.components.length} components, ${model.nets.length} nets)`,
    }, warnings);
  }

  // Single PCB view to explicit --out (SVG or PNG)
  if (values.out && PCB_VIEWS.has(expanded.views[0])) {
    const board = readOptionalJsonSync(root, 'board/board.json');
    if (!board) {
      return fail('BOARD_MISSING', 'no board/board.json found in project; cannot render PCB view', {
        fix: 'run `iterx board generate --json` first',
        exit: EXIT.CHECK,
      });
    }
    const selection = readOptionalJsonSync(root, 'docs/01-selection.json');
    const netlist = readOptionalJsonSync(root, 'board/netlist.json');
    const out = resolve(ctx.cwd, values.out);
    if (format === 'png') {
      const { png, width, height } = renderPcbViewPng(board, expanded.views[0], { selection, netlist });
      const fileEntry = writeVisualFile(root, out, png, { view: expanded.views[0], kind: 'image', width, height });
      return ok({
        out,
        view: expanded.views[0],
        format: 'png',
        bytes: fileEntry.sizeBytes,
        sha256: fileEntry.sha256,
        width,
        height,
        files: [fileEntry],
        text: `wrote ${out} (${expanded.views[0]} PNG, ${width}x${height})`,
      });
    }
    const { svg, width, height } = renderPcbViewSvg(board, expanded.views[0], { selection, netlist });
    const fileEntry = writeVisualFile(root, out, svg, { view: expanded.views[0], kind: 'svg', width, height });
    return ok({
      out,
      view: expanded.views[0],
      bytes: fileEntry.sizeBytes,
      sha256: fileEntry.sha256,
      width,
      height,
      files: [fileEntry],
      text: `wrote ${out} (${expanded.views[0]}, ${width}x${height})`,
    });
  }

  // Multi-modal verification pack mode (default outDir = <root>/exports/verify)
  const outDirRel = values['out-dir'] ? values['out-dir'] : 'exports/verify';
  const outDirAbs = resolve(root, outDirRel);
  mkdirSync(outDirAbs, { recursive: true });

  const files = [];
  const skipped = [];
  const warnings = [];
  const generatedAt = new Date().toISOString();
  const emitSvg = format === 'svg' || format === 'both';
  const emitPng = format === 'png' || format === 'both';

  // 1. wiring SVG and/or PNG
  if (expanded.views.includes('wiring')) {
    try {
      const model = loadModel(root, { includeSim: false });
      const layout = layoutModel(model, { assets: loadAssetIndex(findAssetsDir({ env: ctx.env })) });
      if (emitSvg) {
        const svg = renderSvg(layout);
        files.push(
          writeVisualFile(root, join(outDirAbs, 'wiring.svg'), svg, {
            view: 'wiring',
            kind: 'svg',
            width: layout.width,
            height: layout.height,
            description: `Project wiring diagram SVG (${model.components.length} components, ${model.nets.length} nets)`,
          }),
        );
      }
      if (emitPng) {
        const { png, width, height } = renderWiringPng(layout);
        files.push(
          writeVisualFile(root, join(outDirAbs, 'wiring.png'), png, {
            view: 'wiring',
            kind: 'image',
            width,
            height,
            description: `Project wiring diagram PNG (${model.components.length} components, ${model.nets.length} nets)`,
          }),
        );
      }
      for (const issue of model.issues.filter((i) => i.severity !== 'info')) {
        warnings.push({ code: issue.code, message: issue.message, fix: 'iterx check' });
      }
    } catch (error) {
      skipped.push({ view: 'wiring', reason: error instanceof Error ? error.message : String(error) });
    }
  }

  // 2. PCB views (pcb-top / pcb-bottom / pcb-drill / pcb-pinmap)
  const requestedPcbViews = expanded.views.filter((v) => PCB_VIEWS.has(v));
  if (requestedPcbViews.length > 0) {
    const board = readOptionalJsonSync(root, 'board/board.json');
    if (!board) {
      for (const v of requestedPcbViews) {
        skipped.push({ view: v, reason: 'no board/board.json' });
      }
    } else {
      const selection = readOptionalJsonSync(root, 'docs/01-selection.json');
      const netlist = readOptionalJsonSync(root, 'board/netlist.json');
      for (const v of requestedPcbViews) {
        if (emitSvg) {
          const { svg, width, height } = renderPcbViewSvg(board, v, { selection, netlist });
          files.push(
            writeVisualFile(root, join(outDirAbs, `${v}.svg`), svg, {
              view: v,
              kind: 'svg',
              width,
              height,
              description: `Deterministic ${v} engineering visual check (SVG)`,
            }),
          );
        }
        if (emitPng) {
          const { png, width, height } = renderPcbViewPng(board, v, { selection, netlist });
          files.push(
            writeVisualFile(root, join(outDirAbs, `${v}.png`), png, {
              view: v,
              kind: 'image',
              width,
              height,
              description: `Deterministic ${v} engineering visual check (PNG, community-embeddable)`,
            }),
          );
        }
      }
    }
  }

  // 3. sim-frames (lossless PNG encoding from real recorded pixel frames only — never fabricated)
  if (expanded.views.includes('sim-frames')) {
    const frames = extractSimFramesFromProject(root);
    if (frames.length === 0) {
      skipped.push({
        view: 'sim-frames',
        reason: 'no display pixel frames found in .iterx/verification/simulation.json or sim/*.json',
      });
    } else {
      for (let i = 0; i < frames.length; i += 1) {
        const frame = frames[i];
        const png = encodePngRgba(frame.width, frame.height, frame.rgba);
        const filename = `sim-frame-${String(i + 1).padStart(2, '0')}-${frame.ref}-${frame.step}.png`;
        files.push(
          writeVisualFile(root, join(outDirAbs, filename), png, {
            view: 'sim-frames',
            kind: 'image',
            width: frame.width,
            height: frame.height,
            description: `Simulation display frame ${frame.ref} (${frame.step}, ${frame.width}x${frame.height})`,
          }),
        );
      }
    }
  }

  // 4. 3D host views (assembly-pack / community-preview via project:render-verification-visuals)
  const requestedHostViews = expanded.views.filter((v) => HOST_3D_VIEWS.has(v));
  const hasAssembly = existsSync(join(root, 'design', 'structure', 'assembly.json'));
  const activeHostViews = [];
  for (const v of requestedHostViews) {
    if (v === 'assembly-pack' && !hasAssembly && expanded.isAllVerify) {
      skipped.push({ view: v, reason: 'no design/structure/assembly.json' });
    } else if (v === 'community-preview' && !hasAssembly && !existsSync(join(root, 'design', 'community-preview.json')) && expanded.isAllVerify) {
      skipped.push({ view: v, reason: 'no design/structure/assembly.json or design/community-preview.json' });
    } else {
      activeHostViews.push(v);
    }
  }

  let hostRenderFailure = null;
  if (activeHostViews.length > 0) {
    const hostRes = await invokeHost3dRender(ctx, root, activeHostViews, outDirAbs);
    if (!hostRes.ok) {
      hostRenderFailure = hostRes;
      for (const v of activeHostViews) {
        skipped.push({ view: v, reason: `${hostRes.code}: ${hostRes.reason}` });
      }
      warnings.push({
        code: hostRes.code,
        message: `3D host visual rendering unavailable for ${activeHostViews.join(', ')}: ${hostRes.reason}`,
        fix: 'start IterxAI desktop app or headless runtime supporting project:render-verification-visuals and rerun `iterx render --view all-verify --json`',
      });
    } else {
      const payload = hostRes.payload ?? {};
      for (const f of payload.files ?? []) {
        if (!f?.path || !existsSync(f.path)) continue;
        const bytes = readFileSync(f.path);
        const st = statSync(f.path);
        files.push({
          view: f.view ?? activeHostViews[0],
          kind: f.kind ?? 'image',
          path: f.path,
          relativePath: f.relativePath ?? toPosixRel(root, f.path),
          sha256: sha256Buffer(bytes),
          sizeBytes: st.size,
          ...(f.width !== undefined ? { width: f.width } : {}),
          ...(f.height !== undefined ? { height: f.height } : {}),
          ...(f.description ? { description: f.description } : {}),
        });
      }
      for (const s of payload.skipped ?? []) skipped.push(s);
      for (const w of payload.warnings ?? []) warnings.push(w);
    }
  }

  // If user EXPLICITLY requested ONLY host 3D views and host rendering failed, return EXIT.ENV (3) — never fake success!
  const onlyHostViewsRequested =
    !expanded.isAllVerify &&
    expanded.views.length > 0 &&
    expanded.views.every((v) => HOST_3D_VIEWS.has(v));
  if (onlyHostViewsRequested && hostRenderFailure && files.length === 0) {
    return fail(
      hostRenderFailure.code,
      `failed to render 3D verification visuals (${activeHostViews.join(', ')}): ${hostRenderFailure.reason}`,
      {
        fix: 'start IterxAI desktop app or headless runtime supporting project:render-verification-visuals and retry',
        details: { views: activeHostViews, skipped },
        exit: EXIT.ENV,
      },
    );
  }

  // Write deterministic visual-manifest.json
  const manifestPath = join(outDirAbs, 'visual-manifest.json');
  const manifest = {
    schema: 'iterx.visual-manifest/1',
    generatedAt,
    projectRoot: root,
    outDir: toPosixRel(root, outDirAbs),
    requestedViews: expanded.requested,
    files,
    skipped,
    warnings,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return ok(
    {
      ok: true,
      outDir: toPosixRel(root, outDirAbs),
      manifestPath,
      manifestRelativePath: toPosixRel(root, manifestPath),
      generatedAt,
      views: expanded.views,
      files,
      skipped,
      text: `rendered ${files.length} verification visual(s) to ${toPosixRel(root, outDirAbs)} (${skipped.length} skipped); manifest: ${toPosixRel(root, manifestPath)}`,
    },
    warnings,
  );
}
