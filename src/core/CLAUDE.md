# core/
> L2 | 父级: ../../CLAUDE.md

成员清单
boards.mjs: CLI 唯一板卡真相源（映射 cli-core firmware registry 与板卡别名/FQBN/USB/默认波特率）。
boards-meta.mjs: 零 cli-core 依赖的 17 块板卡轻量只读摘要（BOARD_META / BOARD_IDS_SET / BOARD_PART_IDS_SET / firmwareBoardMeta，由 test/usage-hints.test.mjs 守卫与 FIRMWARE_BOARDS 逐项一致），供 parts/maturity 与 commands/status 免加载 cli-core。
browser.mjs: 唯一系统浏览器打开器（仅放行 http(s)，不经 shell）。
capabilities.mjs: 登录关卡唯一真相源（public/account 两级、7 天离线宽限与跨后端隔离）。
config.mjs: 全局配置、ITERX_HOME 路径解析与凭据/设备码/校验缓存的 0600 原子读写（POSIX 读路径利用 writeAtomic rename 原子性免读锁，Windows 保持 withLockSync 避免 rename EPERM）。
delivery-help.mjs: 人工与 AI 双轨交付的命令说明，由 CLI 与 MCP 帮助共用。
evan.mjs: 终端 TTY 彩色 ASCII Evan 角色形象与状态表情渲染。
fsx.mjs: 原子文件写入（0600/0700）与跨进程文件锁协议包装（按需懒加载 cli-core 锁协议，lockHolder 对不存在的锁文件短路返回 null，避免无锁路径提前解析 2 MB cli-core）。
help.mjs: `iterx help` 与 MCP `get_help` 共用命令分组、参数说明、示例（安装/升级指向 `github:iterxlab/iterx-cli`）与渲染器。
output.mjs: 统一信封 `{ok,status,data,error,warnings}`、退出码枚举与人类可读摘要渲染。
process.mjs: 受监管子进程原语与进程树超时/信号清理。
progress.mjs: 长任务 NDJSON 进度上报到 stderr（`--json` 与 MCP 共用）。
usage.mjs: USAGE 错误 `error.fix` 单源校正（只指向被调用子命令用法）。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
