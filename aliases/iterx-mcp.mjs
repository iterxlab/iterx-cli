#!/usr/bin/env node
/**
 * [INPUT]: 依赖 @iterx/cli 的 bin/iterx.mjs。
 * [OUTPUT]: iterx-mcp 包的 `iterx-mcp` 可执行入口（无导出）。
 * [POS]: aliases 的 MCP 垫片：`npx -y iterx-mcp` 等价于 `iterx mcp`，供只按 MCP 名字配置 server 的 harness 使用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
process.argv.splice(2, 0, 'mcp');
await import('@iterx/cli/bin/iterx.mjs');
