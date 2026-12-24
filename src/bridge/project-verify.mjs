/**
 * [INPUT]: 依赖 bridge/client 的 discover/call（桌面端 project.verify-report）、bridge/workspace 的 openWorkspaceProject（运行时/桌面工作区 IPC
 *          project:verify / project:trial-simulation / project:cancel-verify 与进度事件 project:event:verify-progress）、core/output 的信封，
 *          以及 cli-core 的报告/试跑合同与唯一判定（IterxCliBridgeProjectVerifyReportDataSchema、ProjectVerifyResSchema、
 *          ProjectSimulationTrialReqSchema、ProjectSimulationTrialResSchema、ProjectVerificationReportReadSchema、verificationDecision）。
 * [OUTPUT]: 对外提供 verifyProject(ctx, root, request, o) → CLI 信封、trialSimulation(ctx, root, request, o) → CLI 信封、
 *           PROJECT_VERIFY_FEATURE、projectVerifyArgs（桥接请求体）、projectVerifyRequest（运行时 IPC 请求体）、
 *           projectSimulationTrialRequest（试跑 IPC 请求体）、verificationOutcome（类型化验收运行 → CLI 信封）与 trialOutcome（试跑信封 → CLI 信封）。
 * [POS]: bridge 的正式验收与仿真试跑接缝（设计一）：报告由桌面端主进程统一验收服务（runProjectVerification）产生并唯一落盘，CLI 只选路由，
 *        结论、退出码与下一步只由 cli-core verificationDecision(report) 给出（passed 0；其余结论 4；无效 target 2；宿主不可用 3）。
 *        正式验收路由：桌面端在线且 ping 声明 project.verify-report → 桥接（无窗口）；在线但没有该能力 → DESKTOP_TOO_OLD；
 *        桌面端不在线或 ITERX_NO_BRIDGE=1 → IterxAI 运行时网页会话调 IPC project:verify。
 *        仿真试跑路由（--trial）：经 bridge/workspace.mjs 调 IPC project:trial-simulation（桌面端在线走桌面工作区，否则走运行时），
 *        不签发正式验收回执；中止/超时同样经 project:cancel-verify 取消。两条路都由宿主持有项目写锁，这里绝不持有 CLI 写锁。
 *        别的版本的桌面端回执里带本版不认的报告字段时，按 cli-core 的报告读取合同忽略后再校验回执。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { randomUUID } from 'node:crypto';
import { call, discover } from './client.mjs';
import { openWorkspaceProject } from './workspace.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import {
  IterxCliBridgeProjectVerifyReportDataSchema,
  ProjectSimulationTrialReqSchema,
  ProjectSimulationTrialResSchema,
  ProjectVerifyResSchema,
  ProjectVerificationReportReadSchema,
  verificationDecision,
} from '../generated/cli-core.generated.js';

/** 桌面端 ping 声明的能力名（ITERX_CLI_BRIDGE_FEATURES）；旧名 project.verify 的回执是工具信封，不再读。 */
export const PROJECT_VERIFY_FEATURE = 'project.verify-report';
const ACTION = 'project.verify-report';
const IPC_CHANNEL = 'project:verify';
const TRIAL_CHANNEL = 'project:trial-simulation';
const CANCEL_CHANNEL = 'project:cancel-verify';
const PROGRESS_EVENT = 'project:event:verify-progress';

const TARGET_FIX = 'iterx verify <target>  (target: firmware | simulation | connection | selection | requirements | prototype | board | procurement | pin-consistency | assembly | project)';
const TRIAL_FIX = 'iterx verify simulation --trial [--test-ids <id,...>] --json';

/** 桥接 project.verify-report 的请求体（IterxCliBridgeProjectVerifyReportArgsSchema）。 */
export function projectVerifyArgs(root, { target, requireSimulationChange }) {
  return { path: root, target, ...(requireSimulationChange !== undefined ? { requireSimulationChange } : {}) };
}

/** 运行时 IPC project:verify 的请求体（ProjectVerifyReqSchema；assembly 记录只有窗口能算，CLI 不带，宿主无窗口验收）。 */
export function projectVerifyRequest(root, requestId, { target, requireSimulationChange }) {
  return { requestId, projectPath: root, target, ...(requireSimulationChange !== undefined ? { require_simulation_change: requireSimulationChange } : {}) };
}

/** 工作区 IPC project:trial-simulation 的请求体（ProjectSimulationTrialReqSchema）。 */
export function projectSimulationTrialRequest(root, requestId, { target = 'simulation', testIds } = {}) {
  return { requestId, projectPath: root, target, ...(testIds?.length ? { testIds } : {}) };
}

/** zod 问题 → 一行说明。 */
const issueText = (error) => error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');

/** 旧版桌面端的报告带着本版已删的字段（如重复失败停手记录）：按 shared 的宽松读法忽略后，仍走同一份回执合同。 */
function parseReceipt(schema, data) {
  const strict = schema.safeParse(data);
  if (strict.success || !data?.run?.report) return strict;
  const read = ProjectVerificationReportReadSchema.safeParse(data.run.report);
  return read.success ? schema.safeParse({ ...data, run: { ...data.run, report: read.data } }) : strict;
}

/**
 * 一次验收运行 → CLI 信封。两条路由最终都落到这里：未执行（target 不合法 2，其余 3）、取消（1）、跑完的报告按 verificationDecision 判定。
 * @param {{via:string, target:string, run:any, changedFiles?:string[], warnings?:any[]}} o
 */
export function verificationOutcome({ via, target, run, changedFiles = [], warnings = [] }) {
  if (!('report' in run)) {
    const { code, message } = run.execution;
    const out = fail(code, message, code === 'PROJECT_VERIFICATION_TARGET_REQUIRED'
      ? { fix: TARGET_FIX, data: { via, target }, exit: EXIT.USAGE }
      : { fix: 'open the project with iterx open <project> (or pass --project), then verify again', data: { via, target }, exit: EXIT.ENV });
    out.warnings = warnings;
    return out;
  }
  const report = run.report;
  const decision = verificationDecision(report);
  const data = { via, target, verdict: report.verdict, report, changedFiles };
  if (run.execution === 'cancelled') {
    const out = fail('CANCELLED', 'verification was cancelled before it finished', { fix: 'rerun iterx verify when ready', data, exit: EXIT.ERROR });
    out.warnings = warnings;
    return out;
  }
  if (decision.passed) return ok({ ...data, text: `${target}: passed` }, warnings);
  const out = fail(decision.code, report.verdict_message, { fix: decision.next, data, exit: decision.exit });
  out.warnings = warnings;
  return out;
}

/** 桥接回执 → CLI 信封：验收跑完是成功的动作，data 按桥接合同校验后交给同一判定；宿主侧失败（请求、锁、传输）原样带出。 */
function bridgeOutcome(target, res) {
  if (!res.ok) {
    if (res.error?.code === 'BAD_REQUEST') res.exitCode = EXIT.USAGE;
    else if (res.error?.code === 'PROJECT_LOCKED') res.exitCode = EXIT.ENV;
    res.data = { via: 'desktop', target, ...(res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : {}) };
    return res;
  }
  const parsed = parseReceipt(IterxCliBridgeProjectVerifyReportDataSchema, res.data);
  if (!parsed.success) return fail('VERIFY_REPORT_INVALID', `the desktop returned a verification report this CLI cannot read: ${issueText(parsed.error)}`, { fix: 'update the IterxAI desktop app and the CLI to matching versions, then retry', data: { via: 'desktop', target }, exit: EXIT.ENV });
  return verificationOutcome({ via: 'desktop', target, run: parsed.data.run, changedFiles: parsed.data.changedFiles, warnings: res.warnings ?? [] });
}

/** ZodError 文本（宿主校验请求失败）→ 问题列表。 */
function zodIssues(message) {
  try {
    const issues = JSON.parse(message);
    return Array.isArray(issues) && issues.every((i) => i && typeof i === 'object' && 'path' in i && 'message' in i) ? issues : null;
  } catch { return null; }
}

async function viaRuntime(ctx, root, r, { report, timeoutMs, onProgress }) {
  let ws;
  try {
    ws = await openWorkspaceProject(ctx, root, { report, host: 'runtime' });
  } catch (e) {
    if (!e.code) throw e;
    return fail(e.code, e.message, { fix: e.fix ?? 'iterx runtime status --json, then retry', data: { via: 'runtime', target: r.target }, exit: e.code === 'CANCELLED' ? EXIT.ERROR : EXIT.ENV });
  }
  const requestId = randomUUID();
  const off = ws.on(PROGRESS_EVENT, (p) => { if (p?.requestId === requestId) onProgress?.(p); });
  // 中止或超时：请宿主取消，并等它交回已形成的终态回执（检查逐项写明已取消），不留下孤儿验收。
  let stopped = null;
  const stop = (why) => {
    if (stopped) return;
    stopped = why;
    ws.invoke(CANCEL_CHANNEL, { requestId }, { signal: null }).catch(() => {});
  };
  // 不给 --timeout 就等宿主跑完；宿主自己判断卡死
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => stop('timeout'), timeoutMs);
  const onAbort = () => stop('abort');
  if (ctx.signal?.aborted) onAbort(); else ctx.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const raw = await ws.invoke(IPC_CHANNEL, projectVerifyRequest(root, requestId, r), { signal: null });
    const parsed = parseReceipt(ProjectVerifyResSchema, raw);
    if (!parsed.success) return fail('VERIFY_REPORT_INVALID', `the IterxAI runtime returned a verification report this CLI cannot read: ${issueText(parsed.error)}`, { fix: 'iterx runtime install (protocol-matched runtime), then retry', data: { via: ws.host, target: r.target }, exit: EXIT.ENV });
    const out = verificationOutcome({ via: ws.host, target: r.target, run: parsed.data.run, changedFiles: parsed.data.changedFiles, warnings: ws.warnings });
    if (stopped === 'timeout') return fail('VERIFY_TIMEOUT', `verification did not finish within ${timeoutMs} ms and was cancelled`, { fix: 'rerun without --timeout to wait until it finishes, or give a longer one', data: out.data, exit: EXIT.ENV });
    if (stopped === 'abort') return fail('CANCELLED', 'verification was cancelled', { fix: 'rerun iterx verify when ready', data: out.data, exit: EXIT.ERROR });
    return out;
  } catch (e) {
    if (!e.code) throw e;
    const data = { via: ws.host, target: r.target };
    const issues = e.code === 'WORKSPACE_IPC_FAILED' ? zodIssues(e.message) : null;
    if (issues) return fail('BAD_REQUEST', issues.map((i) => `${(i.path ?? []).join('.') || '(root)'}: ${i.message}`).join('; '), { fix: TARGET_FIX, details: { issues }, data, exit: EXIT.USAGE });
    const env = e.code === 'PROJECT_LOCKED' || e.code === 'WORKSPACE_CHANNEL_UNSUPPORTED';
    return fail(e.code, e.message, { fix: e.fix ?? (e.code === 'PROJECT_LOCKED' ? 'another process holds .iterx/project.lock; wait for it to finish, then retry' : 'fix the reported cause, then retry'), data, exit: env ? EXIT.ENV : EXIT.ERROR });
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onAbort);
    off();
    ws.close();
  }
}

/**
 * 运行一次正式验收。调用方保证 root 已 realpath。
 * @param {{env:object, signal?:AbortSignal}} ctx
 * @param {string} root
 * @param {{target:string, requireSimulationChange?:boolean}} request
 * @param {{timeoutMs?:number, report?:Function, onProgress?:(p:any)=>void, onBridgeProgress?:(p:any)=>void}} o
 */
export async function verifyProject(ctx, root, request, { timeoutMs, report = () => {}, onProgress, onBridgeProgress } = {}) {
  if (ctx.env.ITERX_NO_BRIDGE !== '1') {
    const found = await discover({ env: ctx.env, signal: ctx.signal });
    if (found.ok) {
      if (!(found.data.features ?? []).includes(PROJECT_VERIFY_FEATURE)) {
        return fail('DESKTOP_TOO_OLD', `the running IterxAI desktop app${found.data.appVersion ? ` ${found.data.appVersion}` : ''} cannot run project verification for this CLI (bridge feature ${PROJECT_VERIFY_FEATURE} missing)`, {
          fix: 'update the IterxAI desktop app, or quit it so iterx uses the IterxAI runtime; then retry', exit: EXIT.ENV,
        });
      }
      const res = await call(ACTION, projectVerifyArgs(root, request), { env: ctx.env, timeoutMs, signal: ctx.signal, onProgress: onBridgeProgress });
      return bridgeOutcome(request.target, res);
    }
  }
  return viaRuntime(ctx, root, request, { report, timeoutMs, onProgress });
}

/* ------------------------------------------------------------------ *
 * 仿真试跑（project:trial-simulation，经 bridge/workspace.mjs）
 * ------------------------------------------------------------------ */

function trialFix(code) {
  if (code === 'SIMULATION_TRIAL_TARGET' || code === 'SIMULATION_TRIAL_TEST_IDS_INVALID' || code === 'SIMULATION_TRIAL_TEST_ID_UNKNOWN') return TRIAL_FIX;
  if (code === 'SIMULATION_TRIAL_NO_PLAN' || code === 'SIMULATION_TRIAL_TEST_IDS_UNAVAILABLE') return 'write simulationTests to design/constraints.json (`iterx sim preview-tests` then `iterx project patch`), then rerun `iterx verify simulation --trial`';
  if (code === 'SIMULATION_TRIAL_COMPILE_FAILED' || code === 'SIMULATION_TRIAL_COMPILE_BLOCKED') return 'fix firmware compilation (`iterx verify firmware --json`), then rerun `iterx verify simulation --trial`';
  if (code === 'SIMULATION_TRIAL_INPUT_STALE') return 'project inputs changed during the trial; rerun `iterx verify simulation --trial`';
  if (code === 'SIMULATION_TRIAL_UNAVAILABLE') return 'iterx verify simulation --json';
  return 'fix the reported cause, then rerun `iterx verify simulation --trial`';
}

function trialExitCode(code) {
  if (['SIMULATION_TRIAL_TARGET', 'SIMULATION_TRIAL_TEST_IDS_INVALID', 'SIMULATION_TRIAL_TEST_ID_UNKNOWN', 'PROJECT_VERIFICATION_TARGET_REQUIRED'].includes(code)) return EXIT.USAGE;
  if (['SIMULATION_TRIAL_UNAVAILABLE', 'SIMULATION_TRIAL_FACTS_UNAVAILABLE'].includes(code)) return EXIT.ENV;
  if (['SIMULATION_TRIAL_COMPILE_FAILED', 'SIMULATION_TRIAL_COMPILE_BLOCKED'].includes(code)) return EXIT.CHECK;
  return EXIT.ERROR;
}

function trialSummaryText({ via, result }) {
  if (!result || typeof result !== 'object') return `simulation trial (${via}): completed (non-receipt)`;
  const verdict = result.verdict ?? 'completed';
  const tests = Array.isArray(result.tests) ? result.tests : [];
  const lines = [`simulation trial (${via}): ${verdict} (${tests.length} test(s), non-receipt)`];
  for (const t of tests) {
    const id = t.test ?? `#${t.pulse ?? '?'}`;
    lines.push(`  - ${id}: ${t.outcome ?? 'unknown'}${t.reason ? ` (${t.reason})` : ''}`);
  }
  if (result.next_action) lines.push(`next: ${result.next_action}`);
  return lines.join('\n');
}

/**
 * 仿真试跑信封（ProjectToolEnvelopeSchema）→ CLI 信封。
 * 试跑不是正式验收：不覆盖正式验收回执。
 * @param {{via:string, target:string, envelope:any, warnings?:any[]}} o
 */
export function trialOutcome({ via, target, envelope, warnings = [] }) {
  if (envelope.status === 'cancelled') {
    const out = fail('CANCELLED', envelope.error?.message ?? 'simulation trial was cancelled before it finished', {
      fix: 'rerun `iterx verify simulation --trial` when ready',
      data: { via, target, trial: true, acceptance: false, envelope },
      exit: EXIT.ERROR,
    });
    out.warnings = warnings;
    return out;
  }
  if (!envelope.ok) {
    const code = envelope.error?.code ?? 'SIMULATION_TRIAL_FAILED';
    const message = envelope.error?.message ?? 'simulation trial failed';
    const out = fail(code, message, {
      fix: trialFix(code),
      data: { via, target, trial: true, acceptance: false, envelope },
      exit: trialExitCode(code),
    });
    out.warnings = warnings;
    return out;
  }
  let result = null;
  if (typeof envelope.content === 'string') {
    try { result = JSON.parse(envelope.content); } catch { /* 非 JSON 原文留在 envelope.content */ }
  }
  const verdict = result && typeof result === 'object' && typeof result.verdict === 'string' ? result.verdict : null;
  const data = {
    via,
    target,
    trial: true,
    acceptance: false,
    ...(verdict ? { verdict } : {}),
    ...(result !== null ? { result } : {}),
    envelope,
    text: trialSummaryText({ via, result }),
  };
  return ok(data, warnings);
}

/**
 * 运行一次非回执仿真试跑（project:trial-simulation），经 bridge/workspace.mjs 路由至桌面工作区或无头运行时。
 * @param {{env:object, signal?:AbortSignal}} ctx
 * @param {string} root 已 realpath 的项目根
 * @param {{target:string, testIds?:string[]}} request
 * @param {{timeoutMs?:number, report?:Function}} [o]
 */
export async function trialSimulation(ctx, root, request, { timeoutMs, report = () => {} } = {}) {
  const requestId = randomUUID();
  const reqBody = projectSimulationTrialRequest(root, requestId, request);
  const reqParsed = ProjectSimulationTrialReqSchema.safeParse(reqBody);
  if (!reqParsed.success) {
    return fail('BAD_REQUEST', issueText(reqParsed.error), {
      fix: TRIAL_FIX,
      details: { issues: reqParsed.error.issues },
      data: { target: request.target, trial: true },
      exit: EXIT.USAGE,
    });
  }
  let ws;
  try {
    ws = await openWorkspaceProject(ctx, root, { report });
  } catch (e) {
    if (!e.code) throw e;
    return fail(e.code, e.message, {
      fix: e.fix ?? 'iterx runtime status --json, then retry',
      data: { target: request.target, trial: true },
      exit: e.code === 'CANCELLED' ? EXIT.ERROR : EXIT.ENV,
    });
  }
  let stopped = null;
  const stop = (why) => {
    if (stopped) return;
    stopped = why;
    ws.invoke(CANCEL_CHANNEL, { requestId }, { signal: null }).catch(() => {});
  };
  // 不给 --timeout 就等宿主跑完；宿主自己判断卡死
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => stop('timeout'), timeoutMs);
  const onAbort = () => stop('abort');
  if (ctx.signal?.aborted) onAbort(); else ctx.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const raw = await ws.invoke(TRIAL_CHANNEL, reqParsed.data, { signal: null });
    const parsed = ProjectSimulationTrialResSchema.safeParse(raw);
    if (!parsed.success) {
      return fail('TRIAL_RESULT_INVALID', `the IterxAI ${ws.host} returned a simulation trial payload this CLI cannot read: ${issueText(parsed.error)}`, {
        fix: ws.host === 'desktop' ? 'update the IterxAI desktop app and the CLI to matching versions, then retry' : 'iterx runtime install (protocol-matched runtime), then retry',
        data: { via: ws.host, target: request.target, trial: true },
        exit: EXIT.ENV,
      });
    }
    const out = trialOutcome({ via: ws.host, target: request.target, envelope: parsed.data.envelope, warnings: ws.warnings });
    if (stopped === 'timeout') return fail('VERIFY_TIMEOUT', `simulation trial did not finish within ${timeoutMs} ms and was cancelled`, { fix: 'rerun without --timeout to wait until it finishes, or give a longer one', data: out.data, exit: EXIT.ENV });
    if (stopped === 'abort') return fail('CANCELLED', 'simulation trial was cancelled', { fix: 'rerun `iterx verify simulation --trial` when ready', data: out.data, exit: EXIT.ERROR });
    return out;
  } catch (e) {
    if (!e.code) throw e;
    const data = { via: ws.host, target: request.target, trial: true };
    const issues = e.code === 'WORKSPACE_IPC_FAILED' ? zodIssues(e.message) : null;
    if (issues) return fail('BAD_REQUEST', issues.map((i) => `${(i.path ?? []).join('.') || '(root)'}: ${i.message}`).join('; '), { fix: TRIAL_FIX, details: { issues }, data, exit: EXIT.USAGE });
    const env = e.code === 'PROJECT_LOCKED' || e.code === 'WORKSPACE_CHANNEL_UNSUPPORTED';
    return fail(e.code, e.message, { fix: e.fix ?? (e.code === 'PROJECT_LOCKED' ? 'another process holds .iterx/project.lock; wait for it to finish, then retry' : 'fix the reported cause, then retry'), data, exit: env ? EXIT.ENV : EXIT.ERROR });
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onAbort);
    ws.close();
  }
}
