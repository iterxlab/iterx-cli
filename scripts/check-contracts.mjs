#!/usr/bin/env node
/**
 * [INPUT]: 桌面端仓（--desktop=<路径> 或 ITERX_DESKTOP_REPO，必须显式给出）的 scripts/export-contracts.mjs。
 * [OUTPUT]: `npm run check:contracts`：以 --check 模式重跑桌面端导出器，核对 src/generated/cli-core.generated.*（规则与仿真翻译）
 *           与 skills/iterx-hardware/references/generated/*.md（技能参考）是否与桌面端 shared 源码一致；过期退出码 1，未给出或给错桌面端仓退出码 2。
 *           --write 改为重新导出（等同在桌面端仓手动运行导出命令）。
 * [POS]: scripts 的开发期合同核对；CLI 不手写规则，生成物只来自桌面端导出器。不随包发布，CLI 运行时不读桌面端仓。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPORTER = 'scripts/export-contracts.mjs';

/** @returns {{ repo: string|null, error: string|null, exit: number }} */
export function desktopRepo(argv = process.argv.slice(2), env = process.env) {
  const flag = argv.find((a) => a.startsWith('--desktop='))?.slice('--desktop='.length);
  const [source, dir] = flag ? ['--desktop', flag] : env.ITERX_DESKTOP_REPO ? ['ITERX_DESKTOP_REPO', env.ITERX_DESKTOP_REPO] : [null, null];
  if (!dir) return { repo: null, exit: 2, error: `desktop repo not given. Fix: pass --desktop=<iterxAI checkout> or set ITERX_DESKTOP_REPO=<iterxAI checkout> (the repo root that contains ${EXPORTER})` };
  if (!existsSync(path.join(dir, EXPORTER))) return { repo: null, exit: 2, error: `${source}=${dir} has no ${EXPORTER}. Fix: point ${source} at the iterxAI repo root (with dependencies installed: pnpm install)` };
  return { repo: path.resolve(dir), exit: 0, error: null };
}

/** 导出器参数：cli-core 合同 + CLI 技能参考，目标都是本仓。 */
export function exporterArgs(write) {
  return [
    EXPORTER,
    '--contracts=cli-core',
    `--out=${path.join(ROOT, 'src/generated')}`,
    `--guidance-out=${path.join(ROOT, 'skills/iterx-hardware/references/generated')}`,
    ...(write ? [] : ['--check']),
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const found = desktopRepo();
  if (found.error) {
    process.stderr.write(`check-contracts: ${found.error}\n`);
    process.exit(found.exit);
  }
  const write = process.argv.includes('--write');
  const run = spawnSync(process.execPath, exporterArgs(write), { cwd: found.repo, stdio: 'inherit' });
  if (run.status !== 0) {
    if (!write) process.stderr.write(`check-contracts: generated files are stale against ${found.repo}. Fix: npm run check:contracts -- --write (or run the exporter in the desktop repo), then commit src/generated and skills/iterx-hardware/references/generated\n`);
    process.exit(run.status ?? 1);
  }
}
