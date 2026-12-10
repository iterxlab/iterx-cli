/**
 * preview/model：把项目文件（iterx.json / docs/01-selection.json / board/netlist.json / 仿真结果）
 * 读成一个只读、确定性的视图模型，供 render（静态 SVG）与 preview（本地服务 + SSE）共用。
 * 不写任何项目文件；结构问题记为 issues，交给视图展示而不是抛错。项目虚拟件的声明针脚取自选型条目 project_part（网表不存 part_model）。
 */
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';

/** 项目根探测：从 dir 向上找 iterx.json 或 board/netlist.json。 @param {string} dir */
export function findProjectRoot(dir) {
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(join(cur, 'iterx.json')) || existsSync(join(cur, 'board', 'netlist.json'))) return cur;
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/** 预览关心并会监听的项目相对路径 */
export const WATCHED = ['iterx.json', 'docs', 'board', 'sim', 'build', '.iterx'];

const STAT_OPT = { throwIfNoEntry: false };

function readJson(path) {
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { missing: true };
    return { error: e.message };
  }
  try { return { value: JSON.parse(raw) }; } catch (e) { return { error: e.message }; }
}

/** 统一端点：v2 endpoints.binding 或 v1 "REF.PIN" 字符串 */
function netEndpoints(net) {
  const out = [];
  if (Array.isArray(net.endpoints)) {
    for (const ep of net.endpoints) {
      const b = ep?.binding;
      if (b && b.componentRef && b.partPinId) out.push({ ref: String(b.componentRef), pin: String(b.partPinId), label: ep.label });
      else out.push({ ref: null, pin: null, label: ep?.label ?? ep?.id ?? 'unbound' });
    }
  } else if (Array.isArray(net.pins)) {
    for (const p of net.pins) {
      const s = String(p); const i = s.indexOf('.');
      if (i > 0) out.push({ ref: s.slice(0, i), pin: s.slice(i + 1) });
      else out.push({ ref: null, pin: null, label: s });
    }
  }
  return out;
}

/** 找最新仿真结果（sim 模块写入位置尚在演进，按候选路径与 mtime 选最新）。 */
function findLatestSim(root) {
  let best = null;
  const seen = new Set();
  const consider = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    let st;
    try { st = statSync(join(root, f), STAT_OPT); } catch { return; }
    if (!st) return;
    const m = st.mtimeMs;
    if (!best || m > best.m || (m === best.m && f < best.f)) best = { f, m };
  };
  for (const f of ['sim/result.json', 'sim/latest.json', 'sim/results/latest.json', 'build/sim-result.json', '.iterx/sim/latest.json']) consider(f);
  for (const d of ['sim/results', 'build/sim', '.iterx/sim']) {
    try {
      for (const n of readdirSync(join(root, d))) if (n.endsWith('.json')) consider(`${d}/${n}`);
    } catch { /* ignore */ }
  }
  try {
    for (const n of readdirSync(join(root, 'sim'))) if (/result/i.test(n) && n.endsWith('.json')) consider(`sim/${n}`);
  } catch { /* no sim dir */ }
  if (!best) return null;
  const r = readJson(join(root, best.f));
  if (!r.value) return { path: best.f, error: r.error ?? 'unreadable' };
  const v = r.value;
  const data = v && typeof v === 'object' && 'ok' in v && 'data' in v ? v.data : v; // 也接受信封
  return { path: best.f, ok: v?.ok ?? data?.ok ?? null, summary: summarizeSim(data) };
}

function summarizeSim(d) {
  if (!d || typeof d !== 'object') return {};
  const s = {};
  for (const k of ['status', 'passed', 'durationMs', 'engine', 'boardId', 'scenario']) if (d[k] !== undefined) s[k] = d[k];
  if (Array.isArray(d.assertions)) s.assertions = d.assertions.slice(0, 50).map((a) => ({ name: a.name ?? a.id ?? a.expect ?? '?', ok: a.ok ?? a.passed ?? null, message: a.message }));
  const serial = d.serial ?? d.stdout ?? d.uart;
  if (typeof serial === 'string') s.serialTail = serial.split('\n').slice(-20).join('\n');
  return s;
}

/**
 * 读取项目为视图模型。
 * @param {string} root 项目根
 * @param {{includeSim?:boolean}} [opts] `includeSim: false` 供仅需接线拓扑的 `iterx render` 跳过仿真结果扫描。
 * @returns {{root:string,name:string,boardId:string|null,components:any[],nets:any[],selection:any[],issues:any[],sim:any}}
 */
export function loadModel(root, { includeSim = true } = {}) {
  const issues = [];
  const manifest = readJson(join(root, 'iterx.json'));
  if (manifest.error) issues.push({ severity: 'error', code: 'MANIFEST_INVALID', message: `iterx.json: ${manifest.error}` });
  const m = manifest.value ?? {};
  const name = typeof m.name === 'string' ? m.name : root.split(/[\\/]/).pop();
  const boardId = m.firmware?.boardId ?? m.boardId ?? null;

  const sel = readJson(join(root, 'docs', '01-selection.json'));
  if (sel.missing) issues.push({ severity: 'warn', code: 'SELECTION_MISSING', message: 'docs/01-selection.json not found' });
  if (sel.error) issues.push({ severity: 'error', code: 'SELECTION_INVALID', message: `docs/01-selection.json: ${sel.error}` });
  const items = Array.isArray(sel.value?.items) ? sel.value.items : [];
  const selection = items.map((it, i) => ({
    index: i,
    id: it.instance_id ?? it.id ?? `item${i}`,
    model: it.model ?? it.id ?? '?',
    sku: it.sku_id ?? null,
    kind: it.kind ?? null,
    qty: it.qty ?? 1,
    source: it.source ?? 'catalog',
    offBoard: it.board_mounting === 'off_board' || it.board_mounting?.mode === 'off_board',
    catalogId: it.id ?? null,
  }));

  const nl = readJson(join(root, 'board', 'netlist.json'));
  if (nl.missing) issues.push({ severity: 'warn', code: 'NETLIST_MISSING', message: 'board/netlist.json not found; nothing to wire' });
  if (nl.error) issues.push({ severity: 'error', code: 'NETLIST_INVALID', message: `board/netlist.json: ${nl.error}` });
  const rawComps = Array.isArray(nl.value?.components) ? nl.value.components : [];
  const rawNets = Array.isArray(nl.value?.nets) ? nl.value.nets : [];

  // 项目虚拟件的功能针脚只在选型条目 project_part（网表成员不存 part_model/part_pins，设计二）
  const projectParts = new Map(items.flatMap((it) => (it?.source === 'virtual_design' && it.instance_id && it.project_part ? [[it.instance_id, it.project_part]] : [])));
  const components = rawComps.filter((c) => c && c.ref).map((c) => {
    const pp = projectParts.get(c.ref);
    return {
      ref: String(c.ref), model: String(c.model ?? c.ref), kind: String(c.kind ?? 'module'),
      keys: [c.slug, c.catalog_ref, pp?.id, c.model].filter((x) => typeof x === 'string'),
      declaredPins: Array.isArray(pp?.pins) ? pp.pins.map((p) => String(p.id)) : [],
      pins: [],
    };
  });
  const byRef = new Map(components.map((c) => [c.ref, c]));
  const nets = [];
  rawNets.forEach((n, i) => {
    const eps = netEndpoints(n);
    const bound = [];
    for (const ep of eps) {
      if (!ep.ref) { issues.push({ severity: 'warn', code: 'ENDPOINT_UNBOUND', message: `net ${n.name ?? i}: endpoint "${ep.label}" has no pin binding` }); continue; }
      const c = byRef.get(ep.ref);
      if (!c) { issues.push({ severity: 'error', code: 'UNKNOWN_COMPONENT', message: `net ${n.name ?? i}: ${ep.ref}.${ep.pin} references unknown component ${ep.ref}` }); continue; }
      if (!c.pins.includes(ep.pin)) c.pins.push(ep.pin);
      bound.push({ ref: ep.ref, pin: ep.pin });
    }
    if (bound.length < 2) issues.push({ severity: 'warn', code: 'NET_UNDERCONNECTED', message: `net ${n.name ?? i} has ${bound.length} bound endpoint(s); needs >= 2` });
    nets.push({ id: String(n.id ?? `net${i}`), name: String(n.name ?? n.id ?? `NET${i}`), kind: n.kind ?? guessKind(n.name), endpoints: bound });
  });
  for (const c of components) if (!c.pins.length) issues.push({ severity: 'info', code: 'COMPONENT_UNCONNECTED', message: `${c.ref} (${c.model}) has no connected pins` });

  return { root, name, boardId, components, nets, selection, issues, sim: includeSim ? findLatestSim(root) : null };
}

function guessKind(name = '') {
  const s = String(name).toUpperCase();
  if (/^GND|^VSS/.test(s)) return 'ground';
  if (/^(\d+V\d*|VCC|VDD|VIN|5V|3V3|VBAT)/.test(s)) return 'power';
  if (/SDA|SCL|MOSI|MISO|SCK|TX|RX/.test(s)) return 'bus';
  return 'signal';
}

/** 相对路径（用于在视图中展示） */
export function rel(root, p) { return relative(root, p) || '.'; }
