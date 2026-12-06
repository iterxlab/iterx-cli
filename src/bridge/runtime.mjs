/**
 * [INPUT]: 依赖 bridge/stages 的 toWebHostStage/normalizeStageUrl，core/config 的 ITERX_HOME，core/fsx 的跨进程锁，toolchain/iterb-meta 的 iterbHome 与磁盘缓存 runtimeInfo（缓存未命中时按需懒加载 toolchain/iterb），node:child_process/http/crypto/fs 与用户机器上的 npm。
 * [OUTPUT]: 提供 IterxAI 运行时（无窗口的桌面端，npm 包 @iterx/runtime）的 resolveRuntime（定位/按需安装）、ensureRuntime（复用或启动，返回连接）、
 *           runtimeProjectUrl（项目阶段页地址：connection 归一为宿主键 sim，并将 #/stage/sim 归一为 #/stage/connection）、runtimeHomeUrl（没有项目时的工作台首页）、runtimeStatus 与 stopRuntime；
 *           安全防线 assertLoopbackOrigin（拒绝非 http 回环 origin 外发 x-iterx-web-token）、readRuntimeConnection（非 Windows 校验 runtime.json 属主与 0600 权限）、validateRuntimeVersion/validateRuntimePackage（白名单校验防命令注入）；
 *           RUNTIME_PACKAGE、RUNTIME_PROTOCOL、RUNTIME_TAG（默认安装的 dist-tag protocol-<协议号>）常量；
 *           runtimeIterbHome（运行时该用的 ITERB_HOME：随包 iterb 实现摘要与 CLI 的相同则共用 CLI 的目录，不同则用 $ITERX_HOME/runtime/iterb-<摘要前 12 位>）。
 *           协议 3：握手与清单带 features 与 iterb 运行身份，project:verify 回执为类型化验收运行；更旧协议的运行时拒绝并提示升级。
 * [POS]: bridge 的运行时适配层，与 desktop.mjs 平行：桌面端没开时 preview 走这里，页面与服务就是桌面端同一版本的本体，CLI 不另做界面。
 *        连接文件 ITERX_HOME/app/runtime.json 由运行时写并由 CLI 以 0600 补充启动来源目录 runtimeDir（切换或取消 ITERX_RUNTIME_DIR 时自动重启，绝不误复用旧守护进程）；ITERX_HOME/app 以 0700 创建（非 Windows）并作为运行时工作目录；登录令牌只经标准输入交付，进程间只比对摘要；回环请求一律直连（agent:false）并强制校验回环 origin，不受代理影响。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { spawn, execFile } from 'node:child_process';
import { toWebHostStage, normalizeStageUrl } from './stages.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { iterxHome, runtimeDir } from '../core/config.mjs';
import { withLock, writeAtomic } from '../core/fsx.mjs';
import { iterbHome, readCachedIterbRuntime } from '../toolchain/iterb-meta.mjs';

export const RUNTIME_PACKAGE = '@iterx/runtime';
/**
 * 与运行时 node-host/protocol.ts 的 RUNTIME_PROTOCOL 同值：握手字段或语义不兼容时两边一起加一。2 = 运行时托管 iterb，握手带 features 与 iterb 身份；
 * 3 = project:verify 回执为类型化运行 {requestId, run, changedFiles}（完整验收报告，设计一）。
 */
export const RUNTIME_PROTOCOL = 3;
const UPGRADE_FIX = 'install the current runtime: iterx runtime install (unset ITERX_RUNTIME_VERSION / ITERX_RUNTIME_DIR pins to an older build)';
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 2_000;
const INSTALL_LOCK_STALE_MS = 15 * 60_000;
const run = promisify(execFile);

const appDir = (env) => join(iterxHome(env), 'app');
export const connectionPath = (env) => join(appDir(env), 'runtime.json');
const versionsDir = (env) => join(appDir(env), 'versions');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
/** 允许的 npm 版本号或 dist-tag（防 Windows shell:true 命令注入与参数/路径穿越）。 */
const SAFE_RUNTIME_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
/** 允许的 npm 包规格、本地 tarball 路径或 URL（禁止空白、首字符 '-' 与任何 shell 元字符）。 */
const SAFE_RUNTIME_PACKAGE_RE = /^(?!-)[A-Za-z0-9@._/\\:+-]{1,512}$/;

function runtimeError(code, message, fix, extra = {}) {
  return Object.assign(new Error(message), { code, fix, ...extra });
}

function ensureAppDir(env) {
  const dir = appDir(env);
  mkdirSync(dir, process.platform === 'win32' ? { recursive: true } : { recursive: true, mode: 0o700 });
  return dir;
}

/** 严格校验运行/工作区宿主地址必须是 http 回环（127.0.0.1 / localhost / [::1]），阻止向外部主机发送 x-iterx-web-token。 */
export function assertLoopbackOrigin(origin) {
  if (typeof origin !== 'string' || !origin) {
    throw runtimeError('RUNTIME_ORIGIN_INSECURE', `refusing missing or invalid runtime origin: ${String(origin)}`, 'stop and restart the runtime: iterx runtime stop');
  }
  let url;
  try { url = new URL(origin); } catch {
    throw runtimeError('RUNTIME_ORIGIN_INSECURE', `refusing malformed runtime origin: ${origin}`, 'stop and restart the runtime: iterx runtime stop');
  }
  if (url.protocol !== 'http:' || url.username || url.password || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw runtimeError('RUNTIME_ORIGIN_INSECURE', `refusing non-loopback runtime origin: ${url.origin}`, 'only http://127.0.0.1, http://localhost, or http://[::1] is allowed; remove tampered runtime.json');
  }
  return url.origin;
}

/** 校验 ITERX_RUNTIME_VERSION（npm 版本或 dist-tag）字符白名单。 */
export function validateRuntimeVersion(version) {
  if (typeof version !== 'string' || !SAFE_RUNTIME_VERSION_RE.test(version) || version.includes('..')) {
    throw runtimeError(
      'RUNTIME_SPEC_INVALID',
      `invalid ITERX_RUNTIME_VERSION: ${JSON.stringify(version)}`,
      'use a valid npm version or dist-tag containing only letters, digits, ., _, +, - (no leading - or ..)',
    );
  }
  return version;
}

/** 校验 ITERX_RUNTIME_PACKAGE（包规格/本地 tarball/URL）字符白名单。 */
export function validateRuntimePackage(spec) {
  if (typeof spec !== 'string' || !SAFE_RUNTIME_PACKAGE_RE.test(spec)) {
    throw runtimeError(
      'RUNTIME_SPEC_INVALID',
      `invalid ITERX_RUNTIME_PACKAGE: ${JSON.stringify(spec)}`,
      'use a package spec, tarball path, or URL without spaces, leading -, or shell metacharacters',
    );
  }
  return spec;
}

const digest = (token) => (token ? createHash('sha256').update(token).digest('hex').slice(0, 16) : null);

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/** 读取 ITERX_HOME/app/runtime.json；非 Windows 校验属主与 0600 权限（与 bridge/client.mjs 对齐）。 */
export function readRuntimeConnection(env) {
  const file = connectionPath(env);
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return null; }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    try {
      const st = statSync(file);
      if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
        throw runtimeError(
          'RUNTIME_FILE_INSECURE',
          `runtime connection file must be owned by you and mode 0600: ${file}`,
          `chmod 600 ${file}  # or remove it and restart the IterxAI runtime`,
          { file },
        );
      }
    } catch (e) {
      if (e?.code === 'RUNTIME_FILE_INSECURE') throw e;
      /* raced away; JSON parse below handles it */
    }
  }
  try { return JSON.parse(raw); } catch { return null; }
}

// ── 回环 HTTP（永远直连，不走代理）────────────────────────────────────────
function loopbackJson(origin, path, token, timeoutMs = HEALTH_TIMEOUT_MS) {
  const safeOrigin = assertLoopbackOrigin(origin);
  const url = new URL(path, safeOrigin);
  assertLoopbackOrigin(url.origin);
  return new Promise((resolve) => {
    const req = request(url, { method: 'GET', agent: false, headers: { 'x-iterx-web-token': token }, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { resolve({ status: res.statusCode, body: null }); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ status: 0, body: null }));
    req.end();
  });
}

// ── 安装：npm 包 @iterx/runtime，按用户机器的 Node ABI 装原生依赖 ─────────
function manifestOf(root) {
  const manifest = readJson(join(root, 'runtime-manifest.json'));
  if (!manifest || !existsSync(join(root, 'main.mjs'))) return null;
  return manifest;
}

function installedRoot(dir) {
  return join(dir, 'node_modules', '@iterx', 'runtime');
}

/**
 * 本 CLI 跟随的运行时 dist-tag：桌面端每次发版把 @iterx/runtime 打到 protocol-<协议号>，
 * 同协议的 CLI 自动拿到最新桌面界面，协议升级时旧 CLI 仍停在自己能说的那一版，不会被 latest 拖进握手失败。
 */
export const RUNTIME_TAG = `protocol-${RUNTIME_PROTOCOL}`;

/** 要安装的包规格：ITERX_RUNTIME_PACKAGE（本地 tarball/URL，供验证与 CI）或 @iterx/runtime@<版本或 dist-tag>。 */
function packageSpec(env) {
  if (env.ITERX_RUNTIME_PACKAGE) {
    const spec = validateRuntimePackage(env.ITERX_RUNTIME_PACKAGE);
    return { spec, key: `pkg-${digest(spec)}` };
  }
  const version = validateRuntimeVersion(env.ITERX_RUNTIME_VERSION || RUNTIME_TAG);
  return { spec: `${RUNTIME_PACKAGE}@${version}`, key: version, tag: version };
}

async function resolveRegistryVersion(tag) {
  const safeTag = validateRuntimeVersion(tag);
  if (/^\d+\.\d+\.\d+/.test(safeTag)) return safeTag;
  const { stdout } = await run('npm', ['view', `${RUNTIME_PACKAGE}@${safeTag}`, 'version', '--json'], { timeout: 30_000, shell: process.platform === 'win32' });
  const parsed = JSON.parse(stdout);
  const resolved = Array.isArray(parsed) ? parsed.at(-1) : parsed;
  return validateRuntimeVersion(resolved);
}

function newestInstalled(env) {
  let names = [];
  try { names = readdirSync(versionsDir(env), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return null; }
  for (const name of names.reverse()) {
    const root = installedRoot(join(versionsDir(env), name));
    const manifest = manifestOf(root);
    if (manifest) return { root, version: manifest.version, manifest };
  }
  return null;
}

function pruneOtherVersions(env, keep) {
  try {
    for (const name of readdirSync(versionsDir(env))) {
      if (name !== keep) rmSync(join(versionsDir(env), name), { recursive: true, force: true });
    }
  } catch { /* 目录不存在 */ }
}

/**
 * 定位运行时目录：ITERX_RUNTIME_DIR（显式开发目录，例如桌面仓库的 dist-node-host）→ 已安装版本 → npm 安装。
 * @returns {Promise<{root:string, version:string, source:'dir'|'installed'|'npm'}>}
 */
export async function resolveRuntime(env, { report = () => {} } = {}) {
  if (env.ITERX_RUNTIME_DIR) {
    const manifest = manifestOf(env.ITERX_RUNTIME_DIR);
    if (!manifest) throw runtimeError('RUNTIME_DIR_INVALID', `ITERX_RUNTIME_DIR has no IterxAI runtime: ${env.ITERX_RUNTIME_DIR}`, 'point ITERX_RUNTIME_DIR at a built runtime (apps/desktop/dist-node-host) or unset it');
    return { root: canonicalDir(env.ITERX_RUNTIME_DIR), version: manifest.version, source: 'dir', manifest };
  }
  const target = packageSpec(env);
  let key = target.key;
  if (target.tag) {
    try { key = await resolveRegistryVersion(target.tag); }
    catch (e) {
      // 注册表不可达：用本机已装的最新版本，并如实标记 stale，不伪装成最新
      const fallback = newestInstalled(env);
      if (fallback) return { ...fallback, source: 'installed', stale: e.message };
      throw runtimeError('RUNTIME_UNAVAILABLE', `cannot resolve ${target.spec} from the npm registry (${e.message})`, 'check network / npm registry access, then retry');
    }
  }
  const installSpec = target.tag ? `${RUNTIME_PACKAGE}@${key}` : target.spec;
  const dir = join(versionsDir(env), key);
  const root = installedRoot(dir);
  const existing = manifestOf(root);
  if (existing) return { root, version: existing.version, source: 'installed', manifest: existing };
  ensureAppDir(env);
  mkdirSync(dir, { recursive: true });
  await withLock(join(versionsDir(env), '.install.lock'), async () => {
    if (manifestOf(root)) return;
    report({ phase: 'runtime-install', id: installSpec, message: `installing ${installSpec} (first preview downloads the IterxAI runtime once)` });
    try {
      await run('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--omit=dev', '--loglevel=error', installSpec], { timeout: 15 * 60_000, shell: process.platform === 'win32' });
    } catch (e) {
      throw runtimeError('RUNTIME_INSTALL_FAILED', `npm install ${installSpec} failed: ${String(e.stderr || e.message).trim().split('\n').slice(-3).join(' ')}`, 'check network / npm access (and a C++ toolchain only if your platform has no prebuilt native modules), then retry');
    }
  }, { waitMs: 15 * 60_000, staleMs: INSTALL_LOCK_STALE_MS });
  const manifest = manifestOf(root);
  if (!manifest) throw runtimeError('RUNTIME_INSTALL_FAILED', `${installSpec} installed without a runtime manifest`, 'retry `iterx runtime install`');
  assertProtocol(manifest);
  pruneOtherVersions(env, key);
  return { root, version: manifest.version, source: 'npm', manifest };
}

/** 协议不符：1 = 旧运行时（不托管 iterb），要升级运行时；更高 = CLI 太旧。 */
function protocolError(version, protocol) {
  return protocol < RUNTIME_PROTOCOL
    ? runtimeError('RUNTIME_PROTOCOL_MISMATCH', `IterxAI runtime ${version} speaks protocol ${protocol}; this CLI needs protocol ${RUNTIME_PROTOCOL} (typed verification reports)`, UPGRADE_FIX)
    : runtimeError('RUNTIME_PROTOCOL_MISMATCH', `IterxAI runtime ${version} speaks protocol ${protocol}, newer than this CLI (${RUNTIME_PROTOCOL})`, 'update the CLI: npm i -g github:iterxlab/iterx-cli');
}
function assertProtocol(manifest) {
  if (manifest.protocol !== RUNTIME_PROTOCOL) throw protocolError(manifest.version, manifest.protocol);
  if (!manifest.iterb?.implementation?.digest) throw runtimeError('RUNTIME_PROTOCOL_MISMATCH', `IterxAI runtime ${manifest.version} declares protocol ${RUNTIME_PROTOCOL} but no iterb identity in runtime-manifest.json`, UPGRADE_FIX);
}

// ── iterb 目录：同一实现才共用工具链/库/模拟器缓存 ─────────────────────────
/**
 * 运行时该用哪个 ITERB_HOME：随包 iterb 的实现摘要（package-runtime/v1）与 CLI 自己的 iterb 相同 → 与 CLI 共用（iterbHome，同一规则）；
 * 不同（例如运行时带桌面端打过补丁的 iterb）→ 各用各的目录，避免一份实现写下的缓存被另一份实现读到。
 * @returns {Promise<{ home:string, shared:boolean, cliDigest:string|null, runtimeDigest:string, warning?:object }>}
 */
export async function runtimeIterbHome(env, runtimeIterb) {
  const runtimeDigest = runtimeIterb.implementation.digest;
  const cli = (await readCachedIterbRuntime(env)) ?? await (await import('../toolchain/iterb.mjs')).iterbRuntime(env);
  const cliDigest = cli.ok ? cli.info.implementation.digest : null;
  if (cliDigest === runtimeDigest) return { home: iterbHome(env), shared: true, cliDigest, runtimeDigest };
  const home = join(runtimeDir(env), `iterb-${runtimeDigest.slice(0, 12)}`);
  return {
    home, shared: false, cliDigest, runtimeDigest,
    warning: {
      code: 'RUNTIME_ITERB_SEPARATE_HOME',
      message: `the IterxAI runtime bundles iterb ${runtimeIterb.package?.version ?? '?'} (implementation ${runtimeDigest.slice(0, 12)}), the CLI runs ${cli.ok ? `iterb ${cli.info.package.version} (implementation ${cliDigest.slice(0, 12)})` : 'an unreadable iterb'}; different implementations do not share toolchain, library and simulator caches, so the runtime uses ${home} (first use downloads its own copy)`,
      fix: 'install the CLI and runtime released together (same exact iterb), e.g. npm i -g github:iterxlab/iterx-cli && iterx runtime install',
    },
  };
}

const samePath = (a, b) => (process.platform === 'win32' ? a?.toLowerCase() === b?.toLowerCase() : a === b);
const canonicalDir = (p) => {
  if (!p) return null;
  try { return realpathSync(p); } catch { return resolve(p); }
};

// ── 启动与复用 ────────────────────────────────────────────────────────────
async function healthy(conn) {
  if (!conn?.origin || !conn?.token || !pidAlive(conn.pid)) return null;
  const { status, body } = await loopbackJson(conn.origin, '/web-host/health', conn.token);
  return status === 200 && body?.kind === 'iterx-runtime' ? body : null;
}

/** 当前运行时状态（不启动、不安装）。 */
export async function runtimeStatus(env) {
  const conn = readRuntimeConnection(env);
  const health = await healthy(conn);
  return health ? { running: true, ...health, origin: assertLoopbackOrigin(conn.origin) } : { running: false };
}

export async function stopRuntime(env) {
  const conn = readRuntimeConnection(env);
  if (!conn?.pid || !pidAlive(conn.pid)) { rmSync(connectionPath(env), { force: true }); return false; }
  /* 先 TERM 再 KILL，每一步都等进程真正消失才返回：调用方随后删目录或重启时不会撞上还没退出的进程（Windows 会锁住其工作目录） */
  const waitGone = async (ms) => { const deadline = Date.now() + ms; while (pidAlive(conn.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100)); };
  try { process.kill(conn.pid, 'SIGTERM'); } catch { /* 已退出 */ }
  await waitGone(STOP_TIMEOUT_MS);
  if (pidAlive(conn.pid)) { try { process.kill(conn.pid, 'SIGKILL'); } catch { /* 已退出 */ } await waitGone(STOP_TIMEOUT_MS); }
  rmSync(connectionPath(env), { force: true });
  return true;
}

function startRuntime(env, runtime, { apiBase, token, iterbDir }) {
  // 工作目录放在 ITERX_HOME/app 而不是版本目录：Windows 会锁住进程的工作目录，升级时旧版本目录就删不掉。
  const cwd = ensureAppDir(env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(runtime.root, 'main.mjs'), '--home', iterxHome(env), '--api-base', apiBase], {
      cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      env: { ...process.env, ITERX_HOME: iterxHome(env), ITERB_HOME: iterbDir },
    });
    let buffer = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(runtimeError('RUNTIME_START_TIMEOUT', `IterxAI runtime did not become ready within ${START_TIMEOUT_MS / 1000}s`, `see ${join(appDir(env), 'logs', 'main.log')}`));
    }, START_TIMEOUT_MS);
    child.once('error', (e) => { clearTimeout(timer); reject(runtimeError('RUNTIME_START_FAILED', `cannot start the IterxAI runtime: ${e.message}`, 'reinstall with `iterx runtime install`')); });
    child.once('exit', (code) => { clearTimeout(timer); reject(runtimeError('RUNTIME_START_FAILED', `IterxAI runtime exited during startup (code ${code})`, `see ${join(appDir(env), 'logs', 'main.log')}`)); });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split('\n').find((l) => l.startsWith('{') && l.includes('"iterx-runtime"'));
      if (!line) return;
      clearTimeout(timer);
      child.removeAllListeners('exit');
      child.stdout.destroy();
      child.unref();
      try { resolve(JSON.parse(line)); } catch (e) { reject(runtimeError('RUNTIME_START_FAILED', `unreadable runtime handshake: ${e.message}`, 'reinstall with `iterx runtime install`')); }
    });
    // 令牌只经标准输入交付，不进命令行参数与环境变量
    child.stdin.end(`${JSON.stringify(token ? { sessionToken: token } : {})}\n`);
  });
}

/**
 * 复用或启动运行时：协议、版本、后端、登录与 iterb 目录都对得上就复用；任一不符就停掉旧的、用当前登录启动新的。
 * iterb 目录由 runtimeIterbHome 决定（随包 iterb 与 CLI 同一实现才共用），经环境变量 ITERB_HOME 交给运行时，握手回报的目录必须就是它。
 * @param {{apiBase:string, token:string|null, report?:Function}} o
 * @returns {Promise<{origin:string, token:string, version:string, reused:boolean, source?:string, iterb:{home:string, shared:boolean, runtimeDigest:string, cliDigest:string|null}, warnings:object[]}>}
 */
export async function ensureRuntime(env, { apiBase, token, report = () => {} }) {
  const conn = readRuntimeConnection(env);
  const health = await healthy(conn);
  const wantedDigest = digest(token);
  const wantedDir = env.ITERX_RUNTIME_DIR ? canonicalDir(env.ITERX_RUNTIME_DIR) : null;
  const pinned = env.ITERX_RUNTIME_DIR ? manifestOf(env.ITERX_RUNTIME_DIR)?.version : null;
  const dirMatches = wantedDir
    ? Boolean(conn?.runtimeDir && samePath(canonicalDir(conn.runtimeDir), wantedDir))
    : conn?.source !== 'dir';
  if (health && health.protocol === RUNTIME_PROTOCOL && health.iterb?.implementation?.digest && health.apiBaseUrl === apiBase && health.sessionDigest === wantedDigest && (!pinned || pinned === health.version) && dirMatches) {
    const iterb = await runtimeIterbHome(env, health.iterb);
    if (samePath(health.iterb.home, iterb.home)) return { origin: assertLoopbackOrigin(conn.origin), token: conn.token, version: health.version, reused: true, iterb: publicIterb(iterb), warnings: iterb.warning ? [iterb.warning] : [] };
  }
  if (conn) await stopRuntime(env);
  const runtime = await resolveRuntime(env, { report });
  assertProtocol(runtime.manifest);
  const iterb = await runtimeIterbHome(env, runtime.manifest.iterb);
  report({ phase: 'runtime-start', id: runtime.version, message: `starting IterxAI runtime ${runtime.version}` });
  const handshake = await startRuntime(env, runtime, { apiBase, token, iterbDir: iterb.home });
  const safeOrigin = assertLoopbackOrigin(handshake.origin);
  if (handshake.protocol !== RUNTIME_PROTOCOL) {
    await stopRuntime(env);
    throw protocolError(handshake.version, handshake.protocol);
  }
  if (handshake.iterb?.implementation?.digest !== iterb.runtimeDigest || !samePath(handshake.iterb?.home, iterb.home)) {
    await stopRuntime(env);
    throw runtimeError('RUNTIME_ITERB_MISMATCH', `IterxAI runtime ${handshake.version} reports iterb ${handshake.iterb?.implementation?.digest?.slice(0, 12) ?? '?'} at ${handshake.iterb?.home ?? '?'}, expected ${iterb.runtimeDigest.slice(0, 12)} at ${iterb.home}`, 'reinstall the runtime: iterx runtime install');
  }
  writeAtomic(connectionPath(env), JSON.stringify({ ...handshake, origin: safeOrigin, runtimeDir: canonicalDir(runtime.root), source: runtime.source }), { mode: 0o600 });
  return { origin: safeOrigin, token: handshake.token, version: handshake.version, reused: false, source: runtime.source, iterb: publicIterb(iterb), warnings: iterb.warning ? [iterb.warning] : [] };
}

const publicIterb = ({ home, shared, runtimeDigest, cliDigest }) => ({ home, shared, runtimeDigest, cliDigest });

/** 工作台首页：运行时根地址，页面自己落到默认路由（最近项目、新建项目、元件库），CLI 不另存路由表。 */
export function runtimeHomeUrl(conn) {
  return `${assertLoopbackOrigin(conn.origin)}/?iterxWebHost=${encodeURIComponent(conn.token)}`;
}

/** 项目阶段页地址：宿主 WEB_HOST_STAGES 以 sim 对应 /stage/connection；对旧宿主返回的 #/stage/sim 同步归一为 #/stage/connection。 */
export async function runtimeProjectUrl(conn, projectPath, stage) {
  const hostStage = toWebHostStage(stage);
  const query = `/web-host/project-url?path=${encodeURIComponent(projectPath)}&stage=${encodeURIComponent(hostStage)}`;
  const { status, body } = await loopbackJson(conn.origin, query, conn.token, 10_000);
  if (status !== 200 || !body?.url) throw runtimeError('RUNTIME_STAGE_UNKNOWN', `the IterxAI runtime has no "${stage}" stage`, 'use one of the stages listed by `iterx preview --help`');
  return normalizeStageUrl(String(body.url));
}
