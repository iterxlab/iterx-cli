/**
 * [INPUT]: 依赖 cli-core 生成包（assembleRuntimeNetlist、prepareIterbProjectRun（项目 → 一次运行输入，与桌面运行服务同一入口）、场景执行编排 runIterbScenario、
 *          controlledClockUnsupportedReason、iterbPowerStimuli、iterbOutputRefs、projectIterbRef、iterbRefLevel、firmwareFingerprint、
 *          iterbBootFailureReason、iterbFirmwareFaultFact、iterbNetworkFacts、iterbUnmodeledDevices、iterbRejectedDevices、
 *          ITERB_OUTPUT_DEVICE_TYPES、ITERB_STOPPED_BY_FAULT、SIM_SCENARIO_REJECTION、
 *          SimScenarioPlanSchema/SimScenarioExecutionPlanSchema、SimCapabilitiesSchema、FunctionalDesignConstraintsSchema、
 *          scenarioPlanJudges、simRhythmSpecText、betweenRequirementQuoteIssues 与项目需求路径，
 *          SIMULATION_VERIFICATION_SEED），
 *          toolchain/iterb 的 prepareSimulation/simulate/simCapabilities、toolchain/libraries 的依赖闸门、toolchain/project 的 sketch 暂存、
 *          project/catalog-snapshots 的采用快照读取、project/authored-files 的工程文件读法、./engine-fit 的引擎能力对齐、./scenario 与 ./legacy-scenario 的旧场景转换。
 * [OUTPUT]: runSimulation({env, root, board, deviceBuild?, plan|legacy|durationMs, signal, onEvent}) → 信封：data = SimScenarioResult 为核心的运行回执
 *           （纯 observe 计划以 scenarioPlanJudges 识别，标 judged:false 与提示；自由运行没有判据，verdict 为 not_judged）；
 *           prepareSimulationArtifact({env, root, board, deviceBuild?, signal, onEvent})（供 build --with-sim 同进程复用 deviceBuild 预准备仿真产物）；
 *           loadRuntimeNetlist（shared assembleRuntimeNetlist 注入本机读取与采用快照）/ prepareProjectRun（运行网表 + 仿真网络 → shared prepareIterbProjectRun）/
 *           loadPlanFile / validatePlan /
 *           scenarioText（场景结果人读摘要：结论、步数、断言通过数、失败断言（含 runs/changes 节奏断言经 simRhythmSpecText 格式化）、串口末行；本地回执与 commands/sim 的桌面回执共用）。
 *           装到的 iterb 仿不了的器件先摘下（warnings DEVICE_CAPABILITY_MISSING、data.unverifiable），其余电路照常运行，对摘下器件的断言/输入在运行前被拒。
 * [POS]: sim 的唯一执行路径（CLI 不再经桌面端 sim.run 中转）：读项目 → 运行网表 → iterb 电路 → 受控时钟引擎走 shared runIterbScenario
 *        （与桌面 simulation-runtime/iterb-scenario-runner 同一份编排：初始供电、电源/EEPROM 步能力校验、虚拟热点对齐重跑、结果翻译）；
 *        复用固定暂存目录 .iterx/stage/main 与 .iterx/device-build.json（或同进程传入的 deviceBuild）实现零重编采用，并保留 .iterx/sim/build 增量缓存；
 *        墙钟引擎（如经典 ESP32 QEMU，clock.controlled=false）对带判据的 --plan / --scenario 在编译前前置拦截，对无判据自由运行（mode='free'）
 *        直接施加初始供电执行冒烟仿真并投影串口、boot.setup、屏幕文本与外设输出（CLI-052）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  BoardNetlistSchema,
  FunctionalDesignConstraintsSchema,
  ITERB_OUTPUT_DEVICE_TYPES,
  ITERB_STOPPED_BY_FAULT,
  REQUIREMENT_FEATURES_SOURCE_PATH,
  SIMULATION_VERIFICATION_SEED,
  SIM_SCENARIO_REJECTION,
  SimCapabilitiesSchema,
  SimScenarioExecutionPlanSchema,
  SimScenarioPlanSchema,
  assembleRuntimeNetlist,
  betweenRequirementQuoteIssues,
  controlledClockUnsupportedReason,
  firmwareFingerprint,
  iterbBootFailureReason,
  iterbFirmwareFaultFact,
  iterbNetworkFacts,
  iterbOutputRefs,
  iterbPowerStimuli,
  iterbRefLevel,
  iterbRejectedDevices,
  iterbUnmodeledDevices,
  prepareIterbProjectRun,
  projectIterbRef,
  runIterbScenario,
  scenarioPlanJudges,
  simRhythmSpecText,
} from '../generated/cli-core.generated.js';
import { ok, fail, EXIT } from '../core/output.mjs';
import { prepareSimulation, simulate, simCapabilities, simDevices, iterbEnvelope, IterError } from '../toolchain/iterb.mjs';
import { projectFirmware, resolveProjectDependencies, dependencyFailure } from '../toolchain/libraries.mjs';
import { stageSketch, readDeviceBuild } from '../toolchain/project.mjs';
import { projectLockedFailure } from '../project/load.mjs';
import { withMigratedProject, withMigrationWarnings } from '../project/migrate.mjs';
import { problemsText, readAuthored, unknownFieldWarnings } from '../project/authored-files.mjs';
import { projectCatalogReader } from '../project/catalog-snapshots.mjs';
import { fitCircuitToEngine } from './engine-fit.mjs';
import { loadScenarioFile } from './scenario.mjs';
import { legacyScenarioToPlan } from './legacy-scenario.mjs';

/** 仿真构建目录：项目内 .iterx/（脚手架 .gitignore 已含），与 build/ 的烧录产物分开，跨次运行复用 iterb 的增量构建。 */
export const SIM_BUILD_DIR = '.iterx/sim/build';
const DEFAULT_FREE_RUN_MS = 5000;
/** 墙钟引擎（如经典 ESP32 QEMU）上电后需先跑 ROM 与 ESP-IDF 二级引导（实测 boot.setupAt ≈ 1024 ms），预留引导窗口让 durationMs 真正留给固件 setup()/loop()。 */
const WALL_CLOCK_BOOT_ALLOWANCE_MS = 1200;

/* ------------------------------------------------------------------ *
 *  场景计划
 * ------------------------------------------------------------------ */
/** 最小可运行计划（报 SCENARIO_INVALID 时随 fix 给出）：主控断言只有 pins.<引脚> 与 serial.text；serial_expect 是计划顶层数组 {text,count}，不在 step 里。 */
const MINIMAL_PLAN = '{"steps":[{"action":"wait","duration_ms":3000,"expect":[{"ref":"U1","path":"serial.text","contains":"ready"}]}],"serial_expect":[{"text":"ready","count":1}]}  (controller U1: only pins.<PIN> equals true/false with ever:true, or serial.text contains; devices: their own paths such as D1.display_on, see iterx sim devices --type <name>)';
const planIssues = (error) => error.issues.map((i) => `${i.path.join('.') || 'plan'}: ${i.message}`);

/** 模型/agent 直接给的计划：桌面 run_simulation(action="scenario") 同一合同（至少一个原生输出断言）。 */
export function validatePlan(raw, source = 'plan') {
  const parsed = SimScenarioPlanSchema.safeParse(raw);
  if (parsed.success) return { plan: parsed.data };
  return { error: fail('SCENARIO_INVALID', `${source}: ${planIssues(parsed.error).join('; ')}`, { fix: `fix the plan (SimScenarioPlan: steps[{action, duration_ms, expect[{ref, path, equals|contains|near|between|runs|changes|observe}]}], serial_expect, eeprom; see \`iterx help sim\`) and rerun. No other keys exist (no match/regex/devices/buses). Minimal valid plan: ${MINIMAL_PLAN}`, details: { issues: parsed.error.issues }, exit: EXIT.USAGE }) };
}

export async function loadPlanFile(file, cwd) {
  const abs = path.resolve(cwd, file);
  let text;
  try { text = await readFile(abs, 'utf8'); } catch (e) {
    return { error: fail('SCENARIO_NOT_FOUND', `cannot read plan ${file}: ${e.code ?? e.message}`, { fix: 'pass an existing SimScenarioPlan JSON file: iterx sim run --plan sim/smoke.plan.json', exit: EXIT.USAGE }) };
  }
  let raw;
  try { raw = JSON.parse(text); } catch (e) {
    return { error: fail('SCENARIO_INVALID', `${file}: not JSON (${e.message})`, { fix: 'a plan is JSON (legacy YAML scenarios go through --scenario)', exit: EXIT.USAGE }) };
  }
  return validatePlan(raw, file);
}

/* ------------------------------------------------------------------ *
 *  项目事实
 * ------------------------------------------------------------------ */
async function optionalText(file) {
  try { return await readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

const AUTHORED_SCHEMAS = { 'board/netlist.json': BoardNetlistSchema, 'design/constraints.json': FunctionalDesignConstraintsSchema };

/** 去掉这一版不认识的字段后的原文内容；提醒收进 notices，格式有错直接抛出。 */
function authoredValue(rel, text, notices) {
  const read = readAuthored(AUTHORED_SCHEMAS[rel], JSON.parse(text), rel);
  notices.push(...read.notices);
  if (!read.ok) throw new Error(problemsText(read.problems));
  return read.value;
}

/** 运行网表：与桌面 runtime-project.loadBoardNetlist 同一组装（规则在 shared），fs 读取与采用快照由这里注入。 */
export async function loadRuntimeNetlist(root, notices = []) {
  return assembleRuntimeNetlist({
    read: async (rel) => {
      const text = await (rel === 'board/netlist.json' ? readFile(path.join(root, rel), 'utf8') : optionalText(path.join(root, rel)));
      return AUTHORED_SCHEMAS[rel] && text ? JSON.stringify(authoredValue(rel, text, notices)) : text;
    },
    catalog: projectCatalogReader(root),
  });
}

async function simulationNetwork(root) {
  const text = await optionalText(path.join(root, 'design', 'constraints.json'));
  return text ? authoredValue('design/constraints.json', text, []).simulationNetwork ?? null : null;
}

/**
 * 一次运行的输入：运行网表 + 仿真网络交给 shared prepareIterbProjectRun（桌面运行服务开会话同一入口）。
 * 不接虚拟手机（与桌面无窗口场景服务一致）；CLI 没有设备构建记录，固件是否链接 Wi-Fi 的事实为 null（ESP 照常挂热点）。
 */
export function prepareProjectRun(netlist, fqbn, network) {
  return prepareIterbProjectRun({ netlist, fqbn, network, firmwareLinksWifi: null });
}

/* ------------------------------------------------------------------ *
 *  失败映射
 * ------------------------------------------------------------------ */
const BUILD_FIX = 'run `iterx build --json` to see the compiler diagnostics, fix src/main.ino, then rerun `iterx sim run`';
function iterbError(e, board) {
  const envelope = iterbEnvelope(e);
  if (envelope) return envelope;
  if (!(e instanceof IterError)) throw e;
  const env = ['SIM_UNSUPPORTED', 'SIM_FIRMWARE_UNSUPPORTED', 'SIM_DATA_UNSUPPORTED', 'SIM_WIFI_PROVISION_UNSUPPORTED'].includes(e.code);
  const compile = e.code === 'COMMAND_FAILED';
  return fail(compile ? 'BUILD_FAILED' : e.code, e.message, {
    fix: compile ? BUILD_FIX : e.fix ?? `see details; \`iterx sim capabilities --board ${board.id}\` shows what this board's simulator supports`,
    details: { code: e.code, ...(e.details && typeof e.details === 'object' ? { iterb: e.details } : {}) },
    exit: env ? EXIT.ENV : EXIT.ERROR,
  });
}

/**
 * 预准备仿真构建产物（供 `iterx build --with-sim` 在同进程内连续执行）。
 * 复用固定 `.iterx/stage/main` 与传入/落盘的 `deviceBuild`，并在完成后保留 `.iterx/sim/build` 增量缓存。
 * @param {{ env:any, root:string, board:any, deviceBuild?:object|null, signal?:AbortSignal, onEvent?:(e:any)=>void }} o
 */
export async function prepareSimulationArtifact(o) {
  const { env, root, board, signal, onEvent } = o;
  try {
    return await withMigratedProject(root, async (migration) => withMigrationWarnings(await prepareArtifactLocked({ env, root, board, deviceBuild: o.deviceBuild ?? null, signal, onEvent }), migration));
  } catch (e) {
    const locked = projectLockedFailure(e, root);
    if (locked) return fail(locked.code, locked.message, { fix: locked.fix, exit: EXIT.ENV });
    throw e;
  }
}

async function prepareArtifactLocked({ env, root, board, deviceBuild, signal, onEvent }) {
  const staged = await stageSketch(root);
  if (staged.error) return fail('SOURCE_MISSING', staged.error, { fix: 'create src/main.ino (iterx create scaffolds one)', exit: EXIT.USAGE });
  try {
    let manifest = null;
    try { manifest = staged.manifestText ? JSON.parse(staged.manifestText) : null; } catch { /* iterx check 报语法错误 */ }
    const spec = projectFirmware(manifest, board);
    if (spec.error) return spec.error;
    const deps = resolveProjectDependencies(staged.allCode ?? staged.code, spec.firmware, { localHeaders: staged.localHeaders });
    if (!deps.ok) return dependencyFailure(deps, board);

    let capabilities;
    try {
      const parsed = SimCapabilitiesSchema.strip().safeParse(await simCapabilities(env, board, { signal }));
      if (!parsed.success) return fail('ITERB_CAPABILITIES_INCOMPATIBLE', 'iterb did not return a compatible simulation capabilities v1 contract', { fix: 'reinstall the CLI so it carries the iterb it was released with: npm i -g github:iterxlab/iterx-cli', exit: EXIT.ENV });
      capabilities = parsed.data;
    } catch (e) { return iterbError(e, board); }
    if (!capabilities.engine) {
      return ok(
        { prepared: false, engine: null, reason: capabilities.reason ?? 'no engine for this chip' },
        [{ code: 'SIM_ENGINE_UNAVAILABLE', message: `${board.id} (${board.fqbn}) has no iterb simulator: ${capabilities.reason ?? 'no engine for this chip'}` }],
      );
    }
    const wired = Boolean(capabilities.circuit?.supported);
    const buildDir = path.join(root, SIM_BUILD_DIR);
    const resolvedDeviceBuild = deviceBuild ?? (await readDeviceBuild(root));
    const started = Date.now();
    let artifact;
    try {
      artifact = await prepareSimulation(env, board, {
        sketch: staged.sketchDir,
        buildDir,
        wired,
        lockedLibraries: deps.specs,
        ...(resolvedDeviceBuild ? { deviceBuild: resolvedDeviceBuild } : {}),
        ...(signal ? { signal } : {}),
      }, { onEvent });
    } catch (e) { return iterbError(e, board); }
    return ok({
      prepared: true,
      engine: capabilities.engine,
      wired,
      fqbn: artifact.fqbn,
      buildDir: path.relative(root, artifact.buildDir ?? buildDir).split(path.sep).join('/'),
      adoptedDeviceBuild: Boolean(artifact.deviceBuild?.adopted),
      artifacts: Array.isArray(artifact.artifacts) ? artifact.artifacts.length : 0,
      durationMs: Date.now() - started,
    });
  } finally {
    await staged.cleanup();
  }
}

/* ------------------------------------------------------------------ *
 *  运行
 * ------------------------------------------------------------------ */
/**
 * @param {{ env:any, root:string, board:any, deviceBuild?:object|null, plan?:any, legacy?:{file:string}, durationMs?:number|null, signal?:AbortSignal, onEvent?:(e:any)=>void }} o
 *   plan：已校验的 SimScenarioPlan；legacy：旧 YAML/JSON 场景文件（转换后按同一合同运行）；都没有 = 自由运行 durationMs（默认 5 s）后报告各输出。
 */
export async function runSimulation(o) {
  const { env, root, board, signal, onEvent } = o;
  const staged = await stageSketch(root);
  if (staged.error) return fail('SOURCE_MISSING', staged.error, { fix: 'create src/main.ino (iterx create scaffolds one)', exit: EXIT.USAGE });
  try {
    // ---- 固件：与编译同一份依赖闸门，得到锁定库闭包
    let manifest = null;
    try { manifest = staged.manifestText ? JSON.parse(staged.manifestText) : null; } catch { /* iterx check 报语法错误 */ }
    const spec = projectFirmware(manifest, board);
    if (spec.error) return spec.error;
    const deps = resolveProjectDependencies(staged.allCode ?? staged.code, spec.firmware, { localHeaders: staged.localHeaders });
    if (!deps.ok) return dependencyFailure(deps, board);

    // ---- 电路
    let netlist;
    const notices = [];
    try { netlist = await loadRuntimeNetlist(root, notices); } catch (e) {
      const missingNetlist = e?.code === 'ENOENT';
      return fail(missingNetlist ? 'NETLIST_MISSING' : 'NETLIST_INVALID', missingNetlist ? 'board/netlist.json not found' : `cannot assemble the runtime netlist: ${e.message}`, { fix: missingNetlist ? 'write board/netlist.json (`iterx rules netlist`), then `iterx sync`' : 'run `iterx check` and fix the reported project files, then rerun', exit: EXIT.ERROR });
    }
    const prepared = prepareProjectRun(netlist, board.fqbn, await simulationNetwork(root));
    if (!prepared.ok) return fail(prepared.code, prepared.message, { fix: 'the netlist needs exactly one programmable controller (the core board); see `iterx rules netlist`', exit: EXIT.ERROR });
    const { controls } = prepared;
    let { circuit } = prepared;
    let unverifiable = [];
    const warnings = [...unknownFieldWarnings(notices), ...prepared.warnings];

    // ---- 计划
    let plan = o.plan ?? null; let mode = plan ? 'plan' : 'free';
    if (!plan && o.legacy) {
      mode = 'legacy';
      let scenario;
      try { scenario = loadScenarioFile(path.resolve(root, o.legacy.file)); } catch (e) {
        return fail(e.code === 'ENOENT' ? 'SCENARIO_NOT_FOUND' : 'SCENARIO_INVALID', e.message, { fix: 'fix the scenario file, or write a SimScenarioPlan JSON and pass --plan', exit: EXIT.USAGE });
      }
      const durationMs = o.durationMs ?? scenario.durationMs ?? DEFAULT_FREE_RUN_MS;
      let converted;
      try { converted = legacyScenarioToPlan(scenario, { boardRef: circuit.boardRef, durationMs }); } catch (e) {
        if (e.code !== 'SCENARIO_UNCONVERTIBLE') throw e;
        return fail('SCENARIO_UNCONVERTIBLE', `${o.legacy.file}: ${e.message}`, { fix: 'rewrite it as a SimScenarioPlan JSON and run `iterx sim run --plan <file>`', exit: EXIT.USAGE });
      }
      const valid = validatePlan(converted.plan, `${o.legacy.file} (converted)`);
      if (valid.error) return valid.error;
      plan = valid.plan;
      warnings.push(...converted.notes);
    }
    if (!plan) {
      // 自由运行：一步 wait，只看各输出在结束时的样子（结构合同；没有判据，所以不用模型场景合同）
      plan = SimScenarioExecutionPlanSchema.parse({ steps: [{ action: 'wait', duration_ms: o.durationMs ?? DEFAULT_FREE_RUN_MS }] });
    }

    const ranges = plan.steps.flatMap((step) => (step.expect ?? []).filter((item) => item.between));
    if (ranges.length) {
      const requirement = await optionalText(path.join(root, REQUIREMENT_FEATURES_SOURCE_PATH));
      const issues = betweenRequirementQuoteIssues(ranges, requirement);
      if (issues.length) {
        return rejected(`${SIM_SCENARIO_REJECTION.requirementQuoteInvalid}: ${issues.map((issue) => issue.message).join('；')}`, { mode, plan });
      }
    }

    const judged = mode !== 'free' && scenarioPlanJudges(plan);

    // ---- 能力表：没有仿真器、电源/EEPROM 步按生命周期能力校验
    let capabilities;
    try {
      const parsed = SimCapabilitiesSchema.strip().safeParse(await simCapabilities(env, board, { signal }));
      if (!parsed.success) return fail('ITERB_CAPABILITIES_INCOMPATIBLE', 'iterb did not return a compatible simulation capabilities v1 contract', { fix: 'reinstall the CLI so it carries the iterb it was released with: npm i -g github:iterxlab/iterx-cli', exit: EXIT.ENV });
      capabilities = parsed.data;
    } catch (e) { return iterbError(e, board); }
    if (!capabilities.engine) return fail('SIM_ENGINE_UNAVAILABLE', `${board.id} (${board.fqbn}) has no iterb simulator: ${capabilities.reason ?? 'no engine for this chip'}`, { fix: 'build and flash still work (`iterx build`, `iterx flash`); simulate on a board iterb supports (`iterx sim capabilities --board <id>`)', exit: EXIT.ENV });
    if (!capabilities.circuit.supported && circuit.devices.length) warnings.push({ code: capabilities.circuit.code ?? 'CIRCUIT_UNSUPPORTED', message: `${capabilities.fqbn}: the simulator cannot attach the circuit; firmware runs without it (${capabilities.circuit.reason ?? capabilities.reason ?? 'see iterb capabilities'})` });
    else {
      try { ({ circuit, unsupported: unverifiable } = fitCircuitToEngine(circuit, await simDevices())); } catch (e) { return iterbError(e, board); }
      for (const { ref, type, reason } of unverifiable) warnings.push({ code: 'DEVICE_CAPABILITY_MISSING', message: `${ref} (${type}): not simulated, unverifiable — ${reason}; the rest of the circuit still runs` });
      const types = new Set(capabilities.deviceTypes);
      for (const device of circuit.devices) if (!types.has(device.type)) warnings.push({ code: 'DEVICE_CAPABILITY_MISSING', message: `${device.id} (${device.type}): ${capabilities.engine} cannot host this device type; assertions on it are unverifiable` });
    }

    const buildDir = path.join(root, SIM_BUILD_DIR);
    const lockedLibraries = deps.specs;
    const deviceBuild = o.deviceBuild ?? (await readDeviceBuild(root));

    // ---- 墙钟引擎（如经典 ESP32 QEMU，clock.controlled=false）：
    //      有判据的计划在构建/运行前立即拒绝；无判据自由运行直接施加初始供电做冒烟仿真，保留串口、启动、文字与外设输出。
    if (!capabilities.clock?.controlled) {
      if (mode !== 'free') return rejected(controlledClockUnsupportedReason(), { mode, plan });
      return await runWallClockFree({
        env, board, staged, buildDir, lockedLibraries, deviceBuild, capabilities,
        prepared: { ...prepared, circuit }, unverifiable, plan, mode, warnings, signal, onEvent,
      });
    }

    // ---- 场景执行编排（shared runIterbScenario，与桌面无窗口场景服务同一份）：计划 → 时间表、初始供电与断电设备、
    //      电源/EEPROM 步按生命周期能力校验、一次 simulate、虚拟热点按固件凭据对齐后重跑、结果翻译。这里只注入本机 iterb。
    // 接得上电路时构建一次（prepareSimulation 的产物），热点对齐重跑不再构建；计划在运行前被拒时不构建。
    let artifact;
    const ports = {
      capabilities: async () => capabilities,
      simulate: async (run, events) => {
        if (artifact === undefined) {
          artifact = capabilities.circuit.supported
            ? await prepareSimulation(env, board, {
                sketch: staged.sketchDir, buildDir, wired: true, lockedLibraries, signal,
                ...(deviceBuild ? { deviceBuild } : {}),
              }, { onEvent })
            : null;
        }
        return simulate(env, {
          ...run,
          ...(artifact ? { artifact } : { sketch: staged.sketchDir, fqbn: board.fqbn, platformVersion: board.coreVersion ?? undefined, buildDir, lockedLibraries }),
          ...(signal ? { signal } : {}),
          onDeviceEvent: events.attempt(),
        }, { onEvent });
      },
    };
    let run;
    try {
      // 运行种子（HOST_CONTRACT §17）是 shared 请求的必填部分：CLI 的受控场景与桌面验收用同一个显式值，不依赖 iterb 缺省。
      run = await runIterbScenario({ ports, netlist: prepared.netlist, circuit, controls, plan, sessionId: randomUUID(), bootId: randomUUID(), seed: SIMULATION_VERIFICATION_SEED });
    } catch (e) { return iterbError(e, board); }
    if (!('scenario' in run)) {
      const out = rejected(run.reason, { mode, plan, engineCodes: run.engineCodes });
      if (unverifiable.length) out.warnings = warnings; // 为什么看不到：哪些器件这台引擎仿不了
      return out;
    }
    const { scenario, result, wifiAlignment, circuit: runCircuit } = run;
    return envelope({ mode, plan, scenario, result, capabilities, circuit: runCircuit, unverifiable, wifiAlignment, warnings, board, lockedLibraries, judged });
  } finally {
    await staged.cleanup();
  }
}

/**
 * 墙钟仿真引擎（clock.controlled=false，如经典 ESP32 QEMU）的无判据自由冒烟运行：
 * 不走要求虚拟周期时钟的 runIterbScenario，而是按同一套初始供电刺激直接运行 durationMs，完整投影串口、启动状态、屏幕文本与外设证据。
 */
async function runWallClockFree({ env, board, staged, buildDir, lockedLibraries, deviceBuild, capabilities, prepared, unverifiable, plan, mode, warnings, signal, onEvent }) {
  const { circuit, power } = prepared;
  const durationMs = plan.steps[0]?.duration_ms ?? DEFAULT_FREE_RUN_MS;
  const powerStates = power.states;
  const initialPower = iterbPowerStimuli(
    circuit,
    new Map([...powerStates.keys()].map((ref) => [ref, { powered: true }])),
    powerStates,
  ).map((stimulus) => ({ ...stimulus, at: 0 }));
  const events = [];
  let result;
  try {
    const artifact = capabilities.circuit.supported
      ? await prepareSimulation(env, board, {
          sketch: staged.sketchDir, buildDir, wired: true, lockedLibraries, signal,
          ...(deviceBuild ? { deviceBuild } : {}),
        }, { onEvent })
      : null;
    result = await simulate(env, {
      duration: `${durationMs + WALL_CLOCK_BOOT_ALLOWANCE_MS}ms`,
      ...(artifact
        ? {
            artifact,
            circuit: {
              devices: circuit.devices,
              stimuli: initialPower,
              expect: [],
              probes: [],
              stopOnFailure: true,
            },
          }
        : {
            sketch: staged.sketchDir,
            fqbn: board.fqbn,
            platformVersion: board.coreVersion ?? undefined,
            buildDir,
            lockedLibraries,
          }),
      unsupported: 'report',
      seed: SIMULATION_VERIFICATION_SEED,
      ...(signal ? { signal } : {}),
      onDeviceEvent: (event) => events.push(event),
    }, { onEvent });
  } catch (e) {
    return iterbError(e, board);
  }
  const bootFailure = iterbBootFailureReason(result);
  if (bootFailure) return rejected(bootFailure, { mode, plan });
  if (result.stoppedBy === ITERB_STOPPED_BY_FAULT) {
    const fact = iterbFirmwareFaultFact(result) ?? '固件 CPU 故障让模拟器停机';
    return rejected(`${SIM_SCENARIO_REJECTION.firmwareFault}: ${fact}`, { mode, plan });
  }
  const outputRefs = iterbOutputRefs(circuit);
  const bindingsFor = (ref) => circuit.bindings.filter((b) => b.ref === ref && ITERB_OUTPUT_DEVICE_TYPES.has(b.type));
  const levels = Object.fromEntries(outputRefs.map((ref) => [ref, iterbRefLevel(bindingsFor(ref), result)]));
  const outputs = outputRefs.flatMap((ref) => {
    const props = projectIterbRef(
      bindingsFor(ref).map((binding) => ({ binding, state: result.devices?.[binding.id]?.state ?? null })),
      [],
    )?.evidence;
    return props && Object.keys(props).length ? [{ ref, props }] : [];
  });
  const lines = String(result.serial ?? '').split(/\r?\n/u).filter((line) => line.length > 0);
  const elapsedMs = Number.isFinite(result.simulatedMs) ? result.simulatedMs : durationMs;
  const endedCycle = Math.round(elapsedMs * 1000);
  const fp = firmwareFingerprint(result);
  const unmodeled = iterbUnmodeledDevices(result, events, circuit.bindings);
  const rejectedDevices = iterbRejectedDevices(result, events, circuit.bindings);
  const network = iterbNetworkFacts(result, null, null, null);
  const scenario = {
    verdict: 'passed',
    sessionId: randomUUID(),
    bootId: randomUUID(),
    clock: 'wall-clock',
    timeUnit: 'ms',
    engine: result.engine,
    ...(fp ? { firmware: fp } : {}),
    ...(result.random ? { random: result.random } : {}),
    levels,
    ...(unmodeled.length ? { unmodeled } : {}),
    ...(rejectedDevices.length ? { rejected: rejectedDevices } : {}),
    ...(result.boot?.restarts?.length ? { restarts: result.boot.restarts } : {}),
    ...(network ? { network } : {}),
    startedCycle: 0,
    endedCycle,
    elapsedMs,
    steps: [{
      index: 0,
      action: 'wait',
      startedCycle: 0,
      endedCycle,
      elapsedMs,
      ...(typeof result.serial === 'string' ? { serialText: result.serial } : {}),
      electricalTransitions: {},
      outputChanges: [],
      assertions: [],
      outputs,
    }],
    serial: { lines, truncated: false, assertions: [] },
  };
  return envelope({
    mode, plan, scenario, result, capabilities, circuit, unverifiable,
    wifiAlignment: null, warnings, board, lockedLibraries, judged: false,
  });
}

/**
 * 固件跑了但这一跑无效的结论（shared scenario-result 的原因码）→ CLI 错误码，与桌面验收诊断码同名：
 * 没进 setup()、意外重启/崩溃、模拟器因固件 CPU 故障停机（iterb stoppedBy 'fault'）。它们不是运行前的拒绝，也不是计划写错。
 */
const FIRMWARE_RUN_FAILURES = new Map([
  [SIM_SCENARIO_REJECTION.firmwareNotReachedSetup, 'SIM_FIRMWARE_NOT_REACHED_SETUP'],
  [SIM_SCENARIO_REJECTION.firmwareRestarted, 'SIM_FIRMWARE_RESTARTED'],
  [SIM_SCENARIO_REJECTION.firmwareFault, 'SIM_FIRMWARE_FAULT'],
]);

function rejected(reason, { mode, plan, engineCodes }) {
  const code = String(reason).split(':')[0].trim();
  const firmware = FIRMWARE_RUN_FAILURES.get(code);
  if (firmware) {
    return fail(firmware, `the firmware ran but this run is invalid: ${reason}`, {
      fix: 'fix the firmware at the reported cause (reason, pc and backtrace when given; addr2line on the ELF), then rerun; do not change the assertions, wiring or requirement to make it pass',
      details: { reason, rejection: code },
      data: { mode, plan },
      exit: EXIT.CHECK,
    });
  }
  const engine = [SIM_SCENARIO_REJECTION.controlledClockUnsupported, SIM_SCENARIO_REJECTION.outputNotObservable, SIM_SCENARIO_REJECTION.engineInputUnsupported, SIM_SCENARIO_REJECTION.inputNotInjectable].includes(code);
  return fail('SIM_SCENARIO_REJECTED', `scenario rejected before running: ${reason}`, {
    fix: engine ? 'this is an engine capability limit, not a project bug: drop that step/assertion (see `iterx sim capabilities`) or verify it on hardware'
      : 'fix the plan as the reason says (refs/paths/controls come from the project netlist), then rerun',
    details: { reason, rejection: code, ...(engineCodes?.length ? { engineCodes } : {}) },
    data: { mode, plan },
    exit: engine ? EXIT.ENV : EXIT.USAGE,
  });
}

/** 失败断言的期望说明：节奏断言（runs/changes）走 shared simRhythmSpecText，避免落成 expected undefined。 */
function assertionExpectedText(a) {
  if (a.runs) return simRhythmSpecText({ runs: a.runs });
  const changeSpec = a.changeTimes ?? (a.changes && typeof a.changes === 'object' ? a.changes : null);
  if (changeSpec) return simRhythmSpecText({ changes: changeSpec });
  return JSON.stringify(a.expected ?? a.contains ?? a.near?.value ?? a.between);
}

/**
 * 场景结果的人读摘要（render 在终端打印 data.text，--json 与 MCP 去掉它）。
 * 本地 envelope 与桌面端 sim.scenario 回执共用这一份，终端永远不直接倒出整份结果 JSON。
 */
export function scenarioText({ head, scenario, boot, unverifiable = [] }) {
  const steps = Array.isArray(scenario?.steps) ? scenario.steps : [];
  const stepAssertions = steps.flatMap((step) => (step.assertions ?? []).map((a) => ({ step: step.index ?? 0, ...a })));
  const serialAssertions = scenario?.serial?.assertions ?? [];
  const failed = stepAssertions.filter((a) => !a.passed);
  const failedSerial = serialAssertions.filter((a) => !a.passed);
  const total = stepAssertions.length + serialAssertions.length;
  const lines = scenario?.serial?.lines ?? [];
  const simulated = Number.isFinite(scenario?.elapsedMs) ? `, ${Math.round(scenario.elapsedMs)} ms simulated` : '';
  return [
    head,
    `${steps.length} step(s)${simulated}${boot ? `; boot ${boot}` : ''}; ${total - failed.length - failedSerial.length}/${total} assertions passed`,
    ...unverifiable.map((u) => `  ? ${u.ref} (${u.type}) not simulated, unverifiable: ${u.reason}`),
    ...failed.map((a) => `  ✗ step ${a.step + 1} ${a.ref}.${a.path}: expected ${assertionExpectedText(a)} got ${JSON.stringify(a.actual)}${a.reason ? ` (${a.reason})` : ''}`),
    ...failedSerial.map((a) => `  ✗ serial "${a.text}": expected ${a.expected} line(s), got ${a.actual}`),
    lines.length ? `serial (last lines):\n${lines.slice(-8).map((l) => `  ${l}`).join('\n')}` : 'serial: (no output)',
  ].join('\n');
}

const FREE_RUN_NOTE = '只运行、未判定：没有计划也就没有断言，回执只说明固件跑了什么，不是通过结论；要判定用 --plan 写断言。';
const OBSERVE_ONLY_NOTE = '只记录、未判定：本场景只有 observe，回执给出的是各步读到的值，不是通过结论；要判定写 equals/contains/near/between/runs/changes。';

/** 运行回执：SimScenarioResult 为核心，附 iterb 的运行事实（引擎、时钟、固件指纹、启动、屏上文字、接不上的设备）。 */
function envelope({ mode, plan, scenario, result, capabilities, circuit, unverifiable, wifiAlignment, warnings, board, lockedLibraries, judged }) {
  const unjudged = judged ? null : mode === 'free' ? FREE_RUN_NOTE : OBSERVE_ONLY_NOTE;
  const verdict = mode === 'free' && scenario.verdict === 'passed' ? 'not_judged' : scenario.verdict;
  const data = {
    mode, boardId: board.id, fqbn: board.fqbn, verdict, ...(scenario.reason ? { reason: scenario.reason } : {}),
    ...(unjudged ? { judged: false, note: unjudged } : {}),
    scenario,
    run: {
      engine: result.engine, fqbn: result.fqbn, simulatedMs: result.simulatedMs, stoppedBy: result.stoppedBy, clock: result.clock,
      firmware: result.firmware, boot: result.boot ?? null, text: result.text ?? null, unsupported: result.unsupported ?? [],
      warnings: result.warnings ?? [], ...(result.radio ? { radio: result.radio } : {}),
    },
    circuit: { boardRef: circuit.boardRef, devices: circuit.devices.map((d) => ({ id: d.id, type: d.type })), ...(wifiAlignment ? { wifiAlignment } : {}) },
    capabilities: { engine: capabilities.engine, clock: capabilities.clock, circuit: capabilities.circuit },
    lockedLibraries,
    plan,
    via: 'local',
    ...(unverifiable.length ? { unverifiable } : {}),
  };
  const failedAssertions = scenario.steps.flatMap((step) => step.assertions.filter((a) => !a.passed).map((a) => ({ step: step.index, ...a })));
  const failedSerial = scenario.serial.assertions.filter((a) => !a.passed);
  data.text = scenarioText({
    head: `sim ${mode} on ${result.engine} (${board.id}): ${verdict}${unjudged ? (mode === 'free' ? ' (free run, nothing asserted)' : ' (observe-only, not judged)') : ''}${scenario.reason ? ` — ${scenario.reason}` : ''}`,
    scenario,
    unverifiable,
    boot: result.boot?.setup === false ? 'did NOT reach setup()' : result.boot?.setup ? 'reached setup()' : 'unverifiable',
  });
  if (scenario.verdict === 'passed') return ok(data, warnings);
  const blocked = scenario.verdict === 'blocked';
  const out = fail(blocked ? 'SIM_SCENARIO_BLOCKED' : 'SIM_ASSERTION_FAILED', blocked ? `the scenario could not be verified: ${scenario.reason ?? 'see data.scenario'}` : `${failedAssertions.length + failedSerial.length} assertion(s) failed${scenario.reason ? `: ${scenario.reason}` : ''}`, {
    fix: blocked ? 'the reason names a simulation boundary (network, boot, engine); verify that part on hardware or change the plan'
      : 'compare data.scenario.steps[].assertions (expected vs actual) with the firmware and wiring, fix them, then rerun',
    data, exit: EXIT.CHECK,
  });
  out.warnings = warnings;
  return out;
}
