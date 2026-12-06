# mcp/
> L2 | 父级: ../../CLAUDE.md

## 成员清单
server.mjs: stdio MCP 传输层，无 SDK 实现 JSON-RPC 2.0（2025-06-18），负责 initialize/tools/list/tools/call、AbortController 取消与 progressToken 节流推送
tools.mjs: MCP 工具总注册表与执行器（51 个工具，含只读 `delivery_check`、只读 AI 查证准备 `delivery_ai_prepare`、受控 AI 交付验证 `delivery_ai_verify`（固定 `verifiedBy: 'cli-ai'`）、登录关卡、最小 JSON Schema 校验、`--` 与 `--opt=value` 安全投影、会话 activeProject 续接与自动反馈观察，`COMMAND_UNAVAILABLE` 修复建议指向 `github:iterxlab/iterx-cli`；人类 `deliver confirm`/`reset` 保持 CLI/桌面界面专享、绝不暴露给 MCP；运行时依赖按需懒加载，`get_help` 走零依赖 COMMAND_META）
delivery-tools.mjs: 交付检查、AI 查证准备和受控 AI 验证工具，静态镜像 cli-core 的 7 项交付目标枚举避免 MCP 启动加载 cli-core，由 tools.mjs 并入注册表。
assembly-tools.mjs: 11 个三维装配与标准件库 MCP 工具定义（assembly_prepare/read/inspect/simulate/generate/undo/candidates/preview_candidate/installation_choices/inspect_installation、search_standard_parts），由 tools.mjs 并入 TOOLS

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
