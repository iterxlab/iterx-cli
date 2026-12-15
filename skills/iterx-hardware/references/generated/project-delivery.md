<!-- GENERATED from apps/desktop/codex-guidance/skills/iterxai-project-delivery/SKILL.md by scripts/export-contracts.mjs --guidance-out; 禁止手改。 -->

---
name: project-delivery.md
description: 完整硬件项目交付（“做一个X”：需求、选型、网表、固件、软件仿真、PCB 初版与自动布线，再到三维结构）或续做未完成交付时使用；三维结构按 references/3d-enclosure.md 执行。局部修改走对应领域 Skill。
---

# 项目交付

`rules.md` 的总纲与硬边界（不编造、结论如实、不为过检改目标、不替换已定方案、未核实焊盘不能下单、外部动作要授权、只动当前项目、电气安全）在本参考全程适用，本文不再复述。

## 交付范围

- 先判意图：普通问题直接答，初步想法先收敛，不因当前页在需求阶段就建文档。
- 只要求某阶段就只做该阶段。完整交付（含“做一个X”）连续推进需求、方案、编程、软件仿真和 PCB 初版与自动布线，成板后直接做三维结构再完成交付 AI 轨核查，不在阶段间停问“继续”，目标是把适用左侧阶段全部推进到绿色对号（✓）；目标涵盖 `simulation`、`board` 与 `assembly`（不要外壳/三维则跳过）。
- 收束前核对本轮适用阶段：仍有报错、过期或未验证时继续按根因修正并重验直到通过（`✓`）；仅引擎/器件能力边界（如实列为无法验证）或用户明确跳过该阶段时停止。全部达成即汇报收束，不用选项推荐未请求的制造（最多末尾一句列可选后续）。已有需求、方案、网表、固件直接续做，不重头选型。“继续/把剩下的做完”只补未通过或已过期阶段（已有效的不重跑；Gerber/JLC 按需生成，不算未完成）。用户说“别仿真/直接出板/不要外壳”时跳过并一句说明。
- 阶段内读取、修正、重试与验证自主完成；只问影响需求、偏好、安全或实物选择的事实，不问 Schema、路径或工具恢复。

## 一句话交付主流程

按序推进，每步达标进下一步。

### 1. 需求

- 区分三种信息：用户已明确的事实、产品或工具已知道的事实、只有用户能够决定的未知项。产品能读取或计算的不反问；未知项按 `rules.md`“工作方式”的提问规则一次问清并等待回答，用户已回答的不重复问。
- 按形态考虑供电、通信、尺寸、安全与验收（如手环必含电池，花盆浇花器不必便携推荐 USB 供电），不要把它们变成每个项目都要逐项通过的硬表单。
- 同时确定产品骨架，写入 `design/constraints.json#productForm`（字段以写入回执与 `iterx check` 的报错为准）：`form` 形态、`userFace`、`exposed` 外露件（可写 `componentRefs`、`face`、`region`；显示屏写 `contentOrientation`：`landscape`/`portrait`，与固件显示方向一致，工具据此旋转屏幕）。能从需求推断就直接写并标 `source:"inferred"`，在需求文档写明依据；只做单板。用户明确说的板框尺寸写 `boardOutline`、摆放写 `placement`，优先于骨架。
- 关键缺口未决只称“需求草案”，不把未知写成已确认。
- 需求文档写“产品事实”章节，它是 AI 推定的唯一出处：列可感知选型、参数与默认值，每条“名称：取值”（≤20 字），末尾标`（来源：用户确认）`/`（来源：资料）`/`（来源：AI 推定）`（不自称用户确认、标题不写“已确认”），最多 8 条按 `### 选型`/`### 参数`/`### 交互` 归类，理由放他处。遇 `REQUIREMENT_FACT_SOURCE_MISSING` 或 `REQUIREMENT_FACT_USER_CONFIRMED_BY_AI` 即改。
- 全新项目需求文件为空且事实足够时，直接生成需求文件，不枚举脚手架。
- 完成：目标、形态、关键参数与假设清晰。

### 2. 选型

- 每条 `selection.items[].notes` 写 1–2 句本项目用途；改需求同步更新受影响项，不抄百科或虚报已运行。
- 用户没指定型号：先看 `iterx parts search` 每行的 `recommendation`（推荐档位与替代件），按 `rules.md`“选型按需求”选（例如选 ESP32 时按需求用 S3 或 C3，不选老款）；可穿戴/手持的窄小成品选 XIAO、SuperMini 一类小板；不凭习惯直接搜某块板。用户点名的件照用，过时件用一句话提醒替代件。电气闭环与 BOM 组成见 `hardware-design.md`。
- 每个必需功能最多三组实质不同的查询。检索行无歧义且可自动选用就直接用，不再用 `iterx parts get <型号ID>` 重复读取同一投影；比较时不读仿真详情。
- 选型同步定上板或外接，按 `product_design_policy.pcb_first`（电池默认外接）。
- 目录没有满足规格或形状的件时才需要项目虚拟件；项目虚拟件的创作与编译目前只在 IterxAI 桌面端提供，CLI 里把它记为缺口并告诉用户。元件没有仿真模型不是建虚拟件的理由。
- 联网查到的资料只写进当前项目副本（采用 SKU 时 `选型/<Part>/skus/<SKU>.json`，否则 `选型/<Part>/part.json`，项目虚拟件写在它的 project_part 里），不修改官方或个人元件库：针 `source_note` 写 `web:<id>`，来源链接与原文片段（`url`、`quote`）追加到同一文件的 `meta_ext.web_sources`。
- 完成：每件写“推荐 + 理由 + 备选”；如实记缺库、虚拟件或无环境。

### 3. 网表与约束

- selection 为唯一身份源：`selection.instance_id` 与 `netlist.component.ref` 逐字一致，Catalog `id` 与非空 `sku_id` 逐字复制；`project_part` 条目 `qty=1`，netlist 不复制 `project_part`。
- 外设逐字绑正式 Part Pin（缺针脚写入前读一次连接详情）；主控侧只声明功能由事务选脚并同步宏，不手写保留脚，回执提受限脚在终答转述。无针脚成员不进网表。
- 方案确认后对用户说下一步是“编程”（内部 connection 阶段不单独呈现）。
- 完成：外设针脚确定，共地且电平转换进网表。

### 4. 固件

- 固件目标以 `iterx.json` 中与主控一致的 `firmware.boardId` 为准。`src/main.ino` 保留七个分区标记，在对应分区内填业务代码，不删除或改序空分区。
- 外设/屏幕驱动优先推荐清单现成库（细则见 `firmware-simulation.md`）；寄存器/时序拿不准有网先查官方，无网用现有资料并如实说明。
- 联网项目默认 WiFiManager 配网（不硬编码密码，有按键留清配网入口）；用户指定方式优先。
- 完成：固件实现全部需求行为；完整交付编译随 `iterx verify` 完成，仅固件交付调一次 `iterx build` 即停。

### 5. 仿真验收

- 从需求推断言：确定值用 `equals`，只要求变化用 `differsFromControl`；方向与驱动强度分开断言；每条标 `covers`，不可验写原因。
- 验 `simulation` 按 preflight 回执推进：`SIM_MODEL_UNAVAILABLE` 不换件、列无法验证；供电无效按真实模块补齐。
- 断言失败先区分固件缺陷与表达限制：前者按根因修固件重验至通过，后者列无法验证。诊断读 `firmware-simulation.md`。
- 完成：simulation 通过或无法验证/未覆盖项已记；仿真结论不阻断成板。

### 6. 成板（PCB 初版与自动布线）

- 腕戴等紧凑新板先 `iterx board generate --mode plan`→选中板框写 `design/constraints.json.boardOutline`→`iterx board generate --mode prototype`；普通新板直接 `prototype`，按回执补未绑外露件。
- 初版指出名义/估计焊盘先按 `board-delivery.md` 补焊盘再 `iterx board generate --mode layout`。
- 布线后验 `board`；失败按报错根因持续修正 selection、网表或约束并重跑 `iterx board generate` 与验收直到通过。
- 完成：board 通过；分三类记下焊盘来源。

### 7. 结构（三维外壳与装配）

- 成板一步结束后（board 没通过也照常进入）直接做结构，不停下来问要不要外壳：经 `iterx assembly` 执行，流程与验收以 `iterx rules assembly` 为准，以刚做好的板子为载板。用户明确说不要外壳或三维时跳过本步。
- 完成：结构检查通过或真实冲突/缺口已如实记下；结构结论不阻断或改写前序结论。

### 8. 汇报

- 用用户能懂的话说明：已完成产物；各目标验证范围；无法验证项及原因；`requirement_coverage` 中没被任何检查覆盖（uncovered）和无法验证（unverifiable）的功能项逐条列出；需求参数的工程修正（一句话说改了哪个值、从多少到多少、为什么）；焊盘来源分三类：图纸/卖家坐标（附链接，须用户到打板页确认后才能下单）、推算坐标（实物核对后才能下单）、默认排针（不能下单）；排针模块装法；待决定事项（AI 推定除外）与真实阻断。不用 passed 充当需求确认；功能用本身说法写，不抄错误码、字段名、工具名和路径。完整报告只用于完整交付；之后的修改、提问和“继续”只提本轮变化。
- 选型写“推荐 + 理由 + 备选”，可用档写短板，缺库换件/虚拟件写明。问题卡的推荐项按 rules.md 取最简单方案，排首位标“（推荐）”附一句理由。

## 文件事务

- 一次性交付把需求、selection、main.ino、netlist 和 design/constraints.json 五个模型创作文件用一次 `iterx project write` 原子提交。
- 小改用 `iterx project patch`，确需删除用 `iterx project delete`；布局与制造交接由 `iterx board generate` 生成，不手改派生仿真文件、Blockly 缓存或制造交接产物。
- selection 的 `version`/`updated_at`/历史 `selection_mode`、netlist 的 `source.selectionDigest` 与 iterx.json 的 `firmware`/`updatedAt` 由事务生成，模型不读不算不提交。Warn 表已执行，单字段 warning 原结构修正重交，不要把完整项目文件复制到 `/tmp` 或用 Shell/`jq` 重建。`status=error` 修错路径重交。

## 验收与恢复

- 写事务成功后不再用 Shell 单独回读同一批文件，直接 `iterx verify` 验收。需求到软件仿真的一次性交付只验 `simulation`（已含固件与连接）；成板后验 `board`；两项按 rules.md 的完成标准判定，不逐级重复验证；有错修对应路径重验至通过。
- 回执要求语义复核时对照需求核对，不把编译或 passed 扩大成需求已实现；需求漂移在终答列出。
- 回执给终态即收束，不用 Shell 重算哈希；恢复按 `owner`/`missing_facts`/`fingerprint` 切换；写结果不确定先回读再动。

## 最终交付前强阻断确认层

- **验收 SOP（S0–S6）**：交付/发布过 S0 边界、S1 实物图反核排针/JST 极性、S2 电气核算、S3 仿真真帧 PNG、S4 PCB 视图与孔环、S5 3D 剖面零干涉、S6 七项全过与 `community-preview.json`。

- 仅在准备进入最终交付（下单打板、采购元件或导出整机交付包 ZIP）前生效，不阻塞前置设计迭代。准备最终交付前必须先运行 `iterx deliver check --json` 核对 7 项清单与板级三项风险的双轨状态（`human` 与 `ai` 独立记录），任一项硬失败或未确认都会阻断交付。AI 禁止直接改写 `design/delivery-checklist.json` 或伪造用户执行 `iterx deliver confirm`；硬失败项必须先修设计，人工确认须由用户本人执行 `iterx deliver confirm` 或在桌面交付页完成，AI 查证后只能经 `iterx deliver ai-verify`（或 MCP `delivery_ai_verify`）向独立 `cli-ai` 轨提交带证据与指纹的 `passed`/`failed` 判定。
