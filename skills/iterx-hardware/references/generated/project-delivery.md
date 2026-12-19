<!-- GENERATED from apps/desktop/codex-guidance/skills/iterxai-project-delivery/SKILL.md by scripts/export-contracts.mjs --guidance-out; 禁止手改。 -->

---
name: project-delivery.md
description: 完整硬件项目交付（“做一个X”：需求→选型→网表→固件→仿真→成板→汇报；三维外壳按需在用户确认板子并明确要求后按 references/3d-enclosure.md 执行）或续做未完成交付时使用。局部修改走对应领域 Skill。
---

# 项目交付

`rules.md` 的总纲与硬边界（不编造、结论如实、不为过检改目标、不替换已定方案、未核实焊盘不能下单、外部动作要授权、只动当前项目、电气安全）在本参考全程适用，本文不再复述。先判断用户是讨论、计划还是实施；只要求某阶段就只做该阶段。明确要求做出项目（含“做一个X”）时默认按 Board-First 连续推进需求、方案、编程、软件仿真、PCB 初版与自动布线，将适用阶段全部推进到 `✓` 后**主动停下汇报**（给出调整优化板子或确认后启动 3D 外壳的入口），未获用户明确要求不擅自创建三维外壳；用户确认板子并要求做外壳（或首轮明确指定要做外壳）后再执行三维结构（Gerber/JLC 按需生成）。收束前仍有报错、过期或未验证即按根因修正重验直到通过；已有产物直接续做，阶段内排错与验证自主完成。

## 一句话交付主流程

### 1. 需求
- 区分用户已明确事实、产品已知事实与只有用户能够决定的未知项；未知项按 `rules.md` 一次问清。按产品形态考虑供电、通信、尺寸、安全与验收（如手环必含电池，花盆浇花器推荐 USB 供电），不做硬表单。全新空项目直接生成需求文件。
- 同步写入 `design/constraints.json#productForm`（`form`、`userFace`、`exposed`、显示屏 `contentOrientation`：`landscape`/`portrait`，推断标 `source:"inferred"`；只做单板；用户给定的 `boardOutline`/`placement` 优先）。
- 需求文档写“产品事实”章节（最多 8 条，每条 `名称：取值` ≤20 字，末尾标来源，不自称用户确认，标题不写“已确认”）；关键缺口未决只称“需求草案”。

### 2. 选型
- 每条 `selection.items[].notes` 写 1–2 句本项目用途。未指定型号先看 `iterx parts search` 每行的 `recommendation`，按 `rules.md`“选型按需求”选（窄小成品选小板，点名件照用，过时件一句提示替代）；电气闭环与 BOM 见 `hardware-design.md`。
- 每个必需功能最多三组实质不同的查询；检索行无歧义直接用，不重复 `iterx parts get`，比较不读仿真详情。选型时定上板或外接（电池默认外接）。项目虚拟件仅在桌面端提供，CLI 记为缺口；元件无仿真模型不建虚拟件。联网查到的资料只写当前项目副本（SKU 写 `选型/<Part>/skus/<SKU>.json`，否则 `选型/<Part>/part.json`）：针 `source_note` 写 `web:<id>`，来源追加到 `meta_ext.web_sources`。

### 3. 网表与约束
- selection 为唯一身份源：`selection.instance_id` 与 `netlist.component.ref` 逐字一致，Catalog `id` 与非空 `sku_id` 逐字复制；`project_part` 条目 `qty=1`，netlist 不复制 `project_part`。外设逐字绑正式 Part Pin，主控侧声明功能由事务选脚并同步宏（不手写保留脚，受限脚在终答转述），无针脚成员不进网表，共地且电平转换进网表。方案确认后对用户说下一步是“编程”。

### 4. 固件
- 固件目标以 `iterx.json` 的 `firmware.boardId` 为准；`src/main.ino` 保留七分区不删改序（可配 `src/*.h/.hpp/.c/.cpp` 与 `data/**`）。驱动优先推荐清单现成库（见 `firmware-simulation.md`）；联网项目默认 WiFiManager 配网。编译随 `iterx verify` 一并完成。
- **多代码子项目与免设计上位机**：需求含数据查看/曲线/调参/模式切换/远程或电脑手机控制、或板载屏键不足以承载交互时，同周期在 `iterx.json.codeProjects` 注册配套上位机，写 `code/<id>/panel.json`（默认声明式，85% 场景）或 `code/<id>/index.html`（定制画面/ESP32 板载网页）与 `design/protocol.json`，不把软件设计抛给用户，也不多问要不要界面；纯独立硬件保持单一主控固件。

### 5. 仿真验收
- 从需求推断言：确定值 `equals`，变化 `differsFromControl`，方向与强度分开，每条标 `covers`。器件缺仿真模型时照常保留、列无法验证；供电无效按真实模块补齐。失败先区分固件缺陷与表达限制：前者修固件重验至通过，后者列无法验证（诊断读 `firmware-simulation.md`）。仿真不阻断成板。

### 6. 成板（PCB 初版与自动布线）
- 腕戴等紧凑新板先 `iterx board generate --mode plan`→写 `design/constraints.json.boardOutline`→`iterx board generate --mode prototype`；普通新板直接 `prototype`。名义/估计焊盘先按 `board-delivery.md` 补资料再 `layout`，布线后验 `board` 并修至通过。

### 7. 结构（三维外壳与装配 — 按需启用）
- **默认成板止步、按需启动 3D**：首轮未明确要求做外壳时，成板验收后即停下向用户汇报，待用户确认板子并明确要求设计 3D 外壳（或首轮显式要求做外壳）后，再经 `iterx assembly` 做三维结构（流程见 `iterx rules assembly`）；结构结论不阻断或改写前序结论。

### 8. 汇报与快路
- 用人话汇报：已完成产物；各目标验证范围；`requirement_coverage` 的 uncovered/unverifiable 功能项逐条列出；需求工程修正；焊盘三类来源（图纸/卖家图附链接须确认、推算须核对、默认排针不能下单）；排针装法；待决定项与阻断。选型写“推荐 + 理由 + 备选”，推荐项标“（推荐）”。后续修改/续做只提本轮变化。

## 事务、验收与交付强阻断层

- **事务与验收**：一次性交付用 `iterx project write` 原子提交项目文件（含按需生成的 `code/**` 与 `design/protocol.json`）；小改 `iterx project patch`，删除 `iterx project delete`；不手写事务派生字段，不手改派生仿真文件或制造交接产物。Warn 表已执行，勿抄到 `/tmp` 重建。写完直调 `iterx verify`（需求到仿真只验 `simulation`，成板后验 `board`），恢复看 `owner`/`missing_facts`/`fingerprint`。

- **S0–S6 与交付双轨**：交付/发布过 S0–S6 原始图核验与 `community-preview.json`。最终下单/采购/导出 ZIP 前运行 `iterx deliver check --json` 核对 7 项双轨清单（`human` 与 `ai` 独立），任一硬失败或未确认均阻断交付。AI 禁改 `design/delivery-checklist.json` 或伪造 `iterx deliver confirm`；硬失败先修设计，人工确认归用户，AI 查证后经 `iterx deliver ai-verify`（或 MCP `delivery_ai_verify`）提交带证据与指纹的判定。
