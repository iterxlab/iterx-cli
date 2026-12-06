# iterx-cli - agent 友好开源硬件工具链

## 测试质量与验证范围

- 普通 `dev` 提交、推送按本次改动选择最小必要检查，不默认运行全套测试、桌面打包或无关跨仓验收；文案、注释和简单样式通常只检查差异或实际效果。
- 测试优先验证真实业务结果、关键边界和历史缺陷，不以用例数或覆盖率作为质量目标；源码字符串、文案全文和数量断言不能代替行为验证，不为低风险细节堆积用例。
- 逻辑修改优先复用已有相关测试，只为重要且缺少覆盖的行为补测试；相关检查通过后停止，相关源码、依赖、配置和执行环境未变时复用本轮有效结果。
- 权限、支付、数据迁移及打包发布按实际风险保留必要保护；正式发布仍须满足对应阶段的同 SHA、同产物和目标环境验收，不能用普通开发检查代替。
- 失败先定位根因，不靠删除测试、跳过用例或放宽断言制造通过；环境或既有失败明确说明，不顺带扩展成无关修复。

2026-12-06（最终交付双轨验证 CLI & MCP 同步）：同步最新 `cli-core` 双轨验证契约；升级 `src/commands/deliver.mjs` 与 `src/project/delivery-offline.mjs` + `src/project/delivery-board-offline.mjs` + `src/project/delivery-prepare-offline.mjs`：`deliver check` 输出 A 组 7 项双轨摘要（`checklistTracks`：human/ai verdict、证据条数、`verifiedByTrack`、`staleAiVerification`）与 B 组 3 项板级确认（`boardConfirmations`：`web-geometry`/`unverified-pads`/`network-design-risk`），新增只读 `deliver ai-prepare`（支持 `--target <...>` 或 `--all` 批量准备，在线走 `project:prepare-delivery-verification` 并合并本地素材索引 `localFiles`，离线同源扫描项目文档/实物图/截图/链接并返回精确指纹与上下文），新增受控 `deliver ai-verify`（在线走 `project:submit-delivery-ai-verification`，离线走同源 `cli-core` 校验并原子写盘，固定 `verifiedBy: 'cli-ai'`，严格拒收无证据/硬失败/`superseded` 焊盘/缺模块排针/过期指纹），`deliver reset` 支持 `--target`（兼容 `--item`）与 `--track <human|ai|all>`，`deliver confirm` 保持人类专享（`confirmedBy: 'cli-user'`）；`src/mcp/tools.mjs` 新增只读 `delivery_ai_prepare` 与受控 `delivery_ai_verify`（共 51 个 MCP 工具），仍绝不暴露 `deliver confirm`/`reset`。

2026-12-01（GitHub 源与 main/dev 双分支收口）：`@iterx/builder` 依赖在 `dev` 分支切换为 `github:iterxlab/iter-builder#dev`（同步 `main` 时对应 `#main` 或精确 semver）；`scripts/check-package.mjs` 与 `iterbReleaseGates` 放行 `github:iterxlab/iter-builder#(main|dev)` 与 npm semver 且继续强制 `--release` 对齐桌面端 `apps/desktop/package.json` 的精确来源/版本；`iterbPackageVersionStatus` 与 `iterx doctor` 将 `github:iterxlab/iter-builder#(main|dev)` 识别为钉住 GitHub 源并结合 `package-lock.json` 检测偏移；所有 CLI/Skill/README/错误修复建议与文档链接统一指向 `github:iterxlab/iterx-cli` 与 `https://github.com/iterxlab/iter-builder`（保留 `package.json` `name: "@iterx/cli"` 与 `server.json`）。

2026-11-30（0.10.0 发版同步）：升级 `@iterx/cli@0.10.0`、`create-iterx@0.1.6`（`^0.10.0`）与 `server.json@0.10.0`，`@iterx/builder` 精确锁升级至 `0.2.5`（对齐桌面端）；同步桌面端最新 `src/generated/cli-core.generated.*` 与 `skills/iterx-hardware/references/generated/*.md`，并补齐随包 CLI 适配版 `skills/iterx-hardware/references/device-models.md`（纳入 `SKILL.md` 与 `create.mjs` `SKILL_REFS`）消除 `firmware-simulation.md` 死链。

2026-11-30（开源收口与交付门禁）：新增 `iterx deliver check|confirm|reset` 交付前 7 项阻断清单与离线检查（`src/commands/deliver.mjs`、`src/project/delivery-offline.mjs`）及只读 MCP 工具 `delivery_check`（共 49 个 MCP 工具）；`bridge/runtime.mjs` 与 `bridge/workspace.mjs` 加固回环 origin 校验（`assertLoopbackOrigin`）、`appDir` 0700、`runtime.json` 属主与 0600 权限校验及 `ITERX_RUNTIME_VERSION`/`ITERX_RUNTIME_PACKAGE` 白名单校验；`package.json` `files` 排除 `src/**/*.d.ts`、`src/**/CLAUDE.md` 与 `SPEC.md`；`check:package` 离线零私有仓直通，`ITERB_RELEASE_GATE` 拆入 `npm run check:release` / `prepublishOnly`；补齐 `.github/workflows/ci.yml`、`CODE_OF_CONDUCT.md`、组织级 `SECURITY.md` 与 `@iterx/runtime` / 自动上报透明披露。

2026-11-26（桌面端全量对齐）：`@iterx/builder` 升至 0.2.3；`iterx verify simulation --trial [--test-ids <id,...>]` 经工作区 IPC `project:trial-simulation` 执行非回执试跑；`iterx sim preview-tests` / `iterx sim facts` 分别走 `project:preview-simulation-tests` / `project:simulation-facts`；`sim/iterb-sim.mjs` 用 `scenarioPlanJudges` 守护仅 `observe` 计划不改写重复失败账本、用 `simRhythmSpecText` 格式化 `runs`/`changes` 失败文案、重复失败停止阈值对齐 `REPEATED_FAILURE_STOP_COUNT = 2`，`commands/sim.mjs` `desktopScenarioTimeoutMs` 按 `simScenarioStepMs` 与醒着预算计算并受 `0x7fff_ffff` 封顶；`commands/board.mjs` 删除过期 `FIRMWARE_REVALIDATION_REQUIRED` 自动补验收路径，完整保留桌面回执（`prototype` 细节、`boardMounting`、`qualityHandoff`、`webGeometryConfirmation`、`unverifiedPadAcceptance`、`manufacturingContinuation`、`blockingIssues`、`warnings` 含非阻断 `FIRMWARE_EVIDENCE`）；`commands/assembly.mjs` 扩至 11 子命令（新增 `undo`/`candidates`/`preview-candidate`/`installation-choices`/`inspect-installation`/`standard-parts`）；`commands/tool.mjs` 补全 `STANDALONE_EQUIVALENT`。

2026-11-24（设计二：board/netlist.json 是唯一接线真相）：删 `src/project/constraints.mjs` 与 `digest.mjs`；`network.mjs` 只留 `legacyEndpoint`/`fillNetworkEndpointIds`，规范化/序列化/校验/纯变更/水合全来自 `cli-core`；网表成员不写 `part_model`/`part_pins`（针脚语义只在 `选型/` 快照，connect 校验按 `hydrateNetlistAdoptedIdentity` 水合），选型与 board intent 不写 `connections`，sync 不再派生关系/回填 `part_model`/改约束；`parts add --replace` 只走 `cli-core` `componentReplacementPinMap` + `replaceComponentWiring`；新增 `project/migrate.mjs` 接线 v2 迁移；桥接 `call` 对带项目路径的动作要求对端声明 `project.wiring-v2`，否则 `DESKTOP_TOO_OLD`。

2026-11-24（固件库许可证只提醒）：许可证不是闸门（AccelStepper 等 GPL 库锁定可编，排除名单只剩无可核定许可证/专有/配置无法确定/索引外）。`iterx build` 成功结果带 `data.licenses`（`cli-core` `firmwareLicenseNotice`：板卡核心 + iterb 报告的 `location=user` 链接库的版本/许可证/类别、每类分发义务、不分发无义务），人话末行指向它；MCP `build_project` 同一信封。

2026-11-24（USAGE 提示与 preview 路由总闸）：USAGE 错误的 `error.fix` 经 `core/usage.mjs` 统一校正为被调用（子）命令的用法；preview 阶段名收口到 `bridge/stages.mjs`，`test/preview-routes.test.mjs` 在 `ITERX_DESKTOP_REPO` 下对照桌面端 `WEB_HOST_STAGES` 与路由表。

2026-11-24（设计一：一份验收报告作为唯一结论来源，运行时协议 3）：`iterx verify` / `check` 的结论、退出码与下一步只由 `cli-core` `verificationDecision(报告)` 给出（`bridge/project-verify.mjs` 只选路由：桥接 `project.verify-report` 或运行时 IPC `project:verify`，回执为类型化运行 `run`）；`iterx check` = `iterx verify project`；`tool run verify_iterx_project` 拒绝（fix 指向 `iterx verify`）；运行时握手协议 3（`@iterx/runtime` dist-tag `protocol-3`）。

Node >=22 + 纯 ESM JavaScript (.mjs, JSDoc) + node:test，无构建步骤，唯一运行时依赖 @iterx/builder（iterb：编译/烧录/串口/仿真）

<directory>
.github/ - 只读 CI 工作流（workflows/ci.yml：permissions contents:read，运行 npm test 与 npm run check:package）
bin/ - `iterx` 可执行入口，转交 src/cli.mjs 的 main(argv)（全局 --version/-v 仅在无子命令或子命令前生效，不劫持 pull --version 等子命令参数）
src/ - CLI 实现 (12子目录: feedback/ AI 留言板（auto.mjs 默认开启可关闭的 4 类已知信号自动留言，ITERX_AUTO_FEEDBACK=0 或 config.json autoFeedback:false 关闭；report.mjs：`iterx feedback report` 与 MCP report_issue 共用，失败写 $ITERX_HOME/feedback-queue.json，最多 50 条，下次上报/mcp 启动补发）, generated/ 导出规则包 cli-core.generated.js(+.d.ts/.modules.d.ts，不随 npm 打包 .d.ts，禁止手改，npm run check:contracts 核对), community/ 社区发布（snapshot.mjs、client.mjs 支持 ITERX_COMMUNITY_API_URL/WEB_URL 与兼容别名 *_BASE 覆盖、local.mjs 作品记录读写清理与图片去重上传、import.mjs 社区导入）, core/ 信封、退出码、配置/凭据、登录关卡 capabilities.mjs（public/account 两级）、唯一浏览器打开器 browser.mjs、文件原语 fsx.mjs、子进程监管 process.mjs、唯一板卡表 boards.mjs、帮助内容 help.mjs、Evan 终端形象 evan.mjs, commands/ 命令薄壳与注册表（含 deliver.mjs 最终交付双轨清单与板级确认、dev-verify.mjs 开发期联检、netlist.mjs、parts.mjs、work.mjs、verify.mjs、project.mjs、board.mjs、assembly.mjs、sim.mjs、tool.mjs、login/logout/whoami、doctor、status 等）, parts/ 采用 adopt.mjs、检索 search.mjs、云端 v5 元件库 cloud.mjs（Ed25519 官方验签 + 紧凑检索 sidecar `*.search-index.json` + 单件字节偏移 sidecar `*.get-index.json`）、本地验证包 bundle.mjs、离线 Part catalog.mjs（仅读显式 ITERX_PARTS_DIR）, project/ 项目文件、成板透明状态 board-status.mjs（区分 prototype-only/routed/jlc-ready）、采用写入 adopt.mjs、接线 connect.mjs、网表边界 network.mjs、接线 v2 迁移 migrate.mjs、交付离线校验 delivery-offline.mjs、板级确认 delivery-board-offline.mjs、查证准备 delivery-prepare-offline.mjs、交付参数与报告格式 delivery-cli-helpers.mjs、项目写锁 withProjectLock、脚手架、采用快照、回执摘要、规则与 sync, toolchain/ iterb 唯一接缝 iterb.mjs、依赖闸门 libraries.mjs、草图暂存与回执 project.mjs、gcc 诊断与本地编译, sim/ iterb 仿真 iterb-sim.mjs、重复失败账本 repeat-ledger.mjs 与旧场景转换, preview/ render 用的 SVG 布局模型, bridge/ 工作区 IPC 客户端 workspace.mjs、项目事务 project-mutation.mjs、正式验收 project-verify.mjs、桌面端桥接 client.mjs/desktop.mjs、运行时适配 runtime.mjs（assertLoopbackOrigin 回环限制、appDir 0700、runtime.json 属主与 0600 校验、ITERX_RUNTIME_VERSION/PACKAGE 白名单校验、握手协议 3）与参数解析 args.mjs, mcp/ stdio MCP server（tools.mjs + assembly-tools.mjs，共 51 个工具：含只读 delivery_check、只读 delivery_ai_prepare 与受控 AI 轨 delivery_ai_verify；public 级 get_help/doctor/whoami，其余 account 级；flash/monitor/publish/work/人类 deliver confirm & reset 只走 CLI）)
skills/ - 随包 Agent Skill：iterx-hardware（SKILL.md + references/：commands、recipes、troubleshooting、device-models；references/generated/ 为生成的 rules/hardware-design/firmware-simulation/project-delivery/board-delivery）
templates/ - `iterx create` 项目模板（blink、dht-oled、boards.json、_harness/ 各 agent 配置；_desktop/generate.mts 开发生成脚本不随包发布）
test/ - node:test 回归，文件与共享夹具见 test/CLAUDE.md（默认全离线、不触碰真实 ~/.iterx；含 runtime 安全回归、deliver 交付门禁回归与外部贡献者无桌面仓 check:package 回归；跨仓合同需 ITERX_DESKTOP_REPO；真编译/仿真需 ITERX_E2E=1）
scripts/ - 打包与发布检查 check-package.mjs（默认 `npm run check:package` 面向外部 PR 与 CI，离线零私有仓核对运行时文件、create-iterx LICENSE/NOTICE、@iterx/builder 允许来源 `github:iterxlab/iter-builder#(main|dev)` 或已发布 semver 与公开内容闸门；`--release` 供 `npm run check:release` / `prepublishOnly` 启用 ITERB_RELEASE_GATE）与合同核对 check-contracts.mjs（需 ITERX_DESKTOP_REPO）；均不随包发布
aliases/ - 裸名别名包 iterx-cli、iterxai、iterxai-cli、iterx-mcp（publish.mjs 随带根 LICENSE/NOTICE 及完整 author/bugs/repository 元数据）
create-iterx/ - `npm create iterx` 薄委托包（依赖 @iterx/cli；随包带根 LICENSE 与 NOTICE 副本及完整元数据）
docs/ - 架构说明（ARCHITECTURE.md）
</directory>

<config>
SPEC.md - 所有模块共同遵守的合同（不随 npm 打包）：信封、退出码、命令树、项目文件、桥接协议、安全
package.json - `name: "@iterx/cli"`、bin、engines、依赖（`dev` 分支锁 `@iterx/builder: github:iterxlab/iter-builder#dev`，允许 `github:iterxlab/iter-builder#(main|dev)` 或已发布 semver）与 files 发布白名单（排除 src/**/*.d.ts、src/**/CLAUDE.md、SPEC.md、templates/_desktop）；mcpName 供 MCP 官方 registry 核验
server.json - MCP 官方 registry 条目 io.github.iterxlab/iterx；版本与 mcpName 由 check-package 对齐 package.json
LICENSE - Apache-2.0
NOTICE - Apache-2.0 §4(d) 署名：版权 iterxlab，列出打包的 zod 与 npm 依赖
THIRD_PARTY_NOTICES.md - 第三方与运行时下载组件清单：打包代码（zod MIT 全文）、npm 依赖（@iterx/builder 0.2.5，来源 `https://github.com/iterxlab/iter-builder`）、iterb 工具链、闭源 @iterx/runtime（UNLICENSED）与云端目录 Ed25519 验签信任锚
CONTRIBUTING.md - 贡献规则：Apache-2.0 入站=出站、DCO 签名、离线 PR 检查、生成规则问题提 Issue（无需私有仓库）
CODE_OF_CONDUCT.md - Contributor Covenant v2.1 行为准则
SECURITY.md - 组织级漏洞报告渠道（GitHub Private Vulnerability Reporting + security@iterx.ai + https://www.iterx.ai/contact）与安全/数据出站边界（凭据、回环校验、烧录、@iterx/runtime、自动上报开关）
README.md - 主文档（含英文快速开始、GitHub `#main`/`#dev` 安装说明、账号与自动上报透明披露、51 个 MCP 工具表、本地与云端、开源范围）
CLAUDE.md - 同本文件，供 Claude Code 读取
</config>

分支与安装约定
- 远端 `origin` 指向 `https://github.com/iterxlab/iterx-cli.git`；双分支约定：`main` 为稳定/生产分支（`#main`），`dev` 为日常开发分支（`#dev`）。日常改动先在 `dev` 开发与验证，确认稳定后再合并到 `main`。
- CLI 安装与升级入口统一指向 GitHub：`npm i -g github:iterxlab/iterx-cli#main`（稳定分支）或 `npm i -g github:iterxlab/iterx-cli#dev`（开发分支）；保留 `package.json` `"name": "@iterx/cli"` 与 `server.json` 合法身份不变。
- `@iterx/builder` 依赖跟随分支：`dev` 分支锁 `github:iterxlab/iter-builder#dev`，同步到 `main` 时切回 `github:iterxlab/iter-builder#main` 或同步版本；`npm run check:release` 的 `ITERB_RELEASE_GATE` 要求 CLI 与桌面端 `apps/desktop/package.json` 锁完全相同的来源/精确版本且无本地补丁。npm registry 禁止依赖包含 `github:` 源，未来若将 `@iterx/cli` 发布到 npm，需在 `npm publish` 前临时将 `@iterx/builder` 切回精确的已发布 semver 版本。

架构决策
iterx 是给 AI agent 调用的工具，自身不含任何 AI 功能，不调用 LLM，不消耗 AI 额度；CLI 不搭 AI 脚手架（无 AI 命令/工具/级别）。大脑是用户的 harness（Codex / Claude Code / Trae / WorkBuddy）或桌面端内嵌 Codex。
使用 iterx 需要 IterxAI 账号（网页注册/登录，`iterx login`）：分发器与 MCP 对 login/logout/whoami/doctor/mcp（及 help/--version、MCP get_help/whoami/doctor）以外的一切过 requireLogin()，未登录 LOGIN_REQUIRED 退出码 3。
每个命令非交互、支持 --json，返回 { ok, status, data, error, warnings }；失败必须带可执行的 error.fix。退出码 0 ok/warn、1 业务、2 用法、3 环境、4 校验未通过。
依赖向下：core ← 领域模块 ← commands ← mcp；MCP 只经命令注册表调用。
桌面端在线（~/.iterx/bridge/desktop.json + ping）优先桥接，共用项目写锁；否则本地执行或经工作区 IPC 使用 `@iterx/runtime`；都不可用返回 3。
独立运行只需 Node 22：`iterx toolchain ensure` 经开源 `@iterx/builder`（iterb）管理板卡平台、编译器、上传/串口工具与项目锁定库；build/devices/flash/monitor/sim 全部经 iterb，不依赖 arduino-cli 与桌面端。规则来自 `src/generated/cli-core.generated.js`，外部贡献者通过 GitHub Issue 反馈规则缺陷，无需私有桌面仓库。
写项目的桌面能力（成板、三维装配、项目事务、正式验收）不复制进 CLI：`bridge/workspace.mjs` 以网页会话身份调用桌面端（在线时）或 `@iterx/runtime`（UNLICENSED 闭源无窗口宿主）同一份 IPC 处理器。
flash 只烧回执 sha256 匹配的产物；绝不自动购买；Skill 要求 agent 烧录前取得用户明确同意。

开发
测试在仓库根执行（需 Node 22，完全离线）：`npm test` 与 `npm run check:package`。维护者发版前另设 `ITERX_DESKTOP_REPO` 运行 `npm run check:release` 与 `npm run check:contracts`（真编译/仿真 E2E 需 `ITERX_E2E=1`）。
新增命令：写 `src/commands/<name>.mjs`（导出 `command` 与 `run`），在 `src/commands/index.mjs` 登记，补 test 与 README 命令表。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
