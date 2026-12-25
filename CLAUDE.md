# iterx-cli
Node.js 22+ 与 ESM。完整目录、测试与发布约束见 [AGENTS.md](AGENTS.md)。

[src/project/scaffold.mjs](src/project/scaffold.mjs) 用 [templates/](templates/) 的预生成源码创建项目。编程阶段和构建回执共享 [sources.mjs](src/project/sources.mjs) 定义的固件入口。

[plugins/](plugins/CLAUDE.md) 存放助手插件。src/commands/harness.mjs 读取 DSH 插件模板，setup.mjs 按 Web 配置选择启动命令。src/mcp/ 提供工具。

电路合同可能比用户装到的 @iterx/builder 新。[engine-fit.mjs](src/sim/engine-fit.mjs) 按引擎目录摘下仿不了的器件并记为无法验证；发版门禁在桌面端带引擎补丁时靠 [probe-engine-fit.mjs](scripts/probe-engine-fit.mjs) 与降级回归核对这一点。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
