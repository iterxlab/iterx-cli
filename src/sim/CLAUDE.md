# sim/
> L2 | 父级: ../../CLAUDE.md

成员清单
iterb-sim.mjs: 本机仿真唯一执行编排；组装运行网表 loadRuntimeNetlist（shared assembleRuntimeNetlist 注入本机读取与采用快照；网表不存 part_model/part_pins（设计二），由 shared 采用身份从 选型/ 整段补回；sim run 命令在写锁内先做接线 v2 迁移）、prepareProjectRun 交 cli-core prepareIterbProjectRun 得到电路/控件/提示（与桌面运行服务开会话同一入口，三针有源按键模块没有目录 pull 事实时须在 design/constraints.json 声明 digitalInputs，与桌面一致）、校验 SimScenarioPlan；受控时钟引擎向 cli-core runIterbScenario 注入 iterb 构建与仿真端口，用 cli-core scenarioPlanJudges 守护仅 observe 计划不改写或清空重复失败账本并标 judged:false，重复失败停止阈值对齐 cli-core REPEATED_FAILURE_STOP_COUNT（2），墙钟引擎（如经典 ESP32 QEMU，clock.controlled=false）对带判据的 --plan/--scenario 在构建前毫秒级前置拒绝（SIM_SCENARIO_REJECTED），对无判据自由运行（mode='free'）走 runWallClockFree（含 ROM/二级引导预算 WALL_CLOCK_BOOT_ALLOWANCE_MS）直接施加初始供电做冒烟仿真并保留串口、boot.setup、屏幕文本与外设输出（CLI-052）；scenarioText 是本地与桌面两条路径共用的人读摘要，并通过 cli-core simRhythmSpecText 格式化 runs/changes 节奏断言失败文案。
repeat-ledger.mjs: cli-core createVerificationRepeatLedger 的文件端口，与桌面端共用 .iterx/verification-repeat-failures.json 与连续失败 REPEATED_FAILURE_STOP_COUNT（2）次停止闸门。
legacy-scenario.mjs: 将旧版 YAML/JSON 仿真场景精确转换为 SimScenarioPlan，对无法等价表达的旧指令返回 SCENARIO_UNCONVERTIBLE。
scenario.mjs: 旧版仿真场景结构校验、时长解析与按键/引脚/串口步骤规范化。
yaml.mjs: 无外部依赖的 YAML 1.2 核心子集解析器，保留串口原始标量文本且隔离原型键。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
