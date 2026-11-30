/**
 * [INPUT]: 桌面端仓（ITERX_DESKTOP_REPO）的 electron simulation-runtime/runtime-project.ts（loadBoardNetlist：fs 读取 + ProjectCatalogReader）、
 *          iterb-project.ts（readFunctionalConstraints：会话读仿真网络的同一函数）与 shared simulation/iterb 的 prepareIterbProjectRun
 *          （运行服务开会话的唯一入口），用桌面端自己装的 esbuild 即时打包（platform node）。
 * [OUTPUT]: loadDesktopTranslation(repo) → { loadBoardNetlist(projectPath), readFunctionalConstraints(projectPath), prepareIterbProjectRun(input) }：桌面运行服务的同一段代码。
 * [POS]: test/helpers 的跨仓对照：CLI 的运行网表组装与一次运行输入（cli-core 生成包 + CLI 注入的读取器）必须与桌面主进程逐字节相同。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createRequire } from 'node:module';
import path from 'node:path';

export async function loadDesktopTranslation(repo) {
  const require = createRequire(path.join(repo, 'apps/desktop/package.json'));
  const { build } = require(require.resolve('esbuild', { paths: [path.dirname(require.resolve('vite'))] }));
  const runtimeDir = path.join(repo, 'apps/desktop/electron/services/simulation-runtime');
  const built = await build({
    absWorkingDir: repo,
    stdin: {
      contents: "export { loadBoardNetlist } from './runtime-project.ts';\nexport { readFunctionalConstraints } from './iterb-project.ts';\nexport { prepareIterbProjectRun } from '../../../../../packages/shared/src/simulation/iterb/index.ts';\n",
      resolveDir: runtimeDir,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
    external: ['electron', 'electron-log', 'electron-log/*'],
  });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
}
