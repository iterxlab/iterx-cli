/**
 * [INPUT]: 依赖 board/board.json、可选 docs/01-selection.json 与 board/netlist.json、preview/layout 的接线布局对象以及 preview/png-encoder 的无损 PNG 编码。
 * [OUTPUT]: 对外提供 renderPcbViewPng(board, view, { selection, netlist }) 与 renderWiringPng(layout)：
 *   零外部依赖将 PCB（pcb-top/pcb-bottom/pcb-drill/pcb-pinmap）与接线布局（wiring）光栅化为高对比度、确定性的标准 RGBA PNG，
 *   可直接用于社区正文内嵌图与 --images（规避 SVG XSS 限制，解决 CLI-027）。
 * [POS]: preview 的纯 JS 栅格 PNG 渲染叶子，服务 commands/render.mjs（--format png|both 与 --out *.png）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { encodePngRgba } from './png-encoder.mjs';

/** 轻量 5×7 大写+数字+符号点阵字库（每行 5 bit）。 */
const FONT_5X7 = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 14],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 2, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 2, 4, 8, 31],
  '3': [30, 1, 1, 14, 1, 1, 30],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '5': [31, 16, 30, 1, 1, 17, 14],
  '6': [14, 16, 30, 17, 17, 17, 14],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 1, 14],
  '.': [0, 0, 0, 0, 0, 12, 12],
  ',': [0, 0, 0, 0, 4, 4, 8],
  ':': [0, 12, 12, 0, 12, 12, 0],
  '-': [0, 0, 0, 31, 0, 0, 0],
  '_': [0, 0, 0, 0, 0, 0, 31],
  '+': [0, 4, 4, 31, 4, 4, 0],
  '/': [1, 2, 2, 4, 8, 8, 16],
  '(': [2, 4, 8, 8, 8, 4, 2],
  ')': [8, 4, 2, 2, 2, 4, 8],
  '<': [2, 4, 8, 16, 8, 4, 2],
  '>': [8, 4, 2, 1, 2, 4, 8],
  '=': [0, 0, 31, 0, 31, 0, 0],
  '|': [4, 4, 4, 4, 4, 4, 4],
  '#': [10, 31, 10, 10, 31, 10, 0],
};

function hexToRgba(hex, alpha = 255) {
  const clean = String(hex ?? '#ffffff').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const n = parseInt(full.slice(0, 6), 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, Math.max(0, Math.min(255, Math.round(alpha)))];
}

function createCanvas(width, height, bgHex = '#0d1117') {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const buf = new Uint8Array(w * h * 4);
  const bg = hexToRgba(bgHex, 255);
  for (let i = 0; i < w * h; i += 1) {
    buf[i * 4] = bg[0];
    buf[i * 4 + 1] = bg[1];
    buf[i * 4 + 2] = bg[2];
    buf[i * 4 + 3] = 255;
  }

  const blend = (x, y, c) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= w || iy < 0 || iy >= h) return;
    const idx = (iy * w + ix) * 4;
    const a = c[3] / 255;
    if (a >= 0.999) {
      buf[idx] = c[0];
      buf[idx + 1] = c[1];
      buf[idx + 2] = c[2];
      buf[idx + 3] = 255;
    } else if (a > 0) {
      const inv = 1 - a;
      buf[idx] = Math.round(c[0] * a + buf[idx] * inv);
      buf[idx + 1] = Math.round(c[1] * a + buf[idx + 1] * inv);
      buf[idx + 2] = Math.round(c[2] * a + buf[idx + 2] * inv);
      buf[idx + 3] = 255;
    }
  };

  const fillRect = (x, y, rw, rh, c) => {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(w - 1, Math.ceil(x + rw) - 1);
    const y1 = Math.min(h - 1, Math.ceil(y + rh) - 1);
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) blend(px, py, c);
    }
  };

  const strokeRect = (x, y, rw, rh, c, thick = 1) => {
    const t = Math.max(1, Math.round(thick));
    fillRect(x, y, rw, t, c);
    fillRect(x, y + rh - t, rw, t, c);
    fillRect(x, y, t, rh, c);
    fillRect(x + rw - t, y, t, rh, c);
  };

  const fillCircle = (cx, cy, r, c) => {
    const rr = r * r;
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(w - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(h - 1, Math.ceil(cy + r));
    for (let py = y0; py <= y1; py += 1) {
      const dy = py - cy;
      for (let px = x0; px <= x1; px += 1) {
        const dx = px - cx;
        if (dx * dx + dy * dy <= rr) blend(px, py, c);
      }
    }
  };

  const strokeCircle = (cx, cy, r, c, thick = 1.5) => {
    const outer = (r + thick / 2) ** 2;
    const inner = Math.max(0, r - thick / 2) ** 2;
    const pad = Math.ceil(r + thick);
    const x0 = Math.max(0, Math.floor(cx - pad));
    const x1 = Math.min(w - 1, Math.ceil(cx + pad));
    const y0 = Math.max(0, Math.floor(cy - pad));
    const y1 = Math.min(h - 1, Math.ceil(cy + pad));
    for (let py = y0; py <= y1; py += 1) {
      const dy = py - cy;
      for (let px = x0; px <= x1; px += 1) {
        const d2 = (px - cx) ** 2 + dy * dy;
        if (d2 <= outer && d2 >= inner) blend(px, py, c);
      }
    }
  };

  const drawLine = (x1, y1, x2, y2, c, thick = 1.5) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) * 1.5));
    const rad = Math.max(0.5, thick / 2);
    for (let i = 0; i <= steps; i += 1) {
      const px = x1 + (dx * i) / steps;
      const py = y1 + (dy * i) / steps;
      if (rad <= 0.8) blend(px, py, c);
      else fillCircle(px, py, rad, c);
    }
  };

  const fillPolygon = (pts, c) => {
    if (!pts || pts.length < 3) return;
    let minY = Infinity, maxY = -Infinity;
    for (const [, y] of pts) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const yStart = Math.max(0, Math.floor(minY));
    const yEnd = Math.min(h - 1, Math.ceil(maxY));
    for (let py = yStart; py <= yEnd; py += 1) {
      const xs = [];
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i];
        const [xj, yj] = pts[j];
        if ((yi > py) !== (yj > py)) {
          xs.push(xi + ((py - yi) * (xj - xi)) / (yj - yi));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const x0 = Math.max(0, Math.floor(xs[k]));
        const x1 = Math.min(w - 1, Math.ceil(xs[k + 1]));
        for (let px = x0; px <= x1; px += 1) blend(px, py, c);
      }
    }
  };

  const strokePolygon = (pts, c, thick = 1.5) => {
    for (let i = 0; i < pts.length; i += 1) {
      const [x1, y1] = pts[i];
      const [x2, y2] = pts[(i + 1) % pts.length];
      drawLine(x1, y1, x2, y2, c, thick);
    }
  };

  const drawText = (text, x, y, c, { scale = 1, align = 'left' } = {}) => {
    const clean = String(text ?? '').toUpperCase().replace(/[^A-Z0-9 .,:_+/<>=\-|#()-]/g, ' ');
    const charW = 6 * scale;
    const totalW = clean.length * charW;
    let cursorX = align === 'center' ? x - totalW / 2 : align === 'right' ? x - totalW : x;
    for (let i = 0; i < clean.length; i += 1) {
      const glyph = FONT_5X7[clean[i]] ?? FONT_5X7[' '];
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col += 1) {
          if ((bits >> (4 - col)) & 1) {
            fillRect(cursorX + col * scale, y + row * scale, scale, scale, c);
          }
        }
      }
      cursorX += charW;
    }
  };

  return {
    width: w,
    height: h,
    rgba: buf,
    fillRect,
    strokeRect,
    fillCircle,
    strokeCircle,
    drawLine,
    fillPolygon,
    strokePolygon,
    drawText,
  };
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
  for (const net of [...(board?.nets ?? []), ...(netlist?.nets ?? [])]) {
    for (const pin of net.pins ?? []) {
      if (!map.has(pin)) map.set(pin, { name: net.name, kind: net.kind ?? 'signal' });
    }
  }
  return map;
}

function netColorHex(kind, name) {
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

/** 将 PCB 视觉核对视图光栅化为标准 PNG（与 pcb-svg 同坐标与同高亮规则）。 */
export function renderPcbViewPng(board, view, { selection = null, netlist = null } = {}) {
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

  const imgW = Math.ceil(padMarginLeft + boardPxW + padMarginRight);
  const imgH = Math.ceil(Math.max(padMarginTop + boardPxH + padMarginBottom, showPinmapTable ? 480 : 380));

  const sx = (x) => padMarginLeft + (mirrored ? bounds.maxX - x : x - bounds.minX) * scale;
  const sy = (y) => padMarginTop + (bounds.maxY - y) * scale;

  const padNetMap = buildPadNetIndex(board, netlist);
  const skuByRef = new Map();
  for (const item of selection?.items ?? []) {
    if (item?.instance_id) skuByRef.set(item.instance_id, item.sku_id ?? item.id ?? '');
  }

  const cv = createCanvas(imgW, imgH, '#0d1117');

  // Header
  const titleMap = {
    'pcb-top': 'PCB TOP VIEW (COPPER + SILKSCREEN + PIN1)',
    'pcb-bottom': 'PCB BOTTOM VIEW (MIRRORED X)',
    'pcb-drill': 'PCB DRILL AUDIT (THT >= 0.95MM)',
    'pcb-pinmap': 'PCB PINMAP CROSS-CHECK',
  };
  cv.fillRect(0, 0, imgW, 44, hexToRgba('#161b22'));
  cv.drawText(titleMap[view] ?? view, 16, 16, hexToRgba('#f0f6fc'), { scale: 1.5 });
  cv.drawText(
    `${bounds.width.toFixed(1)}X${bounds.height.toFixed(1)}MM | ${(board.components ?? []).length} PARTS | ${(board.traces ?? []).length} TRACES`,
    imgW - 16,
    18,
    hexToRgba('#8b949e'),
    { scale: 1, align: 'right' },
  );

  // Ruler grid
  const stepMm = Math.max(bounds.width, bounds.height) > 120 ? 10 : 5;
  const gridColor = hexToRgba('#21262d');
  const mutedColor = hexToRgba('#8b949e');
  for (let x = Math.ceil(bounds.minX / stepMm) * stepMm; x <= bounds.maxX + 1e-4; x += stepMm) {
    const px = sx(x);
    cv.drawLine(px, padMarginTop, px, padMarginTop + boardPxH, gridColor, 1);
    cv.drawText(`${x.toFixed(0)}`, px, padMarginTop - 12, mutedColor, { scale: 1, align: 'center' });
  }
  for (let y = Math.ceil(bounds.minY / stepMm) * stepMm; y <= bounds.maxY + 1e-4; y += stepMm) {
    const py = sy(y);
    cv.drawLine(padMarginLeft, py, padMarginLeft + boardPxW, py, gridColor, 1);
    cv.drawText(`${y.toFixed(0)}`, padMarginLeft - 8, py - 3, mutedColor, { scale: 1, align: 'right' });
  }

  // Board outline
  const boardFill = hexToRgba(view === 'pcb-drill' ? '#111827' : '#0f2d1e');
  const boardStroke = hexToRgba('#34d399');
  if (board.outline?.shape === 'polygon' && Array.isArray(board.outline.points)) {
    const pts = board.outline.points.map((p) => [sx(p[0]), sy(p[1])]);
    cv.fillPolygon(pts, boardFill);
    cv.strokePolygon(pts, boardStroke, 2);
  } else {
    cv.fillRect(padMarginLeft, padMarginTop, boardPxW, boardPxH, boardFill);
    cv.strokeRect(padMarginLeft, padMarginTop, boardPxW, boardPxH, boardStroke, 2);
  }

  // Traces
  if (view === 'pcb-top' || view === 'pcb-bottom') {
    const orderedLayers = view === 'pcb-top' ? ['bottom', 'top'] : ['top', 'bottom'];
    for (const layer of orderedLayers) {
      const hex = layer === 'top' ? '#f85149' : '#58a6ff';
      const alpha = (view === 'pcb-top' && layer === 'top') || (view === 'pcb-bottom' && layer === 'bottom') ? 235 : 82;
      const color = hexToRgba(hex, alpha);
      for (const tr of board.traces ?? []) {
        if ((tr.layer ?? 'top') !== layer || !Array.isArray(tr.path) || tr.path.length < 2) continue;
        const sw = Math.max(1.4, Number(tr.width ?? 0.25) * scale);
        for (let i = 0; i + 1 < tr.path.length; i += 1) {
          cv.drawLine(sx(tr.path[i][0]), sy(tr.path[i][1]), sx(tr.path[i + 1][0]), sy(tr.path[i + 1][1]), color, sw);
        }
      }
    }
  }

  // Standalone drills
  const drillSummary = new Map();
  const recordDrill = (diam, isPth) => {
    const key = `${Number(diam).toFixed(2)}MM ${isPth ? 'PTH' : 'NPTH'}`;
    drillSummary.set(key, (drillSummary.get(key) ?? 0) + 1);
  };
  for (const drill of board.drills ?? []) {
    const d = Number(drill.diameter ?? 0);
    if (d <= 0) continue;
    recordDrill(d, false);
    const cx = sx(drill.x);
    const cy = sy(drill.y);
    const r = Math.max(2.5, (d * scale) / 2);
    cv.fillCircle(cx, cy, r, hexToRgba('#0d1117'));
    cv.strokeCircle(cx, cy, r, hexToRgba('#e5e7eb'), 1.5);
  }

  // Components & pads
  const pinmapRows = [];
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
    cv.fillPolygon(corners, hexToRgba('#1f2937', 115));
    cv.strokePolygon(corners, hexToRgba('#e2e8f0'), 1.4);

    // Orientation arrow
    const [ax, ay] = rotatePoint(0, Math.max(2.5, (box.maxY - box.minY) * 0.42), rot);
    cv.drawLine(cx, cy, sx((comp.placement?.x ?? 0) + ax), sy((comp.placement?.y ?? 0) + ay), hexToRgba('#f59e0b'), 1.6);

    const sku = skuByRef.get(comp.ref) || comp.catalog?.skuId || comp.model || '';
    cv.drawText(comp.ref, cx, cy - 10, hexToRgba('#ffffff'), { scale: 1.2, align: 'center' });
    if (sku && view !== 'pcb-drill') {
      cv.drawText(String(sku).slice(0, 14), cx, cy + 8, hexToRgba('#9ca3af'), { scale: 1, align: 'center' });
    }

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
      const padFillHex = view === 'pcb-pinmap' ? netColorHex(net?.kind, net?.name) : pin1 ? '#f59e0b' : '#d97706';

      if (pin1 || pad.shape === 'rect') {
        cv.fillRect(px - pw / 2, py - ph / 2, pw, ph, hexToRgba(padFillHex));
        cv.strokeRect(px - pw / 2, py - ph / 2, pw, ph, hexToRgba(pin1 ? '#fef08a' : '#111827'), pin1 ? 1.5 : 1);
      } else {
        cv.fillCircle(px, py, Math.max(pw, ph) / 2, hexToRgba(padFillHex));
      }
      if (drill > 0) {
        recordDrill(drill, true);
        const dr = Math.max(1.8, (drill * scale) / 2);
        const drillWarn = showDrillTable && drill < 0.95;
        cv.fillCircle(px, py, dr, hexToRgba('#0d1117'));
        cv.strokeCircle(px, py, dr, hexToRgba(drillWarn ? '#ef4444' : '#cbd5e1'), drillWarn ? 2 : 1);
      }
      if (pin1) {
        cv.drawText('P1', px - pw / 2 - 2, py - ph / 2 - 9, hexToRgba('#fef08a'), { scale: 1, align: 'right' });
      }
      if (showPinmapTable) {
        pinmapRows.push({ key, partPinId: pad.partPinId ?? '-', net: net?.name ?? 'NC', kind: net?.kind ?? 'none' });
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
    cv.fillCircle(vx, vy, vr, hexToRgba('#94a3b8'));
    cv.fillCircle(vx, vy, Math.max(1, (vd * scale) / 2), hexToRgba('#0d1117'));
  }

  // Side table
  if (showPinmapTable) {
    const tx = padMarginLeft + boardPxW + 24;
    const th = Math.max(200, Math.min(imgH - padMarginTop - 20, 44 + pinmapRows.length * 16));
    cv.fillRect(tx, padMarginTop, 300, th, hexToRgba('#161b22'));
    cv.strokeRect(tx, padMarginTop, 300, th, hexToRgba('#30363d'), 1);
    cv.drawText('PINMAP (REF.PAD -> NET)', tx + 12, padMarginTop + 14, hexToRgba('#f0f6fc'), { scale: 1 });
    for (let i = 0; i < Math.min(pinmapRows.length, 22); i += 1) {
      const row = pinmapRows[i];
      cv.drawText(
        `${row.key.slice(0, 10).padEnd(10)} ${String(row.partPinId).slice(0, 7).padEnd(7)} -> ${row.net.slice(0, 12)}`,
        tx + 12,
        padMarginTop + 34 + i * 16,
        hexToRgba(netColorHex(row.kind, row.net)),
        { scale: 1 },
      );
    }
  } else if (showDrillTable) {
    const tx = padMarginLeft + boardPxW + 24;
    const entries = [...drillSummary.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const th = Math.max(140, 56 + entries.length * 18);
    cv.fillRect(tx, padMarginTop, 210, th, hexToRgba('#161b22'));
    cv.strokeRect(tx, padMarginTop, 210, th, hexToRgba('#30363d'), 1);
    cv.drawText('DRILL SCHEDULE', tx + 12, padMarginTop + 14, hexToRgba('#f0f6fc'), { scale: 1 });
    cv.drawText('RED RING < 0.95MM', tx + 12, padMarginTop + 30, hexToRgba('#fca5a5'), { scale: 1 });
    for (let i = 0; i < entries.length; i += 1) {
      const [label, count] = entries[i];
      cv.drawText(`${label}: ${count}X`, tx + 12, padMarginTop + 50 + i * 18, hexToRgba('#e2e8f0'), { scale: 1 });
    }
  }

  // Bottom scale bar
  const barPx = 10 * scale;
  const by = imgH - 22;
  cv.drawLine(padMarginLeft, by, padMarginLeft + barPx, by, hexToRgba('#34d399'), 2.5);
  cv.drawText('10MM SCALE | P1=GOLD | ARROW=ORIENT', padMarginLeft + barPx + 8, by - 4, mutedColor, { scale: 1 });

  return { png: encodePngRgba(cv.width, cv.height, cv.rgba), width: cv.width, height: cv.height };
}

/** 将 layoutModel(model) 的接线布局光栅化为标准高对比度 PNG。 */
export function renderWiringPng(layout) {
  const cv = createCanvas(layout.width, layout.height, '#f7f8fa');
  cv.fillRect(0, 0, layout.width, 56, hexToRgba('#eef2f7'));
  cv.drawText(String(layout.title || 'WIRING').slice(0, 36), 40, 14, hexToRgba('#111827'), { scale: 1.5 });
  if (layout.boardId) {
    cv.drawText(`BOARD: ${layout.boardId}`, 40, 36, hexToRgba('#4b5563'), { scale: 1 });
  }

  for (const b of layout.boxes ?? []) {
    const isBoard = b.side === 'right';
    cv.fillRect(b.x, b.y, b.w, b.h, hexToRgba(isBoard ? '#e8f0fe' : '#ffffff'));
    cv.strokeRect(b.x, b.y, b.w, b.h, hexToRgba(isBoard ? '#3d6fd8' : '#9aa3b2'), 2);
    cv.drawText(`${b.ref} ${String(b.model ?? '').slice(0, 18)}`, b.x + 12, b.y + 12, hexToRgba('#111827'), { scale: 1 });
    for (const p of b.pins ?? []) {
      cv.fillCircle(p.x, p.y, 4, hexToRgba('#ffffff'));
      cv.strokeCircle(p.x, p.y, 4, hexToRgba('#475569'), 1.5);
      if (isBoard) {
        cv.drawText(String(p.id), p.x - 10, p.y - 3, hexToRgba('#1f2937'), { scale: 1, align: 'right' });
      } else {
        cv.drawText(String(p.id), p.x + 10, p.y - 3, hexToRgba('#1f2937'), { scale: 1 });
      }
    }
  }

  for (const w of layout.wires ?? []) {
    const col = hexToRgba(w.color || '#1f9d6b');
    for (const s of w.segs ?? []) {
      cv.drawLine(s.x1, s.y1, s.x2, s.y2, col, 2);
    }
    if (w.trunk && w.trunk.y1 !== w.trunk.y2) {
      cv.drawLine(w.trunk.x1, w.trunk.y1, w.trunk.x2, w.trunk.y2, col, 2);
    }
    for (const j of w.junctions ?? []) {
      cv.fillCircle(j.x, j.y, 3.5, col);
    }
    for (const l of w.label ?? []) {
      cv.drawText(String(w.name ?? '').slice(0, 14), l.x, l.y - 7, col, { scale: 1, align: 'right' });
    }
  }

  return { png: encodePngRgba(cv.width, cv.height, cv.rgba), width: cv.width, height: cv.height };
}
