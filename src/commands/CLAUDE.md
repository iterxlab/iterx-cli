# commands/
> L2 | 父级: ../../CLAUDE.md

成员清单
assembly.mjs: 三维外壳、装配与标准件库入口（11 子命令：prepare|read|inspect|simulate|generate|undo|candidates|preview-candidate|installation-choices|inspect-installation|standard-parts），经工作区 IPC 无窗口调用桌面/运行时 product-assembly:*、按需冻结 product-cad:prepare-source 与 standard-parts:list|get（含公制配孔规格 holeSpec 与 set-screw 提醒），冲突未过退 4（ASSEMBLY_CHECK_FAILED）。
board.mjs: 成板与空间规划入口（plan|prototype|layout|board|generate|reroute），经工作区 IPC 投影为与桌面 generate_board 相同的请求（含 preserve|search|adjust、outline-scale、outline-scales、layout-placement、resume-manufacturing，CLI-060）；summarizeBoardResult 完整保留桌面回执字段（prototype 细节、boardMounting、qualityHandoff、webGeometryConfirmation、unverifiedPadAcceptance、manufacturingContinuation、blockingIssues 与非阻断 FIRMWARE_EVIDENCE 等 warnings）并显式输出 boardStatus（prototype-only/routed/jlc-ready/none）、traceCount 与 jlcReady；失败时从多段中文阻断文本提取稳定机器短码并映射下一步指引（CLI-054），不再自动触发固件验收。
bridge.mjs: `iterx bridge status` 桌面桥接在线探测（连接文件、pid、ping 延迟），离线退 3。
build.mjs: `iterx build` 固件编译，桌面在线优先桥接（支持采纳桌面合法构建回执免二次重编），否则经 iterb 固定 `.iterx/build` 增量编译并写 build/receipt.json 与许可证提示；支持 `--with-sim` 同进程预准备仿真产物（`toolchain/compile`、`toolchain/libraries` 与 `sim/iterb-sim` 均按需懒加载，桥接新鲜回执与参数错误路径免加载 `@iterx/builder`）。
check.mjs: `iterx check` 整项目一致性检查，委托 verify.mjs 执行 `iterx verify project`。
create.mjs: `iterx create` 项目脚手架创建入口，按模板与板型生成标准工程目录（按需懒加载 `core/boards` 与 `project/scaffold`，并行执行 `recipeAdoptions` 目录采用，重导出 `harness.mjs` 的公共函数保持兼容）。
harness.mjs: 零 cli-core 顶层依赖的 harness 与 MCP 配置轻量叶子（`whichOnPath`/`mcpServer`/`mcpConfigProblems`/`parseScaffoldArgs`/`parseHarnesses`/`harnessFiles`/`writePlan`/`readManifest`/`skippedWarnings`/`summaryText`，仅生成 codex harness 时按需加载 cli-core `CODEX_SHELL_FALLBACK_RULES`），供 `setup.mjs`、`doctor.mjs` 与 `create.mjs` 复用。
deliver.mjs: `iterx deliver check|ai-prepare|confirm|ai-verify|reset` 最终交付前双轨强阻断门禁入口（A 组 7 项清单 + B 组网络焊盘/未核实焊盘/网表变更风险）；`check` 输出双轨状态与证据摘要，`ai-prepare` 只读返回单目标或 `--all` 批量查证上下文（指纹、findings、排针核对清单、板级上下文、availableAssets 与本机可读绝对路径 `localFiles`），`confirm` 仅限人类（cli-user），`ai-verify` 走宿主 `project:submit-delivery-ai-verification` 或离线同源 `cli-core`（固定 cli-ai），`reset` 支持 `--target`/`--item` 与 `--track <human|ai|all>`；所有 JSON 信封均携带 mode（online | offline），任一未过项退出码 4；`--offline` 路径按需跳过 `bridge/workspace` 加载。
dev-verify.mjs: `iterx dev-verify` 开发期一站式联检入口，串联 `check -> build -> sim` 与可选只读 `board`/`assembly` 摘要检查（`core/boards` 与各阶段命令均按需懒加载）。
devices.mjs: `iterx devices` 串口设备枚举与 VID:PID 板卡识别匹配（参数校验后再按需懒加载 `toolchain/iterb`）。
doctor.mjs: `iterx doctor` 环境体检（Node、ITERX_HOME、登录态、package.json/lockfile 与 node_modules/@iterx/builder 对齐检查 iterb-package（识别 github:iterxlab/iter-builder#(main|dev) 钉住源与 semver）、iterb 实现身份与板卡仿真能力；经 `toolchain/iterb-meta` 命中磁盘缓存的 runtimeInfo 与并行已装平台扫描免加载 `@iterx/builder` 与 `cli-core`，经 `parts/cache-meta` 的 `readCacheSummaryFast` 读轻量 sidecar 头部，按需懒加载 `toolchain/iterb`、`parts/cloud`、`parts/bundle` 与轻量 `harness.mjs` 的 `mcpConfigProblems`，并行探测工具链/网络/桥接）。
feedback.mjs: `iterx feedback report` 向 IterxAI 留言板提交问题或能力缺口（与 MCP report_issue 共用）。
flash.mjs: `iterx flash` 烧录入口，严格核对 build/receipt.json 的 sha256 与板卡匹配（`toolchain/iterb` 与 `core/boards` 均按需懒加载，参数错误/回执缺失过期路径免加载 `@iterx/builder`）。
index.mjs: 命令唯一注册表、零依赖元数据快表导出（COMMAND_META / getCommandMeta / listCommandMeta）与按需动态加载器，被 CLI 分发器、帮助系统与 MCP 工具表共同消费。
init.mjs: `iterx init` 就地把现有目录初始化为 IterxAI 工程（保留已有文件，除非 --force；直接消费轻量 `harness.mjs`，按需懒加载 `create.mjs`）。
login.mjs: `iterx login` 设备码 RFC 8628 登录与轮询续传（含 logout 共用实现）。
logout.mjs: `iterx logout` 撤销当前 CLI 会话并清理本地凭据与鉴权缓存。
mcp.mjs: `iterx mcp` 启动 stdio JSON-RPC 2.0 MCP 服务器或列出工具清单。
meta.mjs: 37 个命令的零依赖静态元数据快表（name/summary/usage/subcommands），供 `--help`/`help <cmd>` 与 MCP `get_help` 零模块加载响应，由 test/usage-hints.test.mjs 守卫与各命令导出一致。
monitor.mjs: `iterx monitor` 有界串口监听，支持 --until 正则匹配与 --timeout 超时退出（参数校验后再按需懒加载 `toolchain/iterb`）。
netlist.mjs: `iterx netlist connect|disconnect|pins` 接线辅助，锁内执行接线 v2 迁移与针脚校验（`pins` 优先走 `project/pins-fast` 零 cli-core 快路径并裁剪 loadProject 读取，目录针脚回退、`project/connect` 与 `project/migrate` 按需懒加载）。
open.mjs: `iterx open` 拉起或连接桌面端并在窗口中打开当前工程。
parts.mjs: `iterx parts search|get|batch-search|batch-get|sync|add|remove` 元件检索（支持 L1 进程内缓存、L2 紧凑检索 sidecar `*.search-index.json` 与单件字节偏移 sidecar `*.get-index.json`）、批量查件、同步、采用与原位替换（子命令用法错误定向提示；`project/load`、`project/migrate`、`parts/service`、`parts/bundle` 与 `core/boards` 按子命令懒加载）。
preview.mjs: `iterx preview` 在桌面端或无窗口运行时提供项目预览与指定阶段路由（ITERX_NO_BRIDGE=1 跳过桌面桥接直接回落无头运行时，CLI-068）。
project.mjs: `iterx project write|patch|delete|mutate` 规范项目文件事务写入口，经桥接或运行时提交。
publish.mjs: `iterx publish` 社区首发与不可变版本追加（工程快照、封面/图库/正文图片去重上传与附件流式上传；未传 --notes 且 manifest.description 命中起步模板占位需求时按需懒加载 `project/scaffold` 告警并回退项目名摘要；缺少互动三维预览时在干跑和实发中提醒；未提审草稿可复用同名版本继续提审）。
pull.mjs: `iterx pull` 拉取社区已发布作品版本为新本地工程并按需懒加载 `project/migrate` 执行接线 v2 迁移。
record.mjs: `iterx record start|status|stop` 桌面端项目窗口录屏控制。
render.mjs: `iterx render` 确定性静态接线 SVG 导出与摘要。
rules.mjs: `iterx rules [topic]` 输出随包生成的硬件/固件/交付规则与项目文件契约（仅 topic=firmware 时按需懒加载板卡与 cli-core 库表）。
runtime.mjs: `iterx runtime status|install|stop` 无窗口桌面运行时管理。
setup.mjs: `iterx setup` 仅写入指定 AI harness（codex/claude/trae/workbuddy）规则与 MCP 配置（直接消费轻量 `harness.mjs`，免加载 `core/boards` 与非 codex 路径的 cli-core）。
sim.mjs: `iterx sim run|preview-tests|facts|devices|capabilities` 仿真入口；run 在桌面在线且声明 sim.scenario 时委托无窗口场景服务（desktopScenarioTimeoutMs 按 simScenarioStepMs 与醒着预算计算并受 Node 32 位上限 0x7fff_ffff 封顶），本地在写锁内迁移后调 iterb-sim；preview-tests 与 facts 经工作区 IPC 分别调 project:preview-simulation-tests 与 project:simulation-facts 只读校验草稿与查询可观测清单（`toolchain/iterb`、`sim/iterb-sim`、`project/migrate`、`bridge/workspace` 与 `cli-core` 均按子命令懒加载）。
status.mjs: `iterx status` 只读工程状态摘要（选型、网表摘要对齐、回执新鲜度、板卡身份与 PCB 成板透明状态 boardStatus/traceCount/jlcReady/pcb；使用 `core/boards-meta` 轻量板卡摘要与 `project/selection-digest-fast` 零 cli-core 选型摘要快路径，仅在非 fresh/非规范形状时按需懒加载 cli-core `selectionConnectionSourceDigest`，跳过未使用的 constraints/companions/snapshots 磁盘扫描）。
sync.mjs: `iterx sync` 锁内迁移旧接线并同步端点 ID、selectionDigest 与固件库锁（非 dry-run 先用 `findProjectRoot` 定位根，消除锁外重复全量读盘；`project/migrate`、`project/sync` 与 `cli-core` 按需懒加载）。
tool.mjs: `iterx tool list|run` 调用桌面桥接公开工具（拒绝绕过 verify 的 verify_iterx_project 直接调用），并导出完整的 STANDALONE_EQUIVALENT 映射（含 `prepare_delivery_verification` / `submit_delivery_ai_verification`）将 chat-thread-only 桌面工具导向对应独立 iterx 命令。
toolchain.mjs: `iterx toolchain ensure` 独立预装板卡平台、编译器、烧录串口工具与锁定库闭包（参数与板卡校验后再按需懒加载 `toolchain/iterb` 与 `toolchain/libraries`）。
verify.mjs: `iterx verify <target>` 正式验收入口（结论与退出码唯一由 cli-core verificationDecision 决定）与 `iterx verify simulation --trial [--test-ids <id,...>]` 非回执仿真试跑入口（经 project:trial-simulation 执行，不写正式回执、不改重复失败账本；`bridge/project-verify` 与 `cli-core` 均在参数与项目根校验后再按需懒加载）。
whoami.mjs: `iterx whoami` 查询当前凭据对应的 IterxAI 账号状态（豁免登录关卡）。
work.mjs: `iterx work categories|show|edit|delete` 社区分类查询、作品资料编辑重提审与带确认删除清理。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
