<!-- GENERATED from apps/desktop/codex-guidance/skills/iterxai-firmware-simulation/SKILL.md by scripts/export-contracts.mjs --guidance-out; 禁止手改。 -->

---
name: firmware-simulation.md
description: 编写固件、选目标、编译、做软件仿真验收、诊断编译/仿真故障或烧录时使用；一句话交付主线见 project-delivery.md 第 4–5 步。
---

# 固件与仿真

## 目标与源码

一句话交付的固件与仿真主线见 `project-delivery.md` 主流程第 4、5 步；`rules.md` 的总纲与硬边界全程适用。器件与引擎细节在 `references/device-models.md`，用到时再读。编码与仿真不依赖初版布局或尺寸；读数驱动控制先用已知输入核对读数与采样周期。目标缺失读 `iterx.json` 的 `firmware`，只用同一板卡 core 一族头文件和符号。需要 registry 外部库先在同事务 selection 写 `driver_library`（canonical 事务以 selection 驱动声明为依赖真相）。Catalog 库未入 registry 改用推荐库或 builtin/直接协议，不得更换 Part/SKU 或伪造依赖锁。可用第三方库就是 firmware registry 的库（含精确版本、头文件、依赖、架构与许可证）；`iterx parts get` 的 `firmware_libraries` 给出元件推荐库，直接 `#include` 由宿主自动锁定依赖闭包，不要手抄依赖锁。`architectures` 不含当前板卡架构的库不要选。已知固件库缺陷（事实，不是禁令）：ESP32Servo 3.2.x 在 ESP32-S3 上链入 SPI（含 Adafruit GFX/BusIO）时会越界读导致 `attach()` 卡死，改用 ESP32 LEDC 直驱（`ledcAttach(pin, 50, 14)`）或 U8g2 硬件 I2C。GPL/LGPL 库与宽松许可库一样可用，用到 GPL 库时提醒分发固件源码义务；排除名单与不在 registry 的库会被依赖闸门拒绝，带 `firmware_driver` 的元件使用 `direct_driver`。

- **源码分区与短时长纪律**：固件写 `src/main.ino` 保留七分区（可配 `src/*.h/.cpp`/`data/**`/`code/**`），**`DEFINES` 只放 `#define`，所有 `const`/数组/变量/对象放 `GLOBALS`**（防 `PROTOTYPE_BLOCKED`）；**计时/倒计时/周期类固件最小档或步进须支持 `1–5s`（勿锁死最小 1 分钟/60s）**。不为过检删行为或写占位。
- **屏幕、联网与硬电气禁区**：单色 OLED 优先 U8g2/Adafruit SSD1306，Uno/Nano 仅 2KB RAM 用页模式或 U8x8（禁全缓冲，分页期间持续采样按键），ESP32 可全缓冲；带屏查 `exports/verify/sim-frames/` 真帧 PNG 防黑屏/镜像/截断；文字探针仅 ESP32/RP2040 的 Adafruit GFX/U8g2 可观测（U8x8/`GFXcanvas`/AVR 报 `TEXT_UNOBSERVABLE`，HD44780 按合同）。ESP32 仅输入脚（34/35/36/39）禁输出/上下拉，Wi-Fi/BLE 时禁读 ADC2。联网仿真按已配网运行，AP/网页用 `http-request` 验，交付写清重新配网方式。
- **ESP32 主循环让出与高频采样**：非实时轮询 `loop()` 末尾应加 `delay(1)` 或 `vTaskDelay(1)`（禁无让出空转忙等 `digitalRead()`）；编码器/超声波/步进等亚毫秒高频采样应改用中断或硬件外设（PCNT/RMT/MCPWM）。
屏幕游戏与动画增量重绘：只在初始化、切换界面时整屏绘制，每步只重画变化区域。AVR 无参 `Wire.begin()` 用硬件固定脚；RP2040 先 `setSDA/setSCL` 再 begin；ESP32-C3/S3 深睡保持输出脚要 `gpio_hold_en` + `gpio_deep_sleep_hold_en()`。WS2812/NeoPixel 亮度按供电预算定（USB 小项目常用 `FastLED.setBrightness(160)`）。AVR 低有效输出先写关闭电平再设 `pinMode(..., OUTPUT)`。文本串口命令拒绝 `NUL`、保留真实字节长度、不静默删行内回车。

- **上位机协议与仿真互动**：有配套上位机时，固件遥测输出（推荐 JSON 行（如按 temp/pump 键输出 JSON 遥测行） 或 Wi-Fi JSON API）与接收指令须与 `code/<id>/panel.json`、`design/protocol.json` 100% 对齐，执行指令后立即回传最新状态，确保仿真互动与真机直连一致；`simulationTests` 须覆盖关键上位机指令。

首次编码由事务选脚：网表每条信号网络外设一侧照常绑定针脚，主控一侧只写不带 binding 的 {id,label} 占位端点；`design/constraints.json` 为每个主控信号写 `net`（这条网络上外设一侧已绑定的针脚 {componentRef, partPinId}，也可写 "REF.PIN"）、`controllerRef`（主控位号）、function 和 firmwareSymbol（I2C 的 SDA/SCL、串口的 RX/TX 各自同一 peripheralGroup），省略 candidatePinIds，不写网络或端点 id；主控用脚由宿主选定后原位绑定。固定硬件总线（AVR 板型的 Wire，如 Uno/Nano 的 A4/A5；AVR 板型的硬件 Serial，如 Uno/Nano 的 D0/D1）上的 SDA/SCL 与 RX/TX 信号省略 firmwareSymbol，源码用无参 Wire.begin() 与 Serial.begin(波特率)，宿主按 Part 固定总线事实绑定、不生成宏；ESP32 系等可重映射总线照常写 firmwareSymbol 并用 Wire.begin(SDA符号, SCL符号)、Serial1.begin(波特率, 配置, RX符号, TX符号)，SoftwareSerial 的两脚同样写 firmwareSymbol；其余主控信号都写 firmwareSymbol。`src/main.ino` 行为代码只引用这些符号，DEFINES 里的宏值不必知道，事务按求解结果改写或补写。与网表、源码用一次 `iterx project write` 在同一个事务提交，不带 `pin_assignment`，由事务自动选脚并同步宏。受限脚由宿主默认避开，回执 `PIN_ASSIGNMENT_RESTRICTED_PIN` 时在终答转述。求解无解时按回执里逐信号的排除原因和占用者修改，不要盲试 preferred/fixed、删除约束文件或把板内器件改成 `off_board`。

## 仿真验收计划

统一仿真验收会在编译前返回 preflight 缺口：`SIM_POWER_INPUT_INVALID` 按真实模块补齐供电；`SIM_MODEL_UNAVAILABLE` 不换件、列无法验证；`SIM_BEHAVIOR_PLAN_REQUIRED` 从需求生成 `simulationTests`；`SIM_PLAN_WORKLOAD_EXCEEDED` 用 `fromBaseline` 或缩减无依据等待。输出有效电平写 `digitalOutputs`（低电平触发写 `"low"`，与 `digitalInputs` 并列），遇 `scenario-output-active-level-undeclared` 补声明。断言 path 相对原生 props 不带 `props.`/`pins.` 前缀，虚拟件写 `pwm_in`/`analog_out`；区域颜色同一步确认开屏。每次输入按住→松开→等 settleMs→判定，独立脉冲写 `"fromBaseline":true`，多键用 `before`，仅全输出不变写 `effect:"none"`，断电保持按 `inputContract.power` 在同一场景验。

仅值来自联网数据的断言写 `"source":"network"`（未碰网络边界时 `source` 不起作用；本地行为不得写 `source`）。需求覆盖：每条检查写 `covers`（`Fn`），每项功能要么覆盖要么进 `unverifiableRequirements` 附 `reasonCode`，不得略过。`unverifiableRequirements` 仅用于真引擎/模型缺口（`COMPONENT_MODEL_UNAVAILABLE`/`INPUT_NOT_INJECTABLE`）；仿真已验的电气/固件行为只放 `covers`，不重复标 `PHYSICAL_PROPERTY`，也不在需求自造用户未提且无法仿真的硬件断线故障。固件随机数本身不是无法验证理由：`inputContract.scenario.random.seeded=true` 时各组同种子可复现，用 `observe`+`differsFromControl`；只有真实外部不确定（真实网络、真实时间、`reproducible.timing=false` 的墙钟时序）才写 `NONDETERMINISTIC`。不对无模型件写断言；最终回复逐条列出 uncovered 与 unverifiable 功能项及原因。

## 验证、排障与指定时序

首次配置或报环境缺失才运行 `iterx toolchain ensure`（超时/非零退出不重装）。编程阶段只处理固件相关问题；阶段最终验收直接 `iterx verify firmware` 或 `target="simulation"`（已含编译，勿先 `iterx build` 再重复验；`uncovered_outputs` 非空补断言不删元件）。断言属性以 `inputContract.scenario.outputProps[ref]` 为准，`ASSERTION_PROPERTY_UNKNOWN` 改属性重验。失败先区分“固件没实现需求”与“验收结构表达不了需求”，持续修正固件、接线或断言并重验直到通过（无次数上限）；不得把结论改判为通过、改需求或反填期望（`SIM_ASSERTION_BACKFILLED`）；确属引擎能力边界如实列无法验证。

需要指定初始、按下、长按、释放、第二次按下或消抖序列时，写一份场景计划（SimScenarioPlan）交给 `iterx sim run --plan`（顶层 `steps`、`expect`、`stable=true`、`serial_expect`、`hold_ms` 10–5000 或 `null`；键盘/编码器用 `control_id`）；只凭 `role=transition` 报告完成，结束后回 `idle`。`SIM_SAFE_INPUT_UNAVAILABLE` 如实记无法验证。

联网查库 API、寄存器或时序时限定官方仓库或文档（`docs.arduino.cc`、`docs.espressif.com` 等）；用 firmware registry 现有库和当前 core 符号改写，不新增依赖，写进项目副本附来源（等级“网络资料（未核对）”，支撑 L1）。
