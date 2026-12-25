# iterx 架构

<!-- 架构说明：core / commands / 领域模块 / bridge / mcp 的分层、依赖方向与执行路由。合同细节以 SPEC.md 为准。 -->

iterx 为外部 AI 助手提供硬件工具和本机桌面操控。CLI 无模型服务。桌面聊天由应用的现有引擎执行，使用桌面端的账号和额度。

## 分层

```
bin/iterx.mjs ──> src/cli.mjs (main(argv))
                      │  parseArgs、全局 flags、注册表分发、信封打印与退出码
                      ▼
            src/commands/<name>.mjs        薄壳：解析子命令参数 → 调领域模块 → 返回信封
                      │
     ┌────────────────┼──────────────────────────────┐
     ▼                ▼                              ▼
 领域模块          src/bridge/                     src/mcp/
 parts/ project/   桌面端桥接客户端                 stdio MCP server，把命令
 toolchain/ sim/   (desktop.json 发现 + HTTP)       注册表映射为 MCP tools
 preview/
     │
     ▼
 src/core/         信封 ok()/fail()/warn()、退出码、通用 IO、帮助内容 help.mjs、每日心跳 ping.mjs
```

依赖只能向下：`core` 不依赖任何人；领域模块只依赖 `core`（与必要的兄弟领域模块，如 toolchain 读 project）；`commands` 组合领域模块与 `bridge`；`mcp` 只经命令注册表调用命令，不直接绕到领域模块。

## core

- `output.mjs`：信封 `{ ok, status, data, error, warnings }`、`--json` 单行输出与人类摘要、退出码 0/1/2/3/4。
- 所有错误都要有 `code`（UPPER_SNAKE）与可执行的 `fix`。
- 不读 stdin、不提问；任何需要用户决定的事情交还给 agent。
- `capabilities.mjs`：登录关卡唯一真相源，只有 public / account 两级；凭据只发往签发它的 apiBase，doctor 与关卡用同一判定。
- `config.mjs` + `fsx.mjs`：凭据与校验缓存 0600 原子写，`auth-check.json` 锁内读-改-写；`process.mjs` 监管子进程（超时杀整棵进程树）。
- `browser.mjs`：唯一浏览器打开器（login 与 `preview --open` 共用；不经 shell，等 spawn/error 事件给出真实结果）。
- `bridge/args.mjs` 共用参数、超时和 JSON 对象解析。标准输入按连续的 UTF-8 字节流解码。
- `core/desktop-help.mjs` 在动作参数表中定义 UI_ACTIONS。CLI 帮助、命令校验和 MCP 枚举共用此表。

## commands

- 每个文件导出 `command`（name/summary/usage/subcommands）与 `run(ctx)`；`ctx = { argv, flags, cwd, env, io, json }`。
- `src/commands/index.mjs` 维护名称 → 模块路径的注册表，按需动态 import，启动开销低。
- 命令本身不放业务逻辑，便于 CLI 与 MCP 共用。

## 领域模块

| 目录 | 职责 |
|---|---|
| `generated/` | 桌面端 shared 导出的唯一规则包 `cli-core.generated.js`（元件库客户端与准入/销量热度纯函数、标准件库 15 分类元数据/配孔/执行器额定参数/减速电机参考与分档选型引擎/`STANDARD_GEOMETRY`、固件 registry 与依赖闸门、推荐档位与检索同分次序、运行网表组装、iterb 电路/场景/结果翻译、场景计划合同；单文件、一份 zod，禁止手改，`npm run check:contracts` 核对） |
| `parts/` | 云端 `/6` 元件库（`cloud.mjs`：登录后下载官方签名 `.iterxlib`，读包/验签/校验/投影 `REV=33` 来自 `generated/cli-core`，缓存含 `IXS5` v3 列式 V8 懒加载检索索引，完整保真准入与销量调分）与离线 Part v2.5 读取（`catalog.mjs`），`search`（shared 完整度优先销量排序 + `catalogSelectionTieBreak` + 每行 `recommendation`/`pool`/`procurement_heat`，不暴露原始销量数）/`get --facts` |
| `project/` | 项目文件（iterx.json、selection、netlist、main.ino）读写、`check`/`sync`/`status`/`rules`、`create`/`init`/`setup` 与模板 |
| `toolchain/` | 板卡 → FQBN 映射（`boards.mjs`）、iterb 唯一接缝 `iterb.mjs`（编译、烧录、串口、端口、库、仿真、实现身份核对，目录 `ITERB_HOME`）、依赖闸门包装 `libraries.mjs`（cli-core 规则 + CLI 提示表 → `lockedLibraries`）、构建回执与源码暂存、gcc 诊断 |
| `sim/` | `iterb-sim.mjs`：项目 → 运行网表 → iterb 电路 → iterb prepareSimulation/simulate → SimScenarioResult（场景执行编排是 cli-core runIterbScenario，与桌面 iterb-scenario-runner 同一份；本文件只注入构建与 simulate 端口）；`engine-fit.mjs`：装到的 iterb 比电路合同旧时，按引擎目录摘下收不了的器件并记为无法验证；`legacy-scenario.mjs`（+ `scenario.mjs`/`yaml.mjs`）把旧 YAML 场景精确转换为 SimScenarioPlan |
| `preview/` | `render` 的 SVG 布局模型；`iterx preview` 桌面端在运行时经桥接 `ui.serve` 打开桌面端网页宿主，否则经 `bridge/runtime.mjs` 启动 IterxAI 运行时（`@iterx/runtime`，同一份桌面服务与页面，无窗口） |

## bridge

```
CLI ──读取──> ~/.iterx/bridge/desktop.json {version,pid,port,token,appVersion,startedAt}
CLI ──POST──> http://127.0.0.1:<port>/v1/<action>   Authorization: Bearer <token>
桌面端 ──响应──> 同一信封
```

action：`ping`、`project.open`、`project.mutate`、`project.verify-report`、`build`、`flash`、`devices`、`auth.status`、`sim.run`、`sim.scenario`、`record.start`、`record.status`、`record.stop`、`tool.list`、`tool.run`、`ui.serve`、`ui.control`。

### 桌面操控

- `commands/ui.mjs` 验证入口参数。每次调用都固定本次核验过的桌面连接。
- `mcp/desktop-tools.mjs` 将 MCP 窗口、聊天和录屏工具映射到 `ui` 和 `record` 命令。
- `mcp/tools.mjs` 把截图字节放入图片块。`feedback/auto.mjs` 忽略桌面操控结果。
- `test/ui-control.test.mjs` 比对桌面动作与请求合同。`test/mcp.test.mjs` 用独立 MCP 进程校验对外调用。

`iterx ui control` 和 MCP 的 `desktop_control`、`desktop_screenshot`、`desktop_chat_send`、`desktop_chat_wait` 共用命令层。通过 CLI 登录检查后，以 `ping` 核对动作和能力。每次命令用同一连接发送 `ui.control`。桌面端验证本机桥接令牌、开关、窗口和动作。关闭操控后，桌面桥接只接受 `ping` 和操控状态查询。网页预览、录屏与产品工具共用这个开关。独立硬件命令仍可在本地运行。

MCP 启动补发留言时检查自动留言和离线开关。

聊天发送与等待分开。发送由桌面端接入真实会话，CLI 用只读 `chat.status` 轮询指定窗口和回合。超时不自动重发。审批和失败返回给调用方。截图向 MCP 返回图片块，避免在文本结果中重复图片。详见[桌面操控合同](../SPEC.md#桌面操控)。

### 有独立实现的命令

1. 连接文件存在、pid 存活且 `ping` 成功 → 走桥接（共享桌面端项目写锁与受管运行时）。
2. 否则走本地独立实现（编译/烧录/串口/仿真经 `@iterx/builder`；工作区 IPC 经 `bridge/workspace.mjs` + `@iterx/runtime`）。
3. 两条路都不可用 → 退出码 3，`fix` 指向 `iterx open`、`iterx runtime install` 或 `iterx toolchain ensure`。

固件任务由实际执行端报告结果。桥接默认等待 `build` 和 `flash` 的终态，保留调用方显式截止与中止信号。`toolchain/common.mjs` 只在终端提醒等待。设备写入请求发出后，断线或停止等待均不触发本地重放。

安全：桥接与运行时请求均强制校验 `http:` 回环地址（`127.0.0.1` / `localhost` / `[::1]`，`assertLoopbackOrigin`）；`~/.iterx/app` 以 0700 创建，`desktop.json` 与 `runtime.json` 校验属主与 0600 权限（非 Windows）；`ITERX_RUNTIME_VERSION` 与 `ITERX_RUNTIME_PACKAGE` 走严格字符白名单校验；未知 action 返回 `UNKNOWN_ACTION`。

### IterxAI 运行时（`bridge/runtime.mjs` & `bridge/workspace.mjs`）

```
CLI ──npm install──> ~/.iterx/app/versions/<ver>/node_modules/@iterx/runtime   （首次；或 ITERX_RUNTIME_DIR）
CLI ──spawn──> node main.mjs --home ~/.iterx --api-base <apiBase>    stdin: {"sessionToken": …}
运行时 ──写──> ~/.iterx/app/runtime.json (0600) + stdout 同一行握手 {kind:'iterx-runtime', protocol:3, features, iterb:{implementation, home, …}, origin, token, …}
CLI ──env──> ITERB_HOME：随包 iterb 与 CLI 同一实现 → 共用 $ITERX_HOME/runtime/iterb；不同 → runtime/iterb-<摘要前 12 位>
CLI ──GET/POST──> <loopback-origin>/web-host/health · /web-host/session · /web-host/events · /web-host/ipc/<channel>   x-iterx-web-token: <token>
```

桌面端未运行时，需要工作区 IPC 的命令（`check`、`verify`、`project write|patch|delete|mutate`、`board generate`、`assembly *`、`sim preview-tests|facts`、在线 `deliver`、`preview`）按需下载并运行 `@iterx/runtime`（`UNLICENSED` 闭源无窗口桌面宿主包，不含 Electron 窗口、AI 与自动更新；不属于本仓库 Apache-2.0 开源代码）。协议、后端、登录摘要、启动来源目录与 iterb 目录都一致才复用，否则重启；空闲 10 分钟自动退出。

## mcp

`iterx mcp` 通过标准输入输出传输 JSON-RPC。工具清单取自 `iterx mcp --list-tools --json`。参数放在 `--` 之后，选项写成 `--opt=value`，避免首字符为 `-` 的值被解析为命令参数。真实烧录、串口、社区发布和人工交付签字没有专用 MCP 工具。界面操控不得代替用户授权。

## 安全不变量

- `flash` 只烧 `build/receipt.json` 指向且 sha256 匹配的产物；源码变化 → `RECEIPT_STALE`。
- 采购只生成链接，绝不自动下单。
- 是否烧录由 agent 先取得用户同意（见 `skills/iterx-hardware/SKILL.md`）；CLI 不替用户做这类决定。

## 测试

`test/<module>.test.mjs`，`node:test`，`node --test test/` 全量运行。
