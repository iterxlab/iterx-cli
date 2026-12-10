/**
 * [INPUT]: 依赖 board/board.json、可选 docs/01-selection.json 与 board/netlist.json，复用 preview/pcb-png 的 resolveTraceLayer 与 computeComponentLabelLayout。
 * [OUTPUT]: 对外提供 renderPcbViewSvg(board, view, { selection, netlist })：
 *           生成高对比度、确定性的 PCB 视觉核对 SVG（pcb-top / pcb-bottom 水平镜像 / pcb-drill 孔径与 <0.95mm 警告 / pcb-pinmap 逐针引脚网表对照表），
 *           内置毫米标尺网格、顶红底蓝铜层色标（兼容规范 tr.z=1/-1）、Pin1 金色方框与 P1 标识、元件丝印外框、自动外置防压焊盘位号与接口朝向箭头。
 * [POS]: preview 的纯 JS PCB 视觉核对渲染叶子，无需桌面窗口即可输出供 AI 审阅的原始 PCB 工程图（PR-L4 / CLI-ACC-11 / CLI-049）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { computeComponentLabelLayout, resolveTraceLayer } from './pcb-png.mjs';

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function outlineBounds(outline) {
  if (outline?.shape === 'polygon' && Array.isArray(outline.points) && outline.points.length >= 3) {
    const xs = outline.points.map((p) => Number(p[0]) || 0);
    const ys = outline.points.map((p) => Number(p[1]) || 0);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    return { minX, minY, maxX, maxY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
  }
  const width = Math.max(1, Number(outline?.width ?? 50));
  const height = Math.max(1, Number(outline?.height ?? 40));
  return { minX: 0, minY: 0, maxX: width, maxY: height, width, height };
}

function rotatePoint(x, y, deg) {
  const rad = ((Number(deg) || 0) * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [x * c - y * s, x * s + y * c];
}

function padWorldPos(comp, pad) {
  const [rx, ry] = rotatePoint(pad.x ?? 0, pad.y ?? 0, comp.placement?.rotation ?? 0);
  return [(comp.placement?.x ?? 0) + rx, (comp.placement?.y ?? 0) + ry];
}

function componentLocalBox(comp) {
  const bb = comp.geometry?.bodyBounds;
  if (bb && [bb.minX, bb.maxX, bb.minY, bb.maxY].every(Number.isFinite)) return bb;
  const sz = comp.catalog?.footprint?.size_mm;
  if (sz && Number(sz.w) > 0 && Number(sz.h) > 0) {
    return { minX: -sz.w / 2, maxX: sz.w / 2, minY: -sz.h / 2, maxY: sz.h / 2 };
  }
  const pads = comp.pads ?? [];
  if (pads.length > 0) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pads) {
      const hw = Number(p.size?.[0] ?? 1.6) / 2;
      const hh = Number(p.size?.[1] ?? 1.6) / 2;
      minX = Math.min(minX, (p.x ?? 0) - hw);
      maxX = Math.max(maxX, (p.x ?? 0) + hw);
      minY = Math.min(minY, (p.y ?? 0) - hh);
      maxY = Math.max(maxY, (p.y ?? 0) + hh);
    }
    return { minX: minX - 0.5, maxX: maxX + 0.5, minY: minY - 0.5, maxY: maxY + 0.5 };
  }
  return { minX: -3, maxX: 3, minY: -3, maxY: 3 };
}

function buildPadNetIndex(board, netlist) {
  const map = new Map();
  const sources = [...(board?.nets ?? []), ...(netlist?.nets ?? [])];
  for (const net of sources) {
    for (const pin of net.pins ?? []) {
      if (!map.has(pin)) map.set(pin, { name: net.name, kind: net.kind ?? 'signal' });
    }
  }
  return map;
}

function netColor(kind, name) {
  const upper = String(name ?? '').toUpperCase();
  if (kind === 'ground' || upper === 'GND' || upper.endsWith('_GND')) return '#38bdf8';
  if (kind === 'power' || /^(VCC|VDD|3V3|5V|VBAT|VIN)/.test(upper)) return '#f87171';
  if (kind === 'bus' || /^(SDA|SCL|MOSI|MISO|SCK|TX|RX)/.test(upper)) return '#facc15';
  return '#a3e635';
}

function isPin1(pad, index) {
  const id = String(pad.id ?? '').trim().toUpperCase();
  return index === 0 || id === '1' || id === 'PIN1' || id === 'P1';
}

/** 渲染高对比度 PCB 视觉核对 SVG（支持 pcb-top | pcb-bottom | pcb-drill | pcb-pinmap）。 */
export function renderPcbViewSvg(board, view, { selection = null, netlist = null } = {}) {
  const bounds = outlineBounds(board.outline);
  const mirrored = view === 'pcb-bottom';
  const showPinmapTable = view === 'pcb-pinmap';
  const showDrillTable = view === 'pcb-drill';

  const padMarginLeft = 64;
  const padMarginTop = 76;
  const padMarginBottom = 56;
  const padMarginRight = showPinmapTable ? 340 : showDrillTable ? 250 : 64;

  const targetBoardPx = 560;
  const scale = Math.max(4, Math.min(18, targetBoardPx / Math.max(bounds.width, bounds.height)));
  const boardPxW = bounds.width * scale;
  const boardPxH = bounds.height * scale;

  const svgW = Math.ceil(padMarginLeft + boardPxW + padMarginRight);
  const svgH = Math.ceil(Math.max(padMarginTop + boardPxH + padMarginBottom, showPinmapTable ? 480 : 380));

  // World (mm, origin bottom-left) -> SVG (px, origin top-left); mirrored X for pcb-bottom
  const sx = (x) => padMarginLeft + (mirrored ? bounds.maxX - x : x - bounds.minX) * scale;
  const sy = (y) => padMarginTop + (bounds.maxY - y) * scale;

  const padNetMap = buildPadNetIndex(board, netlist);
  const skuByRef = new Map();
  for (const item of selection?.items ?? []) {
    if (item?.instance_id) skuByRef.set(item.instance_id, item.sku_id ?? item.id ?? '');
  }

  const lines = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}">`);
  lines.push('<defs>');
  lines.push('<style>text{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;}</style>');
  lines.push('<marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 1 L10 5 L0 9 z" fill="#f59e0b"/></marker>');
  lines.push('</defs>');
  lines.push(`<rect x="0" y="0" width="${svgW}" height="${svgH}" fill="#0d1117"/>`);

  // Header banner
  const titleMap = {
    'pcb-top': 'PCB TOP VIEW (TOP=RED, BOT=BLUE, PIN1=GOLD)',
    'pcb-bottom': 'PCB BOTTOM VIEW (MIRRORED X — BOT=BLUE, CHECK ORIENTATION)',
    'pcb-drill': 'PCB DRILL & HOLE DIAMETER AUDIT (THT >= 0.95mm)',
    'pcb-pinmap': 'PCB PINMAP & NETLIST CROSS-CHECK VIEW',
  };
  lines.push(`<rect x="0" y="0" width="${svgW}" height="44" fill="#161b22"/>`);
  lines.push(`<text x="16" y="27" fill="#f0f6fc" font-size="14" font-weight="bold">${esc(titleMap[view] ?? view)}</text>`);
  lines.push(`<text x="${svgW - 16}" y="27" text-anchor="end" fill="#8b949e" font-size="11">Board ${bounds.width.toFixed(1)}x${bounds.height.toFixed(1)}mm | ${(board.components ?? []).length} parts | ${(board.traces ?? []).length} traces</text>`);

  // Millimeter ruler grid (every 5mm or 10mm)
  const stepMm = Math.max(bounds.width, bounds.height) > 120 ? 10 : 5;
  lines.push('<g stroke="#21262d" stroke-width="1">');
  for (let x = Math.ceil(bounds.minX / stepMm) * stepMm; x <= bounds.maxX + 1e-4; x += stepMm) {
    const px = sx(x);
    lines.push(`<line x1="${px.toFixed(1)}" y1="${padMarginTop}" x2="${px.toFixed(1)}" y2="${(padMarginTop + boardPxH).toFixed(1)}"/>`);
    lines.push(`<text x="${px.toFixed(1)}" y="${padMarginTop - 8}" text-anchor="middle" fill="#8b949e" stroke="none" font-size="9">${x.toFixed(0)}mm</text>`);
  }
  for (let y = Math.ceil(bounds.minY / stepMm) * stepMm; y <= bounds.maxY + 1e-4; y += stepMm) {
    const py = sy(y);
    lines.push(`<line x1="${padMarginLeft}" y1="${py.toFixed(1)}" x2="${(padMarginLeft + boardPxW).toFixed(1)}" y2="${py.toFixed(1)}"/>`);
    lines.push(`<text x="${padMarginLeft - 8}" y="${(py + 3).toFixed(1)}" text-anchor="end" fill="#8b949e" stroke="none" font-size="9">${y.toFixed(0)}mm</text>`);
  }
  lines.push('</g>');

  // Board outline
  const boardFill = view === 'pcb-drill' ? '#111827' : '#0f2d1e';
  if (board.outline?.shape === 'polygon' && Array.isArray(board.outline.points)) {
    const pts = board.outline.points.map((p) => `${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join(' ');
    lines.push(`<polygon points="${pts}" fill="${boardFill}" stroke="#34d399" stroke-width="2"/>`);
  } else {
    const r = (Number(board.outline?.cornerRadius ?? 0) * scale).toFixed(1);
    lines.push(`<rect x="${padMarginLeft}" y="${padMarginTop}" width="${boardPxW.toFixed(1)}" height="${boardPxH.toFixed(1)}" rx="${r}" fill="${boardFill}" stroke="#34d399" stroke-width="2"/>`);
  }

  // Traces (for pcb-top / pcb-bottom; top=warm red, bottom=sky-blue; supports z=1/-1 & layer/side)
  if (view === 'pcb-top' || view === 'pcb-bottom') {
    const orderedLayers = view === 'pcb-top' ? ['bottom', 'top'] : ['top', 'bottom'];
    for (const layer of orderedLayers) {
      const color = layer === 'top' ? '#f85149' : '#38bdf8';
      const isPrimary = (view === 'pcb-top' && layer === 'top') || (view === 'pcb-bottom' && layer === 'bottom');
      const opacity = isPrimary ? '0.94' : layer === 'bottom' ? '0.72' : '0.45';
      for (const tr of board.traces ?? []) {
        if (resolveTraceLayer(tr) !== layer || !Array.isArray(tr.path) || tr.path.length < 2) continue;
        const pts = tr.path.map((p) => `${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`).join(' ');
        const sw = Math.max(1.2, Number(tr.width ?? 0.25) * scale);
        lines.push(`<polyline data-layer="${layer}" points="${pts}" fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="${sw.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"/>`);
      }
    }
  }

  // Mounting & standalone drills
  const drillSummary = new Map();
  const recordDrill = (diam, isPth) => {
    const key = `${Number(diam).toFixed(2)}mm${isPth ? ' (PTH)' : ' (NPTH)'}`;
    drillSummary.set(key, (drillSummary.get(key) ?? 0) + 1);
  };
  for (const drill of board.drills ?? []) {
    const d = Number(drill.diameter ?? 0);
    if (d <= 0) continue;
    recordDrill(d, false);
    const cx = sx(drill.x);
    const cy = sy(drill.y);
    const r = Math.max(2.5, (d * scale) / 2);
    lines.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="#0d1117" stroke="#e5e7eb" stroke-width="1.5"/>`);
    if (showDrillTable) {
      lines.push(`<text x="${(cx + r + 3).toFixed(1)}" y="${(cy + 3).toFixed(1)}" fill="#e5e7eb" font-size="9">Ø${d.toFixed(2)}mm</text>`);
    }
  }

  // Components, orientation arrows, Pin1 markers, and pads (pass 1)
  const pinmapRows = [];
  const allPadObstacles = [];
  const compDrawRecords = [];
  for (const comp of board.components ?? []) {
    const cx = sx(comp.placement?.x ?? 0);
    const cy = sy(comp.placement?.y ?? 0);
    const box = componentLocalBox(comp);
    const rot = Number(comp.placement?.rotation ?? 0);
    const corners = [
      rotatePoint(box.minX, box.minY, rot),
      rotatePoint(box.maxX, box.minY, rot),
      rotatePoint(box.maxX, box.maxY, rot),
      rotatePoint(box.minX, box.maxY, rot),
    ].map(([rx, ry]) => [sx((comp.placement?.x ?? 0) + rx), sy((comp.placement?.y ?? 0) + ry)]);
    const polyPts = corners.map((c) => `${c[0].toFixed(1)},${c[1].toFixed(1)}`).join(' ');
    lines.push(`<polygon points="${polyPts}" fill="#1f2937" fill-opacity="0.45" stroke="#e2e8f0" stroke-width="1.3" stroke-dasharray="${view === 'pcb-drill' ? '3,2' : 'none'}"/>`);

    // Orientation / interface direction arrow from center toward local +Y
    const [ax, ay] = rotatePoint(0, Math.max(2.5, (box.maxY - box.minY) * 0.42), rot);
    const arrowEndX = sx((comp.placement?.x ?? 0) + ax);
    const arrowEndY = sy((comp.placement?.y ?? 0) + ay);
    lines.push(`<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${arrowEndX.toFixed(1)}" y2="${arrowEndY.toFixed(1)}" stroke="#f59e0b" stroke-width="1.4" marker-end="url(#arrow)"/>`);

    const sku = skuByRef.get(comp.ref) || comp.catalog?.skuId || comp.model || '';
    compDrawRecords.push({ comp, cx, cy, corners, sku });

    // Pads
    for (let idx = 0; idx < (comp.pads ?? []).length; idx += 1) {
      const pad = comp.pads[idx];
      const [wx, wy] = padWorldPos(comp, pad);
      const px = sx(wx);
      const py = sy(wy);
      const pw = Math.max(4, Number(pad.size?.[0] ?? 1.6) * scale);
      const ph = Math.max(4, Number(pad.size?.[1] ?? 1.6) * scale);
      const drill = Number(pad.drill ?? 0);
      const pin1 = isPin1(pad, idx);
      const key = `${comp.ref}.${pad.id}`;
      const net = padNetMap.get(key);
      const padFill = view === 'pcb-pinmap'
        ? netColor(net?.kind, net?.name)
        : pin1
          ? '#f59e0b'
          : '#d97706';

      allPadObstacles.push({ x0: px - pw / 2 - 2, y0: py - ph / 2 - 2, x1: px + pw / 2 + 2, y1: py + ph / 2 + 2 });

      if (pin1 || pad.shape === 'rect') {
        lines.push(`<rect x="${(px - pw / 2).toFixed(1)}" y="${(py - ph / 2).toFixed(1)}" width="${pw.toFixed(1)}" height="${ph.toFixed(1)}" fill="${padFill}" stroke="${pin1 ? '#fef08a' : '#111827'}" stroke-width="${pin1 ? '1.6' : '0.8'}"/>`);
      } else {
        lines.push(`<ellipse cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" rx="${(pw / 2).toFixed(1)}" ry="${(ph / 2).toFixed(1)}" fill="${padFill}" stroke="#111827" stroke-width="0.8"/>`);
      }
      if (drill > 0) {
        recordDrill(drill, true);
        const dr = Math.max(1.8, (drill * scale) / 2);
        const drillWarn = showDrillTable && drill < 0.95;
        lines.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${dr.toFixed(1)}" fill="#0d1117" stroke="${drillWarn ? '#ef4444' : '#cbd5e1'}" stroke-width="${drillWarn ? '1.8' : '0.9'}"/>`);
        if (showDrillTable) {
          lines.push(`<text x="${(px + dr + 3).toFixed(1)}" y="${(py + 3).toFixed(1)}" fill="${drillWarn ? '#fca5a5' : '#93c5fd'}" font-size="8.5">Ø${drill.toFixed(2)}mm</text>`);
        }
      }
      if (pin1) {
        const p1X = mirrored ? px + pw / 2 + 2 : px - pw / 2 - 2;
        const p1Y = py - ph / 2 - 2;
        lines.push(`<text x="${p1X.toFixed(1)}" y="${p1Y.toFixed(1)}" text-anchor="${mirrored ? 'start' : 'end'}" fill="#fef08a" font-size="8.5" font-weight="bold">P1</text>`);
        allPadObstacles.push(
          mirrored
            ? { x0: p1X - 2, y0: p1Y - 9, x1: p1X + 14, y1: p1Y + 2 }
            : { x0: p1X - 14, y0: p1Y - 9, x1: p1X + 2, y1: p1Y + 2 },
        );
      }
      if (showPinmapTable) {
        const label = `${pad.id}${net ? `:${net.name}` : pad.partPinId ? `(${pad.partPinId})` : ''}`;
        lines.push(`<text x="${(px + pw / 2 + 3).toFixed(1)}" y="${(py + 3).toFixed(1)}" fill="#f8fafc" font-size="8">${esc(label)}</text>`);
        pinmapRows.push({ key, partPinId: pad.partPinId ?? '-', net: net?.name ?? 'NC', kind: net?.kind ?? 'none', drill });
      }
    }
  }

  // Vias
  for (const via of board.vias ?? []) {
    const vx = sx(via.x);
    const vy = sy(via.y);
    const vr = Math.max(2, (Number(via.diameter ?? 0.6) * scale) / 2);
    const vd = Number(via.drill ?? 0.3);
    if (vd > 0) recordDrill(vd, true);
    lines.push(`<circle cx="${vx.toFixed(1)}" cy="${vy.toFixed(1)}" r="${vr.toFixed(1)}" fill="#94a3b8"/>`);
    lines.push(`<circle cx="${vx.toFixed(1)}" cy="${vy.toFixed(1)}" r="${Math.max(1, (vd * scale) / 2).toFixed(1)}" fill="#0d1117"/>`);
    allPadObstacles.push({ x0: vx - vr - 1, y0: vy - vr - 1, x1: vx + vr + 1, y1: vy + vr + 1 });
  }

  // Component silkscreen labels (pass 2: non-overlapping with pads/vias)
  const canvasBounds = {
    minX: 6,
    maxX: showPinmapTable || showDrillTable ? padMarginLeft + boardPxW + 18 : svgW - 6,
    minY: 48,
    maxY: svgH - 36,
  };
  for (const rec of compDrawRecords) {
    const layout = computeComponentLabelLayout({
      cx: rec.cx,
      cy: rec.cy,
      corners: rec.corners,
      obstacles: allPadObstacles,
      ref: rec.comp.ref,
      sku: rec.sku,
      showSku: view !== 'pcb-drill',
      canvasBounds,
    });
    const r = layout.ref;
    const anchor = r.align === 'center' ? 'middle' : r.align === 'right' ? 'end' : 'start';
    if (layout.placement !== 'inside') {
      lines.push(`<rect x="${(r.rect.x0 - 3).toFixed(1)}" y="${(r.rect.y0 - 2).toFixed(1)}" width="${(r.rect.x1 - r.rect.x0 + 6).toFixed(1)}" height="${(r.rect.y1 - r.rect.y0 + 4).toFixed(1)}" rx="2" fill="#0d1117" fill-opacity="0.86" stroke="#475569" stroke-width="0.8"/>`);
    }
    lines.push(`<text data-comp-label="${esc(rec.comp.ref)}" data-placement="${layout.placement}" x="${r.x.toFixed(1)}" y="${(r.y + 8).toFixed(1)}" text-anchor="${anchor}" fill="#ffffff" font-size="11" font-weight="bold">${esc(r.text)}</text>`);
    allPadObstacles.push(r.rect);
    if (layout.sku) {
      lines.push(`<text x="${layout.sku.x.toFixed(1)}" y="${(layout.sku.y + 7).toFixed(1)}" text-anchor="middle" fill="#9ca3af" font-size="8.5">${esc(layout.sku.text)}</text>`);
      allPadObstacles.push(layout.sku.rect);
    }
  }

  // Side legend table for pcb-pinmap or pcb-drill
  if (showPinmapTable) {
    const tx = padMarginLeft + boardPxW + 24;
    lines.push(`<rect x="${tx}" y="${padMarginTop}" width="300" height="${Math.max(200, Math.min(svgH - padMarginTop - 20, 44 + pinmapRows.length * 16))}" fill="#161b22" stroke="#30363d" rx="6"/>`);
    lines.push(`<text x="${tx + 12}" y="${padMarginTop + 22}" fill="#f0f6fc" font-size="11" font-weight="bold">PINMAP CROSS-CHECK (REF.PAD → NET)</text>`);
    for (let i = 0; i < Math.min(pinmapRows.length, 24); i += 1) {
      const row = pinmapRows[i];
      const ry = padMarginTop + 42 + i * 16;
      lines.push(`<text x="${tx + 12}" y="${ry}" fill="${netColor(row.kind, row.net)}" font-size="9.5">${esc(row.key.padEnd(10))} ${esc(String(row.partPinId).padEnd(8))} → ${esc(row.net)}</text>`);
    }
  } else if (showDrillTable) {
    const tx = padMarginLeft + boardPxW + 24;
    const entries = [...drillSummary.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    lines.push(`<rect x="${tx}" y="${padMarginTop}" width="210" height="${Math.max(140, 56 + entries.length * 18)}" fill="#161b22" stroke="#30363d" rx="6"/>`);
    lines.push(`<text x="${tx + 12}" y="${padMarginTop + 22}" fill="#f0f6fc" font-size="11" font-weight="bold">DRILL SCHEDULE</text>`);
    lines.push(`<text x="${tx + 12}" y="${padMarginTop + 38}" fill="#fca5a5" font-size="9">Red ring: drill &lt; 0.95mm</text>`);
    for (let i = 0; i < entries.length; i += 1) {
      const [label, count] = entries[i];
      lines.push(`<text x="${tx + 12}" y="${padMarginTop + 58 + i * 18}" fill="#e2e8f0" font-size="10">${esc(label)}: ${count}x</text>`);
    }
  }

  // Scale bar & copper layer legend at bottom
  const barMm = 10;
  const barPx = barMm * scale;
  const by = svgH - 22;
  lines.push(`<line x1="${padMarginLeft}" y1="${by}" x2="${(padMarginLeft + barPx).toFixed(1)}" y2="${by}" stroke="#34d399" stroke-width="2.5"/>`);
  const copperLegend = (view === 'pcb-top' || view === 'pcb-bottom')
    ? ` | TOP=RED | BOT=BLUE`
    : '';
  lines.push(`<text x="${(padMarginLeft + barPx + 8).toFixed(1)}" y="${by + 4}" fill="#8b949e" font-size="10">${barMm} mm scale${copperLegend} | Pin1 = gold square (P1) | Arrow = orientation</text>`);
  lines.push('</svg>\n');

  return { svg: lines.join('\n'), width: svgW, height: svgH };
}
