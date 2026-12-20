# iterx CLI 合同（所有模块共同遵守）

iterx 向外部 AI 助手提供硬件工具和本机桌面操控。CLI 自身不运行模型。发送桌面聊天时，桌面端使用当前模型及其额度。

独立硬件流程无需安装桌面端。账号要求见「账号与登录关卡」。桌面操控要求同一台机器上有已运行的兼容客户端。

## 运行时
- Node >= 22，纯 ESM JavaScript（`.mjs`/`"type":"module"`），JSDoc 注释类型，无构建步骤。
- 尽量零运行时依赖；只用 node 内置模块（`node:util` parseArgs、`node:http`、`node:test`）。唯一运行时依赖 `@iterx/builder`（iterb：编译、烧录、串口、仿真）。
  - `@iterx/builder` 允许 `github:iterxlab/iter-builder#(main|dev)` 或已发布 npm semver（`dev` 分支锁 `github:iterxlab/iter-builder#dev`，`main` 分支锁 `#main` 或精确 semver），与桌面端 apps/desktop 同一来源/版本、桌面端不打补丁（两边随包 iterb 同一实现摘要，运行时共用 ITERB_HOME）。外部贡献者离线运行 `npm run check:package`（核对运行时文件、允许的 `@iterx/builder` 来源与公开内容闸门）；维护者发版前经 `npm run check:release` / `prepublishOnly` 启用 `scripts/check-package.mjs --release` 的 `ITERB_RELEASE_GATE`（需 `ITERX_DESKTOP_REPO` 比对桌面锁来源/版本与无补丁）。
- 规则只来自生成物：`src/generated/cli-core.generated.js`（+ `.d.ts`）由桌面端 `scripts/export-contracts.mjs --contracts=cli-core` 从 `packages/shared/src/cli-core/index.ts` 导出（元件库客户端、固件 registry 与依赖闸门、推荐档位与检索同分次序、运行网表组装、iterb 电路/场景/结果翻译、场景计划合同），`skills/iterx-hardware/references/generated/*.md` 由同一脚本 `--guidance-out` 导出；禁止手改，`npm run check:contracts`（需 `ITERX_DESKTOP_REPO`）以 `--check` 重跑导出器核对。
- 测试：`node --test "test/*.test.mjs"`，每个模块在 `test/<module>.test.mjs`。需 Node 22，在仓库根执行。
- bin：`bin/iterx.mjs` → `src/cli.mjs` 的 `main(argv)`。

## 输出信封（`src/core/output.mjs`）
所有命令返回 `{ ok, status, data, error, warnings }`：
- `ok: boolean`；`status: 'ok'|'warn'|'error'`
- `error: { code: 'UPPER_SNAKE', message, fix? , details? } | null` —— `fix` 告诉 agent 下一步该做什么（具体命令）。
- `warnings: Array<{ code, message, fix? }>`
- `--json` 打印信封 JSON（单行）；否则打印人类可读摘要。非交互：任何命令都不得等待 stdin 提问。
- 退出码：0 ok/warn，1 业务错误，2 用法错误，3 环境缺失（工具链/桌面端/网络），4 校验未通过（check/sim 断言失败）；被信号中断为 128+信号号（Ctrl+C 130、SIGTERM 143，`signalExit()`，与 bin/iterx.mjs 透传子进程信号同一约定）。
- 每个 `error` 都带可执行的 `fix`，包括分发器自身的 `COMMAND_LOAD_FAILED`（重装 `npm i -g github:iterxlab/iterx-cli`）与 `INTERNAL`（`--verbose` 重跑并附 `iterx doctor --json` 报告）。
- 参数：字符串选项缺值（`--timeout` 结尾）或下一个参数像 flag（`--poll --no-wait`）→ `USAGE`（退出码 2），绝不当作 `true`；以 `-` 开头的值写成 `--opt=-x`，位置参数可放在 `--` 之后。

### 错误码（节选，完整排查见 `skills/iterx-hardware/references/troubleshooting.md`）
| code | 退出码 | 含义 |
|---|---|---|
| `FLASH_TIMEOUT` | 1 | 调用方显式指定的截止时间已到，本地上传已停止。设备存在部分写入风险。 |
| `BOARD_UNVERIFIED` | 3 | `flash --port auto` 唯一候选端口的板卡身份未知（如 CH340），要求显式 `--port` |
| `PROJECT_LOCKED` | 3 | 另一个本地 iterx 进程正持有 `<root>/.iterx/project.lock` |
| `TOOLCHAIN_BUSY` | 3 | 另一个 iterx 进程正在下载/安装同一组件 |

## 命令模块接口
每个命令文件 `src/commands/<name>.mjs` 导出：
```js
export const command = { name: 'parts', summary: '...', usage: 'iterx parts search <q> [--json]', subcommands?: [...] }
export async function run(ctx) // ctx = { argv: string[], flags: object, cwd, env, io:{stdout,stderr}, json: boolean }
// 返回信封（用 core/output.mjs 的 ok()/fail()/warn() 构造）
```
`src/cli.mjs` 维护命令注册表 `src/commands/index.mjs`（名称 → 动态 import），全局 flags：`--json --cwd <dir> --help --version --verbose`。

帮助：`iterx help [command]` ≡ `iterx [command] --help`。内容在 `src/core/help.mjs`（分组、参数说明、示例、notes、related；语法仍以各命令 `command.usage` 为准），`--json` 返回同一份结构化数据（顶层含 groups/commands/globalFlags/exitCodes/env/envelope），MCP `get_help` 复用它。未知命令返回 `UNKNOWN_COMMAND`（退出码 2），`details.suggestions` 给出编辑距离 ≤ 2 的候选。`test/help.test.mjs` 保证每个注册命令都有帮助条目与示例。

## 命令树（v0.1）
| 命令 | 归属模块 |
|---|---|
| `iterx parts search <q> [--board] [--limit]` / `parts get <id> [--facts pins,power,lib]` / `parts add <id\|型号> [--ref] [--role] [--replace] [--no-sku]` / `parts remove <REF>` / `parts sync [--refresh] [--status]` | parts（`search` 与 `get` 在有默认商品时附 `default_sku` 及排针间距 `pitch_mm`，同分同池级时软优选 2.54mm 直插排针；`add` 默认自动绑定默认 SKU 与主控 `firmware_board_id`，网表成员只写实例引用（`ref/model/kind/catalog_ref/slug/notes`，不写 `part_model`/`part_pins`），针脚表只在 `选型/` 快照；`--replace` 换成不同元件时只经 cli-core `componentReplacementPinMap`（旧针脚表取旧采用快照、新针脚表取新采用结果、被引用针脚取 `componentPinReferences`：先同 id，再新件上唯一同功能针脚）+ `replaceComponentWiring` 同一 pinMap 改写网表 binding 与 `design/constraints.json` 全部针脚引用，有任何针脚映射不了 → `PART_REPLACE_PIN_UNMAPPED`（退出码 1，`details.unmapped`，什么都不写），约束不合 v2 合同 → `PART_REPLACE_CONSTRAINTS_INVALID`；`remove` 移除选型条目与网表成员/端点，`design/constraints.json` 不动（残留引用由验收报告指出）） |
| `iterx netlist connect <REF.PIN>... [--name] [--kind]` / `disconnect <REF.PIN>...` / `pins [REF]` | netlist（project/connect：针脚按 `选型/` 采用快照水合出的针脚表（cli-core `hydrateNetlistAdoptedIdentity`，内存）校验、没有时退回目录，项目写锁内写 v2 网表（并入已有网络走 cli-core `applyNetworkMutations` assign-pin，序列化走 `serializeNetworkDesignDocument`，写边界剥离 `part_model`/`part_pins`），只重盖 `source.selectionDigest`；不改选型、不改约束） |
| `iterx rules [overview\|hardware-design\|firmware-simulation\|project-delivery\|board-delivery\|selection\|netlist\|firmware\|design\|assembly]`（前五个输出桌面端生成的规则；其余是 CLI 文件与 V3 CAD 格式合同；`firmware --json` 附 registry 板卡、受信库、排除名单与无库直接驱动） | project |
| `iterx init [--harness codex,claude,trae,workbuddy,deepseek]` / `iterx setup <harness>` | project |
| `iterx create <dir> [--board] [--recipe]`（也供 `npm create iterx` 调用） | project |
| `iterx project write|patch|delete|mutate`（载荷 `--args <json>` / `--args-file <file>` / `--file <file>` / stdin `-`；write 另有 `--put <rel>=<本地文件>`，delete 可直接给路径；`--request-id`） | project 事务（`src/bridge/project-mutation.mjs`）：载荷与桌面 AI 的 write/patch/delete_project_files 同形（write `{files,pin_assignment?}`、patch `{patches}`、delete `{paths}`、mutate `{files?,patches?,deletes?,pin_assignment?}`），一次 1–32 个操作、一个原子事务。路由：桌面端在线且 ping 声明 `project.mutate` → 桥接 `project.mutate`；在线未声明 → `DESKTOP_TOO_OLD`（3）；不在线或 `ITERX_NO_BRIDGE=1` → 运行时网页会话 `project:open` + IPC `project:apply-tool-mutation {projectPath, requestId, origin:'cli', action:'project.mutate', userRequest?, mutation}`，回执按桌面端 projectMutateResult 映射为同形信封（`data = {via, path, requestId, transactionId?, changes, reconciled, warnings, manifest?, requirementParameterChanges?, simulation?}`，信封 warnings 为 `{code, message}` 投影，有 path 时 message 前缀 `path: `）。退出码：`BAD_REQUEST` 2，`PROJECT_LOCKED`/`DESKTOP_TOO_OLD`/`WORKSPACE_CHANNEL_UNSUPPORTED` 3，前处理拒绝（`details.stage:'preprocess'`）与事务失败（`details.stage:'transaction'`）1。CLI 不直接写 canonical 文件，也不持有项目写锁（宿主写队列持有） |
| `iterx verify <target> [--require-simulation-change true\|false] [--trial] [--test-ids <id,...>] [--project] [--timeout]` | 正式验收与仿真试跑（`src/commands/verify.mjs` → `src/bridge/project-verify.mjs`，默认等 21 分钟）：target 含 `firmware/simulation/connection/selection/requirements/prototype/board/procurement/pin-consistency/assembly/project`。正式验收：桌面端在线且声明 `project.verify-report` → 桥接 `project.verify-report {path, target, requireSimulationChange?}`（主进程无窗口，三维装配也无窗口验收）；在线但没有该能力 → `DESKTOP_TOO_OLD`（3，不走 `tool.run`、不起运行时）；桌面端不在线或 `ITERX_NO_BRIDGE=1` → 运行时网页会话 `project:open` + IPC `project:verify {requestId, projectPath, target, require_simulation_change?}`（进度事件 `project:event:verify-progress` 写 stderr；中止或 `--timeout` 到时发 `project:cancel-verify {requestId}` 并等终态回执，超时报 `VERIFY_TIMEOUT` 3）。两条路都由宿主持有项目写锁，CLI 不持有。宿主回执是类型化运行 `run`（cli-core `ProjectVerificationRunSchema`：跑完/取消带完整报告，未执行带 code/message），报告由桌面端唯一写入 `.iterx/verification/<target>.json`；结论、退出码与下一步只由 cli-core `verificationDecision(report)` 给出：`passed` → `ok`（0）；其余结论 → 报告 `verdict_code`（`PROJECT_VERIFICATION_FAILED/BLOCKED/PARTIAL/UNVERIFIABLE`、重复失败 `_REPEATED_FAILURE_STOP/_REFUSED`、断言属性不存在 `_ASSERTION_PROPERTY_UNKNOWN`），`error.fix` 为 decision.next，退出码 4，`data.report` 为完整报告；未执行 `PROJECT_VERIFICATION_TARGET_REQUIRED` / `BAD_REQUEST` 2；回执读不懂 `VERIFY_REPORT_INVALID` / `TRIAL_RESULT_INVALID`、锁、旧运行时（`WORKSPACE_CHANNEL_UNSUPPORTED`）3；取消 `CANCELLED` 1。非回执试跑：`--trial [--test-ids <id,...>]` 仅限 `target=simulation`（不可与 `--require-simulation-change` 联用，`testIds` 1–64 个唯一非空 ID），经工作区 IPC `project:trial-simulation` 执行（超时/中止同走 `project:cancel-verify`），返回 `{via, target, trial:true, acceptance:false, verdict, result, envelope, text}`，不写正式回执、不改 `.iterx/verification-repeat-failures.json` |
| `iterx board generate [path] [--mode plan\|prototype\|layout\|board\|generate\|reroute] [--prototype-placement preserve\|search\|adjust] [--outline-scale <0.2..3>] [--layout-placement optimize\|adjust] [--outlines <json>\|--outlines-file <file>] [--outline-scales <json>] [--planning-placement preserve\|search\|adjust] [--process double\|single-top] [--double-sided] [--resume-manufacturing [true]]` | 成板（`src/commands/board.mjs`）：经 `openWorkspaceProject` 调用桌面/运行时同一份 `board:plan-space`（`--mode plan` 只读比较候选板框/缩放）或 `board:generate`（初版/布局布线/成板/重布线/只补制造文件）；不持有 CLI 项目写锁。完整保留桌面回执字段（`root`, `mode`, `generatedAt`, `files`, `stages`, `routing`, `physical`, `boardFileVersion`, `qualityEvidence`, `prototype` 细节含 `nominalGeometryRefs/Edits`/`ercErrors`/`exposedPortGaps`/`padRuleConflicts`/`pinChanges`, `prototypeStageTimingsMs`, `boardMounting`, `qualityHandoff`, `webGeometryConfirmation`, `unverifiedPadAcceptance`, `manufacturingContinuation`, `blockingIssues`, `warnings`）；固件证据按桌面口径作为非阻断 `FIRMWARE_EVIDENCE` 警告回报，不自动触发固件验收；设计/制造门禁未过退出码 4 并保留已存板图 |
| `iterx assembly prepare\|read\|inspect\|simulate\|generate\|undo\|candidates\|preview-candidate\|installation-choices\|inspect-installation\|standard-parts [path] [--args-file f.json \| --args '<json>'] [--preview] [--prepare-source] [--candidate-id <id>] [--expected-version <ver\|null>] [--choice-ids <id,id>] [--id <family-id>] [--query <text>] [--category <cat>] [--shape <shape>] [--include-unplaceable] [--limit <1..200>] [--motor-selection '<json>' \| --motor-selection-file <file>] [--project]` | 三维外壳、装配与标准件库（`src/commands/assembly.mjs`）：经 `openWorkspaceProject` 无窗口调用桌面/运行时 IPC `product-assembly:prepare\|read\|inspect\|simulate\|generate\|undo\|candidates\|preview-candidate\|installation-choices-read\|inspect-installation` 与 `standard-parts:list\|get`；`generate` 在 V3 `design.codePackage` 缺少 `factsDigest`（或给 `codeFiles`/`--prepare-source`）时先调 `product-cad:prepare-source` 冻结哈希，存在失败冲突返回 `ASSEMBLY_CHECK_FAILED`（退出码 4）；`inspect-installation` 省略 `--expected-version` 时自动先读当前版本；`standard-parts` 全面由 `cli-core` 同源驱动（覆盖全部 15 类标准件），按桌面同口径排常用机螺钉优先、计算公制配孔规格 `holeSpec`（含 `set-screw` 用途提醒）、输出中文展示名 `displayName`、`geometry`（`STANDARD_GEOMETRY`）、`actuatorRatings`、`gearmotorReference`、未知族 id 传 `shape` 时在 `STANDARD_PART_FAMILY_UNKNOWN`（退出码 4）的 `details.candidateIds` 返回候选族，并支持 `--motor-selection` / `--motor-selection-file` 经 `motorRequirementsSchema` 校验执行分档电机选型；不持有 CLI 项目写锁 |
| `iterx check [--project] [--timeout]` / `iterx sync` / `iterx status` | `check` = `iterx verify project`（整项目一致性：IterxAI 引擎只跑 consistency、覆盖全部项目真相文件，同一路由与判定；本地规则引擎已删除，`--local`/`--no-parts` 用法错误 2；桌面端与运行时都不可用时退出码 3）；构建回执新鲜度只在 `status` 报告；sync 重算 `source.selectionDigest`（cli-core `selectionConnectionSourceDigest`，不计关系边）、selection `version`/`updated_at`、`iterx.json` firmware 锁，并补齐 `board/netlist.json` 手写端点缺的 id/label（binding-only 或 `"REF.PIN"` 字符串，与桌面端旧格式升级同一确定性 id）；不派生模块关系、不回填 `part_model`、不改 `design/constraints.json`；`--dry-run` 另列出将要做的接线 v2 迁移 |
| `iterx toolchain ensure [--board] [--source auto\|firmware] [--check] [--offline]` / `iterx build [--local]` | toolchain；库见「固件库」 |
| `iterx doctor [--board] [--offline] [--deep]` | doctor |
| `iterx devices` / `iterx flash [--port auto]` / `iterx monitor [--until] [--timeout] [--follow]` | toolchain |
| `iterx sim run [--plan file.json \| --scenario legacy.yaml] [--duration] [--local]` / `iterx sim preview-tests [--args '<json>' \| --args-file <file>] [--constraints-version]` / `iterx sim facts` / `iterx sim devices` / `iterx sim capabilities [--board]` | sim（见「仿真」） |
| `iterx preview [path] [--stage need\|select\|code\|sim\|connection\|board\|structure\|make\|parts] [--open] [--desktop\|--no-launch]` / `iterx render --out file.svg` | preview（`--stage sim` 与 `connection` 均打开 `#/stage/connection`；桌面端在运行 → 桥接 `ui.serve`；否则 → IterxAI 运行时，见「IterxAI 运行时」；没给路径且不在项目里 → 运行时工作台首页 + `NO_PROJECT` 警告，显式路径不是项目仍 `NOT_A_PROJECT`）/ render |
| `iterx publish --category <分类> [--title] [--body README.md] [--tags] [--cover] [--images a,b] [--attach <文件>]... [--label] [--notes] [--license CC-BY-4.0] [--dry-run]` | 社区发布（`src/community/`）：本地前置全过才联网——回执新鲜（否则 `RECEIPT_STALE` 退出码 4）、正文非空且重写后 ≤30000 字、正文内项目根相对路径 `.png/.jpg/.webp` 图片存在且不越界、封面与 `--images`（至多 6 张，否则 `TOO_MANY_IMAGES` 退出码 2）均为 ≤10 MB 的 png/jpg/webp、附件合法（`--attach` 可重复，相对当前目录；每个存在、非空、≤100 MB、不是 `*.iterx-project.json` 也不是图片、内容与文件名不重复，至多 9 个；否则 `ATTACHMENT_INVALID`/`ATTACHMENT_TOO_LARGE`/`TOO_MANY_ATTACHMENTS` 退出码 2）、快照合法（`SNAPSHOT_INVALID`）。顺序：草稿可编辑时按 SHA-256 去重上传封面、`--images` 与正文内嵌图 `POST /assets`（正文内相对路径在发给服务端的 `body` 中重写为站内根相对路径 `/api/v1/assets/${id}`，不硬编码域名且不改本地文件与快照）→ `POST /works`（草稿则 `PUT`；`INVALID_CATEGORY` 时拉取 `GET /categories?kind=work` 将合法分类名称与 `slug` 附进 `error.fix`/`error.details.categories`）→ 快照 `POST /assets`（`project.iterx-project.json`）→ 每个附件 `POST /assets`（原文件名、`x-content-sha256`，边读边传）→ `POST /works/:id/versions`（`files: [快照, ...附件]`，按给出顺序，不再发 `assetId`；新作品且快照含 `docs/community-source.json`（`iterx-community-source-v1`）时先 `GET /versions/:id`，可访问则带 `sourceVersionId` 标注“源于”并在 `data.source` 返回，否则告警 `SOURCE_UNAVAILABLE` 不标注；追加版本不标注）→ `POST /works/:id/submit`。作品 id 建好即写 `<root>/.iterx/community.json`（按社区 API 地址分条），重试只补版本；`--dry-run` 的 `data.images`/`data.inlineImages`/`data.attachments` 列出本地清单，零网络调用；同名版本 `VERSION_EXISTS`。社区地址默认由 `ITERX_API_BASE` 推出（默认 `https://api.iterx.ai` → `https://community-api.iterx.ai` / `https://community.iterx.ai`），自定义后端时用 `ITERX_COMMUNITY_API_URL` / `ITERX_COMMUNITY_WEB_URL`（或兼容别名 `ITERX_COMMUNITY_API_BASE` / `ITERX_COMMUNITY_WEB_BASE`）覆盖，未知 → `COMMUNITY_UNKNOWN`。只走 CLI，不进 MCP（对外动作） |
| `iterx work show\|edit\|delete\|categories [--kind work\|topic\|all] [--work <id\|url>] [--title] [--body <file>] [--category] [--tags] [--cover <image\|assetId\|none>] [--images <a,b\|none>] [--add-images <a,b>] [--yes] [--dry-run]` | 社区作品展示信息、软删除与分类查询（`src/commands/work.mjs`）：`categories` 调公开接口 `GET /categories`（默认 `?kind=work`，支持 `topic` 与 `all`）返回 `{community, kind, categories}`。`show`/`edit`/`delete` 的作品 id 取 `--work`（id 或网址里的 UUID）或 `.iterx/community.json`，都没有 → `USAGE`。`show` 只 `GET /works/:id`，返回状态、封面、图库附件 id、`assetBase` 与版本。`delete` 要求 `--yes`（除非 `--dry-run`），否则 `CONFIRMATION_REQUIRED`（退出码 2）；`--dry-run` 只 `GET /works/:id` 确认存在与标题；正式删除调 `DELETE /works/:id` 软删除作品及其讨论，若当前工程 `.iterx/community.json` 记有该 `workId`（含旧社区域名），经 `forgetWork` 清理以便后续 `iterx publish` 新建作品。`edit` 本地前置全过才联网（正文非空、正文相对路径 `.png/.jpg/.webp` 内嵌图存在且不越界、图片 png/jpg/webp 或已有附件 id、标题/分类/标签/重写后正文上限与社区 ContentBody 一致）；`GET` 后合成整份 ContentBody（未给的字段沿用当前值，`--images` 替换、`--add-images` 追加，超过 6 张 `TOO_MANY_IMAGES`），图库、封面与正文内嵌新图按 SHA-256 去重逐张 `POST /assets` 并重写服务端 `body`（本地文件不变）；草稿 `PUT /works/:id`，已提交作品 `POST withdraw` → `PUT` → `POST submit`（社区网站“撤回修改”同一流程）；`PUT` 失败也先 `submit` 原内容再报错（`INVALID_CATEGORY` 同样附带合法分类名称与 `slug`），`submit` 失败如实说明作品停在草稿；审核中告警 `WORK_PENDING_REVIEW`，下架作品 `WORK_HIDDEN`。不碰版本；只走 CLI，不进 MCP |
| `iterx runtime status\|install\|stop` | runtime |
| `iterx open` / `iterx bridge status` | bridge |
| `iterx ui control <action> [--window <id>] [--args <json> \| --args-file <file> \| --args -] [--timeout 30s]` | 调用本机应用的 `ui.control`，见[桌面操控](#桌面操控)。`chat.wait` 只轮询同一回合 |
| `iterx record start [--out <file>] [--project <dir>] [--window <id>] [--fps <10-60>] [--crf <0-35>] [--bitrate <str>] [--width <160-3840>] [--height <160-2160>] [--crop <selector>] [--no-launch] [--wait-timeout <ms>]` / `iterx record stop` / `iterx record status` | 桌面窗口无弹窗高清录屏（`src/commands/record.mjs`）：经桥接 `record.start` / `record.stop` / `record.status` 录制桌面窗口为 MP4/WebM，要求对端声明 `window.record`（否则 `DESKTOP_TOO_OLD` 退出码 3）；`start` 按需连接或拉起桌面端并等待桥接，未传 `--project` 与 `--window` 且当前目录在项目内时自动定位该项目窗口并默认存到 `<project>/exports/recordings/`；`stop` / `status` 不自动拉起桌面端 |
| `iterx mcp`（stdio MCP server） | mcp |
| `iterx tool <name> --args '<json>'`（经桥接调用桌面端任意已注册工具） | bridge |
| `iterx login [--wait\|--no-wait\|--poll <device_code>\|--continue\|--no-open\|--open\|--timeout <sec>\|--token]` / `iterx logout [--local]` / `iterx whoami`（社区网站设备码 RFC 8628，见「账号与登录」） | core |

## IterxAI 运行时（`src/bridge/runtime.mjs`，preview 无桌面端时的宿主）

- 本体：npm 包 `@iterx/runtime`，由 iterxAI `apps/desktop/scripts/build-node-host.mjs` 从桌面端同一份源码构建（主进程服务 + renderer 页面，不含 electron、AI、自动更新与窗口外壳），与桌面端同版本号。原生依赖（better-sqlite3、serialport、node-pty）在用户机器上按 Node ABI 安装，一个包服务所有平台；需要 Node ≥ 22。
- 定位顺序：`ITERX_RUNTIME_DIR`（显式目录，开发/CI 用桌面仓库的 `dist-node-host`）→ `ITERX_HOME/app/versions/<版本>` 已装版本 → `npm install --prefix` 安装 `@iterx/runtime@<ITERX_RUNTIME_VERSION 或 protocol-<协议号>>`（dist-tag 由桌面端发版维护，同协议 CLI 自动跟随最新桌面界面）（`ITERX_RUNTIME_PACKAGE` 可指向本地 tarball）。安装跨进程加锁，装好后清理旧版本；注册表不可达时用本机最新已装版本并标 `stale`。
- 启动握手（协议 3：project:verify 回执为类型化运行；更旧协议的运行时启动前拒绝 `RUNTIME_PROTOCOL_MISMATCH`，fix `iterx runtime install`）：`node main.mjs --home <ITERX_HOME> --api-base <apiBase>`；登录令牌只经标准输入 `{"sessionToken": …}` 交付，不进命令行与环境变量。运行时写 `ITERX_HOME/app/runtime.json`（0600）并在 stdout 打印同一行握手 `{kind:'iterx-runtime', protocol, version, features:['web-host','iterb'], iterb:{package, apiVersion, implementation, features, requiredFeatures, home}, pid, origin, token, apiBaseUrl, sessionDigest, startedAt}`；`runtime-manifest.json` 同样带 `protocol`、`features` 与 `iterb` 身份。
- iterb 目录：运行时与 CLI 同一规则（`ITERB_HOME` ?? `$ITERX_HOME/runtime/iterb`）。CLI 启动运行时前比较清单里随包 iterb 的实现摘要（package-runtime/v1）与自己 iterb `runtimeInfo()` 的摘要：相同则共用 CLI 的目录；不同（如运行时带桌面补丁版 iterb）则以环境变量 `ITERB_HOME=$ITERX_HOME/runtime/iterb-<摘要前 12 位>` 启动，并附 `RUNTIME_ITERB_SEPARATE_HOME` 警告说明缓存不共用的原因；复用时核对握手回报的 `iterb.home`，启动后核对摘要与目录（不符 `RUNTIME_ITERB_MISMATCH`）。
- 复用：健康检查 `GET /web-host/health`（带 `x-iterx-web-token`）通过，且协议、后端地址、登录摘要（sha256 前 16 位）与 iterb 目录都一致才复用；任一不符就停掉旧进程按当前登录重启。阶段地址 `GET /web-host/project-url?path&stage`，阶段表只在运行时里。空闲 10 分钟无浏览器会话自动退出；`iterx runtime stop` 发 SIGTERM。
- 错误码：`RUNTIME_DIR_INVALID`、`RUNTIME_UNAVAILABLE`、`RUNTIME_INSTALL_FAILED`、`RUNTIME_PROTOCOL_MISMATCH`、`RUNTIME_START_FAILED`、`RUNTIME_START_TIMEOUT`、`RUNTIME_STAGE_UNKNOWN`（均为退出码 3，带 fix）。
- 能力边界：系统文件选择框（`E_HOST_DIALOG_UNAVAILABLE`）、图片编解码、本机加密存储、AI/聊天、自动更新、系统通知、BLE、rg 搜索与机器操控不在运行时里，调用时给受控错误，不伪装成功。

## 账号与登录关卡（`src/core/capabilities.mjs` 唯一真相源）
**使用 iterx 需要 IterxAI 账号**（产品决定：每个 CLI 用户都有账号，便于 share 与社区）。注册与登录都在 IterxAI 社区网站完成（`iterx login` 打开或打印的设备授权页 `https://community.iterx.ai/#/device?code=…`，码已预填），不在桌面端。CLI 登录不改变桌面端的登录身份和计费配置。

| 级别 | 含义 | 命令 |
|---|---|---|
| `public` | 不过关卡 | `help`/`--help`/`--version`（分发器先处理）、`login`、`logout`、`whoami`、`doctor`、`mcp` 服务进程本身；MCP 工具 `get_help`、`whoami`、`doctor` |
| `account` | 需登录 | 其余全部命令与 MCP 工具，**包括 create/init/setup**（项目归属到账号，便于 share） |

只有这两级；没有 AI 级别。

- 关卡 `requireLogin()`：分发器（`src/cli.mjs`）对非 public 命令、MCP `callTool` 对非 public 工具（参数校验之后）调用。未登录 / 凭据过期 / 已记录吊销 → `LOGIN_REQUIRED`（退出码 3，`fix: "iterx login"`），消息中英双语「使用 iterx 需要 IterxAI 账号：运行 iterx login，在浏览器中注册/登录并授权」，`data = {loggedIn:false, reason:"not_logged_in"|"expired"|"revoked"|"other_backend"|"credentials_corrupt", loginCommand, agentHint, storedApiBase?}`。非 TTY 或 `--json` 时消息末尾附给 agent 的提示（请人类运行 `iterx login`，或 `iterx login --no-wait --json` → 转告 `loginUrl` → `iterx login --poll <deviceCode>`）；MCP 的 fix 为 "ask the user to run `iterx login` in a terminal (it opens a browser to register/sign in), then retry"。
- 凭据 `$ITERX_HOME/credentials.json` 记录签发它的 `apiBase`：与当前 `ITERX_API_BASE` 不同 → `reason:"other_backend"`（本后端未登录），令牌**绝不**发往别的后端（关卡不联网校验、Catalog 不附 Bearer、whoami 不调 /me）；`logout` 的服务端撤销发往签发它的 `apiBase`。文件存在但读不出或不是合法凭据 → `reason:"credentials_corrupt"`（消息写明文件路径），不当作静默登出。`ITERX_TOKEN` 不带地址，不受此限。
- 凭据、`device-login.json`、`auth-check.json` 都经 `src/core/fsx.mjs` 原子写（临时文件 + rename，0600，目录 0700），读者只见旧文件或新文件；`device-login.json` 与 `auth-check.json` 的读、写、读-改-写都在各自的短时独占锁 `<文件>.lock` 内完成（`fsx.withLockSync`：排队最多 10 s；持有者存活就不回收，死进程的锁立即回收，存活但超过 60 s 视为 pid 复用后回收）：并发进程不丢别的地址的条目，旧登录流程不会覆盖或删掉新流程刚存的设备码（`updateDeviceLoginIf` / `clearDeviceLogin(env, code)` 锁内比对），Windows 上读者也不会让写者的 rename 覆盖 EPERM。读错误（EPERM/EBUSY/EISDIR…）绝不当作空缓存。
- 校验缓存记录失败（锁排队超时 `LOCK_TIMEOUT`、只读 home、读写错误）不让命令失败——登录已在线证实——但绝不静默：关卡、`login`、`whoami` 把 `AUTH_CACHE_WRITE_FAILED`（message 含路径与原因，fix 指明持锁进程或目录权限）放进信封 `warnings`（status `warn`；吊销记录失败时随 `LOGIN_REQUIRED` 错误信封的 warnings 返回）；缓存读不出 → 按无缓存判定（照常在线校验）并附 `AUTH_CACHE_UNREADABLE`；`logout` 删不掉缓存 → `AUTH_CACHE_CLEAR_FAILED`。
- 校验缓存 `$ITERX_HOME/auth-check.json`（0600）：`{version:2, checks:{[apiBase]:{tokenHash, validatedAt?, checkedAt?, revoked?, user?}}}`，按后端地址分条（最多 8 条），只存令牌 sha256 摘要与公开用户字段，不存令牌；旧版单条格式读入时自动迁移。12 小时免联网与吊销只认「当前 apiBase + 当前令牌」那一条；某地址拒绝令牌不影响其他地址的记录。
- 最近一次成功在线校验不足 12 小时 → 不联网放行；否则 `GET /api/v2/auth/me`（5 s 超时，401/403/404 回退 v1）。成功 → 刷新缓存；没有端点接受且任一端点 401/403（例如 v2 401 + v1 404）→ 记为吊销并立即 `LOGIN_REQUIRED(revoked)`，之后不联网直接拦截，直到换新令牌。
- 离线（后端不可达或 `ITERX_OFFLINE=1`）：本令牌在**任一**地址上最近一次成功校验（未被吊销的条目）在 7 天内 → 放行并附 `LOGIN_OFFLINE_GRACE` 警告（`lastValidatedAt`、`lastValidatedApiBase`；换了 `ITERX_API_BASE` 且新地址不可达也算）；否则 `LOGIN_CHECK_OFFLINE`（退出码 3，要求联网一次，`data.lastValidatedAt/lastValidatedApiBase` 给出真实的最近一次成功校验，从未成功过为 null）。未来时间的 `validatedAt` 不算数。
- 写缓存：设备码登录成功、`login --token --verify`、`whoami` 在线成功、关卡在线成功；`logout` 删除缓存。
- `iterx whoami` 不过关卡：未登录 / 过期 / 被拒返回 ok + `data.loggedIn=false, reason` + `LOGIN_REQUIRED` 警告。`iterx doctor` 的 `login` 检查只看本地缓存，与关卡同一判定（`localLoginStatus()`）：本令牌在任一地址最近一次成功校验在 7 天内为 `ok`（关卡至少会离线放行），未登录 / 过期 / 吊销 / 别的后端 / 凭据损坏 / 超过 7 天未校验为 `fail`（fix `iterx login`）。
- 每日心跳（`src/core/ping.mjs`）：过了关卡且不是离线宽限时，与命令并行 `GET /api/v2/cli/ping`（Bearer + `User-Agent: iterx-cli/<版本>`，2 s 超时），成功后 24 h、失败后 1 h 内不再发，状态按后端地址分条写 `$ITERX_HOME/ping.json`；命令渲染后等它结束，`data.latest_version` 比本机新且非 `--json` 时 stderr 提示一行。任何失败都不改信封与退出码；`ITERX_NO_PING=1` 或 `ITERX_OFFLINE=1` 不发。发往主后端的所有请求（`/auth/me`、设备码登录、问题上报、心跳）统一带 `CLI_USER_AGENT`（`core/config.mjs`）。
- 云端元件库需要登录：`/api/v1/catalog-cloud/release` 被拒（401/403）报 `PARTS_LOGIN_REQUIRED`，auto 源回退离线目录。
- MCP：所有工具都出现在 `tools/list`（会话中途登录也能用），每项带 `_meta["iterx/tier"]`（`public`/`account`）；非 public 工具未登录调用返回 `LOGIN_REQUIRED` 工具错误，关卡警告并入工具结果的 `warnings`。工具参数投影：用户值（query、id、dir、topic）放在 `--` 之后作位置参数，选项值写成 `--opt=value`，`"-5V regulator"` 这类值不会被当成 flag。

## 项目文件（与桌面端一致，CLI 只读写这些）
- `iterx.json`（manifest：name, firmware.boardId, …）
- `docs/01-selection.json`（Selection：成员、Part/SKU；不存模块关系 `connections`，`protocol_config` 不存引脚字段）
- `board/netlist.json`（功能针脚连接，唯一接线真相；成员只存实例引用，写入合同 cli-core `BoardNetlistWriteSchema` 拒收 `part_model`/`part_pins`）
- `src/main.ino` 是起步工程的唯一固件入口。操作方式为 `editMode: code_driven`，编程阶段直接绑定这个文件，类型为 `code`。
- `build/receipt.json`（构建回执：boardId, fqbn, sourceSha256, artifacts[{path,sha256}], createdAt, toolchain）
- `sim/*.plan.json`（SimScenarioPlan，`iterx sim run --plan`；旧 `sim/*.yaml` 场景经转换运行）
- `design/constraints.json`（version 2：引脚分配 `pinAssignment.signals[] = {id, net:{componentRef, partPinId}（网络上任一已绑定非主控针脚作锚点，也收 "REF.PIN"）, controllerRef, function, candidatePinIds?, fixedPinId?, preferredPinId?, firmwareSymbol?, …}`、`routing[] = {net, …}`，不存 networkId/endpointId 与当前绑定，主控实际用脚只从网表读；`digitalInputs`/`digitalOutputs` 意图、`simulationNetwork`；仿真按键控件来自 `digitalInputs`）
- `选型/<元件>/part.json`、`skus/*.json`（项目采用快照；仿真运行网表从这里补回仿真身份，与桌面运行服务同一视图）
- `.iterx/sim/build/`（iterb 仿真构建目录，gitignore；不参与烧录）
以 IterxAI 桌面端的项目格式与共享 schema 为准。

### 接线 v2 迁移（设计二）
- 旧项目（constraints version 1 的 networkId/endpointId、selection.connections 与 protocol_config 引脚字段、网表 part_model/part_pins、board intent connections）只经 cli-core `migrateProjectWiringV2(read)` 一次性升级，CLI 不做自有换算。入口唯一：`src/project/migrate.mjs`（`withMigratedProject`）——CLI 每个本地写命令（`sync`、`parts add|remove`、`netlist connect|disconnect`、本地 `build`、本地 `sim run`）在项目写锁内、读写项目文件之前调用，`iterx pull` 落盘后立即调用；`changes` 逐个原子写出（每个文件先写 `.iterx/migrations/wiring-v2/<原路径>` 备份，已有备份不覆盖）。
- `version:2` 为标记，二次运行零变更。结果并入命令信封的 warnings（不中断命令）：`PROJECT_WIRING_MIGRATED`（改写了哪些文件；旧编译/仿真/验收证据作废一次）、`DESIGN_PIN_SIGNAL_DROPPED_BY_MIGRATION`（换算不了的信号已移出并写入 `.iterx/migrations/wiring-v2/unresolved-signals.json`，同一 id 重新声明前验收判 failed）、`WIRING_V2_ROUTING_DROPPED`、`WIRING_V2_PROTOCOL_PIN_NOT_MIGRATED`、`WIRING_V2_MIGRATION_BLOCKED`（网表读不了，什么都没迁）。只读命令（status、netlist pins、render）不迁移；经宿主的命令由宿主在 project open 时迁移。

## 数据源
- 后端 API：`ITERX_API_BASE`（默认 `https://api.iterx.ai`）。固件/工具链目录与仿真资源是公开只读路由（按 IP 限流）；云端元件库（`GET /api/v1/catalog-cloud/release`）只签发版本与限时下载地址，需 Bearer（`ITERX_TOKEN` 或 `iterx login` 保存的会话）。lane 由后端地址决定：`https://api.iterx.ai` 用 product 库，其余自定义或本地后端用 dev 库，与桌面端同一规则。路由由 IterxAI 后端提供。
- `parts` 默认源 `auto`：先云端 v5 元件库（下载 .iterxlib → 官方签名、清单哈希与全部记录核验 → 投影为 v2.5 条目，缓存一小时后复查版本，版本没变只续期），未登录 / 网络 / 后端失败回退离线目录并附 `PARTS_LOGIN_REQUIRED` / `PARTS_API_UNAVAILABLE` 警告；`--source` 或 `ITERX_PARTS_SOURCE=auto|api|local` 固定数据源。
- 读包、验签、记录校验、投影与选型排序来自 `src/generated/cli-core.generated.js`（内含打包的 zod，见 THIRD_PARTY_NOTICES.md），禁止手改；投影修订号 `CATALOG_V5_PROJECTION_REV = 33`，检索走 `IXS5` v3 列式 V8 懒加载索引（完整保真准入摘要、精确点名阻断桩、完整度优先销量调分与父子准入映射），检索同分次序用 shared `catalogSelectionTieBreak`，每行附 `recommendation`、`pool` 与抽象采购热度 `procurement_heat`（`hot`/`popular`/`normal`/`low`，已知时输出，绝不暴露原始抓取销量数字），与桌面 `search_catalog_parts` 同序同字段；桌面 CI 的 `--verify-lock` 在 shared 改动而未重新导出时失败。
- 本地制作验证包：`ITERX_CATALOG_V5_BUNDLE=<解压后的版本目录>`（manifest.json + parts/skus/index jsonl + vocab.json；相对路径按当前目录解析）时，auto/api 不连云端，改读这个包：清单逐文件 sha256、记录与条数核验，投影规则与云端包相同（任一行不过旧传输合同整包拒收），`data.source` 为 `bundle`；清单哈希 + 投影修订（etag `v5:<manifestSha>+p<rev>`）没变时复用缓存的投影行。核验失败报 `PARTS_BUNDLE_INVALID`（退出码 3），不回退云端或离线目录。写 `remote` 或不设走云端；写 `off`/`none`/`0`/`false` 或 URL 关闭云端（auto 用离线目录并警告 `PARTS_CLOUD_DISABLED`，api 与 `parts sync` 报 `PARTS_CLOUD_DISABLED`）。来源判定与读包规则来自 cli-core（shared catalog-v5/local-bundle），与桌面端元件库同步同一份；`--source local` 不受影响；`iterx parts sync` 在给了目录时核验并缓存该包。
- 离线回退：`ITERX_PARTS_DIR`（未设置时探测开发布局中的本地元件目录），读取 canonical Part v2.5 JSON。
- 官方签名元件库包同时包含型号与商品；缓存投影行中的商品按 `sku_id` 独立建立查询表，不能用 canonical `part_model.id` 去重商品。`parts get <型号ID> --facts procurement` 返回关联商品和标明 SKU 的采购链接，`get <SKU-ID>` 返回该商品及 `part_id`。型号搜索保持与桌面 AI 一致的排序，不自动绑定或购买；签名包版本控制型号与商品缓存有效期。

## 账号与登录（社区网站设备码 RFC 8628，唯一的交互登录）
- 所有登录只发生在 IterxAI 社区网站的设备授权页（地址来自后端 `verification_uri(_complete)`，CLI 不自己拼）。为何不用 127.0.0.1 回环授权码：浏览器点「继续」时 CLI 进程若已退出（关终端、Ctrl+C、旧链接、浏览器与 CLI 不在同一台机器），用户只会看到一张打不开的回调页；设备码由 CLI 轮询，进程退出后码仍有效，`iterx login --continue` 续等，SSH/远程同样可用。后端仍保留 `iterx-cli` 授权码客户端（`POST /api/v2/auth/token`）供已发布的 0.4.0 使用，当前 CLI 不再调用。
- 后端路由（IterxAI 后端，信封 `{success, code, message, data}`）：
  - `POST /api/v2/cli/device/code {client_name?}` → `device_code, user_code(XXXX-XXXX), verification_uri, verification_uri_complete, expires_in:600, interval:5`（`verification_uri` 指向社区 `#/device`）；同 IP 10 分钟 10 个，超限 429 `RATE_LIMITED`。
  - `POST /api/v2/cli/device/token {device_code, grant_type?}` → 成功 `{session_token, access_token, token_type, scope:"cli", expires_at, user}`；未完成为 400 `AUTHORIZATION_PENDING` / `SLOW_DOWN`（interval +5 s，上限 60 s）/ `EXPIRED_TOKEN` / `ACCESS_DENIED` / `INVALID_GRANT` / `UNSUPPORTED_GRANT_TYPE`。
  - 已登录（v2 会话）：`GET /api/v2/cli/device?user_code=`、`POST /api/v2/cli/device/approve|deny {user_code}`、`GET /api/v2/cli/sessions`、`DELETE /api/v2/cli/sessions/:id`。CLI 会话不能批准别的设备（403 `CLI_SESSION_CANNOT_APPROVE`），也不能授权别的客户端；同账号 10 分钟输错 10 次锁定。
  - device_code 只存 SHA-256，user_code 只存 HMAC；兑换为普通 30 天 v2 会话，单次有效，可列出与撤销。
- 使用 iterx 必须登录（见「账号与登录关卡」）。桌面端不参与 CLI 登录（`--desktop` 已删除，传入返回 `USAGE` 退出码 2）。
- agent 流程：`--json` 或 stdout 不是终端时，新登录默认等同 `--no-wait`（立即返回 `loginUrl` + `deviceCode` + `next`，不阻塞）；显式 `--wait`、`--open` 或 `--timeout` 才按人类流程等待。`--wait` 与 `--no-wait` 互斥（退出码 2）。
- 打不打开浏览器：默认能开就开 `verification_uri_complete`（缺省 `verification_uri`）；不开的原因写进 `browser.reason`：`--no-open` `NO_OPEN_FLAG`、`ITERX_NO_BROWSER=1`、`CI` 为真、`SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY`、非 macOS/Windows 且无 `DISPLAY`/`WAYLAND_DISPLAY` `NO_DISPLAY`、启动浏览器失败 `OPEN_FAILED`、后端没给链接 `NO_URL`、链接不是 http(s) `UNSAFE_URL`。`--open` 无视环境探测强制尝试（并表示要等）；`--open` 与 `--no-open` 互斥（退出码 2）。无论开没开，链接与验证码都写到 stderr。`--poll`/`--continue` 不再打开浏览器。会话存 `$ITERX_HOME/credentials.json`（0600，带 `loginMethod:"device"|"token"`（0.4.0 写的旧凭据可能是 `"browser"`，照常可用）、`expiresAt/scope/user`）并写登录校验缓存；成功 `data` 带 `loginMethod`、`user`、`userCode`、`browser = {opened, url?, reason?}`、`browserOpened`，人类输出首行「已登录 IterxAI：<账号>」。
- 浏览器打开（唯一实现 `src/core/browser.mjs`，login 与 `preview --open` 共用）：macOS `open`、Linux `xdg-open`、Windows `rundll32 url.dll,FileProtocolHandler`（`start` 是 cmd 内建、会解释 `&` 截断令牌，故不用），参数数组 detached spawn、不经 shell，只放行 http(s) 链接；等子进程 `spawn`（成功）或 `error`（如 ENOENT，失败 → `OPEN_FAILED`，只打印链接）事件后才返回结果；`ITERX_BROWSER` 覆盖打开命令。`preview` 的 URL 不是 http(s) → `PREVIEW_URL_INVALID`，`--open` 打不开 → `OPEN_FAILED` 警告。
- 设备码：提示「在任意设备的浏览器打开 <verification_uri_complete> 完成登录」与 `user_code`（stderr），按 interval/slow_down 轮询（后端给的间隔下限 1 s；轮询中途断网按间隔 × 2^n、封顶 60 s 退避重试直到超时，最终失败的 `NETWORK_ERROR` fix 指向 `iterx login --continue`）。`--no-wait` 能打开浏览器时打开 `verification_uri_complete`（缺省回退 `verification_uri`），并立即返回 `{userCode, verificationUri, verificationUriComplete, loginUrl, hint:"在任意设备的浏览器打开 <url> 完成登录（验证码 …）", deviceCode, expiresAt, interval, browser, next:"iterx login --poll <device_code>"}`，同时存 `device-login.json`（0600）；`iterx login --poll <device_code>` 续等（加 `--no-wait` 只轮询一次，pending 时为 `AUTHORIZATION_PENDING` 警告），`--continue` 续等本地保存的码。等待截止默认为码的过期时间（到期 → `EXPIRED_TOKEN`）；`--timeout <sec>` 提前停止 → `LOGIN_TIMEOUT`（退出码 1）。等待中收到 SIGINT/SIGTERM（或 `ctx.signal` 中止：MCP 取消、测试注入的 `deps.signal`）→ 立即停止轮询与休眠 → `LOGIN_INTERRUPTED`（退出码 130 / 143，`data.signal`）；监听只在阻塞等待期间挂上、一次性，第二次 Ctrl+C 走默认行为，有 `ctx.signal` 时不挂进程信号。超时与中断都保留 `device-login.json`，消息写明「the pending code is kept: resume with `iterx login --continue` until <expiresAt>; if it has expired, run `iterx login` again」，`fix` 为续等命令（本机存着码时 `iterx login --continue`，外来的码为 `--poll <device_code>` 且不写到期时间），`data` 同 `--no-wait` 的 pending 字段。轮询已拿到会话时以落盘为准，不因同时到达的中断丢弃。
  - 终态：`ACCESS_DENIED`（在网页批准页被拒绝）/ `EXPIRED_TOKEN` / `INVALID_GRANT`（退出码 1，清掉进行中的码，消息提示重新 `iterx login`）；服务端无设备码路由 → `DEVICE_LOGIN_UNAVAILABLE` + `--token` 指引。
- `--token <t>`（或 `ITERX_TOKEN`）直接保存令牌（`--verify` 校验）。
- `iterx logout [--local]`（等同 `iterx login --logout`）：先在服务端撤销当前 CLI 会话（`GET /api/v2/cli/sessions` 找 `current` → `DELETE /api/v2/cli/sessions/:id`；旧后端或非 CLI 会话回退 `POST /api/v2/auth/logout`；令牌已失效视为已撤销），再删本地凭据；`--local` 只删本地。`data = {removed, revoked, via?, sessionId?}`；撤销失败只给 `REVOKE_FAILED` 警告。
- `whoami` 先 `/api/v2/auth/me`，401/403/404 回退 `/api/v1/auth/me`；未登录 / 过期 / 被拒 / 别的后端 / 凭据损坏都返回 ok + `loggedIn:false` + `LOGIN_REQUIRED` 警告，被拒同时记为吊销（见「账号与登录关卡」）。

## 桌面端桥接协议（bridge）
- 桌面端运行时写连接文件 `~/.iterx/bridge/desktop.json`：`{ version:1, pid, port, token, appVersion, startedAt }`，权限 0600。
- CLI 发 `POST http://127.0.0.1:<port>/v1/<action>`，Header `Authorization: Bearer <token>`，body JSON；响应即上面的信封。
- `project.open` 回执 `data.generatedFiles = {created[], pending[]}`：`created` 是打开本身写入的文件（`simulation/*`、首次打开迁移出的 `design/constraints.json` 与 `选型/<part>/part.json` 引脚绑定快照等），`pending` 为空数组。它们都不是构建输入，不影响回执；脚手架无需预先生成。
- action：`ping`、`project.open {path}`、`project.mutate {path, requestId?, files?, patches?, deletes?, pin_assignment?}`（见命令树 project）、`project.verify-report {path, target, requireSimulationChange?}`（见命令树 verify）、`build {path}`、`flash {path, port}`（带 `artifact` 时见下方 flash.artifact）、`sim.scenario {path, plan}`、`devices`、`sim.run {path, durationMs, scenario}`（0.9 起 CLI 不再调用）、`tool.list`、`tool.run {name, args, projectPath}`、`ui.control {action, args, windowId?, timeoutMs?}`（见下节）、`ui.serve {path, stage}`（→ `{url, stage}`：桌面端按需启动本机网页宿主，URL 携带一次性令牌，页面即桌面端同一套 renderer；桌面端缺少此 action 时 CLI 报 `DESKTOP_TOO_OLD`）、`record.start {path?, windowId?, outputPath?, fps?, crf?, bitrate?, width?, height?, cropSelector?}`、`record.stop {}`、`record.status {}`。
- `ping` data：`{app:"iterx-desktop", appVersion, actions[], features[]}`。features（桌面端 shared `ITERX_CLI_BRIDGE_FEATURES`，合同 `packages/shared/src/ipc/iterx-cli-bridge-contract.ts`）：`tool.run.threadless`（白名单工具可脱离聊天线程运行）、`project.mutate`（主进程直接执行项目事务）、`project.verify-report`（主进程无窗口统一验收，回执 `{path,target,run,changedFiles}`）、`flash.artifact`（`flash {path, port, boardId, fqbn, artifact:{path,sha256}, artifacts[], receipt:{path,sha256,sourceSha256?}}` 按 sha256 烧录回执产物、不重新编译；可选字段缺失时省略，不发 null）、`sim.scenario`（无窗口受控时钟场景）、`window.record`（无系统弹窗录制桌面窗口画面为高清 MP4/WebM）、`ui.control`（操控应用窗口并查询开关状态）、`project.wiring-v2`（桌面端按“网表是唯一接线真相”读写项目：constraints version 2 的针脚锚点，打开项目时做同一迁移）。CLI 只在对端声明时使用对应行为；接线 v2 闸门在 `bridge/client.mjs` 的 `call` 一处：请求体带项目路径（`path`/`projectPath`）的动作（project.open/mutate/verify-report、build、flash、sim.scenario、tool.run、ui.serve、record.start）只发给声明 `project.wiring-v2` 的桌面端，否则 `DESKTOP_TOO_OLD`（退出码 3，动作不发出；能力取自本进程对同一连接最近一次 ping）——本地 build 沿用既有策略降级为本地编译并以 `DESKTOP_BUILD_FAILED` 告警；`test/project-mutation.test.mjs`、`test/bridge.test.mjs`、`test/record.test.mjs` 与 `test/board.test.mjs` 在 `ITERX_DESKTOP_REPO` 下用桌面端真实 zod Schema 校验 CLI 发出的每个请求体。
- CLI 登录在社区网站完成。桌面端另行验证本机桥接令牌和桌面操控开关。
- 只监听 127.0.0.1；token 每次启动随机 32 字节；未知 action → `UNKNOWN_ACTION`。
- 连接文件发现：`desktop.json` 记录的 pid 不存在或 `kill(pid,0)` 返回 EPERM（别的用户的进程）都视为 stale；`ping` 回的不是 `iterx-desktop` 信封 → `BRIDGE_PEER_MISMATCH`（退出码 3，端口已被别的程序占用）。
- 项目写锁：`<root>/.iterx/project.lock` 由桌面端写队列、IterxAI 运行时与 CLI 三方共用。常量和互斥实现统一来自桌面端 shared/project-lock，CLI 经 cli-core 生成包消费：内容 `{pid, at, token}`，兼容旧 `{pid, at}`；持有者已死或超过 60 分钟即过期，等待 20 分钟、200 ms 轮询，`.iterx/` 不随锁删除。内容写完再 link 到锁名，过期按单句柄快照判定，释放/回收经 `<lock>.<id>.reclaim` 守卫复核再删；解析不了的锁按 mtime 计龄，活守卫不按时长回收。桌面和 CLI 需同时使用新引擎，旧客户端的墓地回收不具备这些并发保证。本地 CLI 写项目（build/仿真变体编译、sync、flash 产物快照）持有它（另一进程持有 → `PROJECT_LOCKED`）；经宿主写项目（`project.mutate`、`board:generate`、`sim.scenario`）时 CLI 绝不持有，由宿主写队列取同一把锁；回执与 `iterx.json` 原子写入；回执源码摘要取自被编译的暂存字节。脚手架 `.gitignore` 含 `.iterx/`。
- 有独立实现的命令优先使用桌面桥接。界面操作、桌面工具和窗口录屏均需要桌面端。
  - `check`：即 `iterx verify project`（见命令树），判定只来自引擎的统一验收；没有本地判定路径。
  - `build` 与 `flash` 由执行端报告终态。CLI 在 12 分钟后向终端标准错误流提示一次，继续等待。JSON 模式不提示。调用方显式截止时间与取消信号仍生效。请求发出后若连接中断、终态缺失、取消或超时，CLI 不重复执行。先核对原任务。
  - `build` 成功后优先复用有效回执。没有可用回执时，本地补编写入 `build/receipt.json`（`data.via:"desktop+local"`）。旧桌面端拒绝或编译终态明确报告普通失败时，本地再编并返回 `DESKTOP_BUILD_FAILED` 警告。`--local` 跳过桥接。
  - `sim run`：CLI 与桌面端用同一个 iterb 与同一份 shared 翻译，结果相同（见「仿真」）；`--plan` 在桌面端声明 `sim.scenario` 时交给桌面端无窗口执行。正式验收证据走 `iterx verify`（桥接 `project.verify-report` 或运行时 IPC `project:verify`，不需要窗口）。
  - `tool list`：声明 feature `tool.run.threadless` 的桌面端自己给每个工具标 `bridgeRunnable`（只读、验收、软件仿真等白名单为 true），CLI 原样保留并给 `false` 的工具补已知 `standalone` 等价命令；旧桌面端（`data.app === "iterx-desktop"` 且无该 feature）全部标 `false`。有不可桥接工具时附 `DESKTOP_TOOLS_THREAD_ONLY` 警告。`tool run` 的参数来自 `--args <json>`、`--args-file <file>` 或 stdin（`--args -`/`--args-file -`），必须是 JSON 对象，二者同给为用法错误；成功时 `data = {name, projectPath, result}`（桌面端已包好的信封不再二次嵌套）；`tool run` 被拒（`TOOL_ROUTE_UNAVAILABLE`）时 `error.fix` 给出等价的独立 iterx 命令；`tool run verify_iterx_project` 一律在本地拒绝（`TOOL_ROUTE_UNAVAILABLE`，退出码 2，fix `iterx verify <target> --json`）：经工具信封读结论会把跑完但没通过的验收当作 0。
  - `open`：不带 `--wait-for-bridge` 只拉起应用时 `status=warn`、`data.opened=false`、`data.next` 给出下一步；桥接不在线时按需拉起桌面端（macOS 默认 `open -a IterxAI`，即已安装的桌面端；`ITERX_DESKTOP_APP` 改应用名，`ITERX_DESKTOP_LAUNCH_CMD` 整体覆盖启动命令，开发/测试时用它避免拉起已安装版本），子进程 detach 后仍以短宽限计时器保活进程，保证总能输出信封。

### 桌面操控

`iterx ui control <action>` 和 MCP `desktop_control` 共用一条命令路径。CLI 登录后检查本机桥接 `ping` 结果。`actions` 和 `features` 都须包含 `ui.control`，否则返回 `DESKTOP_TOO_OLD`。无窗口运行时和网页预览均不提供此入口。不能经 `tool_run` 发送聊天。

桌面端独立校验开关、目标窗口和动作参数。「设置 → 工具与连接 → MCP → 允许本机工具操控 IterxAI」默认开启。关闭后保留 `ping` 和 `ui.control` 的 `status` 查询。其他桌面桥接操作返回 `UI_CONTROL_DISABLED`，包括录屏。

| MCP 工具 | 参数 | 结果 |
|---|---|---|
| `desktop_control` | `{action, args?, windowId?, timeoutMs?}` | 动作回执。目标由 `windowId` 指定，动作参数写入 `args` |
| `desktop_screenshot` | `{windowId?, surface?, format?, quality?, timeoutMs?}` | MCP 图片块和元数据，文本中不重复图片字节 |
| `desktop_chat_send` | `{text, target?, newSession?, expectedProjectPath?, expectedThreadId?, expectedTurnId?, windowId?, timeoutMs?}` | 提交到真实对话并返回会话、回合编号。按桌面模型配置计费 |
| `desktop_chat_wait` | `{windowId, threadId, turnId, target?, timeoutMs?}` | 等指定回合结束，核对窗口、会话和回合 |

`args` 必须是 JSON 对象。CLI 用 `--args` 传 JSON，用 `--args-file` 读文件，或用 `--args -` 读标准输入。`windowId` 对应 `--window`，为正整数。`timeoutMs` 对应 `--timeout`，默认为 30 秒，`chat.wait` 默认为 60 秒。单次范围为 1 至 600000 毫秒。CLI 可加单位 `ms`、`s`、`m`。下表只列动作参数。

| 动作 | 参数与约束 |
|---|---|
| `status`、`windows` | 先查 `enabled`。开启后读取窗口列表，选定编号，核对项目后再操作 |
| `window` | `op` 选择 `focus`、`show`、`hide`、`minimize`、`maximize`、`restore`、`fullscreen`、`exitFullscreen` 或 `close` |
| `navigate` | `path` 是应用内路由，如 `/home`。切页后用 `snapshot` 核对 |
| `snapshot`、`find` | `snapshot` 用 `offset`、`limit` 翻页。`find` 可组合 `selector`、`role`、`name`、`text` 和 `exact`。检查 `clickable` 和遮挡状态 |
| `screenshot` | `format` 为 `png` 或 `jpeg`。仅 JPEG 接受 `quality`（1–100）。坐标基于视图的 CSS 像素 |
| `click`、`move` | 传 `x`、`y`，或传能唯一定位控件的 `find` 条件。点击次数 `clickCount` 为 1–3。主页面单次左键可传 `pickPaths` |
| `drag`、`scroll` | 拖拽传 `from`、`to` 两个 `{x,y}` 点。滚动传 `x`、`y`、`deltaY` 和可选的 `deltaX` |
| `type`、`key` | 先聚焦可编辑控件，再用 `text` 输入。按键传 `key` 和可选 `modifiers` 数组 |
| `upload` | `selector` 指向主界面的文件输入框，`files` 为已获授权的本机文件路径数组 |
| `structure.control` | 在三维视图传 `view`、`explode`、`cameraPreset` 等参数。例如 `{"view":"exploded","explode":1}` |
| `chat.send` | `text` 为消息。需要新会话时传 `newSession:true`。可传 `expectedProjectPath` 绑定工程。每条任务只提交一次 |
| `chat.status`、`chat.stop` | 可传 `threadId`、`turnId` 核对目标。先查询当前回合，再决定是否停止 |
| `chat.wait` | CLI 层动作。指定窗口，`args` 带 `threadId` 和 `turnId`。CLI 轮询 `chat.status`，不向桌面端重复提交 |

查询、截图和键鼠动作可指定 `surface` 为 `window`（默认）、`community` 或 `browser`。内嵌页必须可见。查询和操作应使用同一视图。按坐标操作时，使用该视图内的 CSS 像素。指针动作和按键的 `modifiers` 可含 `shift`、`control`、`alt`、`meta`。`click` 和 `drag` 支持 `button` 为 `left`、`middle`、`right`。按键使用 Electron 标准键名。系统及开发者工具快捷键受限。桌面操控不接收任意脚本。

`click.pickPaths` 仅用于应用主页面的单次左键点击，视图须为 `window`。传入 1 至 100 个已存在的本机绝对路径，每个最多 4096 个字符。仅限本次点击直接打开的工程目录、文件、导入工程快照或导入元件库选择器。文件类型、数量须符合选择器要求。权限和系统确认仍由用户决定。

工程测试先核对 `snapshot.state.project.path`，把绝对路径原值传给 `expectedProjectPath`（1 至 4000 个字符）。收到请求时和发送前均核对工程路径。路径变化则拒绝发送。`snapshot.state.project` 为 `null` 时，先打开目标工程。

续聊时从 `snapshot.state.chat.main` 或 `snapshot.state.chat.evan` 读取 `threadId` 和 `turnId`，分别传给 `expectedThreadId` 和 `expectedTurnId`。值为 `null` 时要求对应编号为空。省略字段时跳过该项核对。若会话或回合已变更，先重新读取窗口状态。

所有聊天动作均用 `target` 选择项目对话 `main`（默认）或应用助手 `evan`。等待时传原目标和发送回执的编号。指定回合状态须为 `worked`，且流式输出和工具执行均已结束。遇到错误、停止、待审批或编号不匹配时停止等待。超时和取消等待都不能证明原任务已停止。先查询原回合，再决定下一步。调用方负责核对 `assistantText` 和项目产物。

## MCP server（`iterx mcp`，stdio JSON-RPC）
- `notifications/cancelled` 中止对应请求（命令收到 `signal`，返回 `CANCELLED`）且不再回响应；stdin 关闭时中止全部进行中的调用。
- 请求带 `_meta.progressToken` 时，命令的进度事件（`core/progress.mjs` 的 `onProgress`）转成 `notifications/progress`。
- 空批处理返回 `-32600`（Invalid Request）。
- 工具参数投影与登录关卡见「账号与登录关卡」。
- 通过 `iterx mcp --list-tools --json` 获取工具清单和参数。本版共 56 个工具。`get_help`、`doctor`、`whoami` 为 `public`，其余均为 `account`。
  - 目录与项目：`search_parts`（支持 `kind`/`full`/`limit`≤200）、`get_part`、`sync_parts_catalog`、`report_issue`、`get_help`、`create_project`、`add_part`、`remove_part`、`connect_pins`、`disconnect_pins`、`list_pins`、`pull_community_project`、`project_status`、`get_rules`、`check_project`、`sync_project`、`build_project`、`ensure_toolchain`、`doctor`、`list_devices`、`render_wiring`、`render_verification_visuals`、`whoami`。
  - 项目事务：`write_project_files {files, pin_assignment?, requestId?}` / `patch_project_files {patches, …}` / `delete_project_files {paths}` → `iterx project write|patch|delete --args=<json>`（与桌面 AI 同名工具同一条目合同）。
  - 仿真与验收：`sim_run`、`sim_devices`、`sim_capabilities {board?}`、`sim_preview_tests`（`iterx sim preview-tests`）、`sim_facts`（`iterx sim facts`）、`verify_project {target, requireSimulationChange?, trial?, test_ids?, timeout?}` → `iterx verify`。
  - 成板与三维装配：`generate_board`（含 `mode`、`prototypePlacement`、`outlineScale`、`outlineScales`、`layoutPlacement`、`planningPlacement`、`resumeManufacturing` 等，保留完整桌面回执）、`assembly_prepare`、`assembly_read`、`assembly_inspect`、`assembly_simulate`、`assembly_generate`、`assembly_undo`、`assembly_candidates`、`assembly_preview_candidate`、`assembly_installation_choices`、`assembly_inspect_installation`、`search_standard_parts`（→ `iterx assembly standard-parts`，支持全部 15 类标准件检索与 `motorSelection` 分档电机选型入参）。
  - 交付检查使用 `delivery_check`、`delivery_ai_prepare`、`delivery_ai_verify`。人工确认由用户本人完成。
  - 桌面操控使用 `desktop_control`、`desktop_screenshot`、`desktop_chat_send`、`desktop_chat_wait`。参数见[桌面操控](#桌面操控)。
  - 桌面桥接与录屏：`tool_list`、`tool_run {name, args?, timeout?}`（先取 `tool list`，只有桌面端标 `bridgeRunnable:true` 的工具才调用 `tool.run`，其余 `TOOL_ROUTE_UNAVAILABLE` 并给独立命令）、`record_window_start` / `record_window_stop` / `record_window_status` → `iterx record start|stop|status`（桌面窗口无弹窗高清录屏）。`flash`、`monitor`、`publish` 是真机或对外动作，只走 CLI。

## 工具链（iterb，受管、隔离、可离线）
- 编译、烧录、串口、端口、库与仿真全部经 `src/toolchain/iterb.mjs` 进入 `@iterx/builder`；目录 `ITERB_HOME`（默认 `$ITERX_HOME/runtime/iterb`，IterxAI 运行时同一规则），不读写用户全局 Arduino15。
- 首次使用核对 iterb 实现身份 `runtimeInfo()`：schema `iterb.runtime/1`、API 1，且具备 cli-core `ITERB_REQUIRED_FEATURES`（`build.lockedLibraries`、`simulation.artifact`、`simulation.capabilities.v1`、`simulation.device-description.v1`、`simulation.seed`、`simulation.deepSleep`、`simulation.restarts`、`signal.abort`，与桌面端同一张清单）；不符 → `ITERB_RUNTIME_INCOMPATIBLE`（退出码 3），不按 npm 版本号猜能力。
- 板卡表：`src/core/boards.mjs` 的 registry 字段全部取自 cli-core（`firmwareBoards`、平台钉住版本 `firmwareRegistry.resources`、芯片画像），PlatformIO 板（ESP8266）的 Arduino FQBN 取自芯片画像（与桌面 `iterbBoardFqbn` 同一规则）；只有桌面 registry 没有的英文短名、默认波特率、USB VID:PID、CLI 别名与脚手架信息留在 `CLI_EXTRAS`。
- `iterx toolchain ensure` 幂等：空草图预热编译器、准备上传/串口工具、按依赖闸门得到的锁定闭包把库装进 iterb 版本库（`libraries/<名称>/<版本>/`，依赖它的库在前）；`--check` 只报告、`--offline` 不联网；auto 另报告 `data.simulation`（iterb 能力表摘要）。模拟器本体由 iterb 在第一次 `sim run` 时按需下载。`--json` 时进度以 NDJSON `{"type":"progress",phase,id,bytes,total,message,done}` 写 stderr。
- 代理：环境里有 `HTTPS_PROXY`/`https_proxy` 时 bin 入口以 `NODE_USE_ENV_PROXY=1` 重启自身（Node 22.21+，`ITERX_NO_PROXY_REEXEC=1` 关闭），并把回环地址并入 `NO_PROXY`；桥接与运行时请求直连回环。

## 固件库（依赖闸门，与桌面端同一份）
- 规则：cli-core `resolveFirmwareDependencies`（桌面 shared `firmware/dependency-gate.ts`）。`src/main.ino` 的每个 `#include`：标准头与板卡 builtin 放行；registry 库必须由 `iterx.json` `firmware.dependencies` 精确锁定且依赖闭包齐全；排除名单（无可核定许可证、专有、配置无法确定、索引外）、跨芯片 builtin、架构不符、工具链里没有的头都拒绝；许可证本身不是闸门：GPL/LGPL 库与宽松许可库一样锁定、编译（许可证是用户的选择，只提醒，见下条 `licenses`）。问题文案 `formatFirmwareDependencyIssue` + CLI 提示表（`iterx rules firmware`），错误码与桌面同为 `DEPENDENCY_UNDECLARED`（退出码 1，`details.issue` 为结构化问题）。
- `iterx sync`：依赖锁 = selection `driver_library` 命中的 registry 库及闭包 + 桌面 `declareRegisteredFirmwareDependencies` 按 `#include` 补锁；补锁后仍不过闸门的写进 skipped。`iterx create` 按同一规则写入锁。
- `iterx build` / `check` / `sim run` 先过闸门（registry 不认识的头延后给编译器证明）；编译把锁定闭包作为 `lockedLibraries` 交 iterb（版本库只暴露这些确切版本，空闭包隐藏全局库）；编译器报缺头时再跑一次不延后的闸门得到结构化问题。回执 `toolchain.lockedLibraries` 记录交给 iterb 的规格。
- 许可证提醒（cli-core `firmwareLicenseNotice`，桌面 shared `firmware/license-notice.ts`，桌面编译证据/编程页/交付页同一份）：`iterx build` 成功时 `data.licenses = { items, obligations, libraryCount, gplCount, note }`——`items` 首项是板卡 Arduino 核心（registry 平台资源的 `license`，未登记为 `null`/`unknown`，不猜），其后是 iterb 报告的实际链接用户库（`location=user`，核心自带库随核心许可证）各自的 `id/name/version/license/licenseClass`（`permissive`/`lgpl`/`gpl`/`unknown`）；`obligations` 每个出现的类别一句分发义务（宽松：保留版权声明；LGPL：分发时提供该库源码并让用户能替换该库重新生成固件，自己的代码不必公开；GPL：分发时整份固件源码须按 GPL 公开）；`note` 说明不分发就没有义务。人话输出末行 `用到 N 个开源库，其中 GPL x 个，分发前请看 licenses`。桥接 build 在本地回执新鲜时按回执补上同一字段。不弹窗、不拦截、不要求确认；MCP `build_project` 结果同一信封。
- `iterx.json` firmware 的目标字段以 registry 为准（由已解析板卡给出），依赖锁按桌面 `FirmwareSpecSchema` 校验（`FIRMWARE_SPEC_INVALID`）。

## 仿真（`src/sim/iterb-sim.mjs`）
- 流程与桌面运行服务相同：项目文件 → cli-core `assembleRuntimeNetlist`（注入 fs 读取与项目采用快照读取器，不回退元件库）→ `prepareIterbProjectRun`（与桌面运行服务开会话同一入口：电路、运行控件与结构化提示；项目声明 `simulationNetwork` 时按声明挂虚拟热点，未声明时 ESP 族挂缺省热点（CLI 没有设备构建事实，固件链接 Wi-Fi 记为未知），自带 Wi-Fi 站点的串口模组同样挂热点；不接虚拟手机；建不成的元件以其 gap 码、翻译提示以 `SIM_CIRCUIT_WARNING` 进信封 warnings，例如三针有源按键模块目录没有 pull 事实且项目未声明 `digitalInputs` 时为 `COMPONENT_NOT_WIRED`，与桌面相同）→ iterb `simCapabilities`（无引擎 `SIM_ENGINE_UNAVAILABLE` 退出码 3）→ `buildIterbScenario` → iterb `prepareSimulation`（接得上电路时构建一次）+ `simulate`（非实时、`unsupported:'report'`、从上电跑完）→ `iterbScenarioResult`。每次运行带运行种子 `SIMULATION_VERIFICATION_SEED`（与桌面验收同一显式值）。能力表声明深睡被快进（`lifecycle.deepSleep.fastForward`）时虚拟时长上限为一天、开销按醒着时间计（单步 300 s / 整跑 600 s，shared `IterbAwakeMeter`）：CLI 把 shared 给的计量 signal 并入交给 iterb 的 signal、把 iterb `simtime` 的虚拟毫秒交给 `events.progress`，醒着超限这一跑被停住 → `SIM_AWAKE_BUDGET_EXCEEDED`（退出码 4，`details.rejection` `scenario-awake-budget-exceeded`、`details.awake`）。实际供电网络在 at=0 施加；电源/EEPROM 步按 iterb 生命周期能力校验；固件凭据与虚拟热点不符时按固件对齐重跑一次。CLI 不写任何判定规则。
- 输入：`--plan <file>` 为桌面 SimScenarioPlan（`SimScenarioPlanSchema` 校验：支持步骤 `wait`（含 `until_serial`）/`press`/`release`/`set`/`serial`/`power-off`/`power-on`/`http-request`/`channel`（ble/mqtt/uart/ir/device）/`repeat`，顶层 `long_run`/`eeprom`/`peers`/`serial_expect`，断言 `equals`/`contains`/`near`/`between`/`runs`/`changes`（含 `changes.anchor`）/`observe`；`serial_expect` 只是附加条件）；无计划为自由运行（一步 wait，`--duration` 默认 5 s）；`--scenario <legacy.yaml|json>` 由 `src/sim/legacy-scenario.mjs` 精确转换（按键 press/release/click、串口输入、主控引脚电平 at/within、串口子串 → `serial_expect` count 1），引脚直驱、模拟电压、遥测、正则串口拒绝（`SCENARIO_UNCONVERTIBLE`）。计划/场景文件必须在项目内（`SCENARIO_OUTSIDE_PROJECT`）。
- 数值区间断言 `between: { min?, max?, basis: "requirement", source }` 在步骤结束时取样，含端点，至少给一个边界。CLI 本地运行和桌面端都用当前 `docs/00-requirement.md` 校验 `source`，找不到引用则在运行前拒绝。
- 回执 `data`：`{mode:'plan'|'free'|'legacy', boardId, fqbn, verdict, judged?, reason?, scenario: SimScenarioResult, run:{engine, fqbn, simulatedMs, stoppedBy, clock, firmware, boot, text, unsupported, warnings, radio?, awake?:{awakeMs, sleptMs}}, circuit:{boardRef, devices[{id,type}], wifiAlignment?}, capabilities:{engine, clock, circuit}, lockedLibraries, plan}`。`verdict` passed → 退出码 0；failed → `SIM_ASSERTION_FAILED`、blocked（无法验证）→ `SIM_SCENARIO_BLOCKED`，均退出码 4；运行前被拒 → `SIM_SCENARIO_REJECTED`（`details.rejection` 为桌面同一原因码；引擎能力边界退出码 3，计划/项目错误退出码 2）。电路缺口与能力缺口作为警告返回。
- 重复失败账本：`--plan` 与旧场景运行前过 cli-core `createVerificationRepeatLedger` 的闸门（桌面 shared 同一实现，读写同一份 `<root>/.iterx/verification-repeat-failures.json`，来源 `run_project_simulation_scenario`）：同一断言同样失败到第 2 次（`REPEATED_FAILURE_STOP_COUNT = 2`）→ `SIM_SCENARIO_REPEATED_FAILURE_STOP`（`data.repeatedFailure` 为汇报模板），之后断言与需求（`docs/00-requirement.md`）都没改时拒绝执行 `SIM_SCENARIO_REPEATED_FAILURE_REFUSED`（退出码 4，不运行）；仅含 `observe` 的计划（`scenarioPlanJudges(plan) === false`）输出 `judged: false` 与提示，不读写也不清空重复失败账本；有判据且 passed 才清记录。CLI 持有项目写锁时读改写（桌面写队列持有同一把锁）；CLI 证明不了桌面的仿真实现身份，按 shared 合同不记“不变重跑”运行身份。自由运行不过闸门。
- 桌面端路由：`--plan` 且桌面端在线并在 ping `features` 声明 `sim.scenario` → 调桥接 `sim.scenario {path, plan}`（桌面无窗口场景服务：同一计划、闸门、账本与 iterb；超时由 `desktopScenarioTimeoutMs(plan)` 按 `simScenarioStepMs` 与 `scenarioDurationBudget(null, Boolean(plan.long_run)).totalMaxMs` 计算并受 Node 32 位定时器上限 `0x7fff_ffff` 封顶），信封原样返回并附 `data.via:"desktop"`；调用时 CLI **不持有**项目写锁（桌面端取同一把 `<root>/.iterx/project.lock`）。`--local` 或 `--board` 覆盖时本机执行；旧桌面端不声明该能力时本机执行。
- `iterx sim preview-tests`（工作区 IPC `project:preview-simulation-tests`）：只读预检 `simulationTests` 草稿（支持直接对象或 `{simulationTests, constraintsVersion}` 包装，省略 `--constraints-version` 时自动哈希 `design/constraints.json`），不写项目、不跑仿真；`iterx sim facts`（工作区 IPC `project:simulation-facts`）：只读查询项目可观测输出、可注入控件、屏幕与通道清单。
- `iterx sim devices` = iterb `simDevices()`（`iterb.device-description/1` 目录，含接线、可注入参数和可观测状态）；`iterx sim capabilities [--board]` = iterb `simCapabilities`（引擎、时钟是否受控、能否接电路、设备类型、生命周期）。
- 测试：`setIterbEngine` 接缝 + `test/helpers/fake-iterb-sim.mjs` 替身离线；`ITERX_E2E=1` 跑真 iterb；`ITERX_DESKTOP_REPO` 时与桌面主进程的运行网表组装与一次运行输入（`prepareIterbProjectRun` 的网表/电路/控件/提示）逐字节比对。

## 构建回执与源码摘要
- 源码摘要规则在 `src/project/sources.mjs`，与桌面端构建回执一致：主摘要覆盖 `src/main.ino` 字节与 `iterx.json` 的 firmware 段（`sourceSha256`/`sourceDigest` + `firmwareDigest`）；当 `src/` 下存在本地头文件或附属源码时附加 `companionDigest`，防止修改本地头文件后误烧旧产物。
- `simulation/`、`docs/`、`board/` 与 `iterx.json` 其它字段都不影响摘要，所以桌面端打开项目不会让回执过期。
- 旧回执（`iterx.json + src/**` 摘要）在规则切换后判为过期，重新 `iterx build` 即可。
- 本地编译将 `src/main.ino` 与 `src/` 下本地头文件/附属源码（`*.h/*.hh/*.hpp/*.hxx/*.tpp/*.ipp/*.c/*.cc/*.cpp/*.cxx/*.S/*.s`）一并暂存为 sketch 参与编译（指向 `src/` 本地头文件的双引号 `#include "..."` 在进入第三方依赖闸门前剥离）；除 `src/main.ino` 外的其它 `.ino`/`.pde` 文件不参与编译并以 `SOURCE_FILES_IGNORED` 警告列出。

## 安全
- `flash` 只烧当前 `build/receipt.json` 指向且 sha256 匹配的产物；源码摘要过期 → `RECEIPT_STALE`。
- 绝不自动购买；采购只生成链接。
- 子进程（flash/monitor 及 iterb 自管的编译、上传、模拟器）超时或中止时杀整棵进程树（`src/core/process.mjs` 与 iterb 的 AbortSignal）；代理凭据不写进日志，遵守 `NO_PROXY`。
- 凭据只发往签发它的后端（见「账号与登录关卡」）；凭据与缓存原子写、0600。
