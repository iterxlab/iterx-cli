# project/
> L2 | 父级: ../../CLAUDE.md

成员清单
load.mjs: 向上定位 iterx.json，容错读取项目核心文件（manifest/selection/netlist/firmware/receipt/constraints、src/ 附属源码集合与 选型/ 快照索引，支持 `{ includeConstraints, includeCompanions, includeSnapshots }` 按需裁剪读取；零 cli-core 顶层依赖，仅在 includeSnapshots=true 时懒加载 catalog-snapshots.mjs，常量由 test/usage-hints.test.mjs 守卫与 cli-core 一致）；提供原子写 writeJsonAtomic 与跨进程项目写锁原语 withProjectLock。
board-status.mjs: 只读成板阶段判定（classifyBoardStatus / readProjectBoardFacts），显式区分 'none' | 'invalid' | 'prototype-only'（traces === 0） | 'routed' | 'jlc-ready'，供 commands/board.mjs 与 commands/status.mjs 共用。
migrate.mjs: 接线 v2 迁移唯一入口：migrateProjectWiring(root) 先并行只读探针 7 份目标文件，已满足 v2 洁净条件时直接零变更返回并跳过 2 MB cli-core.generated.js 加载，否则按需懒加载 cli-core migrateProjectWiringV2（复用已读文本）并原子写出 changes（先备份），迁移结果转成带 fix 的 warning；pendingWiringV2Files(root) 供 sync --dry-run 复用；withMigratedProject(root, fn) 是本地写命令取锁的唯一方式（锁内先迁移），withMigrationWarnings 把 warning 并入信封；二次运行零变更。
adopt.mjs: 项目写锁内一步落盘选型条目、网表成员（只存实例引用，不含 part_model/part_pins）及 选型/ 采用快照并重算派生字段；--replace 换成不同元件只走 cli-core componentReplacementPinMap + replaceComponentWiring（同一 pinMap 改写网表与约束针脚引用），映射不了 PART_REPLACE_PIN_UNMAPPED 且不写；removePartFromProject 删选型条目与网表成员/端点，约束不动。
catalog-snapshots.mjs: shared ProjectSnapshotFileSystem 的 node:fs 端口；提供 readProjectComponentSnapshots、loadProjectCatalogIndex 与只读采用快照读取器 projectCatalogReader。
delivery-offline.mjs: `iterx deliver --offline` 的同源本地评估入口；刷新 design/constraints.json 使漂移后的旧 board.drcResult 失效、核对名义/估计未核实焊盘与知晓记录、按 canonical 目标文件并行 SHA-256 证据与 选型/ 快照摘要校验 .iterx/verification/*.json 新鲜度（缺 input_digest/证据或漂移均 fail-closed 阻断），并对存在 3D 装配但未执行实时 OCCT/物理模拟检查的项目保持受阻，同时委托导出 B 组板级双轨查询/写盘/重置接口。
delivery-board-offline.mjs: B 组板级双轨确认（web-geometry、unverified-pads、network-design-risk）离线上下文加载（loadBoardDualTrackContext）、状态评估、同源 FNV-1a64 网表摘要过期计算、受控 `cli-ai` 原子写盘（严格校验指纹、非空证据与 superseded 不可绕过）及按轨（human/ai/all）重置叶子。
delivery-prepare-offline.mjs: `iterx deliver ai-prepare` 审查准备与本地素材索引叶子；离线生成与桌面 `project:prepare-delivery-verification` 同源的单目标或 `--all` 批量审查上下文（fingerprint、canVerify、findings、pinOrientationAudit、boardContext、availableAssets 与带本机绝对路径的 `localFiles`），并行预取核心文档/回执/快照与 6 个素材目录 stat 并在在线模式下补充扫描 `docs/`、`sim/`、`exports/` 图片文档与 `.iterx/verification/*.json` 回执。
delivery-runner.mjs: `iterx deliver check|ai-prepare|confirm|ai-verify|reset` 的双轨门禁重型执行器，由 `commands/deliver.mjs` 按需懒加载（负责 A 组 7 项清单与 B 组板级确认的在线宿主 IPC 与离线同源回退编排）。
delivery-cli-helpers.mjs: `iterx deliver` 纯参数解析（--target/--track/--pin/--pins-json/--evidence/--evidence-json/--concerns-json）与 A/B 组双轨摘要文本格式化叶子。
connect.mjs: 网表接线引擎（connectPins/disconnectPins/listPins）：针脚表来自 选型/ 采用快照水合（没有时退回目录）、自动推断总线/电源网络名与类别、拒绝同针多网短路；并入已有网络走 cli-core applyNetworkMutations，只重盖 selectionDigest，不改选型与约束。
pins-fast.mjs: 零 cli-core 的 `iterx netlist pins` 只读快路径（tryListPinsFast），直接读取 board/netlist.json 成员与 选型/ 采用快照针脚表，遇到损坏网表或异常快照返回 null 交由 connect.mjs 走完整校验与报错。
selection-digest-fast.mjs: 零 cli-core 的选型连接摘要快路径（trySelectionConnectionSourceDigestFast），复现 cli-core selectionConnectionSourceDigest（FNV-1a 64 规范 JSON 投影）供 `iterx status` 在 fresh 时跳过 2.2 MB cli-core 加载，非规范形状或不匹配时回落 cli-core，由 test/usage-hints.test.mjs 守卫逐位一致。
firmware-boards.mjs: 固件板卡身份查询与选型主控唯一性推导（boardFromSelection）。
network.mjs: 网表边界：networkDocument（cli-core networkDesignDocumentFromBoardNetlist）、serializeNetlist（写边界剥离 part_model/part_pins 后 cli-core 逐字节序列化）、hydratedNetlist（cli-core hydrateNetlistAdoptedIdentity 内存水合）与 CLI 自有的 legacyEndpoint / fillNetworkEndpointIds。
reference-boards.mjs: 内置参考开发板针脚与身份定义，供离线回退校验使用。
rules.mjs: 按主题输出与桌面同源的项目文件格式、固件约束与 V3 三维装配规则（rules/*.md 及技能生成规则）。
scaffold.mjs: 复刻桌面端 ProjectService.create 生成起步工程文件包（含采用快照、只存实例引用的网表、无 connections 的选型与 intent、锁定库闭包、项目摘要描述 starterProjectSummary、中性搭建验收指引 starterBuildGuide 与起步模板需求集合 starterTemplateRequirements，避免 Blink 点灯占位文案外泄，CLI-065/CLI-069）。
sources.mjs: 固件源码（src/main.ino 主摘要 + src/ 附属头文件/源码并行遍历与读取 companionDigest，CLI-058）与 manifest.firmware 段摘要计算及构建回执新鲜度比对。
sync.mjs: 纯函数规划（planSync）与原子应用（applySync）：补齐手写网表端点 id/label、重算 selectionDigest（cli-core selectionConnectionSourceDigest）、补 selection version/updated_at、刷新固件锁（汇总 选型/ 非核心板快照 api_surfaces[framework]/回退 driver 与主固件/附属源码、剥离本地已存在双引号头后按 cli-core canonicalFirmwareDependencies 规范顺序写出，未入注册表库以 DEPENDENCY_UNTRUSTED 跳过提示）；不派生关系、不回填 part_model、不改约束。
rules/: CLI 文件格式合同（selection/netlist/design/firmware/assembly/overview.md）；design.md 为 constraints version 2（信号/布线按针脚锚点 + controllerRef）。

整项目一致性由 IterxAI 引擎统一验收（iterx check = iterx verify project），本目录不再有本地规则引擎。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
