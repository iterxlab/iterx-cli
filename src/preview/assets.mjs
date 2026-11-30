/**
 * preview/assets：定位桌面端 simulation-assets（velxio 元件 SVG），按元件 slug/型号做确定性匹配，
 * 返回可内嵌的 data URI。找不到资产目录时一切照常，只是盒子没有图片。
 * 资产目录只来自 ITERX_SIM_ASSETS_DIR（指向含 manifest.json 的 simulation-assets 目录；空串或未设置 = 无图片）。
 * [INPUT]: 依赖 node:fs / node:path 与环境变量 ITERX_SIM_ASSETS_DIR。
 * [OUTPUT]: 提供 findAssetsDir、loadAssetIndex、matchAsset、assetDataUri。
 * [POS]: preview 的资产定位与匹配层，被 commands/render.mjs 与 preview/layout.mjs 消费；不含任何开发机路径。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MAX_SVG_BYTES = 400_000;

/** @param {{env?:Record<string,string|undefined>}} [o] */
export function findAssetsDir({ env = process.env } = {}) {
  const dir = env.ITERX_SIM_ASSETS_DIR;
  return dir && existsSync(join(dir, 'manifest.json')) ? dir : null;
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const cache = new Map();

/** 资产索引：[{stem, svg, image:boolean, i}] */
export function loadAssetIndex(dir) {
  if (!dir) return [];
  if (cache.has(dir)) return cache.get(dir);
  let list = [];
  try {
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    list = (m.assets ?? []).map((a, i) => {
      const last = String(a.upstream_id ?? '').split('/').pop() ?? '';
      const image = last.endsWith('.svg');
      const stem = norm(last.replace(/\.(svg|tsx?|js)$/, '').replace(/[-_]?elements?$/i, ''));
      return { stem, svg: a.svg ? join(dir, a.svg) : null, image, i };
    }).filter((a) => a.stem && a.svg);
  } catch { list = []; }
  cache.set(dir, list);
  return list;
}

/**
 * 为元件挑一个资产：key 等于 stem 最优；否则 key 包含 stem（stem>=4 字符），stem 越长越优；
 * 同分时优先原生 .svg 图片，再按 manifest 顺序。完全确定性。
 * @param {string[]} keys @param {ReturnType<typeof loadAssetIndex>} index
 */
export function matchAsset(keys, index) {
  const ks = keys.map(norm).filter(Boolean);
  let best = null;
  for (const a of index) {
    let score = 0;
    for (const k of ks) {
      if (k === a.stem) score = Math.max(score, 1000 + a.stem.length);
      else if (a.stem.length >= 4 && k.includes(a.stem)) score = Math.max(score, a.stem.length);
    }
    if (!score) continue;
    const s = [score, a.image ? 1 : 0, -a.i];
    if (!best || cmp(s, best.s) > 0) best = { a, s };
  }
  return best?.a ?? null;
}
function cmp(x, y) { for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; }

/** 读取 SVG 为 data URI（过大或不可读返回 null） */
export function assetDataUri(path) {
  if (!path) return null;
  const k = `uri:${path}`;
  if (cache.has(k)) return cache.get(k);
  let uri = null;
  try { if (statSync(path).size <= MAX_SVG_BYTES) uri = `data:image/svg+xml;base64,${readFileSync(path).toString('base64')}`; } catch { /* missing */ }
  cache.set(k, uri);
  return uri;
}
