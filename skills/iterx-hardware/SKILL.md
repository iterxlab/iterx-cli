---
name: iterx-hardware
description: 用 iterx CLI 做 Arduino/ESP32 等开源硬件项目时使用：查元件与针脚、写 selection/netlist/main.ino、check、build、软件仿真、预览、成板（PCB 布线与 Gerber/嘉立创下单包）、经用户授权烧录与串口监视。需要 IterxAI 账号（`iterx login` 在网页上注册/登录），不需要桌面端。Use when designing, coding, simulating or flashing an IterxAI hardware project from Codex, Claude Code, Trae or WorkBuddy.
---

<!--
[INPUT]: 依赖 iterx CLI（`iterx --json` 信封）、当前项目文件与 Catalog/Part 动态事实。
[OUTPUT]: 提供端到端硬件交付流程（需求→选型→连接→固件→仿真→预览→烧录）与账号要求、针脚、成熟度、安全规则。
[POS]: iterx-cli 随包 Agent Skill 的手写入口（账号、调用约定、安全）；设计/固件/仿真/交付规则在 references/generated/（由 IterxAI 桌面端同一份规则生成，禁止手改），命令合同以 SPEC.md 与 `iterx <cmd> --help` 为准。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->

# IterxAI 硬件（iterx CLI）

iterx 是给你（外部 AI agent）调用的工具：你是大脑，iterx 只提供事实与动作。它自身不含任何 AI 功能，不调用 LLM，不消耗 AI 额度。

## 需要 IterxAI 账号

- **使用 iterx 需要 IterxAI 账号**（免费；便于用户分享项目到社区）。注册和登录都在网页上完成，不需要桌面端。开工前先 `iterx whoami --json`：`data.loggedIn=false` 就请用户登录。
- 未登录时，除 `help`/`--version`/`login`/`logout`/`whoami`/`doctor`（MCP：`get_help`/`whoami`/`doctor`）外的命令都返回 `LOGIN_REQUIRED`（退出码 3）。处理：用户在终端运行 `iterx login`（自动打开已预填验证码的 IterxAI 社区授权页并打印链接与验证码，没有账号就在网页上注册，核对验证码后点「授权 iterx CLI」，CLI 自动拿到会话；SSH/CI/无图形界面时只打印链接，在任意设备打开即可；中途 Ctrl+C 或关了终端，`iterx login --continue` 接着等同一个码）；或者你来跑 `iterx login --json`（`--json`/非终端时立即返回，等同 `--no-wait`，不会阻塞），把 `data.hint`（含 `data.loginUrl` 与 `data.userCode`）原样转告用户，`data.browserOpened=false`（SSH/CI/无图形界面）时提醒用户在任意设备的浏览器打开该链接，用户完成后跑 `iterx login --poll <deviceCode> --json`。登录后重试原命令。
- 登录每 12 小时在线复核一次；断网时最近一次成功复核后 7 天内照常可用（警告 `LOGIN_OFFLINE_GRACE`），超过返回 `LOGIN_CHECK_OFFLINE`，请用户联网一次。
- 切换了 `ITERX_API_BASE` 时，存下的登录不会发给别的后端（`data.reason: other_backend`），请用户对当前后端重新 `iterx login`。不要替用户保存或打印令牌。

## 调用约定

- 始终加 `--json`，按信封 `{ ok, status, data, error, warnings }` 判断；不要解析人类可读输出。
- `error.fix` 是下一步的具体命令或修改，优先照做；同一失败没有新证据不重复调用。
- 退出码：`0` ok/warn，`1` 业务错误，`2` 用法错误，`3` 环境缺失（工具链/桌面端/网络/未登录 `LOGIN_REQUIRED`），`4` 校验未通过（check/sim 断言、monitor 未匹配）。
- `warnings` 表示已执行且已保存，记录风险后继续。
- 命令全部非交互；要用户决定的事在对话里问。不知道有什么能力先 `iterx help --json`（MCP `get_help`），参数不确定先 `iterx help <cmd> --json`（含 options、examples、notes）；规则、合同、验收 SOP、枚举、板卡与受信库用 `iterx rules [overview|hardware-design|firmware-simulation|project-delivery|board-delivery|acceptance|selection|netlist|firmware|design|assembly]`，不凭记忆猜。
- 若已配置 `iterx` MCP server，可用其 49 个工具（`get_help`、`create_project`、`add_part`、`remove_part`、`connect_pins`、`disconnect_pins`、`list_pins`、`pull_community_project`、`project_status`、`search_parts`、`get_part`、`sync_parts_catalog`、`report_issue`、`get_rules`、`write_project_files`、`patch_project_files`、`delete_project_files`、`check_project`、`sync_project`、`build_project`、`sim_run`、`sim_devices`、`sim_capabilities`、`sim_preview_tests`、`sim_facts`、`verify_project`、`ensure_toolchain`、`doctor`、`list_devices`、`render_wiring`、`generate_board`、`assembly_prepare`、`assembly_read`、`assembly_inspect`、`assembly_simulate`、`assembly_generate`、`assembly_undo`、`assembly_candidates`、`assembly_preview_candidate`、`assembly_installation_choices`、`assembly_inspect_installation`、`search_standard_parts`、`delivery_check`、`record_window_start`、`record_window_stop`、`record_window_status`、`tool_list`、`tool_run`、`whoami`）；烧录、串口、社区发布、交付确认（`deliver confirm`）与长驻预览只走 CLI，并受下方授权规则约束。

## 规则来源

设计、选型、固件、仿真验收、交付与成板规则与 IterxAI 桌面端是同一份，由桌面端生成在 `references/generated/`：先读 `references/generated/rules.md`（核心规则与路由），再按阶段读对应参考；`iterx rules <topic> --json` 输出同一份内容。生成参考里的命令在 CLI 里都有：`iterx project write|patch|delete`（项目事务）、`iterx board generate`（含 `--mode plan`、`--prototype-placement search|adjust`、`--outline-scale`、`--outline-scales`、`--layout-placement`、`--resume-manufacturing true`）、`iterx assembly`（含 `prepare|read|inspect|simulate|generate|undo|candidates|preview-candidate|installation-choices|inspect-installation|standard-parts`）、`iterx sim run --plan` / `preview-tests` / `facts`、`iterx verify`（含 `simulation --trial [--test-ids <id,...>]`）。

## 能力速览

建项目（`create`/`init`/`setup`）· 体检与工具链（`doctor`/`toolchain ensure`）· 查元件与采用元件（`parts search/get/add/remove/sync`）· 接线（`netlist connect/pins/disconnect`）· 合同与板卡（`rules`）· 写项目文件（`project write/patch/delete`，项目事务）· 状态/同步/校验（`status`/`sync`/`check`）· 编译（`build`）· 仿真与验收（`sim run/preview-tests/facts/devices/capabilities`、`verify` 含 `--trial --test-ids`）· 接线图与工作台界面（`render`/`preview`）· 成板（`board generate`）· 三维装配与标准件库（`assembly`）· 社区拉取二次开发（`pull`，只写新目录）· 社区发布（`publish`/`work`，对外动作）· 真机（`devices`/`flash`/`monitor`）· agent 接入（`mcp`）· 桌面端（`open`/`record`/`bridge`/`tool`，可选）· 账号（`login`/`whoami`/`logout`，使用 iterx 必需）。用户常见说法到命令序列的映射见 `references/recipes.md`，错误码处理见 `references/troubleshooting.md`。

## 端到端流程

1. **定位项目**：`iterx status --json`。没有项目时 `iterx create <dir> --board <uno|nano|mega|esp32-devkit|esp32-s3|esp32-c3|esp8266|rp2040-pico> --json`；已有目录 `iterx init --json`；只缺 agent 配置时 `iterx setup <codex|claude|trae|workbuddy>`。
2. **需求**：起草 `docs/00-requirement.md`（第 6 步与其它文件一起提交）。只问会改变方案的未知项，其余写成标注过的假设。见 `references/generated/project-delivery.md`。

   **写项目文件只经项目事务**：需求、选型、网表、约束、`src/main.ino`、`iterx.json` 等 canonical 文件一律用 `iterx project write`（整份写，一次可提交多文件，一个原子事务）、`iterx project patch`（`json_edits` 或精确文本替换）、`iterx project delete`；载荷写进 JSON 文件后 `--args-file x.json`（Windows 的 shell 会吃掉命令行 JSON 的引号），源码可用 `--put src/main.ino=./main.ino`。不要用编辑器、Shell 或脚本直接改这些文件。`status=error` 表示整批没写：按 `error.details` 改后整批重交；`warnings` 表示已写入。selection 的 `version`/`updated_at`、netlist 的 `source.selectionDigest`、`iterx.json` 的 `firmware`/`updatedAt` 由事务生成，不要自己算。桌面端开着就由它执行（窗口即时刷新），否则 iterx 自动启动 IterxAI 运行时执行（首次下载一次）。
3. **选型**（首选一步到位）：选定元件后 `iterx parts add <id> --ref <REF> --json`（MCP `add_part`）把它放进项目——一次写好 selection 条目、网表成员（只存实例引用）和带目录针脚表的 `选型/` 采用快照，不要手写这些 JSON。`board/netlist.json` 是唯一接线真相：选型不写模块关系，约束信号按针脚锚点引用网络（`iterx rules design`）。检索：`iterx parts search "<功能>" --board <boardId> --limit 5 --json`；需要针脚/供电/库时 `iterx parts get <id> --facts pins,power,lib --json`。精确 id 写进 `docs/01-selection.json` 的草稿（`version`/`updated_at` 不写，事务生成）。见 `references/generated/hardware-design.md`。新机器首次查元件要下载云端元件库（约 10 MB 官方签名包，与桌面端同一份数据，需登录，慢网可能几分钟）：出现 `PARTS_CATALOG_SYNCING` 错误时先跑 `iterx parts sync --json`（显示进度）再查；`PARTS_LOGIN_REQUIRED` 时请用户 `iterx login`。
4. **连接**（首选）：`iterx netlist pins --json` 看针脚，`iterx netlist connect U1.GP4 D1.SDA --name I2C_SDA --json`（MCP `connect_pins`）逐针脚按目录校验后接线，未知针脚会返回完整针脚表；手写 `board/netlist.json` / `design/constraints.json` 只在这两个命令表达不了时作最后手段，端点 `REF.PIN` 的 pin id 逐字取自 `parts get --facts pins`。
5. **固件**：起草 `src/main.ino`，只用当前板卡支持的 API；第三方库只用桌面端 registry 里的（`iterx rules firmware --json`），在消费它的 selection 条目写 `driver_library`，事务把精确锁写进 `iterx.json`。见 `references/generated/firmware-simulation.md`。
6. **提交与校验**：需求、选型、`src/main.ino`、网表与约束用一次 `iterx project write --args-file delivery.json --json` 原子提交（之后的小改用 `iterx project patch`），再 `iterx check --json`（失败退出码 4，修 `error.details` 指向处，用 `project patch` 定点改，不重写整份文件）。只有文件在事务之外被改过（用户手改、旧项目）时才用 `iterx sync --json` 补派生字段。`data.desktop` 里 `firmware_pin_consistency` blocked：只交给库构造函数的引脚（如 NeoPixel 数据脚）要在 `design/constraints.json` 用可读引用声明，再 `iterx sync`，写法见 `iterx rules design`；DEFINES 分区只放 `#define` 与单行常量（见 `iterx rules firmware`）。
7. **构建**：`iterx build --json`，产出 `build/receipt.json`；`data.licenses` 列出用到的库与许可证，用到 GPL 库时向用户提一句“分发固件时整份固件源码须按 GPL 公开，不分发则没有义务”（许可证由用户决定，不拦截、不换库）。退出码 3 时 `iterx toolchain ensure --board <boardId> --json` 补齐（下载并校验，无需桌面端），仍不行就 `iterx doctor --json` 看哪一项失败并按 fix 处理。
8. **仿真与验收**：起草 `simulationTests` 前先 `iterx sim facts --json` 查项目可观测与可注入清单，再用 `iterx sim preview-tests --args-file tests.json --json` 只读预检草稿；按需先跑非回执试跑 `iterx verify simulation --trial [--test-ids <id,...>] --json`（不写正式回执、不计入重复失败账本）。按需求写 `sim/<name>.plan.json`（SimScenarioPlan：每步输入 + 原生输出断言，格式见 `references/commands.md`“仿真计划”，验收规则见 `references/generated/firmware-simulation.md`），`iterx sim run --plan sim/<name>.plan.json --json`；`data.scenario.verdict` passed/failed/blocked，失败或无法验证退出码 4。引擎是 iterb，与桌面端同一份翻译，不需要桌面端；`iterx sim capabilities --json` 看本板能仿真什么。只有本轮回执能证明行为。桌面端开着且声明 `sim.scenario` 时同一计划交给桌面端无窗口执行（`data.via: "desktop"`）。生成参考要求的阶段验收用 `iterx verify <firmware|simulation|board|assembly|project|…> --json`：由桌面引擎的统一验收执行并写正式回执（与桌面 AI `verify_iterx_project` 同一实现；通过 0；failed/blocked/partial/unverifiable 退出码 4，完整回执在 `data.report`，unverifiable 不是通过也不是失败，如实转告）。全部目标（含 `assembly` 与 `project`）均无窗口执行：桌面端开着走桥接 `project.verify-report`，没开时 iterx 用 IterxAI 运行时无窗口执行（IPC `project:verify`）。
9. **预览**：`iterx render --out wiring.svg --json` 生成接线图；`iterx preview [--stage sim|code|select|board|structure|make|parts] --json` 返回桌面端同一套工作台界面的本机 URL（不长驻；不需要桌面版：桌面端没开时自动安装并启动 IterxAI 运行时，首次会下载一次），在 IDE 内置浏览器或交给用户打开，用户可在其中看接线、编译与仿真。
10. **成板与三维外壳（按需）**：做 PCB 时先 `iterx board generate --mode prototype --json` 采用初版（板框或焊盘资料变了用 `--prototype-placement search` 重摆，缩放/微调保布局用 `--prototype-placement adjust [--outline-scale 1.1]`；协调外形尺寸时先 `--mode plan [--outlines-file f.json] [--outline-scales "[1.05,1.1,1.2]"]` 只读比较），`--mode layout [--layout-placement adjust]` 摆放并自动布线，再 `iterx board generate --json`（布线已完成只缺制造文件时 `--mode board --resume-manufacturing true`）：桌面端同一份引擎布局、自动布线、DRC，写 `board/board.json`、`board/gerber/*` 与 `board/jlc/iterxai-jlc-ready.zip`（不需要打开桌面窗口）。固件证据以非阻断 `FIRMWARE_EVIDENCE` 警告回报，不阻断成板；退出码 4 是门禁未过，板图照常保存，按 `error.fix` 与 `data.blockingIssues` / `data.manufacturingContinuation` 处理，不要为了出 Gerber 改需求或绕过门禁。做三维外壳时用 `iterx assembly prepare|standard-parts|generate [--preview]|inspect|simulate|undo|candidates|preview-candidate|installation-choices|inspect-installation`（无窗口执行，规则见 `iterx rules assembly`）。
11. **烧录（需授权）**：用户当前明确同意后 `iterx devices --json` → `iterx flash --port <port|auto> --json` → `iterx monitor --until "<regex>" --timeout 15s --json`。
12. **发布到社区（仅当用户要求）**：先 `iterx work categories --json` 查当前社区合法的作品分类名（如 `工具`、`智能家居`、`机器人`），写好 `README.md`（作品正文：做什么、怎么接、怎么验证；正文内引用项目根内的相对路径 `.png/.jpg/.webp` 图片 `![alt](docs/pic.png)` 会在提交时按 SHA-256 去重自动上传并重写为社区资产链接，不改本地 `README.md`）。工程本身走快照（publish 自动生成 `.iterx-project.json`，可在 IterxAI 打开、三维预览）；封面与最多 6 张图库配图可在首发时直接用 `--cover` 与 `--images a.png,b.jpg` 一次上传；固件 bin、上位机/游戏安装包、前端构建产物等其他产物用 `--attach` 附带（每个文件一次 `--attach`，目录先打 zip），原样提供下载，不要把它们塞进项目目录指望进快照。先 `iterx publish --category <分类> --tags <..> [--cover docs/cover.png] [--images docs/cover.png,docs/shot2.jpg] [--attach build/firmware.bin] --dry-run --json` 看快照、元数据与 `data.images`/`data.inlineImages`/`data.attachments`，再去掉 `--dry-run` 发布；把 `data.url` 交给用户。之后改了项目先提升 iterx.json `version` 再发布，作品只追加新版本。要给已发布作品加图、换封面、改标题正文，用 `iterx work edit --add-images <图> --cover <图> [--body README.md] --dry-run --json` 预览再去掉 `--dry-run`；要删除废弃或卡在待审的作品重来，先 `iterx work delete --dry-run --json` 确认再由用户授权执行 `iterx work delete --yes --json`（自动清理 `.iterx/community.json`），不要直接调社区接口。
13. **留言板**：遇到影响体验的问题（缺元件、数据错误、仿真 bug、工具失败、用户明显卡住、能力缺口）就用 `iterx feedback report`（MCP：`report_issue`）简短报一条，不用等用户要求；同一问题一轮只报一次，不写用户的设计内容和隐私。它不会失败打断流程，断网时自动暂存。iterx 会对已知缺口（搜不到、板型无模板、引擎能力限制、同一工具连续失败 3 次）自动留言并在回执里说“已自动记录到留言板”，这类不要重复报；上报之后直接继续原任务，不要停下来问用户“要不要继续”。自动留言可用 `ITERX_AUTO_FEEDBACK=0` 关闭。
14. **最终交付强阻断确认**：准备进入最终交付（下单打板/采购/导出制造包）前，运行 `iterx deliver check --json`（MCP `delivery_check`）核对全部 7 项强阻断清单（针脚方向与 90° 弯针线索、插针元件连接与公母配对、PCB DRC/ERC 与焊盘几何、3D 模型结构、物理与电路模拟、可组装性、防散架结构稳固性）。任何失败或未确认项都会以退出码 4 阻断交付；硬失败必须先修设计，实物人工确认项由用户本人执行 `iterx deliver confirm` 或在桌面交付页确认，AI 不得代签。最后向用户如实说明完成了什么、验证到哪一层、还缺什么以及哪些要用户确认。

桌面端在线时（`iterx bridge status --json`），命令自动经本机桥接共用桌面端项目写锁；桌面端拒绝时自动回退本地并附警告。`iterx tool list --json` 中只有 `bridgeRunnable:true` 的工具能 `iterx tool run <name> --args '<json>'`（Windows 上把 JSON 写进文件用 `--args-file args.json`，shell 会吃掉命令行里的引号），其余改用该项的 `standalone` 命令。桌面端离线时本地执行，信封相同。

## 硬规则

### 安全与授权
- **绝不未经用户当前明确同意就 `iterx flash`。** 编译成功、仿真通过、设备已连接、用户以前同意过别的烧录，都不是授权。烧录前告诉用户目标板、端口和产物，等用户确认。
- **绝不自动购买。** 采购只输出清单与链接；下单、付款、加工等真实动作由用户自己完成或单独授权。
- `flash` 只烧 `build/receipt.json` 指向且 sha256 匹配的产物；`RECEIPT_STALE` → 重新 `iterx build`，不手改回执；不用 `--force-board` 绕过板型不符，除非用户明确要求。
- 电压、电流、电机堵转、锂电池等安全关键参数未知或矛盾时明确标为风险；`check` 通过不等于“电气安全”。
- 不替用户登录、不读取或外传凭据；登录由用户在浏览器里完成，你只转告链接与验证码。

### 针脚与身份
- Part id、SKU id、pin id 逐字复制自本轮 `iterx parts` 结果；不从名称、丝印（D6、GPIO2）、图片或相似型号拼造。事实缺失就停下说明。
- selection 的 `instance_id` 与 netlist 的 `component.ref` 逐字一致；同型号多个实体展开成多个实例，每个 `qty=1`。
- 主控必须有确定的 `firmware.boardId`（`iterx rules selection` / `parts search --board` 给出的精确键）。
- 固件里每个 GPIO 信号一个 `#define`，值取该 Part 针脚的固件表达式；不按板名猜 SDA/SCL。

### 成熟度
- `parts` 结果的 `maturity`：L1 身份 → L2 针脚 → L3 可编程（有驱动库/目标板，或是只需内建 `digitalRead`/`analogRead` 的按键、电位器等输入件，或是固件板表里的主控板）→ L4 可仿真 → L5 可采购。`pool`（一到四级元件池，含 `facts`/`missing`）是云端目录索引推出的选型软偏好，与 `maturity` 各自独立：用户没指定件、方案常用时，同等满足需求下优先一级池；点名的件、冷门方案按需求选，不硬套；下级池的件照常可用，按 `pool.missing` 告诉用户哪些没验证；池里没有合适的就联网搜索（能联网时）或用自己的知识给型号，必要时用项目虚拟件，不过滤也不为一级池换件。成熟度只说明目录已有哪些资料，不是选型门槛，任何等级都可选；按功能、电压与板卡匹配挑件。缺编程资料时自行确定驱动（板载 I2S/UART 等原生 API 或常用库）并在回复中说明；缺仿真模型时如实说明该件行为无法由 `sim run` 证明，需真机验证；L1 没有针脚资料，接线仍受“不编造针脚”约束。
- 缺仿真模型如实报告；不改选型、不伪造 GPIO、不为“让仿真看到变化”加需求外输出。
- `check` 只证明结构一致，`build` 只证明能编译；行为只由 `sim run` 回执或真机 `monitor` 输出证明。

### 有界恢复
- 每个必需功能最多两组实质不同的检索；没有等价候选就标 unresolved 请用户取舍。
- 环境错误（退出码 3）停止改项目，按 fix 补环境；不让用户改 PATH、权限或手动清缓存。
- 引擎不支持的协议（如部分 Wi-Fi/BluetoothSerial）保留证据并停止，不改固件或网表规避。

## 参考

- `references/commands.md` — 命令速查、信封、错误码与环境变量
- `references/recipes.md` — 能力总览（CLI ↔ MCP）与常见任务配方（新建、加外设、换主控、编译/仿真失败、烧录、环境问题）
- `references/troubleshooting.md` — 按 `error.code` 分类的处理办法（全部错误与告警码）
- `references/device-models.md` — 仿真器件模型、文字探针、Wi-Fi/BLE 交互与各主控固件写法细节
- `references/hardware-acceptance-sop.md` — 第一性原理硬件验收 SOP（零信任公理、S0–S6 七阶段必过清单、高频翻车 FMEA 与无头审图命令流水线；`iterx rules acceptance`）
- `references/generated/rules.md` — 核心规则、工作方式与参考路由（与桌面端同一份）
- `references/generated/hardware-design.md` — 选型、电气闭环、身份与连接
- `references/generated/firmware-simulation.md` — 固件目标与源码、仿真验收计划、回执与无法验证
- `references/generated/project-delivery.md` — 一句话交付主流程、文件与验收恢复
- `references/generated/board-delivery.md` — 成板、焊盘资料与制造交接
