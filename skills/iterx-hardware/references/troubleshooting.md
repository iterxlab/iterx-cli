# 错误码排查

<!-- 错误码排查：按 error.code 前缀归类给出处理原则；具体下一步永远以信封里的 error.fix 为准。test/help.test.mjs 保证源码中的错误/告警码都列在本文件。 -->

总原则：
1. **先照 `error.fix` 做。** 它是针对这次失败生成的具体命令或修改。
2. 按退出码决定改什么：`1`/`4` 改项目文件，`3` 只补环境、不改项目，`2` 看 `iterx help <cmd> --json`。
3. 同一失败没有新证据时不要重复调用。连续两次失败就停下，把 `error.code`、`message` 和 `fix` 原样告诉用户。
4. `warnings` 表示命令已经执行完成，记录风险后继续即可。

## 用法与命令

| 码 | 处理 |
|---|---|
| `USAGE`、`UNKNOWN_COMMAND`、`UNKNOWN_HARNESS`、`UNKNOWN_RECIPE`、`RULE_TOPIC_INVALID`、`COMMAND_LOAD_FAILED`、`INTERNAL` | 跑 `iterx help <cmd> --json` 修正参数。字符串选项缺值（如 `--timeout` 结尾）也是 `USAGE`；以 `-` 开头的值写成 `--opt=-x`。`COMMAND_LOAD_FAILED` 是安装损坏：请用户重装 `npm i -g github:iterxlab/iterx-cli`。`UNKNOWN_COMMAND` 会在 `details.suggestions` 里给出相近的命令。`INTERNAL` 加 `--verbose` 复现一次，再把堆栈告诉用户 |
| `PATH_NOT_FOUND`、`FILE_NOT_FOUND`、`NOT_A_DIRECTORY`、`FILE_TOO_LARGE` | 路径或文件不对，确认后重试 |
| `CONFIRMATION_REQUIRED` | 不可逆写操作缺少显式确认（如 `iterx work delete` 未传 `--yes`，退出码 2）：先用 `--dry-run` 确认目标作品，征得用户明确同意后加 `--yes` 执行 |

## 项目文件（退出码 1 / 4，修项目）

| 码 | 处理 |
|---|---|
| `PROJECT_NOT_FOUND`、`NOT_A_PROJECT`、`NO_PROJECT` | 进入项目目录、加 `--cwd <dir>`，或用 `iterx create` 新建；`iterx preview` 不在项目里时已打开工作台首页（`NO_PROJECT` 只是警告），要直达项目就传路径 `iterx preview <dir>` |
| `PROJECT_EXISTS`、`FILES_EXIST` | 目标目录已有文件。换一个目录；只有用户同意覆盖时才加 `--force` |
| `MANIFEST_INVALID`、`MANIFEST_UNAVAILABLE`、`SELECTION_MISSING`、`SELECTION_INVALID`、`SELECTION_UNAVAILABLE`、`NETLIST_MISSING`、`NETLIST_INVALID`、`NETLIST_UNAVAILABLE`、`FILE_INVALID`、`SOURCE_MISSING`、`SOURCE_FILES_IGNORED` | 按 `iterx rules <topic> --json` 的合同修对应文件，只改 `details` 指出的位置 |
| `PART_ADD_FAILED`、`PART_REMOVE_FAILED`、`PART_REF_NOT_FOUND`、`REF_IN_USE`、`REF_INVALID`、`PARTS_ADOPT_UNAVAILABLE`、`PART_REPLACE_PIN_UNMAPPED`、`PART_REPLACE_CONSTRAINTS_INVALID`、`ADOPTION_SNAPSHOT_INVALID`、`PART_PINS_MISSING`（warn） | `iterx parts add/remove` 的失败与提示。`REF_IN_USE`：位号已是别的元件，换 `--ref`、加 `--replace` 原地替换或先 `iterx parts remove <REF>`；`PART_REPLACE_PIN_UNMAPPED`：`--replace` 只按“同 id 针脚，否则新件上唯一同功能针脚”改写网表与约束，`details.unmapped` 列出对不上的旧针脚，什么都没写——先 `iterx netlist disconnect` 这些针脚并删掉约束里对它们的引用，或换一个针脚对得上的件；`PART_REPLACE_CONSTRAINTS_INVALID`：换件要改写 `design/constraints.json` 的针脚引用，先按 `iterx check` 修好它；`ADOPTION_SNAPSHOT_INVALID`：`选型/<part>/part.json` 读不了，重新 `iterx parts add <id> --ref <REF>`；`PART_REF_NOT_FOUND`：项目里没有该位号；`PARTS_ADOPT_UNAVAILABLE`：只有离线目录，先 `iterx parts sync` 下载云端元件库；`PART_PINS_MISSING`：目录没有这个件的针脚表，件照留（不要悄悄换件），按模块丝印接线并告诉用户，连线时 `NETLIST_PIN_UNVERIFIED` 同理 |
| `NETLIST_UNKNOWN_PIN`、`NETLIST_UNKNOWN_REF`、`NETLIST_PIN_AMBIGUOUS`、`NETLIST_PIN_MULTI_NET`、`NETLIST_DUPLICATE_NET`、`NETLIST_PIN_FORMAT`、`NETLIST_PIN_NOT_CONNECTED`、`NETLIST_KIND_INVALID`、`NETLIST_KIND_CONFLICT`、`NETLIST_NET_TOO_SMALL`、`NETLIST_PIN_UNVERIFIED`、`NETLIST_SIGNAL_MISMATCH`（warn） | `iterx netlist connect/disconnect` 的失败与提示（`NETLIST_SIGNAL_MISMATCH`：新针脚的信号名与它并入的网络不符，多半接错，用 `netlist disconnect` 撤回）：回执 `error.message` 已列出该元件全部针脚和最近候选，按它改写 `REF.PIN`；一个针脚只能属于一个网络，先 `iterx netlist disconnect`；要往已有网络加针脚，用同一个 `--name` |
| `RECIPE_ADOPTION_SKIPPED`、`RECIPE_ADOPTION_PARTIAL`、`RECIPE_PINS_NOT_IN_CATALOG`、`RECIPE_PART_FACTS_MISSING`（warn） | `iterx create` 的起步工程没能完整按目录采用元件：目录没同步/离线、目录查不到、配方针脚与目录不符或目录缺针脚表。工程照建（退回静态写法），按警告里的 fix 先 `iterx parts sync` 再对每个件 `iterx parts add <id> --ref <REF>` |
| `CHECK_FAILED` | 旧版 iterx 的本地校验码；现在 `iterx check` 未通过报 `PROJECT_VERIFICATION_FAILED` 等（退出码 4）：按 `data.report.checks[]` 定点修改，再 `iterx check` |
| `UNKNOWN_COMPONENT`、`UNKNOWN_PART_PIN`、`ENDPOINT_UNBOUND`、`DUPLICATE_PIN_BINDING`、`NET_UNDERCONNECTED`、`COMPONENT_UNCONNECTED`、`DUPLICATE_NETWORK_NAME` | 网表问题。pin id 重新从 `iterx parts get <id> --facts pins` 逐字复制，每条 net 至少两个端点 |
| `SELECTION_BOARD_AMBIGUOUS`、`SELECTION_DIGEST_FAILED`、`NETLIST_SOURCE_STALE`、`SYNC_WRITE_FAILED` | 在 selection 里写明确的主控 `boardId`，然后跑 `iterx sync` |
| `DEPENDENCY_UNTRUSTED` | selection 的 `driver_library` 不在桌面端固件 registry 库表里，或名字对了但版本不是表里钉死的那一个：sync 不会锁它。改成 `iterx rules firmware --json` 的 `data.libraries` 里的库并写它钉死的版本，或用 `data.directDrivers` 的无库直接驱动，再 `iterx sync` |
| `DEPENDENCY_UNDECLARED` | 桌面端同一份依赖闸门拒绝了 `src/main.ino` 的某个 `#include`（`details.issue.code`）：`LIBRARY_NOT_LOCKED`/`CLOSURE_NOT_LOCKED`/`LOCK_MISMATCH` → `iterx sync`（按 #include 补 registry 精确锁与依赖闭包）；`LIBRARY_EXCLUDED`、`ARCHITECTURE_UNSUPPORTED`、`BUILTIN_UNAVAILABLE`、`HEADER_UNAVAILABLE` → 按消息换成 registry 库或无库直接驱动（`iterx rules firmware --json`），不要换板或删需求绕过 |
| `FIRMWARE_SPEC_INVALID` | `iterx.json` 的 `firmware.dependencies` 不是 registry 精确锁的形状：跑 `iterx sync` 重写，不要手写锁 |
| `PROJECT_WIRING_MIGRATED`、`DESIGN_PIN_SIGNAL_DROPPED_BY_MIGRATION`、`WIRING_V2_ROUTING_DROPPED`、`WIRING_V2_PROTOCOL_PIN_NOT_MIGRATED`、`WIRING_V2_MIGRATION_BLOCKED`（warn） | 本地写命令（sync、parts add/remove、netlist connect/disconnect、build、sim run）与 `iterx pull` 先把旧项目一次性升级到接线 v2（网表是唯一接线真相，与桌面打开项目同一函数，原件在 `.iterx/migrations/wiring-v2/`）。`PROJECT_WIRING_MIGRATED`：升级完成，旧编译/仿真/验收证据作废一次，重跑 build/sim/verify；`DESIGN_PIN_SIGNAL_DROPPED_BY_MIGRATION`：有信号换算不了被移出约束，按 `.iterx/migrations/wiring-v2/unresolved-signals.json` 用同一 id 重新声明 `{id, net:{componentRef, partPinId}, controllerRef, function, …}`，否则验收判 failed；`WIRING_V2_ROUTING_DROPPED` 同理补 `routing[].net`；`WIRING_V2_PROTOCOL_PIN_NOT_MIGRATED`：选型协议引脚建议已删且没落成 `preferredPinId`，需要时在对应信号上写；`WIRING_V2_MIGRATION_BLOCKED`：网表读不了，先修网表再重跑 |
| `BOARD_UNKNOWN`、`UNKNOWN_BOARD`、`BOARD_UNSUPPORTED`、`BOARD_UNVERIFIED`、`RECIPE_BOARD_UNSUPPORTED`、`RECIPE_PARTS_UNVERIFIED` | 用 `iterx rules firmware --json` 查精确的板卡 id |
| `PROJECT_LOCKED` | 另一个进程（本地 iterx build/sync/flash 快照，或桌面端/运行时的写队列：页面保存、成板、项目事务）正在写这个项目（`.iterx/project.lock`，三方同一把锁）。等它结束再重试；只有确认没有 iterx 与桌面端在写时才删除该锁文件 |

## 项目事务（`iterx project write|patch|delete|mutate`，`status=error` 表示整批都没写）

| 码 | 处理 |
|---|---|
| `BAD_REQUEST` | 载荷不符合宿主的条目合同（退出码 2）：按 `error.message` 里的字段路径改 JSON（write `{files:[{path,content}]}`、patch `{patches:[{path,json_edits}]}` 或 `{patches:[{path,oldText,newText}]}`、delete `{paths:[...]}`），整批重交 |
| `AI_EDIT_POLICY_BLOCKED` | 项目 `iterx.json` 还不是 `editMode: code_driven`：在桌面端打开一次项目（`iterx open <dir>`）完成归一后重试 |
| `SELECTION_EXCEPTION_REFUSED_BY_USER`、`PRODUCT_CANDIDATE_INCREMENTAL_REQUIRED`、`PROJECT_PART_RECEIPT_*` | 写入前处理拒绝（`details.stage: preprocess`）：照 `error.fix` 改（去掉用户拒绝的分立器件；外壳候选按 id 增量改；CLI 不支持回执占位符，写完整 `project_part`） |
| 事务失败码（`SELECTION_SCHEMA_INVALID`、`PATCH_*`、`JSON_EDIT_*` 等）、`PROJECT_MUTATION_FAILED` | `details.stage: transaction`，整批未提交：按 `details.path`/`details.failure` 修那一处后整批重交。`details.failure.transaction.state = rollback_incomplete` 时不要重试，先按 `recoveryDirectory` 人工恢复并告诉用户 |
| `DESKTOP_TOO_OLD` | 正在运行的桌面端没有声明桥接能力 `project.mutate`：请用户更新桌面端，或退出桌面端让 iterx 改用 IterxAI 运行时 |
| `WORKSPACE_CHANNEL_UNSUPPORTED` | 运行时（或桌面端网页宿主）版本早于这项能力：`iterx runtime stop` 后 `iterx runtime install --json` 装新版，或更新桌面端 |
| `CANCELLED` | 提交前被取消，没有写入：原样重交即可（同一 `--request-id` 幂等） |

## 正式验收（`iterx verify <target>`，退出码 4 为未通过）

| 码 | 处理 |
|---|---|
| `PROJECT_VERIFICATION_FAILED` | 确定性错误：按 `data.report.checks[]` 的 resolution 用 `iterx project patch` 修事实后重验 |
| `PROJECT_VERIFICATION_BLOCKED` | 缺输入或环境：补齐回执指出的缺口，不降低需求与验收条件 |
| `PROJECT_VERIFICATION_PARTIAL` | 只验证了一部分（如需求输出没被断言、`--require-simulation-change false`）：按 `uncovered_outputs`/`requirement_coverage` 补断言后重验，或如实报告部分验证 |
| `PROJECT_VERIFICATION_UNVERIFIABLE` | 没有失败，但部分检查因引擎/元件库能力无法验证（`data.report.unverifiable` 列原因码）：逐项告诉用户，不改项目、不换元件、不重复验证 |
| `PROJECT_VERIFICATION_REPEATED_FAILURE_STOP`、`PROJECT_VERIFICATION_REPEATED_FAILURE_REFUSED` | 同一失败已到停止次数，或没有任何改动又重验：停下，按 `data.report.repeated_failure` 如实汇报 |
| `PROJECT_VERIFICATION_ASSERTION_PROPERTY_UNKNOWN` | 断言写了元件没有的属性（不是行为失败）：按回执列出的可断言属性改写后重验 |
| `PROJECT_VERIFICATION_TARGET_REQUIRED` | target 不对（退出码 2）：`iterx help verify` 列出的目标之一 |
| `VERIFY_REPORT_INVALID`、`TRIAL_RESULT_INVALID` | 桌面端或运行时交回的验收回执或仿真试跑回执不是这版 iterx 认得的类型化结构（版本不匹配，退出码 3）：更新桌面端，或 `iterx runtime install` 装协议匹配的运行时后重试 |
| `VERIFY_TIMEOUT` | 验收在 `--timeout`（默认 21 分钟）内没结束，iterx 已请宿主取消（退出码 3，`data.report` 是取消时已形成的回执）：确认编译/仿真没卡住后用更大的 `--timeout` 重跑 |
| `WORKSPACE_CHANNEL_UNSUPPORTED` | 正在用的 IterxAI 运行时版本早于这项能力（没有 `project:verify` / `project:trial-simulation` / `project:preview-simulation-tests` / `project:simulation-facts` 等通道）：`iterx runtime stop && iterx runtime install --json` 后重试 |
| `DESKTOP_TOO_OLD`（verify） | 桌面端在运行但没有 `project.verify-report`（这版 iterx 需要的验收能力）：请用户更新桌面端，或退出桌面端让 iterx 改用运行时 |
| `DESKTOP_WINDOW_UNAVAILABLE`、`PROJECT_NOT_ACTIVE`、`TOOL_RESULT_UNCONFIRMED` | 桌面端没能在显示该项目的窗口里运行目标动作（退出码 3）：`iterx open <dir> --json` 后重试；`TOOL_RESULT_UNCONFIRMED` 先 `iterx status --json` 读回状态再决定是否重跑 |

## 成板（`iterx board generate`，退出码 4 为门禁未过，板图照常保存）

| 码 | 处理 |
| --- | --- |
| `PROTOTYPE_REQUIRED`、`PROTOTYPE_DRAFT_SAVE_REQUIRED` | 需求、方案、网络、约束、固件目标或元件变了，初版回执过期：`iterx board generate --mode prototype --json` 重新采用，再 `iterx board generate` |
| `BOARD_INPUT_UNCHANGED` | 上次布线未完成且输入没有变化：调整约束/摆放，先 `iterx board generate --mode plan --planning-placement adjust --outline-scales "[1.05,1.1,1.2]"` 比较缩放候选，或改元件/规则后重跑 |
| `FIRMWARE_EVIDENCE`（warn） | 非阻断事实提醒（旧版 `FIRMWARE_REVALIDATION_REQUIRED` 硬门禁已取消）：说明当前固件编译/仿真证据状态，不阻断成板与制造文件生成 |
| `PLACEMENT_CONSTRAINTS_INFEASIBLE`、`PROTOTYPE_FAILURE_REUSED` | 板框尺寸或摆放约束下未找到可行摆放候选（重跑相同输入会直接返回上次结论）：先跑 `iterx board generate --mode plan --outlines-file outlines.json --planning-placement search` 只读比较候选板框，调大 `design/constraints.json` 的 `boardOutline` 或放宽摆放约束后，再跑 `iterx board generate --mode prototype --prototype-placement search` |
| `JLC_PREFLIGHT_FAILED`、`AUTOROUTE_PREFLIGHT_FAILED`、`PROTOTYPE_BLOCKED`、`BOARD_ROUTING_REJECTED`、`BOARD_GENERATION_FAILED`、`unverified-pad-geometry`、`web-pad-geometry-unconfirmed` | 设计/制造门禁：按 `error.details.errors` / `targets` 与 `data.blockingIssues` 逐条修网表、约束或板框（`unverified-pad-geometry` 表示所选 SKU 焊盘坐标尚未实测确认，可补实测焊盘后 `--mode prototype --prototype-placement adjust` 或停在 `--mode layout`；`web-pad-geometry-unconfirmed` 表示网络来源焊盘需用户在桌面打板页显式确认后 `--resume-manufacturing`），不要改需求绕过 |
| `WORKSPACE_SESSION_FAILED`、`WORKSPACE_IPC_FAILED`、`RUNTIME_*`、`DESKTOP_TOO_OLD` | 成板/装配引擎所在的桌面端/运行时不可用：`iterx runtime status --json`；必要时 `iterx runtime stop` 后重试，或更新桌面端 |

## 三维外壳与装配（`iterx assembly`，退出码 4 为门禁/干涉未过）

| 码 | 处理 |
| --- | --- |
| `ASSEMBLY_CHECK_FAILED`、`SHELL_FIT_CONFLICT` | `iterx assembly generate` 发现真实干涉或壳体冲突（`error.details.conflicts`）：按冲突对象与 `suggestedAction` 调整 `cad/**/*.mjs` 内腔、开孔或安装关系，先 `--preview` 复验通过再正式提交 |
| `STANDARD_PART_FAMILY_UNKNOWN` | `iterx assembly standard-parts --id <family-id>` 找不到该标准件族（退出码 4）：若传入的是几何形状名（`shape`），错误详情会自动返回 `details.candidateIds` 候选族 ID 列表；也可先跑 `iterx assembly standard-parts --query <关键词> --json`（或按 `--category` 15 类筛选）查可用标准件族 id |
| `CAD_CODE_*`、`PRODUCT_*`、`INSTALLATION_INTENT_MANAGED` | Replicad 代码语法/求值错误、设计源 Schema 错误、`contextHandle` 过期，或误用 `project write` 直接写受管的 `design/mechanical-relations.json`：先看 `iterx rules assembly`，通过 `iterx assembly generate` 的 `design.mechanicalRelations` 提交配合选择与关系，跑 `iterx assembly prepare --json` 取最新 `contextHandle` / `cadFactsDigest` 后修正重交 |

## 元件目录

| 码 | 处理 |
|---|---|
| `PARTS_CATALOG_SYNCING`、`PARTS_CATALOG_STALE` | 跑 `iterx parts sync --json` 后重查（整包下载，要么完整可用、要么沿用旧版） |
| `PARTS_LOGIN_REQUIRED` | 云端元件库需要登录：请用户运行 `iterx login`（换了 `ITERX_API_BASE` 要在新地址重新登录）；期间 auto 源回退离线目录 |
| `PARTS_CATALOG_UNPUBLISHED`、`PARTS_CATALOG_UNTRUSTED` | 该后端还没有发布签名元件库，或下载的包签名/哈希不符；不要绕过，换 `ITERX_API_BASE` 或用 `--source local` |
| `PARTS_BUNDLE_INVALID` | `ITERX_CATALOG_V5_BUNDLE` 指向的本地制作验证包读不到 manifest.json 或核验不通过（数据文件与清单不符、记录不合规），整包拒收、不回退别的来源：重新解压/下载该版本目录，或去掉该变量（或设为 `remote`）改用云端 |
| `PARTS_CLOUD_DISABLED` | `ITERX_CATALOG_V5_BUNDLE` 设成了 off/none/0/false 或 URL，云端元件库被关闭（auto 改用离线目录）：要用云端就去掉该变量或设为 `remote` |
| `PARTS_API_UNAVAILABLE`、`PARTS_LOOKUP_UNAVAILABLE`、`PARTS_SOURCE_MISSING` | 网络或数据源问题。检查网络后重试，或加 `--source local` |
| `PART_NOT_FOUND`、`NO_MATCH` | id 必须逐字取自本轮 `search` 结果。换一种说法再搜，最多两组不同的关键词 |
| `PARTIAL_MATCH`（warn） | 告警里列出的词，全库没有任何型号以它为名称/别名/芯片/子类/规格，结果只按其余词排。去掉或换掉这些词（写芯片型号或更短的中文词）再搜；仍然没有就当库里没有这类件，不要把部分命中当成满足需求 |
| `AUTO_FEEDBACK`（info） | iterx 已把这个已知缺口（搜不到元件、板型无模板、引擎能力限制、同一工具连续失败 3 次）自动记到留言板 → 不要再 `report_issue`，直接继续原任务；`ITERX_AUTO_FEEDBACK=0` 关闭 |

## 工具链与编译（退出码 3 只补环境）

| 码 | 处理 |
|---|---|
| `TOOLCHAIN_CORE_MISSING`、`DEVICES_FAILED`、`BUILD_TOOLCHAIN_FAILED`（iterb 平台、编译器或上传工具准备失败，多为网络）、`LIBRARY_INSTALL_FAILED` | 跑 `iterx toolchain ensure --board <id> --json`。还不行就跑 `iterx doctor --json` |
| `BACKEND_DIFFERS`（告警） | 记录下来继续。用的不是 iterx 管理的那份工具链，结果可能和桌面端不一致 |
| `LIBRARY_MISSING`、`LIBRARIES_REQUIRED` | 锁定的库（`iterx.json` firmware.dependencies 的精确闭包）还没装进 iterb 版本库：跑 `iterx toolchain ensure --board <id> --json`（`build` 联网时也会按需装） |
| `BUILD_FAILED` | 读 `details` 里的编译器输出，按“文件:行”定点修改 |
| `COMPILER_WARNING`、`FLASH_NEARLY_FULL`（告警） | 记录下来；Flash 空间将满时告诉用户 |
| `BUILD_MISSING`、`BUILD_ARTIFACT_MISSING`、`RECEIPT_MISSING`、`RECEIPT_INVALID`、`RECEIPT_STALE`、`RECEIPT_NOT_UPDATED`、`LOCAL_RECEIPT_FAILED` | 重新跑 `iterx build`。**不要手改 `build/`** |
| `TOOLCHAIN_BUSY`、`LOCK_TIMEOUT` | 另一个 iterx 进程正在下载/安装同一组件（或持有同一把锁）。等它结束后重跑原命令；持锁进程已退出的锁会自动回收，不要手动删 |
| `ITERB_RUNTIME_INCOMPATIBLE` | CLI 随带的 iterb 不报 `iterb.runtime/1` 身份或缺必需能力（build.lockedLibraries、simulation.artifact、simulation.capabilities.v1、simulation.seed、simulation.deepSleep、simulation.restarts、signal.abort）：安装损坏或版本不配，请用户重装 `npm i -g github:iterxlab/iterx-cli` |

## 仿真

| 码 | 处理 |
|---|---|
| `SIM_ASSERTION_FAILED`（退出码 4） | 看 `data.scenario.steps[].assertions` 的 expected / actual / reason 与 `data.scenario.serial`，判断是固件错、接线错还是计划写错（断言要忠实于需求），然后定点修改。同一断言同样观测值连续失败 2 次就停下按需求核对 |
| `SIM_SCENARIO_REPEATED_FAILURE_STOP`、`SIM_SCENARIO_REPEATED_FAILURE_REFUSED`、`SIM_SCENARIO_UNCHANGED_RERUN_REFUSED`（退出码 4）；桌面端执行时为 `SIMULATION_SCENARIO_REPEATED_FAILURE_STOP`/`SIMULATION_SCENARIO_REPEATED_FAILURE_REFUSED` | 同一断言已同样失败 2 次（与桌面端同一账本 `.iterx/verification-repeat-failures.json`）：立即停止改固件或断言重试，按 `data.repeatedFailure.honest_report` 如实汇报；之后同一断言在断言或需求（`docs/00-requirement.md`）有依据地修改前会被拒绝执行。不要把观测值反填成期望 |
| `SIM_FACTS_INVALID`、`SIM_PREVIEW_INVALID`、`SIM_TESTS_PREVIEW_FAILED` | `iterx sim facts` / `iterx sim preview-tests` 失败：`SIM_FACTS_INVALID`/`SIM_PREVIEW_INVALID`（退出码 3）是桌面端或运行时返回了协议不匹配的载荷，更新桌面端或 `iterx runtime install` 重试；`SIM_TESTS_PREVIEW_FAILED`（退出码 1）是 `simulationTests` 草稿未通过写入合同校验，按 `error.details.failure` 修正后重新 `iterx sim preview-tests` |
| `REPEAT_GATE_UNAVAILABLE`、`REPEAT_RECORD_FAILED`（告警） | 重复失败账本读不了或写不进（文件损坏、权限）：本次照常运行但没有计入/没有拦截，如实告知；修好 `.iterx/` 的权限后重跑 |
| `SIMULATION_SCENARIO_FAILED`、`SIMULATION_SCENARIO_BLOCKED`、`SIMULATION_ASSERTION_PROPERTY_UNKNOWN`（桌面端执行 `sim run --plan` 时） | 桌面端在线时计划交给桌面无窗口场景服务（`data.via:"desktop"`），含义同 `SIM_ASSERTION_FAILED` / `SIM_SCENARIO_BLOCKED` / 断言写了不存在的属性；`--local` 在本机跑 |
| `SIM_SCENARIO_BLOCKED`（退出码 4） | 结论是“无法验证”：原因码写在 `reason`（联网边界、输出不可观测等）。如实报告这一项，需要时真机验证；不要为让仿真通过改需求或加只为观测的行为 |
| `SIM_FIRMWARE_NOT_REACHED_SETUP`、`SIM_FIRMWARE_RESTARTED`、`SIM_FIRMWARE_FAULT`（退出码 4） | 固件跑了但这一跑无效（与桌面验收诊断同名，`details.rejection` 是桌面同一原因码）：没进 setup()（卡在引导或全局构造函数）、意外重启/崩溃（时刻、panic 原因与 pc）、模拟器因固件 CPU 故障停机（时刻、故障原因、pc 与回溯，运行停在那一刻，之后的步骤没走到）→ 按 `details.reason` 里的原因、pc 与回溯修固件后重跑；不要改断言、接线或需求来迎合 |
| `SIM_AWAKE_BUDGET_EXCEEDED`（退出码 4） | 主控深睡被快进时开销按醒着时间计：固件单步醒着超过 300 s 或整跑超过 600 s，这一跑被停在中途（`details.rejection` 为 `scenario-awake-budget-exceeded`，`details.awake` 是醒着/快进睡眠毫秒），之后的断言没有走到 → 核对固件是否按需求进了 `esp_deep_sleep_start()`；需求本来就要醒着这么久的，不得缩短需求时长，如实列为无法验证（DURATION_EXCEEDS_WINDOW） |
| `SIM_SCENARIO_REJECTED` | 计划运行前被拒（`details.rejection` 是桌面同一原因码）：断言了网表里没有的 ref/属性、按键没有正式控件（在 `design/constraints.json` 声明 `digitalInputs`）、时长超预算等 → 改计划或补声明；`firmware-cycle-scenario-unsupported`、`scenario-engine-input-unsupported` 等是引擎能力边界（退出码 3），列为无法验证 |
| `SIM_ENGINE_UNAVAILABLE` | 这块板没有 iterb 模拟器（如 ESP32-S2、ESP8266）：编译与烧录照常；行为只能真机验证。`iterx sim capabilities --board <id>` 看能力 |
| `SIM_CAPABILITIES_UNAVAILABLE`（告警）、`ITERB_CAPABILITIES_INCOMPATIBLE` | 读不到 iterb 能力表：多为平台尚未下载（联网后 `iterx sim capabilities --board <id>`）；`ITERB_CAPABILITIES_INCOMPATIBLE` 是 iterb 版本不配，重装 CLI |
| `SIM_UNSUPPORTED`、`SIM_FIRMWARE_UNSUPPORTED`、`SIM_ARTIFACT_STALE`、`SIM_CIRCUIT_INVALID`、`SIM_PIN_UNKNOWN` | iterb 自身的错误码，按 `error.fix` 与 `details.iterb` 处理；`SIM_ARTIFACT_STALE` 重跑即可（每次运行都重新准备产物） |
| `SIM_CIRCUIT_WARNING`、`DEVICE_CAPABILITY_MISSING`（告警）、`ITERB_*`/`DEVICE_*` 电路缺口码（告警） | 网表里有元件 iterb 接不上或不建模：涉及它的断言会是无法验证。如实报告，不改选型去迁就仿真 |
| `SCENARIO_NOT_FOUND`、`SCENARIO_OUTSIDE_PROJECT`、`SCENARIO_INVALID` | 计划文件必须是项目内的 SimScenarioPlan JSON（`sim/*.plan.json`），按 `error.details.issues` 修；至少一步要有原生输出断言（equals/contains/near/between/runs/changes），`serial_expect` 只是附加条件。格式见 `commands.md`“仿真计划” |
| `SCENARIO_UNCONVERTIBLE`、`LEGACY_SNAPSHOT_IGNORED`（告警）、`LEGACY_SERIAL_COUNT`（告警） | 旧 YAML 场景转成 SimScenarioPlan 时：引脚直驱、模拟电压、遥测、正则串口没有对应写法会被拒绝，改写成计划（`--plan`）；告警说明转换后语义（snapshot 忽略、串口改为整次运行恰好一行的计数） |
| `CANCELLED` | 调用方（MCP `notifications/cancelled` 或客户端断开、Ctrl-C）中止了命令；需要时重跑原命令 |

## 设备、烧录与串口

| 码 | 处理 |
|---|---|
| `NO_DEVICE`、`PORT_NOT_FOUND`、`DEVICES_FAILED` | 请用户插好板子、换一根能传数据的线，然后跑 `iterx devices --json` |
| `PORT_AMBIGUOUS` | 把 `details` 里的端口列给用户选 |
| `PORT_IN_USE` | 请用户关掉占用串口的程序（串口监视器、Arduino IDE） |
| `BOARD_MISMATCH`、`BOARD_CHECK_FORCED`（告警）、`ARTIFACT_MISMATCH`、`ARTIFACT_UNCONFIRMED` | 停下问用户。不要擅自加 `--force-board`。产物不一致时重新 build |
| `FLASH_FAILED`、`FLASH_LOCAL_ONLY`（告警） | 报告错误输出，不要反复烧录。常见原因是需要按住 BOOT 键，或者没有串口权限 |
| `MONITOR_UNTIL_NOT_MATCHED`（退出码 4）、`MONITOR_FAILED` | 核对波特率是否和 `Serial.begin` 一致、正则是否写对，再看 `data.lines` |
| `FLASH_TIMEOUT` | 上传超过 5 分钟被终止（整棵进程树），板子可能只写了一半。请用户拔插 USB；AVR 按一下复位，ESP 按住 BOOT 再上传；关掉其他占用串口的监视器，然后 `iterx flash --json` 重试（需用户同意） |
| `BOARD_UNVERIFIED` | `--port auto` 只找到一个候选端口但认不出板卡身份（如 CH340 转串口）。问用户确认后用 `iterx flash --port <port> --json`；只有用户明确说板子就是项目板型时才加 `--force-board` |

## 桌面端桥接

窗口操控、录屏和桌面工具都需要正在运行的客户端。操控默认开启。请在「设置 → 工具与连接 → MCP」核对「允许本机工具操控 IterxAI」。如已关闭，由用户决定是否重新开启。

| 码 | 处理 |
|---|---|
| `BRIDGE_DISABLED`、`BRIDGE_NOT_RUNNING`、`BRIDGE_UNREACHABLE`、`BRIDGE_UNAVAILABLE`、`BRIDGE_TIMEOUT`、`BRIDGE_STALE`、`BRIDGE_PENDING`、`BRIDGE_WAIT_TIMEOUT`、`BRIDGE_ERROR`、`BRIDGE_BAD_RESPONSE`、`BRIDGE_VERSION_UNSUPPORTED`、`BRIDGE_FILE_INVALID`、`BRIDGE_FILE_INSECURE` | 先用 `iterx bridge status --json` 确认连接。只有具备独立实现的命令才能改走本地。写操作超时先核对实际结果，不自动重发。`BRIDGE_DISABLED` 表示设置了 `ITERX_NO_BRIDGE=1`；需要桌面端时取消该环境变量并打开或升级 IterxAI 桌面版 |
| `DESKTOP_NOT_RUNNING`、`DESKTOP_LAUNCH_FAILED`、`DESKTOP_CHECK_UNAVAILABLE`、`DESKTOP_CHECK_FAILED`、`DESKTOP_BUILD_FAILED`、`DESKTOP_TOOLS_THREAD_ONLY` | 加 `--local` 走本地，或改用 `tool list` 中该项的 `standalone` 命令 |
| `DESKTOP_TOO_OLD` | 正在运行的桌面端太旧，缺少对应桥接能力（如桌面操控 `ui.control`、网页工作台 `ui.serve` 或窗口录屏 `window.record`）：请用户更新并重启 IterxAI 桌面版；若是 `iterx preview` 可退出桌面端改用 IterxAI 运行时，只要静态接线图时用 `iterx render --out wiring.svg` |
| `UI_CONTROL_DISABLED` | 用户已关闭本机操控。用 `iterx ui control status --json` 查开关状态。请用户决定是否在「设置 → 工具与连接 → MCP」重新开启 |
| `UI_CONTROL_FAILED` | 核对窗口编号、视图和动作参数。用 `snapshot` 或 `find` 检查控件状态。操作结果不明时，先确认实际状态 |
| `SCREENSHOT_INVALID` | 桌面端没有返回有效的 PNG 或 JPEG。核对窗口编号和目标视图，确保内嵌页面可见 |
| `CHAT_WAIT_TIMEOUT` | 一次等待已到时。保持相同窗口和会话，调用 `chat.status` 查询或继续 `desktop_chat_wait`。不得重复发送 |
| `CHAT_TURN_MISMATCH` | 核对 `windowId`、`target`、`threadId`、`turnId`。回到原会话并查询，不能用其他回合的结果判断本轮 |
| `CHAT_PENDING_APPROVAL` | 请用户在原窗口确认。确认后再查询原回合 |
| `CHAT_TURN_FAILED`、`CHAT_TURN_STOPPED` | 本轮失败或已停止。核对返回的错误、会话和项目状态，不把已提交当完成 |
| `RECORD_ALREADY_ACTIVE`、`RECORD_NOT_ACTIVE`、`FFMPEG_NOT_FOUND`、`FFMPEG_ENCODE_FAILED` | `iterx record` 桌面窗口录屏错误：`RECORD_ALREADY_ACTIVE` 先 `iterx record stop` 再开始新录屏；`RECORD_NOT_ACTIVE` 当前没有进行中的录屏；`FFMPEG_NOT_FOUND` 请用户安装 `ffmpeg`（或更新包含受管编码器的桌面端）；`FFMPEG_ENCODE_FAILED` 检查输出目录可写与参数后重试 |
| `RUNTIME_UNAVAILABLE`、`RUNTIME_INSTALL_FAILED` | preview 首次需要从 npm 下载 IterxAI 运行时：检查网络与 npm 访问后重试 `iterx runtime install`；需要 Node ≥ 22 |
| `RUNTIME_START_FAILED`、`RUNTIME_START_TIMEOUT`、`RUNTIME_PROTOCOL_MISMATCH`、`RUNTIME_DIR_INVALID`、`RUNTIME_ITERB_MISMATCH` | 运行时起不来或与 CLI 版本不配（协议 1 的旧运行时不托管 iterb，要 `iterx runtime install` 升级）：按 fix 查看 `~/.iterx/app/logs/main.log`、更新 CLI（`npm i -g github:iterxlab/iterx-cli`）或重装运行时；不要伪造预览地址 |
| `RUNTIME_ITERB_SEPARATE_HOME`（告警） | 运行时随包的 iterb 与 CLI 的不是同一实现（摘要不同），各用各的工具链/库/模拟器缓存目录，首次会再下载一份。照常继续；要共用就装同一批发布的 CLI 与运行时 |
| `RUNTIME_STAGE_UNKNOWN` | 阶段名不对：用 `iterx preview --help` 列出的阶段 |
| `TOOL_ROUTE_UNAVAILABLE`、`UNKNOWN_TOOL` | 桌面端产品工具只有 `tool list` 标 `bridgeRunnable:true` 的（只读查询、项目验收、软件仿真）能经 `iterx tool run` / MCP `tool_run` 运行，其余（写文件、烧录、需审批）在执行前就被拒绝、什么都没做：改用 `error.fix` 给出的独立 iterx 命令（写文件用 `iterx project write` / `patch` / `delete`），名字不对先 `iterx tool list --json` |
| `COMMAND_UNAVAILABLE` | MCP 工具对应的命令模块缺失或加载失败（安装损坏）：请用户 `npm i -g github:iterxlab/iterx-cli` 重装 |
| `BRIDGE_PEER_MISMATCH` | 连接文件 `desktop.json` 过期，端口被别的程序占用（桌面端已退出，pid/端口被复用）：请用户重启 IterxAI 桌面版，或加 `--local` 走本地 |
| `PREVIEW_URL_INVALID` | 桌面端或运行时返回的工作台地址不是 http(s)，iterx 拒绝打开。请用户更新 IterxAI 桌面版，或 `iterx runtime install` 重装运行时 |
| `OPEN_FAILED` | 告警：系统浏览器没能启动（登录照常进行，链接与验证码已打印）。把 `data.url` / `data.loginUrl` 交给用户手动打开 |

## 社区发布（`iterx publish`，对外动作：只在用户要求时发布）

| 码 | 处理 |
|---|---|
| `RECEIPT_STALE`、`SNAPSHOT_INVALID` | 只发布已验证的项目：先 `iterx build`（要证明行为再 `iterx sim run --plan`）；快照缺核心文件或超过 5000 个/64 MB 时按消息补文件或删掉生成文件，不要为过限删需求、网表或固件 |
| `ATTACHMENT_INVALID`、`ATTACHMENT_TOO_LARGE`、`TOO_MANY_ATTACHMENTS` | `--attach` 本地校验未过，没有联网：文件不存在/不是文件/为空、是图片（图片用 `--cover`、`--images`、Markdown 相对路径图片或 `iterx work edit --add-images`）、是 `.iterx-project.json`（工程快照由 publish 自己生成，去掉这个 `--attach`）、同一内容或同一文件名重复、超过 100 MB、超过 9 个。按 `error.fix` 改：目录先打 zip，多个小文件合成一个压缩包，过大的产物放别处并在 README.md 里给链接。上传时报 `ATTACHMENT_INVALID` 表示规划后文件被删了，补回后重试 |
| `COMMUNITY_UNKNOWN` | 当前 `ITERX_API_BASE` 没有已知社区地址：请用户给出社区 API 地址并设置 `ITERX_COMMUNITY_API_BASE`，不要猜 |
| `COMMUNITY_UNREACHABLE` | 网络问题，检查后重试一次；已建好的作品 id 已记录，重试不会重复建作品。本机走代理（如 Clash 7897）而直连超时：命令前加 `NODE_USE_ENV_PROXY=1` 让 Node 使用 `https_proxy` |
| `INVALID_CATEGORY`、`COMMUNITY_REQUEST_FAILED`、`VERSION_EXISTS` | `INVALID_CATEGORY` 时 `error.fix` 与 `error.details.categories` 已附合法作品分类名称与 `slug`（也可先跑 `iterx work categories --json`，注意 `--category` 传中文分类名称而非 `slug`）；其余请求错误按消息改字段后重试；创建版本时报请求体不认 `files`，说明社区服务端还不支持版本多文件，告诉用户等社区更新，不要自己改调接口；`VERSION_EXISTS` 表示同名版本已发布，先提升 iterx.json `version` 或传 `--label` |
| `WORK_PENDING_REVIEW`、`WORK_METADATA_KEPT` | 告警：已提交，等待社区审核后公开；`publish` 对已提交作品只追加版本，标题/正文/标签/封面/图库要改就用 `iterx work edit`。把 `data.url` 交给用户 |
| `STARTER_DESCRIPTION_FALLBACK` | 告警：未传 `--notes` 且 `iterx.json.description` 命中起步模板占位需求，`publish` 已自动改用项目摘要，避免占位文案外泄；可用 `--notes` 覆盖版本说明，并更新 `iterx.json.description` |
| `COMMUNITY_PREVIEW_MISSING` | 告警：项目包含 `design/structure/assembly.json` 但缺少 `design/community-preview.json`，发布到社区将没有交互式 3D 展览预览；在线桌面/运行时下重新执行 `iterx assembly generate --json` 同事务导出预览文件后再发布 |
| `COMMUNITY_MANIFEST_LEGACY_FALLBACK` | 告警：旧版社区服务端在创建版本时以 HTTP 400 拒收 `body/manifest` 扩展字段（`showcaseTheme`、`verificationSummary`、`highlights` 等），`publish` 已自动降级为基础 4 字段重试并发布成功；如实告诉用户这次社区作品页不会显示结构化展示字段，请社区后端升级后再 `iterx publish` 一个新版本补齐，不要自己改调接口 |
| `NOT_A_PROJECT_VERSION`、`VERSION_NOT_FOUND`、`DOWNLOAD_CORRUPT`、`SNAPSHOT_INVALID` | `iterx pull`：该版本不是 IterxAI 工程（历史 zip 或仅附件）或标签不存在，用 `iterx work show --work <id>` 看版本后换 `--version`；`DOWNLOAD_CORRUPT` 摘要不符，重试一次；`SNAPSHOT_INVALID` 是社区上的工程不合规（不安全路径、缺核心文件），告诉用户并联系原作者，不要手改后冒充导入 |
| `SOURCE_UNAVAILABLE` | 告警：工程是从社区导入的（`docs/community-source.json`），但来源版本已被删除、下架或无权查看，这次作为没有“源于”标注的新作品发布。如实告诉用户；不要删改该文件来消告警 |
| `TOO_MANY_IMAGES`、`WORK_HIDDEN` | `iterx work edit`：图库最多 6 张，先 `iterx work show` 看现有附件 id，用 `--images` 只留要的；作品被管理员下架时不能改，请用户联系社区管理员 |
| `SVG_IMAGE_UNSUPPORTED` | `iterx publish` / `iterx work edit`：社区封面、图库与正文内嵌图出于 XSS 安全限制仅接受 `.png`/`.jpg`/`.webp`；请先运行 `iterx render --view wiring,pcb-top,pcb-bottom --format png --json` 导出高对比度栅格 PNG 并改用 `.png` 路径 |
| `WORK_RESUBMITTED` | 告警：作品原本在待审核，社区不允许给待审核作品改内容或加版本；CLI 已撤回成草稿、更新封面/正文并加版本后重新提审。无需处理，等审核 |

## 账号（使用 iterx 必需）

| 码 | 处理 |
|---|---|
| `LOGIN_REQUIRED` | 使用 iterx 需要 IterxAI 账号（`data.reason`：`not_logged_in`/`expired`/`revoked`/`other_backend`/`credentials_corrupt`）。`other_backend`：存下的登录属于 `data.storedApiBase`，iterx 不会把它发给当前 `ITERX_API_BASE`，请用户对当前后端重新登录（或换回原地址）；`credentials_corrupt`：凭据文件损坏，重新登录即覆盖。用户在终端运行 `iterx login`（自动打开已预填验证码的 IterxAI 社区授权页并打印链接与验证码，没有账号就在网页上注册，点「授权 iterx CLI」后 CLI 自动拿到会话；SSH/CI/无图形界面时在任意设备打开打印出的链接）；或者你来跑 `iterx login --json`（立即返回，等同 `--no-wait`），把 `data.hint`（含 `data.loginUrl` 与 `data.userCode`）原样转告用户，`data.browserOpened=false`（SSH/CI/无图形界面）时提醒用户在任意设备的浏览器打开该链接，用户完成后跑 `iterx login --poll <deviceCode> --json`。完成后重试原命令 |
| `LOGIN_OFFLINE_GRACE` | 警告：联网复核登录失败，最近一次成功复核后 7 天内离线照常可用。命令已执行；提醒用户在期限前联网一次 |
| `LOGIN_CHECK_OFFLINE` | 超过 7 天没能联网复核登录。请用户联网后重试（或先 `iterx whoami --json`）；不要绕过 |
| `AUTH_CACHE_WRITE_FAILED`、`AUTH_CACHE_UNREADABLE`、`AUTH_CACHE_CLEAR_FAILED` | 警告：登录校验缓存（`~/.iterx/auth-check.json`）这次没记上 / 读不出 / 删不掉。命令已照常执行（登录已在线证实或按无缓存判定），只是下次可能要再联网复核、离线宽限缺这一次记录。按 fix 处理：message 里是 `LOCK_TIMEOUT` 时等那个 iterx 进程结束；否则让用户检查 `ITERX_HOME` 的读写权限（杀毒软件占用也会导致），之后 `iterx whoami` 重新记录 |
| `SESSION_EXPIRED`、`TOKEN_REJECTED`、`TOKEN_INVALID`、`TOKEN_UNVERIFIED` | 会话失效或被服务端拒绝。请用户重新 `iterx login`（同上），再跑 `iterx login --continue --json` 或重试 |
| `AUTHORIZATION_PENDING`、`NO_PENDING_LOGIN`、`DEVICE_LOGIN_UNAVAILABLE`、`REVOKE_FAILED` | 登录流程状态。等用户在网页点「授权 iterx CLI」后再 `--poll`/`--continue`，或者重新发起登录 |
| `LOGIN_TIMEOUT`、`LOGIN_INTERRUPTED` | 等待被 `--timeout` 或 Ctrl+C/SIGTERM（退出码 130/143）停止，验证码保留：按 fix 跑 `iterx login --continue` 续等到 `data.expiresAt`；过期了就重新 `iterx login` |
| `ACCESS_DENIED`、`EXPIRED_TOKEN`、`INVALID_GRANT` | 验证码被拒绝、过期或已用过，本地保存的码已清掉。请用户重新 `iterx login` |
| `ENV_TOKEN_SET`、`API_BASE_MISMATCH` | 环境变量里的令牌或后端地址不匹配，告诉用户，不要自己改 |
| `RATE_LIMITED` | 请求太频繁，等一会儿再试 |
| `NETWORK_ERROR`、`API_ERROR` | 检查网络后重试一次。登录等待期间的短暂断网会自动退避重试；最终失败时按 fix 用 `iterx login --continue` 续等 |

## 最终交付前强阻断确认（`iterx deliver`）

| 码 | 处理 |
|---|---|
| `DELIVERY_GATE_FAILED` | 最终交付清单存在硬失败项（如 DRC/ERC 错误、插针公母错配/缺连接、3D 实体干涉、结构断开/孤立悬空防散架失败、重力倾倒或仿真失败），退出码 4；硬失败禁止人工确认绕过，按 `data.report.items` 逐项修复真实设计后重跑 `iterx deliver check --json` |
| `DELIVERY_GATE_BLOCKED` | 最终交付清单存在受阻或待实物人工确认项（如 90° 弯针/未标明排针方向、离线未执行实时 3D OCCT 检查、裸板/占位模型、物理模拟未覆盖项、装机顺序与稳固性确认），退出码 4；连接桌面/运行时消除自动化受阻项后，由用户本人对照实物/商品图执行 `iterx deliver confirm --item <id> --note "<依据>"` 或在桌面交付页确认 |
| `DELIVERY_CONFIRM_NOTE_TOO_SHORT` | `iterx deliver confirm` 的 `--note` 至少需要 4 个非空白字符，写明真实核对依据（如对照商品图确认排针形态或换针计划） |
| `DELIVERY_FINGERPRINT_MISMATCH` | 设计文件在检查后已变化，原指纹对应的确认被拒绝；重跑 `iterx deliver check --json` 复核最新清单并使用新指纹确认 |
| `DELIVERY_ITEM_HARD_FAILED`、`DELIVERY_ITEM_NOT_CONFIRMABLE` | 该项存在自动化硬失败或属于不可人工跳过的门禁，必须修复设计，不能靠 `deliver confirm` 放行 |
| `DELIVERY_PIN_ORIENTATION_INCOMPLETE` | 确认或 AI 判定 `pin-orientation` 通过时必须通过 `--pin <REF>=<style>`（或 MCP `pinOrientations`）覆盖全部插针模块（且不能重复位号），补齐全部插针模块后重试 |
| `AI_VERIFICATION_EVIDENCE_REQUIRED`、`AI_VERIFICATION_SUMMARY_TOO_SHORT` | `iterx deliver ai-verify`（或 MCP `delivery_ai_verify`）必须附带至少 1 条有效查证依据（`kind`/`ref`/`summary` ≥4 字符）且 `--summary` 至少 8 个字符；先查阅实物图/文档/网页/只读工具回执再提交 |
| `BOARD_REQUIRED`、`NETLIST_REQUIRED`、`WEB_GEOMETRY_NOT_REQUIRED`、`UNVERIFIED_PADS_NOT_REQUIRED`、`NETWORK_DESIGN_NOT_STALE` | B 组板级 AI 验证前置条件不满足：缺少有效板图/网表，或当前板图不存在对应待确认项（网络来源焊盘、名义/估计未核实焊盘或网表变更过期项）；先运行 `iterx deliver check --json` 查看 `data.boardConfirmations` |
| `DELIVERY_HOST_FAILED`、`DELIVERY_HOST_INVALID_RESPONSE` | 桌面端或运行时宿主执行交付清单 IPC 失败或返回不合规回执（CLI 绝不静默回退写入不兼容离线确认）：按 `error.message` 排查宿主状态或升级桌面端/运行时，只读离线自检可显式加 `--offline` |
| `WEB_GEOMETRY_UNCONFIRMED`、`NOMINAL_PAD_GEOMETRY`、`ESTIMATED_PAD_GEOMETRY`、`SUPERSEDED_PAD_PROFILE_UNBYPASSABLE`、`NETWORK_DESIGN_STALE` | `iterx deliver ai-prepare` 产出的 B 组板级核对 findings 码：`SUPERSEDED_PAD_PROFILE_UNBYPASSABLE` 为不可绕过硬错误，必须重新 `iterx board generate` 升级封装；其余 4 项在对照实物图/规格书/网表核对后通过 `iterx deliver ai-verify --target <web-geometry\|unverified-pads\|network-design-risk>` 或桌面交付页人工确认 |
| `RUNTIME_UNAVAILABLE`、`OFFLINE_DELIVERY_NON_AUTHORITATIVE`、`CATALOG_SNAPSHOT_CORRUPT` | 未显式传 `--offline` 时桌面端/无头运行时不可用会直接返回退出码 3（`RUNTIME_UNAVAILABLE`），拒绝静默降级；显式 `--offline` 附带 `OFFLINE_DELIVERY_NON_AUTHORITATIVE` 提示仅用于本地诊断，不可授权最终交付或发布；`CATALOG_SNAPSHOT_CORRUPT` 表示 `选型/` 下存在损坏 JSON 快照（fail-closed 阻断），需修复或重新采用 |
| `VERIFICATION_RECEIPTS_INCOMPLETE`、`VERIFY_NOT_PASSED`、`ASSEMBLY_INTERFERENCE_FAILED`、`ASSEMBLY_VERIFICATION_FAILED`、`SIM_FREE_RUN_UNJUDGED` | `iterx publish` 与 `iterx dev-verify --strict` 的硬验收门禁码：阶段验收回执（`firmware`/`simulation`/`board` 及有 3D 时的 `assembly`）缺失/失败/过期报 `VERIFICATION_RECEIPTS_INCOMPLETE` 或 `VERIFY_NOT_PASSED`；3D 干涉或安装阻断报 `ASSEMBLY_INTERFERENCE_FAILED` / `ASSEMBLY_VERIFICATION_FAILED`；无 plan 的 2s 自由运行仿真报 `SIM_FREE_RUN_UNJUDGED`（`judged: false`）提示不能替代正式功能验收 |
| `AI_EVIDENCE_FILE_NOT_FOUND`、`AI_EVIDENCE_HASH_MISMATCH`、`AI_VISUAL_EVIDENCE_REQUIRED`、`AI_CIRCULAR_EVIDENCE_FORBIDDEN`、`AI_SYNTHETIC_PART_IMAGE_FORBIDDEN`、`AI_PIN_CATALOG_MISMATCH` | `iterx deliver ai-verify` 的视觉与防篡改实证守卫码（退出码 4）：本地文件不存在/为空/越界报 `AI_EVIDENCE_FILE_NOT_FOUND`；SHA-256 与磁盘不符报 `AI_EVIDENCE_HASH_MISMATCH`；视觉必核目标提交 `passed` 缺真实 `kind="image"` 报 `AI_VISUAL_EVIDENCE_REQUIRED`；仅提交 `docs/01-selection.json` / `board/board.json` / `选型/*.json` 循环自证报 `AI_CIRCULAR_EVIDENCE_FORBIDDEN`；提交元件库程序/AI 合成示意图（如 `assets/virtual.*`、`placeholder*`、`generated-preview*`、`synthetic*`、`rendered-part*` 或其改名拷贝命中快照/磁盘 SHA-256 黑名单）冒充实物照片报 `AI_SYNTHETIC_PART_IMAGE_FORBIDDEN`（须改用真实商品实拍/背面丝印图/原厂规格书，或更换带实拍图的 SKU，缺实拍图时以非合成文档提交 `--verdict failed`）；模块实物核验 `matchesCatalog=false` 试图提交 `passed` 报 `AI_PIN_CATALOG_MISMATCH` |
| `BOARD_MISSING`、`HOST_RENDER_UNAVAILABLE`、`VERIFY_ALL_BLOCKED`、`VERIFY_ALL_ENV_BLOCKED` | 多模态视觉出图与全链路验收码：`BOARD_MISSING` 表示工程尚未生成 `board/board.json` 无法渲染 PCB 视图（先跑 `iterx board generate --json`）；`HOST_RENDER_UNAVAILABLE`（退出码 3）表示 3D 宿主视觉渲染不可用（启动桌面端或升级支持 `project:render-verification-visuals` 的运行时）；`VERIFY_ALL_BLOCKED`（退出码 4）表示 `iterx verify all` 中至少一个验收阶段或在线 `deliver check` 未通过，按 `data.blockers` 逐项清零；`VERIFY_ALL_ENV_BLOCKED`（退出码 3）表示宿主/运行时环境缺失导致全链路验收无法完成 |
