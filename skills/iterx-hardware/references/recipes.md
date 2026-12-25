# 常见任务配方

<!-- 常见任务配方：把用户的常见说法映射成 iterx 命令序列；每步都加 --json 并按信封判断。命令合同以 `iterx help <cmd> --json` 为准。 -->

每个配方都默认带 `--json`，任何一步 `ok:false` 先照 `error.fix` 做，再回到这一步。参数拿不准时运行 `iterx help <cmd> --json`（MCP：`get_help`），它会给出 options、examples 和 notes。

## 能力总览

| 用户想要 | CLI | MCP 工具 |
|---|---|---|
| 不知道 iterx 能做什么 | `iterx help --json` | `get_help` |
| 新建项目 | `iterx create <dir> --board <id>` | `create_project` |
| 把已有目录变成项目 | `iterx init [dir] --board <id>` | — |
| 给别的 agent 配置 | `iterx setup <codex\|claude\|trae\|workbuddy\|deepseek>` | — |
| 看项目进度 | `iterx status` | `project_status` |
| 环境哪里不对 | `iterx doctor` | `doctor` |
| 装编译器 / 仿真器 | `iterx toolchain ensure --board <id>` | `ensure_toolchain` |
| 找元件 | `iterx parts search "<功能>" --board <id> [--kind <大类>] [--full]` | `search_parts` |
| 元件针脚、供电、库 | `iterx parts get <id> --facts pins,power,lib` | `get_part` |
| 把元件放进/移出项目（首选） | `iterx parts add <id\|型号> [--ref D1]` / `iterx parts remove <REF>` | `add_part` / `remove_part` |
| 接线 / 拆线（首选） | `iterx netlist connect U1.GP4 D1.SDA --name I2C_SDA` / `iterx netlist disconnect` / `iterx netlist pins` | `connect_pins` / `disconnect_pins` / `list_pins` |
| 首次 / 慢网下载元件目录 | `iterx parts sync` | `sync_parts_catalog` |
| 文件格式、板卡与 V3 CAD 合同 | `iterx rules [overview\|selection\|netlist\|firmware\|design\|assembly]` | `get_rules` |
| 写 / 改 / 删项目文件（项目事务，最后手段：选型与接线先用上两行） | `iterx project write\|patch\|delete --args-file x.json` | `write_project_files` / `patch_project_files` / `delete_project_files` |
| 补派生字段 | `iterx sync` | `sync_project` |
| 校验 | `iterx check` | `check_project` |
| 编译 | `iterx build` | `build_project` |
| 软件仿真 / 断言 / 草稿预检 / 可观测清单 | `iterx sim run --plan sim/x.plan.json` / `iterx sim preview-tests --args-file t.json` / `iterx sim facts` | `sim_run` / `sim_preview_tests` / `sim_facts` |
| 仿真器能力与设备模型 | `iterx sim capabilities` / `iterx sim devices` | `sim_capabilities` / `sim_devices` |
| 阶段验收与仿真试跑（桌面端或无头运行时） | `iterx verify <firmware\|simulation\|board\|assembly\|project\|…>` / `iterx verify simulation --trial [--test-ids a,b]` | `verify_project` |
| 接线图 | `iterx render --out wiring.svg` | `render_wiring` |
| 成板（PCB / Gerber / 嘉立创包） | `iterx board generate [--mode prototype]` | `generate_board` |
| 三维外壳装配与标准件库 | `iterx assembly prepare\|read\|inspect\|simulate\|generate\|undo\|candidates\|preview-candidate\|installation-choices\|inspect-installation\|standard-parts` | `assembly_*` / `search_standard_parts` |
| 打开工作台界面 | `iterx preview --stage sim --json` | 把 data.url 在 IDE 浏览器打开或交给用户 |
| 列出板子 / 串口 | `iterx devices` | `list_devices` |
| 发布到社区（工程快照 + 附件） | `iterx publish --category <分类> [--attach <文件>]...` | —（只走 CLI） |
| 烧录（需用户当前明确同意） | `iterx flash --port <port>` | —（只走 CLI） |
| 串口输出 | `iterx monitor --until "<regex>" --timeout 15s` | —（只走 CLI） |
| 登录状态 | `iterx whoami` | `whoami` |
| 桌面端（可选） | `iterx open` / `iterx bridge status` | — |
| 录制桌面窗口演示视频（无弹窗 MP4/WebM） | `iterx record start [--out demo.mp4]` / `iterx record status` / `iterx record stop` | `record_window_start` / `record_window_status` / `record_window_stop` |
| 桌面端产品工具（只读/验收/仿真白名单） | `iterx tool list` / `iterx tool run <name> --args-file a.json` | `tool_list` / `tool_run` |

## 1. 从零做一个设备

用户说：“做一个天黑自动亮灯的小夜灯，先仿真。”

1. `iterx status --json`。返回 `PROJECT_NOT_FOUND` 时执行 `iterx create night-light --board uno --json`，然后在新目录里继续。
2. 起草需求（输入、输出、供电和验收方式），第 4 步与其它文件一起提交到 `docs/00-requirement.md`。
3. 选型：`iterx parts search "光敏电阻" --board arduino-uno --limit 5 --json` 选定后，每个元件一步放进项目：`iterx parts add <id> --ref S1 --role "检测环境光" --json`（LED、电阻同样）。它一次写好 selection 条目、网表成员和带目录针脚表的 `选型/` 采用快照；回执的 `pins` 就是可接的针脚 id。
4. 接线：`iterx netlist connect U1.A0 S1.AO --name LIGHT --json`、`iterx netlist connect U1.5V S1.VCC LED1.VCC --json`……每个针脚按目录校验，写错会返回完整针脚表。再把需求和 `src/main.ino`（以及 `design/constraints.json`）用 `iterx project write --args-file delivery.json --json` 提交；不要用它重写 selection/netlist。
5. `iterx check --json`，退出码要为 0；要改就用 `iterx project patch`。
6. `iterx build --json`。退出码 3 时先跑 `iterx toolchain ensure --json`，再重新 build。
7. 写 `sim/night.plan.json`（SimScenarioPlan，格式见 `commands.md`“仿真计划”）：光敏这类传感器用 `{"action":"set","component_ref":"<光敏位号>","value":…,"unit":…}` 设定读数（单位与量程取 `iterx sim run` 拒绝原因或 `generated/firmware-simulation.md` 的说明），再断言 LED 的 `value`/`on` 或主控 `pins.<引脚>`；然后跑 `iterx sim run --plan sim/night.plan.json --json`。引擎接不了的输入如实列为无法验证。
8. `iterx render --out wiring.svg --json`，把接线图交给用户。
9. 交付时说清楚验证到了哪一层（check / build / sim），以及还缺什么（比如真机测试）。

## 2. 给现有项目加一个传感器 / 外设

1. `iterx status --json` 看当前板型和已有实例。
2. 用 `iterx parts search` 和 `iterx parts get --facts pins,power,lib` 查新元件。
3. `iterx parts add <id> --ref S2 --json` 采用它，`iterx netlist connect U1.<针脚> S2.<针脚> --name <网络> --json` 接线（可先 `iterx netlist pins`），再用 `iterx project patch --args-file add.json --json` 只追加固件代码（`oldText`/`newText`）。不要重写整份文件。
4. 跑 `check` → `build` → `sim run`，确认原有行为没被破坏（重跑原有场景）。

## 3. 换主控板（如 Uno → ESP32）

1. `iterx rules firmware --json` 查目标板的精确 `boardId`。
2. 用 `iterx project patch` 改 selection 里的主控 item（`iterx.json` 的 `firmware` 由事务派生）；netlist 端点按新主控 `parts get --facts pins` 的 pin id 逐个改写，同一个事务提交。
3. 固件里的 `#define` 引脚按新板的事实重写。注意 3.3 V 和 5 V 电平差异，有冲突要标成风险。
4. `iterx toolchain ensure --board <新板> --json`，然后 `check` → `build` → `sim run`。

## 4. 编译失败

1. 读 `error.details` 里的编译器输出（文件:行:列）。只改指出的地方，然后再 build 一次。
2. `LIBRARY_MISSING` / `LIBRARIES_REQUIRED`：确认库名来自 `parts get --facts lib`，然后跑 `iterx toolchain ensure --json`（它会安装项目库）。
3. 退出码 3（`TOOLCHAIN_*` / `CORE_*`）：跑 `iterx toolchain ensure --board <id> --json`。仍然失败就跑 `iterx doctor --json`，按失败那一项的 fix 处理。
4. 错误没变就换个方向查原因，不要原样重跑；需要用户决定或动手时，把完整错误告诉用户。

## 5. 仿真不通过

1. `SIM_ASSERTION_FAILED`（退出码 4）：先看 `data` 里的串口日志和 GPIO 时间线，判断是固件问题还是场景写错了（时间窗口太短、引脚名不对）。
2. `SIM_ENGINE_UNAVAILABLE`：这块板没有 iterb 模拟器（`iterx sim capabilities --board <id> --json` 说明原因），编译与烧录照常，行为只能真机验证。模拟器本体由 iterb 在第一次 `sim run` 时按需下载，不需要单独安装。
3. `SCENARIO_INPUT_UNSUPPORTED`：ESP 引擎不能注入按键或引脚输入，改用串口输入，或者交给桌面端仿真。
4. `SIM_GPIO_UNAVAILABLE`：这个芯片只能捕获串口。改用串口断言，不要伪造 GPIO 行为。
5. 外设缺仿真模型时如实报告，不要为了“让仿真看到变化”改需求或固件。

## 6. 做 PCB / 用户说“出板”“打板”“要 Gerber”

1. 先确认网表与固件都在当前状态：`iterx check --json` 通过，`iterx build --json` 成功。
2. `iterx board generate --mode prototype --json` 采用初版（每次需求、方案、网络或元件变化后都要重新采用；报 `PROTOTYPE_REQUIRED` 也是这一步；板框或焊盘资料改过就加 `--prototype-placement search`，只缩放/微调保布局用 `--prototype-placement adjust [--outline-scale 1.1]`）。要协调外形尺寸时先 `iterx board generate --mode plan --outlines-file outlines.json --planning-placement search --json`（或 `--outline-scales "[1.05,1.1,1.2]"`）只读比较候选板框。
3. `iterx board generate --json`：布局、自动布线、DRC，写 `board/board.json` 与 Gerber/钻孔/`board/jlc/iterxai-jlc-ready.zip`（只要板图与布线时用 `--mode layout [--layout-placement adjust]`；之后只补制造文件用 `--mode board --resume-manufacturing true`）。
4. 固件证据以非阻断 `FIRMWARE_EVIDENCE` 警告回报，不阻断成板。若退出码 4，板图已保存，按 `error.details`、`data.blockingIssues`、`data.webGeometryConfirmation`、`data.unverifiedPadAcceptance` 和 `data.manufacturingContinuation` 处理（如 `web-pad-geometry-unconfirmed` 请用户在桌面打板页确认后 `--resume-manufacturing`），不要改需求绕过。
5. 告诉用户下单包路径（`board/jlc/iterxai-jlc-ready.zip`）与 `data.stages`、`data.qualityHandoff` 里的走线数、DRC 结果；下单付款由用户自己完成。

## 7. 烧到真板子上

1. 先确认 build 和 sim 都已通过：`iterx status --json` 里 `receipt.state` 为 `fresh`。
2. `iterx devices --json` 找到端口和板型。
3. **把板型、端口和固件告诉用户，等用户明确同意。**
4. `iterx flash --port <port> --json`。出现 `PORT_AMBIGUOUS` 时让用户挑端口；出现 `BOARD_MISMATCH` 时停下问用户，不要自己加 `--force-board`。
5. `iterx monitor --until "<固件启动时打印的字符串>" --timeout 15s --json` 验证。

## 8. 新机器 / 用户说“装不上”“跑不起来”

1. `iterx doctor --json`，按失败项的 fix 逐个处理。
2. Node 版本低于 22 时告诉用户升级，不要绕过。
3. 元件库下载慢时先跑 `iterx parts sync --json`（约 10 MB 官方签名包，需登录）。
4. 不要让用户改 PATH、权限，或手动删 `~/.iterx`。

## 9. 发布到社区 / 用户说“分享”“发到社区”“带上固件/安装包”

1. 只在用户要求时做。确认 `iterx status --json` 里 `receipt.state` 为 `fresh`，写好 `README.md`（作品正文）。
2. 工程本身走快照：publish 自动生成 `.iterx-project.json`，别人可在 IterxAI 打开、三维预览，不用手动附带。
3. 其他产物用 `--attach` 原样附带下载：固件 bin、上位机/游戏安装包、前端构建产物（目录先打 zip）。每个文件一次 `--attach`，至多 9 个、每个 ≤100 MB；图片放 `--cover` 或 `iterx work edit --add-images`。
4. `iterx publish --category <分类> --tags <..> [--cover docs/cover.png] --attach build/firmware.bin --dry-run --json`，核对 `data.attachments`（路径、文件名、大小、sha256），再去掉 `--dry-run`。
5. 把 `data.url` 交给用户；之后改了项目先提升 iterx.json `version`，再按同样方式追加新版本。

## 10. 用户只想看看效果 / 不确定要什么

`iterx create demo --board uno --json` → `iterx build --json` → `iterx sim run --json` → `iterx render --out wiring.svg --json`。演示完再问用户真正想做什么。
