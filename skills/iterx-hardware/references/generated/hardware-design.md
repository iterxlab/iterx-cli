<!-- GENERATED from apps/desktop/codex-guidance/skills/iterxai-hardware-design/SKILL.md by scripts/export-contracts.mjs --guidance-out; 禁止手改。 -->

---
name: hardware-design.md
description: 硬件方案、BOM、Catalog 选型、电气闭环、引脚连接、selection/netlist 一致性或项目虚拟元件创作修订时使用；一句话交付主线见 project-delivery.md。
---

选型与网表主线见 `project-delivery.md` 第 2、3 步。字段与写法以命令参数说明与结构化错误为准；`runtime_owned_fields` 由宿主填写，不自己写。

# 硬件设计

## 方案边界

可佩戴、手持或嵌入式成品同时考量尺寸、接触面、传感方向与供电空间；装不下先取最小改动（外接、换小板/小封装）并说明代价；换点名件或删功能按 rules.md 询问。电池默认外接（`product_design_policy.pcb_first`）。

围绕核心板与成品模块设计：BOM 建议恰好包含一个核心或开发板，并保留电池包、喇叭、开关、电机等必需实体（外接或暂无 SKU 不能删）。

未要求分立电路时不拼装电阻/电容/裸 LED，优先自带上拉/限流/滤波/分压/驱动的成品模块（核对 OneWire 上拉）；库无合适模块可加常见分立件（如 4.7k 上拉），标 AI 推定并说明。

回执 `warnings` 表写入已受理，不是执行门禁，不为清零 warning 重做；仅用户明确要求分立电路才沿用，AI 自行添加不得写成用户要求。

持续编辑沿用已保存的元件决定：只整理说明、布局或其它成员时不要求用户重说原来的选择，也不改动已保存的 `selection_policy_exception`；新增或实质改变型号、数量、用途时按当前意图设计。“用户点名”的分立器件例外只有引用到本项目有效的用户决定（`decision_ref`，由 IterxAI 桌面端记录）才算用户选择，否则宿主改记为 AI 设计理由并提示，在回复里说明为什么选它。模块偏好不等于购买、制造或实物操作权限。

在方案阶段同时想好安装范围：装到载板上的件省略 `board_mounting`；外接的件写 `"off_board"` 或 `{"mode":"off_board","reason"?,"detail"?}`（原因可选，一句话即可）。不存在合法的 `on_board` 值。默认倾向：用户说的优先，其次按项目情况，电池默认外接。向用户说明哪些上板、哪些外接及原因。

## 电气闭环

视觉/语音功能核对所选 SKU 是否真含镜头/麦克风（不凭 CAM 名称猜）；电脑侧音频不代表硬件 PCM/I2S 已通。

提交前回读需求与 selection，核对每条供电路径的最高电压、负载额定、LDO 热耗、并联负载与持续/堵转电流；3.3V 主控优先 3.3V 直连模块，用 5V 模块须在网表加电平转换/分压；电池写成项目 Part 须声明供电属性，锂电池未经充电/保护模块直带负载为硬错误。

PWM 的平均值不能代替负载额定电压：7.4V（满电 8.4V）不能凭 PWM 等效直驱 3–6V 电机，应换耐压匹配件或加满足峰值/堵转电流的降压方案。电机驱动见 `motion_power`；贴片虚拟件写 `footprint.package`。

结构一致性通过不证明电压、电流、热或安全语义；关键参数冲突时保留可恢复草稿并说明风险。

## 身份与连接

未指定主控且要编程/仿真时，按硬条件、形态与 `recommendation` 选候选，同等合适再比 `toolchain.status`；仅 `unverified` 调一次 `iterx toolchain ensure --check`。不为复用环境换用户指定实物。

方案不写 `connections`（引脚偏好写 `design/constraints.json` 的 `preferredPinId`）；连接关系归 `board/netlist.json`，不补造假网络。

条目 `id` 只取 `catalog_ref`；仅投影返回非空 `sku_id` 时逐字复制，不得自行补 `sku_id`，不得因为只有一个引用就把 `sku_id` 写成与 `id` 相同。

每类先检索少量候选。条目无歧义、`auto_selectable=true` 且字段齐全时直接用，不再用 `iterx parts get <型号ID>` 重复读取。`auto_selectable=false` 只是相似度未达阈值：角色和接口与需求一致的目录件照样选，不据此改建虚拟件或自造组合模块。只有身份歧义或缺字段才读详情；首批无兼容候选才扩大查询。不要提前读取同一条目的 `connection`、`purchase` 或仿真详情，到网表、采购或仿真时再读。主控引脚由事务按 design 合同声明的 function 选择，不为选脚读主控 connection 或凭记忆指定 GPIO。

`pin_capability=verified` 求解最顺；`unknown`（如点名冷门板）遇总线报错按补资料或手写引脚推进，不擅换已定主控。选型行不提供仿真能力，以仿真回执为准；同 Part 优先 `physical=footprint` 的 SKU。

外设按需求与档位选；仅未指定实物、未绑定 Catalog 且库无合适件时建通用虚拟模块并说明未验事实，绝不为缺仿真模型建虚拟件。

数字输入与输出有效电平按手册写进 `design/constraints.json`：输入写 `digitalInputs`，输出模块（蜂鸣器、继电器、灯等）写 `digitalOutputs`；低电平触发必写 `"low"`，未声明仿真不猜。蜂鸣器看 `buzzer_type` 区分有源/无源。

## 按需选型

选型推荐以 `iterx parts search` 每行的 `recommendation` 为准：给出该行档位（mainstream 主流 / usable 可用 / legacy 过时 / unsupported 暂不支持 / unlisted 未收录）与替代件，同等匹配内结果已按档位排序（与桌面端同一排序），相关性与用户点名永远优先。

- 用户没有指定型号：先把需求落成硬条件（无线类型、IO/外设数量、屏幕/音频/摄像头、内存、功耗与供电、体积形态、工作电压），再在满足全部硬条件的候选里选最合适的；不设默认主控，不按“主流”或习惯套用。
- 同一系列优先当前一代在产型号（tier=mainstream）；有明确理由才用 usable 并写出短板；不主动选 legacy。
- ESP32 系列按需求挑当前一代：要 USB、摄像头、PSRAM、多 IO 或 AI选 ESP32-S3（可穿戴、手持用 XIAO ESP32S3 一类小板）；只要 Wi-Fi/BLE、IO 少、低功耗或小体积选 ESP32-C3（SuperMini / XIAO C3）；要 Zigbee/Thread/Matter选 ESP32-C6；经典 ESP32（WROOM-32E）只在需要经典蓝牙（A2DP/SPP）等经典款独有能力时用。
- 选 ESP32 的规则不影响其他系列：不需要无线、IO 简单等项目，Arduino Nano / Uno R3 等其他系列只要满足硬条件同样可选，写出短板（如 5V 逻辑、2 KB RAM）。模块用 5V 供电不是选 5V 主控的理由（IO 电平看 recommendation.level_3v3），能否仿真也不是理由。
- 用户点名了过时件：照用，不擅自替换，在选型说明里用一句话提醒替代件和原因。
- 主控是 3.3V 时优先能 3.3V 直连的模块（同一功能按 I2C > SPI > UART > 私有单线/模拟）；必须用 5V 模块时在网表里加电平转换或分压，并在说明里写出来。
- “暂不支持”的主控（软件没有编程环境）编不出固件，不主动推荐；用户点名时照用，说明当前无法编译，并给出已支持的等效板。
- 推荐件不在元件库或资料不全时如实说明（例如“元件库暂无 ICM-42670-P，已用 LSM6DS3TR-C 代替”），不把没入库的型号写成已入库，不自造身份；同档内优先资料更全的型号。
- 仿真能力不是选型依据：不为“能仿真/画面能被观测”而换主控、换屏或选老件，也不改用户点名或推荐的件；能否仿真由验收回执如实报告。

选到带缺口的件（用户指定、或目录里只有这类候选）时照常继续，但必须在最终回复里逐项告诉用户哪些环节无法验证及原因，例如“主控暂无编程环境，无法编译/仿真”“该模块焊盘为名义/估计值，打板前需核对”；仿真里无法验证的环节在验收后按回执说明。要求编程或软件仿真时，`programming.status=no_environment` 的主控编不出固件：先改选有编程环境的主控，用户坚持时说明后果并照用户的。

以型号、子类或规格做有界检索，查询预算见 `project-delivery.md` 第 2 步；中英文近义词或换句话重试不算新证据。`coverage.matched`/`total_matches` 是检索候选数，不是已证实满足需求的功能匹配数。单个候选不证明全库唯一，多个候选也不能反证唯一功能匹配；功能满足数与唯一性未核验时均保持未知。按本次电气、行为与验收要求判断等价性，不因同类名称便采用不合适器件。最终 BOM 区分目录件与通用项目虚拟件，后者写明本次选用原因和未验证的实物事实；没有能够保持需求的方案时保持 unresolved。

`firmware_board_id` 是当前固件注册表里的精确键，不等于仿真元素名、开发板俗称或视觉资产 ID。只用检索行或 `iterx parts get` 结果明确给出的键，不要把 `esp32-devkit-v1` 一类外观名称猜成固件键。用户期望继续编程、仿真或交付时，缺少可证固件键的主控不得作为可执行方案定稿；应在当前选型阶段改选受支持主控，或明确停止并说明产品能力缺口。Schema 失败仍按错误中的字段路径修正。

Catalog pin id 逐字复制，不按编号/别名猜；连接只进 netlist，不复制 `project_part`，电压/地/总线语义一致。

I2C/SPI/UART 总线信号一律写进 pinAssignment.signals（串口模块接主控 RX/TX 时两个端点也要声明），同一总线同一 peripheralGroup，由宿主按 Part 外设实例绑定。Arduino 库驱动的 SPI 片选写 GPIO。固定硬件总线上 firmwareSymbol 写不写、源码怎么初始化，见 `firmware-simulation.md`“目标与源码”里事务选脚的一段。

补针脚须确认来源属同一 Part/SKU；功能针脚归 Part，SKU 触点只引用已有 Part Pin，未核实保持 unknown。

## 联网检索细节

联网何时可用见 `rules.md` 硬边界；选型与成板时的触发点与落地位置见项目交付主流程第 2、6 步，焊盘字段细节见 `board-delivery.md` 的“焊盘资料落地”。本节只补检索方法：

- 查芯片型号、引脚能力（复用功能、电平、ADC/PWM/总线）或电气参数（供电范围、电流、I2C 地址等）时，先限定厂商或官方来源（如 `espressif.com`、`ti.com`、`st.com`、`microchip.com`），官方没有再放宽到可信分销商或模块厂商页面；需要原文时打开最可信的一条。同一缺口换说法反复搜不算新证据。元件库资料已完整时不要搜。
- 网络资料等级是“网络资料（未核对）”，可以支撑选型、固件与仿真；最终回复列出哪些参数来自网络资料。项目虚拟元件的 `inferred` 针脚坐标是估算，不能下单。
