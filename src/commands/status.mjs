/**
 * [INPUT]: 依赖 project/load 的项目读取与回执新鲜度、project/board-status 的只读成板状态判定、core/boards-meta 的板卡轻量摘要、project/selection-digest-fast 的零 cli-core 选型摘要快路径（不匹配时回落按需懒加载 cli-core selectionConnectionSourceDigest）、core/output。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx status`。
 * [POS]: commands 的只读项目摘要（名称、板型、成员、网络、文件存在性、PCB 成板透明状态 boardStatus/traceCount/jlcReady）与构建回执/网表来源印章新鲜度；不迁移、不写任何文件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { ok, fail, EXIT } from '../core/output.mjs';
import { loadProject, receiptFreshness, projectBoardId, PROJECT_FILES } from '../project/load.mjs';
import { readProjectBoardFacts } from '../project/board-status.mjs';
import { firmwareBoardMeta } from '../core/boards-meta.mjs';
import { trySelectionConnectionSourceDigestFast } from '../project/selection-digest-fast.mjs';

export const command = {
  name: 'status',
  summary: 'Project summary, PCB readiness (prototype-only/routed/jlc-ready), and build receipt freshness',
  usage: 'iterx status [--json]',
};

export async function run(ctx) {
  const p = await loadProject(ctx.cwd, { includeConstraints: false, includeCompanions: false, includeSnapshots: false });
  if (!p) return fail('PROJECT_NOT_FOUND', `no iterx.json in ${ctx.cwd} or its parents`, { fix: 'cd into an IterxAI project, pass --cwd <dir>, or run `iterx create <dir>`', exit: EXIT.USAGE });
  const m = p.manifest.data ?? {};
  const boardId = projectBoardId(p);
  const board = firmwareBoardMeta(boardId);
  const items = Array.isArray(p.selection.data?.items) ? p.selection.data.items : [];
  const comps = Array.isArray(p.netlist.data?.components) ? p.netlist.data.components : [];
  const nets = Array.isArray(p.netlist.data?.nets) ? p.netlist.data.nets : [];
  let netlistSource = 'unknown';
  const recorded = p.netlist.data?.source?.selectionDigest;
  const [receipt, pcb] = await Promise.all([receiptFreshness(p), readProjectBoardFacts(p.root)]);
  if (!p.netlist.exists) netlistSource = 'missing';
  else if (!recorded) netlistSource = 'unrecorded';
  else if (trySelectionConnectionSourceDigestFast(p.selection.data) === recorded) {
    netlistSource = 'fresh';
  } else {
    try {
      const { selectionConnectionSourceDigest } = await import('../generated/cli-core.generated.js');
      netlistSource = selectionConnectionSourceDigest(p.selection.data) === recorded ? 'fresh' : 'stale';
    } catch { netlistSource = 'unknown'; }
  }
  const files = Object.fromEntries(Object.entries(PROJECT_FILES).map(([k, rel]) => [rel, p[k].exists ? (p[k].error ? 'invalid' : 'ok') : 'missing']));
  const warnings = [];
  if (receipt.state === 'stale') warnings.push({ code: 'RECEIPT_STALE', message: receipt.reasons.join('; '), fix: 'iterx build' });
  if (netlistSource === 'stale') warnings.push({ code: 'NETLIST_SOURCE_STALE', message: 'selection changed since the netlist was written', fix: 'review board/netlist.json, then iterx sync' });
  for (const [f, s] of Object.entries(files)) if (s === 'invalid') warnings.push({ code: 'FILE_INVALID', message: `${f} cannot be parsed`, fix: 'iterx check' });
  const data = {
    root: p.root, name: m.name ?? null, id: m.id ?? null, version: m.version ?? null,
    board: boardId ? { boardId, displayName: board?.displayName ?? null, fqbn: m.firmware?.fqbn ?? board?.fqbn ?? null, known: Boolean(board) } : null,
    boardStatus: pcb.boardStatus,
    traceCount: pcb.traceCount,
    jlcReady: pcb.jlcReady,
    pcb: {
      status: pcb.boardStatus,
      exists: pcb.hasBoardFile,
      traceCount: pcb.traceCount,
      viaCount: pcb.viaCount,
      drcErrorCount: pcb.drcErrorCount,
      jlcReady: pcb.jlcReady,
      hasJlcZip: pcb.hasJlcZip,
      hasPrototypeReceipt: pcb.hasPrototypeReceipt,
    },
    selection: { items: items.length, members: items.map((i) => i?.instance_id ?? i?.id ?? i?.model ?? null) },
    netlist: { components: comps.length, nets: nets.length, source: netlistSource },
    receipt: { state: receipt.state, reasons: receipt.reasons, createdAt: receipt.receipt?.createdAt ?? null, fqbn: receipt.receipt?.fqbn ?? null },
    files,
  };
  data.text = [
    `${data.name ?? '(unnamed)'}  ${p.root}`,
    `board:     ${boardId ?? 'none'}${data.board?.fqbn ? ` (${data.board.fqbn})` : ''}`,
    `pcb:       ${pcb.boardStatus}${pcb.hasBoardFile ? ` (${pcb.traceCount} trace(s), jlc-ready: ${pcb.jlcReady ? 'yes' : 'no'})` : ''}`,
    `selection: ${items.length} item(s)`,
    `netlist:   ${comps.length} component(s), ${nets.length} net(s), digest ${netlistSource}`,
    `receipt:   ${receipt.state}${receipt.reasons.length && receipt.state !== 'missing' ? ' — ' + receipt.reasons.join('; ') : ''}`,
    `files:     ${Object.entries(files).map(([f, s]) => `${f}=${s}`).join(' ')}`,
  ].join('\n');
  return ok(data, warnings);
}
