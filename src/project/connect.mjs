/**
 * [INPUT]: 依赖 ./network.mjs 的网表读写边界（networkDocument / serializeNetlist / hydratedNetlist / legacyEndpoint / NETWORK_KINDS）、./load.mjs 的项目文件、
 *          cli-core 的 applyNetworkMutations（并入已有网络，与桌面网络编辑同一纯变更）、canonicalNetworkDocument 与 selectionConnectionSourceDigest；目录针脚回退 partPinIds 在本文件。
 * [OUTPUT]: resolveEndpoint(components, "REF.PIN", lookup) → 规范 {ref, pin, label}（针脚 id 精确 → 忽略大小写 → 针脚名/信号名唯一命中；未知给出可选列表与最近候选）；
 *           connectPins(project, endpoints, {name, kind, lookup}) → 往 board/netlist.json 新建网络或并入已有网络（同名或端点已在某网络里），写前逐针脚校验，错误带可执行 fix；
 *           disconnectPins(project, endpoints) → 移除端点（网络剩不到 2 个端点时整网删除）；listPins(project, ref?, lookup) → 各成员的针脚 id 表。
 * [POS]: project 的“接线”写入层：针脚以 选型/ 采用快照水合出的成员 part_pins 为准（网表本身不存针脚表），没有采用快照针脚的成员（如目录里没有针脚的主控）退回目录查询，
 *        仍查不到则不校验并给 NETLIST_PIN_UNVERIFIED 警告（不阻塞）；接线后只重盖网表 selectionDigest。模块关系由网表派生、约束按针脚锚点引用网络，接线不改 selection 与 constraints；不碰固件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { PROJECT_FILES } from './load.mjs';
import { legacyEndpoint, networkDocument, serializeNetlist, hydratedNetlist, NETWORK_KINDS } from './network.mjs';
import { applyNetworkMutations, canonicalNetworkDocument, selectionConnectionSourceDigest } from '../generated/cli-core.generated.js';
import { writeAtomic } from '../core/fsx.mjs';

/** 元件目录记录的针脚 id 集合（pins[] 的字符串或 id/pin_id/name）；没有针脚表为 null。 */
function partPinIds(part) {
  const pins = part?.pins ?? part?.part?.pins;
  if (!Array.isArray(pins) || !pins.length) return null;
  const ids = new Set();
  for (const p of pins) {
    if (typeof p === 'string') ids.add(p);
    else if (p && typeof p === 'object' && !Array.isArray(p)) for (const k of ['id', 'pin_id', 'name']) if (typeof p[k] === 'string') ids.add(p[k]);
  }
  return ids;
}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v.trim() : '');

export class ConnectError extends Error {
  constructor(code, message, fix, details) { super(message); this.code = code; this.fix = fix; this.details = details; }
}

/** "U1.GP4" → {ref, pin}；针脚 id 本身可含点（GND.1），只按第一个点切。 */
export function parsePinRef(text) {
  const s = str(text);
  const i = s.indexOf('.');
  if (i <= 0 || i === s.length - 1 || /\s/.test(s)) throw new ConnectError('NETLIST_PIN_FORMAT', `endpoint ${JSON.stringify(text)} is not "<ref>.<pin>"`, 'write endpoints like U1.GP4 or U2.SDA (ref = netlist component, pin = Part pin id; list them with `iterx netlist pins`)');
  return { ref: s.slice(0, i), pin: s.slice(i + 1) };
}

/** 成员的针脚定义表：part_pins.pins（id/name/type/signals/electrical），没有则 null。 */
function pinDefs(component) {
  const pins = isRecord(component?.part_pins) && Array.isArray(component.part_pins.pins) ? component.part_pins.pins.filter(isRecord) : [];
  return pins.length ? pins : null;
}

const signalsOf = (def) => (Array.isArray(def.signals) ? def.signals.map((s) => str(isRecord(s) ? s.signal : s)).filter(Boolean) : []);
const pinLabel = (def) => `${str(def.id) || str(def.name)}${str(def.name) && str(def.name) !== str(def.id) ? `(${str(def.name)})` : ''}${signalsOf(def).filter((s) => s !== str(def.id)).length ? `[${signalsOf(def).filter((s) => s !== str(def.id)).join(',')}]` : ''}`;

/** 编辑距离（小字符串，仅用于“你是不是想写”）。 */
function distance(a, b) {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}

/**
 * @param {any[]} components 网表成员 @param {string} text "REF.PIN"
 * @param {(id:string)=>Promise<any>} [lookup] 目录查询（成员没有 part_pins 时回退）
 * @returns {Promise<{ref:string, pin:string, label:string, def:any|null, verified:boolean}>}
 */
export async function resolveEndpoint(components, text, lookup) {
  const parsed = parsePinRef(text);
  const pin = parsed.pin;
  const caseless = components.filter((c) => typeof c?.ref === 'string' && c.ref.toLowerCase() === parsed.ref.toLowerCase());
  const component = components.find((c) => c?.ref === parsed.ref) ?? (caseless.length === 1 ? caseless[0] : undefined);
  const ref = component?.ref ?? parsed.ref;
  if (!component) {
    const refs = components.map((c) => c?.ref).filter(Boolean);
    throw new ConnectError('NETLIST_UNKNOWN_REF', `unknown component ${ref} in ${JSON.stringify(text)}`, `use one of the netlist components: ${refs.join(', ') || '(none yet)'}; add a part first with \`iterx parts add <id>\``, { components: refs });
  }
  const defs = pinDefs(component);
  let ids;
  let catalogIds = null;
  if (!defs) {
    const partId = component.catalog_ref ?? component.slug;
    if (partId && lookup) {
      try { catalogIds = partPinIds(await lookup(partId)); } catch { catalogIds = null; }
    }
    if (catalogIds && catalogIds.has(pin)) return { ref, pin, label: `${ref}.${pin}`, def: null, verified: true };
    if (!catalogIds) return { ref, pin, label: `${ref}.${pin}`, def: null, verified: false };
    ids = [...catalogIds];
    const folded = ids.filter((id) => id.toLowerCase() === pin.toLowerCase());
    if (folded.length === 1) return { ref, pin: folded[0], label: `${ref}.${folded[0]}`, def: null, verified: true };
  } else {
    const lower = pin.toLowerCase();
    const exact = defs.find((d) => str(d.id) === pin);
    if (exact) return { ref, pin: str(exact.id) || str(exact.name), label: `${ref}.${str(exact.id) || str(exact.name)}`, def: exact, verified: true };
    const folded = defs.filter((d) => str(d.id).toLowerCase() === lower || str(d.name).toLowerCase() === lower);
    const bySignal = folded.length ? folded : defs.filter((d) => signalsOf(d).some((s) => s.toLowerCase() === lower));
    if (bySignal.length === 1) { const d = bySignal[0]; return { ref, pin: str(d.id) || str(d.name), label: `${ref}.${str(d.id) || str(d.name)}`, def: d, verified: true }; }
    if (bySignal.length > 1) throw new ConnectError('NETLIST_PIN_AMBIGUOUS', `${text} matches several pins of ${ref}: ${bySignal.map(pinLabel).join(', ')}`, `use the exact pin id, e.g. ${ref}.${str(bySignal[0].id)}`, { candidates: bySignal.map((d) => str(d.id)) });
    ids = defs.map((d) => str(d.id) || str(d.name));
  }
  const near = [...ids].map((id) => ({ id, d: distance(id.toLowerCase(), pin.toLowerCase()) })).sort((a, b) => a.d - b.d)[0];
  const table = defs ? defs.map(pinLabel) : ids;
  throw new ConnectError('NETLIST_UNKNOWN_PIN', `component ${ref} has no pin ${pin}; its pins are: ${table.join(', ')}`, `use a pin id from that list${near && near.d <= 3 ? ` (did you mean ${ref}.${near.id}?)` : ''}`, { ref, pins: ids });
}

const POWER_NAME = /^(3V3|5V|3\.3V|VCC|VDD|VIN|VBUS|VSYS|V\+|3V3_OUT|VOUT)/i;
const GROUND_NAME = /^(GND|AGND|DGND|VSS)(\.\d+)?$/i;

/** 由端点的针脚定义推断网络类别（给了 --kind 时不用）。 */
function inferKind(eps) {
  const defs = eps.map((e) => e.def).filter(Boolean);
  const names = eps.map((e) => e.pin);
  const role = (d) => `${str(d.electrical?.role)} ${str(d.type)} ${str(d.electrical?.direction)}`.toUpperCase();
  if (defs.some((d) => /GND|GROUND/.test(role(d))) || names.some((n) => GROUND_NAME.test(n))) return 'ground';
  if (defs.some((d) => /POWER/.test(role(d))) || names.some((n) => POWER_NAME.test(n))) return 'power';
  if (defs.some((d) => signalsOf(d).some((s) => /^(I2C|SPI|UART|CAN|USB)_/i.test(s)))) return 'bus';
  return 'signal';
}

function inferName(eps, kind) {
  if (kind === 'ground') return 'GND';
  if (kind === 'power') {
    const source = eps.find((e) => e.def && /POWER_OUT|SOURCE/.test(`${str(e.def.electrical?.role)} ${str(e.def.type)}`.toUpperCase())) ?? eps.find((e) => POWER_NAME.test(e.pin)) ?? eps[0];
    return source.pin.replace(/_OUT$/i, '');
  }
  for (const e of eps) {
    const sig = e.def ? signalsOf(e.def).find((s) => s !== e.pin && /^[A-Za-z]/.test(s)) : null;
    if (sig) return sig;
  }
  return `${eps[0].ref}_${eps[0].pin}`.replace(/[^A-Za-z0-9_]/g, '_');
}

/** 磁盘网表 → {doc: 规范 v2 文档, members: 采用快照水合后的成员（针脚表来自 选型/）}。 */
async function readNetlist(project) {
  const f = project.netlist;
  if (!f.exists || f.error || !isRecord(f.data) || !Array.isArray(f.data.components)) {
    throw new ConnectError('NETLIST_UNAVAILABLE', `cannot use ${PROJECT_FILES.netlist}: ${f.error ?? (f.exists ? 'components[] is missing' : 'file not found')}`, 'add parts first (`iterx parts add <id>`), or fix the file (iterx check)');
  }
  const doc = asConnectError(() => networkDocument(f.data));
  const hydrated = await hydratedNetlist(project.root, doc).catch((e) => { throw new ConnectError(e.code, e.message, e.fix); });
  return { doc, members: hydrated.components };
}

function asConnectError(run) {
  try { return run(); } catch (e) { throw new ConnectError(e.code ?? 'NETLIST_INVALID', e.message, e.fix ?? 'check the endpoints with `iterx netlist pins`, then retry'); }
}

const bindingOf = (ep) => ({ componentRef: ep.ref, partPinId: ep.pin });

/** 现有网络里这个端点所属的网络下标；没有 -1。 */
function netIndexOf(nets, ref, pin) {
  return nets.findIndex((n) => n.endpoints.some((e) => e.binding?.componentRef === ref && e.binding?.partPinId === pin));
}

function writeNetlist(project, doc) {
  writeAtomic(project.netlist.abs, asConnectError(() => serializeNetlist(doc)));
}

/** 网表来源印章：按当前选型重算（选型结构错误时保留原印章，留给验收报告）。 */
function stampedSource(project, doc) {
  const sel = project.selection;
  if (!sel?.exists || sel.error || !isRecord(sel.data)) return doc.source;
  try { return { selectionDigest: selectionConnectionSourceDigest(sel.data) }; } catch { return doc.source; }
}

/**
 * @param {any} project loadProject() 结果（调用方持项目写锁）
 * @param {string[]} pinRefs 至少两个 "REF.PIN"
 * @param {{name?:string, kind?:string, purpose?:string, lookup?:(id:string)=>Promise<any>}} [o]
 */
export async function connectPins(project, pinRefs, o = {}) {
  if (!Array.isArray(pinRefs) || pinRefs.length < 2) throw new ConnectError('NETLIST_NET_TOO_SMALL', 'connect needs at least two endpoints (REF.PIN REF.PIN ...)', 'e.g. iterx netlist connect U1.GP4 U2.SDA --name I2C_SDA');
  if (o.kind !== undefined && !NETWORK_KINDS.includes(o.kind)) throw new ConnectError('NETLIST_KIND_INVALID', `unknown net kind ${JSON.stringify(o.kind)}`, `use --kind ${NETWORK_KINDS.join('|')}`);
  const { doc, members } = await readNetlist(project);
  const eps = [];
  const unverified = [];
  for (const text of pinRefs) {
    const ep = await resolveEndpoint(members, text, o.lookup);
    if (eps.some((e) => e.label === ep.label)) continue;
    if (!ep.verified) unverified.push(ep.label);
    eps.push(ep);
  }
  if (eps.length < 2) throw new ConnectError('NETLIST_NET_TOO_SMALL', 'the endpoints are the same pin; connect two different pins', 'e.g. iterx netlist connect U1.GP4 U2.SDA');
  const nets = doc.nets;
  const owners = [...new Set(eps.map((e) => netIndexOf(nets, e.ref, e.pin)).filter((i) => i >= 0))];
  const named = o.name ? nets.findIndex((n) => n.name.toLowerCase() === o.name.trim().toLowerCase()) : -1;
  if (owners.length > 1 || (owners.length === 1 && named >= 0 && owners[0] !== named)) {
    const names = owners.map((i) => nets[i].name);
    throw new ConnectError('NETLIST_PIN_MULTI_NET', `these pins already belong to different nets (${names.join(', ')}${named >= 0 && !owners.includes(named) ? `, and --name ${o.name} is another net` : ''}); one pin can only be in one net`, 'connect only pins that are free or in the same net; use `iterx netlist disconnect <REF.PIN>` to free a pin first', { nets: names });
  }
  const targetIndex = owners.length ? owners[0] : named;
  const existing = targetIndex >= 0 ? nets[targetIndex] : null;
  if (existing && o.kind && o.kind !== existing.kind) throw new ConnectError('NETLIST_KIND_CONFLICT', `net ${existing.name} is kind ${existing.kind}, not ${o.kind}`, 'omit --kind to join the existing net');
  const have = new Set((existing?.endpoints ?? []).map((e) => `${e.binding?.componentRef}.${e.binding?.partPinId}`));
  const added = eps.filter((ep) => !have.has(ep.label));
  const source = stampedSource(project, doc);
  let next;
  if (existing) {
    // 并入已有网络：与桌面网络编辑同一纯变更（先占用未绑定的占位端点，再追加确定性端点）
    next = asConnectError(() => applyNetworkMutations({ ...doc, ...(source ? { source } : {}) }, added.map((ep) => ({ type: 'assign-pin', networkId: existing.id, binding: bindingOf(ep), endpointLabel: ep.label }))));
  } else {
    const kind = o.kind ?? inferKind(eps);
    const name = (o.name ?? inferName(eps, kind)).trim();
    if (nets.some((n) => n.name.toLowerCase() === name.toLowerCase())) throw new ConnectError('NETLIST_DUPLICATE_NET', `net name ${name} is already used by a net that does not contain these pins`, 'pass --name <another name>');
    const created = { name, kind, ...(o.purpose ? { purpose: o.purpose } : {}), endpoints: eps.map((ep, i) => legacyEndpoint(ep.label, i)) };
    next = asConnectError(() => canonicalNetworkDocument({ ...doc, ...(source ? { source } : {}), nets: [...nets, created], updatedAt: new Date().toISOString() }));
  }
  writeNetlist(project, next);
  const net = existing ? next.nets.find((n) => n.id === existing.id) : next.nets[next.nets.length - 1];
  // 并入已有网络时，新针脚的目录信号名与网络里已有针脚的信号名不符（例如 SCL 接进 I2C_SDA 网络）：写得进去，但提醒是不是接错了。
  const mismatched = [];
  if (existing) {
    const defOf = (e) => pinDefs(members.find((c) => c.ref === e.binding?.componentRef))?.find((d) => str(d.id) === e.binding?.partPinId) ?? null;
    const knownSignals = new Set(existing.endpoints.flatMap((e) => { const d = defOf(e); return d ? signalsOf(d).filter((x) => x !== e.binding.partPinId) : []; }));
    for (const e of added) {
      const own = e.def ? signalsOf(e.def).filter((x) => x !== e.pin) : [];
      if (own.length && knownSignals.size && !own.some((x) => knownSignals.has(x))) mismatched.push(`${e.label} (${own.join('/')}) joined net ${net.name} (${[...knownSignals].join('/')})`);
    }
  }
  return { net: net.name, id: net.id, kind: net.kind, created: !existing, added: added.map((e) => e.label), endpoints: net.endpoints.map((e) => e.label), unverified, mismatched };
}

export async function disconnectPins(project, pinRefs, o = {}) {
  const { doc, members } = await readNetlist(project);
  const eps = await Promise.all(pinRefs.map((text) => resolveEndpoint(members, text, o.lookup)));
  const removed = [], deletedNets = [];
  const outNets = [];
  for (const n of doc.nets) {
    const keep = n.endpoints.filter((e) => !eps.some((p) => p.ref === e.binding?.componentRef && p.pin === e.binding?.partPinId));
    for (const e of n.endpoints) if (!keep.includes(e)) removed.push(e.label);
    if (keep.length === n.endpoints.length) outNets.push(n);
    else if (keep.length >= 2) outNets.push({ ...n, endpoints: keep });
    else deletedNets.push(n.name);
  }
  if (!removed.length) throw new ConnectError('NETLIST_PIN_NOT_CONNECTED', `${pinRefs.join(', ')} ${pinRefs.length > 1 ? 'are' : 'is'} not in any net`, 'list nets with `iterx status` or read board/netlist.json');
  writeNetlist(project, { ...doc, nets: outNets, updatedAt: new Date().toISOString() });
  return { removed, deletedNets };
}

/** 各成员的针脚表：{ref, model, pins:[id...], source:'part_pins'|'catalog'|null}（part_pins 取自 选型/ 采用快照）。 */
export async function listPins(project, ref, lookup) {
  const { members } = await readNetlist(project);
  const matched = ref ? members.filter((c) => c.ref === ref) : members;
  if (ref && !matched.length) throw new ConnectError('NETLIST_UNKNOWN_REF', `unknown component ${ref}`, `use one of: ${members.map((c) => c.ref).join(', ')}`);
  return Promise.all(matched.map(async (c) => {
    const defs = pinDefs(c);
    let pins = defs ? defs.map(pinLabel) : null, source = defs ? 'part_pins' : null;
    if (!pins && (c.catalog_ref ?? c.slug) && lookup) {
      try { const ids = partPinIds(await lookup(c.catalog_ref ?? c.slug)); if (ids) { pins = [...ids]; source = 'catalog'; } } catch { /* 无法判断 */ }
    }
    return { ref: c.ref, model: c.model, catalog_ref: c.catalog_ref ?? null, pins: pins ?? [], source };
  }));
}
