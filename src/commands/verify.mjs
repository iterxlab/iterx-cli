/**
 * [INPUT]: 依赖 bridge/project-verify 的 verifyProject / trialSimulation（桥接 project.verify-report / 工作区 IPC project:verify 与 project:trial-simulation）
 *          与 VERIFY_TIMEOUT_MS、cli-core 的 ProjectSimulationTrialReqSchema、bridge/args、bridge/desktop 的 realPath、project/load 的项目根查找、core/progress、core/output。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx verify <target>`（正式验收）与 `iterx verify simulation --trial [--test-ids <id,...>]`（非回执仿真试跑）。
 * [POS]: commands 的正式阶段验收与仿真试跑入口：正式验收的结论、回执与证据全部由桌面端主进程统一验收服务产生（与桌面 AI verify_iterx_project 同一实现），
 *        结论与退出码只由 cli-core verificationDecision(报告) 给出：passed 0；failed/blocked/partial/unverifiable 等未通过 4；无效 target 2；宿主不可用 3。
 *        `--trial [--test-ids <id,...>]` 经 bridge/workspace.mjs 调 project:trial-simulation 执行非回执试跑，不覆盖正式验收回执、不计入重复失败账本。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { resolve } from 'node:path';
import { parse, usage } from '../bridge/args.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { findProjectRoot } from '../project/load.mjs';
import { progressReporter } from '../core/progress.mjs';
import { fail, EXIT } from '../core/output.mjs';

const VERIFY_TIMEOUT_MS = 21 * 60_000;

export const command = {
  name: 'verify',
  summary: 'Formal stage verification by the IterxAI desktop engine (verify_iterx_project): consistency, compile, simulation, DRC, cost — receipts and evidence come from the desktop app or the headless IterxAI runtime',
  usage: [
    'iterx verify <target> [--require-simulation-change true|false] [--trial] [--test-ids <id,...>] [--project <dir>] [--timeout 20m] [--json]',
    '  target   firmware | simulation | connection | selection | requirements | prototype | board | procurement | pin-consistency | assembly | project (whole-project consistency, same as iterx check)',
    '  --require-simulation-change  simulation: omitted/true = behaviour verification; false = run-only check (result at most partial)',
    '  --trial        simulation only: non-receipt trial run (treatment vs control) via project:trial-simulation; does not overwrite official receipt or trigger repeat-failure lockouts',
    '  --test-ids     simulation --trial only: comma-separated simulationTests IDs to run (1–64 unique IDs)',
    'exit codes: 0 passed / trial completed, 2 bad target or arguments, 3 desktop/runtime not available, 4 not passed (failed / blocked / partial / unverifiable)',
    'routing: formal verify → desktop app online (bridge project.verify-report) or IterxAI runtime (IPC project:verify), writing .iterx/verification/<target>.json; --trial → desktop/runtime workspace IPC (project:trial-simulation), writing no receipt',
  ].join('\n'),
};

function durationFlag(v) {
  if (v === undefined) return VERIFY_TIMEOUT_MS;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(String(v).trim());
  if (!m) return NaN;
  const n = Number(m[1]) * ({ ms: 1, s: 1000, m: 60_000 })[m[2] ?? 'ms'];
  return n > 0 ? Math.floor(n) : NaN;
}

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    project: { type: 'string' },
    'require-simulation-change': { type: 'string' },
    trial: { type: 'boolean' },
    'test-ids': { type: 'string' },
    timeout: { type: 'string' },
  });
  const [target, ...extra] = positionals;
  if (!target) return usage('missing verification target', command.usage);
  if (extra.length) return usage(`unexpected argument "${extra[0]}"`, command.usage);
  const rsc = values['require-simulation-change'];
  if (rsc !== undefined && rsc !== 'true' && rsc !== 'false') return usage(`--require-simulation-change takes true or false (got "${rsc}")`, command.usage);
  const trial = Boolean(values.trial);
  let testIds;
  if (values['test-ids'] !== undefined) {
    const { ProjectSimulationTrialReqSchema } = await import('../generated/cli-core.generated.js');
    const parts = String(values['test-ids']).split(',').map((s) => s.trim());
    const parsedIds = ProjectSimulationTrialReqSchema.shape.testIds.safeParse(parts);
    if (!parsedIds.success || new Set(parsedIds.data).size !== parsedIds.data.length) {
      return usage('--test-ids must be a comma-separated list of 1–64 unique non-empty test IDs', command.usage);
    }
    testIds = parsedIds.data;
  }
  if (testIds && !trial) return usage('--test-ids requires --trial (with target "simulation")', command.usage);
  if (trial && target !== 'simulation') return usage('--trial only applies to target "simulation"', command.usage);
  if (trial && rsc !== undefined) return usage('--require-simulation-change does not apply to --trial', command.usage);
  const timeoutMs = durationFlag(values.timeout);
  if (Number.isNaN(timeoutMs)) return usage('--timeout must be a positive duration (e.g. 20m or 1200000)', command.usage);

  const start = resolve(ctx.cwd, values.project ?? '.');
  const found = await findProjectRoot(start);
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json at or above ${start}`, { fix: 'cd into an IterxAI project or pass --project <dir>', exit: EXIT.USAGE });
  const root = realPath(found);

  const reporter = progressReporter({ io: ctx.io, json: ctx.json, env: ctx.env, onProgress: ctx.onProgress });
  const { verifyProject, trialSimulation } = await import('../bridge/project-verify.mjs');
  if (trial) {
    return trialSimulation(ctx, root, { target, ...(testIds ? { testIds } : {}) }, { timeoutMs, report: reporter });
  }
  const request = { target, ...(rsc !== undefined ? { requireSimulationChange: rsc === 'true' } : {}) };
  return verifyProject(ctx, root, request, {
    timeoutMs,
    report: reporter,
    // 运行时逐项检查进度（ProjectVerifyProgressEventSchema）
    onProgress: (p) => reporter({ phase: 'verify', id: p.check, message: p.phase === 'finished' ? `${p.check} ${p.status ?? 'finished'}` : `${p.check} started`, ...(p.phase === 'finished' ? { done: true } : {}) }),
    // 桥接 ndjson 进度（形状由桌面端决定）
    onBridgeProgress: (p) => reporter({ phase: 'verify', id: target, message: typeof p === 'string' ? p : JSON.stringify(p) }),
  });
}
