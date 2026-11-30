/**
 * [INPUT]: 依赖 @iterx/builder（iterb）公共 API、cli-core 生成包的 ITERB_REQUIRED_FEATURES / IterbRuntimeInfoSchema（与桌面 shared/ipc/iterb-runtime 同一份）、
 *          core/config 的 runtimeDir、core/boards 的板卡表与 ./libraries 的依赖闸门。
 * [OUTPUT]: iterx 与 iterb 的唯一接缝：iterbContext、compile/flash/openSerial/listPorts、ensureFirmware（toolchain ensure：平台 + 工具 + 项目锁定库）、
 *           仿真 simulate / prepareSimulation / simCapabilities / simDevices、实现身份 iterbRuntime（首次使用核对 schema/API 与共享合同的必需能力）、
 *           package.json / package-lock.json 与已加载 @iterx/builder 的版本来源对齐检测 iterbPackageVersionStatus（CLI-066，支持 github:iterxlab/iter-builder#(main|dev) 与 semver）、
 *           ITERB_HOME 规则 iterbHome，以及测试接缝 setIterbEngine（换掉 iterb 实现，默认套件因此不联网、不起模拟器）。
 * [POS]: toolchain 的引擎边界；编译、烧录、串口、端口、库、仿真全部经它进入 iterb。工具链与库装在 $ITERX_HOME/runtime/iterb
 *        （ITERB_HOME 显式给出时用它；与 IterxAI 运行时同一规则），不读写用户全局 Arduino15；平台版本钉桌面端 registry。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as builder from '@iterx/builder';
import { ITERB_REQUIRED_FEATURES, IterbRuntimeInfoSchema } from '../generated/cli-core.generated.js';
import { runtimeDir } from '../core/config.mjs';
import { fail, EXIT } from '../core/output.mjs';
import { resolveBoard, guessBoardsByUsb, fqbnBase } from '../core/boards.mjs';
import { collectCompanionSources } from '../project/sources.mjs';
import { projectFirmware, resolveProjectDependencies } from './libraries.mjs';

export const { IterError } = builder;
export const ITERB_VERSION = builder.VERSION;
export { ITERB_REQUIRED_FEATURES };

const GITHUB_BUILDER_RE = /^github:iterxlab\/iter-builder#(main|dev)$/;
const SEMVER_EXACT_RE = /^\d+\.\d+\.\d+(?:[-+].*)?$/;

function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 核对 package.json 声明的 @iterx/builder 来源/版本与当前进程实际加载版本是否一致（CLI-066）：
 * 若更新代码后未执行 `npm ci`/`npm install`，node_modules/@iterx/builder 会滞留在旧版并引发缓存分叉或协议告警；
 * 对 `github:iterxlab/iter-builder#(main|dev)` 识别为受控 GitHub 钉住源，并在存在 package-lock.json 时核对锁定源与锁定版本。
 */
export function iterbPackageVersionStatus({ pkgPath, lockPath, loadedVersion } = {}) {
  const pkgFile = pkgPath ?? new URL('../../package.json', import.meta.url);
  const declared = readJsonSafe(pkgFile)?.dependencies?.['@iterx/builder'] ?? null;
  const actual = loadedVersion ?? ITERB_VERSION;
  const githubMatch = typeof declared === 'string' ? GITHUB_BUILDER_RE.exec(declared) : null;
  const exact = typeof declared === 'string' && SEMVER_EXACT_RE.test(declared);
  const sourceKind = githubMatch ? 'github' : exact ? 'semver' : 'unpinned';
  const branch = githubMatch?.[1] ?? null;
  const pinned = sourceKind !== 'unpinned';

  const resolvedLockFile = lockPath !== undefined
    ? lockPath
    : (pkgFile instanceof URL ? new URL('./package-lock.json', pkgFile) : path.join(path.dirname(pkgFile), 'package-lock.json'));
  const lock = resolvedLockFile ? readJsonSafe(resolvedLockFile) : null;
  const lockDeclared = lock?.packages?.['']?.dependencies?.['@iterx/builder'] ?? null;
  const lockPkg = lock?.packages?.['node_modules/@iterx/builder'] ?? null;
  const lockVersion = typeof lockPkg?.version === 'string' ? lockPkg.version : null;
  const lockResolved = typeof lockPkg?.resolved === 'string' ? lockPkg.resolved : null;

  let drifted = false;
  if (sourceKind === 'semver') {
    drifted = Boolean(actual && actual !== declared);
  } else if (sourceKind === 'github') {
    const lockSourceMismatch = Boolean(lockDeclared && lockDeclared !== declared);
    const lockResolvedMismatch = Boolean(lockResolved && !lockResolved.includes('iterxlab/iter-builder'));
    const lockVersionMismatch = Boolean(lockVersion && actual && actual !== lockVersion);
    drifted = lockSourceMismatch || lockResolvedMismatch || lockVersionMismatch;
  }

  return { declared, actual, exact, pinned, sourceKind, branch, lockDeclared, lockVersion, drifted };
}

/* ------------------------------------------------------------------ *
 *  测试接缝：默认就是 @iterx/builder；test/helpers/fake-iterb.mjs 的 fakeSimulation 用它换掉仿真入口。
 * ------------------------------------------------------------------ */
let engine = builder;
let runtimeCheck = null;
/** 用 overrides 覆盖 iterb 实现（只供测试），返回恢复函数。 */
export function setIterbEngine(overrides) {
  const previous = engine;
  engine = { ...engine, ...overrides };
  runtimeCheck = null;
  return () => { engine = previous; runtimeCheck = null; };
}

export const iterbHome = (env) => env.ITERB_HOME ?? path.join(runtimeDir(env), 'iterb');

/** iterb 上下文：独立 ITERB_HOME、不复用全局 Arduino15、不做代理重启；onEvent 收结构化进度。 */
export function iterbContext(env, onEvent) {
  const e = { ...env, ITERB_HOME: iterbHome(env), ITERB_REUSE_ARDUINO: env.ITERB_REUSE_ARDUINO ?? '0', ITERB_NO_PROXY_REEXEC: '1' };
  return engine.createContext({ env: e, quiet: !onEvent, onEvent });
}

const pinned = (board) => board.coreVersion ?? undefined;

/* ------------------------------------------------------------------ *
 *  实现身份：runtimeInfo 无上下文、不联网；schema/API 主版本与 cli-core ITERB_REQUIRED_FEATURES（与桌面端同一张清单）不符就拒绝使用，
 *  不按 npm 版本号猜能力。结果按进程缓存（实现树在一个进程内不变）。
 * ------------------------------------------------------------------ */
/** @returns {Promise<{ ok:true, info:any } | { ok:false, error:any }>} */
export function iterbRuntime() {
  runtimeCheck ??= (async () => {
    let raw;
    try { raw = await engine.runtimeInfo(); } catch (e) {
      if (!(e instanceof IterError)) throw e;
      return { ok: false, error: fail('ITERB_RUNTIME_INCOMPATIBLE', `cannot read the iterb runtime identity: ${e.message}`, { fix: e.fix ?? 'reinstall the CLI: npm i -g github:iterxlab/iterx-cli', details: { code: e.code }, exit: EXIT.ENV }) };
    }
    const parsed = IterbRuntimeInfoSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: fail('ITERB_RUNTIME_INCOMPATIBLE', `the bundled iterb does not report the iterb.runtime/1 identity contract (${parsed.error.issues[0]?.message ?? 'invalid'})`, { fix: 'reinstall the CLI so it carries the iterb version it was released with: npm i -g github:iterxlab/iterx-cli', exit: EXIT.ENV }) };
    }
    const missing = ITERB_REQUIRED_FEATURES.filter((f) => !parsed.data.features.includes(f));
    if (missing.length) {
      return { ok: false, error: fail('ITERB_RUNTIME_INCOMPATIBLE', `iterb ${parsed.data.package.version} lacks required features: ${missing.join(', ')}`, { fix: 'reinstall the CLI so it carries the iterb version it was released with: npm i -g github:iterxlab/iterx-cli', details: { missing, features: parsed.data.features }, exit: EXIT.ENV }) };
    }
    return { ok: true, info: parsed.data };
  })();
  return runtimeCheck;
}

/** 需要特定能力的入口先过实现身份核对；不兼容时抛出带信封的错误（调用方用 iterbEnvelope 取出）。 */
async function requireRuntime() {
  const r = await iterbRuntime();
  if (!r.ok) throw Object.assign(new Error(r.error.error.message), { envelope: r.error });
  return r.info;
}

/** requireRuntime 抛出的信封（不是它抛的返回 null）。 */
export const iterbEnvelope = (e) => e?.envelope ?? null;

export async function compile(env, board, req) {
  await requireRuntime();
  return engine.build(await iterbContext(env), { ...req, fqbn: board.fqbn, platformVersion: pinned(board) });
}

export async function flash(env, board, req) {
  return engine.upload(await iterbContext(env), { ...req, fqbn: board.fqbn, platformVersion: pinned(board) });
}

/** 已装的板卡平台（id + version）。 */
export async function installedPlatforms(env) {
  return engine.list(await iterbContext(env));
}

export async function openSerial(env, req) {
  return engine.monitor(await iterbContext(env), req);
}

/* ------------------------------------------------------------------ *
 *  仿真：iterb 自己选引擎（avr8js / esp-emu / QEMU / rp2040js / Renode）；电路、场景与结果翻译在 cli-core（与桌面同一份）。
 * ------------------------------------------------------------------ */
/** 只构建、不运行的仿真产物（同一构建多次运行；HOST_CONTRACT §4.1）。 */
export async function prepareSimulation(env, board, req, { onEvent } = {}) {
  await requireRuntime();
  return engine.prepareSimulation(await iterbContext(env, onEvent), { ...req, fqbn: board.fqbn, platformVersion: pinned(board) });
}

/** 运行一次仿真；req 带 artifact 时不构建。 */
export async function simulate(env, req, { onEvent } = {}) {
  await requireRuntime();
  return engine.simulate(await iterbContext(env, onEvent), req);
}

/** 板卡仿真能力（不编译、不运行；平台没装会先装平台本体）。 */
export async function simCapabilities(env, board, { signal } = {}) {
  await requireRuntime();
  return engine.simCapabilities(await iterbContext(env), { fqbn: board.fqbn, platformVersion: pinned(board), ...(signal ? { signal } : {}) });
}

/** 设备类型目录（纯数据，不需要上下文）。 */
export async function simDevices() {
  await requireRuntime();
  return engine.simDevices();
}

/* ------------------------------------------------------------------ *
 *  端口：iterb ports（serial-discovery + 已装平台的 USB 识别）→ iterx 端口形状 + 与项目板卡的匹配判断
 * ------------------------------------------------------------------ */
const hex4 = (v) => (v ? String(v).replace(/^0x/i, '').toUpperCase().padStart(4, '0') : null);

export function toPort(p, projectBoard) {
  const vid = hex4(p.vid); const pid = hex4(p.pid);
  const matching = (p.boards ?? []).map((fqbn) => ({ name: resolveBoard(fqbn)?.label ?? null, fqbn })); // iterb 给的是按 USB ID 命中的 FQBN
  const usb = guessBoardsByUsb(vid, pid).map((b) => b.id);
  const guessed = matching.length ? matching.map((m) => resolveBoard(m.fqbn)?.id ?? m.fqbn) : usb;
  let matchesProject = null;
  if (projectBoard && matching.length) matchesProject = matching.some((m) => fqbnBase(m.fqbn) === fqbnBase(projectBoard.fqbn));
  else if (projectBoard && usb.length) matchesProject = usb.includes(projectBoard.id) ? (usb.length === 1 ? true : null) : false;
  return {
    address: p.address, protocol: p.protocol ?? null, label: p.label ?? null, vidPid: vid && pid ? `${vid}:${pid}` : null,
    serialNumber: p.serialNumber ?? null, matchingBoards: matching, guessedBoards: [...new Set(guessed)], matchesProject,
  };
}

/** @returns {Promise<{ports:any[]} | {error:any}>} 失败是 DEVICES_FAILED 信封 */
export async function listPorts(env, projectBoard) {
  try { return { ports: (await engine.ports(await iterbContext(env))).map((p) => toPort(p, projectBoard)) }; } catch (e) {
    if (!(e instanceof IterError)) throw e;
    return { error: fail('DEVICES_FAILED', `cannot list serial ports: ${e.message}`, { fix: e.fix ?? 'check USB permissions / reconnect the board, then rerun: iterx devices', details: { code: e.code }, exit: EXIT.ENV }) };
  }
}

/* ------------------------------------------------------------------ *
 *  库：iterb 版本库 ITERB_HOME/libraries/<名称>/<版本>/（各版本并存，构建只看 lockedLibraries 锁定的确切版本）
 * ------------------------------------------------------------------ */
export async function installedLibraries(env) {
  return (await engine.lib(await iterbContext(env), ['list'])).map((l) => ({ name: l.name, version: l.version ?? null }));
}

const specParts = (spec) => { const at = spec.lastIndexOf('@'); return { name: spec.slice(0, at), version: spec.slice(at + 1) }; };
const inStore = (spec, libs) => { const { name, version } = specParts(spec); return libs.some((l) => l.name?.toLowerCase() === name.toLowerCase() && l.version === version); };

/** 项目的锁定库闭包（依赖闸门）；不是项目或闸门拒绝时给出原因。 */
async function projectLockedLibraries(root, board) {
  if (!root) return { specs: [] };
  const [code, { companions, localHeaders }] = await Promise.all([
    readFile(path.join(root, 'src', 'main.ino'), 'utf8').catch(() => ''),
    collectCompanionSources(root),
  ]);
  const allCode = [code, ...companions.map((c) => c.bytes.toString('utf8'))].join('\n');
  let manifest = null;
  try { manifest = JSON.parse(await readFile(path.join(root, 'iterx.json'), 'utf8')); } catch { /* check 报语法错误 */ }
  const spec = projectFirmware(manifest, board);
  if (spec.error) return { error: spec.error };
  const deps = resolveProjectDependencies(allCode, spec.firmware, { localHeaders });
  return deps.ok ? { specs: deps.specs } : { problem: deps };
}

/* ------------------------------------------------------------------ *
 *  固件工具链就绪（toolchain ensure）
 * ------------------------------------------------------------------ */
async function warmBuild(ctx, board) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterx-warm-'));
  try {
    const sketch = path.join(dir, 'warm');
    await mkdir(sketch); await writeFile(path.join(sketch, 'warm.ino'), 'void setup(){}\nvoid loop(){}\n');
    const r = await engine.build(ctx, { sketch, fqbn: board.fqbn, platformVersion: pinned(board), outputDir: path.join(dir, 'out'), lockedLibraries: [] });
    return `${r.platform.id}@${r.platform.version}`;
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

/**
 * @param {{ install:boolean, root:string|null, onEvent?:(e:any)=>void }} o  install=false 只报告（--check/--offline）
 * @returns {Promise<{ build, upload, libraries, installed:string[], missing:any[], problem?:any, error?:any }>} 失败抛 IterError（details.step 标明哪一步）；
 *   problem = 依赖闸门拒绝（调用方报 DEPENDENCY_UNDECLARED），error = 现成的失败信封（如 firmware 规格不合法）
 */
export async function ensureFirmware(env, board, { install, root, onEvent }) {
  const locked = await projectLockedLibraries(root, board);
  if (locked.error || locked.problem) return locked;
  await requireRuntime();
  const ctx = await iterbContext(env, onEvent);
  const step = async (name, fn) => { try { return await fn(); } catch (e) { if (e instanceof IterError) e.details = { ...e.details, step: name }; throw e; } };
  const have = (await engine.list(ctx)).find((p) => p.id === board.core && (!board.coreVersion || p.version === board.coreVersion));
  const out = { installed: [], missing: [] };
  if (install) {
    const platform = await step('build', () => warmBuild(ctx, board));
    out.build = { backend: 'iterb', ready: true, installed: !have, platform };
    if (!have) out.installed.push(`iterb:${platform}`);
    out.upload = { ready: true, ...(await step('upload', () => engine.prepare(ctx, { fqbn: board.fqbn, platformVersion: pinned(board) }))) };
  } else {
    out.build = { backend: 'iterb', ready: Boolean(have), installed: false, platform: have ? `${have.id}@${have.version}` : null };
    if (!have) out.missing.push({ kind: 'build', id: board.core, fix: `iterx toolchain ensure --board ${board.id}` });
  }
  let libs = locked.specs.length ? await installedLibraries(env) : [];
  let absent = locked.specs.filter((spec) => !inStore(spec, libs));
  if (absent.length && install) {
    // 依赖它的库在前、被依赖的在后（与桌面 installIterbLibrarySpecs 同序）：钉住的依赖版本最后落盘
    for (const spec of absent) await step('library', () => engine.lib(ctx, ['install', spec]));
    out.installed.push(...absent);
    libs = await installedLibraries(env); absent = locked.specs.filter((spec) => !inStore(spec, libs));
  }
  out.missing.push(...absent.map((spec) => ({ kind: 'library', id: specParts(spec).name, version: specParts(spec).version, fix: `iterx toolchain ensure --board ${board.id}` })));
  out.libraries = locked.specs.map((spec) => ({ ...specParts(spec), installed: inStore(spec, libs) }));
  return out;
}
