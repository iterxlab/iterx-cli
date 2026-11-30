# scripts/
> L2 | 父级: ../CLAUDE.md

成员清单
check-contracts.mjs: `npm run check:contracts` 开发期合同核对（需 ITERX_DESKTOP_REPO，重跑导出器校验 `src/generated/` 与 `skills/iterx-hardware/references/generated/`）。
check-package.mjs: `npm run check:package`（离线零私有仓检查打包白名单、`create-iterx` 依赖与 LEGAL 文件、`@iterx/builder` 来源为 `github:iterxlab/iter-builder#(main|dev)` 或已发布 semver、公开内容闸门）与 `--release`（`ITERB_RELEASE_GATE` 比对桌面端 `apps/desktop/package.json` 同一精确来源/版本且无补丁）。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
