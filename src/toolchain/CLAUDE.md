# toolchain/
> L2 | 父级: ../../CLAUDE.md

成员清单
boards.mjs: 兼容转发入口，重导出 core/boards.mjs 的统一板卡表与解析函数。
common.mjs: 工具链命令公共参数解析、项目板卡定位、桥接优先委托与串口端口自动选择（烧录要求板卡身份已核实）。
compile.mjs: 本地固件编译管线；项目写锁内执行接线迁移、增量暂存（`.iterx/stage/main`）、过依赖闸门、调 iterb 固定 `.iterx/build` 增量编译（激活链接戳）并原子写入 build/ 与 build/receipt.json；同时提供 `adoptDesktopBuild` 验签桌面构建回执免二次重编。
diagnostics.mjs: 将 gcc/ld 原始报错解析为带映射路径、行号与修复建议的结构化诊断条目。
iterb.mjs: CLI 与 @iterx/builder（iterb）的唯一引擎接缝（编译、烧录、串口、端口、仿真与工具链预装 ensureFirmware），首次调用核对 runtimeInfo 必需能力，并提供 package.json / package-lock.json 与实际加载 @iterx/builder 的来源与版本偏移校验 iterbPackageVersionStatus（支持 github:iterxlab/iter-builder#(main|dev) 与 semver）。
libraries.mjs: 固件库依赖闸门与许可证提醒；剥离指向 src/ 已存在本地头文件的双引号 #include "..."（CLI-058），将外部头文件交 cli-core 判定锁定库闭包或报告 DEPENDENCY_UNDECLARED。
project.mjs: 工程清单读取、build/receipt.json 与 `.iterx/device-build.json` 读写与新鲜度校验，以及把 src/main.ino 与附属头文件/源码增量暂存到 `.iterx/stage/main`（stageSketch，CLI-058）。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
