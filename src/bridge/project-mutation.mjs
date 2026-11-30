/**
 * [INPUT]: 依赖 bridge/client 的 discover/call（桌面端 project.mutate）、bridge/workspace 的 openWorkspaceProject（运行时 project:apply-tool-mutation）、
 *          core/output 的信封。
 * [OUTPUT]: 对外提供 mutateProject(ctx, root, request) → 信封、PROJECT_MUTATE_FEATURE、PROJECT_MUTATE_MAX_OPERATIONS、
 *           mutationOperationCount、applyToolMutationRequest 与 projectMutateEnvelope（运行时回执 → 与桥接 project.mutate 同形的信封）。
 * [POS]: bridge 的项目写入接缝：canonical 项目文件只经桌面端同一份写入前处理与原子事务（与桌面 AI 的 write/patch/delete_project_files 同一服务），
 *        CLI 自己从不写这些文件。路由：桌面端在线且 ping 声明 feature project.mutate → 桥接 project.mutate；桌面端在线但未声明 → DESKTOP_TOO_OLD；
 *        桌面端不在线（或 ITERX_NO_BRIDGE=1）→ IterxAI 运行时网页会话调 IPC project:apply-tool-mutation（origin 'cli'，action 'project.mutate'）。
 *        两条路都由宿主写队列持有 <root>/.iterx/project.lock，所以这里绝不持有 CLI 自己的项目写锁（否则宿主等到 20 分钟超时报 PROJECT_LOCKED）。
 *        运行时回执到信封的映射逐项镜像桌面端 iterx-cli-bridge/actions.ts 的 projectMutateResult/mutationRefusalFix，两条路对 agent 完全同形。
 *        宿主合同的 files[].content 只收字符串：CLI 载荷里 .json 文件写成对象的内容在这里统一序列化后再发（wireFile）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { randomUUID } from 'node:crypto';
import { call, discover } from './client.mjs';
import { openWorkspaceProject } from './workspace.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';

/** 桌面端 ping 声明的能力名（ITERX_CLI_BRIDGE_FEATURES）。 */
export const PROJECT_MUTATE_FEATURE = 'project.mutate';
/** 一次事务的操作上限（files + patches + deletes + pin_assignment），与桌面合同同一数值。 */
export const PROJECT_MUTATE_MAX_OPERATIONS = 32;
/** 宿主等锁最长 20 分钟，自动选脚/联合布线还要几分钟：桥接调用按 30 分钟封顶，取消走 ctx.signal。 */
const MUTATE_TIMEOUT_MS = 30 * 60_000;
const IPC_CHANNEL = 'project:apply-tool-mutation';

/** @param {{files?:any[], patches?:any[], deletes?:any[], pin_assignment?:any}} m */
export function mutationOperationCount(m) {
  return (m.files?.length ?? 0) + (m.patches?.length ?? 0) + (m.deletes?.length ?? 0) + (m.pin_assignment ? 1 : 0);
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 整份写入的一条 → 合同条目。宿主合同（桌面 2026-11-17 b47671153 起）files[].content 只收字符串；CLI 仍允许 .json 文件的 content
 * 写成对象（载荷本身是本地 JSON 文件，不受模型参数嵌套解析失败的影响），这里按宿主原先的序列化规则（两格缩进 + 末尾换行）转成文本再发。
 * 其余形状原样交给宿主校验（非 .json 文件写成对象由宿主报错），CLI 不另立一份内容规则。
 */
function wireFile(file) {
  if (!isPlainObject(file) || !isPlainObject(file.content) || typeof file.path !== 'string' || !file.path.endsWith('.json')) return file;
  return { ...file, content: `${JSON.stringify(file.content, null, 2)}
` };
}

/** 只带出现的键：合同是 strict，空键与 undefined 都不发。 */
function mutationBody(m) {
  return {
    ...(m.files ? { files: m.files.map(wireFile) } : {}),
    ...(m.patches ? { patches: m.patches } : {}),
    ...(m.deletes ? { deletes: m.deletes } : {}),
    ...(m.pin_assignment ? { pin_assignment: m.pin_assignment } : {}),
  };
}

/**
 * 桥接 project.mutate 的请求体（IterxCliBridgeProjectMutateArgsSchema）。
 * @param {string} root @param {{mutation:object, requestId:string}} r
 */
export function projectMutateArgs(root, r) {
  return { path: root, requestId: r.requestId, ...mutationBody(r.mutation) };
}

/**
 * 运行时 IPC project:apply-tool-mutation 的请求体（ProjectApplyToolMutationReqSchema）；不带 simulationPartReceipts（CLI 不支持回执占位符）。
 * @param {string} root @param {{mutation:object, requestId:string}} r
 */
export function applyToolMutationRequest(root, r) {
  return {
    projectPath: root, requestId: r.requestId, origin: 'cli', action: 'project.mutate',
    mutation: mutationBody(r.mutation),
  };
}

/* ------------------------------------------------------------------ *
 * 运行时回执 → 信封：镜像桌面端 projectMutateResult / mutationRefusalFix
 * ------------------------------------------------------------------ */

function refusalFix(code) {
  if (code === 'AI_EDIT_POLICY_BLOCKED') return 'open the project once in the IterxAI desktop app (iterx open <project>) so iterx.json is normalized to editMode blockly_driven, then retry';
  if (code === 'SELECTION_EXCEPTION_REFUSED_BY_USER') return 'the user declined this discrete part: remove it from docs/01-selection.json or ask the user again, then retry';
  if (code === 'PRODUCT_CANDIDATE_INCREMENTAL_REQUIRED') return 'edit design/enclosure-candidates.json incrementally (candidates with id; do not delete or rewrite the whole file)';
  if (String(code).startsWith('PROJECT_PART_RECEIPT_')) return 'receipt placeholders only exist inside a desktop AI session; submit the full project_part in docs/01-selection.json';
  return 'fix the reported cause, then retry';
}

/**
 * ProjectApplyToolMutationRes → 与桥接 project.mutate 同形的信封。
 * @param {string} root @param {string} requestId @param {any} outcome
 */
export function projectMutateEnvelope(root, requestId, outcome) {
  if (outcome?.kind === 'cancelled') return fail('CANCELLED', 'the project write was cancelled before it committed; nothing was written', { fix: 'retry the same request', exit: EXIT.ERROR });
  if (outcome?.kind === 'refused') {
    return fail(outcome.code, outcome.message, {
      fix: refusalFix(outcome.code), exit: EXIT.ERROR,
      details: { stage: 'preprocess', ...(outcome.path ? { path: outcome.path } : {}), ...(outcome.chosenId ? { chosenId: outcome.chosenId } : {}) },
    });
  }
  if (outcome?.kind !== 'applied' || !outcome.result) {
    return fail('PROJECT_MUTATION_FAILED', `the IterxAI runtime returned an unexpected ${IPC_CHANNEL} result`, { fix: 'iterx runtime install --json  # then retry', exit: EXIT.ENV });
  }
  const result = outcome.result;
  if (!result.ok) {
    const failure = result.failure;
    const incomplete = failure?.transaction?.state === 'rollback_incomplete';
    return fail(failure?.code ?? 'PROJECT_MUTATION_FAILED', failure?.message ?? 'the project transaction failed; nothing was committed', {
      fix: incomplete
        ? 'the rollback is incomplete: do not retry; restore the affected paths from details.failure.transaction.recoveryDirectory first'
        : 'nothing was committed: fix the reported path/field and resubmit every file of the transaction together',
      details: { stage: 'transaction', ...(failure?.path ? { path: failure.path } : {}), ...(result.transactionId ? { transactionId: result.transactionId } : {}), failure },
      exit: EXIT.ERROR,
    });
  }
  const warnings = [...(outcome.hostWarnings ?? []), ...(result.warnings ?? [])];
  const data = {
    path: root, requestId,
    ...(result.transactionId ? { transactionId: result.transactionId } : {}),
    changes: result.changes, reconciled: result.reconciled, warnings,
    ...(result.manifest ? { manifest: result.manifest } : {}),
    ...(result.requirementParameterChanges ? { requirementParameterChanges: result.requirementParameterChanges } : {}),
    ...(result.simulation ? { simulation: result.simulation } : {}),
  };
  return ok(data, warnings.map((w) => ({ code: w.code, message: w.path ? `${w.path}: ${w.message}` : w.message })));
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

/** 退出码按 SPEC 统一：参数不符 2、锁与宿主环境 3，其余业务失败 1（桥接对 project.mutate 不带 exitCode）。 */
function settleExit(env) {
  if (env.ok) return env;
  const code = env.error?.code;
  if (code === 'BAD_REQUEST') env.exitCode = EXIT.USAGE;
  else if (code === 'PROJECT_LOCKED') env.exitCode = EXIT.ENV;
  return env;
}

function withVia(env, via, extraWarnings = []) {
  const data = env.data && typeof env.data === 'object' && !Array.isArray(env.data) ? { via, ...env.data } : { via, ...(env.data == null ? {} : { result: env.data }) };
  const warnings = [...extraWarnings, ...(env.warnings ?? [])];
  return { ...env, data, warnings, status: env.ok ? (warnings.length ? 'warn' : 'ok') : env.status };
}

async function viaDesktop(ctx, root, r) {
  const res = await call('project.mutate', projectMutateArgs(root, r), { env: ctx.env, timeoutMs: MUTATE_TIMEOUT_MS, signal: ctx.signal });
  return withVia(settleExit(res), 'desktop');
}

/** ZodError 文本（宿主校验请求失败）→ 与桥接同一 BAD_REQUEST。 */
function zodIssues(message) {
  try {
    const issues = JSON.parse(message);
    return Array.isArray(issues) && issues.every((i) => i && typeof i === 'object' && 'path' in i && 'message' in i) ? issues : null;
  } catch { return null; }
}

async function viaRuntime(ctx, root, r, report) {
  let ws;
  try {
    ws = await openWorkspaceProject(ctx, root, { report, host: 'runtime' });
  } catch (e) {
    if (!e.code) throw e;
    return fail(e.code, e.message, { fix: e.fix ?? 'iterx runtime status --json, then retry', exit: e.code === 'CANCELLED' ? EXIT.ERROR : EXIT.ENV });
  }
  try {
    const outcome = await ws.invoke(IPC_CHANNEL, applyToolMutationRequest(root, r));
    return withVia(settleExit(projectMutateEnvelope(root, r.requestId, outcome)), ws.host, ws.warnings);
  } catch (e) {
    if (!e.code) throw e;
    const issues = e.code === 'WORKSPACE_IPC_FAILED' ? zodIssues(e.message) : null;
    if (issues) return withVia(fail('BAD_REQUEST', issues.map((i) => `${(i.path ?? []).join('.') || '(root)'}: ${i.message}`).join('; '), { fix: 'fix the listed fields (same entry schema as the desktop write_project_files / patch_project_files / delete_project_files), then resubmit', details: { issues }, exit: EXIT.USAGE }), ws.host, ws.warnings);
    const exit = e.code === 'PROJECT_LOCKED' || e.code === 'WORKSPACE_CHANNEL_UNSUPPORTED' ? EXIT.ENV : EXIT.ERROR;
    const fix = e.fix ?? (e.code === 'PROJECT_LOCKED' ? 'another iterx process holds .iterx/project.lock; wait for it to finish, then retry' : 'fix the reported cause, then retry');
    return withVia(fail(e.code, e.message, { fix, exit }), ws.host, ws.warnings);
  } finally {
    ws.close();
  }
}

/**
 * 提交一次项目事务。调用方保证 root 已 realpath，且没有持有本项目的 CLI 写锁。
 * @param {{env:object, signal?:AbortSignal}} ctx
 * @param {string} root
 * @param {{mutation:{files?:any[], patches?:any[], deletes?:any[], pin_assignment?:any}, requestId?:string}} request
 * @param {{report?:Function}} [o]
 */
export async function mutateProject(ctx, root, request, { report = () => {} } = {}) {
  const r = { ...request, requestId: request.requestId ?? randomUUID() };
  if (ctx.env.ITERX_NO_BRIDGE !== '1') {
    const found = await discover({ env: ctx.env, signal: ctx.signal });
    if (found.ok) {
      if ((found.data.features ?? []).includes(PROJECT_MUTATE_FEATURE)) return viaDesktop(ctx, root, r);
      return fail('DESKTOP_TOO_OLD', `the running IterxAI desktop app${found.data.appVersion ? ` ${found.data.appVersion}` : ''} cannot apply project writes from iterx (bridge feature ${PROJECT_MUTATE_FEATURE} missing)`, {
        fix: 'update the IterxAI desktop app, or quit it so iterx uses the IterxAI runtime; then retry', exit: EXIT.ENV,
      });
    }
  }
  return viaRuntime(ctx, root, r, report);
}
