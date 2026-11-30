/**
 * preview/layout：视图模型 → 几何布局 → SVG 字符串。render 命令与 preview 服务共用，纯函数、确定性
 * （同一输入逐字节同一输出，无时间戳/随机数）。主控板在左，模块纵向排在右，导线走中间的每网一条竖通道。
 */
import { matchAsset, assetDataUri } from './assets.mjs';

const BOARD_X = 40, TOP = 70, BOARD_W = 240, MOD_W = 230, PIN_DY = 22, MOD_GAP = 26, CH_STEP = 16;
const COLORS = { power: '#d33c3c', ground: '#333a45', bus: '#2f6fd6', signal: '#1f9d6b' };

export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * @param {ReturnType<import('./model.mjs').loadModel>} model
 * @param {{assets?: any[]}} [opts] assets 为 loadAssetIndex 结果
 */
export function layoutModel(model, { assets = [] } = {}) {
  const comps = model.components;
  let board = comps.find((c) => c.kind === 'mcu' || c.kind === 'board' || c.kind === 'controller');
  const synthetic = !board;
  if (!board) board = { ref: 'BOARD', model: model.boardId ?? 'board', kind: 'board', keys: [], pins: [], declaredPins: [] };
  const boardKeys = [...board.keys, model.boardId].filter(Boolean);
  const modules = comps.filter((c) => c !== board).slice().sort((a, b) => a.ref.localeCompare(b.ref, 'en'));

  const boardH = Math.max(170, board.pins.length * PIN_DY + 70);
  const nets = model.nets.filter((n) => n.endpoints.length >= 2);
  const channelW = Math.max(140, 60 + nets.length * CH_STEP);
  const modX = BOARD_X + BOARD_W + channelW;

  /** @type {Map<string, {x:number,y:number,side:'left'|'right'}>} */
  const anchors = new Map();
  const boxes = [];
  const mkBox = (c, x, y, w, h, side, keys) => {
    const asset = matchAsset(keys, assets);
    const pins = c.pins.map((p, i) => {
      const py = y + 50 + i * PIN_DY;
      const px = side === 'right' ? x + w : x;
      anchors.set(`${c.ref}.${p}`, { x: px, y: py, side });
      return { id: p, x: px, y: py };
    });
    boxes.push({ ref: c.ref, model: c.model, kind: c.kind, x, y, w, h, side, pins, image: asset ? assetDataUri(asset.svg) : null, extraPins: Math.max(0, c.declaredPins.filter((d) => !c.pins.includes(d)).length) });
  };
  mkBox(board, BOARD_X, TOP, BOARD_W, boardH, 'right', boardKeys);
  let y = TOP;
  for (const m of modules) {
    const h = Math.max(84, m.pins.length * PIN_DY + 50);
    mkBox(m, modX, y, MOD_W, h, 'left', m.keys);
    y += h + MOD_GAP;
  }

  const wires = nets.map((n, i) => {
    const cx = BOARD_X + BOARD_W + 40 + i * CH_STEP;
    const pts = n.endpoints.map((e) => anchors.get(`${e.ref}.${e.pin}`)).filter(Boolean);
    const ys = pts.map((p) => p.y);
    const segs = pts.map((p) => ({ x1: p.x, y1: p.y, x2: cx, y2: p.y }));
    const trunk = { x1: cx, y1: Math.min(...ys), x2: cx, y2: Math.max(...ys) };
    const label = pts.filter((p) => p.side === 'left').map((p) => ({ x: p.x - 8, y: p.y - 4 }));
    return { id: n.id, name: n.name, kind: n.kind, color: COLORS[n.kind] ?? COLORS.signal, segs, trunk, junctions: pts.length > 2 ? pts.map((p) => ({ x: cx, y: p.y })) : [], label };
  });

  const height = Math.max(TOP + boardH, y) + 40;
  const width = modX + MOD_W + 40;
  return { width, height, title: model.name, boardId: model.boardId, synthetic, boxes, wires };
}

/** @param {ReturnType<typeof layoutModel>} L */
export function renderSvg(L) {
  const o = [];
  o.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${L.width} ${L.height}" width="${L.width}" height="${L.height}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="12">`);
  o.push(`<rect x="0" y="0" width="${L.width}" height="${L.height}" fill="#f7f8fa"/>`);
  o.push(`<text x="${BOARD_X}" y="34" font-size="18" font-weight="600" fill="#111">${esc(L.title)}</text>`);
  if (L.boardId) o.push(`<text x="${BOARD_X}" y="52" fill="#667">board: ${esc(L.boardId)}</text>`);
  for (const b of L.boxes) {
    const isBoard = b.side === 'right';
    o.push(`<g class="box" data-ref="${esc(b.ref)}">`);
    o.push(`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8" fill="${isBoard ? '#e8f0fe' : '#ffffff'}" stroke="${isBoard ? '#3d6fd8' : '#9aa3b2'}" stroke-width="1.5"/>`);
    if (b.image) {
      const iw = 64, ih = Math.min(64, b.h - 40);
      const ix = isBoard ? b.x + 10 : b.x + b.w - iw - 10;
      o.push(`<image x="${ix}" y="${b.y + 30}" width="${iw}" height="${ih}" href="${b.image}" preserveAspectRatio="xMidYMid meet"/>`);
    }
    const tx = isBoard ? b.x + 12 : b.x + 12;
    o.push(`<text x="${tx}" y="${b.y + 20}" font-weight="600" fill="#111">${esc(b.ref)}</text>`);
    o.push(`<text x="${tx + 8 + b.ref.length * 8}" y="${b.y + 20}" fill="#556">${esc(trunc(b.model, isBoard ? 24 : 22))}</text>`);
    for (const p of b.pins) {
      o.push(`<circle cx="${p.x}" cy="${p.y}" r="3.5" fill="#fff" stroke="#556" stroke-width="1.2"/>`);
      if (isBoard) o.push(`<text x="${p.x - 8}" y="${p.y + 4}" text-anchor="end" fill="#223">${esc(p.id)}</text>`);
      else o.push(`<text x="${p.x + 8}" y="${p.y + 4}" fill="#223">${esc(p.id)}</text>`);
    }
    if (b.extraPins) o.push(`<text x="${tx}" y="${b.y + b.h - 8}" font-size="10" fill="#889">+${b.extraPins} unconnected pin(s)</text>`);
    o.push('</g>');
  }
  for (const w of L.wires) {
    o.push(`<g class="net" data-net="${esc(w.id)}" stroke="${w.color}" stroke-width="2" fill="none">`);
    for (const s of w.segs) o.push(`<line x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}"/>`);
    if (w.trunk.y1 !== w.trunk.y2) o.push(`<line x1="${w.trunk.x1}" y1="${w.trunk.y1}" x2="${w.trunk.x2}" y2="${w.trunk.y2}"/>`);
    for (const j of w.junctions) o.push(`<circle cx="${j.x}" cy="${j.y}" r="3" fill="${w.color}" stroke="none"/>`);
    for (const l of w.label) o.push(`<text x="${l.x}" y="${l.y}" text-anchor="end" font-size="10" fill="${w.color}" stroke="none">${esc(w.name)}</text>`);
    o.push('</g>');
  }
  if (!L.boxes.length || (L.boxes.length === 1 && L.synthetic)) o.push(`<text x="${BOARD_X}" y="${L.height - 14}" fill="#a33">no components in board/netlist.json</text>`);
  o.push('</svg>');
  return o.join('\n') + '\n';
}

function trunc(s, n) { s = String(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
