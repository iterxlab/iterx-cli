/**
 * [INPUT]: 依赖 cli-core 的网表合同（networkDesignDocumentFromBoardNetlist、serializeNetworkDesignDocument、NETLIST_HYDRATED_COMPONENT_KEYS、hydrateNetlistAdoptedIdentity）
 *          与 ./catalog-snapshots.mjs 的项目采用快照读取器。
 * [OUTPUT]: NETWORK_KINDS、legacyEndpoint（"REF.PIN" → 与桌面旧格式升级同一确定性端点 id）、fillNetworkEndpointIds（`iterx sync` 补端点 id/label）、
 *           networkDocument(raw)（磁盘网表 → v2 文档，读不了抛 code=NETLIST_INVALID）、serializeNetlist(doc)（写边界：剥离 part_model/part_pins 后按桌面逐字节序列化）、
 *           hydratedNetlist(root, doc)（内存水合：针脚语义与仿真身份从 选型/ 采用快照补回，不落盘）。
 * [POS]: project 的网表边界：board/netlist.json 是唯一接线真相，只存连接实例引用；规范化、校验与序列化全部来自 cli-core（桌面 network-design 同一份），
 *        本文件只留 CLI 自有的手写端点补全。connect/adopt/sync 读写网表都经这里。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import {
  hydrateNetlistAdoptedIdentity,
  NETLIST_HYDRATED_COMPONENT_KEYS,
  networkDesignDocumentFromBoardNetlist,
  serializeNetworkDesignDocument,
} from '../generated/cli-core.generated.js';
import { projectCatalogReader } from './catalog-snapshots.mjs';

export const NETWORK_KINDS = Object.freeze(['power', 'ground', 'bus', 'signal']);

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const trimmed = (v) => (typeof v === 'string' ? v.trim() : '');

/** network-design 旧格式升级用的 FNV-1a 64（端点 id 必须与桌面逐位相同）。 */
function fnv1a64(value) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

/** "U1.13" → endpoint（network-design.ts legacyEndpoint：旧 pins 网络升级时的同一 id）。 */
export function legacyEndpoint(pin, index) {
  const sep = pin.indexOf('.');
  const componentRef = sep < 0 ? pin : pin.slice(0, sep);
  const partPinId = sep < 0 ? pin : pin.slice(sep + 1);
  return { id: `endpoint-${fnv1a64(`${pin}\u0000${index}`)}`, label: pin, binding: { componentRef, partPinId } };
}

/**
 * 补齐 v2 端点的 id/label（`iterx sync` 用）：AI 手写网表常只写 binding 或 "REF.PIN" 字符串。
 * - 字符串端点 → legacyEndpoint（与桌面端旧格式升级同一 id）；
 * - 缺 label 且有 binding → label = "ref.pin"；缺 id → 按 label 与序号取 legacyEndpoint 的确定性 id。
 * 已有 id/label 原样保留，绑定不增不改；无法补齐的端点留给验收报告。
 * @returns {{ data: any, filled: number }}
 */
export function fillNetworkEndpointIds(document) {
  if (!isRecord(document) || !Array.isArray(document.nets)) return { data: document, filled: 0 };
  let filled = 0;
  const nets = document.nets.map((net) => {
    if (!isRecord(net) || !Array.isArray(net.endpoints)) return net;
    let changed = false;
    const endpoints = net.endpoints.map((ep, index) => {
      if (typeof ep === 'string' && ep.includes('.')) { changed = true; filled += 1; return legacyEndpoint(ep.trim(), index); }
      if (!isRecord(ep)) return ep;
      const b = isRecord(ep.binding) ? ep.binding : null;
      const label = trimmed(ep.label) || (b && trimmed(b.componentRef) && trimmed(b.partPinId) ? `${b.componentRef.trim()}.${b.partPinId.trim()}` : '');
      if (!label) return ep;
      const id = trimmed(ep.id) || legacyEndpoint(label, index).id;
      if (id === ep.id && label === ep.label) return ep;
      changed = true; filled += 1;
      const { id: _id, label: _label, ...rest } = ep;
      return { id, label, ...rest };
    });
    return changed ? { ...net, endpoints } : net;
  });
  return filled ? { data: { ...document, nets }, filled } : { data: document, filled: 0 };
}

/** 磁盘网表（v1 pins 或 v2 endpoints）→ 规范 v2 文档；读不了抛带 code/fix 的错误。 */
export function networkDocument(raw) {
  try { return networkDesignDocumentFromBoardNetlist(raw); } catch (e) {
    const issues = Array.isArray(e?.issues) ? e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') : e?.message;
    const error = new Error(`board/netlist.json cannot be read as a netlist: ${issues}`);
    error.code = 'NETLIST_INVALID';
    error.fix = 'fix board/netlist.json (each component needs ref/model/kind, each net ≥2 endpoints with id/label; `iterx sync` fills missing endpoint ids), then retry';
    throw error;
  }
}

/** 写边界：网表不保存 part_model/part_pins（采用快照拥有），其余按桌面 serializeNetworkDesignDocument 逐字节一致。 */
export function serializeNetlist(doc) {
  const components = (doc.components ?? []).map((component) => Object.fromEntries(Object.entries(component).filter(([key]) => !NETLIST_HYDRATED_COMPONENT_KEYS.includes(key))));
  return serializeNetworkDesignDocument({ ...doc, components });
}

/** 内存水合：成员的 part_pins 与仿真身份从 选型/ 采用快照补回（与桌面同一函数）；快照不合法时抛 code=ADOPTION_SNAPSHOT_INVALID。 */
export async function hydratedNetlist(root, doc) {
  const reader = projectCatalogReader(root);
  try { return await hydrateNetlistAdoptedIdentity(doc, (reference) => reader.getPart(reference)); } catch (e) {
    const error = new Error(`cannot read the adopted part snapshots under 选型/: ${e?.message ?? e}`);
    error.code = 'ADOPTION_SNAPSHOT_INVALID';
    error.fix = 're-adopt the part with `iterx parts add <id> --ref <REF>` (rewrites 选型/<part>/part.json), or restore the file, then retry';
    throw error;
  }
}
