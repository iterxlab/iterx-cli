<!-- GENERATED from apps/desktop/codex-guidance/skills/iterxai-board-delivery/SKILL.md by scripts/export-contracts.mjs --guidance-out; 禁止手改。 -->

---
name: board-delivery.md
description: 一句话交付或用户请求进入成板时使用：PCB 初版、自动布局布线、焊盘资料落地、Board 编辑、Gerber/JLC 交接与真实制造就绪判断；不生成 CNC 刀路或 NC。
---

# 成板交付

一句话交付的成板主线见 `project-delivery.md` 主流程第 6 步；参数与写法以命令参数说明与结构化错误为准。请求包含布局、Board、Gerber、CAM 或交接包，或为完整项目交付（含一句话“做一个X”）时进入成板；完整交付默认做到 PCB 初版与自动布线，Gerber/JLC 制造文件按用户请求生成。

## 本地生成

用户当前请求包含布局、Board、Gerber、CAM 或交接包，或交付参考判定为完整项目交付（包括一句话“做一个X”）时进入成板；完整项目交付默认做到 PCB 初版与自动布线，Gerber/JLC 制造文件按用户请求生成。生成、重新摆放与布线一律用 `iterx board generate`（prototype 自动搜索摆放，layout 自动布线）。不要为了让生成或预检通过而手写 `board/board.json` 的坐标、焊盘、走线，也不要用 Shell/Python 分析后整份改写板图。只有用户明确要求改某个孔位或元件位置时（板框尺寸改 `boardOutline` 声明，不改板图），才用 `iterx project patch` 按 `board/board.json` 现有结构精确修改那一处。逻辑改线会同事务回写唯一 `board/netlist.json`，制造交接文件仍由生成器输出。

腕戴等紧凑新板或需协调外壳空间时，先调一次 `iterx board generate --mode plan`：已声明板框按原尺寸核对；只有尺寸写在用户消息里或要比较自拟轮廓时才传 `outlines`，尺寸未定就省略，由工具按骨架和封装试排。`feasible` 只表示能摆下，布线和制造另行验证。选中方案只把板框写进 `design/constraints.json.boardOutline`，再 prototype 搜索重排（改已做好的板子用 adjust，见下文）；用户要求原样固定布局时才写候选的硬摆放约束（不删 hard）。

板框不手写到板图，只来自产品骨架换算或 `boardOutline` 声明，由 `iterx board generate` 应用；没有选定规划候选、外壳目标或用户给定尺寸时沿用骨架。用户在成板页手改的板框会保留，与声明冲突时经 `DESIGN_BOARD_OUTLINE` 由用户决定。有产品骨架时板形与外露件摆放由工具按形态决定，回执 `SKELETON_*` 如实说明；外露件绑不到器件就补器件引用，放不下就调整外露件区域或覆盖板形。

用户描述摆放时在 `design/constraints.json.placement` 写布局意图，不自己估绝对坐标。软偏好不为清零偏离重跑；hard 一定满足，放不下报 `PLACEMENT_CONSTRAINTS_INFEASIBLE`。外露件交给 `productForm.exposed`，placement 只写用户说过的。重心敏感产品见 `layout_intent.balance_sensitive`。`PAD_RULES_INFEASIBLE` 时重布无用，按回执出路改元件资料、换件或请用户换规则档后 prototype(adjust)。

不手工编写或修补走线、过孔；自动布线失败时按回执调整约束、摆放或换脚再重跑。无可信封装的器件先按下一节补焊盘再布线；连针序都查不到时用默认排针几何（一律单排、针序按 pinout，不按针数猜排数）。资料补不到、默认几何又布不通时，可以按常识改成焊线直连或外接让板子布通，在回复里说明改了哪件、为什么，这件仍按未核实焊盘处理；不为缺资料换件或改虚拟器件，不向用户索要尺寸。XIAO ESP32-S3、DOIT ESP32 DevKit V1 30 针与 Arduino UNO R3 的标准排针已内置，不必再查。

## 修改已做好的板子

已采用过初版（有 `board/board.json`）后，用户要缩小/放大、换造型、换模块或挪件时，保留现有板形与相对布局，走修改路线，不走一句话交付的重新生成：

- 摆放与布线都用 adjust（`prototype_placement="adjust"`，之后 layout 带 `layout_placement="adjust"`），只挪不得不挪的器件，不重新换算骨架板形；`search` 只用于用户明确要求重新设计或重新布局。
- 整体缩放两条路：等比缩放先用 plan 查保持形状的最小可行比例，再由工具按比例缩放板框（不手算、不手抄多边形顶点）；或设计 2–3 个同主题紧凑造型交 plan 验证，选定后写 `boardOutline` 再 adjust。用户已说明走哪条就照做；只说“小一点”时先按保持形状的等比缩放做，回复里用一句话提一下也可以换成更紧凑的造型。参数写法见 `iterx board generate` 工具说明。
- 放不下时按改动从小到大找可行方案：先只调整本次改动器件自己的位置（其余器件原位），其次才挪其他器件或外露件，最后换造型或改尺寸。直接执行改动最小的可行方案，在回复里说清卡住的器件、动了什么、为什么小的不行；只有每个可行方案都要改掉用户点名或确认过的部分时，才按 rules.md 的三条标准出卡。不改用 search 整板重排凑结果，不擅自换型号。
- 换模块先改 Selection/网表再 adjust：新模块接替旧模块的位置，其余器件原位。
- 汇报照回执 `PROTOTYPE_ADJUST` 与 plan 的 `changes` 说清：板形是否保持、尺寸前后、哪些器件动了多少。

## 焊盘资料落地

目标：板图焊盘与实物一致。布线沿焊盘走线，焊盘错了整块板要重布、实物插不上，所以这是板图正确的前提，非下单手续。

- **时机**：初版回执列出名义焊盘（`nominalGeometryRefs`）或估计坐标（`PROTOTYPE_ESTIMATED_PAD_COORDINATES`）的上板模块时，在 `mode=layout` 前按回执路线补资料。用户明说只要草图、先不管焊盘或在赶时间时，可以先按现有焊盘布线，回复里说清哪些焊盘未核实。
- **查**：联网按商品/模块型号查卖家尺寸图或规格书（模块厂商、卖家详情页、规格书），摘要不够就打开原页；读出板框长宽、排数、针距、针序（与丝印一致）和每个针的位置。同一元件最多两组实质不同的查询。环境不能联网时保留默认排针。
- **写**：写进项目副本当前采用的那份文件（采用了 SKU 时为 `选型/<Part>/skus/<SKU>.json`，否则 `选型/<Part>/part.json`；项目虚拟元件改它的 `project_part.physical`），不改官方或个人元件库：`footprint.coordinate_frame` 写 `module_front_bottom_left_v1`、`footprint.size_mm` 写板框长宽，`pin_groups[].pinout[]` 按实物针序逐针写 `physical.x_mm/y_mm`（原点在元件面朝上时板框左下角）与 `physical.coordinate_source`：`drawing`（尺寸图/规格书标注）或 `seller`（卖家图标注），footprint 层不收来源；针上（physical 外）`source_note` 写 `web:<id>`，来源链接与原文片段（`url`、`quote`）追加到同一文件的 `meta_ext.web_sources`。
- **推算**：查到结构（排数、针序）但无逐针坐标时按结构推算（沿边等距、居中，同型号常见结构可借用），不退回默认单排；来源写估计，不能冒充尺寸图/卖家图，继续阻断下单，不算编造。连排数、针序都查不到才保留默认排针。
- **写法**：用 `iterx project patch` 的 JSON 精确编辑（json_edits），全部元件一次调用、每个元件一条 patch，只改下面三处，不读不改其余字段、不整份重写 SKU 文件。`part_pin_id` 逐字取已采用 Part 的引脚 id（网表 endpoint 用的那个），坐标来源写在 `physical` 里：
- **重新生成**：写完用 `prototype_placement="adjust"` 重新生成初版（按新焊盘重建、以当前板为参照只挪放不下的器件），再进入 `mode=layout`。
- **下单边界**：网络来源焊盘（`web-pad-geometry-unconfirmed`）、名义/估计焊盘（`unverified-pad-geometry`）与网表变更后的板图过期风险均阻断下单与导出（rules.md 硬边界第 5 条）：把回执列出的元件与链接告诉用户，请其到交付/打板页核对确认或「我已知晓」，不必重新成板；你不能代替确认，也不得直接改写确认文件或 `board/board.json#networkDesign.manufacturingOverride`（如需 AI 协助核查，须走受控双轨 AI 验证通道提交带证据判定），焊盘、来源或网表一变即失效。
- **汇报**：上板元件焊盘来源分三类：按尺寸图/卖家图（附链接，打板页确认后可下单）、按结构推算（未核实）、默认排针（未查到资料）；后两类需实物核对，或用户在打板页知晓后才能下单。

## 输入与范围

`iterx board generate` 独占 selection、netlist 与几何预检。首次生成前直接运行它，不用 Shell 枚举项目，依据它的结构化回执修正。

Selection 条目已内嵌完整 `project_part` 对象时，该项目级元件已物化，和 Catalog 元件一样是当前成板输入，复用时无需重编译。物理资料纠错按上节写项目副本或 project_part 后重新生成，不能因没有公共库发布权限停住。

成板时不为“完整”依次验证 firmware、connection、simulation；直接生成或只调一次 `iterx verify board`。只有 board 回执指向确定的上游矛盾时才回到那一个目标。

Selection 的安装语义：省略 `board_mounting` 表示模块装在载板上；外接写 `"off_board"` 或 `{"mode":"off_board","reason"?,"detail"?}`，原因可选；不存在合法的 `on_board` 值，恢复上板就删除该字段。上板还是外接按用户说的 > 项目情况 > 默认倾向；改动 selection 后由现有连接/成板机制重建。向用户说明哪些上板、哪些外接及原因。上板件默认直焊；插座可拆换的安装关系目前只能在 IterxAI 桌面端设置。

仿真画布位置、生成 SVG、针脚视觉顺序和模型推断不能冒充已核验的封装、孔位、焊盘、板框或加工事实。布局与交接文件必须消费同一份 canonical selection/netlist 身份。

## 有界恢复

`ok` 只表示执行状态，是否布通读 `quality.state`。不把截短摘要当完整事实；按回执的精确证据路径读取并核对版本，文件变化后先重读，不拿旧报告修新板，不猜报告路径。warning 和可选改善提示不是阻断错误，没有新事实或不同修改依据时不重复生成。优先修改对应约束或布局请求，不为过检放宽电气或物理要求。

layout 完成后用 `iterx board generate --mode board --resume-manufacturing true` 只补制造文件，不重布刚选中的板图。板已保存与制造受阻分别报告。取消/超时等待原任务终态并按任务 id 对齐回执，未知终态不能当作未执行而重发。只读取 files 中本次实际写入的路径。

失败时读回执的错误码、事实归属与修复动作，按归属改 Selection、网表或约束后重跑，不手改 Board 几何绕过预检。缺尺寸或针脚位置不是失败原因，按“焊盘资料落地”处理；PROTOTYPE_PAD_MAPPING_WRONG 仍需先修正。相同诊断且事实未变时，换一个有依据的动作或报告缺口，保留现有板卡，不重复生成覆盖用户成果。

Catalog Part 拥有功能针脚，SKU 与 project_part.physical 提供物理模板，已保存 Board 拥有项目几何。不得用 `iterx project patch` 修改 netlist 中的投影副本来对抗功能身份来源。物理模板有误时写项目副本并重新生成（不因没有公共库发布权限停住），保留推定或证据标记（项目虚拟元件的 evidence 由编译器记账，推定值不改写成明确值）；只有用户明确给出实测尺寸或位置时才直接写入 Board。功能身份要变时回到选型事务。

工具不可用时用其返回的替代入口，无法补齐的实物选择交给用户。一次恢复得到 `ok=true`、0 个阻断错误或完整交接清单时立即收束。

## 制造与外部动作

本地包生成成功不证明可制造、已上传、已下单、已付款或已加工。声明制造就绪前复核精确型号、接口几何、针距/孔焊盘、板框/安装孔/禁布、供电、针脚映射和工艺约束；证据不足阻断就绪声明、下单包与外部动作，但不影响本地板图与布线。

交付前查 2.54mm 排针孔 ≥0.95mm/焊环 ≥0.25mm、板外件补 `design/mounting.json`，查验 `pcb-top`/`bottom`/`drill`/`pinmap` 留存 SHA-256。

固件编译与仿真不是制造文件的前置门：仿真不支持的外设（屏幕、喇叭等）拿不到动态证据属正常，不为此停止成板、换件、伪造遥测或反复验收，告诉用户需实物验证；固件刚改引脚或未编译时建议先编译再下单，由用户决定。

换主控后按“换模块”重建初版（adjust）。
