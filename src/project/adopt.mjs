/**
 * [INPUT]: 依赖 ./load.mjs 的项目读取与原子写、./sync.mjs 的派生字段重算（selection updated_at、网表 selectionDigest、iterx.json firmware 锁）、./network.mjs 的网表读写边界与采用快照水合、./authored-files.mjs 的工程文件读法、
 *          cli-core 的采用结果（parts/adopt.mjs 产出：选型条目、网表成员事实、快照文件、针脚 id、missing、可选 firmwareBoardId）、换件改写
 *          （componentPinReferences / componentReplacementPinMap / replaceComponentWiring，桌面 wiring-resolution 同一份）、DesignConstraintsSchema 与 core/fsx 的原子写。
 * [OUTPUT]: addPartToProject(project, adoption, {ref, role, replace, firmwareBoardId}) → 在项目写锁内一步写好 docs/01-selection.json 条目、board/netlist.json 成员（只存连接实例引用，不含 part_model/part_pins）、
 *           选型/<Part>/part.json（SKU 另带 skus/<SKU>.json）采用快照，并重算派生字段；--replace 换成不同元件时网表 binding 与约束针脚引用按 shared 换件映射（先同 id、再唯一功能）同一函数改写，
 *           映射不了 PART_REPLACE_PIN_UNMAPPED 且什么都不写。
 *           removePartFromProject(project, ref) → 删除选型条目与网表成员/端点（约束不动，残留引用由验收报告指出）。
 *           nextRef(kind, used)：按成员类别给下一个空闲位号（传感器 S、显示 D、主控 U……）。
 * [POS]: project 的“采用与移除元件”写入层，与桌面采用元件同一结果（同一份 shared 采用逻辑）；不选型、不新建网络（接线见 connect.mjs），不碰固件源码，不做启发式自愈。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { PROJECT_FILES, loadProject, writeJsonAtomic } from './load.mjs';
import { planSync, applySync } from './sync.mjs';
import { problemsText, readAuthored } from './authored-files.mjs';
import { networkDocument, serializeNetlist, hydratedNetlist } from './network.mjs';
import { componentPinReferences, componentReplacementPinMap, replaceComponentWiring, DesignConstraintsSchema, DESIGN_CONSTRAINTS_PATH } from '../generated/cli-core.generated.js';
import { writeAtomic } from '../core/fsx.mjs';
import { join } from 'node:path';

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 成员类别 → 位号前缀（电子行业惯例；未知类别用 U）。 */
const REF_PREFIX = Object.freeze({
  mcu: 'U', sensor: 'S', display: 'D', led: 'LED', button: 'SW', switch: 'SW', actuator: 'M', motor: 'M', buzzer: 'BZ', relay: 'K',
  battery: 'BAT', power: 'PS', connector: 'J', resistor: 'R', capacitor: 'C', diode: 'D', transistor: 'Q',
});

export function nextRef(kind, used) {
  const prefix = REF_PREFIX[String(kind ?? '').toLowerCase()] ?? 'U';
  for (let n = 1; ; n++) if (!used.has(`${prefix}${n}`)) return `${prefix}${n}`;
}

export class AdoptError extends Error {
  constructor(code, message, fix, details) { super(message); this.code = code; this.fix = fix; this.details = details; }
}

const PROJECT_FIX = 'fix the file (iterx check), or recreate it from `iterx create`';
const EMPTY_NETLIST = Object.freeze({ $schema: 'https://iterx.ai/schema/board-netlist.json', version: '2.0.0', components: [], nets: [] });

/** 选型与网表都可用时返回 {items, doc}；否则抛带 fix 的 AdoptError。 */
function readMembers(project) {
  const sel = project.selection;
  if (!sel.exists || sel.error || !isRecord(sel.data) || !Array.isArray(sel.data.items)) {
    throw new AdoptError('SELECTION_UNAVAILABLE', `cannot use ${PROJECT_FILES.selection}: ${sel.error ?? (sel.exists ? 'items[] is missing' : 'file not found')}`, PROJECT_FIX);
  }
  const net = project.netlist;
  if (net.exists && (net.error || !isRecord(net.data) || !Array.isArray(net.data.components))) {
    throw new AdoptError('NETLIST_UNAVAILABLE', `cannot use ${PROJECT_FILES.netlist}: ${net.error ?? 'components[] is missing'}`, PROJECT_FIX);
  }
  return { items: sel.data.items, doc: net.exists ? asAdoptError(() => networkDocument(net.data)) : EMPTY_NETLIST };
}

function asAdoptError(run) {
  try { return run(); } catch (e) { throw new AdoptError(e.code ?? 'NETLIST_INVALID', e.message, e.fix ?? PROJECT_FIX); }
}

/** Part 针脚表 → 换件映射的针脚（id 与登记功能；不按名称/序号推断功能）。 */
function replacementPins(partPins) {
  const pins = isRecord(partPins) && Array.isArray(partPins.pins) ? partPins.pins.filter(isRecord) : [];
  return pins.flatMap((p) => {
    const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : typeof p.name === 'string' ? p.name.trim() : '';
    return id ? [{ id, functions: Array.isArray(p.functions) ? p.functions.filter((f) => typeof f === 'string') : [] }] : [];
  });
}

/** design/constraints.json（迁移后的 v2）；不存在为 undefined，读不了、不合合同或有这一版不认识的字段都直接报错：换件要整份改写，里面若也引用了针脚就会漏改。 */
function readConstraints(project) {
  const con = project.constraints;
  if (!con?.exists) return undefined;
  const read = con.error ? null : readAuthored(DesignConstraintsSchema, con.data, DESIGN_CONSTRAINTS_PATH);
  if (read?.ok && !read.notices.length) return read.data;
  const why = con.error ?? problemsText([...(read.problems ?? []), ...read.notices]);
  throw new AdoptError('PART_REPLACE_CONSTRAINTS_INVALID', `cannot rewrite pin references in ${DESIGN_CONSTRAINTS_PATH}: ${why}`, `fix ${DESIGN_CONSTRAINTS_PATH} (iterx check shows the issues), then rerun \`iterx parts add --replace\`; nothing was written`);
}

/**
 * 原位换成不同元件：旧针脚表取自旧采用快照（水合网表），新针脚表取自新采用结果；网表与约束里被引用的旧针脚按 shared 映射（先同 id、再唯一功能），
 * 同一 pinMap 改写网表 binding 与约束全部针脚引用。映射不了直接报错，什么都不写。
 * @returns {Promise<{doc:any, constraints:any, constraintsChanged:boolean, pinMap:Record<string,string>}>}
 */
async function rewireReplacement(project, doc, ref, adoption) {
  const constraints = readConstraints(project);
  const usedPinIds = componentPinReferences(doc, constraints, ref);
  if (!usedPinIds.length) return { doc, constraints, constraintsChanged: false, pinMap: {} };
  const hydrated = await hydratedNetlist(project.root, doc).catch((e) => { throw new AdoptError(e.code, e.message, e.fix); });
  const oldPins = replacementPins(hydrated.components.find((c) => c.ref === ref)?.part_pins);
  const newPins = replacementPins(adoption.component.part_pins);
  const { pinMap, unmapped } = componentReplacementPinMap({ oldPins, newPins, usedPinIds });
  if (unmapped.length) {
    throw new AdoptError('PART_REPLACE_PIN_UNMAPPED', `${ref} cannot be replaced by ${adoption.partId} in place: ${unmapped.map((p) => `${ref}.${p.partPinId} (${p.reason})`).join('; ')}; nothing was written`,
      `disconnect those pins first (\`iterx netlist disconnect ${unmapped.map((p) => `${ref}.${p.partPinId}`).join(' ')}\`) and drop their references in ${DESIGN_CONSTRAINTS_PATH}, or choose a part whose pins match (same pin id, or exactly one pin with the same function); then rerun with --replace`,
      { ref, partId: adoption.partId, unmapped, pinMap, newPins: newPins.map((p) => p.id) });
  }
  const out = replaceComponentWiring({ network: doc, constraints, componentRef: ref, pinMap });
  return { doc: out.network, constraints: out.constraints, constraintsChanged: JSON.stringify(out.constraints) !== JSON.stringify(constraints), pinMap };
}

/**
 * 采用元件写入。调用方负责持项目写锁并传入刚读出的 project（迁移已在锁内完成）。
 * @param {Awaited<ReturnType<typeof loadProject>>} project
 * @param {import('../generated/cli-core.generated.js').CatalogAdoption & {firmwareBoardId?:string}} adoption
 * @param {{ref?:string, role?:string, replace?:boolean, firmwareBoardId?:string, now?:number}} [opts]
 */
export async function addPartToProject(project, adoption, opts = {}) {
  const { items, doc } = readMembers(project);
  const used = new Set([...items.map((i) => i?.instance_id), ...doc.components.map((c) => c?.ref)].filter(Boolean));
  const ref = opts.ref?.trim() || nextRef(adoption.component.kind, used);
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(ref)) throw new AdoptError('REF_INVALID', `invalid reference designator ${JSON.stringify(ref)}`, 'use letters/digits like U2, S1, D1');

  const itemIndex = items.findIndex((i) => i?.instance_id === ref);
  const compIndex = doc.components.findIndex((c) => c?.ref === ref);
  const clash = (itemIndex >= 0 && items[itemIndex].id !== adoption.partId) || (compIndex >= 0 && doc.components[compIndex].catalog_ref && doc.components[compIndex].catalog_ref !== adoption.partId);
  if (clash && !opts.replace) throw new AdoptError('REF_IN_USE', `${ref} is already a different part in this project`, `choose another --ref (free example: ${nextRef(adoption.component.kind, used)}), pass --replace to swap ${ref} in place, or run \`iterx parts remove ${ref}\` first`);

  // 换成不同元件：先在内存里算好接线与约束改写，映射不了在任何写入之前失败
  const rewired = clash ? await rewireReplacement(project, doc, ref, adoption) : { doc, constraintsChanged: false, pinMap: {} };

  const previous = itemIndex >= 0 ? items[itemIndex] : null;
  const role = opts.role ?? (!clash ? previous?.notes : undefined);
  const boardId = opts.firmwareBoardId ?? adoption.firmwareBoardId ?? (!clash ? previous?.firmware_board_id : undefined);
  const item = {
    ...adoption.selectionItem, instance_id: ref, qty: 1,
    ...(role ? { notes: role } : {}),
    ...(boardId ? { firmware_board_id: boardId } : {}),
  };
  const nextItems = itemIndex >= 0 ? items.map((i, k) => (k === itemIndex ? item : i)) : [...items, item];

  // 网表成员只存连接实例引用：针脚语义与仿真身份由 选型/ 采用快照提供
  const { model, kind, catalog_ref, slug } = adoption.component;
  const old = compIndex >= 0 ? doc.components[compIndex] : null;
  const notes = opts.role ?? (!clash ? old?.notes : undefined);
  const component = { ref, model, kind, catalog_ref, ...(slug ? { slug } : {}), ...(notes ? { notes } : {}) };
  const nextComponents = compIndex >= 0 ? doc.components.map((c, k) => (k === compIndex ? component : c)) : [...doc.components, component];
  const nowIso = new Date(opts.now ?? Date.now()).toISOString();
  const nextNetlist = asAdoptError(() => serializeNetlist({ ...rewired.doc, components: nextComponents, updatedAt: nowIso }));
  const sel = project.selection;
  const { updated_at: _u, ...selectionRest } = sel.data;
  const nextSelection = { ...selectionRest, items: nextItems, updated_at: nowIso };

  // 先写快照与选型，再写网表与约束，最后重算派生字段；任何一步抛错都发生在改动派生字段之前，重跑同一命令幂等。
  const written = [];
  for (const file of adoption.snapshotFiles) { writeAtomic(join(project.root, ...file.path.split('/')), file.content); written.push(file.path); }
  await writeJsonAtomic(sel.abs, nextSelection); written.push(PROJECT_FILES.selection);
  writeAtomic(project.netlist.abs ?? join(project.root, PROJECT_FILES.netlist), nextNetlist); written.push(PROJECT_FILES.netlist);
  if (rewired.constraintsChanged) { await writeJsonAtomic(project.constraints.abs, rewired.constraints); written.push(DESIGN_CONSTRAINTS_PATH); }

  const fresh = await loadProject(project.root);
  const plan = planSync(fresh, { now: opts.now });
  await applySync(plan);
  for (const w of plan.writes) if (!written.includes(w.file)) written.push(w.file);
  const remapped = Object.fromEntries(Object.entries(rewired.pinMap).filter(([from, to]) => from !== to));
  return { ref, partId: adoption.partId, skuId: adoption.skuId, ...(boardId ? { firmwareBoardId: boardId } : {}), model, kind, replaced: itemIndex >= 0 || compIndex >= 0, ...(Object.keys(remapped).length ? { remappedPins: remapped } : {}), written, pins: adoption.pinIds, missing: adoption.missing, syncSkipped: plan.skipped };
}

/**
 * 从项目移除指定位号的元件：删选型条目、删网表成员及其端点（不足两端点的网络整网删除），并重算派生字段。
 * design/constraints.json 不动：仍引用该位号的信号/规则由验收报告指出（设计未规定自动删除，CLI 不替用户决定）。
 * @param {Awaited<ReturnType<typeof loadProject>>} project
 * @param {string} refInput
 * @param {{now?:number}} [opts]
 */
export async function removePartFromProject(project, refInput, opts = {}) {
  const ref = String(refInput ?? '').trim();
  if (!ref) throw new AdoptError('REF_INVALID', 'missing reference designator', 'iterx parts remove <REF>, e.g. iterx parts remove S1');
  const { items, doc } = readMembers(project);
  const itemIndex = items.findIndex((i) => i?.instance_id === ref);
  const compIndex = doc.components.findIndex((c) => c?.ref === ref);
  if (itemIndex < 0 && compIndex < 0) {
    const refs = [...new Set([...items.map((i) => i?.instance_id), ...doc.components.map((c) => c?.ref)].filter(Boolean))];
    throw new AdoptError('PART_REF_NOT_FOUND', `no component ${ref} in this project`, `use an existing ref: ${refs.join(', ') || '(none)'}`, { refs });
  }
  const removedPartId = (itemIndex >= 0 ? items[itemIndex]?.id : null) ?? (compIndex >= 0 ? doc.components[compIndex]?.catalog_ref : null) ?? null;
  const nextItems = itemIndex >= 0 ? items.filter((_, k) => k !== itemIndex) : items;
  const nextComponents = compIndex >= 0 ? doc.components.filter((_, k) => k !== compIndex) : doc.components;
  const removedEndpoints = [], deletedNets = [], nextNets = [];
  for (const n of doc.nets) {
    const keep = n.endpoints.filter((e) => e.binding?.componentRef !== ref);
    for (const e of n.endpoints) if (!keep.includes(e)) removedEndpoints.push(e.label);
    if (keep.length === n.endpoints.length) nextNets.push(n);
    else if (keep.length >= 2) nextNets.push({ ...n, endpoints: keep });
    else deletedNets.push(n.name);
  }

  const nowIso = new Date(opts.now ?? Date.now()).toISOString();
  const sel = project.selection;
  const { updated_at: _u, ...selectionRest } = sel.data;
  const written = [];
  const nextNetlist = project.netlist.exists || compIndex >= 0 ? asAdoptError(() => serializeNetlist({ ...doc, components: nextComponents, nets: nextNets, updatedAt: nowIso })) : null;
  await writeJsonAtomic(sel.abs, { ...selectionRest, items: nextItems, updated_at: nowIso }); written.push(PROJECT_FILES.selection);
  if (nextNetlist) {
    writeAtomic(project.netlist.abs ?? join(project.root, PROJECT_FILES.netlist), nextNetlist);
    written.push(PROJECT_FILES.netlist);
  }
  const fresh = await loadProject(project.root);
  const plan = planSync(fresh, { now: opts.now });
  await applySync(plan);
  for (const w of plan.writes) if (!written.includes(w.file)) written.push(w.file);
  return { ref, partId: removedPartId, removedEndpoints, deletedNets, written, syncSkipped: plan.skipped };
}
