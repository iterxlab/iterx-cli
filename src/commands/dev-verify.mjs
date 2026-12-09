/**
 * [INPUT]: 依赖 commands/check、commands/build、commands/sim 与可选 commands/board、commands/assembly，
 *          project/load 的 findProjectRoot、bridge/desktop 的 realPath、core/boards 的 resolveBoard、
 *          toolchain/common 的 parseCmdArgs 与 core/output 的 ok/fail/EXIT。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx dev-verify [path] [--board <id>] [--plan <file>] [--skip-sim] [--with-board] [--with-assembly] [--local] [--json]`，
 *           一站式串联 check → build → sim（及可选 board / assembly 只读摘要检查），输出结构化阶段汇总、耗时与可执行下一步 fix。
 * [POS]: commands 的开发期一站式联检入口；聚合各阶段真实回执并保留源错误码与退出码，不替代正式 `iterx verify <target>` 验收。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseCmdArgs } from '../toolchain/common.mjs';
import { findProjectRoot } from '../project/load.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';

export const command = {
  name: 'dev-verify',
  summary: 'One-shot project verification pipeline: check -> build -> sim (plus optional board/assembly summary checks, or --strict full acceptance chain)',
  usage: 'iterx dev-verify [path] [--board <id>] [--plan <file>] [--skip-sim] [--with-board] [--with-assembly] [--strict] [--local] [--json]',
};

const DEFAULT_RUNNERS = {
  check: async (ctx) => (await import('./check.mjs')).run(ctx),
  build: async (ctx) => (await import('./build.mjs')).run(ctx),
  sim: async (ctx) => (await import('./sim.mjs')).run(ctx),
  board: async (ctx) => (await import('./board.mjs')).run(ctx),
  assembly: async (ctx) => (await import('./assembly.mjs')).run(ctx),
  verify: async (ctx) => (await import('./verify.mjs')).run(ctx),
  deliver: async (ctx) => (await import('./deliver.mjs')).run(ctx),
};

function stageFix(stage, root, { boardId, planArg } = {}) {
  if (stage === 'check') return `iterx check --project "${root}" --json`;
  if (stage === 'build') return `iterx build${boardId ? ` --board ${boardId}` : ''} --local --json`;
  if (stage === 'sim') return `iterx sim run${planArg ? ` --plan "${planArg}"` : ''}${boardId ? ` --board ${boardId}` : ''} --local --json`;
  if (stage === 'board') return `iterx board generate "${root}" --mode plan --json`;
  if (stage === 'assembly') return `iterx verify assembly --project "${root}" --json`;
  if (stage.startsWith('verify:')) return `iterx verify ${stage.slice('verify:'.length)} --project "${root}" --json`;
  if (stage === 'deliver:check') return `iterx deliver check --project "${root}" --json`;
  return `iterx dev-verify "${root}" --json`;
}

function extractAssemblyInterference(data) {
  return (
    data?.interference ??
    data?.inspection?.interference ??
    data?.report?.interference ??
    data?.verification?.interference ??
    null
  );
}

function inspectAssemblyGateFailure(data, root) {
  if (!data || typeof data !== 'object') return null;
  const interference = extractAssemblyInterference(data);
  if (interference && (interference.status === 'failed' || interference.status === 'blocked')) {
    return {
      code: 'ASSEMBLY_INTERFERENCE_FAILED',
      message: `3D assembly interference check ${interference.status}`,
      fix: `iterx verify assembly --project "${root}" --json`,
      details: { interference },
    };
  }
  const verdict = data.verdict ?? data.report?.verdict ?? data.verification?.verdict;
  const readiness = data.installationReadiness?.status ?? data.report?.installationReadiness?.status;
  if (verdict === 'failed' || verdict === 'blocked' || readiness === 'blocked') {
    return {
      code: 'ASSEMBLY_VERIFICATION_FAILED',
      message: `3D assembly check not passed (verdict=${verdict ?? 'unknown'}, installationReadiness=${readiness ?? 'unknown'})`,
      fix: `iterx verify assembly --project "${root}" --json`,
      details: { verdict, installationReadiness: readiness },
    };
  }
  return null;
}

function summarizeStageData(stage, data) {
  if (!data || typeof data !== 'object') return {};
  if (stage === 'check') {
    const verdict = data.verdict ?? data.report?.verdict;
    return {
      ...(verdict ? { verdict } : {}),
      ...(data.via ? { via: data.via } : {}),
    };
  }
  if (stage === 'build') {
    return {
      ...(data.boardId ? { boardId: data.boardId } : {}),
      ...(data.fqbn ? { fqbn: data.fqbn } : {}),
      ...(data.via ? { via: data.via } : {}),
      ...(data.size ? { size: data.size } : {}),
    };
  }
  if (stage === 'sim') {
    const verdict = data.verdict ?? data.scenario?.verdict;
    return {
      ...(data.via ? { via: data.via } : {}),
      ...(verdict ? { verdict } : {}),
      ...(data.run?.engine ? { engine: data.run.engine } : {}),
      ...(data.judged !== undefined ? { judged: data.judged } : {}),
    };
  }
  if (stage === 'board') {
    return {
      ...(data.mode ? { mode: data.mode } : {}),
      ...(data.boardStatus ? { boardStatus: data.boardStatus } : {}),
      ...(data.traceCount !== undefined ? { traceCount: data.traceCount } : {}),
      ...(data.jlcReady !== undefined ? { jlcReady: data.jlcReady } : {}),
      ...(data.routing ? { routing: data.routing } : {}),
      ...(data.blockingIssues?.length ? { blockingIssues: data.blockingIssues.length } : {}),
    };
  }
  if (stage === 'assembly') {
    const interference = extractAssemblyInterference(data);
    return {
      ...(data.host ? { host: data.host } : {}),
      ...(data.version !== undefined ? { version: data.version } : {}),
      ...(interference?.status ? { interferenceStatus: interference.status } : {}),
    };
  }
  if (stage.startsWith('verify:')) {
    const verdict = data.verdict ?? data.report?.verdict;
    return {
      ...(verdict ? { verdict } : {}),
      ...(data.via ? { via: data.via } : {}),
    };
  }
  if (stage === 'deliver:check') {
    return {
      ...(data.via ? { via: data.via } : {}),
      ...(data.mode ? { mode: data.mode } : {}),
      ...(data.ready !== undefined ? { ready: data.ready } : {}),
      ...(data.verdict ? { verdict: data.verdict } : {}),
    };
  }
  return {};
}

function formatText(data) {
  const modeTag = data.strict ? ' [strict]' : data.judged === false ? ' [UNJUDGED free-run]' : '';
  const lines = [`dev-verify${modeTag}: ${data.summary.passed}/${data.summary.total} stage(s) passed (${data.summary.durationMs}ms) [${data.root}]`];
  for (const s of data.stages) {
    const judgedTag = s.judged === false ? ' [unjudged]' : '';
    lines.push(`  ${s.ok ? 'PASS' : s.skipped ? 'SKIP' : 'FAIL'}  ${s.stage.padEnd(22)} ${s.durationMs}ms${s.verdict ? `  (${s.verdict})` : ''}${judgedTag}${s.reason ? `  — ${s.reason}` : ''}`);
  }
  if (data.next?.length) lines.push(`next: ${data.next[0]}`);
  return lines.join('\n');
}

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, {
    board: { type: 'string' },
    plan: { type: 'string' },
    'skip-sim': { type: 'boolean' },
    'with-board': { type: 'boolean' },
    'with-assembly': { type: 'boolean' },
    strict: { type: 'boolean' },
    local: { type: 'boolean' },
  }, command);
  if (a.error) return a.error;

  const { values, positionals } = a;
  if (positionals.length > 1) {
    return fail('USAGE', `unexpected argument: ${positionals[1]}`, { fix: command.usage, exit: EXIT.USAGE });
  }
  if (values['skip-sim'] && values.plan) {
    return fail('USAGE', '--skip-sim and --plan are mutually exclusive', {
      fix: 'iterx dev-verify [path] [--plan <file>] [--json]  # omit --skip-sim or --plan',
      exit: EXIT.USAGE,
    });
  }
  if (values.strict && values['skip-sim']) {
    return fail('USAGE', '--strict requires full formal verification and cannot be combined with --skip-sim', {
      fix: 'iterx dev-verify [path] --strict [--json]',
      exit: EXIT.USAGE,
    });
  }

  let board = null;
  if (values.board) {
    board = (await import('../core/boards.mjs')).resolveBoard(values.board);
    if (!board) {
      return fail('BOARD_UNSUPPORTED', `unknown --board "${values.board}"`, {
        fix: 'iterx rules firmware --json  # check supported board ids, then rerun iterx dev-verify',
        exit: EXIT.USAGE,
      });
    }
  }

  const startDir = resolve(ctx.cwd, positionals[0] ?? '.');
  const found = await findProjectRoot(startDir);
  if (!found) {
    return fail('PROJECT_NOT_FOUND', `no iterx.json in ${startDir} or its parents`, {
      fix: 'iterx create <dir> --board arduino-uno --json  # or cd into an IterxAI project',
      exit: EXIT.USAGE,
    });
  }
  const root = realPath(found);

  if (values.plan && !existsSync(resolve(root, values.plan))) {
    return fail('FILE_NOT_FOUND', `simulation plan not found: ${values.plan}`, {
      fix: `iterx dev-verify "${root}" --skip-sim --json  # or pass an existing --plan <file>`,
      exit: EXIT.USAGE,
    });
  }

  const runners = { ...DEFAULT_RUNNERS, ...(ctx.runners || {}) };
  const startedAll = Date.now();
  const stages = [];
  const warnings = [];
  const next = [];

  const runStage = async (stage, argv, { runnerKey = stage, postCheck = null, enrich = null } = {}) => {
    const t0 = Date.now();
    let res;
    try {
      res = await runners[runnerKey]({
        ...ctx,
        cwd: root,
        argv,
        json: true,
        flags: { ...(ctx.flags || {}), json: true, cwd: root },
      });
    } catch (e) {
      res = e?.envelope ?? fail('INTERNAL', e?.message ?? String(e), {
        fix: stageFix(stage, root, { boardId: board?.id, planArg: values.plan }),
        exit: EXIT.ERROR,
      });
    }
    const durationMs = Date.now() - t0;
    for (const w of res?.warnings ?? []) {
      warnings.push(typeof w === 'object' && w ? { stage, ...w } : { stage, message: String(w) });
    }
    if (res?.ok && typeof postCheck === 'function') {
      const gateErr = postCheck(res);
      if (gateErr) res = gateErr;
    }
    if (!res?.ok) {
      const err = res?.error ?? { code: 'INTERNAL', message: `${stage} failed` };
      const fix = err.fix || stageFix(stage, root, { boardId: board?.id, planArg: values.plan });
      stages.push({
        stage,
        ok: false,
        status: res?.status ?? 'error',
        durationMs,
        error: { code: err.code, message: err.message, fix },
      });
      const summary = {
        total: stages.length,
        passed: stages.filter((s) => s.ok).length,
        failed: 1,
        skipped: stages.filter((s) => s.skipped).length,
        durationMs: Date.now() - startedAll,
      };
      const out = fail(err.code || 'INTERNAL', `dev-verify failed at ${stage}: ${err.message}`, {
        fix,
        details: {
          failedStage: stage,
          root,
          ...(err.details ? { stageDetails: err.details } : {}),
          stages,
          summary,
        },
        data: { root, ...(values.strict ? { strict: true } : {}), failedStage: stage, stages, summary },
        exit: res?.exitCode ?? EXIT.ERROR,
      });
      out.warnings = warnings;
      return out;
    }
    const baseStage = {
      stage,
      ok: true,
      status: res.status ?? 'ok',
      durationMs,
      ...summarizeStageData(stage, res.data),
    };
    stages.push(typeof enrich === 'function' ? enrich(baseStage, res) : baseStage);
    return null;
  };

  // --strict 全量正式验收串联：project → firmware → pin-consistency → simulation → board → assembly → deliver check
  if (values.strict) {
    const hasAssembly = existsSync(join(root, 'design', 'structure', 'assembly.json')) || Boolean(values['with-assembly']);
    const verifyTargets = ['project', 'firmware', 'pin-consistency', 'simulation', 'board'];
    const requirePassedVerdict = (target) => (res) => {
      const verdict = res.data?.verdict ?? res.data?.report?.verdict;
      if (verdict && verdict !== 'passed') {
        return fail('VERIFY_NOT_PASSED', `${target} verification verdict is "${verdict}" (must be "passed")`, {
          fix: `iterx verify ${target} --project "${root}" --json`,
          details: { target, verdict },
          exit: EXIT.CHECK,
        });
      }
      return null;
    };
    for (const target of verifyTargets) {
      const err = await runStage(`verify:${target}`, [target, '--project', root, '--json'], {
        runnerKey: 'verify',
        postCheck: requirePassedVerdict(target),
      });
      if (err) return err;
    }
    if (hasAssembly) {
      const err = await runStage('verify:assembly', ['assembly', '--project', root, '--json'], {
        runnerKey: 'verify',
        postCheck: (res) => requirePassedVerdict('assembly')(res) ?? (() => {
          const asmFail = inspectAssemblyGateFailure(res.data, root);
          return asmFail ? fail(asmFail.code, asmFail.message, { fix: asmFail.fix, details: asmFail.details, exit: EXIT.CHECK }) : null;
        })(),
      });
      if (err) return err;
    } else {
      stages.push({ stage: 'verify:assembly', ok: true, skipped: true, status: 'skipped', durationMs: 0, reason: 'no design/structure/assembly.json' });
    }
    const deliverErr = await runStage('deliver:check', ['check', '--project', root, '--json'], {
      runnerKey: 'deliver',
      postCheck: (res) => {
        if (res.data?.ready !== true || res.data?.offlineOnly === true || res.data?.finalDeliveryAuthorized === false) {
          return fail('DELIVERY_GATE_BLOCKED', 'strict verification requires online authoritative `iterx deliver check` ready=true', {
            fix: `iterx deliver check --project "${root}" --json`,
            details: { ready: Boolean(res.data?.ready), offlineOnly: Boolean(res.data?.offlineOnly) },
            exit: EXIT.CHECK,
          });
        }
        return null;
      },
    });
    if (deliverErr) return deliverErr;

    const summary = {
      total: stages.length,
      passed: stages.filter((s) => s.ok && !s.skipped).length,
      failed: 0,
      skipped: stages.filter((s) => s.skipped).length,
      durationMs: Date.now() - startedAll,
    };
    const data = { root, strict: true, judged: true, ...(board ? { boardId: board.id } : {}), stages, summary, next };
    if (!ctx.json) data.text = formatText(data);
    return ok(data, warnings);
  }

  // 1. check
  const checkErr = await runStage('check', ['--project', root, '--json']);
  if (checkErr) return checkErr;

  // 2. build
  const buildArgv = [
    ...(board ? ['--board', board.id] : []),
    ...(values.local ? ['--local'] : []),
    '--json',
  ];
  const buildErr = await runStage('build', buildArgv);
  if (buildErr) return buildErr;

  // 3. sim
  let unjudgedFreeRun = false;
  if (values['skip-sim']) {
    stages.push({ stage: 'sim', ok: true, skipped: true, status: 'skipped', durationMs: 0, reason: '--skip-sim' });
  } else {
    const defaultPlan = existsSync(join(root, 'sim', 'smoke.plan.json')) ? 'sim/smoke.plan.json' : null;
    const planArg = values.plan || defaultPlan;
    unjudgedFreeRun = !planArg;
    const simArgv = [
      'run',
      ...(planArg ? ['--plan', planArg] : ['--duration', '2s']),
      ...(board ? ['--board', board.id] : []),
      ...(values.local ? ['--local'] : []),
      '--json',
    ];
    const simErr = await runStage('sim', simArgv, {
      enrich: (entry) => {
        if (!unjudgedFreeRun) return entry;
        warnings.push({
          stage: 'sim',
          code: 'SIM_FREE_RUN_UNJUDGED',
          message: 'simulation ran as a 2s free run without a scenario plan (judged: false); this does NOT prove functional acceptance',
          fix: `iterx verify simulation --project "${root}" --json  # or pass --plan <file>`,
        });
        return { ...entry, judged: false, verdict: 'unjudged', status: 'warn' };
      },
    });
    if (simErr) return simErr;
  }

  // 4. optional board summary check (read-only plan mode)
  if (values['with-board']) {
    const boardErr = await runStage('board', ['generate', root, '--mode', 'plan', '--json']);
    if (boardErr) return boardErr;
  }

  // 5. optional assembly summary check (must check interference & readiness, not just exit code)
  if (values['with-assembly']) {
    const asmErr = await runStage('assembly', ['inspect', root, '--json'], {
      postCheck: (res) => {
        const asmFail = inspectAssemblyGateFailure(res.data, root);
        return asmFail ? fail(asmFail.code, asmFail.message, { fix: asmFail.fix, details: asmFail.details, exit: EXIT.CHECK }) : null;
      },
    });
    if (asmErr) return asmErr;
  }

  next.push(`iterx verify firmware --project "${root}" --json`);
  if (!values['skip-sim']) next.push(`iterx verify simulation --project "${root}" --json`);

  const summary = {
    total: stages.length,
    passed: stages.filter((s) => s.ok && !s.skipped).length,
    failed: 0,
    skipped: stages.filter((s) => s.skipped).length,
    durationMs: Date.now() - startedAll,
  };
  const data = {
    root,
    ...(board ? { boardId: board.id } : {}),
    ...(unjudgedFreeRun ? { judged: false } : {}),
    stages,
    summary,
    next,
  };
  if (!ctx.json) data.text = formatText(data);
  return ok(data, warnings);
}
