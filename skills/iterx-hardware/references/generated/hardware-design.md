<!-- GENERATED from apps/desktop/codex-guidance/skills/iterxai-hardware-design/SKILL.md by scripts/export-contracts.mjs --guidance-out; 禁止手改。 -->

---
name: hardware-design.md
description: 硬件方案、BOM、Catalog 选型、电气闭环、引脚连接、selection/netlist 一致性或项目虚拟元件创作修订时使用；一句话交付主线见 project-delivery.md。
---

# 硬件设计

## 方案边界与 BOM

主线见 `project-delivery.md` 第 2、3 步；字段以参数说明与报错为准，`runtime_owned_fields` 归宿主。
- 统筹尺寸、接触面、传感方向与供电空间；装不下取最小改动并说明代价。BOM 含一主控板，保留电池、喇叭、开关、电机；未要求分立电路优先成品模块。`warnings` 非门禁；“用户点名”分立例外须 `decision_ref`。
- 定上板（省 `board_mounting`，无 `on_board`）或外接（`"off_board"` 或 `{"mode":"off_board","reason"?,"detail"?}`，电池外接）并告知用户；上板查 `pin_mounting`（`below_mm`/`warnings`）优先 `vertical_down`/`bare_hole`，禁将 `horizontal_out`/`vertical_up`/`wire_lead` 直插板内。

## 电气闭环

- **实物采集与供电路径**：核对所选 SKU 是否真含镜头/麦克风（不凭 CAM 名称猜），电脑侧音频不代表硬件 PCM/I2S 已通。提交前核对每条供电路径的最高电压、负载额定、LDO 热耗、并联负载与持续/堵转电流；3.3V 主控优先 3.3V 直连模块，用 5V 模块须在网表加电平转换/分压；电池写成项目 Part 须声明供电属性，**锂电未经充电/保护模块直带负载为硬错误**。
- **PWM 峰值禁区**：PWM 平均值不能代替负载额定电压（如 7.4V/满电 8.4V 不能凭 PWM 等效直驱 3–6V 电机），应换耐压匹配件或加满足峰值/堵转电流的降压方案。电机驱动见 `motion_power`；贴片虚拟件写 `footprint.package`。结构一致性通过不证明电气/热/安全语义。

## 身份、检索与有效电平

- 新项目未指定主控且要编程/仿真时按硬条件、形态与 `recommendation` 选，同等再比 `toolchain.status`；不为复用环境换点名实物。方案不写 `connections`（引脚偏好写 `preferredPinId`）。条目 `id` 只取 `catalog_ref`，仅非空 `sku_id` 逐字复制。
- 每类先检索少量候选；同等优先 `board_ready=true`（免缺实拍/封装/SKU 拦截）；条目无歧义、`auto_selectable=true` 且字段齐全直接用，不再 `iterx parts get` 重复读；`auto_selectable=false` 角色接口匹配照选。不要提前读取 `connection`、`purchase` 或仿真详情。主控引脚由事务按 `function` 选择，不为选脚读主控 connection 或凭记忆指定 GPIO。`pin_capability=verified` 求解最顺；选型行不提供仿真能力；绝不为缺仿真模型建虚拟件。

数字输入与输出有效电平按数据手册写入 `design/constraints.json`：按键等输入写 `digitalInputs`，蜂鸣器/继电器/灯等输出模块写 `digitalOutputs`；低电平触发必写 `"low"`（未声明仿真不猜）。蜂鸣器按 `buzzer_type` 区分有源/无源。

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
- 在满足需求、资料完整（board_ready=true、一级池、可编译主控）且电气兼容的候选里，优先选择采购热度更高（procurement_heat 为 hot/popular）的成熟在售件；不必仅因 tier=legacy 跳过排序第一且电气完全兼容的热销完整件，但“暂不支持”无编程环境的主控仍不得主动选。
- 仿真能力不是选型依据：不为“能仿真/画面能被观测”而换主控、换屏或选老件，也不改用户点名或推荐的件；能否仿真由验收回执如实报告。
- 带缺口件照常继续并在终答逐项说明无法验证环节及原因；`programming.status=no_environment` 编不出固件，要编程/仿真先改选有环境主控。`firmware_board_id` 只取检索行或 `iterx parts get` 明确给出的精确键，不凭外观名猜。有界检索换说法不算新证据，BOM 区分目录件与虚拟件。

## 引脚、总线与联网查资料

Catalog pin id 逐字复制；连接只进 netlist，不复制 `project_part`。I2C/SPI/UART 总线信号一律写进 pinAssignment.signals（串口模块接主控 RX/TX 时两个端点也要声明），同一总线同一 peripheralGroup，由宿主按 Part 外设实例绑定。Arduino 库驱动的 SPI 片选写 GPIO。固定硬件总线上 firmwareSymbol 写不写、源码怎么初始化，见 `firmware-simulation.md`“目标与源码”里事务选脚的一段。补针脚须确认来源属同一 Part/SKU。联网查芯片引脚/参数时先限定官方（`espressif.com`/`ti.com`/`st.com`/`microchip.com`）再放宽到可信分销商，库资料完整不搜；网络资料等级为“网络资料（未核对）”，虚拟件 `inferred` 坐标不可下单。
