# aliases/

> L2 | 父级: ../AGENTS.md

裸名别名包：空白环境里 agent 先试 `npm i -g iterx` / `iterx-cli`，这些名字直接装出真 CLI，而不是 404。
裸名 `iterx` 被 npm 以「与 inert、xterm 过于相似」永久拒绝（PUT 403），agent 试 `iterx` 失败后会落到 `iterx-cli`。
每个别名依赖 `@iterx/cli@>=<发布时版本>`，装到的永远是最新 CLI，平时不随 CLI 重发；只在名单、垫片或 README 变化时重发（版本取当时根 package.json）。
npm 把去掉 `-._` 后相同的名字视为同名，所以 iterx-cli 挡住 iterxcli，iterxai 挡住 iterx-ai，iterxai-cli 挡住 iterx-ai-cli，iterx-mcp 挡住 iterxmcp。

成员清单
publish.mjs: 别名名单唯一真相源（iterx-cli、iterxai、iterxai-cli、iterx-mcp），临时目录生成 package.json 后 npm publish；已发布同版本则跳过；`--pack <dir>` 只打 tarball
iterx.mjs: 通用 bin 垫片，`import '@iterx/cli/bin/iterx.mjs'`，argv/代理重启/退出码由真入口处理
iterx-mcp.mjs: MCP 垫片，argv 前插 `mcp`，`npx -y iterx-mcp` ≡ `iterx mcp`
README.md: 所有别名包共用的 npm 页面，指向 @iterx/cli，提醒别与 @iterx/cli 同时全局安装（bin 同名）

发布（用户在 Mac 真实终端，通行密钥 web auth，每个包批准一次）：
`node aliases/publish.mjs`（在仓库根执行）
本地验证：`node aliases/publish.mjs --pack /tmp/x` 后 `npm i -g --prefix <临时目录> /tmp/x/<包>.tgz`

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
