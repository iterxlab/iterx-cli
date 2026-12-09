#!/usr/bin/env node
/**
 * [INPUT]: 依赖 src/cli.mjs 的 main(argv)，node:child_process 的 spawn，node:module 的 enableCompileCache，node:os 的信号编号表。
 * [OUTPUT]: `iterx` 可执行入口（无导出）。
 * [POS]: bin 的唯一文件。启动时在 ITERX_HOME 已存在且未禁用时启用 Node 22 内置 V8 字节码编译缓存（`$ITERX_HOME/cache/v8-compile-cache`）。环境配置了 HTTP(S) 代理时以 NODE_USE_ENV_PROXY=1 重启自身一次，让 Node 自带 fetch
 *        也走代理（Node 22.21+/24+，须启动时设置；ITERX_NO_PROXY_REEXEC=1 关闭）；纯本地零网络调用（ITERX_OFFLINE=1、空参数、`--version`/`-v`、`--help`/`-h`、`help`、`whoami/doctor --offline`，以及 auth-check.json 12 小时有效期内且未吊销时的纯本地命令 rules/status/netlist/sync/render/setup/bridge/open/record/devices/flash/monitor/`deliver --offline`/`parts sync --status` 及本地缓存 1 小时有效期内无 `--refresh` 的 `parts search|batch-search|get|batch-get`/`create`/`init`）跳过重启直入分发器。重启时把 localhost/127.0.0.1/::1
 *        并入 NO_PROXY 与 no_proxy（保留用户原有条目），本机回环（桌面端桥接、测试假服务）永不经代理。
 *        子进程被信号杀死时以 128+信号号退出（Ctrl-C → 130）；终端信号（SIGINT/SIGQUIT）本就发给整个前台进程组，
 *        有终端时不再转发，避免子进程收到两次。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { constants, homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOOPBACK = ['localhost', '127.0.0.1', '::1'];
const DEFAULT_API_BASE = 'https://api.iterx.ai';
const REVALIDATE_MS = 12 * 3600_000;
const CATALOG_API_TTL_MS = 60 * 60 * 1000;
const LOCAL_ONLY_COMMANDS = new Set([
  'rules', 'status', 'netlist', 'sync', 'render', 'setup',
  'bridge', 'open', 'record', 'devices', 'flash', 'monitor',
]);
const PARTS_CACHE_READ_SUBS = new Set(['search', 'batch-search', 'get', 'batch-get']);
const CATALOG_CACHED_COMMANDS = new Set(['create', 'init']);

/** NO_PROXY ∪ no_proxy ∪ 回环。undici 先读小写 no_proxy，所以两个变量写成同一份。 */
function noProxyWithLoopback(env) {
  const items = [env.no_proxy, env.NO_PROXY].flatMap((v) => String(v ?? '').split(/[\s,]+/)).filter(Boolean);
  return [...new Set([...items, ...LOOPBACK])].join(',');
}

/** 轻量只读检查 auth-check.json 是否在 12 小时缓存有效期内且未吊销（与 core/capabilities.mjs 同口径）；任何异常返回 false 回退代理重启。 */
function hasFreshAuthCache(env) {
  try {
    const home = env.ITERX_HOME || join(env.HOME || homedir(), '.iterx');
    const here = (env.ITERX_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '').replace(/\/api$/, '');
    const now = Date.now();
    let token = env.ITERX_TOKEN;
    if (!token) {
      const cred = JSON.parse(readFileSync(join(home, 'credentials.json'), 'utf8'));
      if (!cred || typeof cred.token !== 'string' || !cred.token) return false;
      if (cred.apiBase && cred.apiBase !== here) return false;
      if (cred.expiresAt && Date.parse(cred.expiresAt) <= now) return false;
      token = cred.token;
    }
    const raw = JSON.parse(readFileSync(join(home, 'auth-check.json'), 'utf8'));
    const entry = raw?.checks?.[here] ?? (raw?.apiBase === here ? raw : null);
    if (!entry || entry.revoked) return false;
    const hash = createHash('sha256').update(String(token)).digest('hex');
    if (entry.tokenHash !== hash) return false;
    const t = entry.validatedAt ? Date.parse(entry.validatedAt) : NaN;
    return Number.isFinite(t) && t <= now + 5 * 60_000 && now - t < REVALIDATE_MS;
  } catch {
    return false;
  }
}

/** 轻量只读检查云端元件库本地缓存是否在 1 小时有效期内（与 parts/cloud.mjs 同口径）；任何异常返回 false 回退代理重启。 */
function hasFreshCatalogCache(env, sourceFlag) {
  if (sourceFlag === 'local' || env.ITERX_PARTS_SOURCE === 'local') return true;
  const bundle = env.ITERX_CATALOG_V5_BUNDLE;
  if (bundle && bundle !== 'remote') return true;
  try {
    const home = env.ITERX_HOME || join(env.HOME || homedir(), '.iterx');
    const b = (env.ITERX_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '');
    const base = /\/api$/.test(b) ? b : `${b}/api`;
    const h = createHash('sha256').update(base).digest('hex').slice(0, 12);
    const dir = join(home, 'cache');
    if (!existsSync(join(dir, `parts-v5-${h}.json`))) return false;
    const checkedAt = Date.parse(readFileSync(join(dir, `parts-v5-${h}.checked`), 'utf8').trim());
    const now = Date.now();
    return Number.isFinite(checkedAt) && checkedAt <= now + 5 * 60_000 && now - checkedAt < CATALOG_API_TTL_MS;
  } catch {
    return false;
  }
}

function isPureLocalInvocation(argv, env) {
  if (env?.ITERX_OFFLINE === '1') return true;
  if (!argv.length) return true;
  let firstCmd = null;
  let secondPos = null;
  let hasOffline = false;
  let hasStatus = false;
  let hasRefresh = false;
  let sourceFlag = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (a === '--help' || a === '-h') return true;
    if (!firstCmd && (a === '--version' || a === '-v')) return true;
    if (a === '--offline') { hasOffline = true; continue; }
    if (a === '--status') { hasStatus = true; continue; }
    if (a === '--refresh') { hasRefresh = true; continue; }
    if (a === '--source') { sourceFlag = argv[++i] ?? null; continue; }
    if (a.startsWith('--source=')) { sourceFlag = a.slice('--source='.length); continue; }
    if (a === '--cwd') { i++; continue; }
    if (a.startsWith('-')) continue;
    if (!firstCmd) {
      if (a === 'help') return true;
      firstCmd = a;
    } else if (!secondPos) {
      secondPos = a;
    }
  }
  if (hasOffline && (firstCmd === 'whoami' || firstCmd === 'doctor')) return true;
  const localCmd = LOCAL_ONLY_COMMANDS.has(firstCmd)
    || (firstCmd === 'deliver' && hasOffline)
    || (firstCmd === 'parts' && secondPos === 'sync' && hasStatus)
    || (firstCmd === 'runtime' && secondPos !== 'install');
  if (localCmd) return hasFreshAuthCache(env);
  if ((firstCmd === 'parts' && !hasRefresh && PARTS_CACHE_READ_SUBS.has(secondPos)) || CATALOG_CACHED_COMMANDS.has(firstCmd)) {
    return hasFreshAuthCache(env) && hasFreshCatalogCache(env, sourceFlag);
  }
  return false;
}

function wantsProxyReexec(env, argv = []) {
  if (env.NODE_USE_ENV_PROXY !== undefined || env.ITERX_NO_PROXY_REEXEC === '1') return false;
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!proxy || !/^https?:\/\//i.test(proxy)) return false;
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (!(maj >= 24 || (maj === 22 && min >= 21))) return false;
  return !isPureLocalInvocation(argv, env);
}

/* ------------------------------------------------------------------ *
 * 子进程监护：信号转发 + 退出码透传
 * ------------------------------------------------------------------ */

const TERMINAL_SIGNALS = new Set(['SIGINT', 'SIGQUIT']);
const hasTerminal = () => Boolean(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY);

function reexec(env) {
  const noProxy = noProxyWithLoopback(env);
  const child = spawn(process.execPath, ['--disable-warning=UNDICI-EHPA', ...process.execArgv, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit', env: { ...env, NODE_USE_ENV_PROXY: '1', NO_PROXY: noProxy, no_proxy: noProxy },
  });
  for (const sig of ['SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      // 终端按键产生的信号已由内核发给整组（含子进程）；只有被单独 kill 本进程时才需要转发
      if (TERMINAL_SIGNALS.has(sig) && hasTerminal()) return;
      try { child.kill(sig); } catch { /* 已退出 */ }
    });
  }
  child.on('exit', (code, signal) => { process.exitCode = signal ? 128 + (constants.signals[signal] ?? 0) : code ?? 0; });
  child.on('error', (e) => { process.stderr.write(`iterx: cannot start: ${e.message}\n`); process.exitCode = 1; });
}

// `iterx ... --json | head` 等下游提前关闭管道：EPIPE 是正常结束，不打印未处理异常堆栈。
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (e) => {
    if (e?.code === 'EPIPE') process.exit(process.exitCode ?? 0);
    throw e;
  });
}

/** 启用 Node 22 内置 V8 字节码编译缓存（仅在 ITERX_HOME 已存在且未禁用时启用，避免副作用建目录）。 */
function maybeEnableCompileCache(env) {
  if (typeof enableCompileCache !== 'function') return;
  if (env.NODE_DISABLE_COMPILE_CACHE === '1' || env.ITERX_NO_COMPILE_CACHE === '1') return;
  try {
    const home = env.ITERX_HOME || join(env.HOME || homedir(), '.iterx');
    if (!existsSync(home)) return;
    enableCompileCache(env.NODE_COMPILE_CACHE || join(home, 'cache', 'v8-compile-cache'));
  } catch { /* 只读目录或不支持的平台静默跳过 */ }
}

if (wantsProxyReexec(process.env, process.argv.slice(2))) reexec(process.env);
else {
  maybeEnableCompileCache(process.env);
  const { main } = await import('../src/cli.mjs');
  process.exitCode = await main(process.argv.slice(2));
}
