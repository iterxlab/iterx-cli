<!--
[INPUT]: 依赖当前原生运行合同、器件协议和库调用的实际取证范围；运行时实时查询见 `iterx sim devices --json` 与 `iterx sim capabilities --board <id> --json`。
[OUTPUT]: 提供器件模型、文字探针、网络、BLE 与各主控固件写法的能力边界；不把库文字记录等同于局部擦除后的可见画面。
[POS]: iterx-hardware Skill 的按需器件与引擎参考，承接 `generated/firmware-simulation.md` 中的 `references/device-models.md` 引用；动态输入和输出属性仍以本次回执为准。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
-->

# 器件与引擎细节（用到对应器件时读取）

运行时实时器件模型与主控仿真能力可通过 `iterx sim devices --json` 与 `iterx sim capabilities --board <id> --json` 查询，命令格式见 `references/commands.md`。

## 各引擎原生解码的显示与灯具

AVR 主控上的 SSD1306（I²C）、ST7789、SSD1680（SPI）屏幕与 WS2812 灯链，以及 ESP32-S3 上的 SSD1306（I²C）、彩屏控制器与单灯/舵机，由引擎按真实总线原生解码并纳入受控时钟观测（以 inputContract.scenario.outputRefs 为准），不需要也不能用遥测覆盖它们的画面。它们的断言目标是派生标量：`display_active_pixels`（OLED 亮点、彩屏非黑像素、电子纸黑色墨迹、灯链亮灯的个数，关屏为 0）、`display_on`（有开关屏状态的屏幕）与 `display_frame_digest`（整帧摘要，只适合“画面与某已确认帧一致/不一致”），以及区域路径 `display_region.X_Y_W_H.指标`（只断言画面的一块，指标见 `references/generated/firmware-simulation.md`）。

像素屏的 `display_text` 来自图形库文字记录，不是像素识别。当前只跟踪文字重画、整屏清除和缓冲刷新，不跟踪 `fillRect`、`drawPixel` 等局部覆盖；文字已被色块擦掉后，旧文字记录仍会保留。证明“字已消失”或“字仍可见”时，核对真实像素或实际画面，不能单独采信该记录。不要为迁就文字探针把正确的增量绘制改成反复整屏清除。字符屏的文字来自其显存译码，不受这项库记录限制。

## 元件怎样进入仿真（四层与不参与）

仿真按 Part 的事实（芯片 chip、类别、针功能/电气角色、行为声明）归类，不看商品名：协议芯片按芯片身份接 iterb 专用模型（AHT10/20/21/25/30、SHT3x、BMP280/BME280/BME680（CSB 接主控走 SPI 版）、BMP180、MPU6050/6500/9250、BH1750、DS18B20、HX711/HX710、LM75/TMP75、INA219/226、LIS3DH、HMC5883L/QMC5883L、SCD4x、SGP30、TMP102、SHT40/41/43/45、SHT20/21/25、HTU21D、HDC1080、ADS1115/ADS1015（四路 ain0–ain3）、INA3221、ADXL345（只建模 I²C 接法）、SGP40、DS1307/DS3231、74HC595，Part 声明了 iterb 描述文件（runnable 仿真模型 element 为 i2c-sensor、带数据手册出处与物理量表）的 I2C 传感器按描述文件建模，屏幕 SSD1306/SH1106（I²C 或 4 线 SPI）、ST7789、ILI9341、ST7735(S)、GC9A01、ILI9488，面板尺寸取目录 resolution_px）；矩阵键盘按行列针（`R1`…、`C1`…）、机械编码器按 A/B（PULSE）针进入 A 层输入；电源、充电、升压、稳压、电池与电源路径上的开关不参与行为仿真（由理想供电网络处理），只接驱动板输出的电机等负载在驱动板输出上观测，二者都不算无模型。没有专用模型的 I²C 器件在声明了地址时接总线监视，只证明主控在该地址上发起事务（证据等级 interface，NACK 是因为没有器件应答），不是器件行为通过；没有专用模型的 SPI 器件在片选（SPI_CS 针）接到主控时同样接总线监视，按片选切分事务，证明主控在它的片选期间收发了哪些字节、首个命令字节与 SPI 模式（选型 protocol_config 写了 spi_mode 时与之比对，证据等级 interface；固件读到的 MISO 是总线空闲值 0xFF，因为没有器件应答），片选不接主控的 SPI 器件如实列为无法验证。74HC595 的输出断言 `value`（锁存字节 0–255）。

## 联网（Wi-Fi）

ESP 会话自带虚拟热点，但它不接真实互联网、不做 TLS。热点按固件自己交给驱动的 Wi-Fi 凭据配置（固件写死的 SSID/口令、WiFiManager 或无参 `WiFi.begin()` 读到的存储凭据都能连上，不必照抄进声明，也不为仿真改固件），并自带 NTP 校时（常见校时域名都解析到它，时刻为 2026-01-01Z 加仿真时钟，可写死日期断言）。需求是“联网取数据 → 屏上显示”时，在 `design/constraints.json` 写 `simulationNetwork`：`dns` 把固件请求的域名指到虚拟局域网 IP，`http` 按请求路径（含查询串）给出明文 HTTP 应答体（如接口返回的 JSON）；`ssid`/`password` 可省略。场景结果的 `network` 给出固件是否连上、凭据与驱动原因码、查了哪些域名（answer=null 即未声明）、HTTP 请求及应答码、校时、TLS 目标与 `findings` 结论；固件只开自己的热点（softAP 网页遥控、配网页）时，http-request 由虚拟手机按固件交给驱动的热点名与口令连上、从固件的 DHCP 拿到地址后发给固件热点地址（Arduino 缺省 192.168.4.1），回执 `network.softApClient` 给出关联结果与地址；WPA3-only 或隐藏 SSID 的热点手机连不上，findings 如实写明。固件用 HTTPS 或访问未声明的外网域名时虚拟热点无法应答，回执按 findings 如实列为无法验证（声明为 `source:"network"` 的断言免判，其余照常判定），不为仿真把 HTTPS 改成 HTTP、也不在固件里写死测试数据。局域网请求回执 `network.requests.<n>` 与 MQTT 的 `published`/`delivered` 是这一跑从开始累计的列表，后面的脉冲会重放前面的输入，序号跨脉冲累加；`network.requests.<n>` 只有该时刻之前施加过至少 n+1 次 http-request 才有值（否则写入被拒）。还没人发布过的 MQTT 主题 `topics.<主题>.count` 为 0、`last.payload` 与保留消息为 null。固件要 WebSocket（HTTP Upgrade: websocket）时虚拟局域网没有 WebSocket 服务器，连接如实记为没有模型的对端，依赖它的功能列为无法验证。

## AVR 原生传感器、时钟与字符屏

AVR 主控上的数字传感器与时钟由器件模型按数据手册时序响应真实固件，库函数与无库直接驱动都适用：DHT22/AM2302 单总线（主机拉低 ≥0.8ms 后释放→应答→40bit 含校验；上电 1s 内不应答，固件首次读取失败属实；每次读出的是上一次测量值，读间隔≥2s）、HC-SR04（TRIG ≥10µs 高脉冲→ECHO 高电平宽度 = 2×距离/340m·s⁻¹）、DS3231（0x68，时间随固件经历的时间推进，上电为 2000-01-01 00:00:00 且 OSF=1，设置时间即写入；温度寄存器固定 25.00℃）、I2C 字符屏（PCF8574 背包 + HD44780，地址按目录芯片 PCF8574=0x27、PCF8574A=0x3F）。传感器的温度/湿度/距离是可注入的物理量控件：controlId 为 `temperature`、`humidity` 或 `distance`，按下=数据手册量程低端（-40℃、0%RH、2cm），释放与空闲=量程高端（80℃、100%RH、400cm），inputContract.controls 给出单位、量程与建议保持时长；它们只改变器件模型里的环境量，不驱动 DATA/ECHO 针。DHT22 的激励要跨过两次读取才会显示（第一次读到的是激励前的测量），holdMs 直接用 inputContract.controls 的 quantity.hold_ms（6000ms，覆盖读间隔 ≤3s 的固件）。含传感器物理量控件的项目，时长上限按 inputContract.scenario.maxStepMs/maxDurationMs 放宽（DHT22 为单步 6000、合计 17000，够放下“基线 + 两次脉冲”；硬上界 7500/20000）；固件读间隔超过 3s 时仍放不下，如实说明此项受时长上限限制，不改固件迎合。I2C 字符屏进入受控观测，断言 `display_text`（各行去掉行尾空格后用换行连接，末尾空行省略，例如 "T=25.0C\nH=60.0%"；度数符号 0xDF 显示为 °，自定义字符为 U+E000–U+E007）、`display_nonblank_chars`（点亮的可见字符数，关屏为 0）、`display_on`、`display_backlight` 或 `display_frame_digest`。

## MAX30102 心率（已选用该型号时）

ESP32 运行时已有 MAX30102 寄存器/FIFO 模型，产生标注为 `simulated-ppg` 的红光/红外原始采样，心率仍由固件算法计算。已选用 MAX30102 的项目（目录件，或明确声明 MAX30102 型号与 sensor-input 行为的项目元件）可复用该模型，须接通精确 SDA/SCL/共地和已声明供电；不为能仿真心率去改选 MAX30102，也不把原始 PPG 或预设 BPM 当成固件计算结果。需要核验心率时同时观察传感器原始样本和当前固件输出/显示，模拟链通过不代表实物准确度已验证。

算法选择遵循 `references/generated/firmware-simulation.md` 的成熟库优先原则，传感器驱动与计算算法一起核对，不能只复用读取接口而另写未经核对的检测器。PPG 原始值在变化而 BPM 始终为零或显示无效时，先读本次串口的检测、计算和范围拒绝信息，核对间隔单位：毫秒间隔换算每分钟次数用 60000 / 间隔毫秒，秒间隔用 60 / 间隔秒，不能混用。再核对 FIFO 连续读取、溢出状态、采样时序和峰值检测状态；满 FIFO 的读写指针也可能相等，不能仅据此当作空 FIFO。迟滞检测应在越过高阈值时锁定、回落低阈值时复位，不能在到达高阈值前就把本次心搏标记为已触发。验收同时保留原始样本、计算结果和显示证据，不按预期心率反写算法结果。

## @iterx-sim 遥测

遥测每行是 `@iterx-sim ` 加一个 JSON 对象，必须包含当前网表的精确实例 `ref`，以及非空 `props` 或 `pins` 对象；只写 `display/state` 等顶层键会被解析器拒绝。显示内容放在该元件支持的 `props.display` 合同里，像素必须来自程序实际绘制的缓冲区，不根据计时器另画演示帧。遥测只证明程序输出状态，不证明未实现的 I²C/SPI 设备协议；尤其设备返回 NACK、初始化失败或尚未实际刷新时，不能发送“屏幕已更新”的假帧来满足动态检查。已确认引擎不支持且没有新证据时，停止重复改代码、重编译或重生成板图，保留阻断并继续用户已要求且不依赖该协议的结构预览。

## BLE 交互

ESP32-C3/S3 与经典 ESP32 的 Arduino BLE 固件在仿真里运行真实协议栈，对端是 iterb 虚拟手机；主控 `iterx parts get <id> --facts sim` 的回执与 inputContract 的 `radio.ble.peer="virtual-phone"` 表示手机可连接、发现服务、读写特征、订阅通知，此时“需要手机连接/接收推送”不是外部对端，不能声明 EXTERNAL_COUNTERPART（写入会被拒），要写断言。验收计划与独立场景用通道激励：因果脉冲 `{"kind":"channel","channel":{"ble":[{"op":"connect"},{"op":"subscribe","uuid":"2a37"}]},"holdMs":5000,"settleMs":100,"at":"held","expect":[{"ref":"U1","path":"ble.connected","equals":true}],...}`（对照组不连接不订阅；expect 与其他脉冲一样必填，ref 写主控），场景步 `{"action":"channel","channel":{...},"duration_ms":5000}`；计划含手机操作或 `ble.*` 断言时每一跑自动接入虚拟手机。断言写主控 ref：`ble.connected`、`ble.advertising`、`ble.services.<uuid>`、`ble.characteristics.<uuid>.notifications`（订阅后累计通知数，“约每秒推送”写 near）、`ble.characteristics.<uuid>.value`（十六进制）、`ble.notifications`；断言路径里 SIG 标准 UUID 写 16 位（180d、2a37），其他 128 位把连字符换成下划线；操作里的 uuid 两种写法等价。取值语义：特征值在手机读取它或收到它的通知之前是 null，所以 `value` 写非 null 的 `equals` 前，同一跑里在该时刻之前要有 read 或 subscribe 这个特征的手机操作（没有时写入被拒）；手机订阅之前固件发的通知手机收不到，不计数；`notifications` 从订阅起在一跑内一直累计，后面的脉冲会重放前面的输入，读到的是累计值、跨脉冲继续累加。可用 equals/near/between/observe 与 differsFromControl/greaterThanControl/sameAsControl，不支持 ever/stable。推送的数值来自不能注入的输入（如没有脉搏输入的心率传感器）时，固件可能根本不发通知：连接、发现服务、订阅这部分照常断言并 covers，数值部分按真实原因（INPUT_NOT_INJECTABLE，refs 写传感器）声明。独立场景通过 `iterx sim run --plan` 注入 `channels.ble` 执行，仿真引擎能力以 `iterx sim devices --json` 及本次 `inputContract` 为准。

## 固件写法（各主控与屏幕的坑）

屏幕游戏与动画增量重绘：只在初始化、切换界面时整屏绘制，每步只重画变化区域，缓冲屏每步只刷新一次，不逐像素画；填充批量写入，不逐像素传输。整屏刷新期间读不到输入，仿真里滞后被放大到秒级；用户反馈按键/摇杆反应慢时先查是否整屏重画，再怀疑输入链路。

AVR 无参 `Wire.begin()` 用硬件固定脚，不添加程序没用的 SDA/SCL 宏；Part 声明不完整或有歧义时保留待核对，不按板名猜针脚。RP2040 没有 `Wire.begin(sda, scl)`，先 `setSDA/setSCL` 再 begin，且引脚与 Wire/Wire1 实例固定配对，配错会 panic 停住；属固件写法问题，非仿真引擎的引脚限制。ESP32-C3/S3 深睡保持输出脚要 `gpio_hold_en` + `gpio_deep_sleep_hold_en()`。

SPI 彩屏的库构造须与已接硬件总线一致，不误用软件总线构造；ESP32 的可重映射初始化不能照搬给 AVR。再测切页绘制期间紧邻的另一按键；保留需求规定的脉宽和消抖阈值，不靠延长间隔掩盖漏键。

WS2812/NeoPixel 亮度：全亮电流大，亮度按用户指定；用户没说时按 Catalog 上限与供电预算定（USB 供电的小项目常用 `FastLED.setBrightness(160)`），超出预算会掉电重启，下调时说明依据。

AVR 低有效输出先写关闭电平再设 `pinMode(..., OUTPUT)`；其他主控按实际 API 核对，不假定 AVR 顺序通用。

文本串口命令：在收字节处拒绝 `NUL`，非法整行丢弃到换行再恢复；保留真实字节长度，不用 `strlen`/`strcmp` 隐藏尾部字节。接受 CRLF 时只移除换行前一个回车，行内回车不得静默删除（否则 `SE\rT` 变成 `SET`）。行等待与拒绝状态不能锁住按键、显示和定时。验收覆盖“合法前缀 + NUL + 垃圾”、行内回车、超长行、CRLF 和半行期间的交互，拒绝后状态不变且下一条合法命令可执行。
