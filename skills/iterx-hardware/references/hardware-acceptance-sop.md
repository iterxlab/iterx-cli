<!--
[INPUT]: 依赖 iterx CLI（`iterx verify`、`iterx render`、`iterx deliver`、`iterx publish`）与桌面/无头统一验收引擎合同。
[OUTPUT]: 第一性原理硬件验收 SOP：零信任公理、S0–S6 七阶段必过验收清单、高频翻车 FMEA 速查表与无头审图/交付精确命令流水线。
[POS]: iterx-hardware 随包权威验收手册，同时作为 `iterx rules acceptance` 与 MCP `get_rules(topic="acceptance")` 的唯一内容源。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->

# IterxAI 第一性原理硬件验收 SOP（Zero-Trust Hardware Acceptance SOP）

> 本手册适用于所有经 `iterx` 交付的硬件工程（打板、3D 打印、整机交付包与社区发布）。`iterx rules acceptance --json` 与 MCP `get_rules(topic="acceptance")` 输出同一份内容。

---

## 1. 第一性原理零信任公理

1. **零信任数据源**：元件库 `pins` / `pin_groups` / `footprint` / `size_mm` / `logic_voltage`、商品标题文案、自动布局缓存以及程序/AI 合成示意图（`assets/virtual.*`、`placeholder*`、`virtual_preview*`、`generated-preview*`、`synthetic*`、`rendered-part*`）一律视为**待证声明**而非物理事实。
2. **一手实物真相源**：引脚顺序、间距、预焊排针方向、电池/电源极性与芯片型号，必须以**采购 SKU 实拍原图（正面 + 背面丝印 + 尺寸标注）或原厂 PDF Datasheet / 原理图**为唯一真相源；严禁以元件库衍生 JSON 或程序合成图循环自证（命中即拒收 `AI_CIRCULAR_EVIDENCE_FORBIDDEN` / `AI_SYNTHETIC_PART_IMAGE_FORBIDDEN`，含改名拷贝 SHA-256 黑名单拦截）。
3. **双层正交门禁**：
   - **确定性硬计算**（编译、引脚一致性、受控时钟因果仿真、DRC/ERC、OCCT 零干涉、刚体入舱、打印壁厚/走廊/悬垂、交付指纹）必须 100% 真实运行通过；硬失败、崩溃、受阻或过期严禁跳过或单方降级。
   - **原始图像肉眼交叉实证**：凡视觉必核项，必须由具备视觉能力的 Agent 读取真实落盘且经 SHA-256 核验的原始图片与无头渲染套图，发现任何矛盾立即判 `verdict="failed"` 并返工修复。
4. **全通方准交付**：S0–S6 七阶段必过项全部 `passed`，且任何源码/网表/约束/板图/外壳变更导致指纹失效后均须重验，方可导出生产包或发布社区。

---

## 2. S0–S6 七阶段必过验收清单

| 阶段 | 核心目标 | 必须通过的机器检查与原始图像交叉实证 | 红线否决条件 |
| :--- | :--- | :--- | :--- |
| **S0 需求与安全边界** | 冻结可验证规格 | `docs/00-requirement.md` 具备完整功能项 `F1..Fn` 与形态声明（`productForm`），所有 AI 推定事实显式标注来源（`REQUIREMENT_FACT_SOURCE_MISSING=0`）；明确锂电池保护与高压/大电流感性负载驱动边界。 | 需求空白、推定事实未标注、为过检静默篡改需求参数。 |
| **S1 零信任实物图反核** | 实拍反核元件库 | 优先采用成熟成品插针模块，不向用户推荐手搭分立电阻/电容/二极管；逐颗核验带排针/端子的模块实拍正面 + 背面丝印原图并落盘记录 SHA-256：确认芯片型号、从左到右/从上到下真实丝印针序、预焊排针形态（`straight-down/up`/`right-angle`/`unsoldered-header`/`wire-lead`）、间距（2.54mm vs 2.0mm）与电池极性。 | 仅有程序合成 `virtual.png` 无实物照；丝印针序与元件库冲突（`matchesCatalog=false`）；90° 弯针或公母头形态未落位；向用户推荐手搭分立阻容二极管。 |
| **S2 电气第一性原理** | 零烧毁/零误触发 | `iterx check` 与 ERC 全绿：严格隔离 3.3V 与 5V 逻辑域（禁 5V 驱动直连非 5V 容忍 3.3V IO，优先采用成熟电平转换/I2C ADC 成品插针模块替代手搭分立件）；核对 ESP32/S3/C3/C6/ESP8266/RP2040 受限脚（Strapping/Flash/PSRAM/仅输入脚/ADC2+Wi-Fi）；核对离板连接器功耗回溯与峰值电流/LDO 温升；`design/mounting.json` 完整闭合且多排针模块按 `(ref, interfaceId, pinId)` 零冲突。 | 任一 ERC 硬错；无用户签批降级锂电/感性负载安全例外；UART `TX-TX` 错接；多电源不共地；离板模块缺电流或公母错配。 |
| **S3 固件与受控仿真** | 真实像素帧闭环 | `iterx verify firmware` 与 `iterx verify pin-consistency` 通过（源码宏/库遵循 registry 精确锁，零阻塞死循环）；`iterx verify simulation` 真跑受控时钟因果对照，覆盖全部可仿真功能项 `F1..Fn`；带屏/灯阵项目必须导出真实像素帧 PNG（初始态 + 交互激励后态）并逐帧肉眼审图。 | 编译/引脚不一致；未跑或过期仿真；`boot.setup=false`/看门狗重启；屏幕帧黑屏、花屏、反色、镜像/倒置、文字截断。 |
| **S4 双层 PCB 制造与审图** | 可焊、可插、零镜像 | `iterx verify board` 全绿（DRC=0、ERC=0、尺寸=0、未布通=0、无 `superseded` 封装、`jlcReady=true`）；2.54mm 方针成孔 0.95–1.15mm、焊环 ≥ 0.25mm；渲染 `pcb-top`/`pcb-bottom`/`pcb-drill`/`pcb-pinmap` PNG（顶层红、底层蓝、外置清晰位号），与 S1 实拍原图并排比对 Pin1 与丝印方向。 | 封装左右镜像；走线交叉或底层画错层；丝印压焊盘/被模块遮挡；USB 口或排针被高大器件堵死；未确认 `web-geometry`/`unverified-pads`。 |
| **S5 3D 外壳与 OCCT 装配** | 零干涉、可打印、可装拆 | `iterx verify assembly` 全绿：OCCT 实体两两布尔交集 `0.0000 mm³`；刚体入舱 `failClosedOnMissingMesh=true` 全过；结构单连通零漂浮件/零漂浮螺丝；壁厚 ≥ 1.6mm；USB-C/电源插头护套走廊达标（如 ≥ 12×7mm）；需倒扣/侧放打印的顶盖零件在零件定义显式声明 `printRotationDeg`（如 `[180,0,0]`），装配态保原坐标验漂浮、打印态按该姿态落床验 >50° 悬垂；肉眼审阅总装、爆炸与 X/Y/Z 三向剖面图。 | 实体穿模或漂浮件；入舱死锁或压线；屏幕视窗遮挡有效显示区（AA）；按键帽无行程/无防脱；倒扣顶盖未设打印姿态或大面积悬垂；悬臂卡扣沿 Z 轴层间易断。 |
| **S6 交付门禁与社区预览** | 全绿指纹与真实展示 | `iterx deliver check --json`（在线强模式）返回 `ready: true, verdict: "ready"`；完成全部必核项 `ai-prepare` + `ai-verify`（附实算 SHA-256 真实图片证据）；含外壳项目必有有效 `design/community-preview.json` 且肉眼审阅 `community-preview` 渲染图姿态、材质、完整性与封面/README 一致。 | `deliver check` 任一项未通过；离线静默降级放行；缺社区 3D 预览或预览倒置/灰盒/残图；README 残留模板占位文案。 |

---

## 3. 高频翻车 FMEA 速查表

| 失效模式 | 真实物理坑点 | 第一性原理防线 |
| :--- | :--- | :--- |
| **OLED 电源反序 / SH1106 混标** | 同为 0.96"/0.91" I2C OLED，不同批次存在 `GND-VCC-SCL-SDA` 与 `VCC-GND-SCL-SDA` 两种丝印；1.3" 常见 SH1106 冒标 SSD1306。 | 必读采购 SKU 实拍背面丝印方孔（Pin1）从左到右逐针核对；确认驱动 IC 型号与偏移。 |
| **电商 `.jpg` 实为 WebP 魔数** | 多数电商实拍原图扩展名为 `.jpg`，但实际文件头为 `RIFF....WEBP`。 | 以二进制图像魔数（PNG/JPEG/WebP/GIF/BMP）为准，不按后缀误杀真图，同时绝不放行文本/JSON 伪装文件。 |
| **程序合成 `virtual.png` 循环自证** | `iterxAI_parts` 合成示意图源自元件库自身 `pins.json`，拿它反核元件库等于自己证明自己。 | 严禁提交 `assets/virtual.*`、`virtual_preview*`、`placeholder*` 及其改名拷贝；系统按路径规则 + 跨文件 SHA-256 黑名单双保险拦截 `AI_SYNTHETIC_PART_IMAGE_FORBIDDEN`。 |
| **90° 弯针 / 朝上直针 / 公母混装漏标** | 模块出厂预焊 90° 弯针、朝上直针或排母，库内缺失方向导致直插碰撞或顶穿外壳。 | S1 目视实拍明确标注 `actualPinStyle` 并核对 3D 壳体净空与弯折半径（杜邦头预留 14–20mm）。 |
| **多排针模块同名 `GND` 冲突** | 编码器/传感器/双侧板分属多组独立排针（如 `J1`/`J2`），各自含 `GND` 针。 | 线束与连接审计必须按 `(ref, interfaceId, pinId)` 三元组定位，避免误杀合法双排针布线。 |
| **3.3V 主控错标 5V & 受限脚踩雷** | RP2040 / ESP32 / ESP8266 偶见库错标 `logic_voltage=5V`；ESP Strapping/Flash/PSRAM/仅输入脚/ADC2+Wi-Fi 极易致无法启动或烧片。 | 严禁 5V 驱动直连非 5V 容忍 3.3V IO（优先选用原生 3.3V 模块或成熟电平转换/ADC 插针模块，不手搭分立件）；避开全部受限启动/Flash 脚。 |
| **光耦继电器虚假标称 / 无续流** | 部分低价 5V 继电器模块实拍无光耦芯片却标“光耦隔离”，或裸 GPIO 直驱感性线圈反电动势击穿主控。 | 实拍确认光耦与续流二极管实物存在；安全 ERC 错误严禁无用户签批降级。 |
| **USB-C 仅按插座尺寸开孔** | 忽略线缆塑料护套（11–12×6–7mm）与壳壁厚度导致插头插不到底。 | 壳壁开孔按完整插头护套走廊（如 ≥ 12×7mm + 外口倒角）验收并在剖面图核对。 |
| **倒扣顶盖装配态与打印态冲突** | 顶盖装配时平顶朝上（内顶面悬垂 >10%），实际 FDM 应翻转 `[180,0,0]` 倒扣免支撑打印。 | 在零件定义显式声明 `printRotationDeg: [180, 0, 0]`：装配态用原始坐标检漂浮/干涉，打印态自动按旋转后落床 `minZ=0` 统计悬垂。 |

---

## 4. 无头审图与最终交付精确命令流水线

```bash
# 1) 渲染全套无头视觉证据图（接线 / PCB 顶底钻孔引脚图 / 仿真真帧 / 3D 总装爆炸三向剖面 / 社区 3D 预览）
iterx render --view all-verify --format png --out-dir exports/verify --json

# 2) 用多模态视觉工具逐张肉眼审阅 exports/verify/*.png 与 选型/*/sku_images/* 实拍原图
#    确认：0 封装镜像、0 丝印压盘、0 穿模/漂浮、0 屏幕花屏/截断、0 合成图冒充实物照

# 3) 汇总当前交付指纹、待核对项与已净化资产（合成图自动标 synthetic: true 且真图排前）
iterx deliver ai-prepare --all --json

# 4) 对每个必核目标提交带真实图片路径与磁盘实算 SHA-256 的结构化 AI 核验（有矛盾必须提交 --verdict failed）
iterx deliver ai-verify --target checklist:pin-orientation --fingerprint <fp> --verdict passed \
  --model <model-id> --summary "<逐模块丝印与排针核验结论>" \
  --evidence-json '[{"kind":"image","ref":"<real-sku-photo-rel-path>","sha256":"<64-hex-sha256>","summary":"<事实摘要>"}]' \
  --pins-json '[{"ref":"<REF>","actualPinStyle":"straight-down","observedSilkscreenOrder":["GND","VCC"],"photoRef":"<real-sku-photo-rel-path>","photoSha256":"<64-hex-sha256>","matchesCatalog":true}]' --json
# 快捷写法（不手传 sha256，由 CLI 现场按磁盘实算并拦截合成图）：
#   --evidence "image:<real-sku-photo-rel-path>:<事实摘要>" --pin <REF>=straight-down

# 5) 跑通全阶段统一验收与最终交付强门禁（必须 ready === true）
iterx verify all --json
iterx deliver check --json

# 6) 社区发布前必先 dry-run 核对快照、封面、图库、正文配图与 3D 预览
iterx publish --category <分类> --tags <标签> --dry-run --json
```

> 任何阶段出现 `exit=4`（门禁未通过）必须先回溯设计并修复根因，绝不通过改需求、伪造图片、提交 `virtual.png` 或跳过校验来强行过关。
