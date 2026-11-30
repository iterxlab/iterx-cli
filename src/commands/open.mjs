/**
 * [INPUT]: 依赖桥接 client、desktop 启动器和项目根查找。
 * [OUTPUT]: 提供 open 命令，在既有桌面窗口打开项目；只拉起未打开时 status=warn、data.opened=false。
 * [POS]: commands 的桌面入口；与 preview 共用 bridge/desktop.mjs 的 connectDesktop（启动 + 桥接等待），不再自带一份。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
/**
 * commands/open：`iterx open [path]` —— 在桌面端打开项目（桥接 project.open）。
 * 桌面端未运行时：macOS 执行 `open -a IterxAI`（ITERX_DESKTOP_APP 可覆盖应用名）拉起应用；
 * 带 --wait-for-bridge 则轮询桥接（默认 20s，--wait-timeout <ms> 可改）后再打开项目。
 * Windows/Linux 暂不自动拉起，返回退出码 3 + 手动启动指引。--no-launch 禁止拉起。
 * 路径：从参数（默认 cwd）向上找 iterx.json 作为项目根，并 realpath 后发给桌面端；data.path 与 data.desktop.path
 * 都是 realpath（macOS /tmp → /private/tmp 不再出现两种写法），data.requestedPath 保留调用方原样输入。
 */
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { call } from '../bridge/client.mjs';
import { connectDesktop, realPath } from '../bridge/desktop.mjs';
import { parse, usage, intFlag } from '../bridge/args.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import { findProjectRoot } from '../project/load.mjs';

export const command = {
  name: 'open',
  summary: 'Open a project in the IterxAI desktop app (launches it if needed)',
  usage: 'iterx open [path] [--wait-for-bridge] [--wait-timeout <ms>] [--no-launch] [--json]',
};

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    'wait-for-bridge': { type: 'boolean' }, 'wait-timeout': { type: 'string' }, 'no-launch': { type: 'boolean' },
  });
  if (positionals.length > 1) return usage('open takes at most one path', command.usage);
  const requestedPath = resolve(ctx.cwd, positionals[0] ?? '.');
  if (!existsSync(requestedPath)) return fail('PATH_NOT_FOUND', `no such project directory: ${requestedPath}`, { fix: 'iterx create <dir>  (or pass an existing project path)', exit: EXIT.ERROR });
  const path = realPath((await findProjectRoot(requestedPath)) ?? requestedPath);
  const waitMs = intFlag(values['wait-timeout'], 20_000);
  if (Number.isNaN(waitMs)) return usage('--wait-timeout must be a positive number of ms', command.usage);
  const warnings = [];
  if (!existsSync(resolve(path, 'iterx.json'))) warnings.push({ code: 'NOT_A_PROJECT', message: `${path} has no iterx.json`, fix: 'iterx init' });

  const retry = `iterx open ${JSON.stringify(path)} --wait-for-bridge`;
  const desktop = await connectDesktop({ env: ctx.env, noLaunch: values['no-launch'], wait: Boolean(values['wait-for-bridge']), waitMs, retry });
  if (!desktop.ok) return desktop;
  const { launched } = desktop;
  if (!desktop.ready) {
    // 只拉起了应用，项目没打开：ok 但 status=warn、opened=false，fix 给出真正打开它的命令
    warnings.push({ code: 'BRIDGE_PENDING', message: 'desktop app launched; bridge not ready yet so the project was NOT opened', fix: retry });
    return ok({ path, requestedPath, launched, opened: false, next: retry, text: `launched IterxAI desktop but did not open ${path}; run: ${retry}` }, warnings);
  }
  const res = await call('project.open', { path }, { env: ctx.env, timeoutMs: 30_000 });
  if (!res.ok) return res;
  const opened = res.data && typeof res.data === 'object' && typeof res.data.path === 'string' ? { ...res.data, path: realPath(res.data.path) } : res.data;
  return ok({ path, requestedPath, launched, opened: true, desktop: opened, text: `opened ${path} in IterxAI desktop${launched ? ' (launched)' : ''}` }, [...warnings, ...res.warnings]);
}
