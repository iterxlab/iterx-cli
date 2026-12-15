<!-- GENERATED from apps/desktop/codex-guidance/skills/iterxai-firmware-simulation/SKILL.md by scripts/export-contracts.mjs --guidance-out; 禁止手改。 -->

---
name: firmware-simulation.md
description: 编写固件、选目标、编译、做软件仿真验收、诊断编译/仿真故障或烧录时使用；一句话交付主线见 project-delivery.md 第 4–5 步。
---

# 固件与仿真

一句话交付的固件与仿真主线见 `project-delivery.md` 主流程第 4、5 步；`rules.md` 的总纲与硬边界全程适用。器件与引擎细节在 `references/device-models.md`，用到时再读。字段、枚举与写法以命令参数说明与结构化错误为准，本文不重复。

## 目标与源码

读数驱动控制时先以已知输入核对读数，再验阈值、时长与执行器；按实际采样周期与量纲计时。

目标缺失或 API 不匹配时，读取当前 `iterx.json` 的 `firmware`，按 `iterx check` 报出的板卡/API 问题修正。只使用同一板卡支持的一族头文件和符号，不混用其他 Arduino core 代际，也不臆造包装函数。

新增外设功能或确需改动驱动行为时，优先选推荐清单里的现成库。给已有固件补仿真验收时，以项目采用的驱动和字模为被测对象；需求要求更换或有独立的功能缺陷证据时再修改实现。可用第三方库就是 firmware registry 的库（与桌面端同一份，含精确版本、头文件、依赖、架构与许可证），来自选型推荐清单；`iterx parts get` 的 `firmware_libraries` 给出该元件的推荐库。直接 `#include` 其头文件即可，写入 `src/main.ino` 时按 registry 把该库连同依赖闭包（如 Adafruit_SSD1306 → Adafruit GFX → Adafruit BusIO）锁进 `iterx.json`，编译时装好钉住的版本；不要手抄依赖锁。`architectures` 不含当前板卡架构的库不要选（舵机在 ESP32 用 ESP32Servo、在 AVR 用 Servo）。已知固件库缺陷（事实，不是禁令）：ESP32Servo 3.2.x 自身的缺陷，实物同样会卡，不是仿真问题：在 ESP32-S3 上它走 MCPWM 时把 timerNum 置为 -1，随后 checkFrequencyForSideEffects 仍以 timerCount[-1]（数组之前的 4 字节，越界读）为循环上界。固件链入 Arduino SPI 库时（Adafruit GFX 经 Adafruit BusIO 会带进，Adafruit_SSD1306、ST7789 等都依赖它；sketch 直接 #include <SPI.h> 也一样，两种情况都已实测），链接器把全局 SPI 对象排在 timerCount 之前，读到的是 SPI 内部的互斥量指针（约 0x3fc9xxxx），Servo::attach() 因此空转约 10 亿次：每次 attach 在实物上要卡几分钟、看门狗不会复位，setup() 停在 attach，舵机没有脉冲，之后才初始化的屏幕也不亮。没有链入 SPI 时那 4 字节是小值，attach 照常返回（单独用 ESP32Servo、U8g2 硬件 I2C + ESP32Servo 在仿真中实测正常），但越界读仍在，结果取决于链接布局。可选做法：舵机改用 ESP32 核心 LEDC 直驱（ledcAttach(pin, 50, 14)，ledcWrite(pin, 脉宽微秒 × 16383 / 20000)），与 Adafruit GFX + SSD1306 同用已在仿真中验证两只舵机脉宽与 50 Hz 周期正确、屏幕点亮；或屏幕改用 U8g2 硬件 I2C，固件不链入 SPI（与 ESP32Servo 同用已在仿真中验证正常）；ESP32Servo 3.0.9 只走 LEDC、没有这条路径，同一 GFX 草图在仿真中已验证正常，但本应用固件库清单钉的是 3.2.1，换用 3.0.9 要先由宿主更新清单；也可以保留现方案，把舵机卡住如实说明为该库的缺陷。按需求自行选择。许可证是用户的选择，只提醒不拦截：GPL/LGPL 库与宽松许可库一样可用（如 AccelStepper 是 GPL-3.0），功能相当时优先 MIT/BSD/Apache 等宽松许可的库；不要因为许可证拒用、替用户换库或要求确认。`iterx build` 的 `licenses` 列出板卡核心与每个库的版本、许可证和分发义务，用到 GPL 库时在回复里提一句“分发固件时整份固件源码须按 GPL 公开，不分发则没有义务”。registry 的排除名单里的库（无可核定许可证、专有或配置无法确定，如 TFT_eSPI、NewPing、LiquidCrystal I2C）和不在 registry 的库都不存在，`#include` 会被依赖闸门拒绝：改用同一元件的其他推荐库（LCD1602 I2C 用 hd44780 的 `hd44780_I2Cexp`，步进用 Stepper、TMCStepper 或 AccelStepper）；只有带 `firmware_driver` 的元件（推荐库不能用的少数外设，如 HC-SR04）才用 IterxAI 已编译验证的无库直接驱动：写固件前用 `iterx parts get` 读该元件的编程信息，把 `direct_driver` 的 includes/globals/functions 原样放进对应分区，再按 usage 调用。

传感器计算与滤波优先复用 registry 成熟库算法；自实现须核对采样周期、量纲与阈值，两组输出均不达标先查串口诊断与换算。

单色 OLED 优先 U8g2/Adafruit SSD1306，彩屏用 Adafruit 库。Uno/Nano 仅 2KB RAM，U8g2 用页模式或 U8x8（禁全缓冲，分页期间持续采样按键）；ESP32 可全缓冲。

带屏查 `exports/verify/sim-frames/` 真帧 PNG 防黑屏/镜像/截断；ESP32 仅输入脚（34/35/36/39）禁输出/上下拉，Wi-Fi/BLE 时禁读 ADC2。

ESP32 族与 RP2040 经 Adafruit GFX/U8g2 有库文字探针；U8x8、`GFXcanvas`、手写字模与 AVR 报 `TEXT_UNOBSERVABLE`。HD44780 的 `display_text` 以本次运行合同为准。

联网配网见 `project-delivery.md` 第 4 步，交付说明重新配网方法；仿真按已配网运行，AP/网页用 `http-request` 验证。

Catalog 外设库未入 registry 时改用推荐库或 builtin/直接协议并保留原 Part/SKU，实现不了则报缺口停下；不得通过更换 Part/SKU、改 `virtual_design` 或伪造依赖锁过检。

需 registry 外部库时在同事务 selection 写精确 `driver_library`，canonical 事务以 selection 的驱动声明为依赖真相；builtin 或直接协议不写 `driver_library`。

编码与仿真不依赖初版布局或尺寸，选型接线就绪直接写码编译并仿真。

首次编码由事务选脚：网表每条信号网络外设一侧照常绑定针脚，主控一侧只写不带 binding 的 {id,label} 占位端点；`design/constraints.json` 为每个主控信号写 `net`（这条网络上外设一侧已绑定的针脚 {componentRef, partPinId}，也可写 "REF.PIN"）、`controllerRef`（主控位号）、function 和 firmwareSymbol（I2C 的 SDA/SCL、串口的 RX/TX 各自同一 peripheralGroup），省略 candidatePinIds，不写网络或端点 id；主控用脚由宿主选定后原位绑定。固定硬件总线（AVR 板型的 Wire，如 Uno/Nano 的 A4/A5；AVR 板型的硬件 Serial，如 Uno/Nano 的 D0/D1）上的 SDA/SCL 与 RX/TX 信号省略 firmwareSymbol，源码用无参 Wire.begin() 与 Serial.begin(波特率)，宿主按 Part 固定总线事实绑定、不生成宏；ESP32 系等可重映射总线照常写 firmwareSymbol 并用 Wire.begin(SDA符号, SCL符号)、Serial1.begin(波特率, 配置, RX符号, TX符号)，SoftwareSerial 的两脚同样写 firmwareSymbol；其余主控信号都写 firmwareSymbol。`src/main.ino` 行为代码只引用这些符号，DEFINES 里的宏值不必知道，事务按求解结果改写或补写。与网表、源码用一次 `iterx project write` 在同一个事务提交，不带 `pin_assignment`，由事务自动选脚并同步宏。已手工接好具体引脚且未提交约束时，事务仍会从“Part 能力 + 唯一宏 + 网表接线”自动迁移出已接受绑定。只有要限定候选、固定某脚或联合布线时才写 candidatePinIds 并带 `pin_assignment`：信号仍按 `net` + `controllerRef` 引用（重接线后锚点仍在网络上就继续生效），`candidatePinIds` 用写入回执与 `iterx check` 给出的资源 id 形式。求解无解时按回执里逐信号的排除原因和占用者修改，不要盲试 preferred/fixed、删除约束文件或把板内器件改成 `off_board`。

受限脚由宿主默认避开，不足时回执 `PIN_ASSIGNMENT_RESTRICTED_PIN`；确需固定写 `fixedPinId` 并在终答转述风险。

行为只写 `src/main.ino` 并保留七分区，**`DEFINES` 分区只放 `#define`，所有 `const`/数组/变量/对象放 `GLOBALS`**（防 `PROTOTYPE_BLOCKED`）；计时/倒计时/周期类固件最小档或步进须支持 `1–5s`（勿锁死最小 1 分钟/60s）。不为过检删行为或写占位；器件写法坑见 `references/device-models.md`。

屏幕游戏与动画增量重绘：只在初始化、切换界面时整屏绘制，每步只重画变化区域，缓冲屏每步只刷新一次，不逐像素画。整屏刷新期间读不到输入，仿真里滞后被放大到秒级；用户反馈按键/摇杆反应慢时先查是否整屏重画，再怀疑输入链路。

AVR 无参 `Wire.begin()` 用硬件固定脚，不添加程序没用的 SDA/SCL 宏；Part 声明不完整或有歧义时保留待核对，不按板名猜针脚。RP2040 没有 `Wire.begin(sda, scl)`，先 `setSDA/setSCL` 再 begin，且引脚与 Wire/Wire1 实例固定配对，配错会 panic 停住；属固件写法问题，非仿真引擎的引脚限制。ESP32-C3/S3 深睡保持输出脚要 `gpio_hold_en` + `gpio_deep_sleep_hold_en()`。

SPI 彩屏的库构造须与已接硬件总线一致，不误用软件总线构造；ESP32 的可重映射初始化不能照搬给 AVR。再测切页绘制期间紧邻的另一按键；保留需求规定的脉宽和消抖阈值，不靠延长间隔掩盖漏键。

WS2812/NeoPixel 全亮电流大：亮度按用户指定；用户没说时按 Catalog 上限与供电预算定（USB 供电的小项目常用 `FastLED.setBrightness(160)`），超出预算会掉电重启，下调时说明依据。

AVR 低有效输出先写关闭电平再设 `pinMode(..., OUTPUT)`；其他主控按实际 API 核对，不假定 AVR 顺序通用。

文本串口命令：在收字节处拒绝 `NUL`，非法整行丢弃到换行再恢复；保留真实字节长度，不用 `strlen`/`strcmp` 隐藏尾部字节。接受 CRLF 时只移除换行前一个回车，行内回车不得静默删除（否则 `SE\rT` 变成 `SET`）。行等待与拒绝状态不能锁住按键、显示和定时。验收覆盖“合法前缀 + NUL + 垃圾”、行内回车、超长行、CRLF 和半行期间的交互，拒绝后状态不变且下一条合法命令可执行。

## 仿真验收计划

统一仿真验收会在编译前返回 preflight 缺口。SIM_POWER_INPUT_INVALID：按真实模块补齐供电。SIM_MODEL_UNAVAILABLE：仿真能力不是选型依据，不为仿真换件，照常完成编码与其余验收，把依赖该元件的行为如实列为无法验证。SIM_BEHAVIOR_PLAN_REQUIRED：从已采用需求生成 simulationTests（需求给确定值写 equals，只规定会变化写 differsFromControl），按固件读数方向写预期，用项目事务采用后续跑。SIM_PLAN_WORKLOAD_EXCEEDED（写入时同码拒绝）：计划实际运行时长超过上限，按说明给出的逐次时长与替代数字改计划——互不依赖的脉冲声明 fromBaseline、缩短没有依据的等待、确需超长等待的功能项列为无法验证；写入回执的 SIM_PLAN_WORKLOAD_HIGH 是同一类提示，等待都有依据时可保持。不能删除控件、把 require_simulation_change 改为 false 或把当前输出反填为预期来消除阻断。预检通过只允许继续执行；引擎或元件能力缺口由回执判为 unverifiable 如实报告，不再设法争取证据。

输出模块有效电平写 `design/constraints.json` 的 `digitalOutputs`（低电平触发写 `"low"`，与 `digitalInputs` 并列）；遇 `scenario-output-active-level-undeclared` 补声明即可，不改固件迎合。

启动验收覆盖整个初始化时段；命令电平不替代实体触点动作证据。

遇 `no-supply` 查真实供电层级与 `simulation_config.power`，不加假电源或多余降压板。

断言 path 相对原生输出的 props 书写，不带 `props.`/`pins.` 前缀；只用元件本次真有的原生属性，不自造属性；项目虚拟件针脚须写成机器标记（`pwm_in`、`analog_out`）才进入观测或激励。区域颜色验收先在同一步确认开屏，关屏时缺失的颜色指标不能作为纯色证明；纯黑目标同样先确认开屏；没有 `display_on` 的设备不虚构开屏属性。

期望从已采用需求推导：只要求变化用 `observe`+`differsFromControl`，不猜像素数；需求文字不可观测列无法验证，不换图形库。

每次输入按住 → 松开 → 等 settleMs → 判定，对照组同一时刻判定。“按住期间”的行为才写 `"at":"held"`，不用它迁就“松开才生效”的固件。脉冲累积重放，期望写累积后的值。效果不依赖前面输入的脉冲（每次都是传感器断电再恢复、每次都从初始画面按同一个键）写 `"fromBaseline":true`，只重放基线和它自己、期望写单独施加这一次后的值；翻页、开关切换、计数累加等依赖先后顺序的输入不写。失败时按回执写明的第几次输入、ref.path、期望、实际与对照值排查，不按猜测改断言。

多键序列用 `before`；仅全部输出不变才写 `effect:"none"`；断电保持在同一场景按 `inputContract.power` 验，不删正常 EEPROM 初始化。

## 验收回执与无法验证

仅值来自联网数据（云端/HTTP/NTP/远程命令）的断言写 `"source":"network"`，未碰网络边界时 `source` 不起作用，照常判定；本地行为的断言不得写 `source`。

需求覆盖：功能清单第 n 项记为 Fn，每条检查都写 `covers`；每个功能项要么被覆盖，要么写进 `unverifiableRequirements` 并给出 `reasonCode` 说明为什么验证不了，部分验证的两处都写。固件用随机数（随机食物、随机闪烁）本身不是验证不了的理由：`inputContract.scenario.random.seeded=true`（ESP32 族接电路的仿真）时同一次验收的各组运行拿到同一串随机数、可复现，照常写断言，随机值推不出时用 observe 与 differsFromControl，不猜具体值；只有真实外部不确定（真实网络、真实时间、`reproducible.timing=false` 的墙钟时序，如经典 ESP32）才写 `NONDETERMINISTIC`。不得把检查不了的功能默默略过。无模型/不可观测/不可注入的声明须与运行事实一致，否则不被接受。不对无模型元件写断言；需求输出全部无模型或不可观测，或者驱动它们的输入验证器注入不了（写 `INPUT_NOT_INJECTABLE`）时，只写 `unverifiableRequirements`；有可观测的输出、也有可注入的输入时就必须写断言计划；结论是 unverifiable，非通过。没有任何功能项被覆盖时结论最多 partial；最终回复必须逐条列出 uncovered 与 unverifiable 的功能项及原因（unevaluated 同样列出），不能说“全部功能已验证”；用功能本身的说法和用户能懂的原因写，之后只在结果变化时再列。

核验输入输出统一调 `iterx verify simulation`（语义见其说明）；`unverifiable` 不改选型/固件，`uncovered_outputs` 非空补断言不删元件。

仿真验收调 `iterx verify simulation`（不以 `connection` 代替）。常规验收优先直写 `iterx project patch`，仅精确按键时序或排障才用 `iterx sim run --plan`，结束确认回到 `idle`。`SIM_SAFE_INPUT_UNAVAILABLE` 如实记无法验证。

编程阶段只处理 `iterx check` 中与固件、源码相关的问题；不把尚未请求的连接、成板或制造问题反向变成固件阻断。只有用户当前明确要求跨阶段全项目审计时才处理全部问题。

首次配置环境，或编译、验收明确返回环境缺失时，才运行 `iterx toolchain ensure`（只检查不安装用 `iterx toolchain ensure --check`）。普通复核直接调用阶段验收，不要先做一次独立环境盘点。阶段最终验收直接 `iterx verify firmware`，它已包含真实编译；不要紧接着先 `iterx build` 再重复验证。只有用户单独要求编译，或需要在修复循环中定位一个编译错误时才直接编译。firmware 验收通过且用户没有请求后续阶段时，按本次授权范围判断是否完成回答；不得再审计后续阶段。

断言属性以 inputContract.scenario.outputProps[ref] 为准。写了不存在的属性时回执 `ASSERTION_PROPERTY_UNKNOWN`（场景工具为 `SIMULATION_ASSERTION_PROPERTY_UNKNOWN`）：属断言写错，非行为失败，从列表选能表达该行为的属性一次改全后重验。

断言或仿真验收失败时，结合上一轮改动与报错根因持续修正固件、接线或断言并重验，直到通过；系统不再因失败次数阻断自修。不得把结论改判为通过、不得为迁就检查修改需求参数、不得把观测值反填为期望；仅当确认属仿真模型或引擎能力边界无法表达时，才如实列为无法验证并说明依据。

## 诊断

按 `owner`、诊断码与 `peripheralBridge` 归因：项目/代码错持续修正重验，环境错说明阻塞，确认能力缺失停试留回执。

失败先区分“固件没实现需求”与“验收结构表达不了需求”：前者修固件，后者如实列无法验证；期望等于上次实际值会标 `SIM_ASSERTION_BACKFILLED`。

缺资料先补已有 Part 与联网资料，仍不能确认再请用户提供；缺仿真模型属软件边界，保留真实测量路径。

超时、非零退出不等于重装；不让用户改权限、PATH 或手工清缓存。

需要指定初始、按下、长按、释放、第二次按下或消抖序列时，写一份场景计划（SimScenarioPlan，与桌面端同一合同）交给 `iterx sim run --plan`：顶层 steps（press/release/wait、duration_ms）；每个待证明输出写 expect 数组的 ref、path（props 内路径）与 equals，长按/抖动区间保持用 stable=true；串口次数用 serial_expect:[{text,count}]。初始化先 wait+expect 建立基线，再在后续区间使用 stable，普通自动验收不能代替这些指定断言。input 顶层 hold_ms 必填，10–5000 为自动释放毫秒，null 为明确持续输入/通道操作；矩阵键盘的键与编码器是器件模型动作，只用 press/release/pulse 加 control_id，对它们的行列/相位针直接写 pins 会被拒为 input-requires-device-control。只凭结果里本次独立的亮灭过程（role=transition；role=baseline 是旧值）报告完成，不能把两张熄灭快照当两次短按。
## 联网查库

联网何时可用见 `rules.md` 硬边界。写固件需要确认某个库的 API、参数范围、寄存器或时序，而 `iterx parts get` 的编程信息与项目资料都没有给出时，联网限定库的官方仓库或文档（如 github.com 上的库仓库、`docs.arduino.cc`、`docs.espressif.com`）查清，需要原文再打开原页。编译或仿真验收因某个模块的通信方式不清而失败（例如串口模块的 AT 指令集、传感器的寄存器地址与数据格式、库函数签名）时，先搜索确认再改代码，不凭记忆反复试错。网上示例只能用 firmware registry 里实际存在的库和当前板卡 core 的符号改写，不得因此新增 registry 之外的依赖或混用其他 core 代际；查到的寄存器、时序和量程写进项目副本时附来源链接与原文片段，等级是“网络资料（未核对）”，只能支撑仿真与固件（L1）。次数有限，不为同一问题反复搜索。
