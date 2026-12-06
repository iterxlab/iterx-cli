/**
 * [INPUT]: 依赖 cli-core 的选型连接摘要 selectionConnectionSourceDigest、固件库锁与依赖闸门、目录声明依赖信号（catalogApiSurfaceDependencySignal/catalogDriverDependencySignal/catalogBoardIdentity/firmwareBoardCandidates），
 *          ./firmware-boards.mjs 与 core/boards 的板卡身份、./network.mjs 的端点 id 补齐与 ./load.mjs 的原子写。
 * [OUTPUT]: 对外提供 SELECTION_VERSION、isIsoDatetime、dependencyLocks、firmwareSpecFor、planSync 与 applySync。
 * [POS]: project 的派生字段同步层：补齐手写网表端点 id/label、重算 netlist.source.selectionDigest、补齐 selection version/updated_at、
 *        按选型 item.driver_library + 选型/ 采用快照（part_model.api_surfaces 优先、回退 driver，跳过核心板）+ 源码 #include 锁定 iterx.json firmware 依赖闭包
 *        （cli-core canonicalFirmwareDependencies 规范顺序，与桌面 SelectionCommitService 一致）；planSync 纯计算，applySync 原子写回。
 *        不派生模块关系、不回填网表 part_model、不改 design/constraints.json：接线真相只在网表，旧格式由 ./migrate.mjs 一次性升级。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { boardFromSelection, firmwareBoard } from './firmware-boards.mjs';
import { resolveBoard } from '../core/boards.mjs';
import {
  canonicalFirmwareDependencies,
  catalogApiSurfaceDependencySignal,
  catalogBoardIdentity,
  catalogDriverDependencySignal,
  declareRegisteredFirmwareDependencies,
  firmwareBoardCandidates,
  firmwareBoards,
  firmwareDependencyForSignals,
  firmwareLibraryClosure,
  firmwareLibraryLock,
  FIRMWARE_DEPENDENCY_ERROR_CODE,
  selectionConnectionSourceDigest,
} from '../generated/cli-core.generated.js';
import { projectFirmware, resolveProjectDependencies, dependencyFix, stripLocalQuotedIncludes } from '../toolchain/libraries.mjs';
import { writeJsonAtomic, PROJECT_FILES } from './load.mjs';
import { fillNetworkEndpointIds } from './network.mjs';

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const SELECTION_VERSION = '1.3.0';
/** zod .datetime() 默认格式：UTC Z 结尾、可选小数秒。 */
export const isIsoDatetime = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function parseRecord(value) {
  if (isRecord(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseDriver(value) {
  const record = parseRecord(value);
  if (record) return record;
  return typeof value === 'string' && value.trim() ? { source_package: value.trim() } : null;
}

function resolveSnapshotPart(catalogIndex, id) {
  if (!(catalogIndex instanceof Map) || typeof id !== 'string' || !id.trim()) return null;
  const hit = catalogIndex.get(id.trim()) ?? null;
  if (!hit) return null;
  return hit.sku_id && hit.part_id ? (catalogIndex.get(hit.part_id) ?? hit) : hit;
}

function isCoreCatalogItem(item, part) {
  if (item?.firmware_board_id) return true;
  if (String(part?.kind ?? '').trim().toUpperCase() === 'MCU') return true;
  const ident = catalogBoardIdentity(part);
  if (!ident) return false;
  const candidates = firmwareBoardCandidates(ident);
  return candidates.automatic.length > 0 || candidates.explicit.length > 0;
}

/**
 * selection → firmware.dependencies 锁：与桌面 SelectionCommitService 同一匹配（shared firmwareDependencyForSignals：库身份名/版本，
 * 名称不分大小写精确匹配，版本 builtin 只认随板内置，其余只认同版本受信外部库，唯一候选才算）。
 * 信号来自：(1) 非核心板目录项的 选型/ 快照（part_model.api_surfaces[framework] 优先，回退 driver）；
 * (2) 各成员 driver_library（虚拟设计成员没有时用 driver_hint）与 selection.libraries；随板内置依赖不进锁。
 * 匹配不上的进 unresolved（桌面写选型以 DEPENDENCY_UNRESOLVED 拒绝）。
 * @param {any} selection @param {string|null|undefined} boardId 已解析的核心板；没有板卡时无从判定，返回空。 @param {Map<string, any>|null} [catalogIndex]
 */
export function dependencyLocks(selection, boardId, catalogIndex = null) {
  const board = boardId ? firmwareBoards[boardId] : null;
  const locks = new Map(), unresolved = [];
  if (!board) return { dependencies: [], unresolved };
  const matchSignal = (subject, signal) => {
    const dependency = firmwareDependencyForSignals(board, signal);
    if (!dependency) {
      const label = signal.identity || signal.includes.join(', ');
      unresolved.push(`${subject}: ${label}${signal.version ? `@${signal.version}` : ''}`);
    } else if (dependency.kind === 'external') {
      locks.set(dependency.id, firmwareLibraryLock(dependency.id));
    }
  };
  for (const item of Array.isArray(selection?.items) ? selection.items : []) {
    const subject = item?.instance_id ?? item?.id ?? 'part';
    if (item?.source !== 'virtual_design' && item?.id) {
      const part = resolveSnapshotPart(catalogIndex, item.id);
      if (part && !isCoreCatalogItem(item, part)) {
        const apiSignal = catalogApiSurfaceDependencySignal(parseRecord(part.part_model), board.framework);
        const signal = apiSignal ?? catalogDriverDependencySignal(parseDriver(part.driver));
        if (signal) matchSignal(subject, signal);
      }
    }
    const identity = item?.driver_library?.name ?? (item?.source === 'virtual_design' ? item.driver_hint : undefined);
    if (identity) matchSignal(subject, { identity, includes: [], version: item.driver_library?.version ?? '' });
  }
  for (const library of Array.isArray(selection?.libraries) ? selection.libraries : []) {
    if (library?.name) matchSignal('libraries', { identity: library.name, includes: [], version: library.version ?? '' });
  }
  // 锁定库的依赖闭包一并锁上（Adafruit_SSD1306 → GFX → BusIO），按 cli-core 规范顺序写出（只由库集合决定，与桌面写入方同一顺序，桌面真相检查严格比较）。
  return { dependencies: canonicalFirmwareDependencies(firmwareLibraryClosure([...locks.keys()]).map((id) => firmwareLibraryLock(id))), unresolved };
}

export function firmwareSpecFor(boardId, previous) {
  const b = firmwareBoard(boardId);
  if (!b) return null;
  const spec = { schemaVersion: 1, boardId: b.id, framework: 'arduino', backend: b.backend };
  if (b.fqbn) spec.fqbn = b.fqbn;
  if (b.platformio) spec.platformio = b.platformio;
  if (isRecord(previous) && previous.boardId === b.id && previous.targetMode) spec.targetMode = previous.targetMode;
  spec.dependencies = isRecord(previous) && previous.boardId === b.id && Array.isArray(previous.dependencies) ? previous.dependencies : [];
  spec.transport = b.transport;
  return spec;
}

/**
 * @param {any} project loadProject() 结果
 * @param {{ now?: number }} [opts]
 * @returns {{ changes: Array<{file:string, path:string, from:any, to:any}>, writes: Array<{file:string, abs:string, data:any}>, skipped: Array<{code:string, message:string, fix?:string}> }}
 */
export function planSync(project, { now = Date.now() } = {}) {
  const changes = [], writes = [], skipped = [];
  const sel = project.selection;
  const selOk = sel.exists && !sel.error && isRecord(sel.data);
  if (!selOk) skipped.push({ code: 'SELECTION_UNAVAILABLE', message: sel.exists ? `cannot read ${PROJECT_FILES.selection}: ${sel.error ?? 'not an object'}` : `${PROJECT_FILES.selection} not found`, fix: 'fix docs/01-selection.json then rerun `iterx sync`' });

  // 0) 手写网表端点 id/label 补齐；与 1) 合并为一次写入
  const net = project.netlist;
  let netData = net.exists && !net.error && isRecord(net.data) ? net.data : null;
  let netWrite = false;
  if (netData) {
    const filled = fillNetworkEndpointIds(netData);
    if (filled.filled) {
      netData = filled.data;
      netWrite = true;
      changes.push({ file: PROJECT_FILES.netlist, path: 'nets[].endpoints[].id/label', from: `${filled.filled} incomplete endpoint(s)`, to: 'filled' });
    }
  }
  const selData = selOk ? sel.data : null;
  // 1) netlist.source.selectionDigest
  let selectionChanged = false;
  if (selData && netData) {
    let digest = null;
    try { digest = selectionConnectionSourceDigest(selData); } catch (e) {
      skipped.push({ code: 'SELECTION_DIGEST_FAILED', message: e.message, fix: 'run `iterx check` and fix selection errors' });
    }
    const from = netData.source?.selectionDigest ?? null;
    if (digest && digest !== from) {
      netData = { ...netData, source: { selectionDigest: digest } };
      netWrite = true;
      changes.push({ file: PROJECT_FILES.netlist, path: 'source.selectionDigest', from, to: digest });
      selectionChanged = from !== null;
    }
  }
  if (netWrite) writes.push({ file: PROJECT_FILES.netlist, abs: net.abs, data: netData });
  if (net.exists && (net.error || !isRecord(net.data))) {
    skipped.push({ code: 'NETLIST_UNAVAILABLE', message: `cannot read ${PROJECT_FILES.netlist}: ${net.error ?? 'not an object'}`, fix: 'fix board/netlist.json then rerun `iterx sync`' });
  }

  // 2) selection version/updated_at（键序同 SelectionDocumentSchema.parse 输出：两者在最后）
  if (selData) {
    const d = selData;
    const needs = d.version !== SELECTION_VERSION || !isIsoDatetime(d.updated_at) || 'selection_mode' in d || selectionChanged;
    if (needs) {
      const { version, updated_at, selection_mode: _legacy, ...content } = d;
      const data = { ...content, version: SELECTION_VERSION, updated_at: new Date(now).toISOString() };
      if (version !== SELECTION_VERSION) changes.push({ file: PROJECT_FILES.selection, path: 'version', from: version ?? null, to: SELECTION_VERSION });
      changes.push({ file: PROJECT_FILES.selection, path: 'updated_at', from: updated_at ?? null, to: data.updated_at });
      if ('selection_mode' in d) changes.push({ file: PROJECT_FILES.selection, path: 'selection_mode', from: d.selection_mode, to: null });
      writes.push({ file: PROJECT_FILES.selection, abs: sel.abs, data });
    }
  }

  // 3) iterx.json firmware
  const man = project.manifest;
  if (!man.error && isRecord(man.data) && selData) {
    const { boardId, ambiguous } = boardFromSelection(selData);
    const prev = man.data.firmware;
    if (ambiguous.length) {
      skipped.push({ code: 'SELECTION_BOARD_AMBIGUOUS', message: `selection matches multiple boards: ${ambiguous.join(', ')}`, fix: 'set firmware_board_id on exactly one core-board item' });
    } else {
      const next = boardId ? firmwareSpecFor(boardId, prev) : (firmwareBoard(prev?.boardId) ? firmwareSpecFor(prev.boardId, prev) : null);
      if (project.catalogSnapshots?.error) {
        skipped.push({
          code: project.catalogSnapshots.error.code,
          message: project.catalogSnapshots.error.message,
          fix: 'fix or re-adopt the invalid snapshot under 选型/ with `iterx parts add <id> --ref <REF>`',
        });
      }
      const deps = dependencyLocks(selData, next?.boardId, project.catalogSnapshots?.index ?? null);
      const mainSource = project.firmware?.exists && !project.firmware.error ? project.firmware.raw : '';
      const companions = project.companionSources?.companions ?? [];
      const localHeaders = project.companionSources?.localHeaders;
      const allSource = [mainSource, ...companions.map((c) => c.bytes.toString('utf8'))].join('\n');
      const externalSource = stripLocalQuotedIncludes(allSource, localHeaders);
      if (next) {
        next.dependencies = deps.dependencies;
        // 源码引用了 registry 库却没锁：按 registry 补上该库及其依赖闭包（桌面写项目与方案对账同一规则）
        const declared = declareRegisteredFirmwareDependencies(externalSource, { firmware: next });
        if (declared) next.dependencies = declared.manifest.firmware.dependencies;
        const spec = projectFirmware({ firmware: next }, resolveBoard(next.boardId));
        const gate = spec.error ? null : resolveProjectDependencies(externalSource, spec.firmware);
        if (gate && !gate.ok) skipped.push({ code: FIRMWARE_DEPENDENCY_ERROR_CODE, message: gate.message, fix: dependencyFix(gate.issue) });
      }
      if (deps.unresolved.length) skipped.push({ code: 'DEPENDENCY_UNTRUSTED', message: `declared libraries (${deps.unresolved.join(', ')}) do not match exactly one desktop firmware registry library at that version, or a board built-in (the desktop selection commit refuses them)`, fix: 'use a library from the desktop firmware registry at its pinned version (`iterx rules firmware`), use a built-in/library-free driver, or update driver_library in docs/01-selection.json' });
      if (!same(prev ?? null, next)) {
        const data = { ...man.data, firmware: next, updatedAt: now };
        if ('board' in data && typeof data.board === 'string') data.board = next?.boardId ?? '';
        changes.push({ file: PROJECT_FILES.manifest, path: 'firmware', from: prev ?? null, to: next });
        writes.push({ file: PROJECT_FILES.manifest, abs: man.abs, data });
      }
    }
  } else if (man.error) {
    skipped.push({ code: 'MANIFEST_UNAVAILABLE', message: man.error, fix: 'fix iterx.json JSON syntax' });
  }
  return { changes, writes, skipped };
}

export async function applySync(plan) {
  await Promise.all(plan.writes.map((w) => writeJsonAtomic(w.abs, w.data)));
}
