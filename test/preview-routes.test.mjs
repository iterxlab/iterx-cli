/**
 * [INPUT]: 依赖 bridge/stages 的 STAGES/toWebHostStage/normalizeStageUrl，bridge/workspace 里 ui.serve 的写死阶段；
 *          桌面端仓（ITERX_DESKTOP_REPO）的 apps/desktop/electron/web-host/index.ts（WEB_HOST_STAGES）与 apps/desktop/src/app/router.tsx（路由表）。
 * [OUTPUT]: 无导出；合同测试：CLI 能发出的每个 preview 阶段，都落在桌面端真实存在的 #/stage/... 路由上，反向每个宿主阶段 CLI 都发得出来。
 * [POS]: test 中 preview ↔ 桌面路由的总闸（CLI-032 桌面把路由改名 connection、CLI 仍造 #/stage/sim；CLI-008 白名单漏 structure）。
 *        对照逻辑 checkStages 另有不依赖桌面端仓的变异用例，保证这道闸本身能抓到这两类漂移。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STAGES, toWebHostStage, normalizeStageUrl } from '../src/bridge/stages.mjs';

const HOST_FILE = 'apps/desktop/electron/web-host/index.ts';
const ROUTER_FILE = 'apps/desktop/src/app/router.tsx';
const DESKTOP_REPO = process.env.ITERX_DESKTOP_REPO;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** WEB_HOST_STAGES 对象字面量 → { 键: 路由 }。 */
export function parseHostStages(source) {
  const body = source.match(/export const WEB_HOST_STAGES\s*=\s*\{([\s\S]*?)\}\s*as const/)?.[1];
  assert.ok(body, `${HOST_FILE}: cannot find the WEB_HOST_STAGES literal (the desktop moved it: update this parser)`);
  return Object.fromEntries([...body.matchAll(/(\w+)\s*:\s*'([^']+)'/g)].map((m) => [m[1], m[2]]));
}

/** 路由表里所有 path 字面量（子路由不带前导 /，统一补成绝对路径）。 */
export function parseRouterPaths(source) {
  const paths = [...source.matchAll(/\bpath:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(paths.length > 20, `${ROUTER_FILE}: found only ${paths.length} route paths (the desktop changed the router shape: update this parser)`);
  return new Set(paths.map((p) => (p.startsWith('/') ? p : `/${p}`)));
}

/** 对照：返回违例列表（空 = 一致）。hostStages 来自桌面 WEB_HOST_STAGES，routes 来自桌面路由表。 */
export function checkStages({ stages = STAGES, hostStages, routes, normalize = normalizeStageUrl, toHostKey = toWebHostStage }) {
  const bad = [];
  for (const stage of stages) {
    const key = toHostKey(stage);
    const route = hostStages[key];
    if (!route) { bad.push(`CLI stage "${stage}" → host key "${key}" does not exist in WEB_HOST_STAGES (${Object.keys(hostStages).join(', ')})`); continue; }
    if (!routes.has(route)) bad.push(`CLI stage "${stage}" → host route ${route} is not in the desktop router`);
    // 旧宿主仍可能回 #/stage/sim：归一后必须是存在的路由
    const emitted = normalize(`http://h/#${route === '/stage/connection' ? '/stage/sim' : route}?path=x`).match(/#([^?]+)/)[1];
    if (!routes.has(emitted)) bad.push(`CLI stage "${stage}" would open #${emitted}, which the desktop router does not have`);
  }
  const reachable = new Set(stages.map(toHostKey));
  for (const key of Object.keys(hostStages)) if (!reachable.has(key)) bad.push(`desktop host stage "${key}" (${hostStages[key]}) cannot be requested: it is missing from the CLI stage list`);
  return bad;
}

const sample = {
  hostStages: { need: '/stage/need', code: '/stage/code', sim: '/stage/connection', structure: '/stage/structure' },
  routes: new Set(['/stage/need', '/stage/code', '/stage/connection', '/stage/structure']),
};

test('checkStages: a consistent desktop passes, and it catches both historical drifts', () => {
  const stages = ['need', 'code', 'sim', 'connection', 'structure'];
  assert.deepEqual(checkStages({ ...sample, stages }), []);
  // CLI-032：桌面把 sim 阶段改名 connection，CLI 还在造 #/stage/sim
  const renamed = checkStages({ ...sample, stages, normalize: (u) => u.replace('#/stage/connection', '#/stage/sim'), toHostKey: (s) => s });
  assert.ok(renamed.some((m) => /"connection"|"sim"/.test(m)), renamed.join('\n'));
  // 桌面路由表没有 sim 对应的路由（路由被改名）
  const noRoute = checkStages({ ...sample, stages, routes: new Set(['/stage/need', '/stage/code', '/stage/structure']) });
  assert.ok(noRoute.some((m) => m.includes('/stage/connection')), noRoute.join('\n'));
  // CLI-008：CLI 白名单漏 structure
  const missing = checkStages({ ...sample, stages: ['need', 'code', 'sim', 'connection'] });
  assert.ok(missing.some((m) => m.includes('"structure"')), missing.join('\n'));
});

test('CLI stages: every stage ui.serve is called with literally is a host stage key', () => {
  const src = readFileSync(path.join(ROOT, 'src/bridge/workspace.mjs'), 'utf8');
  const literal = [...src.matchAll(/'ui\.serve',\s*\{[^}]*\bstage:\s*'(\w+)'/g)].map((m) => m[1]);
  assert.ok(literal.length >= 1, 'workspace.mjs no longer calls ui.serve with a literal stage: update this test');
  for (const s of literal) assert.ok(STAGES.includes(s), `workspace.mjs asks the desktop for stage "${s}", which is not a CLI stage`);
});

test('contract: preview stages ↔ desktop WEB_HOST_STAGES and router.tsx', {
  skip: DESKTOP_REPO ? false : `set ITERX_DESKTOP_REPO=<iterxAI checkout with ${HOST_FILE}>`,
}, () => {
  for (const f of [HOST_FILE, ROUTER_FILE]) assert.ok(existsSync(path.join(DESKTOP_REPO, f)), `${DESKTOP_REPO} has no ${f}`);
  const hostStages = parseHostStages(readFileSync(path.join(DESKTOP_REPO, HOST_FILE), 'utf8'));
  const routes = parseRouterPaths(readFileSync(path.join(DESKTOP_REPO, ROUTER_FILE), 'utf8'));
  assert.deepEqual(checkStages({ hostStages, routes }), []);
});
