/**
 * [INPUT]: 无依赖（纯常量与字符串函数）。
 * [OUTPUT]: 对外提供 STAGES（CLI 可发出的 --stage 取值）、toWebHostStage(stage)（CLI 取值 → 桌面端 WEB_HOST_STAGES 键）、
 *           normalizeStageUrl(url)（旧宿主返回的 #/stage/sim → 真实路由 #/stage/connection）。
 * [POS]: bridge 的阶段名唯一来源：preview 命令与运行时 runtimeProjectUrl 共用，不再各写一份 sim/connection 对照；
 *        与桌面端 apps/desktop/electron/web-host/index.ts 的 WEB_HOST_STAGES 及 src/app/router.tsx 的路由由 test/preview-routes.test.mjs 对照（ITERX_DESKTOP_REPO）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

/** `iterx preview --stage` 的全部取值；connection 是 sim 的别名（同一个接线与仿真页，路由 /stage/connection）。 */
export const STAGES = ['need', 'select', 'code', 'sim', 'connection', 'board', 'structure', 'make', 'parts'];

/** 桌面端与运行时 WEB_HOST_STAGES 的接线/仿真阶段键名为 sim；向宿主请求时把 connection 归一为 sim。 */
export const toWebHostStage = (stage) => (stage === 'connection' ? 'sim' : stage);

/** 兼容仍返回 #/stage/sim 的旧宿主或桥接：前端真实接线与仿真工作台路由固定为 #/stage/connection。 */
export const normalizeStageUrl = (url) => (typeof url === 'string' ? url.replace(/#\/stage\/sim(?=[/?&#]|$)/, '#/stage/connection') : url);
