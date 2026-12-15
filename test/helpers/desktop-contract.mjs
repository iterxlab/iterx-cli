/**
 * [INPUT]: 桌面端仓（ITERX_DESKTOP_REPO）的 packages/shared/src/ipc/iterx-cli-bridge-contract.ts、ai-control.ts、project-tool-mutation.ts、
 *          board-generation.ts、board-space-planning.ts、product-cad.ts、product-assembly/* 与 project-lock/protocol.ts，用桌面端自己装的 esbuild 即时打包（platform node）。
 * [OUTPUT]: loadDesktopContract(repo) → 桥接与 IPC 的真实 zod Schema 与常量（project.mutate / flash / sim.scenario / ui.control 请求、
 *           project:apply-tool-mutation 请求与回执、board:generate / board:plan-space 请求、product-assembly:* / product-cad:prepare-source 请求、
 *           project:verify 请求/回执/进度/取消、验收报告合同与唯一判定 verificationDecision、ping 能力表、项目写锁协议）；repo 不含合同源码时返回 null。
 * [POS]: test/helpers 的跨仓合同对照：CLI 发出的每个请求体都拿桌面端同一份 Schema 校验，合同漂移即测试失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const CONTRACT_FILE = 'packages/shared/src/ipc/iterx-cli-bridge-contract.ts';

export async function loadDesktopContract(repo) {
  if (!repo || !existsSync(path.join(repo, CONTRACT_FILE))) return null;
  const require = createRequire(path.join(repo, 'apps/desktop/package.json'));
  const { build } = require(require.resolve('esbuild', { paths: [path.dirname(require.resolve('vite'))] }));
  const ipc = path.join(repo, 'packages/shared/src/ipc');
  const built = await build({
    absWorkingDir: repo,
    stdin: {
      contents: [
        "export * from './iterx-cli-bridge-contract.ts';",
        existsSync(path.join(ipc, 'ai-control.ts')) ? "export * as ui from './ai-control.ts';" : 'export const ui = null;',
        "export { ProjectApplyToolMutationReqSchema, ProjectApplyToolMutationResSchema } from './project-tool-mutation.ts';",
        "export { BoardGenerateReqSchema } from './board-generation.ts';",
        "export { BoardSpacePlanReqSchema } from './board-space-planning.ts';",
        "export { ITERX_CLI_BRIDGE_TOOL_NAMES } from './iterx-cli-bridge.ts';",
        existsSync(path.join(repo, 'packages/shared/src/project-lock/protocol.ts')) ? "export * as projectLock from '../project-lock/protocol.ts';" : 'export const projectLock = null;',
        existsSync(path.join(ipc, 'project-verify.ts')) ? "export { ProjectVerifyReqSchema, ProjectVerifyResSchema, ProjectVerifyProgressEventSchema, ProjectCancelVerifyReqSchema } from './project-verify.ts';" : 'export const ProjectVerifyReqSchema = null;',
        existsSync(path.join(repo, 'packages/shared/src/project-verification/report.ts')) ? "export { verificationDecision, ProjectVerificationRunSchema, ProjectVerificationReportSchema } from '../project-verification/report.ts';" : 'export const verificationDecision = null;',
        existsSync(path.join(ipc, 'product-cad.ts')) ? "export { ProductCadPrepareSourceReqSchema } from './product-cad.ts';" : 'export const ProductCadPrepareSourceReqSchema = null;',
        existsSync(path.join(repo, 'packages/shared/src/product-assembly/schema.ts')) ? "export { ProductAssemblyReadReqSchema, ProductAssemblyInspectReqSchema, ProductAssemblyGenerateReqSchema } from '../product-assembly/schema.ts';" : 'export const ProductAssemblyGenerateReqSchema = null;',
        existsSync(path.join(repo, 'packages/shared/src/product-assembly/assembly-simulator.ts')) ? "export { ProductAssemblySimulateReqSchema } from '../product-assembly/assembly-simulator.ts';" : 'export const ProductAssemblySimulateReqSchema = null;',
      ].join('\n'),
      resolveDir: ipc,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
}

/** zod safeParse → 可读的问题列表（断言消息用）。 */
export function issues(schema, value) {
  const r = schema.safeParse(value);
  return r.success ? null : r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}
