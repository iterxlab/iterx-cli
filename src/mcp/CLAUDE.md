# mcp/
> L2 | 父级: ../../CLAUDE.md

## 成员清单
server.mjs: stdio MCP 传输层，无 SDK 实现 JSON-RPC 2.0（2025-06-18），负责 initialize/tools/list/tools/call、AbortController 取消与 progressToken 节流推送
tools.mjs: MCP 工具总注册表与执行器（49 个工具，含只读 `delivery_check`、登录关卡、最小 JSON Schema 校验、`--` 与 `--opt=value` 安全投影、会话 activeProject 续接与自动反馈观察，`COMMAND_UNAVAILABLE` 修复建议指向 `github:iterxlab/iterx-cli`；`deliver confirm` 保持 CLI/桌面界面专享、禁止 AI 代签）
assembly-tools.mjs: 11 个三维装配与标准件库 MCP 工具定义（assembly_prepare/read/inspect/simulate/generate/undo/candidates/preview_candidate/installation_choices/inspect_installation、search_standard_parts），由 tools.mjs 并入 TOOLS

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
