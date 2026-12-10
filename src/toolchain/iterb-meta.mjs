/**
 * [INPUT]: 零 @iterx/builder、零 cli-core 依赖；仅依赖 node:crypto/fs/module/path 与 core/config、core/fsx。
 * [OUTPUT]: 对外提供 ITERB_REQUIRED_FEATURES_FAST、iterbHome、readIterbPackageVersion、iterbPackageVersionStatus、
 *           readCachedIterbRuntime、writeCachedIterbRuntime、listInstalledPlatformsFast，以及测试覆盖标记 isIterbEngineOverridden / setIterbEngineOverridden。
 * [POS]: toolchain 的轻量元数据与只读快路径叶子；供 commands/doctor.mjs 与 toolchain/iterb.mjs 复用，
 *        在不加载 230ms @iterx/builder 与 100ms cli-core 的前提下完成包版本对齐、并行指纹校验的 runtimeInfo 磁盘缓存命中与已装平台目录扫描。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { hash as cryptoHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterxHome, runtimeDir } from '../core/config.mjs';
import { writeAtomic } from '../core/fsx.mjs';

/** 与 cli-core ITERB_REQUIRED_FEATURES 逐项一致（由 test/usage-hints.test.mjs 守卫）。 */
export const ITERB_REQUIRED_FEATURES_FAST = Object.freeze([
  'build.lockedLibraries',
  'home.windowsAscii',
  'simulation.artifact',
  'simulation.capabilities.v1',
  'simulation.device-description.v1',
  'simulation.seed',
  'simulation.deepSleep',
  'simulation.restarts',
  'signal.abort',
]);

const GITHUB_BUILDER_RE = /^github:iterxlab\/iter-builder#(main|dev)$/;
const SEMVER_EXACT_RE = /^\d+\.\d+\.\d+(?:[-+].*)?$/;
const RUNTIME_EXCLUDED = new Set(['node_modules', '.git', 'AGENTS.md', 'CLAUDE.md']);
const RUNTIME_CACHE_SCHEMA = 'iterb.runtime-cache/1';

let engineOverridden = false;
export const isIterbEngineOverridden = () => engineOverridden;
export const setIterbEngineOverridden = (flag) => { engineOverridden = Boolean(flag); };

export const iterbHome = (env) => env.ITERB_HOME ?? path.join(runtimeDir(env), 'iterb');

function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

let cachedPkgMeta = null;
/** 解析 node_modules/@iterx/builder 根目录与 package.json 版本（进程内缓存，不加载包体；兼容 exports 未暴露 ./package.json）。 */
export function resolveIterbPackageMeta() {
  if (!cachedPkgMeta) {
    try {
      const entryPath = fileURLToPath(import.meta.resolve('@iterx/builder'));
      let dir = path.dirname(entryPath);
      let found = null;
      for (let i = 0; i < 6; i++) {
        const pkg = readJsonSafe(path.join(dir, 'package.json'));
        if (pkg?.name === '@iterx/builder' && typeof pkg.version === 'string') {
          found = { root: dir, version: pkg.version };
          break;
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      cachedPkgMeta = found ?? { root: null, version: null };
    } catch {
      cachedPkgMeta = { root: null, version: null };
    }
  }
  return cachedPkgMeta;
}

export function readIterbPackageVersion() {
  return resolveIterbPackageMeta().version;
}

/**
 * 核对 package.json 声明的 @iterx/builder 来源/版本与当前进程实际加载版本是否一致（CLI-066）：
 * 若更新代码后未执行 `npm ci`/`npm install`，node_modules/@iterx/builder 会滞留在旧版并引发缓存分叉或协议告警；
 * 对 `github:iterxlab/iter-builder#(main|dev)` 识别为受控 GitHub 钉住源，并在存在 package-lock.json 时核对锁定源与锁定版本。
 */
export function iterbPackageVersionStatus({ pkgPath, lockPath, loadedVersion } = {}) {
  const pkgFile = pkgPath ?? new URL('../../package.json', import.meta.url);
  const declared = readJsonSafe(pkgFile)?.dependencies?.['@iterx/builder'] ?? null;
  const actual = loadedVersion ?? readIterbPackageVersion();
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
 *  runtimeInfo 磁盘缓存：按 package.json / bin / src 并行 withFileTypes + lstat 指纹校验（同 runtime-info.mjs 拒绝符号链接），
 *  命中时快速返回已验证的 iterb.runtime/1，免去加载 230ms @iterx/builder 与顺序哈希 328 个文件。
 * ------------------------------------------------------------------ */
const STAT_OPT = { throwIfNoEntry: false };

async function walkRuntimeDir(pkgRoot, relative, entries) {
  const dirAbs = path.join(pkgRoot, relative);
  const dirents = await readdir(dirAbs, { withFileTypes: true });
  const results = await Promise.all(dirents.map(async (d) => {
    if (RUNTIME_EXCLUDED.has(d.name)) return true;
    if (d.isSymbolicLink()) return false;
    const nextRel = `${relative}/${d.name}`;
    if (d.isDirectory()) return walkRuntimeDir(pkgRoot, nextRel, entries);
    if (!d.isFile()) return false;
    const st = await lstat(path.join(dirAbs, d.name));
    if (st.isSymbolicLink() || !st.isFile()) return false;
    entries.push(`${nextRel}\0${st.size}\0${st.mtimeMs}`);
    return true;
  }));
  return results.every(Boolean);
}

async function collectRuntimeFingerprints(pkgRoot, relative, entries) {
  const entry = path.join(pkgRoot, relative);
  const st = await lstat(entry);
  if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) return false;
  if (st.isFile()) {
    entries.push(`${relative}\0${st.size}\0${st.mtimeMs}`);
    return true;
  }
  return walkRuntimeDir(pkgRoot, relative, entries);
}

async function computeIterbPackageFingerprint(pkgRoot) {
  try {
    const entries = [];
    const results = await Promise.all(
      ['package.json', 'bin', 'src'].map((rel) => collectRuntimeFingerprints(pkgRoot, rel, entries)),
    );
    if (!results.every(Boolean)) return null;
    entries.sort();
    return cryptoHash('sha256', entries.length ? `${entries.join('\n')}\n` : '', 'hex');
  } catch {
    return null;
  }
}

const runtimeCachePath = (env) => path.join(iterxHome(env), 'cache', 'iterb-runtime-v1.json');

/** 命中已验签的 iterb.runtime/1 缓存时返回 `{ ok: true, info }`，否则返回 `null`（调用方回落完整 iterbRuntime）。 */
export async function readCachedIterbRuntime(env) {
  if (engineOverridden) return null;
  const { root: pkgRoot, version: pkgVersion } = resolveIterbPackageMeta();
  if (!pkgRoot || !pkgVersion) return null;
  const cacheFile = runtimeCachePath(env);
  let cacheStat;
  try { cacheStat = statSync(cacheFile, STAT_OPT); } catch { return null; }
  if (!cacheStat) return null;
  const [raw, fingerprint] = await Promise.all([
    readFile(cacheFile, 'utf8').catch(() => null),
    computeIterbPackageFingerprint(pkgRoot),
  ]);
  if (!raw || !fingerprint) return null;
  let cached;
  try {
    cached = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!cached || cached.schema !== RUNTIME_CACHE_SCHEMA || cached.pkgRoot !== pkgRoot || cached.pkgVersion !== pkgVersion) return null;
  if (!Array.isArray(cached.requiredFeatures) || cached.requiredFeatures.length !== ITERB_REQUIRED_FEATURES_FAST.length) return null;
  for (let i = 0; i < ITERB_REQUIRED_FEATURES_FAST.length; i++) {
    if (cached.requiredFeatures[i] !== ITERB_REQUIRED_FEATURES_FAST[i]) return null;
  }
  const info = cached.info;
  if (!info || info.schema !== 'iterb.runtime/1' || info.package?.version !== pkgVersion || typeof info.implementation?.digest !== 'string') return null;
  if (!Array.isArray(info.features) || ITERB_REQUIRED_FEATURES_FAST.some((f) => !info.features.includes(f))) return null;
  if (fingerprint !== cached.fingerprint) return null;
  return { ok: true, info };
}

/** 仅在默认真实引擎完成 schema 与必需能力校验后写入磁盘缓存；失败静默忽略（不影响主流程）。 */
export async function writeCachedIterbRuntime(env, info) {
  if (engineOverridden || !info) return;
  const { root: pkgRoot, version: pkgVersion } = resolveIterbPackageMeta();
  if (!pkgRoot || !pkgVersion || info.package?.version !== pkgVersion) return;
  const fingerprint = await computeIterbPackageFingerprint(pkgRoot);
  if (!fingerprint) return;
  try {
    const payload = {
      schema: RUNTIME_CACHE_SCHEMA,
      pkgRoot,
      pkgVersion,
      fingerprint,
      requiredFeatures: [...ITERB_REQUIRED_FEATURES_FAST],
      info,
    };
    writeAtomic(runtimeCachePath(env), `${JSON.stringify(payload)}\n`);
  } catch { /* 只读环境或临时目录忽略 */ }
}

/* ------------------------------------------------------------------ *
 *  已装平台快速扫描：与 @iterx/builder store/install.mjs listInstalledPlatforms 同构，
 *  当 ITERB_REUSE_ARDUINO != '1' 且无测试覆盖时直接并行扫 ITERB_HOME/packages（<1ms）。
 * ------------------------------------------------------------------ */
function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/);
  const pb = String(b).split(/[.-]/);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const xa = pa[i] ?? '0';
    const xb = pb[i] ?? '0';
    const na = /^\d+$/.test(xa) ? Number(xa) : NaN;
    const nb = /^\d+$/.test(xb) ? Number(xb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na - nb;
    } else if (xa !== xb) {
      return xa < xb ? -1 : 1;
    }
  }
  return 0;
}

/** 返回已装平台列表，或 null（需回落完整 @iterx/builder installedPlatforms）。 */
export async function listInstalledPlatformsFast(env) {
  if (engineOverridden || env.ITERB_REUSE_ARDUINO === '1') return null;
  const packagesRoot = path.join(iterbHome(env), 'packages');
  const vendors = await readdir(packagesRoot).catch(() => []);
  const perVendor = await Promise.all(vendors.map(async (vendor) => {
    const hwDir = path.join(packagesRoot, vendor, 'hardware');
    const archs = await readdir(hwDir).catch(() => []);
    const perArch = await Promise.all(archs.map(async (arch) => {
      const archDir = path.join(hwDir, arch);
      const names = await readdir(archDir).catch(() => []);
      const versions = names
        .filter((n) => !n.startsWith('.') && !n.includes('.extract-'))
        .sort(compareVersions)
        .reverse();
      return versions.map((version) => ({
        id: `${vendor}:${arch}`,
        version,
        dir: path.join(archDir, version),
        reused: false,
      }));
    }));
    return perArch.flat();
  }));
  return perVendor.flat();
}
