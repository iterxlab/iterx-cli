<!--
[INPUT]: 依赖 iterx CLI（`iterx verify`、`iterx render`、`iterx deliver`、`iterx publish`）与桌面/无头统一验收引擎合同（含 Batch 1–4 十一目标硬门禁、CLI-080 摄像头板卡边界与 CLI-089 单文件装配保真）。
[OUTPUT]: 第一性原理硬件验收 SOP v2：零信任公理、S0–S6 七阶段必过验收清单、十一目标零放水硬门禁与硅片/拓扑真值表、高频翻车 FMEA 速查表及无头审图/交付精确命令流水线。
[POS]: iterx-hardware 随包权威验收手册，同时作为 `iterx rules acceptance` 与 MCP `get_rules(topic="acceptance")` 的唯一内容源。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->

# IterxAI 第一性原理硬件验收 SOP v2（Zero-Trust Hardware Acceptance SOP）

> 本手册适用于所有经 `iterx` 交付的硬件工程（打板、3D 打印、整机交付包与社区发布）。`iterx rules acceptance --json` 与 MCP `get_rules(topic="acceptance")` 输出同一份内容。

---

## 1. 第一性原理零信任公理

1. **零信任数据源**：元件库 `pins` / `pin_groups` / `footprint` / `size_mm` / `logic_voltage`、商品标题文案、自动布局缓存以及程序/AI 合成示意图（`assets/virtual.*`、`placeholder*`、`virtual_preview*`、`generated-preview*`、`synthetic*`、`rendered-part*`）一律视为**待证声明**而非物理事实。
2. **一手实物真相源**：引脚顺序、间距、预焊排针方向、电池/电源极性与芯片型号，必须以**采购 SKU 实拍原图（正面 + 背面丝印 + 尺寸标注）或原厂 PDF Datasheet / 原理图**为唯一真相源；严禁以元件库衍生 JSON 或程序合成图循环自证（命中即拒收 `AI_CIRCULAR_EVIDENCE_FORBIDDEN` / `AI_SYNTHETIC_PART_IMAGE_FORBIDDEN`，含改名拷贝 SHA-256 黑名单拦截）。
3. **双层正交门禁**：
   - **确定性硬计算**（需求实质与自洽、选型目录/真值电平/实拍、网表电气拓扑、编译与硅片受限脚一致性、受控时钟因果仿真、DRC/ERC、OCCT 零干涉、刚体入舱、打印壁厚/走廊/悬垂、防散架保真、采购真值、交付指纹）必须 100% 真实运行通过；硬失败、崩溃、受阻或过期严禁跳过或单方降级。
   - **原始图像肉眼交叉实证**：凡视觉必核项，必须由具备视觉能力的 Agent 读取真实落盘且经 SHA-256 核验的原始图片与无头渲染套图，发现任何矛盾立即判 `verdict="failed"` 并返工修复。
4. **全通方准交付**：S0–S6 七阶段必过项全部 `passed`，且任何源码/网表/约束/板图/外壳变更导致指纹失效后均须重验，方可导出生产包或发布社区。

---

## 2. S0–S6 七阶段必过验收清单

| 阶段 | 核心目标 | 必须通过的机器检查与原始图像交叉实证 | 红线否决条件 |
| :--- | :--- | :--- | :--- |
| **S0 需求与安全边界** | 冻结可验证规格 | `iterx verify requirements` 全绿：`docs/00-requirement.md` 须含真实工程约束与完整功能项 `F1..Fn`（拦截空壳占位 `REQUIREMENT_PLACEHOLDER_ONLY`）；须具 `## 事实与约束` 且逐条显式标明 `（来源：用户确认｜资料｜AI 推定）`（关闭全漏标 legacy 放行后门，`REQUIREMENT_FACT_SOURCE_MISSING=0`）；文档内部供电/主控/逻辑电平零自相矛盾（`REQUIREMENT_SELF_CONTRADICTION=0`），与选型/设计零冲突（`REQUIREMENT_DESIGN_MISMATCH=0`）；明确锂电池保护与高压/大电流感性负载驱动边界。 | 需求空白或仅占位空话（`TODO`/`TBD`/`做一个设备`）；缺事实章节或来源漏标；文档自相矛盾或与选型冲突；为过检静默篡改需求参数。 |
| **S1 零信任实物图反核与选型/采购真值** | 实拍反核元件库 + 可采购闭环 | `iterx verify selection` 与 `iterx verify procurement` 全绿：优先采用成熟成品插针模块；确有需要时可以推荐分立电阻/电容/二极管，说明原因，由用户选；逐颗核验 Catalog `id`/`sku_id` 存在性、在售状态与 `part_pins` 合法性（`SELECTION_CATALOG_PART_UNRESOLVED=0`、`SELECTION_SKU_BINDING_MISMATCH=0`、`SELECTION_SKU_DEPRECATED=0`）；有源项目必须配唯一可编程主控（`SELECTION_NO_CONTROLLER=0`）；基于芯片硅片真值复核 3.3V 主控绝不错标 `5V` 逻辑电平（`MCU_LOGIC_VOLTAGE_MISMATCH=0`）；实体采购件须有真实商品实拍图（禁纯 `assets/virtual.png` 合成图，`SELECTION_REAL_PHOTO_MISSING=0`），并落盘记录正反丝印原图 SHA-256、针序、`actualPinStyle` 与间距；采购单价 `price_cny > 0`（除非显式 `free_sample: true`）、具备合法 `http(s)://` 链接、未下架、焊盘坐标完整且 BOM 采购数量与 `board/netlist.json` 用量严格对齐（`COST_SKU_UNRESOLVED=0`）。 | 虚构或下架 `id`/`sku_id`；3.3V 主控错标 5V；仅有程序合成 `virtual.png` 无实物照；有源方案零主控；0 元无链接/缺坐标/少买件；丝印针序冲突（`matchesCatalog=false`）；用分立元件却没说明原因或没让用户选。 |
| **S2 电气第一性原理（网表拓扑 + ERC 同源）** | 零烧毁/零短路/零误触发 | `iterx verify connection`、`iterx check` 与板级 ERC 同源全绿：严禁 UART `TX↔TX`（输出对顶短路）与 `RX↔RX`（双输入悬空）同向反接（`UART_SAME_DIRECTION_CONFLICT=0`）；严禁多电源域独立地孤岛直连非隔离逻辑信号（`MISSING_COMMON_GROUND=0`，仅光耦/磁耦/继电器/数字隔离器/0Ω 桥接合法豁免）；严禁同 SPI 总线多从机共用同一 `CS`/`SS` 片选（`SPI_SHARED_CHIP_SELECT_CONFLICT=0`，菊花链 `DOUT→DIN` 级联除外）；覆盖含通用 `protocol_config.i2c_address` 的全量 I2C 地址冲突检查（`SIM_I2C_ADDRESS_CONFLICT=0`）；严格隔离 3.3V 与 5V 逻辑域（禁 5V 驱动直连非 5V 容忍 3.3V IO）；核对离板连接器功耗回溯与峰值电流/LDO 温升；`design/mounting.json` 完整闭合且多排针模块按 `(ref, interfaceId, pinId)` 零冲突。 | 任一拓扑或 ERC 硬错；UART 同向错接；多电源不共地；SPI 多从机共 CS；同总线 I2C 地址撞车；无用户签批降级锂电/感性负载安全例外；离板模块缺电流或公母错配。 |
| **S3 固件、硅片受限脚与受控仿真** | 零踩脚 + 真实像素帧闭环 | `iterx verify firmware` 与 `iterx verify pin-consistency` 全绿：源码宏/库遵循 `registry.json` 精确锁（`arduino:avr` 已内置 `avr/pgmspace.h`、`wdt.h`、`sleep.h`、`interrupt.h`、`eeprom.h` 等官方 `avr-libc` Core 头）；严格按硅片物理真值拦截受限脚：① ESP8266 NodeMCU 须按真实映射 `ESP8266_NODEMCU_D_PIN_TO_GPIO`（`D0=GPIO16, D1=GPIO5, D2=GPIO4, D3=GPIO0, D4=GPIO2, D5=GPIO14, D6=GPIO12, D7=GPIO13, D8=GPIO15`），禁把 `D0..D8` 盲等为 `GPIO0..8`，且 `GPIO16(D0)` 禁 `attachInterrupt`/`INPUT_PULLUP`；② 全系 ESP（ESP8266/ESP32/S3/C3/C5/C6/H2/P4）禁操作 SPI Flash/PSRAM 专用脚、仅输入脚写输出及 ADC2+Wi-Fi 冲突；③ ATmega328P Nano `A6`/`A7` 纯模拟输入禁任何数字读写/上拉/中断；④ 含 `#include <esp_camera.h>` 等 DVP 摄像头固件须匹配官方 ESP32/ESP32-S3 摄像头板卡并避开板载 Camera/OPI PSRAM/MicroSD 全部占脚；`iterx verify simulation` 真跑受控时钟因果对照，覆盖全部可仿真功能项 `F1..Fn`；带屏/灯阵项目导出真实像素帧 PNG（初始态 + 激励后态）逐帧肉眼审图。 | 编译/引脚不一致；踩 SPI Flash/PSRAM/Strapping/ESP8266 GPIO16/Nano A6-A7 硅片禁脚；非摄像头板强用 `esp_camera.h` 或撞摄像头/SD 占脚；未跑或过期仿真；`boot.setup=false`/看门狗重启；屏幕帧黑屏、花屏、反色、镜像/倒置、文字截断。 |
| **S4 双层 PCB 制造与审图** | 可焊、可插、零镜像 | `iterx verify board` 全绿（DRC=0、ERC=0、尺寸=0、未布通=0、无 `superseded` 封装、`jlcReady=true`）；2.54mm 方针成孔 0.95–1.15mm、焊环 ≥ 0.25mm；渲染 `pcb-top`/`pcb-bottom`/`pcb-drill`/`pcb-pinmap` PNG（顶层红、底层蓝、外置清晰位号），与 S1 实拍原图并排比对 Pin1 与丝印方向。 | 封装左右镜像；走线交叉或底层画错层；丝印压焊盘/被模块遮挡；USB 口或排针被高大器件堵死；未确认 `web-geometry`/`unverified-pads`。 |
| **S5 3D 外壳与 OCCT 装配** | 零干涉、可打印、防散架 | `iterx verify assembly` 全绿：OCCT 实体两两布尔交集 `0.0000 mm³`；刚体入舱 `failClosedOnMissingMesh=true` 全过；结构单连通零漂浮件/零漂浮螺丝；单文件内联 `design/structure/assembly.json`（含完整 `design.parts[]` 无分片索引）经 `joinStructureFiles` 必须 100% 保留全部外壳件与防散架校验（禁止静默剥离 `design` 绕过 `STRUCTURAL_NO_ENCLOSURE_JOINTS` / `STRUCTURAL_DISCONNECTED_SUBASSEMBLIES`，损坏结构一律 fail-closed）；壁厚 ≥ 1.6mm；USB-C/电源插头护套走廊达标（如 ≥ 12×7mm）；需倒扣/侧放打印的顶盖零件在零件定义显式声明 `printRotationDeg`（如 `[180,0,0]`），装配态保原坐标验漂浮、打印态按该姿态落床验 >50° 悬垂；肉眼审阅总装、爆炸与 X/Y/Z 三向剖面图。 | 实体穿模或漂浮件；单文件装配结构残缺/外壳件被剥离导致散架漏检；入舱死锁或压线；屏幕视窗遮挡有效显示区（AA）；按键帽无行程/无防脱；倒扣顶盖未设打印姿态或大面积悬垂；悬臂卡扣沿 Z 轴层间易断。 |
| **S6 交付门禁与社区预览** | 全绿指纹与真实展示 | `iterx deliver check --json`（在线强模式）返回 `ready: true, verdict: "ready"`；完成全部必核项 `ai-prepare` + `ai-verify`（附实算 SHA-256 真实图片证据）；含外壳项目必有有效 `design/community-preview.json` 且肉眼审阅 `community-preview` 渲染图姿态、材质、完整性与封面/README 一致。 | `deliver check` 任一项未通过；离线静默降级放行；缺社区 3D 预览或预览倒置/灰盒/残图；README 残留模板占位文案。 |

---

## 3. 高频翻车 FMEA 速查表

| 失效模式 | 真实物理坑点 | 第一性原理防线 |
| :--- | :--- | :--- |
| **ESP8266 NodeMCU `D0..D8` 盲等 `GPIO0..8`** | NodeMCU 丝印 `D6`/`D7` 实为安全脚 `GPIO12`/`GPIO13`，而 `D3`/`D4`/`D8` 才是高危 Strapping 脚 `GPIO0`/`GPIO2`/`GPIO15`；按数字盲匹配会误杀安全脚并漏放启动死锁脚。 | 严守 `ESP8266_NODEMCU_D_PIN_TO_GPIO` 物理真值表（`D0=16, D1=5, D2=4, D3=0, D4=2, D5=14, D6=12, D7=13, D8=15`）；同时 `GPIO16(D0)` 禁中断与 `INPUT_PULLUP`。 |
| **ATmega328P Nano `A6`/`A7` 当数字脚用** | Nano 的 `A6`/`A7` 在硅片上仅接 ADC 多路开关、无数字输入/输出端口与内部上拉，`digitalWrite`/`digitalRead`/`pinMode(OUTPUT/INPUT_PULLUP)` 静默失效。 | `A6`/`A7` 仅允许 `analogRead()`；一切数字 IO/中断/总线改用 `D2..D13` 或 `A0..A5`（Batch 1 静态门禁硬阻断）。 |
| **UART `TX↔TX` / 多域缺共地 / SPI 共 CS / I2C 撞地址** | 双 TX 对顶短路烧口、独立地孤岛无参考电平致通信乱码、多 SPI 从机共 CS 驱动冲突、同 I2C 总线未建仿真模型模块地址撞车。 | `verify connection` 与板级 ERC 共用同一电气拓扑规则引擎，硬拦 `UART_SAME_DIRECTION_CONFLICT`、`MISSING_COMMON_GROUND`、`SPI_SHARED_CHIP_SELECT_CONFLICT`、`SIM_I2C_ADDRESS_CONFLICT`。 |
| **3.3V 主控库错标 `5V` 串联击穿 ERC** | RP2040 / ESP32 / ESP8266 / STM32 / nRF52 等 3.3V 非容忍主控偶见库错标 `logic_voltage=5V`，导致选型放水并使下游电平冲突 ERC 失效。 | 选型与成板均以硅片原生电平真值表反制目录错标（`MCU_LOGIC_VOLTAGE_MISMATCH`），严禁 5V 驱动直连 3.3V 非容忍 IO（优先原生 3.3V 模块或成熟电平转换插针模块）。 |
| **空壳/漏标需求 & 0 元无链/下架/少买采购件** | 需求仅写 `# TODO / 做一个设备` 或全无来源、选型缺主控或引用不存在 SKU、采购表 0 元无链接或数量小于网表实装数。 | `verify requirements`/`selection`/`procurement` 全线关闭放水后门，硬拦 `REQUIREMENT_PLACEHOLDER_ONLY`、`REQUIREMENT_FACT_SOURCE_MISSING`、`REQUIREMENT_SELF_CONTRADICTION`、`SELECTION_NO_CONTROLLER`、`COST_SKU_UNRESOLVED` 与网表用量差额。 |
| **`esp_camera.h` DVP 摄像头板卡越界与撞脚** | `ESP32-S3-CAM` 板载 OV5640/OV2640 占用 14 根 Camera 脚 + OPI PSRAM 3 脚 + MicroSD 3 脚；混用普通板型或把外设接到占脚将致摄像头失效或启动崩溃。 | 仅在官方摄像头板卡上启用 `#include <esp_camera.h>`，严格规避板载 Camera/PSRAM/SD/Strapping/USB 全部占脚（`CLI-080`）。 |
| **单文件内联 `assembly.json` 剥离 `design` 致防散架失效** | 无外部 V2/V3 分片索引的单文件 `assembly.json` 若丢失内联 `design.parts[]`，将同时造成真散架外壳漏检与合法离板模块误报孤立。 | `joinStructureFiles` 完整保留单文件内联 `design` 且对损坏结构 fail-closed（`CLI-089`），保证外壳连通与防散架门禁真实闭合。 |
| **OLED 电源反序 / SH1106 混标** | 同为 0.96"/0.91" I2C OLED，不同批次存在 `GND-VCC-SCL-SDA` 与 `VCC-GND-SCL-SDA` 两种丝印；1.3" 常见 SH1106 冒标 SSD1306。 | 必读采购 SKU 实拍背面丝印方孔（Pin1）从左到右逐针核对；确认驱动 IC 型号与偏移。 |
| **电商 `.jpg` 实为 WebP 魔数** | 多数电商实拍原图扩展名为 `.jpg`，但实际文件头为 `RIFF....WEBP`。 | 以二进制图像魔数（PNG/JPEG/WebP/GIF/BMP）为准，不按后缀误杀真图，同时绝不放行文本/JSON 伪装文件。 |
| **程序合成 `virtual.png` 循环自证** | `iterxAI_parts` 合成示意图源自元件库自身 `pins.json`，拿它反核元件库等于自己证明自己。 | 严禁提交 `assets/virtual.*`、`virtual_preview*`、`placeholder*` 及其改名拷贝；系统在选型与交付层按路径规则 + 跨文件 SHA-256 黑名单双保险拦截 `SELECTION_REAL_PHOTO_MISSING` / `AI_SYNTHETIC_PART_IMAGE_FORBIDDEN`。 |
| **90° 弯针 / 朝上直针 / 公母混装漏标** | 模块出厂预焊 90° 弯针、朝上直针或排母，库内缺失方向导致直插碰撞或顶穿外壳。 | S1 目视实拍明确标注 `actualPinStyle` 并核对 3D 壳体净空与弯折半径（杜邦头预留 14–20mm）。 |
| **多排针模块同名 `GND` 冲突** | 编码器/传感器/双侧板分属多组独立排针（如 `J1`/`J2`），各自含 `GND` 针。 | 线束与连接审计必须按 `(ref, interfaceId, pinId)` 三元组定位，避免误杀合法双排针布线。 |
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

# 5) 跑通全链路统一验收与最终交付强门禁（必须 ready === true）
#    verify all 完整串联：requirements -> selection -> connection -> project -> firmware -> pin-consistency -> simulation -> board(若有) -> assembly(若有) -> procurement -> render all-verify -> deliver check
iterx verify all --json
iterx deliver check --json
# 单阶段快速定位可按需单独运行（例：iterx verify selection --json / iterx verify procurement --json）

# 6) 社区发布前必先 dry-run 核对快照、封面、图库、正文配图与 3D 预览
iterx publish --category <分类> --tags <标签> --dry-run --json
```

> 任何阶段出现 `exit=4`（门禁未通过）必须先回溯设计并修复根因，绝不通过改需求、伪造图片、提交 `virtual.png` 或跳过校验来强行过关。
