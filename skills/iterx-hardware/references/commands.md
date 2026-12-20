# iterx 命令速查

<!-- 命令速查：给 agent 的命令、信封与错误处理摘要；权威合同为仓库 SPEC.md 与 `iterx <cmd> --help`。 -->

全局 flags：`--json`（单行信封）、`--cwd <dir>`、`--help`、`--version`、`--verbose`。使用 iterx 需要 IterxAI 账号（`iterx login` 在网页注册/登录）；未登录时只有 help/`--version`/login/logout/whoami/doctor 可用，其余返回 `LOGIN_REQUIRED`（退出码 3）。独立硬件流程无需桌面端。

| 目的 | 命令 |
|---|---|
| 帮助（含 options/examples/notes） | `iterx help [command]`、`iterx <cmd> --help`；加 `--json` 得到结构化数据（MCP `get_help`）；输错命令时返回 `UNKNOWN_COMMAND` 与 `details.suggestions` |
| 查元件 | `iterx parts search <q> [--board <id\|fqbn>] [--kind <category>] [--limit 10] [--full]`（与桌面 AI 同一选型引擎：规格优先、同分时常用件在前，常用度含真实使用人数（`parts sync` 的 `popularity` 报告是否拉到）；`score` 只用于排序，`match` 是加权命中率 0–1，≥0.8 可直接选用，`sub` 是子类；`partial:true` 表示有查询词全库没有任何型号以它为名；`--kind` 是大类提示（MCU/SENSOR/DISPLAY…，不分大小写），该大类排前，其他大类不会被筛掉，与桌面 AI 同一规则） |
| 采用/移除元件（首选） | `iterx parts add <目录id或型号> [--ref U2] [--role "作用"] [--replace] [--no-sku]`（MCP `add_part`）：一步写好选型条目（默认绑定默认 SKU 与主控 `firmware_board_id`）、网表成员（只存实例引用）和带针脚表的 `选型/<Part>/part.json` 采用快照，与桌面端采用元件同一份逻辑，`--replace` 原地替换同位号旧件并把已接针脚与约束里的针脚引用按“同 id，否则唯一同功能针脚”搬到新件（对不上报 `PART_REPLACE_PIN_UNMAPPED`，什么都不写）；`iterx parts remove <REF>` 移除选型条目与网表成员/端点；不要手写这些 JSON |
| 接线（首选） | `iterx netlist connect <REF.PIN> <REF.PIN>... [--name NET] [--kind power\|ground\|bus\|signal]`（MCP `connect_pins`）：新建或并入网络，逐针脚按采用快照（否则目录）针脚表校验并重盖 `source.selectionDigest`（不改选型与约束），未知针脚返回该元件全部针脚与最近候选；`iterx netlist pins [REF]`（MCP `list_pins`）看针脚；`iterx netlist disconnect <REF.PIN>...` 移除端点 |
| 元件事实 | `iterx parts get <型号ID或商品SKU-ID> [--facts pins,power,lib,interfaces,sim,specs,evidence,procurement\|all] [--full]`；采购使用 `--facts procurement`，型号返回关联 `skus` 与标明 SKU 的链接，商品查询返回其 `part_id`，不自动选择变体 |
| 元件目录缓存 | `iterx parts sync [--refresh] [--status]`（下载云端官方签名元件库，约 10 MB，与桌面端同一份数据，需登录；`search`/`get` 首次使用也会在 30 s 预算内下载，未完成转后台并报 `PARTS_CATALOG_SYNCING`） |
| 元件来源 | parts 通用：`--source auto\|api\|local`（默认在线 Catalog，断网回退离线库）、`--refresh` |
| 规则/合同/枚举 | `iterx rules [overview\|hardware-design\|firmware-simulation\|project-delivery\|board-delivery\|acceptance\|selection\|netlist\|firmware\|design\|assembly]`（前五个与桌面端同一份规则，由桌面端生成；`acceptance` 输出第一性原理硬件验收 SOP；`design`/`assembly` 给出完整约束与 V3 Replicad 创作合同；`firmware --json` 另给 registry 板卡、受信库精确版本、排除名单与无库直接驱动） |
| 新建项目 | `iterx create <dir> [--board uno\|nano\|mega\|esp32-devkit\|esp32-s3\|esp32-c3\|esp8266\|rp2040-pico] [--recipe blink\|dht-oled] [--harness ...] [--dry-run]` |
| 现有目录变项目 | `iterx init [dir] [--board <id>] [--harness codex,claude,trae,workbuddy,deepseek] [--force] [--dry-run]` |
| 只写 agent 配置与 Skill | `iterx setup <codex\|claude\|trae\|workbuddy\|deepseek\|all>[,...] [--force] [--dry-run]` |
| 写项目文件（项目事务，最后手段） | `iterx project write\|patch\|delete\|mutate [--args-file x.json \| --args '<json>' \| --args -] [--put <rel>=<本地文件>] [--project <dir>] [--request-id <id>]`：write `{files:[{path,content}], pin_assignment?}`、patch `{patches:[{path,json_edits:[{op,pointer,value}]} 或 {path,oldText,newText}]}`、delete `{paths:[...]}`（或直接给路径）、mutate 四类混合；一次 1–32 个操作、一个原子事务，与桌面 AI 的写入工具同一合同。`data = {via, changes[], transactionId, warnings[], simulation?}`；`status=error` 即整批未写（`details.stage` preprocess/transaction） |
| 派生字段同步 | `iterx sync [--dry-run]`（只在文件被事务之外改过时用） |
| 一致性校验 | `iterx check`（= `iterx verify project`，由 IterxAI 引擎判定） |
| 项目状态 | `iterx status` |
| 工具链 | `iterx toolchain ensure [--board <id>] [--source auto\|firmware] [--check] [--offline]`（经 iterb 装板卡平台 + 编译器 + 上传工具 + 项目锁定库闭包；auto 另报告 iterb 仿真能力 `data.simulation`；幂等，`--check` 只报告） |
| 环境体检 | `iterx doctor [--board <id>] [--offline]`（每项带 fix） |
| 编译 | `iterx build [--board <id>] [--local]` → `build/receipt.json`；`data.licenses`：板卡核心 + 链接库的许可证与分发义务（只提醒，不拦截） |
| 列设备 | `iterx devices [--board <id>]` |
| 烧录（需用户当前明确同意） | `iterx flash [--port auto\|<address>] [--board <id>] [--local] [--force-board]` |
| 串口 | `iterx monitor [--port auto] [--baud 9600] [--until <regex>] [--timeout 15s] [--follow]`（未匹配退出码 4） |
| 软件仿真 | `iterx sim run --plan sim/<x>.plan.json [--local]`（SimScenarioPlan，与桌面 `run_project_simulation_scenario` 同一合同；断言失败或无法验证退出码 4）；`iterx sim run [--duration 5s]` 自由运行；`--scenario <旧 yaml>` 转换后运行；`iterx sim preview-tests [--args-file tests.json \| --args '<json>'] [--constraints-version]` 只读预检 `simulationTests` 草稿；`iterx sim facts` 查询项目可观测与可注入清单；`iterx sim devices [--type <text>]`、`iterx sim capabilities [--board <id>]`。引擎是 iterb（avr8js / esp-emu / QEMU / rp2040js / Renode），与桌面端同一份翻译，不需要桌面端 |
| 正式验收与试跑 | `iterx verify <target> [--require-simulation-change true\|false] [--trial] [--test-ids <id,...>] [--render-visuals true\|false] [--timeout 21m]`（target：`all/firmware/simulation/connection/selection/requirements/prototype/board/procurement/pin-consistency/assembly/project`；`all` 自动串联 `requirements → selection → connection → project → firmware → pin-consistency → simulation → board（若有）→ assembly（若有）→ procurement → render all-verify → deliver check` 并汇总 `stages[]`/`visualManifest`/`blockers[]`，任一环节未通过必返非零 3/4；单目标正式验收由桌面引擎无窗口执行并写 `.iterx/verification/<target>.json`，passed 退出码 0，其余退出码 4、`error.code` 为 `PROJECT_VERIFICATION_*`、完整回执在 `data.report`；超时请宿主取消并报 `VERIFY_TIMEOUT`。`--trial [--test-ids <id,...>]` 仅限 `simulation`：经 `project:trial-simulation` 非回执试跑，不写正式回执、不计入重复失败账本） |
| 成板 | `iterx board generate [--mode plan\|prototype\|layout\|board\|generate\|reroute] [--prototype-placement preserve\|search\|adjust] [--outline-scale <0.2..3>] [--layout-placement optimize\|adjust] [--resume-manufacturing [true]] [--outlines-file f.json] [--outline-scales "[1.05,1.1,1.2]"] [--planning-placement preserve\|search\|adjust] [--process double\|single-top] [--double-sided]`（桌面端同一份成板引擎，无窗口执行：plan 只读比较板框/缩放候选、prototype 采用初版、layout 摆放并自动布线、board/generate 出 Gerber/嘉立创包、reroute 只重布线、`--resume-manufacturing` 只补制造文件；完整保留桌面回执 `prototype`/`boardMounting`/`qualityHandoff`/`webGeometryConfirmation`/`unverifiedPadAcceptance`/`manufacturingContinuation`/`blockingIssues`/`warnings`，固件证据以非阻断 `FIRMWARE_EVIDENCE` 警告回报；退出码 4 为门禁未过，按 error.fix 处理） |
| 三维装配与标准件 | `iterx assembly prepare\|read\|inspect\|simulate\|generate\|undo\|candidates\|preview-candidate\|installation-choices\|inspect-installation\|standard-parts [path] [--args-file f.json \| --args '<json>'] [--preview] [--prepare-source] [--candidate-id <id>] [--expected-version <ver\|null>] [--choice-ids <id,id>] [--id <family-id>] [--query <text>] [--category <cat>] [--shape <shape>] [--motor-selection '<json>' \| --motor-selection-file <file>] [--include-unplaceable] [--limit <1..200>]`（桌面/运行时无窗口执行同一份 V3 Replicad 装配引擎与标准件库：`prepare` 读 `cadRuntime`/`contextHandle`/`cadFactsDigest`，`generate` 按需调 `product-cad:prepare-source` 冻结代码包后预览或落盘 `design/structure/*`（干涉失败退出码 4 `ASSEMBLY_CHECK_FAILED`），`undo`/`candidates`/`preview-candidate`/`installation-choices`/`inspect-installation` 管理版本与安装检查，`standard-parts` 经 `cli-core` 与桌面共享 15 分类标准件库（`screw\|nut\|washer\|insert\|standoff\|extrusion\|bracket\|bearing\|transmission\|actuator\|piping\|electrical\|spring\|hardware\|other`），返回中文 `displayName`、名义尺寸、公制配孔规格 `holeSpec`（含 `set-screw` 提醒）、厂家核验 `actuatorRatings`、`gearmotorReference`、`geometry` 及 `shape` 候选族提示，并支持 `--motor-selection` / `--motor-selection-file` 按额定载荷/转速/安装/传动级初筛内置直流减速电机） |
| 最终交付前双轨强阻断门禁 | `iterx deliver check\|ai-prepare\|confirm\|ai-verify\|reset [--target <checklist:<id>\|web-geometry\|unverified-pads\|network-design-risk>] [--all] [--item <id>] [--track <human\|ai\|all>] [--note "<核对依据>"] [--verdict <passed\|failed>] [--model <id>] [--summary "<结论>"] [--evidence-json '<json>' \| --evidence <kind:ref:summary>...] [--concerns-json '<json>'] [--fingerprint <fp>] [--pin <REF>=<style>]... [--offline]`（只作用于最后交付前：A 组 7 项 + B 组网络焊盘/未核实焊盘/网表变更风险双轨状态；`ai-prepare` 只读返回精确 `fingerprint`/`canVerify`/`findings`/`pinOrientationAudit`/`boardContext`/`availableAssets`/`localFiles`，支持 `--target` 或 `--all` 批量准备；7 项全过退 0，任一项失败/受阻/未确认退 4 `DELIVERY_GATE_FAILED`/`DELIVERY_GATE_BLOCKED`；MCP 暴露只读 `delivery_check`、只读 `delivery_ai_prepare` 与受控 AI 轨 `delivery_ai_verify`（固定 `verifiedBy: 'cli-ai'`，强制证据与指纹），人类 `confirm`/`reset` 仅走 CLI/桌面页，硬失败与 `superseded` 焊盘禁止绕过） |
| 预览与多模态视觉出图 | `iterx render --out wiring.svg\|wiring.png` / `iterx render --view <wiring\|pcb-top\|pcb-bottom\|pcb-drill\|pcb-pinmap\|sim-frames\|assembly-pack\|community-preview\|all-verify> [--format svg\|png\|both] [--out-dir exports/verify]`（MCP `render_wiring` / `render_verification_visuals`：确定性输出高对比度接线/PCB SVG 或可直接嵌入社区正文的栅格 PNG、无损仿真显示帧 PNG 与 3D 宿主多视角出图，并生成带 SHA-256 的 `exports/verify/visual-manifest.json`）/ `iterx preview [--stage need\|select\|code\|sim\|connection\|board\|structure\|make\|parts] [--open]`（`sim` 与 `connection` 均打开 `#/stage/connection`；返回工作台 URL 后退出；无桌面端时用 IterxAI 运行时） |
| 从社区拉取二次开发 | `iterx pull <作品网址\|作品 id\|版本 id> [目录] [--version <标签>] [--name <名>]`（MCP `pull_community_project`；新目录、新项目 id，写 `docs/community-source.json` 记来源，之后 `iterx publish` 自动标注“源于”；快照无构建产物，先 `iterx build`；目录须不存在或为空） |
| 社区发布 | `iterx publish --category <分类> [--tags a,b] [--theme editorial\|blueprint\|gallery\|studio] [--cover <图片>] [--images a,b] [--attach <文件>]... [--label <版本>] [--dry-run]`（先 `iterx work categories --json` 看合法分类；要求回执新鲜、阶段验收回执齐备且在线 `deliver check` 通过；`--theme` 设置 `manifest.showcaseTheme`，自动从真实工程与验收文件投影 `manifest.verificationSummary` 与 `manifest.highlights`（不造假）；首次建作品支持 `--cover` 与最多 6 张 `--images` 图库，之后只追加版本；正文内项目根相对路径 `.png/.jpg/.webp` 图片自动按 SHA-256 去重上传并重写服务端 `body` 为 `/api/v1/assets/<id>`，不改本地文件，遇 `.svg` 报 `SVG_IMAGE_UNSUPPORTED` 并指引 `iterx render --format png`；工程本身自动打成快照，其他产物每个用一次 `--attach`（可重复，至多 9 个、每个 ≤100 MB，不收图片和 `.iterx-project.json`）；`--dry-run --json` 的 `data.manifest`/`data.images`/`data.inlineImages`/`data.attachments` 列出本地校验清单；对外动作，只在用户要求时用） |
| 社区作品与分类 | `iterx work categories [--kind work\|topic\|all]` 列出社区公开分类（名称与 slug）；`iterx work show` 看封面/图库/版本；`iterx work edit [--add-images a,b] [--images a,b\|none] [--cover <图片\|附件id\|none>] [--title] [--body <文件>] [--category <分类>] [--tags] [--dry-run]` 改已发布作品展示信息（`--body` 同样自动去重上传并重写项目内相对路径图片），不加版本（已提交作品自动撤回→更新→重新提审）；`iterx work delete [--work <id\|网址>] --yes [--dry-run]` 软删除社区作品并清理当前工程 `.iterx/community.json` 中记录的 `workId`（以便重新 `iterx publish`；对外动作，只在用户要求时用） |
| 留言板 | `iterx feedback report --category <missing_part\|data_error\|sim_bug\|tool_failure\|ux_friction\|capability_gap\|other> --title <一句话> [--detail] [--subject] [--severity]`；MCP 工具 `report_issue`。遇到缺元件（写型号）、数据错误、仿真 bug、工具失败、用户明显卡住、能力缺口就简短报一条，同一问题一轮只报一次，不写用户设计内容和隐私；失败只暂存不报错 |
| 运行时 | `iterx runtime status\|install\|stop`（preview 用的 IterxAI 运行时：查看 / 预装 / 停止） |
| 桌面端（可选） | `iterx open [path] [--no-launch]` / `iterx bridge status` |
| 桌面窗口录屏（可选） | `iterx record start [--out <file>] [--project <dir>] [--window <id>] [--fps <10-60>] [--crf <0-35>] [--bitrate <str>] [--width <160-3840>] [--height <160-2160>] [--crop <selector>] [--no-launch]` / `iterx record status` / `iterx record stop`（MCP `record_window_start` / `record_window_status` / `record_window_stop`；无系统弹窗录制桌面窗口为 MP4/WebM，要求桌面端桥接声明 `window.record`，在项目内默认定位项目窗口并存 `<project>/exports/recordings/`） |
| 桌面操控 | `iterx ui control <action> [--args <json> \| --args-file <file> \| --args -] [--window <id>] [--timeout 30s]`。MCP `desktop_control` 传 `action`、`args`、`windowId`、`timeoutMs`。先查 `status` 和 `windows`，再用 `snapshot` 或 `find` 检查控件。主页面单次左键可用 `args.pickPaths` 指定选择器需要的已有绝对路径数组。截图用 `desktop_screenshot`，可选 `surface` 为 `window`、`community` 或 `browser` |
| 桌面聊天 | `iterx ui control chat.send` 对应 `desktop_chat_send`，传 `text`、`target`（`main` 或 `evan`）、`windowId`。工程测试时，传 `expectedProjectPath` 锁定 `snapshot.state.project.path`。真实发送会使用桌面模型额度。`iterx ui control chat.wait` 对应 `desktop_chat_wait`，传相同窗口、目标及回执中的 `threadId`、`turnId`。超时先查 `chat.status`，不得盲目重发 |
| 桌面端工具 | `iterx tool list` / `iterx tool run <name> --args '<json>'` 或 `--args-file <file>` / `--args -`（stdin）（只运行 `bridgeRunnable:true` 的；其余用该项 `standalone` 命令） |
| MCP 服务 | `iterx mcp [--cwd <project>] [--list-tools]`（标准输入输出，除上面四项桌面操控工具外还提供 `search_parts`、`get_part`、`sync_parts_catalog`、`report_issue`、`get_help`、`create_project`、`add_part`、`remove_part`、`connect_pins`、`disconnect_pins`、`list_pins`、`pull_community_project`、`project_status`、`get_rules`、`check_project`、`sync_project`、`build_project`、`sim_run`、`ensure_toolchain`、`doctor`、`list_devices`、`render_wiring`、`render_verification_visuals`、`write_project_files`、`patch_project_files`、`delete_project_files`、`sim_devices`、`sim_capabilities`、`sim_preview_tests`、`sim_facts`、`verify_project`、`tool_list`、`tool_run`、`generate_board`、`assembly_prepare`、`assembly_read`、`assembly_inspect`、`assembly_simulate`、`assembly_generate`、`assembly_undo`、`assembly_candidates`、`assembly_preview_candidate`、`assembly_installation_choices`、`assembly_inspect_installation`、`search_standard_parts`、`delivery_check`、`delivery_ai_prepare`、`delivery_ai_verify`、`record_window_start`、`record_window_stop`、`record_window_status`、`whoami`。烧录、串口、社区发布、人类交付签字与预览没有专用 MCP 工具。不得用桌面操控绕过用户确认） |
| 账号状态 | `iterx whoami [--offline]`（未登录返回 `loggedIn:false` + `LOGIN_REQUIRED` 警告，`data.reason` 说明原因） |
| 登录（必需） | 用户在终端跑 `iterx login`（设备码：打开已预填验证码的社区授权页并打印链接与验证码，点「授权 iterx CLI」后自动拿到会话；没有账号在网页上注册，无需桌面端；Ctrl+C / 超时后 `iterx login --continue` 续等同一个码）；agent 跑 `iterx login --json`（`--json`/非终端时等同 `--no-wait`，立即返回验证码；`--wait` 才阻塞）→ 转告 `hint`（`loginUrl` + `userCode`）→ 用户网页登录并点「授权 iterx CLI」→ `iterx login --poll <deviceCode>`（或 `--continue`）；`--no-open` 不开浏览器、只打印链接；`iterx logout` |

## 信封

```json
{"ok":false,"status":"error","data":null,
 "error":{"code":"RECEIPT_STALE","message":"src/main.ino changed after build","fix":"iterx build --json"},
 "warnings":[]}
```

## 退出码与处理

| 码 | 含义 | 你该做什么 |
|---|---|---|
| 0 | ok / warn | 继续；记录 warnings |
| 1 | 业务错误 | 读 `error.code`/`fix`，修项目文件后重试一次 |
| 2 | 用法错误 | `iterx <cmd> --help`，修参数 |
| 3 | 环境缺失 | 按 fix 执行（`toolchain ensure --board <id>`、`doctor`、检查网络；`LOGIN_REQUIRED` 请用户运行 `iterx login`），不改项目 |
| 4 | 校验未通过 | 按 `error.details` 的路径定点修改，再跑同一命令 |

完整错误码分类与处理见 `troubleshooting.md`。

## 仿真计划（SimScenarioPlan）

```json
{
  "steps": [
    { "action": "wait", "duration_ms": 500 },
    { "action": "press", "component_ref": "button-increment", "duration_ms": 300,
      "expect": [{ "ref": "oled-ssd1306", "path": "display_on", "equals": true }] },
    { "action": "release", "component_ref": "button-increment", "duration_ms": 300,
      "expect": [{ "ref": "U1", "path": "pins.D13", "equals": true, "ever": true }] }
  ],
  "serial_expect": [{ "text": "ready", "count": 1 }]
}
```

- 步骤 `action`：`wait`（可选 `until_serial` 等串口匹配）、`press`/`release`（按键控件，按下一直保持到 release）、`set`（按控件类型写标量 `value`，有单位时写 `unit`；也可用 `values` 原子写同一设备的多字段，不与 `value`/`unit` 混用）、`serial`（`bytes`）、`power-off`/`power-on`、`http-request`、`channel`（`ble`/`mqtt`/`uart`/`ir`/`device`）、`repeat`（`times` 次依次执行 1–4 个不带 `expect` 的内部步骤，不嵌套、不含电源步）；每步 `duration_ms`。顶层还支持 `long_run: true`（延长/深睡快进时长预算）、`eeprom`、`peers`、`serial_expect`。
- 断言 `{ref, path, equals|contains|near|between|runs|changes|observe, ever?, stable?, source?}`：`ref` 是网表元件位号，`path` 是该输出可断言的属性（屏幕 `display_on`/`display_active_pixels`/`display_text`，灯 `value`/`on` 等；写了不存在的属性运行前被拒并列出可用属性）；主控引脚写 `{ref: 主控位号, path: "pins.<引脚>"}`。`runs`（`count`/`onMs`/`gapMs`/`source`）与 `changes`（`count`/`intervalMs`/`trend`/`toleranceMs`/`mergeWithinMs`/`anchor`/`source`）验证节奏与变化时刻。`serial_expect`（整次运行包含该文本的行数恰好为 `count`）只是附加条件；仅含 `observe` 的计划输出 `judged: false`，不读写也不清空重复失败账本。
- `between: { min?, max?, basis: "requirement", source }` 在本步结束时判定数值闭区间，至少提供一个边界；`source` 引用当前 `docs/00-requirement.md` 的原文，不与 `ever` 或 `stable` 混用。
- 按键要有正式控件：`design/constraints.json` 的 `digitalInputs` 声明（触点、有效电平、偏置），否则 `SIM_SCENARIO_REJECTED: semantic-control-missing`。
- 重复失败：同一断言同样失败 2 次即停止（`SIM_SCENARIO_REPEATED_FAILURE_STOP` + `data.repeatedFailure.honest_report`），之后在断言或需求修改前拒绝执行；与桌面端同一账本 `.iterx/verification-repeat-failures.json`。
- 桌面端在线且声明 `sim.scenario` 时，`--plan` 交给桌面无窗口场景服务（`data.via:"desktop"`，桌面写账本）；`--local` 强制本机。
- 回执：`data.scenario` 是桌面端同一的 SimScenarioResult（`verdict` passed/failed/blocked、每步 `assertions` 的 expected/actual/reason、`serial.lines`）；`data.run` 是 iterb 运行事实（`engine`、`clock.controlled`、`firmware` 指纹、`boot`、`text`、`unsupported`）。

## 环境变量

- `ITERX_API_BASE`（默认 `https://api.iterx.ai`）：账号登录、云端元件库与工具链目录地址（存下的登录只发往签发它的地址）
- `ITERX_PARTS_DIR`：离线 Part 目录；`ITERX_PARTS_SOURCE`：`auto|api|local`
- `ITERX_HOME`：运行时缓存与凭据目录（默认 `~/.iterx`）
- `ITERX_OFFLINE=1`：toolchain、doctor、sim 不联网
- `ITERB_HOME`：iterb 工具链/库/模拟器目录（默认 `$ITERX_HOME/runtime/iterb`，IterxAI 运行时同一规则）
- `ITERX_COMMUNITY_API_BASE` / `ITERX_COMMUNITY_WEB_BASE`：`iterx publish` 的社区 API 与网页地址（默认由 `ITERX_API_BASE` 推出）
- `ITERX_NO_BRIDGE=1`：不使用桌面端桥接
- `ITERX_TOKEN`：仅供 CI 使用的 AI 令牌；agent 不要设置或打印它
