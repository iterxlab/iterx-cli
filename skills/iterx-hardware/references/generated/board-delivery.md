<!-- GENERATED from apps/desktop/codex-guidance/skills/iterxai-board-delivery/SKILL.md by scripts/export-contracts.mjs --guidance-out; 禁止手改。 -->

---
name: board-delivery.md
description: 成板交付：PCB 初版、自动布局布线、焊盘资料落地、Board 编辑、规则档与 Gerber/JLC 交接；不生成 CNC 刀路或 NC。
---

# 成板交付

## 本地生成、摆放与安装

成板主线见 `project-delivery.md` 第 6 步；完整交付默认做到 PCB 初版与自动布线，Gerber/JLC 按用户请求生成。生成、重新摆放与布线一律用 `iterx board generate`（prototype 摆放，layout 布线）；禁手写 `board/board.json` 坐标/焊盘/走线或整份改写，仅用户明确改某孔位/元件位置时用 `iterx project patch` 精确修改那一处。紧凑新板先 `iterx board generate --mode plan`→写 `boardOutline`→`prototype`。

- 外露件交 `productForm.exposed`，用户描述摆放才写 `placement`；优先紧凑顶面（`F.Cu`）布局、USB 靠边、四角 M2.5/M3 `mountingHoles`。禁手写走线/过孔；XIAO ESP32-S3、DOIT ESP32 DevKit V1 30 针与 Arduino UNO R3 标准排针已内置；资料补不到且默认排针布不通时可改焊线直连或外接并说明。省略 `board_mounting` 即上板，外接写 `"off_board"`（无 `on_board` 值），上板件默认直焊（可拆换插座仅桌面端设置）。

## 修改已有板与焊盘落地

已有 `board/board.json` 走修改路线保留板形与相对布局：摆放与布线用 `adjust`（`prototype_placement="adjust"`、`layout_placement="adjust"`，`search` 仅用于重设计）；缩放先 `plan` 再写 `boardOutline`→`adjust`；放不下按改动最小顺序（先只调整本次改动器件自己的位置→再挪其他器件/外露件→最后换造型/改尺寸）；换主控/模块先改 selection/netlist 再 `adjust`；按 `PROTOTYPE_ADJUST` 与 `changes` 汇报尺寸位移。

- **时机与查写**：初版回执报 `nominalGeometryRefs` 或 `PROTOTYPE_ESTIMATED_PAD_COORDINATES` 时在 `mode="layout"` 前补资料（赶时间可先布线并注明未核实）。
  联网查卖家尺寸图或规格书，同一元件最多两组实质不同的查询；写进项目副本（SKU 写 `选型/<Part>/skus/<SKU>.json`，否则 `选型/<Part>/part.json`）：`footprint.coordinate_frame` 写 `module_front_bottom_left_v1`、`footprint.size_mm` 写长宽，`pin_groups[].pinout[]` 逐针写 `physical.x_mm/y_mm` 与 `physical.coordinate_source`（`drawing`/`seller`），针上 `source_note` 写 `web:<id>`，来源追加到 `meta_ext.web_sources`；用 `iterx project patch` 一次精确编辑。
- **推算、重建与下单门禁**：有排数针序缺坐标可沿边等距推算并标估计；写完用 `prototype_placement="adjust"` 重建再 `layout`。网络来源（`web-pad-geometry-unconfirmed`）、名义/估计焊盘（`unverified-pad-geometry`）与过期网表阻断下单，AI 不能代替确认或裸改 `manufacturingOverride`。汇报分三类：图纸/卖家图（附链接确认后下单）、结构推算（须实物核对）、默认排针（不能下单）。

## 恢复、权责与制造边界

`iterx board generate` 独占 selection/netlist 与预检，首次直调；内嵌 `project_part` 直接复用；只验 `board` 不依次重验上游。布通看 `quality.state`；补制造用 `iterx board generate --mode board --resume-manufacturing true`；失败按归属修正重跑至 `ok=true` 且 0 阻断。不得用 `iterx project patch` 修改 netlist 中的投影副本。

本地包成功≠制造就绪（画布/SVG 不冒充封装事实）；固件/仿真非制造前置门（仿真不支持外设照常成板并告知需实物验证）。
交付前核验 2.54mm 排针孔 ≥0.95mm/焊环 ≥0.25mm、板外件补 `design/mounting.json`，查 `pcb-top`/`bottom`/`drill`/`pinmap` 留 SHA-256。
