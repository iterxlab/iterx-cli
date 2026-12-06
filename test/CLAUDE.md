# test/

> L2 | 父级 ../CLAUDE.md

node:test 从公开 CLI 和 MCP 入口验证交付行为。临时工程、身份与宿主由 helpers 提供。真实编译及仿真由显式 E2E 开关启用。

## 成员清单

adopt.test.mjs: 选型采用与替换写入。
assembly.test.mjs: 装配命令投影及回执。
board.test.mjs: 成板命令请求及制造门禁。
bridge.test.mjs: 桌面桥接传输与可用状态。
cli.test.mjs: CLI 参数、输出与分发。
deliver.test.mjs: 交付基础门禁、人工确认与固件证据新鲜度。
deliver-dual-track.test.mjs: AI 查证、双轨验证、按轨撤回与宿主 IPC。
dev-verify.test.mjs: 开发期联检各阶段及失败边界。
docs-skill.test.mjs: 随包技能文档与生成参考。
evan.test.mjs: 终端角色和输出形态。
feedback-auto.test.mjs: 自动反馈信号、队列及错误保留。
feedback.test.mjs: 手动反馈请求和离线队列。
fsx.test.mjs: 原子文件操作和项目锁。
gate.test.mjs: CLI 登录、权限和拒绝行为。
help.test.mjs: 帮助条目与可执行命令映射。
login.test.mjs: 设备码登录、续传与退出。
mcp-server.test.mjs: stdio 传输与 MCP 协议。
mcp.test.mjs: 工具注册、参数投影、调用和权限。
package.test.mjs: 公开包内容与对齐检查。
parts-bundle.test.mjs: 本地元件库候选读取。
parts-sync.test.mjs: 云端元件库同步与缓存。
parts.test.mjs: 元件检索、详情与采用入口。
preview-routes.test.mjs: CLI 与桌面工作台路由对齐。
preview.test.mjs: 预览模式及启动选择。
project-mutation.test.mjs: 项目事务、回执与权限。
project.test.mjs: 项目读取和接线状态。
publish.test.mjs: 社区发布、草稿续提、附件传输和写入防重放。
pull.test.mjs: 社区工程下载、摘要验真及导入。
record.test.mjs: 桌面窗口录屏能力及调用。
runtime.test.mjs: 无窗口宿主安装、鉴权与生命周期。
scaffold.test.mjs: 工程脚手架、技能模板和配置。
sim-ipc.test.mjs: 仿真宿主的工作区 IPC。
sim-wall-clock.test.mjs: 仿真墙钟执行的结束和超时。
sim.test.mjs: 本地仿真计划、观测与判定。
standalone.test.mjs: 独立硬件工具入口边界。
toolchain.test.mjs: 编译、烧录和工具链闭包。
usage-hints.test.mjs: 错误用法命令定位。
verify.test.mjs: 验收回执和正式结论。
work.test.mjs: 社区作品查询、编辑和删除。
fixtures/: 静态输入，只在临时目录复制后写入。
helpers/: 可复用临时工程、身份与测试宿主，见 helpers/CLAUDE.md。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
