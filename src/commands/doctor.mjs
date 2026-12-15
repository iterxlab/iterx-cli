/**
 * [INPUT]: 依赖 core/output、core/config、core/capabilities、toolchain/common、toolchain/iterb-meta（轻量包版本、磁盘缓存 runtimeInfo 与已装平台快路径，缓存未命中/测试覆盖/需仿真能力时懒加载 toolchain/iterb）、
 *          parts/cache-meta，以及按需懒加载的 parts/cloud、parts/bundle、commands/create 与 bridge/client。
 * [OUTPUT]: 对外提供 `iterx doctor [--board <id>] [--offline] [--json]` 命令：一次性环境体检（Node、ITERX_HOME、工具链、iterb 运行身份与包版本一致性、仿真能力、网络、元件库缓存、MCP 配置与 DeepSeek 启动目录、桥接与登录态），每项附可执行 fix，退出码始终 0。
 * [POS]: commands 的只读环境诊断入口；与登录关卡、runtimes、toolchain 共用同一份身份与版本判定，不下载不安装。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { accessSync, constants, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ok } from '../core/output.mjs';
import { iterxHome, apiUrl, apiBase } from '../core/config.mjs';
import { localLoginStatus, reasonText, displayName } from '../core/capabilities.mjs';
import { parseCmdArgs, resolveProjectBoard } from '../toolchain/common.mjs';
import {
  iterbHome,
  iterbPackageVersionStatus,
  readIterbPackageVersion,
  ITERB_REQUIRED_FEATURES_FAST,
  readCachedIterbRuntime,
  listInstalledPlatformsFast,
} from '../toolchain/iterb-meta.mjs';
import { readCacheSummaryFast, readSyncStatus } from '../parts/cache-meta.mjs';

import { DEEPSEEK_PATCH, mcpConfigProblems } from './harness.mjs';

const MCP_CONFIG_FILES = {
  '.mcp.json': 'claude', '.trae/mcp.json': 'trae', '.workbuddy/mcp.json': 'workbuddy',
  '.codex/config.toml': 'codex', [DEEPSEEK_PATCH]: 'deepseek',
};

export const command = {
  name: 'doctor',
  summary: 'One-shot environment report (node, toolchain, cores, iterb simulator, network, bridge, login) with fixes',
  usage: 'iterx doctor [--board <id>] [--offline] [--json]\n  --offline  skip the network probes',
};

const check = (id, status, message, fix, extra = {}) => ({ id, status, message, ...(fix ? { fix } : {}), ...extra });

const LOGIN_FIX = 'iterx login   # opens a browser to register or sign in';

/** 本地登录状态 → 一项体检（状态码 → [status, message, fix]）；here 为当前 apiBase。 */
function loginCheck(l, here) {
  const via = l.validatedApiBase && l.validatedApiBase !== here ? ` via ${l.validatedApiBase}` : '';
  const row = {
    not_logged_in: ['fail', 'not logged in: iterx requires an IterxAI account (register or sign in on the web page iterx login opens)', LOGIN_FIX],
    expired: ['fail', 'stored IterxAI session expired: iterx requires a signed-in account', LOGIN_FIX],
    revoked: ['fail', 'the backend rejected the stored IterxAI token (revoked or signed out elsewhere)', LOGIN_FIX],
    other_backend: ['fail', `not logged in to this backend: ${reasonText({ ...l, reason: l.state }).trim()}`, LOGIN_FIX],
    credentials_corrupt: ['fail', reasonText({ ...l, reason: l.state }).trim(), LOGIN_FIX],
    verified: ['ok', `logged in${l.user ? ` as ${displayName(l.user)}` : ''} (${l.source}); last verified ${l.validatedAt}${via}`, null],
    stale: ['fail', `logged in (${l.source}) but not verified online since ${l.validatedAt}${via}; offline use is allowed for 7 days after a successful check`, 'connect to the internet, then: iterx whoami'],
    unverified: ['warn', `token present (${l.source}) but not verified online yet; the next command verifies it`, 'iterx whoami'],
  }[l.state];
  return check('login', ...row);
}

async function probe(url, { method = 'GET', timeoutMs = 10_000, fetchImpl = fetch } = {}) {
  const t0 = Date.now();
  try {
    const r = await fetchImpl(url, { method, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    await r.body?.cancel?.().catch(() => {});
    return { ok: r.ok, status: r.status, ms: Date.now() - t0 };
  } catch (e) { return { ok: false, error: e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(e), ms: Date.now() - t0 }; }
}

export async function run(ctx) {
  const a = parseCmdArgs(ctx.argv, { board: { type: 'string' }, offline: { type: 'boolean' } }, command);
  if (a.error) return a.error;
  const env = ctx.env;
  const checks = [];
  const offline = Boolean(a.values.offline) || env.ITERX_OFFLINE === '1';

  // ---- node
  const major = Number(process.versions.node.split('.')[0]);
  checks.push(check('node', major >= 22 ? 'ok' : 'fail', `Node ${process.version} (${process.platform}-${process.arch})`, major >= 22 ? null : 'install Node.js 22 LTS or newer (https://nodejs.org)'));

  // ---- ITERX_HOME
  const home = iterxHome(env);
  let homeOk = true;
  try { mkdirSync(home, { recursive: true }); accessSync(home, constants.W_OK); } catch { homeOk = false; }
  checks.push(check('home', homeOk ? 'ok' : 'fail', `ITERX_HOME ${home}${homeOk ? '' : ' is not writable'}`, homeOk ? null : 'set ITERX_HOME to a writable directory'));

  // 并行启动彼此独立的异步探针（工具链、iterb 身份、网络与桌面桥接），最后按固定顺序汇总 checks。
  // 正常命中磁盘缓存且无需仿真能力探针时，全程不加载 230ms @iterx/builder 与 100ms cli-core。
  let iterbModPromise = null;
  const loadIterb = () => (iterbModPromise ??= import('../toolchain/iterb.mjs'));
  const platformsP = (async () => {
    try {
      const fast = await listInstalledPlatformsFast(env);
      if (fast !== null) return { ok: true, value: fast };
      const mod = await loadIterb();
      return { ok: true, value: await mod.installedPlatforms(env) };
    } catch (e) {
      return { ok: false, error: e };
    }
  })();
  const rtP = (async () => {
    const cached = await readCachedIterbRuntime(env);
    if (cached) return cached;
    const mod = await loadIterb();
    return mod.iterbRuntime(env);
  })();
  const networkP = offline ? null : Promise.all([
    probe(new URL(apiUrl('/api/v1/toolchains/runtime', env)).href),
    probe('https://downloads.arduino.cc/packages/package_index.json', { method: 'HEAD' }),
  ]);
  const bridgeP = env.ITERX_NO_BRIDGE === '1'
    ? Promise.resolve({ skipped: true })
    : import('../bridge/client.mjs').then(({ discover }) => discover({ env })).then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, error: e }));

  // ---- board（--board 或当前项目；先用零 cli-core 轻量摘要，仅在需仿真探针时才加载完整 core/boards）
  const pb = await resolveProjectBoard(ctx.cwd, a.values.board, { allowMissingBoard: !a.values.board, metaOnly: true });
  const board = pb.error ? null : pb.board;
  if (a.values.board && pb.error) checks.push(check('board', 'fail', pb.error.error.message, pb.error.error.fix));

  // ---- 固件工具链（iterb）：板卡平台是否已装、版本是否为桌面端钉的版本
  const iterbVersion = readIterbPackageVersion();
  let toolchainInfo = { backend: 'iterb', version: iterbVersion, home: iterbHome(env), platforms: [] };
  const platformsRes = await platformsP;
  if (platformsRes.ok) {
    const platforms = platformsRes.value.map((p) => `${p.id}@${p.version}`);
    toolchainInfo = { ...toolchainInfo, platforms };
    if (board) {
      const want = board.coreVersion ? `${board.core}@${board.coreVersion}` : board.core;
      const has = platforms.find((p) => (board.coreVersion ? p === want : p.startsWith(`${board.core}@`)));
      checks.push(check('toolchain', has ? 'ok' : 'fail', has ? `${board.id}: iterb ${iterbVersion}, ${has} installed` : `${board.id}: ${want} not installed (iterb ${iterbVersion})`, has ? null : `iterx toolchain ensure --board ${board.id}`, toolchainInfo));
    } else {
      checks.push(check('toolchain', platforms.length ? 'ok' : 'warn', platforms.length ? `iterb ${iterbVersion}; installed: ${platforms.join(', ')}` : `iterb ${iterbVersion}; no board installed yet`, platforms.length ? null : 'iterx toolchain ensure --board arduino-uno   # or esp32-devkit', toolchainInfo));
    }
  } else {
    checks.push(check('toolchain', 'fail', `cannot read the iterb toolchain at ${iterbHome(env)}: ${platformsRes.error.message}`, 'check ITERX_HOME is writable, then: iterx toolchain ensure'));
  }

  // ---- iterb 实现身份（schema/API 与必需能力；与桌面端运行时握手里的 iterb 身份同一张表）
  const rt = await rtP;
  if (rt.ok) checks.push(check('iterb-runtime', 'ok', `iterb ${rt.info.package.version} (implementation ${rt.info.implementation.digest.slice(0, 12)}): ${ITERB_REQUIRED_FEATURES_FAST.join(', ')}`, null, { iterb: rt.info }));
  else checks.push(check('iterb-runtime', 'fail', rt.error.error.message, rt.error.error.fix));

  // ---- @iterx/builder 包版本与 package.json 声明一致性（防拉代码未重装依赖导致版本偏移）
  const pkgStatus = iterbPackageVersionStatus({ loadedVersion: rt.ok ? rt.info.package.version : iterbVersion });
  const pkgLabel = pkgStatus.sourceKind === 'github'
    ? `pinned GitHub source ${pkgStatus.declared}${pkgStatus.lockVersion ? ` (locked ${pkgStatus.lockVersion})` : ''}`
    : pkgStatus.sourceKind === 'semver'
      ? `package.json (${pkgStatus.declared})`
      : `package.json (${pkgStatus.declared ?? 'unpinned'})`;
  checks.push(
    pkgStatus.drifted
      ? check(
          'iterb-package',
          'warn',
          `loaded @iterx/builder ${pkgStatus.actual} differs from ${pkgLabel} (node_modules is out of sync and may trigger RUNTIME_ITERB_SEPARATE_HOME or protocol drift)`,
          `run \`npm ci\` (or \`npm install\`) in the CLI checkout so node_modules/@iterx/builder matches ${pkgStatus.declared}`,
          pkgStatus,
        )
      : check('iterb-package', 'ok', `@iterx/builder ${pkgStatus.actual} matches ${pkgLabel}`, null, pkgStatus),
  );

  // ---- 板卡仿真能力：平台已装才读（能力表在平台未装时会先装平台，doctor 不下载）
  if (board && rt.ok) {
    const installed = (toolchainInfo.platforms ?? []).some((p) => p.startsWith(`${board.core}@`));
    if (!installed) checks.push(check('sim', 'skip', `${board.id}: board platform not installed; simulation capabilities need it`, `iterx toolchain ensure --board ${board.id}`));
    else {
      const [{ simCapabilities, iterbEnvelope }, { resolveBoard }] = await Promise.all([loadIterb(), import('../core/boards.mjs')]);
      const fullBoard = resolveBoard(board.id) ?? board;
      try {
        const caps = await simCapabilities(env, fullBoard);
        if (!caps.engine) checks.push(check('sim', 'warn', `${board.id}: no iterb simulator (${caps.reason ?? 'unsupported chip'}); build and flash still work`, null, { capabilities: caps }));
        else checks.push(check('sim', 'ok', `${board.id}: iterb ${caps.engine}, clock ${caps.clock?.controlled ? 'controlled' : 'wall-clock'}, circuit ${caps.circuit?.supported ? 'supported' : 'unsupported'}, ${caps.deviceTypes?.length ?? 0} device types`, null, { capabilities: { engine: caps.engine, clock: caps.clock, circuit: caps.circuit } }));
      } catch (e) {
        const envelope = iterbEnvelope(e);
        checks.push(check('sim', 'fail', `${board.id}: cannot read the iterb simulation capabilities: ${envelope?.error.message ?? e.message}`, `iterx sim capabilities --board ${board.id}`));
      }
    }
  }

  // ---- 网络
  if (offline) checks.push(check('network', 'skip', 'offline: network probes skipped'));
  else {
    // 不带 Iter Builder 参数：只验证公开路由可达（带参数会触发后端资产健康探测，较慢）
    const [api, gh] = await networkP;
    checks.push(check('network-api', api.ok ? 'ok' : 'fail', api.ok ? `IterxAI API ${apiBase(env)} reachable (${api.ms}ms, public toolchain route)` : `IterxAI API ${apiBase(env)} unreachable (${api.status ? `HTTP ${api.status}` : api.error})`, api.ok ? null : 'check the network/proxy or set ITERX_API_BASE; the cloud parts catalog needs it (already-installed tools keep working offline)'));
    checks.push(check('network-arduino', gh.ok ? 'ok' : 'warn', gh.ok ? `Arduino package index reachable (${gh.ms}ms)` : `Arduino package index unreachable (${gh.status ? `HTTP ${gh.status}` : gh.error})`, gh.ok ? null : 'needed once per board to download its platform and tools (iterx toolchain ensure); installed boards keep working offline'));
  }

  // ---- 云端元件库缓存（签名包约 10 MB，需登录；优先读轻量 sidecar 避免解析 120MB 主缓存 JSON）
  const bundle = env.ITERX_CATALOG_V5_BUNDLE ? (await import('../parts/bundle.mjs')).catalogBundleSource(env, ctx.cwd) : { kind: 'remote' };
  if (bundle.kind === 'local') checks.push(check('parts-catalog', 'ok', `parts catalog: local catalog bundle ${bundle.dir} (ITERX_CATALOG_V5_BUNDLE; verified on first use, cloud catalog not used)`));
  else if (bundle.kind === 'disabled') checks.push(check('parts-catalog', 'warn', `cloud parts catalog turned off (ITERX_CATALOG_V5_BUNDLE=${bundle.value}); parts use the offline catalog`, 'unset ITERX_CATALOG_V5_BUNDLE or set it to remote'));
  else try {
    const fast = readCacheSummaryFast(env);
    const summary = fast.hit ? fast.summary : (await import('../parts/cloud.mjs')).readCacheSummary(env);
    const parts = summary ? { n: summary.parts, skus: summary.skus, lane: summary.lane, at: summary.fetchedAt } : null;
    const { running } = readSyncStatus(env);
    if (parts) checks.push(check('parts-catalog', 'ok', `parts catalog cached (${parts.lane}): ${parts.n} parts / ${parts.skus} SKUs (${parts.at})${running ? '; refresh running' : ''}`));
    else checks.push(check('parts-catalog', 'warn', running ? 'parts catalog download running' : 'parts catalog not downloaded yet (parts search/get and check download it on first use)', 'iterx parts sync --json   # one-time ~10 MB signed download'));
  } catch (e) { checks.push(check('parts-catalog', 'info', `parts catalog check failed: ${e.message}`)); }

  // ---- 当前目录 harness MCP 配置（仅当目录内存在配置文件时校验）
  const hasMcpConfig = Object.keys(MCP_CONFIG_FILES).some((f) => existsSync(join(ctx.cwd, f)));
  const mcpProblems = hasMcpConfig ? mcpConfigProblems(ctx.cwd, env) : [];
  if (mcpProblems.length) checks.push(check('mcp-config', 'warn', `harness MCP config cannot start iterx: ${mcpProblems.map((p) => `${p.file}: ${p.problem}`).join('; ')}`, `iterx setup ${[...new Set(mcpProblems.map((p) => MCP_CONFIG_FILES[p.file]))].join(',')} --force   # rewrites the MCP launch command for this install`));

  // ---- 桥接
  const bridgeRes = await bridgeP;
  if (bridgeRes.skipped) checks.push(check('bridge', 'skip', 'ITERX_NO_BRIDGE=1'));
  else if (!bridgeRes.ok) checks.push(check('bridge', 'info', `bridge check failed: ${bridgeRes.error.message}`));
  else if (bridgeRes.value.ok) checks.push(check('bridge', 'ok', `desktop app ${bridgeRes.value.data.appVersion ?? ''} on 127.0.0.1:${bridgeRes.value.data.port} (${bridgeRes.value.data.latencyMs}ms)`.replace('  ', ' ')));
  else checks.push(check('bridge', 'info', `desktop app not connected (${bridgeRes.value.error.code}); the CLI runs standalone`, 'optional: iterx open --wait-for-bridge'));

  // ---- 登录
  // 只看本地凭据与 auth-check.json 校验缓存，不联网；判定与登录关卡同源（localLoginStatus）。
  checks.push(loginCheck(localLoginStatus(env), apiBase(env)));

  const problems = checks.filter((c) => c.status === 'fail' || c.status === 'warn');
  const warnings = problems.map((c) => ({ code: `DOCTOR_${c.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`, message: c.message, ...(c.fix ? { fix: c.fix } : {}) }));
  const icon = { ok: 'ok  ', warn: 'WARN', fail: 'FAIL', skip: 'skip', info: 'info' };
  const data = {
    ready: !checks.some((c) => c.status === 'fail'),
    home, host: `${process.platform}-${process.arch}`, board: board ? board.id : null, iterb: rt.ok ? rt.info : null,
    toolchain: toolchainInfo, checks,
    text: checks.map((c) => `${icon[c.status] ?? c.status} ${c.id.padEnd(22)} ${c.message}${c.fix ? `\n     fix: ${c.fix}` : ''}`).join('\n'),
  };
  return ok(data, warnings);
}

