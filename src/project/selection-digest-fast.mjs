/**
 * [INPUT]: 零 cli-core 依赖；复现 cli-core selectionConnectionSourceDigest（Nh/I4/P4/Bs/R4）的规范投影与 FNV-1a 64 摘要。
 * [OUTPUT]: 对外提供 trySelectionConnectionSourceDigestFast(selection) — 规范选型文档零 cli-core 算出 `fnv1a64:<16hex>`，
 *           遇到非规范形状（重复 catalog 键需合并、缺失必填字段、非数组 items、非常规库条目等）返回 null 交由 cli-core 处理。
 * [POS]: project 的 `iterx status` 网表来源新鲜度快路径叶子；调用方仅在 fastDigest === recorded 时直接判 fresh，其余情况回落 cli-core，零漂移风险；
 *        test/usage-hints.test.mjs 守卫本函数与 cli-core selectionConnectionSourceDigest 逐位一致。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;

function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isRecord(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

const UTF8_ENC = new TextEncoder();

function fnv1a64(value) {
  let hash = 0xcbf29ce484222325n;
  const bytes = UTF8_ENC.encode(value);
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= BigInt(bytes[i]);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

function normalizeStringList(v) {
  return Array.isArray(v) ? v.map(String).sort() : [];
}

function projectPartDigestView(pp) {
  if (!isRecord(pp)) return null;
  const behavior = isRecord(pp.behavior) ? pp.behavior : {};
  const pins = Array.isArray(pp.pins)
    ? pp.pins
      .flatMap((p) => (isRecord(p) ? [{ id: p.id ?? null, function: p.function ?? null }] : []))
      .sort((a, b) => String(a.id).localeCompare(String(b.id), 'en-US'))
    : [];
  return {
    id: pp.id ?? null,
    kind: pp.kind ?? null,
    pins,
    behavior: {
      family: behavior.family ?? null,
      inputs: normalizeStringList(behavior.inputs),
      outputs: normalizeStringList(behavior.outputs),
    },
    simulation_config: pp.simulation_config ?? null,
  };
}

/**
 * 仅对已规范化的选型文档计算 selectionConnectionSourceDigest：
 * - items 为数组，每项已明确是 catalog（带 id）或 virtual_design（带 source==='virtual_design' 与 kind/model），且 qty 为正整数；
 * - 无重复 catalog 项（无需合并 qty）；
 * - libraries（若有）每项带非空 name 且无空/通配 version；
 * 满足时与 cli-core selectionConnectionSourceDigest 逐位相同；否则返回 null 回落 cli-core。
 */
export function trySelectionConnectionSourceDigestFast(doc) {
  if (!isRecord(doc) || !Array.isArray(doc.items)) return null;
  const seenCatalog = new Set();
  const projected = [];

  for (const item of doc.items) {
    if (!isRecord(item)) return null;
    if (typeof item.qty !== 'number' || !Number.isInteger(item.qty) || item.qty < 1) return null;
    const role = item.attachment_role ?? 'functional';
    if (role !== 'functional' && role !== 'interconnect' && role !== 'mechanical') return null;

    if ('id' in item) {
      if (!nonEmptyStr(item.id)) return null;
      const dedupKey = `${item.id}\0${item.sku_id ?? ''}\0${item.instance_id ?? ''}`;
      if (seenCatalog.has(dedupKey)) return null;
      seenCatalog.add(dedupKey);
      projected.push({
        source: 'catalog',
        id: item.id,
        sku_id: item.sku_id ?? null,
        instance_id: item.instance_id ?? null,
        qty: item.qty,
        simulation_config: item.simulation_config ?? null,
        firmware_board_id: item.firmware_board_id ?? null,
        firmware_toolchain: item.firmware_toolchain ?? null,
        driver_library: item.driver_library ?? null,
        protocol_config: item.protocol_config ?? null,
        ...(role !== 'functional' ? { attachment_role: role } : {}),
      });
    } else {
      if (item.source !== 'virtual_design' || !nonEmptyStr(item.kind) || !nonEmptyStr(item.model)) return null;
      projected.push({
        source: 'virtual_design',
        instance_id: item.instance_id ?? null,
        kind: item.kind,
        model: item.model,
        qty: item.qty,
        iface: item.iface ?? null,
        power: item.power ?? null,
        requirements: [...(item.requirements ?? [])].sort(),
        pin_groups: item.pin_groups ?? null,
        driver_hint: item.driver_hint ?? null,
        firmware_board_id: item.firmware_board_id ?? null,
        firmware_toolchain: item.firmware_toolchain ?? null,
        driver_library: item.driver_library ?? null,
        protocol_config: item.protocol_config ?? null,
        simulation_config: item.simulation_config ?? null,
        project_part: projectPartDigestView(item.project_part),
        ...(role !== 'functional' ? { attachment_role: role } : {}),
      });
    }
  }

  const libraries = [];
  if (doc.libraries !== undefined) {
    if (!Array.isArray(doc.libraries)) return null;
    for (const lib of doc.libraries) {
      if (!isRecord(lib) || !nonEmptyStr(lib.name)) return null;
      const name = lib.name.trim();
      const version = lib.version !== undefined ? (nonEmptyStr(lib.version) ? lib.version.trim() : null) : undefined;
      if (version === null) return null;
      libraries.push(version !== undefined ? { name, version } : { name });
    }
  }

  const keyedItems = projected.map((item) => ({ item, key: canonicalJson(item) }));
  keyedItems.sort((a, b) => a.key.localeCompare(b.key, 'en-US'));
  const cmpLib = (a, b) => `${a.name}\0${a.version ?? ''}`.localeCompare(`${b.name}\0${b.version ?? ''}`, 'en-US');
  const canonical = `{"items":[${keyedItems.map((x) => x.key).join(',')}],"libraries":${canonicalJson([...libraries].sort(cmpLib))}}`;
  return `fnv1a64:${fnv1a64(canonical)}`;
}
