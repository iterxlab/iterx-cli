/**
 * [INPUT]: 依赖 sim/iterb-sim 的 runSimulation/loadPlanFile/scenarioText、toolchain/iterb 的 simDevices/simCapabilities、toolchain/common 的参数与项目板卡解析、
 *          project/migrate 的项目写锁（锁内先做接线 v2 迁移，warning 并入回执）、project/load 的项目根查找、commands/project 的 readPayload、
 *          bridge/client 的 discover/call（桌面 sim.scenario）、bridge/workspace 的 openWorkspaceProject（project:preview-simulation-tests 与 project:simulation-facts）、
 *          bridge/desktop 的 realPath、cli-core 的 simScenarioStepMs / scenarioDurationBudget / scenarioPlanJudges /
 *          ProjectSimulationTestsPreviewReqSchema / ProjectSimulationTestsPreviewResSchema / ProjectSimulationFactsReqSchema / ProjectSimulationFactsResSchema、
 *          core/progress 的 progressReporter。
 * [OUTPUT]: 提供仿真命令 `iterx sim run|preview-tests|facts|devices|capabilities` 及 desktopScenarioTimeoutMs。
 *           `run` 按真实工作目录校验计划文件边界，桌面 sim.scenario 超时按 simScenarioStepMs 与醒着预算计算并受 Node 32 位定时器上限封顶；
 *           `preview-tests` 经工作区 IPC `project:preview-simulation-tests` 只读预检 simulationTests 草稿；
 *           `facts` 经工作区 IPC `project:simulation-facts` 查询当前项目的可断言与可注入清单。
 * [POS]: commands 的仿真薄壳：run 参数解析后交给 sim/iterb-sim.mjs（本地）或桌面 sim.scenario；preview-tests 与 facts 经 bridge/workspace.mjs 走宿主同一 IPC 合同。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import { progressReporter } from '../core/progress.mjs';
import { parseCmdArgs, parseDuration, resolveProjectBoard } from '../toolchain/common.mjs';
import { realPathOf } from '../toolchain/project.mjs';
import { findProjectRoot, projectLockedFailure } from '../project/load.mjs';
import { call, discover } from '../bridge/client.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { readPayload } from './project.mjs';

const req = createRequire(import.meta.url);

/** 桌面端场景的等待基数：受控时钟会话启动 + 仿真变体构建（首次可能下载）。 */
const DESKTOP_SCENARIO_BASE_MS = 15 * 60_000;
/** Node setTimeout / AbortSignal.timeout 的 32 位有符号毫秒上限（2^31 - 1），超出会溢位回卷为 1ms。 */
const MAX_NODE_TIMEOUT_MS = 0x7fff_ffff;

/**
 * 桌面端 sim.scenario 桥接等待上限：按展开后步骤时长（含 repeat）计算，受醒着时长预算（深睡快进不占真实墙钟）
 * 与 Node 32 位定时器上限双重封顶，避免 long_run 或 24h 深睡快进计划溢位成 1ms。
 */
export function desktopScenarioTimeoutMs(plan) {
  const { simScenarioStepMs, scenarioDurationBudget } = req('../generated/cli-core.generated.js');
  const planMs = (plan?.steps ?? []).reduce((t, step) => t + simScenarioStepMs(step), 0);
  const awakeMaxMs = scenarioDurationBudget(null, Boolean(plan?.long_run)).totalMaxMs;
  const billedMs = Math.min(planMs, awakeMaxMs);
  return Math.min(MAX_NODE_TIMEOUT_MS, DESKTOP_SCENARIO_BASE_MS + billedMs * 20);
}

export const command = {
  name: 'sim',
  summary: 'Simulate the project with iterb: run a SimScenarioPlan (assertions on native outputs), preview simulationTests drafts, inspect observable simulation facts, list device models, show board capabilities',
  usage: [
    'iterx sim run [--plan sim/smoke.plan.json | --scenario sim/x.yaml] [--duration 5s] [--local] [--json]',
    "iterx sim preview-tests [--args '<json>' | --args-file <file> | --file <file> | --args -] [--constraints-version <sha256:...|missing>] [--project <dir>] [--json]",
    'iterx sim facts [--project <dir>] [--json]',
    'iterx sim devices [--type <substring of device type or chip>] [--json]',
    'iterx sim capabilities [--board <id>] [--json]',
    '  run           build once, then simulate from power-on with the project circuit (board/netlist.json + 选型 snapshots)',
    '  --plan        SimScenarioPlan JSON (same contract as the desktop run_project_simulation_scenario): steps[{action, duration_ms, expect[]}], serial_expect, eeprom;',
    '                with the desktop app online (bridge feature sim.scenario) the desktop runs it windowless and records the outcome',
    '  --local       run here even when the desktop app is online (same iterb, same shared translation, same repeated-failure ledger)',
    '  --scenario    legacy YAML/JSON scenario (steps {at, input, expect:{serial, gpio, within}}), converted to a SimScenarioPlan',
    '  --duration    free run length without a plan (default 5s), or the legacy scenario length',
    '  preview-tests read-only validation of a simulationTests draft via project:preview-simulation-tests (writes nothing, runs no simulation)',
    '  facts         query project observable/input simulation facts via project:simulation-facts (read-only)',
    '  devices       iterb device model catalogue (types, pins, actions, params, observable paths); --type sht|ssd1306|dht filters it (the full list is very large)',
    '  capabilities  the board\'s simulator: engine, controlled clock, circuit support, device types, lifecycle (power/EEPROM)',
    'exit codes: 0 passed, 1 project error, 2 usage/plan error, 3 no simulator / engine limit, 4 assertion failed or unverifiable',
  ].join('\n'),
  subcommands: ['run', 'preview-tests', 'facts', 'devices', 'capabilities'],
};

const USAGE_FIX = 'iterx sim run [--plan sim/smoke.plan.json] | iterx sim preview-tests --args-file tests.json | iterx sim facts | iterx sim devices | iterx sim capabilities [--board <id>]';

const issueText = (error) => error.issues.slice(0, 6).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');

function zodIssues(message) {
  try {
    const issues = JSON.parse(message);
    return Array.isArray(issues) && issues.every((i) => i && typeof i === 'object' && 'path' in i && 'message' in i) ? issues : null;
  } catch { return null; }
}

async function readConstraintsVersion(root) {
  try {
    const bytes = await readFile(path.join(root, 'design', 'constraints.json'));
    return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  } catch (e) {
    if (e?.code === 'ENOENT') return 'missing';
    throw e;
  }
}

function factsSummaryText(facts) {
  if (!facts) return 'no simulation facts available (board type unresolved or board/netlist.json unreadable)';
  const peers = Object.entries(facts.peers ?? {}).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none';
  const lines = [
    `controller: ${facts.controllerRef}; peers: ${peers}; inputs: ${facts.inputs.length}, observables: ${facts.observables.length}, displays: ${facts.displays.length}${facts.channels?.length ? `, channels: ${facts.channels.length}` : ''}${facts.unverifiable?.length ? `, unverifiable: ${facts.unverifiable.length}` : ''}`,
  ];
  for (const input of facts.inputs.slice(0, 12)) {
    const range = input.kind === 'set' ? ` (${input.min ?? '?'}..${input.max ?? '?'}${input.unit ? ` ${input.unit}` : ''})` : '';
    lines.push(`  input  ${input.ref}.${input.control} [${input.kind}]${range}`);
  }
  for (const obs of facts.observables.slice(0, 16)) {
    lines.push(`  obs    ${obs.ref}.${obs.path} (${obs.kind})  forms: ${obs.forms.join('|')}`);
  }
  if (facts.observables.length > 16) lines.push(`  ... (${facts.observables.length - 16} more observables; pass --json for the full list)`);
  return lines.join('\n');
}

function previewSummaryText({ via, warnings }) {
  const lines = [`simulationTests preview (${via}): valid (persisted: false, ${warnings.length} warning(s))`];
  for (const w of warnings.slice(0, 12)) {
    lines.push(`  ! [${w.code}] ${w.path ? `${w.path}: ` : ''}${w.message}`);
  }
  return lines.join('\n');
}

async function runFacts(ctx, values, rest) {
  if (rest.length) return fail('USAGE', `unexpected argument "${rest[0]}"`, { fix: 'iterx sim facts [--project <dir>] [--json]', exit: EXIT.USAGE });
  const start = path.resolve(ctx.cwd, values.project ?? '.');
  const found = await findProjectRoot(start);
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json at or above ${start}`, { fix: 'cd into an IterxAI project or pass --project <dir>', exit: EXIT.USAGE });
  const root = realPath(found);
  const { ProjectSimulationFactsReqSchema, ProjectSimulationFactsResSchema } = await import('../generated/cli-core.generated.js');
  const reqParsed = ProjectSimulationFactsReqSchema.safeParse({ projectPath: root });
  if (!reqParsed.success) {
    return fail('BAD_REQUEST', issueText(reqParsed.error), { fix: 'iterx sim facts [--project <dir>] [--json]', details: { issues: reqParsed.error.issues }, exit: EXIT.USAGE });
  }
  const reporter = progressReporter(ctx);
  let ws;
  try {
    const { openWorkspaceProject } = await import('../bridge/workspace.mjs');
    ws = await openWorkspaceProject(ctx, root, { report: reporter });
  } catch (e) {
    if (!e.code) throw e;
    return fail(e.code, e.message, { fix: e.fix ?? 'iterx runtime status --json, then retry', exit: e.code === 'CANCELLED' ? EXIT.ERROR : EXIT.ENV });
  }
  try {
    const raw = await ws.invoke('project:simulation-facts', reqParsed.data);
    const parsed = ProjectSimulationFactsResSchema.safeParse(raw);
    if (!parsed.success) {
      return fail('SIM_FACTS_INVALID', `the IterxAI ${ws.host} returned simulation facts this CLI cannot read: ${issueText(parsed.error)}`, {
        fix: ws.host === 'desktop' ? 'update the IterxAI desktop app and the CLI to matching versions, then retry' : 'iterx runtime install (protocol-matched runtime), then retry',
        data: { via: ws.host, projectPath: root },
        exit: EXIT.ENV,
      });
    }
    return ok({ via: ws.host, projectPath: root, facts: parsed.data.facts, text: factsSummaryText(parsed.data.facts) }, ws.warnings);
  } catch (e) {
    if (!e.code) throw e;
    const issues = e.code === 'WORKSPACE_IPC_FAILED' ? zodIssues(e.message) : null;
    if (issues) return fail('BAD_REQUEST', issues.map((i) => `${(i.path ?? []).join('.') || '(root)'}: ${i.message}`).join('; '), { fix: 'iterx sim facts [--project <dir>] [--json]', details: { issues }, exit: EXIT.USAGE });
    const envErr = e.code === 'PROJECT_LOCKED' || e.code === 'WORKSPACE_CHANNEL_UNSUPPORTED';
    return fail(e.code, e.message, { fix: e.fix ?? 'fix the reported cause, then retry', data: { via: ws.host, projectPath: root }, exit: envErr ? EXIT.ENV : EXIT.ERROR });
  } finally {
    ws.close();
  }
}

const PREVIEW_WRAPPER_KEYS = new Set(['simulationTests', 'simulation_tests', 'constraintsVersion', 'constraints_version']);

async function runPreviewTests(ctx, values, rest) {
  const example = 'iterx sim preview-tests --args-file tests.json --json';
  if (rest.length) return fail('USAGE', `unexpected argument "${rest[0]}"`, { fix: example, exit: EXIT.USAGE });
  const read = await readPayload(ctx, values, example);
  if (read.error) return read.error;
  if (!read.payload) {
    return fail('USAGE', 'iterx sim preview-tests needs a simulationTests JSON payload (--args, --args-file, --file or --args -)', { fix: example, exit: EXIT.USAGE });
  }
  const payload = read.payload;
  let simulationTests;
  let payloadVersion;
  if ('simulationTests' in payload || 'simulation_tests' in payload) {
    if ('simulationTests' in payload && 'simulation_tests' in payload) {
      return fail('USAGE', 'give "simulationTests" or "simulation_tests", not both', { fix: example, exit: EXIT.USAGE });
    }
    if ('constraintsVersion' in payload && 'constraints_version' in payload) {
      return fail('USAGE', 'give "constraintsVersion" or "constraints_version", not both', { fix: example, exit: EXIT.USAGE });
    }
    const unknown = Object.keys(payload).filter((k) => !PREVIEW_WRAPPER_KEYS.has(k));
    if (unknown.length) {
      return fail('USAGE', `unexpected payload key(s): ${unknown.join(', ')} (allowed: simulationTests, constraintsVersion)`, { fix: example, exit: EXIT.USAGE });
    }
    simulationTests = payload.simulationTests ?? payload.simulation_tests;
    payloadVersion = payload.constraintsVersion ?? payload.constraints_version;
  } else {
    simulationTests = payload;
  }
  if (!simulationTests || typeof simulationTests !== 'object' || Array.isArray(simulationTests)) {
    return fail('USAGE', 'simulationTests must be a JSON object', { fix: example, exit: EXIT.USAGE });
  }

  const start = path.resolve(ctx.cwd, values.project ?? '.');
  const found = await findProjectRoot(start);
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json at or above ${start}`, { fix: 'cd into an IterxAI project or pass --project <dir>', exit: EXIT.USAGE });
  const root = realPath(found);
  const constraintsVersion = values['constraints-version'] ?? payloadVersion ?? await readConstraintsVersion(root);

  const { ProjectSimulationTestsPreviewReqSchema, ProjectSimulationTestsPreviewResSchema } = await import('../generated/cli-core.generated.js');
  const reqParsed = ProjectSimulationTestsPreviewReqSchema.safeParse({
    projectPath: root,
    constraintsVersion,
    simulationTests,
  });
  if (!reqParsed.success) {
    return fail('BAD_REQUEST', issueText(reqParsed.error), {
      fix: 'pass a valid simulationTests JSON object and --constraints-version (sha256:<64 hex> or "missing", or omit to hash design/constraints.json on disk)',
      details: { issues: reqParsed.error.issues },
      exit: EXIT.USAGE,
    });
  }

  const reporter = progressReporter(ctx);
  let ws;
  try {
    const { openWorkspaceProject } = await import('../bridge/workspace.mjs');
    ws = await openWorkspaceProject(ctx, root, { report: reporter });
  } catch (e) {
    if (!e.code) throw e;
    return fail(e.code, e.message, { fix: e.fix ?? 'iterx runtime status --json, then retry', exit: e.code === 'CANCELLED' ? EXIT.ERROR : EXIT.ENV });
  }
  try {
    const raw = await ws.invoke('project:preview-simulation-tests', reqParsed.data);
    const parsed = ProjectSimulationTestsPreviewResSchema.safeParse(raw);
    if (!parsed.success) {
      return fail('SIM_PREVIEW_INVALID', `the IterxAI ${ws.host} returned a simulationTests preview payload this CLI cannot read: ${issueText(parsed.error)}`, {
        fix: ws.host === 'desktop' ? 'update the IterxAI desktop app and the CLI to matching versions, then retry' : 'iterx runtime install (protocol-matched runtime), then retry',
        data: { via: ws.host, projectPath: root, preview: true, persisted: false },
        exit: EXIT.ENV,
      });
    }
    if (!parsed.data.ok) {
      const { failure } = parsed.data;
      const out = fail(failure.code ?? 'SIM_TESTS_PREVIEW_FAILED', failure.message ?? 'simulationTests preview failed', {
        fix: failure.code === 'PROJECT_FILE_VERSION_CONFLICT'
          ? 'design/constraints.json changed; re-read or omit --constraints-version and rerun `iterx sim preview-tests`'
          : 'fix the reported issues in simulationTests and rerun `iterx sim preview-tests` before writing design/constraints.json',
        details: { failure },
        data: { via: ws.host, projectPath: root, preview: true, persisted: false, constraintsVersion, failure },
        exit: EXIT.ERROR,
      });
      out.warnings = ws.warnings;
      return out;
    }
    const mappedWarnings = parsed.data.warnings.map((w) => ({ code: w.code, message: w.path ? `${w.path}: ${w.message}` : w.message }));
    return ok(
      {
        via: ws.host,
        projectPath: root,
        preview: true,
        persisted: false,
        constraintsVersion,
        warnings: parsed.data.warnings,
        text: previewSummaryText({ via: ws.host, warnings: parsed.data.warnings }),
      },
      [...ws.warnings, ...mappedWarnings],
    );
  } catch (e) {
    if (!e.code) throw e;
    const issues = e.code === 'WORKSPACE_IPC_FAILED' ? zodIssues(e.message) : null;
    if (issues) return fail('BAD_REQUEST', issues.map((i) => `${(i.path ?? []).join('.') || '(root)'}: ${i.message}`).join('; '), { fix: example, details: { issues }, exit: EXIT.USAGE });
    const envErr = e.code === 'PROJECT_LOCKED' || e.code === 'WORKSPACE_CHANNEL_UNSUPPORTED';
    return fail(e.code, e.message, { fix: e.fix ?? 'fix the reported cause, then retry', data: { via: ws.host, projectPath: root, preview: true, persisted: false }, exit: envErr ? EXIT.ENV : EXIT.ERROR });
  } finally {
    ws.close();
  }
}

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, {
    plan: { type: 'string' },
    scenario: { type: 'string' },
    duration: { type: 'string' },
    board: { type: 'string' },
    local: { type: 'boolean' },
    type: { type: 'string' },
    args: { type: 'string' },
    'args-file': { type: 'string' },
    file: { type: 'string' },
    'constraints-version': { type: 'string' },
    project: { type: 'string' },
  }, command);
  if (a.error) return a.error;
  const [sub, ...rest] = a.positionals;
  const env = ctx.env ?? process.env;
  if (sub === 'facts') return runFacts(ctx, a.values, rest);
  if (sub === 'preview-tests') return runPreviewTests(ctx, a.values, rest);
  if (sub === 'devices') {
    const { simDevices, iterbEnvelope } = await import('../toolchain/iterb.mjs');
    try {
      const all = await simDevices();
      const needle = a.values.type?.trim().toLowerCase();
      const devices = needle ? all.filter((d) => [d.type, ...(d.chips ?? [])].some((x) => String(x).toLowerCase().includes(needle))) : all;
      return ok({ count: devices.length, devices, text: devices.map((d) => `${d.type}  pins: ${[...(d.pins ?? []), ...(d.optionalPins ?? []).map((p) => `${p}?`)].join(',')}${d.actions?.length ? `  actions: ${d.actions.join(',')}` : ''}`).join('\n') });
    } catch (e) {
      const envelope = iterbEnvelope(e);
      if (envelope) return envelope;
      throw e;
    }
  }
  if (sub === 'capabilities') {
    const pb = await resolveProjectBoard(ctx.cwd, a.values.board);
    if (pb.error) return pb.error;
    const { simCapabilities, iterbEnvelope, IterError } = await import('../toolchain/iterb.mjs');
    try {
      const caps = await simCapabilities(env, pb.board, { signal: ctx.signal });
      return ok({ boardId: pb.board.id, ...caps, text: caps.engine
        ? `${pb.board.id} (${caps.fqbn}): engine ${caps.engine}, clock ${caps.clock?.controlled ? 'controlled' : `wall-clock (${caps.clock?.reason ?? ''})`}, circuit ${caps.circuit?.supported ? 'supported' : `unsupported (${caps.circuit?.reason ?? ''})`}, ${caps.deviceTypes?.length ?? 0} device types`
        : `${pb.board.id} (${caps.fqbn}): no simulator — ${caps.reason ?? ''}` });
    } catch (e) {
      const envelope = iterbEnvelope(e);
      if (envelope) return envelope;
      if (!(e instanceof IterError)) throw e;
      return fail(e.code, e.message, { fix: e.fix ?? `check the network (iterb installs the board platform on first use), then rerun: iterx sim capabilities --board ${pb.board.id}`, details: { code: e.code }, exit: EXIT.ENV });
    }
  }
  if (sub !== 'run') return fail('USAGE', sub ? `unknown sim subcommand: ${sub}` : 'missing sim subcommand', { fix: USAGE_FIX, exit: EXIT.USAGE });
  if (a.values.plan && a.values.scenario) return fail('USAGE', '--plan and --scenario are mutually exclusive', { fix: 'pass a SimScenarioPlan with --plan, or a legacy scenario with --scenario', exit: EXIT.USAGE });
  if (a.values.plan && a.values.duration) return fail('USAGE', '--duration does not apply to --plan (each step carries duration_ms)', { fix: 'drop --duration', exit: EXIT.USAGE });
  const durationMs = parseDuration(a.values.duration, null);
  if (Number.isNaN(durationMs) || (durationMs !== null && durationMs <= 0)) return fail('USAGE', `bad --duration ${a.values.duration}`, { fix: 'use e.g. --duration 5s or --duration 800ms', exit: EXIT.USAGE });
  const pb = await resolveProjectBoard(ctx.cwd, a.values.board, { requireManifest: true });
  if (pb.error) return pb.error;
  const cwd = await realPathOf(ctx.cwd);
  // 计划/场景文件属于项目（sim/*）：解析后（含符号链接）必须在项目根内，不读项目外的任意文件
  for (const [flag, file] of [['--plan', a.values.plan], ['--scenario', a.values.scenario]]) {
    if (!file) continue;
    const abs = await realPathOf(path.resolve(cwd, file));
    const rel = path.relative(pb.root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return fail('SCENARIO_OUTSIDE_PROJECT', `${flag} ${file} resolves outside the project (${pb.root})`, { fix: 'keep simulation plans in the project, e.g. sim/smoke.plan.json', exit: EXIT.USAGE });
  }
  const { runSimulation, loadPlanFile } = await import('../sim/iterb-sim.mjs');
  let plan;
  if (a.values.plan) {
    const loaded = await loadPlanFile(a.values.plan, cwd);
    if (loaded.error) return loaded.error;
    plan = loaded.plan;
    // 桌面端在线且声明 sim.scenario：交给桌面无窗口场景服务（同一计划合同、同一重复失败账本，由桌面写记录并持有项目写锁）。
    // 这里不能先拿本地项目写锁：桌面端会取同一把 <root>/.iterx/project.lock。--local 或 --board 覆盖板型时本地执行。
    if (!a.values.local && !a.values.board) {
      const desktop = await desktopScenario(ctx, env, pb.root, plan);
      if (desktop) return desktop;
    }
  }
  const progress = progressReporter(ctx);
  const onEvent = (e) => progress(e.type === 'progress' ? { phase: 'download', id: e.label, bytes: e.done, total: e.total, done: e.percent === 100 } : { phase: 'sim', id: pb.board.fqbn, message: e.message });
  const { withMigratedProject, withMigrationWarnings } = await import('../project/migrate.mjs');
  // 仿真构建目录在项目内（.iterx/sim）：与本地 build/sync 同一把项目写锁，不交错
  try {
    return await withMigratedProject(pb.root, async (migration) => withMigrationWarnings(await runSimulation({ env, root: pb.root, board: pb.board, plan, legacy: a.values.scenario ? { file: path.resolve(cwd, a.values.scenario) } : undefined, durationMs, signal: ctx.signal, onEvent }), migration));
  } catch (e) {
    const locked = projectLockedFailure(e, pb.root);
    if (locked) return fail(locked.code, locked.message, { fix: locked.fix, exit: EXIT.ENV });
    throw e;
  }
}

/** 桌面端场景服务（bridge sim.scenario）；不可用（未在线 / 未声明该能力）返回 null，由本地执行。 */
async function desktopScenario(ctx, env, root, plan) {
  if (env.ITERX_NO_BRIDGE === '1') return null;
  const found = await discover({ env, signal: ctx.signal });
  if (!found.ok || !(found.data.features ?? []).includes('sim.scenario')) return null;
  // 桌面端编译仿真变体 + 跑完时间表：按展开后步骤时长与醒着预算留足余量，同时不超 Node 32 位定时器上限
  const res = await call('sim.scenario', { path: root, plan }, { env, signal: ctx.signal, timeoutMs: desktopScenarioTimeoutMs(plan) });
  const { scenarioPlanJudges } = await import('../generated/cli-core.generated.js');
  const observeOnly = !scenarioPlanJudges(plan);
  const data = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
    ? { via: 'desktop', ...(observeOnly && res.data.judged === undefined ? { judged: false } : {}), ...res.data }
    : { via: 'desktop', ...(observeOnly ? { judged: false } : {}), result: res.data ?? null };
  // 桌面回执可上千行（运行时模块、证据）：终端只打印与本地同一份人读摘要，--json 仍是完整回执
  if (data.scenario && typeof data.text !== 'string') {
    const { scenarioText } = await import('../sim/iterb-sim.mjs');
    const verdict = data.verdict ?? data.scenario.verdict ?? 'unknown';
    data.text = scenarioText({ head: `sim plan on ${data.runtime?.engine ?? 'desktop'} via IterxAI desktop: ${verdict}${observeOnly ? ' (observe-only, not judged)' : ''}${data.scenario.reason ? ` — ${data.scenario.reason}` : ''}`, scenario: data.scenario });
  }
  return { ...res, data };
}
