# iterx — 给 AI Agent 用的开源硬件工具链

<!-- 仓库首页：定位、安装、各 harness 快速开始、命令表、桥接、本地/云端、版本变更与开源范围。 -->

`iterx` 让 Codex、Claude Code、Trae、WorkBuddy、DeepSeek Harness 等 AI 编程助手直接做 Arduino / ESP32 硬件项目：查元件和针脚、校验接线、编译、软件仿真、预览、烧录、看串口。

**iterx 自身不运行模型。** 常规硬件命令不消耗 AI 额度。通过桌面操控发送的消息由桌面端所选模型回答，按该模型的账号和配置计费。命令支持 `--json`，失败时查看 `error.fix`。

> **English Quick Start** — `iterx` gives agents hardware tools and optional control of a running IterxAI desktop app. The CLI has no model of its own. Sending a desktop chat can use the app’s AI quota. Use `--json` for structured results and recovery steps.
> ```bash
> npm i -g github:iterxlab/iterx-cli#main   # Requires Node.js >= 22 (use #dev for dev branch)
> iterx login                                # Free IterxAI web account (OAuth device code)
> iterx create my-app --board uno && cd my-app
> iterx doctor --json && iterx build && iterx sim run --plan sim/smoke.plan.json
> ```
> See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for architecture, license boundaries, and security details.

> [!IMPORTANT]
> **使用前须知：iterx 需要一个免费的 IterxAI 账号。** 除 `login`、`logout`、`whoami`、`doctor`、`help`/`--version`（MCP：`get_help`、`whoami`、`doctor`）外，所有命令都要先 `iterx login`，否则返回 `LOGIN_REQUIRED`（退出码 3）。注册和登录都在网页上完成，不需要桌面端。
>
> 这道登录检查是官方发行版的产品策略，不是许可证限制。本仓库按 Apache-2.0 授权，你可以 fork 并移除它（`src/core/capabilities.mjs` 的 `requireLogin`）；移除后云端元件库等需要账号的服务端接口仍会拒绝未登录请求。详见下方[「需要 IterxAI 账号」](#需要-iterxai-账号)。
>
> **Account required:** every command except `login`/`logout`/`whoami`/`doctor`/`help` needs a free IterxAI account (`iterx login`). The check is a product policy of the official build, not a license term: under Apache-2.0 you may fork and remove it, but account-only server APIs (e.g. the cloud parts catalog) will still refuse anonymous requests.

> [!NOTE]
> **自动产品缺口上报（默认开启，可随时关闭 / Opt-Out Telemetry）：** 已登录状态下，命中 4 类已知信号时（`parts search` 无命中/部分匹配会附带搜索词 `query`、`create` 缺板型/配方模板、`sim` 命中仿真引擎能力限制、同一工具连续失败 3 次），`iterx` 默认会异步向 `https://api.iterx.ai/api/v2/agent/issue-reports` 提交匿名化产品缺口/报错留言（**不上传**用户项目源码、网表或本地文件），失败时暂存 `$ITERX_HOME/feedback-queue.json`（最多 50 条）并在下次上报或 `iterx mcp` 启动时补发。
> 桌面操控（`iterx ui` 和四个 `desktop_*` 工具）不触发自动上报。要关闭自动上报，请设置环境变量 `ITERX_AUTO_FEEDBACK=0`，或在 `$ITERX_HOME/config.json` 写入 `{"autoFeedback": false}`。详见 [SECURITY.md](SECURITY.md)。
>
> **Automatic issue reporting (default on, opt-out):** while signed in, `iterx` asynchronously posts anonymized product-gap/error reports to `api.iterx.ai/api/v2/agent/issue-reports` on 4 signals (`parts search` no/partial match including the search query, missing `create` template, simulator engine limits, or 3 consecutive tool failures), never uploading project files or netlists. Desktop control (`iterx ui` and the four `desktop_*` tools) is excluded. Disable via `ITERX_AUTO_FEEDBACK=0` or `{"autoFeedback": false}` in `$ITERX_HOME/config.json`.

## 安装

需要 Node.js ≥ 22 和一个 IterxAI 账号（`iterx login` 在网页注册或登录）。独立硬件流程无需桌面端。窗口操控需要在本机运行支持 `ui.control` 的 IterxAI 桌面端。

```bash
npm i -g github:iterxlab/iterx-cli#main                          # 全局安装 iterx（稳定分支，或 pnpm add -g github:iterxlab/iterx-cli#main）
npm i -g github:iterxlab/iterx-cli#dev                           # 全局安装开发分支
iterx --version

npx -y github:iterxlab/iterx-cli --version                       # 不安装，临时运行
npx -y github:iterxlab/iterx-cli create my-robot --board uno     # 不安装，直接建项目
```

需要配置 agent（`iterx init/setup`）时请用**全局安装**：PATH 上的 `iterx`（POSIX 为 npm 的符号链接，Windows 为 npm 的 `iterx.cmd`）正是本安装时，生成的 MCP 配置写 `iterx mcp`；否则（开发检出、PATH 上是另一份 iterx）写当前 `node` 与 `iterx` 入口的绝对路径，`npx` 缓存目录可能被清理。升级：`npm i -g github:iterxlab/iterx-cli#main`（开发分支：`npm i -g github:iterxlab/iterx-cli#dev`）。

### 独立运行（只有 Node 22 和一个 IterxAI 账号，没有桌面端、不需要 arduino-cli）

```bash
iterx login                                      # 必需：打开网页注册/登录 IterxAI 账号并授权本 CLI
iterx doctor --json                              # 一次性体检：Node、工具链、iterb 身份与仿真能力、网络、桥接、登录，每项带 fix
iterx toolchain ensure --board esp32-devkit      # 下载并校验工具链 + 项目锁定库（幂等；装好后离线可编可烧）
iterx build && iterx sim run --plan sim/smoke.plan.json
```

编译、烧录、串口与仿真全部经 [@iterx/builder](https://github.com/iterxlab/iter-builder)（iterb）执行，工具链、库与模拟器都在 `$ITERB_HOME`（默认 `$ITERX_HOME/runtime/iterb`，与 IterxAI 运行时同一规则），不碰用户全局环境：

| 组件 | 来源与校验 | 位置 |
|---|---|---|
| 板卡平台、编译器、上传与串口工具 | iterb 直接读各厂商公开的 `package_index.json`，按需只装当前板卡配方真正用到的工具，归档按 sha256 校验；平台版本钉桌面端 registry（`arduino:avr@1.8.8`、`esp32:esp32@3.3.11`），产物与 arduino-cli 逐字节一致；编译器用空草图预热，之后离线可编可烧 | `runtime/iterb/packages/` |
| 项目库 | 只有桌面端固件 registry 里的库（精确版本）。`#include` 后 `iterx sync` 把库及其依赖闭包写进 `iterx.json` `firmware.dependencies`；build/check/sim 过桌面端同一份依赖闸门（未锁定、排除名单、架构不符直接拒绝，`DEPENDENCY_UNDECLARED`），编译时只把锁定的确切版本交给 iterb（`lockedLibraries`） | `runtime/iterb/libraries/<名称>/<版本>/` |
| 模拟器（avr8js、esp-emu、Espressif QEMU、rp2040js、Renode） | iterb 在第一次 `sim run` 时按需下载；能力用 `iterx sim capabilities --board <id>` 查 | iterb 管理 |

`--json` 时下载/安装进度以 NDJSON 事件（`{"type":"progress","phase":"download",...}`）写到 stderr，stdout 只有最终信封。`--check` 只报告不下载，`--offline`（或 `ITERX_OFFLINE=1`）禁止联网。

仿真：`iterx sim run --plan <SimScenarioPlan.json>` 与桌面端 `run_project_simulation_scenario` 是同一份合同、同一份翻译（运行网表组装、电路翻译、时间表与结果判定都来自桌面端 shared 生成的 `src/generated/cli-core.generated.js`）和同一个引擎（iterb），不需要桌面端；回执 `data.scenario` 是桌面端同一的 SimScenarioResult，`data.run` 是 iterb 运行事实（引擎、时钟是否受控、固件指纹、是否进了 setup()、屏上文字）。旧版 YAML 场景用 `--scenario` 运行时会精确转换成计划，没有对应写法的步骤会被拒绝。

## 快速开始

```bash
iterx create my-lamp --board <boardId>   # 新项目（默认为全部 agent 写入配置，--harness 可限定）
cd my-lamp
iterx setup claude                       # 或给已有项目补写某个 agent 的配置
```

然后在 agent 里说："用 iterx 做一个超声波测距、距离近时亮红灯的小装置，先软件仿真。"

各 agent 写入的文件（格式按各家官方文档核对，2026-10）：

### Codex

```bash
iterx setup codex      # AGENTS.md、.agents/skills/iterx-hardware、项目级 .codex/config.toml（[mcp_servers.iterx]）
```
项目级 `.codex/config.toml` 只在 Codex 信任该项目（trusted project）后生效。也可以加到用户级 `~/.codex/config.toml`（需全局安装，`iterx` 在 PATH 上）：
```toml
[mcp_servers.iterx]
command = "iterx"
args = ["mcp"]
startup_timeout_sec = 30
```
或 `codex mcp add iterx -- iterx mcp`。

### Claude Code

```bash
iterx setup claude     # AGENTS.md、CLAUDE.md（@AGENTS.md）、.mcp.json（type: stdio）与 .claude/skills/iterx-hardware
```
首次在该项目使用 `.mcp.json` 时 Claude Code 会请求批准项目级 MCP。用户级接入：`claude mcp add --scope user --transport stdio iterx -- iterx mcp`。

### Trae

```bash
iterx setup trae       # AGENTS.md、.trae/rules/iterx.md（alwaysApply）与 .trae/mcp.json（mcpServers.iterx）
```
需在 Trae 的 MCP 设置里打开「项目级 MCP」后 `.trae/mcp.json` 才会加载。

### WorkBuddy

```bash
iterx setup workbuddy  # AGENTS.md、.codebuddy/rules/iterx.md、.mcp.json（CodeBuddy 项目级）+ .workbuddy/mcp.json（WorkBuddy 项目级），
                       # 以及 .codebuddy/skills 与 .workbuddy/skills 下的 iterx-hardware Skill
```
也可以在 WorkBuddy「插件 → MCP 服务器 → 配置 MCP」或用户级 `~/.workbuddy/mcp.json` 里加 `{"mcpServers":{"iterx":{"command":"iterx","args":["mcp"]}}}`。

### DeepSeek Harness

在工程目录运行 `iterx setup deepseek`，按输出启动 DSH Web。
命令写入项目规则、硬件技能和 `.dsh/iterx.patch.yml`，不改全局配置。
项目补丁包含本机路径，请勿跨机器复用。

需要常驻入口时，从 iterx-cli 仓库根目录执行
`dsh plugin --profile web add ./plugins/dsh-plugin-iterx`。
安装后在工程目录运行 `dsh web`，省略 `--patch`，避免重复注册。
详见[插件安装和卸载](plugins/dsh-plugin-iterx/README.md)。

`iterx init --harness codex,claude,trae,workbuddy,deepseek`（或 `iterx setup all`）可一次配置多个；已存在的文件默认跳过，`--force` 覆盖，`--dry-run` 只列出将写入的文件。随包 Skill 位于 [`skills/iterx-hardware`](skills/iterx-hardware/SKILL.md)。

## 命令

| 命令 | 作用 |
|---|---|
| `iterx help [command]` | 分组命令总览、每个命令的参数说明与示例（`--json` 给 agent；输错命令会提示相近命令；在终端里 Evan 会以彩色 ASCII 字符画打招呼，成功和出错时小脸表情跟着变，非 TTY 与 `--json` 不显示） |
| `iterx parts search <q> [--board] [--limit]` | 搜元件（在线 Catalog，离线回退本地 Part 库） |
| `iterx parts get <id> [--facts pins,power,lib,procurement]` | 读型号或商品的针脚、供电、驱动库、采购链接等事实 |
| `iterx parts add <id\|型号> [--ref U2] [--role ...] [--replace] [--no-sku]` / `iterx parts remove <REF>` | 把元件一步采用进当前项目：选型条目（默认绑定默认 SKU 与主控 `firmware_board_id`）+ 网表成员（只存实例引用）+ 带针脚表的 `选型/` 采用快照，与桌面端采用元件同一份 shared 逻辑，`--replace` 原地替换同位号旧件并按 shared 换件映射改写已接针脚与约束针脚引用（对不上 `PART_REPLACE_PIN_UNMAPPED`，不写），`remove` 移除选型条目与网表成员/端点（MCP `add_part`；首选，不手写这些 JSON） |
| `iterx netlist connect <REF.PIN>... [--name] [--kind]` / `disconnect` / `pins [REF]` | 接线辅助：逐针脚按采用快照（否则目录）针脚表校验，未知针脚给出可选列表（MCP `connect_pins` / `list_pins`） |
| `iterx parts sync [--refresh] [--status]` | 下载/刷新云端元件库（约 10 MB 官方签名包，与桌面端同一份数据；需登录；慢网下首次查元件前先跑它） |
| `iterx rules [topic]` | 当前设计规则、Schema 与板卡枚举 |
| `iterx create <dir> [--board] [--recipe]` | 新建项目 |
| `iterx init [--harness ...]` / `iterx setup <harness>` | 为 agent 写入配置与 Skill |
| `iterx check` | 整项目一致性：即 `iterx verify project`，由 IterxAI 引擎（桌面端或运行时）判定，通过 0、未通过 4、引擎不可用 3 |
| `iterx project write|patch|delete|mutate [--args-file f.json | --args '<json>' | --args -] [--put <rel>=<file>]` | 经 IterxAI 项目事务写 canonical 项目文件（需求、选型、网表、约束、main.ino…）：与桌面 AI 的 `write_project_files`/`patch_project_files`/`delete_project_files` 同一份条目合同、写入前处理与原子事务（1–32 个操作一批，`status=error` 即整批未写）。桌面端在线且声明桥接能力 `project.mutate` 时由桌面端执行（打开的窗口即时刷新），否则由 IterxAI 运行时无窗口执行；iterx 自己从不写这些文件，也不持有项目写锁 |
| `iterx sync` | 同步派生字段（依赖锁、摘要） |
| `iterx status` | 项目与阶段状态 |
| `iterx toolchain ensure [--board] [--source auto\|firmware] [--check] [--offline]` | 经 iterb 安装板卡平台、编译器、上传工具与项目锁定库闭包（版本库），auto 另报告 iterb 仿真能力；幂等，装好后离线可编可烧；`--check` 只报告 |
| `iterx doctor [--board] [--offline] [--deep]` | 环境体检：Node、工具链、core、仿真引擎、网络、桥接、登录，每项带 fix |
| `iterx build [--local]` | 编译，生成 `build/receipt.json`；`data.licenses` 列出板卡核心与实际链接库的版本、许可证和分发义务（只提醒，GPL 库照常编译），人话末行“用到 N 个开源库，其中 GPL x 个，分发前请看 licenses” |
| `iterx devices` | 列出串口设备 |
| `iterx flash [--port auto] [--local] [--force-board]` | 只烧录当前回执中 SHA-256 匹配的产物。Agent 必须先取得用户同意。自动选择的板卡身份未知时返回 `BOARD_UNVERIFIED`，请显式指定 `--port`。桌面端未声明 `flash.artifact` 时走本地烧录，并附 `FLASH_LOCAL_ONLY` 警告。 |
| `iterx monitor [--until] [--timeout] [--follow]` | 串口监视 |
| `iterx sim run [--plan file.json \| --scenario old.yaml] [--duration] [--local]` / `iterx sim preview-tests` / `iterx sim facts` / `iterx sim devices` / `iterx sim capabilities [--board]` | iterb 软件仿真：SimScenarioPlan（与桌面端同一合同，支持 `wait`/`until_serial`/`press`/`release`/`set`/`serial`/`power-off`/`power-on`/`http-request`/`channel`/`repeat`、`long_run` 与 `equals`/`contains`/`near`/`between`/`runs`/`changes`/`observe` 断言，失败或无法验证退出码 4，重复失败 2 次停止，仅 `observe` 计划不改账本）、自由运行、旧场景转换；`preview-tests` 只读预检 `simulationTests` 草稿；`facts` 查询项目可观测与可注入清单；设备模型目录与板卡仿真能力 |
| `iterx verify <target> [--require-simulation-change true\|false] [--trial] [--test-ids <id,...>]` | 正式阶段验收与仿真试跑：target 支持 `firmware/simulation/connection/selection/requirements/prototype/board/procurement/pin-consistency/assembly/project`。正式验收由桌面端 `verify_iterx_project` 同一实现无窗口执行（桌面端开着走桥接 `project.verify-report`，没开走 IterxAI 运行时 IPC `project:verify`，全部目标含 `assembly` 均不需要桌面窗口），报告写入 `.iterx/verification/<target>.json`，通过退出码 0，failed/blocked/partial/unverifiable 退出码 4 并在 `data.report` 附完整回执。`--trial [--test-ids <id,...>]`（仅限 `simulation`）经 `project:trial-simulation` 执行非回执试跑，不覆盖正式回执、不触发重复失败锁定 |
| `iterx dev-verify [path] [--board <id>] [--plan <file>] [--skip-sim] [--with-board] [--with-assembly] [--local]` | 开发期一站式联检入口：按顺序串联 `check → build → sim`（及可选只读 `board` / `assembly` 摘要检查），快速返回各阶段耗时、摘要与可执行 `error.fix`（不替代正式 `iterx verify <target>` 验收） |
| `iterx board generate [--mode plan\|prototype\|layout\|board\|generate\|reroute] [--prototype-placement preserve\|search\|adjust] [--outline-scale <0.2..3>] [--layout-placement optimize\|adjust] [--resume-manufacturing [true]] [--outlines-file f.json] [--outline-scales "[1.05,1.1,1.2]"] [--planning-placement preserve\|search\|adjust] [--process double\|single-top] [--double-sided]` | 用桌面端同一份成板引擎生成 PCB（参数与桌面 `generate_board` 工具同一投影：plan 只读比较板框/缩放候选、prototype 采用初版、layout 摆放并自动布线、`--resume-manufacturing` 只从已保存板图补制造文件）：初版采用 → 布局 → 自动布线 → DRC/ERC → Gerber、钻孔与嘉立创下单包（`board/jlc/iterxai-jlc-ready.zip`）。桌面端开着就在桌面端里算，否则在 IterxAI 运行时里算，**不需要打开桌面窗口**。完整保留桌面回执字段（`prototype`、`boardMounting`、`qualityHandoff`、`webGeometryConfirmation`、`unverifiedPadAcceptance`、`manufacturingContinuation`、`blockingIssues`、`warnings`）；固件证据以非阻断 `FIRMWARE_EVIDENCE` 警告回报，不阻断成板；门禁未过退出码 4，`error.fix` 给下一步 |
| `iterx assembly prepare\|read\|inspect\|simulate\|generate\|undo\|candidates\|preview-candidate\|installation-choices\|inspect-installation\|standard-parts [--args-file f.json \| --args '<json>'] [--preview] [--motor-selection '<json>' \| --motor-selection-file <file>]` | 用桌面端/运行时同一份三维装配与 V3 Replicad 内核无窗口准备、预览、提交、撤销、管理候选与安装检查、精检与模拟三维外壳结构（`design/structure/*`），并通过 `standard-parts`（由 `cli-core` 同源驱动）检索全部 15 类标准件（`screw`/`nut`/`washer`/`insert`/`standoff`/`pin`/`bearing`/`linear`/`transmission`/`actuator`/`profile`/`bracket`/`electrical`/`piping`/`other`），输出 `displayName`、配孔规格 `holeSpec`（含 `set-screw` 用途提醒）、坐标系约定 `geometry`（`STANDARD_GEOMETRY`）、执行器物性 `actuatorRatings`、减速电机参考 `gearmotorReference`、误传 `shape` 时的候选族 `candidateIds`，并支持 `--motor-selection` / `--motor-selection-file` 减速电机分档选型；`generate` 按需经 `product-cad:prepare-source` 冻结代码包后求值干涉并落盘，存在失败冲突时返回退出码 4（`ASSEMBLY_CHECK_FAILED`） |
| `iterx deliver check\|ai-prepare\|confirm\|ai-verify\|reset [--target <checklist:<id>\|web-geometry\|unverified-pads\|network-design-risk>] [--all] [--item <id>] [--track <human\|ai\|all>] [--note "<说明>"] [--verdict <passed\|failed>] [--model <id>] [--summary "<结论>"] [--evidence-json '<json>' \| --evidence <kind:ref:summary>...] [--concerns-json '<json>'] [--fingerprint <fp>] [--pin <REF>=<style>]... [--offline]` | 仅作用于最终交付前的双轨强阻断门禁：A 组 7 项确认清单（针脚方向与 90° 弯针/未焊线索、插针连接与公母配对、PCB DRC/ERC 与焊盘几何、3D 模型结构、物理与电路模拟、可组装性、结构防散架连通性）+ B 组 3 项板级确认（`web-geometry` 网络来源焊盘、`unverified-pads` 未核实焊盘、`network-design-risk` 网表变更风险）；`check` 同时输出人工/AI 双轨状态、证据条数、失效标志与指纹；`ai-prepare` 只读返回精确 `fingerprint`、`canVerify`、`findings`、`pinOrientationAudit`、`boardContext` 与本机可读图片/文档/URL 证据清单（支持 `--target` 单项或 `--all` 批量）；`confirm` 仅限人类确认（`confirmedBy: 'cli-user'`，绝不暴露给 MCP）；`ai-verify` 走受控 AI 轨（固定 `verifiedBy: 'cli-ai'`，强制指纹、≥1 条结构化证据，硬失败与 `superseded` 焊盘不可绕过，`pin-orientation` 通过须覆盖全部插针模块）；`reset` 支持 `--target`（兼容 `--item`）与 `--track <human\|ai\|all>`；任意未过项以退出码 4 阻断交付 |
| `iterx preview [--stage need\|select\|code\|sim\|connection\|board\|structure\|make\|parts] [--open] [--desktop\|--no-launch]` / `iterx render --out file.svg` | 在浏览器（或 TRAE 内置浏览器）打开与桌面端同一套的工作台：需求/方案/编程/接线与仿真（`sim` 或 `connection`，路由 `#/stage/connection`）/成板/结构/打板，以及元件库（parts）。**不需要安装桌面版**；不在项目目录里时打开工作台首页（最近项目、新建项目、元件库）。桌面端开着就用它，否则按需安装并启动 IterxAI 运行时（npm 包 `@iterx/runtime`，即无窗口的桌面端本体，首次下载一次、之后秒开、空闲 10 分钟自动退出），编译与仿真都在其中执行；`--desktop` 改为拉起桌面 App。`render` 输出静态接线图 |
| `iterx pull <社区作品网址\|作品 id\|版本 id> [目录] [--version <标签>] [--name <名>]` | 从社区拉取项目做二次开发（桌面端“从社区导入”的 CLI 对等物）：下载并校验版本摘要，按桌面端同一规则（安全路径、核心文件、大小上限）解包成新目录，iterx.json 换新项目 id（再发布是你自己的新作品），写 `docs/community-source.json` 记下直接来源版本，之后 `iterx publish` 首发即标注“源于”。快照不含构建产物，拉下来先 `iterx build` 再 sim/verify/publish。目录须不存在或为空，失败不留半成品；MCP 工具 `pull_community_project` |
| `iterx publish --category <分类> [--tags a,b] [--cover docs/cover.png] [--images a.png,b.jpg] [--attach <文件>]... [--label <版本>] [--dry-run]` | 把已验证的项目发布到 IterxAI 社区：要求构建回执新鲜，快照只含公开文本（iterx.json、docs、board、src、sim；不含隐藏目录、build/ 与制造输出），正文取 README.md（项目根内的相对路径 `.png/.jpg/.webp` 图片自动按 SHA-256 去重上传并重写提交正文的资产链接，不修改本地文件）；首发可直接带 `--cover` 与至多 6 张 `--images` 图库。工程本身走快照（可在 IterxAI 打开、三维预览）；固件 bin、上位机/游戏安装包、前端构建 zip 等其他产物用可重复的 `--attach` 附带，原样提供下载（至多 9 个、每个 ≤100 MB，图片不算附件）。首次发布建作品，之后每次追加一个不可变工程版本（作品 id 记在 `.iterx/community.json`）；`INVALID_CATEGORY` 时附带合法分类名称与 `slug`；从社区导入的工程首发时标注“源于”原作版本，来源不可访问则告警 `SOURCE_UNAVAILABLE`；作品仍在待审核时自动撤回→更新→重新提审（`WORK_RESUBMITTED`） |
| `iterx work show\|edit\|delete\|categories [--kind work\|topic\|all] [--work <id\|网址>] [--title] [--body <文件>] [--category <分类>] [--tags a,b] [--cover <图片\|附件id\|none>] [--images a,b\|none] [--add-images a,b] [--yes] [--dry-run]` | `categories` 查询社区公开分类（名称与 `slug`，默认 `work`）；`show`/`edit` 查看或修改自己社区作品的展示信息（标题、正文、分类、标签、封面、最多 6 张图库），不加工程版本；`delete --yes` 软删除社区作品并清理当前项目 `.iterx/community.json` 中记录的作品 id（`--dry-run` 只读预览）。`--body` 同样自动去重上传并重写项目内相对路径图片，不改本地文件。已提交作品编辑走社区网站“撤回修改”同一流程：图片读好并上传后才撤回→更新→重新提审（`WORK_PENDING_REVIEW`）；更新被拒时先把原内容重新提审再报错，同一张图在封面、图库与正文中只上传一次 |
| `iterx feedback report --category <missing_part\|data_error\|sim_bug\|tool_failure\|ux_friction\|capability_gap\|other> --title <文字> [--detail <文字>] [--subject <型号\|工具\|文件>] [--severity low\|medium\|high] [--tag a,b]` / `iterx feedback flush` | AI 留言板：缺元件、数据错误、仿真 bug、工具失败、体验卡点、能力缺口随手上报一条，不用等用户要求；不写用户设计内容和隐私。永不打断流程：断网或后端不可用时写入 `$ITERX_HOME/feedback-queue.json`（最多 50 条），下次上报或 `iterx mcp` 启动时补发。MCP 同名工具 `report_issue` |
| `iterx runtime status\|install\|stop` | 查看 / 预先安装 / 停止 preview 用的 IterxAI 运行时（需要 Node ≥ 22；网页里没有系统文件选择框、AI 与自动更新，其余与桌面端相同） |
| `iterx open` / `iterx bridge status` | 打开桌面端 / 查看桥接状态 |
| `iterx record start [--out demo.mp4] [--project <dir>] [--window <id>] [--fps <10-60>] [--crf <0-35>] [--bitrate <str>] [--width <160-3840>] [--height <160-2160>] [--crop <selector>] [--no-launch]` / `iterx record status` / `iterx record stop` | 无系统弹窗录制 IterxAI 桌面窗口为高清 MP4/WebM（需桌面端声明桥接能力 `window.record`）：在项目内默认定位该项目窗口并存到 `<project>/exports/recordings/`，`stop` 返回视频路径、分辨率、帧数与文件大小；MCP 工具 `record_window_start` / `record_window_status` / `record_window_stop` |
| `iterx tool list` / `iterx tool <name> --args '<json>'` | 列出 / 调用桌面端已注册工具（见下方桥接限制） |
| `iterx ui control <action> [--args '<json>' \| --args-file <file> \| --args -] [--window <id>] [--timeout 30s]` | [操控桌面窗口](#操控桌面窗口)，可定位控件、截图、输入、拖拽、操作三维视图及发起和核对真实对话 |
| `iterx mcp [--list-tools]` | 通过标准输入输出提供 56 个工具。用 `iterx mcp --list-tools --json` 获取当前版本的参数和权限。烧录、串口、社区发布、人类交付签字与长驻预览没有专用 MCP 工具。不得用界面操控绕过用户确认 |
| `iterx login [--wait\|--no-wait] [--poll <device_code>\|--continue] [--no-open] [--timeout] [--token]` / `iterx logout [--local]` / `iterx whoami` | 登录（使用 iterx 必需，见下方「需要 IterxAI 账号」）：所有登录都在 IterxAI 社区网站完成，没有账号就在网页上注册，无需安装桌面版。用一次性验证码登录（OAuth 设备码 RFC 8628，与 `gh auth login` 相同）：自动打开已预填验证码的社区授权页并打印链接与验证码，点「授权 iterx CLI」后 CLI 自动拿到会话；无图形界面 / CI / SSH 或 `--no-open` 时只打印「在任意设备的浏览器打开 <url> 完成登录」；Ctrl+C 或超时只停止等待，`iterx login --continue` 接着等同一个码；`--no-wait` 立即返回码与 `iterx login --poll <device_code>`（`--json` 或非终端调用时默认如此，`--wait` 才阻塞等待）；`logout` 先在服务端撤销 CLI 会话再删本地凭据；`whoami` 未登录时返回 `loggedIn:false` + `LOGIN_REQUIRED` 警告 |

全局参数：`--json --cwd <dir> --help --version --verbose`。

### 查询采购链接

```bash
iterx parts get <型号ID> --facts procurement --json
iterx parts get <商品SKU-ID> --facts procurement --json
```

在线同步从同一份官方签名包读取型号与商品。型号查询的 `procurement.skus` 列出关联商品，`purchase_urls` 中的 `sku_id` 标明链接所属商品；按其中的 SKU ID 查询只返回该商品的信息，`part_id` 指向其型号。`procurement.sku_id` 在型号查询中保留目录默认商品提示，多个变体不会覆盖彼此，也不会自动替工程选定商品。型号没有关联商品时，采购链接仍为空，不能据此生成购买地址。

已有签名包缓存中的商品行会自动生成独立 SKU 查询表；报价或链接随新签名包刷新。需要立即刷新时执行 `iterx parts sync --refresh --json`。默认 `parts get` 仍只展示针脚、供电、驱动库，采购时请显式使用 `--facts procurement` 或 `--full`。`parts search` 保持与桌面 AI 一致的型号排序，SKU 候选从型号采购详情读取。

### 输出信封与退出码

```json
{"ok":true,"status":"ok","data":{...},"error":null,"warnings":[]}
```

| 退出码 | 含义 |
|---|---|
| 0 | 成功（含 warn） |
| 1 | 业务错误 |
| 2 | 用法错误 |
| 3 | 环境缺失（工具链 / 桌面端 / 网络 / 未登录 `LOGIN_REQUIRED`） |
| 4 | 校验未通过（check / sim 断言失败） |

## 与桌面端的桥接

IterxAI 桌面端运行时会写 `~/.iterx/bridge/desktop.json`（端口 + 随机 token，权限 0600），只监听 `127.0.0.1`。iterx 检测到桌面端在线时，通过 `POST http://127.0.0.1:<port>/v1/<action>` 把动作交给桌面端，与桌面端共用同一把项目写锁，复用其受管工具链。各命令的实际行为：

| 命令 | 桌面端在线时 |
|---|---|
| `open` | 桌面端为项目打开独立窗口（`/stage/code?path=…`）；`data.desktop.generatedFiles` 列出桌面端打开时写入的文件（`created`：`design/constraints.json`、`选型/<part>/part.json`、`simulation/*`；`pending`：空数组），这些都不影响构建回执。不在线时拉起桌面端（`ITERX_DESKTOP_LAUNCH_CMD` 可自定义启动命令） |
| `record` | 桌面端声明 `window.record` 时无系统弹窗直接采集目标窗口合成帧编码为 MP4/WebM（`record.start` / `record.status` / `record.stop`）；未在线时 `start` 默认按需拉起桌面端并等待桥接，旧桌面端返回 `DESKTOP_TOO_OLD` |
| `check` | 桥接 `project.verify-report target=project`（与 `iterx verify` 同一路由与判定） |
| `build` | 优先复用有效回执。桌面端编译成功但没有可用回执时，本地补编一次。旧版本明确拒绝或桌面端明确报告普通编译失败时，转本地编译并附 `DESKTOP_BUILD_FAILED` 警告。 |
| `sim run` | `--plan` 在桌面端在线且声明 `sim.scenario` 时经桥接无窗口执行（`data.via:"desktop"`，共用桌面项目写锁与重复失败账本）；加 `--local` 或覆盖 `--board`、以及自由运行均在本机用同一 iterb 与 shared 翻译执行 |
| `ui control` | 通过 `ui.control` 操控应用窗口。使用 `status` 查看开关。窗口操控只走桌面端，无离线替代 |
| `tool list` | 列出桌面端注册的产品工具。只有标记 `bridgeRunnable:true` 的工具能由 `tool run` 直接运行。其余查看 `standalone` 或 `DESKTOP_TOOLS_THREAD_ONLY` 警告 |
| `tool run` | 成功时 `data = {name, projectPath, result}`；不可桥接的工具返回 `TOOL_ROUTE_UNAVAILABLE`，`error.fix` 给出等价的独立命令（如 `iterx build --json`）；`verify_iterx_project` 一律本地拒绝并指向 `iterx verify <target> --json` |

编译或烧录等待 12 分钟后，终端提示一次并继续等待。`--json` 模式只返回结果。等候期间请勿重复发起同一任务。连接中断或停止等待后，先查看原桌面任务和设备状态。CLI 不会因丢失回执而再次烧录。

`--local`（`build` / `flash` / `sim run`）跳过桥接。有独立实现的命令可在本地或 IterxAI 运行时执行。`iterx bridge status --json` 查看桥接状态。

### 操控桌面窗口

先用 `iterx login` 登录 CLI，再打开桌面端。桌面操控默认开启。只让可信的本机客户端连接。截图、项目内容和聊天结果会返回给调用方。无需操控时，在「设置 → 工具与连接 → MCP」关闭「允许本机工具操控 IterxAI」。这会禁止本机工具操控客户端并停止录屏。独立硬件命令和应用内接入的外部 MCP 服务仍可使用。

```bash
iterx ui control status --json
iterx ui control windows --json
# 以下用 3 举例，请换成 windows 返回的目标窗口编号
iterx ui control snapshot --window 3 --json
iterx ui control find --window 3 --args '{"role":"button","name":"新建项目","exact":true}' --json
```

Codex 等外部助手可通过同一个 `iterx mcp` 操控桌面端。先调用 `desktop_control` 的 `status`。仅当 `enabled` 为真时才调用 `windows`。多窗口操作请固定 `windowId`，先核对当前项目。

| MCP 工具 | 用法 |
|---|---|
| `desktop_control` | 传 `action`、`args` 和目标 `windowId`。用 `snapshot`、`find` 检查控件，再用 `click`、`type`、`key` 等操作。主页面单次左键点击可用 `pickPaths` 指定选择器要选的文件或目录 |
| `desktop_screenshot` | 返回窗口图片。截图可选主界面 `window`、内嵌社区 `community` 或浏览器面板 `browser` |
| `desktop_chat_send` | 用户同意使用桌面模型后，传 `text`、`windowId`。指定 `target` 为项目对话 `main` 或应用助手 `evan`。需要新会话时传 `newSession:true`。测试工程时用 `expectedProjectPath` 绑定快照中的工程绝对路径 |
| `desktop_chat_wait` | 使用同一窗口、同一 `target` 及发送回执的 `threadId` 和 `turnId`。默认等 60 秒。单次最长等 10 分钟 |

连续测试时，先核对 `snapshot.state.project.path`，把原值传给 `expectedProjectPath`。如果切换了工程，桌面端会拒绝发送。每轮只发送一次。等待超时后查询 `chat.status` 或继续等待同一回合。发送结果不明时先核对当前对话，避免重复扣费。收到完成状态后，还要验证回答和项目变更。遇到审批交给用户。运行 24 小时测试时，由调用方控制总时长、费用上限与异常恢复。

例如，已有发送回执时，可用以下命令再等 10 分钟。将示例中的窗口、目标、会话和回合编号换成回执中的值。

```bash
iterx ui control chat.wait --window 3 --args '{"target":"main","threadId":"thread-1","turnId":"turn-1"}' --timeout 10m --json
```

完整动作和参数见 `iterx help ui --json` 和 [桌面操控合同](SPEC.md#桌面操控)。

## 需要 IterxAI 账号

CLI 登录与桌面登录各自独立。

- **使用 iterx 需要一个 IterxAI 账号**，这样每个项目都能方便地分享到社区。注册和登录都在网页上完成（`iterx login` 打开的社区网页），**不需要安装桌面端**。
- **桌面模型按桌面端配置计费。** 通过 `chat.send` 或点按发送按钮提交对话，均会使用桌面端的真实聊天服务。
- **未登录时**，除 `help`/`--version`/`login`/`logout`/`whoami`/`doctor`（MCP：`get_help`/`whoami`/`doctor`）外的命令都返回 `LOGIN_REQUIRED`（退出码 3，`fix: iterx login`）。agent 遇到它会请你在终端运行 `iterx login`。
- **离线**：登录每 12 小时联网复核一次；断网时最近一次成功复核后 7 天内照常可用（`LOGIN_OFFLINE_GRACE` 警告），超过返回 `LOGIN_CHECK_OFFLINE`，联网一次即可。令牌被服务端吊销后立即失效，需重新登录。
- **令牌只发给签发它的后端**：切换 `ITERX_API_BASE` 后，存下的登录视为「本后端未登录」（`reason: other_backend`），请对当前后端重新 `iterx login`；凭据文件损坏时报 `credentials_corrupt` 而不是静默登出。
- **每日心跳（默认开启，可关闭）**：已登录时，需要登录的命令每天最多一次并行访问 `GET {ITERX_API_BASE}/api/v2/cli/ping`（带你的令牌与 `iterx-cli/<版本>` User-Agent），让 IterxAI 后台知道这个 CLI 还在用、用的是哪个版本，并拿回最新版本号；有新版本时命令结束后在 stderr 提示一行（`--json` 不提示）。超时 2 秒，失败静默、不影响命令；上次成功时间记在 `$ITERX_HOME/ping.json`（失败 1 小时后才重试）。设 `ITERX_NO_PING=1` 关闭（`ITERX_OFFLINE=1` 也不发）。说明：发往主后端的请求（登录复核、问题上报等）本身也带同一 User-Agent，后台据此记录会话最近使用时间，关闭心跳不影响这些请求。
- `iterx whoami` 查看当前账号；`iterx doctor` 的 `login` 一项未登录为 fail。
- **这是产品策略，不是许可证条款。** Apache-2.0 允许 fork 后删掉 `requireLogin()` 这道本地检查，我们接受这一点；服务端需要账号的接口（云端元件库签发、社区发布）照旧校验令牌，删掉本地检查也拿不到这些服务。

```bash
iterx login                       # 打开已预填验证码的社区授权页（并打印链接与验证码）：没有账号就在网页上注册，
                                  # 核对验证码后点「授权 iterx CLI」，CLI 自动拿到会话；无需安装桌面版
iterx login --continue            # Ctrl+C、超时或关了终端后，接着等同一个验证码（过期了就重新 iterx login）
iterx login --no-open             # 不开浏览器（SSH / CI / 无图形界面时自动如此），在任意设备的浏览器打开打印出的链接即可
iterx login --json                # agent 用（等同 --no-wait）：立即返回 loginUrl / userCode / hint / deviceCode / next
iterx login --poll <device_code>  # 用户批准后继续（加 --no-wait 只查一次）
iterx logout                      # 服务端撤销本 CLI 会话并删除本地凭据
```

## 本地与云端

| | 本地 | 云端 / 运行时下载 |
|---|---|---|
| 元件库 | `ITERX_PARTS_DIR` 离线 Part 库（断网回退）；`ITERX_CATALOG_V5_BUNDLE=<版本目录>` 用本地制作验证包代替云端（`remote` 或不设走云端） | IterxAI 云端元件库（`ITERX_API_BASE`，默认 `api.iterx.ai`）；下载的 `.iterxlib` 包由 `src/generated/cli-core.generated.js` 内嵌的官方 Ed25519 公钥离线验签 |
| 编译 / 仿真 / 烧录 | 全部在本地经开源 `@iterx/builder`（Apache-2.0）执行（`build --local`、`sim run --local`、`flash --local`） | 厂商公开的板卡工具链/库与仿真引擎按需下载至 `$ITERB_HOME` |
| 工作区校验 / 事务写入 / 成板 / 3D 装配 / 预览 | 桌面端在线时经本机回环桥接执行；离线仅 `render` 与 `deliver check --offline` 不依赖宿主 | 桌面端未运行时按需从 npm 下载并本地运行闭源 `@iterx/runtime`（`UNLICENSED` 无窗口桌面宿主） |
| 产品缺口自动上报（默认开启，可关闭） | 失败时暂存 `$ITERX_HOME/feedback-queue.json`（最多 50 条） | 登录态命中 4 类信号时异步上报至 `api.iterx.ai/api/v2/agent/issue-reports`（不上传源码/网表）；设 `ITERX_AUTO_FEEDBACK=0` 或 `$ITERX_HOME/config.json` `{"autoFeedback": false}` 关闭 |
| 每日心跳（默认开启，可关闭） | 上次成功时间与最新版本号记在 `$ITERX_HOME/ping.json` | 已登录时每天最多一次 `GET api.iterx.ai/api/v2/cli/ping`（只带令牌与 `iterx-cli/<版本>`，不带任何项目内容），超时 2 秒、失败静默；设 `ITERX_NO_PING=1` 关闭 |

本地硬件命令不向云端模型发送项目。执行社区发布、文件上传或桌面 AI 对话时，目标服务会接收相应内容。MCP 客户端也可将工具结果提供给其所用的模型。截图前请避开凭据和其他敏感信息。

## 0.4.1 变更

- `iterx login` 只用设备码（RFC 8628）：删除 127.0.0.1 回环授权码流程（终端关闭或 Ctrl+C 后浏览器会落在打不开的回调页）。登录页由后端 `verification_uri_complete` 给出、验证码已预填；Ctrl+C（退出码 130）或 `--timeout` 后验证码保留，`iterx login --continue` 续等；SSH / 远程机器同样可用。删除错误码 `STATE_MISMATCH`、`AUTHORIZE_FAILED`、`INVALID_CALLBACK`、`TOKEN_EXCHANGE_FAILED`、`BROWSER_LOGIN_UNAVAILABLE`、`INVALID_COMMUNITY_ORIGIN` 与环境变量 `ITERX_COMMUNITY_ORIGIN`；新增 `LOGIN_INTERRUPTED`。

## 0.4.0 不兼容变更

- 删除 `iterx ai`、`iterx parts import` 与对应 MCP 工具：iterx 不再带任何 AI 脚手架，AI 由调用它的 agent 自己完成。
- `iterx login` 改为社区网站授权（授权码 + PKCE 本机回环，无图形界面时用验证码），不再经桌面端批准；`--json` / 非 TTY 默认不等待，立即返回 `loginUrl` 与 `next`。
- 字符串参数缺值或后接另一个 flag 时返回 `USAGE`（退出码 2），不再把下一个 flag 当成值。
- 仿真场景 YAML 按 YAML 1.2 core 解析：`yes`/`no`/`on`/`off` 是字符串，`serial` 保留原文（`007` 不变成 7），重复键直接报错。
- `flash --port auto` 无法确认唯一端口上就是项目的板子时报 `BOARD_UNVERIFIED`，需显式 `--port`（或加 `--force-board`），不再盲烧。

## 开源范围

本仓库（Apache-2.0）开源：CLI、离线/本地项目文件辅助读写、本地工具链调用（基于开源 `@iterx/builder`）、软件仿真适配、静态接线图渲染、桥接与工作区 IPC 客户端、MCP server 与 agent Skill。

`src/generated/` 与 `skills/iterx-hardware/references/generated/` 是从 IterxAI 共享规则导出的生成物（板卡/库 registry、依赖闸门、选型排序、仿真翻译、云端目录 Ed25519 官方验签公钥与 agent 规则），版权归 iterxlab，随本仓库按 Apache-2.0 发布；不要手改生成物，规则问题请直接提 [GitHub Issue](https://github.com/iterxlab/iterx-cli/issues)，无需访问私有桌面端仓库。

**不在本仓库（闭源 / 专有组件）：** IterxAI 桌面端、无窗口运行时 **`@iterx/runtime`（`UNLICENSED`，桌面端未运行时由 `check`/`verify`/`project mutate`/`board generate`/`assembly`/`sim preview-tests|facts`/在线 `deliver`/`preview` 按需下载并在本地执行）**、云端后端与 Catalog 数据、PCB/3D 内核。它们通过公开协议（Catalog API、桥接协议、工作区 IPC、项目文件格式）对接。第三方组件、运行时下载项与许可证见 [NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 开发

```bash
npm install
npm test                 # node --test "test/*.test.mjs"（完全离线，无需私有仓库或账号）
npm run check:package    # 外部贡献者打包与公开内容检查 + npm pack --dry-run（离线直接通过）
```

打包约束：npm 包只发布 `bin/ src/（排除 **/*.d.ts 与 **/CLAUDE.md） templates/（排除 _desktop） skills/ README.md LICENSE NOTICE THIRD_PARTY_NOTICES.md`（以 `package.json` `files` 为准，`check:package` 另拦本机路径与大模型服务端点）；不要加 `prepare`/`prepack` 脚本（会让 `npm install -g github:...` 装出空目录）。维护者发版前另需设置 `ITERX_DESKTOP_REPO` 运行 `npm run check:release` 与 `npm run check:contracts`。

契约见 [SPEC.md](SPEC.md)，架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)，行为准则见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)，漏洞报告见 [SECURITY.md](SECURITY.md)。
