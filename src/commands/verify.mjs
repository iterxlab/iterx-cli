/**
 * [INPUT]: 依赖 bridge/project-verify 的 verifyProject / trialSimulation（桥接 project.verify-report / 工作区 IPC project:verify 与 project:trial-simulation）、
 *          commands/render 与 commands/deliver（用于 `verify all` 串联多模态视觉出图与最终交付检查）、
 *          cli-core 的 ProjectSimulationTrialReqSchema、bridge/args、bridge/desktop 的 realPath、project/load 的项目根查找、core/progress、core/output。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx verify <target>`（正式阶段验收）、`iterx verify all [--render-visuals true|false]`（全链路正式验收串联 + 视觉出图 + deliver check）与 `iterx verify simulation --trial [--test-ids <id,...>]`（非回执仿真试跑）。
 * [POS]: commands 的正式阶段验收、全链路验收与仿真试跑入口：正式验收的结论、回执与证据全部由桌面端主进程统一验收服务产生（与桌面 AI verify_iterx_project 同一实现），
 *        `verify all` 自动探测并串联 requirements → selection → connection → project → firmware → pin-consistency → simulation → board（若有）→ assembly（若有）→ procurement → render all-verify → deliver check，汇总 stages[] / visualManifest / blockers[]，任一环节未通过必返非零（3/4）。
 *        结论与退出码只由 cli-core verificationDecision(报告) 给出：passed 0；failed/blocked/partial/unverifiable 等未通过 4；无效 target 2；宿主不可用 3。
 *        `--trial [--test-ids <id,...>]` 经 bridge/workspace.mjs 调 project:trial-simulation 执行非回执试跑，不覆盖正式验收回执、不计入重复失败账本。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse, usage } from '../bridge/args.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { findProjectRoot } from '../project/load.mjs';
import { progressReporter } from '../core/progress.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';

const VERIFY_TIMEOUT_MS = 21 * 60_000;

export const command = {
  name: 'verify',
  summary: 'Formal stage verification (or full-chain `verify all` + visual pack + delivery gate) by the IterxAI desktop engine (verify_iterx_project): consistency, compile, simulation, DRC, assembly, visuals, delivery',
  usage: [
    'iterx verify <target> [--require-simulation-change true|false] [--trial] [--test-ids <id,...>] [--render-visuals true|false] [--project <dir>] [--timeout 20m] [--json]',
    '  target   all (requirements -> selection -> connection -> project -> firmware -> pin-consistency -> simulation -> board -> assembly -> procurement -> render all-verify -> deliver check) | firmware | simulation | connection | selection | requirements | prototype | board | procurement | pin-consistency | assembly | project (whole-project consistency, same as iterx check)',
    '  --require-simulation-change  simulation: omitted/true = behaviour verification; false = run-only check (result at most partial)',
    '  --trial           simulation only: non-receipt trial run (treatment vs control) via project:trial-simulation; does not overwrite official receipt or trigger repeat-failure lockouts',
    '  --test-ids        simulation --trial only: comma-separated simulationTests IDs to run (1–64 unique IDs)',
    '  --render-visuals  all only: true (default) runs `iterx render --view all-verify` before `deliver check`; false skips visual rendering',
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

function summarizeVerifyAllText(data) {
  const lines = [
    `verify all: ${data.summary.passed}/${data.summary.total} stage(s) passed, ${data.summary.failed} failed, ${data.summary.skipped} skipped (${data.summary.durationMs}ms) [${data.root}]`,
  ];
  for (const s of data.stages) {
    const tag = s.skipped ? 'SKIP' : s.ok ? 'PASS' : 'FAIL';
    lines.push(`  ${tag}  ${s.stage.padEnd(18)} ${s.durationMs}ms${s.verdict ? ` (${s.verdict})` : ''}${s.reason ? ` — ${s.reason}` : ''}`);
  }
  if (data.visualManifest?.manifestRelativePath) {
    lines.push(`visual manifest: ${data.visualManifest.manifestRelativePath} (${data.visualManifest.files?.length ?? 0} file(s))`);
  }
  if (data.blockers?.length) {
    lines.push(`blockers (${data.blockers.length}):`);
    for (const b of data.blockers) {
      lines.push(`  - [${b.stage}] ${b.code}: ${b.message}`);
    }
  }
  return lines.join('\n');
}

function detectAssemblyBlocker(data) {
  if (!data || typeof data !== 'object') return null;
  const interference = data.interference ?? data.report?.interference ?? data.verification?.interference ?? null;
  if (interference && (interference.status === 'failed' || interference.status === 'blocked')) {
    return {
      code: 'ASSEMBLY_INTERFERENCE_FAILED',
      message: `3D assembly interference check ${interference.status}`,
    };
  }
  const readiness = data.installationReadiness?.status ?? data.report?.installationReadiness?.status;
  if (readiness === 'blocked') {
    return {
      code: 'ASSEMBLY_VERIFICATION_FAILED',
      message: `3D assembly installationReadiness is blocked`,
    };
  }
  return null;
}

async function runVerifyAll(ctx, root, { timeoutMs, renderVisuals, reporter }) {
  const startedAll = Date.now();
  const injected = ctx.verifyAllRunners || {};
  const runSingleVerify = injected.verifyProject ?? (async (target) => {
    const { verifyProject } = await import('../bridge/project-verify.mjs');
    return verifyProject(ctx, root, { target }, {
      timeoutMs,
      report: reporter,
      onProgress: (p) => reporter({ phase: 'verify', id: `${target}:${p.check}`, message: p.phase === 'finished' ? `${p.check} ${p.status ?? 'finished'}` : `${p.check} started`, ...(p.phase === 'finished' ? { done: true } : {}) }),
      onBridgeProgress: (p) => reporter({ phase: 'verify', id: target, message: typeof p === 'string' ? p : JSON.stringify(p) }),
    });
  });
  const runRenderAll = injected.render ?? (async () => {
    const { run: renderRun } = await import('./render.mjs');
    return renderRun({
      ...ctx,
      cwd: root,
      argv: ['--view', 'all-verify', '--project', root, '--json'],
      json: true,
      flags: { ...(ctx.flags || {}), json: true, cwd: root },
    });
  });
  const runDeliverCheck = injected.deliver ?? (async () => {
    const { run: deliverRun } = await import('./deliver.mjs');
    return deliverRun({
      ...ctx,
      cwd: root,
      argv: ['check', '--project', root, '--json'],
      json: true,
      flags: { ...(ctx.flags || {}), json: true, cwd: root },
    });
  });

  const hasBoard = existsSync(join(root, 'board', 'board.json'));
  const hasAssembly = existsSync(join(root, 'design', 'structure', 'assembly.json'));

  const stages = [];
  const blockers = [];
  const warnings = [];
  let visualManifest = null;
  let envBlocked = false;
  let firstEnvError = null;

  const verifyPlan = [
    { target: 'requirements', present: true },
    { target: 'selection', present: true },
    { target: 'connection', present: true },
    { target: 'project', present: true },
    { target: 'firmware', present: true },
    { target: 'pin-consistency', present: true },
    { target: 'simulation', present: true },
    { target: 'board', present: hasBoard, absentReason: 'no board/board.json' },
    { target: 'assembly', present: hasAssembly, absentReason: 'no design/structure/assembly.json' },
    { target: 'procurement', present: true },
  ];

  const appendWarnings = (stage, list) => {
    for (const w of list ?? []) {
      warnings.push(typeof w === 'object' && w ? { stage, ...w } : { stage, message: String(w) });
    }
  };

  for (const item of verifyPlan) {
    const stageName = `verify:${item.target}`;
    if (!item.present) {
      stages.push({
        stage: stageName,
        target: item.target,
        ok: true,
        skipped: true,
        status: 'skipped',
        durationMs: 0,
        reason: item.absentReason,
      });
      continue;
    }
    if (envBlocked) {
      stages.push({
        stage: stageName,
        target: item.target,
        ok: false,
        skipped: true,
        status: 'skipped',
        durationMs: 0,
        reason: `skipped after host environment error (${firstEnvError?.code ?? 'RUNTIME_UNAVAILABLE'})`,
      });
      continue;
    }

    const t0 = Date.now();
    let res;
    try {
      res = await runSingleVerify(item.target);
    } catch (e) {
      res = e?.envelope ?? fail('INTERNAL', e?.message ?? String(e), {
        fix: `iterx verify ${item.target} --project "${root}" --json`,
        exit: EXIT.ERROR,
      });
    }
    const durationMs = Date.now() - t0;
    appendWarnings(stageName, res?.warnings);

    let failed = !res?.ok;
    let errCode = res?.error?.code ?? null;
    let errMessage = res?.error?.message ?? null;
    let errFix = res?.error?.fix ?? `iterx verify ${item.target} --project "${root}" --json`;
    let exitCode = res?.exitCode ?? (failed ? EXIT.CHECK : EXIT.OK);
    const verdict = res?.data?.verdict ?? res?.data?.report?.verdict ?? null;

    if (!failed && verdict && verdict !== 'passed') {
      failed = true;
      errCode = 'VERIFY_NOT_PASSED';
      errMessage = `${item.target} verification verdict is "${verdict}" (must be "passed")`;
      exitCode = EXIT.CHECK;
    }
    if (!failed && item.target === 'assembly') {
      const asmBlocker = detectAssemblyBlocker(res?.data);
      if (asmBlocker) {
        failed = true;
        errCode = asmBlocker.code;
        errMessage = asmBlocker.message;
        exitCode = EXIT.CHECK;
      }
    }

    if (failed) {
      if (exitCode === EXIT.ENV) {
        envBlocked = true;
        if (!firstEnvError) firstEnvError = { stage: stageName, code: errCode || 'RUNTIME_UNAVAILABLE', message: errMessage || `${stageName} unavailable`, fix: errFix };
      }
      stages.push({
        stage: stageName,
        target: item.target,
        ok: false,
        status: res?.status ?? 'error',
        durationMs,
        ...(verdict ? { verdict } : {}),
        ...(res?.data?.via ? { via: res.data.via } : {}),
        exitCode,
        error: { code: errCode || 'PROJECT_VERIFICATION_FAILED', message: errMessage || `${item.target} verification failed`, fix: errFix },
      });
      blockers.push({
        stage: stageName,
        code: errCode || 'PROJECT_VERIFICATION_FAILED',
        message: errMessage || `${item.target} verification failed`,
        fix: errFix,
        exitCode,
      });
    } else {
      stages.push({
        stage: stageName,
        target: item.target,
        ok: true,
        status: res?.status ?? 'ok',
        durationMs,
        verdict: verdict ?? 'passed',
        ...(res?.data?.via ? { via: res.data.via } : {}),
      });
    }
  }

  // Render deterministic verification visual pack (always runs locally unless --render-visuals false)
  if (renderVisuals) {
    const t0 = Date.now();
    let res;
    try {
      res = await runRenderAll();
    } catch (e) {
      res = e?.envelope ?? fail('INTERNAL', e?.message ?? String(e), {
        fix: `iterx render --view all-verify --project "${root}" --json`,
        exit: EXIT.ERROR,
      });
    }
    const durationMs = Date.now() - t0;
    appendWarnings('render:all-verify', res?.warnings);
    if (!res?.ok) {
      const exitCode = res?.exitCode ?? EXIT.ERROR;
      const errCode = res?.error?.code ?? 'INTERNAL';
      const errMessage = res?.error?.message ?? 'render all-verify failed';
      const errFix = res?.error?.fix ?? `iterx render --view all-verify --project "${root}" --json`;
      if (exitCode === EXIT.ENV) {
        envBlocked = true;
        if (!firstEnvError) firstEnvError = { stage: 'render:all-verify', code: errCode, message: errMessage, fix: errFix };
      }
      stages.push({
        stage: 'render:all-verify',
        ok: false,
        status: res?.status ?? 'error',
        durationMs,
        exitCode,
        error: { code: errCode, message: errMessage, fix: errFix },
      });
      blockers.push({ stage: 'render:all-verify', code: errCode, message: errMessage, fix: errFix, exitCode });
    } else {
      visualManifest = {
        outDir: res.data?.outDir ?? 'exports/verify',
        manifestPath: res.data?.manifestPath ?? join(root, 'exports/verify/visual-manifest.json'),
        manifestRelativePath: res.data?.manifestRelativePath ?? 'exports/verify/visual-manifest.json',
        generatedAt: res.data?.generatedAt ?? null,
        files: res.data?.files ?? [],
        skipped: res.data?.skipped ?? [],
      };
      stages.push({
        stage: 'render:all-verify',
        ok: true,
        status: res.status ?? 'ok',
        durationMs,
        fileCount: visualManifest.files.length,
        skippedCount: visualManifest.skipped.length,
        manifestRelativePath: visualManifest.manifestRelativePath,
      });
    }
  } else {
    stages.push({
      stage: 'render:all-verify',
      ok: true,
      skipped: true,
      status: 'skipped',
      durationMs: 0,
      reason: '--render-visuals false',
    });
  }

  // Final authoritative online `deliver check`
  if (envBlocked) {
    stages.push({
      stage: 'deliver:check',
      ok: false,
      skipped: true,
      status: 'skipped',
      durationMs: 0,
      reason: `skipped after host environment error (${firstEnvError?.code ?? 'RUNTIME_UNAVAILABLE'})`,
    });
  } else {
    const t0 = Date.now();
    let res;
    try {
      res = await runDeliverCheck();
    } catch (e) {
      res = e?.envelope ?? fail('INTERNAL', e?.message ?? String(e), {
        fix: `iterx deliver check --project "${root}" --json`,
        exit: EXIT.ERROR,
      });
    }
    const durationMs = Date.now() - t0;
    appendWarnings('deliver:check', res?.warnings);

    const authoritativeReady = Boolean(
      res?.ok &&
      res?.data?.ready === true &&
      res?.data?.offlineOnly !== true &&
      res?.data?.finalDeliveryAuthorized !== false,
    );
    if (!authoritativeReady) {
      const exitCode = res?.ok ? EXIT.CHECK : (res?.exitCode ?? EXIT.CHECK);
      const errCode = res?.ok
        ? 'DELIVERY_GATE_BLOCKED'
        : (res?.error?.code ?? 'DELIVERY_GATE_BLOCKED');
      const errMessage = res?.ok
        ? 'verify all requires authoritative online `iterx deliver check` ready=true'
        : (res?.error?.message ?? 'delivery gate blocked');
      const errFix = res?.error?.fix ?? `iterx deliver check --project "${root}" --json`;
      if (exitCode === EXIT.ENV) {
        envBlocked = true;
        if (!firstEnvError) firstEnvError = { stage: 'deliver:check', code: errCode, message: errMessage, fix: errFix };
      }
      stages.push({
        stage: 'deliver:check',
        ok: false,
        status: res?.status ?? 'error',
        durationMs,
        ready: Boolean(res?.data?.ready),
        ...(res?.data?.offlineOnly ? { offlineOnly: true } : {}),
        exitCode,
        error: { code: errCode, message: errMessage, fix: errFix },
      });
      blockers.push({ stage: 'deliver:check', code: errCode, message: errMessage, fix: errFix, exitCode });
    } else {
      stages.push({
        stage: 'deliver:check',
        ok: true,
        status: res.status ?? 'ok',
        durationMs,
        ready: true,
        ...(res.data?.via ? { via: res.data.via } : {}),
        ...(res.data?.verdict ? { verdict: res.data.verdict } : {}),
      });
    }
  }

  const summary = {
    total: stages.length,
    passed: stages.filter((s) => s.ok && !s.skipped).length,
    failed: stages.filter((s) => !s.ok && !s.skipped).length,
    skipped: stages.filter((s) => s.skipped).length,
    durationMs: Date.now() - startedAll,
  };

  const payload = {
    target: 'all',
    root,
    passed: blockers.length === 0,
    stages,
    visualManifest,
    blockers,
    summary,
  };
  if (!ctx.json) payload.text = summarizeVerifyAllText(payload);

  if (blockers.length > 0) {
    const code = envBlocked ? 'VERIFY_ALL_ENV_BLOCKED' : 'VERIFY_ALL_BLOCKED';
    const exitCode = envBlocked ? EXIT.ENV : EXIT.CHECK;
    const primary = envBlocked ? firstEnvError : blockers[0];
    const out = fail(
      code,
      `verify all blocked (${blockers.length} blocker(s); first: [${primary.stage}] ${primary.code}: ${primary.message})`,
      {
        fix: primary.fix || `iterx verify all --project "${root}" --json`,
        details: {
          blockerCount: blockers.length,
          blockers,
          summary,
        },
        data: payload,
        exit: exitCode,
      },
    );
    out.warnings = warnings;
    return out;
  }

  return ok(payload, warnings);
}

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    project: { type: 'string' },
    'require-simulation-change': { type: 'string' },
    trial: { type: 'boolean' },
    'test-ids': { type: 'string' },
    'render-visuals': { type: 'string' },
    timeout: { type: 'string' },
  });
  const [target, ...extra] = positionals;
  if (!target) return usage('missing verification target', command.usage);
  if (extra.length) return usage(`unexpected argument "${extra[0]}"`, command.usage);
  const rsc = values['require-simulation-change'];
  if (rsc !== undefined && rsc !== 'true' && rsc !== 'false') return usage(`--require-simulation-change takes true or false (got "${rsc}")`, command.usage);
  const rv = values['render-visuals'];
  if (rv !== undefined && rv !== 'true' && rv !== 'false') return usage(`--render-visuals takes true or false (got "${rv}")`, command.usage);
  if (rv !== undefined && target !== 'all') return usage('--render-visuals only applies to target "all"', command.usage);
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
  if (target === 'all' && rsc !== undefined) return usage('--require-simulation-change does not apply to target "all"', command.usage);
  const timeoutMs = durationFlag(values.timeout);
  if (Number.isNaN(timeoutMs)) return usage('--timeout must be a positive duration (e.g. 20m or 1200000)', command.usage);

  const start = resolve(ctx.cwd, values.project ?? '.');
  const found = await findProjectRoot(start);
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json at or above ${start}`, { fix: 'cd into an IterxAI project or pass --project <dir>', exit: EXIT.USAGE });
  const root = realPath(found);

  const reporter = progressReporter({ io: ctx.io, json: ctx.json, env: ctx.env, onProgress: ctx.onProgress });
  if (target === 'all') {
    return runVerifyAll(ctx, root, { timeoutMs, renderVisuals: rv !== 'false', reporter });
  }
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
