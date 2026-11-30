/**
 * [INPUT]: 依赖桥接 client（发现正在运行的桌面端、ui.serve）、desktop 启动器、runtime（无窗口的 IterxAI 运行时）、core/capabilities 的登录令牌、
 *           core/config 的后端地址、项目根查找与 core/browser 的 safeBrowserUrl/launchBrowser、core/progress 的进度输出。
 * [OUTPUT]: 提供 preview 命令（阶段名与 URL 归一来自 bridge/stages）：同时接受 --stage sim（默认）与 --stage connection，请求宿主时对齐 WEB_HOST_STAGES 键名 sim，
 *           并将任何旧宿主返回的 #/stage/sim 归一为真实接线与仿真路由 #/stage/connection；桌面端开着且未设 ITERX_NO_BRIDGE=1 走 ui.serve，否则走 IterxAI 运行时（CLI-068）；
 *           不在项目里且没给路径时打开工作台首页并给 NO_PROJECT 提示；--desktop 拉起桌面 App，--no-launch 只用已开的桌面端。
 * [POS]: commands 的浏览器入口；界面、编译、仿真与文件读写都是桌面端同一份服务，命令自身不做界面、不起网页服务器。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/**
 * iterx preview：在浏览器里打开与 IterxAI 桌面端同一套界面的项目工作台（需求/方案/编程/仿真/成板/结构/打板）。
 * 没有桌面端也能用：首次按需安装 IterxAI 运行时（npm 包，约几十 MB），之后秒开；运行时空闲 10 分钟自动退出。
 * 非长驻：返回可直接打开的本机 URL 后退出。静态接线图仍用 `iterx render`。
 */
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { call, discover } from '../bridge/client.mjs';
import { connectDesktop, realPath } from '../bridge/desktop.mjs';
import { ensureRuntime, runtimeHomeUrl, runtimeProjectUrl } from '../bridge/runtime.mjs';
import { parse, usage, intFlag } from '../bridge/args.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import { authState } from '../core/capabilities.mjs';
import { apiBase } from '../core/config.mjs';
import { progressReporter } from '../core/progress.mjs';
import { findProjectRoot } from '../project/load.mjs';
import { safeBrowserUrl, launchBrowser } from '../core/browser.mjs';
import { STAGES, toWebHostStage, normalizeStageUrl } from '../bridge/stages.mjs';

export const command = {
  name: 'preview',
  summary: 'Open the project in the IterxAI workspace UI in a browser (same stages, build and simulation as the desktop app; no desktop install needed); outside a project it opens the workspace home',
  usage: `iterx preview [path] [--stage ${STAGES.join('|')}] [--open] [--desktop|--no-launch] [--wait-timeout <ms>] [--json]`,
};

/** 正在运行（或 --desktop 拉起）的桌面端：经桥接 ui.serve 取地址。 */
async function urlFromDesktop(ctx, path, stage) {
  const res = await call('ui.serve', { path, stage: toWebHostStage(stage) }, { env: ctx.env, timeoutMs: 60_000 });
  if (!res.ok) {
    if (res.error?.code === 'UNKNOWN_ACTION') {
      return fail('DESKTOP_TOO_OLD', 'this IterxAI desktop version cannot serve the workspace UI to a browser', { fix: 'update the IterxAI desktop app, or quit it so `iterx preview` uses the IterxAI runtime', exit: EXIT.ENV });
    }
    return res;
  }
  return { ok: true, url: normalizeStageUrl(res.data?.url), warnings: res.warnings ?? [] };
}

/** 没有桌面端：复用或启动 IterxAI 运行时（同一版本的桌面服务与界面，无窗口）；path 为 null 时打开工作台首页。 */
async function urlFromRuntime(ctx, path, stage) {
  const report = progressReporter({ io: ctx.io, json: ctx.json, env: ctx.env });
  try {
    const conn = await ensureRuntime(ctx.env, { apiBase: apiBase(ctx.env), token: authState(ctx.env).token, report });
    const url = path ? normalizeStageUrl(await runtimeProjectUrl(conn, path, toWebHostStage(stage))) : runtimeHomeUrl(conn);
    return { ok: true, url, runtime: { version: conn.version, reused: conn.reused, iterb: conn.iterb }, warnings: conn.warnings ?? [] };
  } catch (e) {
    if (!e.code) throw e;
    return fail(e.code, e.message, { fix: e.fix, exit: EXIT.ENV });
  }
}

/** 不在项目里：用运行时打开工作台首页，并告诉用户怎么指向项目。 */
async function openHome(ctx, cwd, open) {
  const served = await urlFromRuntime(ctx, null, null);
  if (!served.ok) return served;
  if (!safeBrowserUrl(served.url)) return invalidUrl('runtime', served.url);
  const warnings = [{ code: 'NO_PROJECT', message: `no iterx.json at or above ${cwd}; opened the IterxAI workspace home`, fix: 'pick a recent project or create one in the page, or run `iterx preview <project dir>`' }, ...served.warnings];
  const opened = await maybeOpen(ctx, served.url, open, warnings);
  return ok({
    url: served.url, stage: null, path: null, host: 'runtime', launched: false, runtime: served.runtime, ...(open ? { opened } : {}),
    text: `${served.url}\nno project here — opened the workspace home (recent projects, new project, parts library)\nto open a project directly: iterx preview <project dir>${opened ? '\nopened in your browser' : ''}`,
  }, warnings);
}

function invalidUrl(host, url) {
  return fail('PREVIEW_URL_INVALID', `the IterxAI ${host} returned a workspace URL that is not http(s): ${JSON.stringify(url ?? null)}`, { fix: host === 'runtime' ? 'reinstall with `iterx runtime install`' : 'update the IterxAI desktop app', exit: EXIT.ENV });
}

/** --open：用共享打开器；打不开只给 OPEN_FAILED 警告。 */
async function maybeOpen(ctx, url, open, warnings) {
  if (!open) return false;
  const opened = await launchBrowser(ctx, url);
  if (!opened) warnings.push({ code: 'OPEN_FAILED', message: 'could not launch the system browser', fix: `open ${url} manually` });
  return opened;
}

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    stage: { type: 'string', default: 'sim' }, open: { type: 'boolean' }, 'no-open': { type: 'boolean' },
    desktop: { type: 'boolean' }, 'no-launch': { type: 'boolean' }, 'wait-timeout': { type: 'string' },
  });
  const wantOpen = Boolean(values.open) && !values['no-open'];
  if (positionals.length > 1) return usage('preview takes at most one path', command.usage);
  if (!STAGES.includes(values.stage)) return usage(`unknown stage "${values.stage}" (available: ${STAGES.join(', ')})`, command.usage);
  if (values.desktop && values['no-launch']) return usage('--desktop and --no-launch are mutually exclusive', command.usage);
  const waitMs = intFlag(values['wait-timeout'], 30_000);
  if (Number.isNaN(waitMs)) return usage('--wait-timeout must be a positive number of ms', command.usage);
  const requested = resolve(ctx.cwd, positionals[0] ?? '.');
  const root = existsSync(requested) ? await findProjectRoot(requested) : null;
  // 没给路径、当前目录也不在项目里：打开工作台首页（最近项目、新建项目、元件库），不报错退出。
  // 显式给了路径却不是项目、或只用桌面端（桥接只能按项目出页面）时，如实报 NOT_A_PROJECT。
  if (!root && (positionals[0] || values.desktop || values['no-launch'])) {
    return fail('NOT_A_PROJECT', `no iterx.json at or above ${requested}`, { fix: 'cd into a project or pass its path; create one with `iterx create <dir>`; without a path, `iterx preview` opens the workspace home' });
  }
  if (!root) return openHome(ctx, requested, wantOpen);
  const path = realPath(root);

  // 桌面端开着且未设置 ITERX_NO_BRIDGE=1 就用它（与用户眼前的状态一致）；否则默认走无头运行时，--desktop 才拉起桌面 App。
  // discover() 自身遵守 ITERX_NO_BRIDGE=1，返回 BRIDGE_DISABLED（ok:false），默认路径安全回落到 urlFromRuntime，--no-launch/--desktop 返回该错误。
  const running = await discover({ env: ctx.env });
  let host = 'desktop';
  let launched = false;
  let served;
  if (running.ok) served = await urlFromDesktop(ctx, path, values.stage);
  else if (values['no-launch']) return running;
  else if (values.desktop) {
    const desktop = await connectDesktop({ env: ctx.env, waitMs, retry: `iterx preview ${JSON.stringify(path)} --desktop` });
    if (!desktop.ok) return desktop;
    launched = desktop.launched;
    served = await urlFromDesktop(ctx, path, values.stage);
  } else {
    host = 'runtime';
    served = await urlFromRuntime(ctx, path, values.stage);
  }
  if (!served.ok) return served;

  const { url } = served;
  if (!safeBrowserUrl(url)) return invalidUrl(host, url);
  const warnings = [...served.warnings];
  const opened = await maybeOpen(ctx, url, wantOpen, warnings);
  const via = host === 'runtime' ? `IterxAI runtime ${served.runtime.version}${served.runtime.reused ? ' (reused)' : ''}` : 'IterxAI desktop';
  return ok({
    url, stage: values.stage, path, host, launched, ...(served.runtime ? { runtime: served.runtime } : {}), ...(wantOpen ? { opened } : {}),
    text: `${url}\nstage: ${values.stage}  project: ${path}  via: ${via}${opened ? '\nopened in your browser' : ''}`,
  }, warnings);
}
