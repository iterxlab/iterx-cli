<!-- GENERATED from apps/desktop/codex-guidance/skills/iterxai-board-delivery/SKILL.md by scripts/export-contracts.mjs --guidance-out; 禁止手改。 -->

---
name: board-delivery.md
description: 成板交付：PCB 初版、自动布局布线、焊盘资料落地、Board 编辑、规则档与 Gerber/JLC 交接；不生成 CNC 刀路或 NC。
---

# 成板交付

一句话交付的成板主线见 `project-delivery.md` 主流程第 6 步；参数与写法以命令参数说明与结构化错误为准。请求包含布局、Board、Gerber、CAM 或交接包，或为完整项目交付（含一句话“做一个X”）时进入成板；完整交付默认做到 PCB 初版与自动布线，Gerber/JLC 制造文件按用户请求生成。

## 本地生成

用户当前请求包含布局、Board、Gerber、CAM 或交接包，或交付参考判定为完整项目交付（包括一句话“做一个X”）时进入成板；完整项目交付默认做到 PCB 初版与自动布线，Gerber/JLC 制造文件按用户请求生成。生成、重新摆放与布线一律用 `iterx board generate`（prototype 自动搜索摆放，layout 自动布线）。不要为了让生成或预检通过而手写 `board/board.json` 的坐标、焊盘、走线，也不要用 Shell/Python 分析后整份改写板图。只有用户明确要求改某个孔位或元件位置时（板框尺寸改 `boardOutline` 声明，不改板图），才用 `iterx project patch` 按 `board/board.json` 现有结构精确修改那一处。逻辑改线会同事务回写唯一 `board/netlist.json`，制造交接文件仍由生成器输出。

腕戴等紧凑新板或需协同外壳先 `iterx board generate --mode plan`（未定尺寸不传 `outlines`），选中板框写进 `design/constraints.json.boardOutline` 再 `prototype`（改旧板用 `adjust`）；`feasible` 只表摆得下，布线另验。

板框不手写到板图，只来自骨架换算或 `boardOutline` 声明并保留用户手改板框；遇 `SKELETON_*` 按回执补器件引用或调外露区。

外露件交 `productForm.exposed`，用户描述摆放才写 `design/constraints.json.placement`（`hard:true` 必满足，放不下报 `PLACEMENT_CONSTRAINTS_INFEASIBLE`）；优先紧凑顶面（`F.Cu`）单面布局（禁主控翻底面叠压传感器），USB/供电口靠板边对齐，**板框允许时必加四角 M2.5/M3 安装孔（`mountingHoles`）**配合外壳固定。重心敏感见 `layout_intent.balance_sensitive`；`PAD_RULES_INFEASIBLE` 改元件资料/换件或请用户换规则档再 `adjust`。

禁手写走线/过孔，布不通调约束/摆放/换脚重跑。XIAO ESP32-S3、DOIT ESP32 DevKit V1 30 针与 Arduino UNO R3 标准排针已内置免查。无资料且默认单排针布不通时，可改焊线直连或外接使板布通并说明（仍按未核实焊盘），不擅换型号。

## 修改已做好的板子

已有 `board/board.json` 走修改路线保留板形与相对布局：

- 摆放与布线用 `adjust`（`prototype_placement="adjust"`、`layout_placement="adjust"`），`search` 仅用于重新设计。
- 缩放先 `plan` 查最小比例或对比紧凑造型→写 `boardOutline`→`adjust`。
- 放不下按改动从小到大：先只调整本次改动器件自己的位置（其余器件原位），其次才挪其他器件或外露件，最后换造型或改尺寸；全部可行方案都改用户确认项才按 rules.md 询问。
- 换模块先改 Selection/网表再 `adjust`；按 `PROTOTYPE_ADJUST` 与 `changes` 汇报尺寸与位移。

## 焊盘资料落地

焊盘与实物一致是布线正确的前提，非下单手续。

- **时机**：初版回执报 `nominalGeometryRefs` 或 `PROTOTYPE_ESTIMATED_PAD_COORDINATES` 时，在 `mode="layout"` 前补资料（赶时间只要草图可先布线并注明未核实）。
- **查**：联网按商品/模块型号查卖家尺寸图或规格书（模块厂商、卖家详情页、规格书），摘要不够就打开原页；读出板框长宽、排数、针距、针序（与丝印一致）和每个针的位置。同一元件最多两组实质不同的查询。环境不能联网时保留默认排针。
- **写**：写进项目副本当前采用的那份文件（采用了 SKU 时为 `选型/<Part>/skus/<SKU>.json`，否则 `选型/<Part>/part.json`；项目虚拟元件改它的 `project_part.physical`），不改官方或个人元件库：`footprint.coordinate_frame` 写 `module_front_bottom_left_v1`、`footprint.size_mm` 写板框长宽，`pin_groups[].pinout[]` 按实物针序逐针写 `physical.x_mm/y_mm`（原点在元件面朝上时板框左下角）与 `physical.coordinate_source`：`drawing`（尺寸图/规格书标注）或 `seller`（卖家图标注），footprint 层不收来源；针上（physical 外）`source_note` 写 `web:<id>`，来源链接与原文片段（`url`、`quote`）追加到同一文件的 `meta_ext.web_sources`。
- **推算**：有排数针序但缺坐标可沿边等距推算并标估计；查不到保留默认排针。
- **写法**：用 `iterx project patch` 的 JSON 精确编辑（json_edits），全部元件一次调用、每个元件一条 patch，只改下面三处，不读不改其余字段、不整份重写 SKU 文件。`part_pin_id` 逐字取已采用 Part 的引脚 id（网表 endpoint 用的那个），坐标来源写在 `physical` 里：
- **重建与下单门禁**：写完用 `prototype_placement="adjust"` 重建再 `layout`。网络来源（`web-pad-geometry-unconfirmed`）、名义/估计焊盘（`unverified-pad-geometry`）与过期网表阻断下单，AI 不能代替确认或裸改确认文件与 `manufacturingOverride`。
- **三类汇报**：图纸/卖家图（附链接，打板页确认后可下单）、结构推算（须实物核对）、默认排针（不能下单）。

## 输入与范围

`iterx board generate` 独占 selection、netlist 与几何预检。首次生成前直接运行它，不用 Shell 枚举项目，依据它的结构化回执修正。

Selection 条目已内嵌完整 `project_part` 对象时，该项目级元件已物化，和 Catalog 元件一样是当前成板输入，复用时无需重编译。物理资料纠错按上节写项目副本或 project_part 后重新生成，不能因没有公共库发布权限停住。

成板不依次重验 firmware/connection/simulation，直接生成或调一次 `iterx verify board`；仅回执指向上游矛盾时回到该目标。

Selection 的安装语义：省略 `board_mounting` 表示模块装在载板上；外接写 `"off_board"` 或 `{"mode":"off_board","reason"?,"detail"?}`，原因可选；不存在合法的 `on_board` 值，恢复上板就删除该字段。上板还是外接按用户说的 > 项目情况 > 默认倾向；改动 selection 后由现有连接/成板机制重建。向用户说明哪些上板、哪些外接及原因。上板件默认直焊；插座可拆换的安装关系目前只能在 IterxAI 桌面端设置。

画布位置、SVG 与视觉顺序不冒充已核验封装或焊盘事实；布局消费同一份 canonical selection/netlist。

## 有界恢复

`ok` 仅表执行状态，布通看 `quality.state`；按回执精确证据路径核对，文件变了先重读；不为过检放宽电气或物理要求。

`layout` 完成后补制造文件用 `iterx board generate --mode board --resume-manufacturing true` 不重布；取消/超时等原任务终态，只读本次写入路径。

失败按归属持续修 Selection、网表或约束并重跑至通过（`PROTOTYPE_PAD_MAPPING_WRONG` 优先修），不手改 Board 绕过，也不拿同参数盲试。

Part 拥有功能针脚，SKU 与 `project_part.physical` 提供物理模板，Board 拥有项目几何。不得用 `iterx project patch` 修改 netlist 中的投影副本；物理模板有误写项目副本重生成。

工具不可用用替代入口，无法补齐的实物选择交用户；修正得到 `ok=true` 且 0 阻断即可进入下一步。

## 制造与外部动作

本地包成功不证明可制造或已下单；声明就绪前核对型号、封装、孔焊盘、安装孔与工艺约束。

交付前核验 2.54mm 排针孔 ≥0.95mm/焊环 ≥0.25mm、板外件补 `design/mounting.json`，查 `pcb-top`/`bottom`/`drill`/`pinmap` 留 SHA-256。

固件与仿真不是制造前置门：仿真不支持的外设照常成板并告知需实物验证；固件未编译建议先编再下单。

换主控按“换模块”重建初版（`adjust`）。
