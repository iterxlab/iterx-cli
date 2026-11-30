#!/usr/bin/env node
/**
 * [INPUT]: 依赖 @iterx/cli 的 bin/iterx.mjs（无 exports 限制，可按路径导入）。
 * [OUTPUT]: 裸名别名包的 `iterx` 可执行入口（无导出）。
 * [POS]: aliases 的通用垫片，被 iterx-cli / iterxai / iterxai-cli 共用；argv、代理重启、退出码全部由真入口处理。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import '@iterx/cli/bin/iterx.mjs';
