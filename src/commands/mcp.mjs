/**
 * [INPUT]: 依赖 mcp/server 的标准输入输出服务和 mcp/tools 的工具目录。
 * [OUTPUT]: 提供 iterx mcp 的命令说明、工具列表和常驻服务入口。
 * [POS]: CLI 的 MCP 入口。工具调用和逐项登录校验交给服务层执行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 *
 * `iterx mcp`：启动 stdio MCP 服务器（JSON-RPC 2.0，换行分隔，协议 2025-06-18）。
 * 长驻命令：返回 undefined，由服务器自行写 stdout。console.log 重定向到 stderr，保证 stdout 只有协议帧。
 * `iterx mcp --list-tools [--json]`：不启动服务器，仅打印工具清单（便于 harness 配置/调试）。
 */
import { readFileSync } from 'node:fs';
import { ok } from '../core/output.mjs';
import { serve } from '../mcp/server.mjs';
import { listTools } from '../mcp/tools.mjs';

export const command = {
  name: 'mcp',
  summary: 'Run the iterx stdio MCP server: help, create, status, parts, rules, check, sync, build, sim, toolchain, doctor, devices, render, desktop control, whoami (flash/monitor stay CLI-only; every tool except get_help/whoami/doctor needs a signed-in IterxAI account)',
  usage: 'iterx mcp [--cwd <project>] [--list-tools] [--json]',
};

/** @param {any} ctx */
export async function run(ctx) {
  if (ctx.argv.includes('--list-tools')) {
    const tools = listTools({ env: ctx.env });
    return ok({ tools, text: tools.map((t) => `${t.name.padEnd(18)} ${t.description}`).join('\n') });
  }
  const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  const input = ctx.stdin || process.stdin;
  const output = ctx.io.stdout;
  // 防止任何命令模块的 console.log 污染协议流
  const origLog = console.log, origInfo = console.info;
  console.log = (...a) => ctx.io.stderr.write(a.map(String).join(' ') + '\n');
  console.info = console.log;
  try {
    await serve({ input, output, log: ctx.io.stderr, version, cwd: ctx.cwd, env: ctx.env });
  } finally {
    console.log = origLog; console.info = origInfo;
  }
  return undefined;
}
