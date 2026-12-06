# bridge/
> L2 | 父级: ../../CLAUDE.md

成员清单
client.mjs: 桥接协议客户端；ITERX_NO_BRIDGE=1 时 discover/isAvailable/call/waitForBridge 统一短路返回 BRIDGE_DISABLED（退出码 3），不触碰桌面端（CLI-068）；否则读 desktop.json（属主/0600、本用户活 pid）→ ping 核对对端是 iterx-desktop → 带 Bearer 的 POST；node:http + agent:false 永远直连回环，不受 http(s)_proxy / NODE_USE_ENV_PROXY 影响；signal 中止 → CANCELLED；接线 v2 闸门（设计二）：请求体带 path/projectPath 的项目动作只发给 ping 声明 project.wiring-v2（WIRING_V2_FEATURE）的桌面端，否则 DESKTOP_TOO_OLD，能力按连接（端口+令牌）缓存最近一次 discover。
desktop.mjs: 桌面进程启动与真实路径解析；connectDesktop（ITERX_NO_BRIDGE=1 立即返回 BRIDGE_DISABLED，否则在线检查 → 拉起 → 可选等待，返回 {ok, launched, ready}）是 open、preview 与 record 共用的唯一桥接准备步骤。
runtime.mjs: IterxAI 运行时（npm 包 @iterx/runtime，无窗口的桌面端本体）适配；resolveRuntime（ITERX_RUNTIME_DIR → 已装版本 → npm 安装 dist-tag protocol-<协议号>（RUNTIME_TAG，不跟 latest），跨进程锁；对 ITERX_RUNTIME_VERSION/ITERX_RUNTIME_PACKAGE 做严格字符白名单校验防命令注入）、ensureRuntime（握手协议 3；健康 + 协议/后端/登录摘要/iterb 目录与启动来源目录 runtimeDir（realpath）一致才复用，切换或取消 ITERX_RUNTIME_DIR 自动停旧启新；令牌只经 stdin；runtimeIterbHome：经 toolchain/iterb-meta 命中磁盘缓存的 CLI iterb 身份，未命中时按需懒加载 toolchain/iterb，随包 iterb 与 CLI 同一实现才共用 ITERB_HOME，否则 runtime/iterb-<摘要> 并告警 RUNTIME_ITERB_SEPARATE_HOME；升级提示指向 `npm i -g github:iterxlab/iterx-cli`）、runtimeProjectUrl（connection 归一为宿主键 sim 并把 #/stage/sim 归一为 #/stage/connection）、runtimeStatus、stopRuntime；安全防线 assertLoopbackOrigin（拒绝非 http 回环 origin 外发 x-iterx-web-token）、readRuntimeConnection（非 Windows 校验 runtime.json 属主与 0600 权限）、appDir 以 0700 创建；连接文件 ITERX_HOME/app/runtime.json，回环请求 agent:false 直连。
workspace.mjs: 工作区 IPC 客户端 openWorkspaceProject；桌面端在线经 ui.serve 取网页宿主地址与令牌，否则 ensureRuntime（host:'runtime' 或 ITERX_NO_BRIDGE=1 直接用运行时）；发 x-iterx-web-token 前均调用 assertLoopbackOrigin 限制 http 回环；宿主没有该通道 → WORKSPACE_CHANNEL_UNSUPPORTED；POST /web-host/session 建会话、GET /web-host/events 保活（不挂会被 60s 回收并取消任务）并分发宿主推送（on(channel, listener)，如验收进度）、project:open 授权项目根、POST /web-host/ipc/<channel> 调同一份 IPC 处理器；拒绝文案里的受控错误码抽成 Error.code（带 channel 表示设计门禁）。
project-mutation.mjs: 项目事务接缝 mutateProject；桌面端声明 project.mutate → 桥接，在线未声明 → DESKTOP_TOO_OLD，否则运行时 IPC project:apply-tool-mutation；运行时回执按桌面端 projectMutateResult 映射成同形信封；不持 CLI 项目写锁（宿主写队列持有同一把）；宿主合同的 files[].content 只收字符串，.json 的对象内容在两条路由发出前统一序列化成文本（两格缩进 + 末尾换行）。
project-verify.mjs: 正式验收与仿真试跑接缝，对外导出 verifyProject、trialSimulation（及 projectSimulationTrialRequest/trialOutcome）；正式验收在桌面端声明 project.verify-report 时走桥接（无窗口），在线但缺能力 → DESKTOP_TOO_OLD，不在线 → 运行时 IPC project:verify（进度事件 project:event:verify-progress，中止/超时发 project:cancel-verify 并等终态回执），两路回执按 cli-core Schema 校验（读不懂报 VERIFY_REPORT_INVALID），经 verificationOutcome 唯一按 cli-core verificationDecision(报告) 得结论、码、下一步与退出码（passed 0，其余 4，未执行 target 2，取消 1）；trialSimulation 经 workspace.mjs 调 IPC project:trial-simulation（中止/超时同走 project:cancel-verify，回执读不懂报 TRIAL_RESULT_INVALID），不写正式回执、不触碰重复失败账本；VERIFY_TIMEOUT_MS 21 分钟；不持 CLI 项目写锁。
wire.mjs: 网页宿主线格式（$iterxWire 标签：bytes/date/map/set/undefined），镜像桌面端 electron/web-host/codec.ts。
stages.mjs: preview 阶段名唯一来源（STAGES 取值、connection→sim 键名归一、旧宿主 #/stage/sim→#/stage/connection）；preview 命令与 runtimeProjectUrl 共用，test/preview-routes.test.mjs 对照桌面端 WEB_HOST_STAGES 与路由表。
args.mjs: 命令共用的参数解析（parse/usage/intFlag/usageError）；字符串选项缺值或下一个参数像 flag 时抛 USAGE 信封（退出码 2）。

命令通过本目录调用桌面能力：桌面端开着走桥接（client/desktop），没开时 preview 走运行时（runtime），两者都是桌面端同一份服务与页面；写项目的桌面能力（成板）经 workspace 以网页会话调用同一份 IPC，CLI 不复制算法。
写项目（project.mutate / project:apply-tool-mutation）、成板与正式验收业务属于桌面既有服务，经宿主写项目时 CLI 不持有项目写锁；编译与仿真 CLI 经 iterb 自己执行（引擎与 shared 翻译和桌面相同），不经桥接 sim.run。
协议缺口：桥接没有免令牌的身份挑战（ping 也要 Bearer），pid 复用 + 端口被占时旧令牌仍会发出一次；对端不回 iterx-desktop 信封即 BRIDGE_PEER_MISMATCH。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
