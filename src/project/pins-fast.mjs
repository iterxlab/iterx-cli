/**
 * [INPUT]: 零 cli-core 依赖；仅依赖 node:fs/promises 与 node:path，直接读取 board/netlist.json 成员与 选型/ 采用快照针脚表。
 * [OUTPUT]: 对外提供 tryListPinsFast(project, ref, lookup) — 正常项目零 cli-core 列出各成员针脚表，遇损坏网表或异常快照返回 null 交由 connect.mjs 走完整校验与报错。
 * [POS]: project 的 `iterx netlist pins` 只读快路径叶子；与 connect.mjs listPins 输出逐字段一致，不写入磁盘。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const missing = (e) => e?.code === 'ENOENT' || e?.code === 'ENOTDIR';

const SNAPSHOT_DIR = '选型';
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

function pinDefs(component) {
  const pins = isRecord(component?.part_pins) && Array.isArray(component.part_pins.pins) ? component.part_pins.pins.filter(isRecord) : [];
  return pins.length ? pins : null;
}

const signalsOf = (def) => (Array.isArray(def.signals) ? def.signals.map((s) => str(isRecord(s) ? s.signal : s)).filter(Boolean) : []);
function pinLabel(def) {
  const id = str(def.id);
  const name = str(def.name);
  const sigs = signalsOf(def).filter((s) => s !== id);
  return `${id || name}${name && name !== id ? `(${name})` : ''}${sigs.length ? `[${sigs.join(',')}]` : ''}`;
}

function partPinIds(part) {
  const pins = part?.pins ?? part?.part?.pins;
  if (!Array.isArray(pins) || !pins.length) return null;
  const ids = new Set();
  for (const p of pins) {
    if (typeof p === 'string') ids.add(p);
    else if (isRecord(p)) for (const k of ['id', 'pin_id', 'name']) if (typeof p[k] === 'string') ids.add(p[k]);
  }
  return ids;
}

function parseJsonObject(v) {
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      return isRecord(parsed) ? parsed : null;
    } catch { return null; }
  }
  return isRecord(v) ? v : null;
}

/**
 * 读取 选型/<dir>/part.json 采用快照并按 canonical part_id / id / slug / sku_id 建索引。
 * 遇到符号链接、非普通文件、超大文件或损坏 JSON 时返回 null（由调用方回落 cli-core 走严格 ADOPTION_SNAPSHOT_INVALID 报错）。
 */
async function readAdoptedPinIndex(root) {
  const dirAbs = path.join(root, SNAPSHOT_DIR);
  let entries;
  try {
    entries = await readdir(dirAbs, { withFileTypes: true });
  } catch (e) {
    if (missing(e)) return new Map();
    return null;
  }
  const index = new Map();
  const tasks = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isSymbolicLink()) return null;
    if (!entry.isDirectory()) continue;
    tasks.push((async () => {
      const fileAbs = path.join(dirAbs, entry.name, 'part.json');
      let st;
      try { st = await lstat(fileAbs); } catch (e) { if (missing(e)) return true; return false; }
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SNAPSHOT_BYTES) return false;
      let doc;
      try { doc = JSON.parse(await readFile(fileAbs, 'utf8')); } catch { return false; }
      if (!isRecord(doc)) return false;
      const part = isRecord(doc.part) ? doc.part : doc;
      const pins = parseJsonObject(doc.part_pins ?? part.part_pins);
      const keys = new Set();
      for (const candidate of [doc.part_id, doc.id, doc.slug, doc.sku_id, part.id, part.part_id, part.slug, doc.sku?.sku_id, entry.name]) {
        if (typeof candidate === 'string' && candidate.trim()) keys.add(candidate.trim());
      }
      if (pins) {
        for (const k of keys) if (!index.has(k)) index.set(k, pins);
      }
      return true;
    })());
  }
  const ok = (await Promise.all(tasks)).every(Boolean);
  return ok ? index : null;
}

/**
 * 零 cli-core 的 `iterx netlist pins` 快路径。
 * 任意结构不合法（缺网表、网表字段缺失、采用快照损坏或 ref 不存在需抛 ConnectError）均返回 null，回落 connect.mjs。
 */
export async function tryListPinsFast(project, ref, lookup) {
  if (!project?.netlist?.exists || project.netlist.error) return null;
  const raw = project.netlist.data;
  if (!isRecord(raw) || !Array.isArray(raw.components) || !Array.isArray(raw.nets)) return null;
  for (const c of raw.components) {
    if (!isRecord(c) || !str(c.ref) || !str(c.model) || !str(c.kind)) return null;
  }
  const matched = ref ? raw.components.filter((c) => c.ref === ref) : raw.components;
  if (ref && !matched.length) return null;

  const needsSnapshot = matched.some((c) => !pinDefs(c) && (c.catalog_ref ?? c.slug) && !(isRecord(c.part_model) && c.part_model.project_part));
  let snapshotPins = null;
  if (needsSnapshot) {
    snapshotPins = await readAdoptedPinIndex(project.root);
    if (!snapshotPins) return null;
  }

  return Promise.all(matched.map(async (c) => {
    let defs = pinDefs(c);
    if (!defs && snapshotPins && !(isRecord(c.part_model) && c.part_model.project_part)) {
      const key = c.catalog_ref ?? c.slug;
      const hydrated = key ? snapshotPins.get(key) : null;
      if (hydrated) defs = pinDefs({ part_pins: hydrated });
    }
    let pins = defs ? defs.map(pinLabel) : null;
    let source = defs ? 'part_pins' : null;
    if (!pins && (c.catalog_ref ?? c.slug) && lookup) {
      try {
        const ids = partPinIds(await lookup(c.catalog_ref ?? c.slug));
        if (ids) { pins = [...ids]; source = 'catalog'; }
      } catch { /* 无法判断 */ }
    }
    return { ref: c.ref, model: c.model, catalog_ref: c.catalog_ref ?? null, pins: pins ?? [], source };
  }));
}
