#!/usr/bin/env node
/**
 * [INPUT]: 依赖 Node child_process/fs/path 与 test/ 下全部 *.test.mjs 文件。
 * [OUTPUT]: 跨平台递归发现并执行 test/（含嵌套子目录）下所有 *.test.mjs 测试，防止单层 glob 遗漏新测试。
 * [POS]: scripts 的统一测试入口，被 package.json 的 test 与 prepublishOnly 调用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const testRoot = join(repoRoot, 'test');

export function discoverCliTests(rootDir = testRoot, baseDir = repoRoot) {
  const discovered = [];
  function walk(dir) {
    if (!existsSync(dir)) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, 'en-US'),
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.test\.mjs$/.test(entry.name)) {
        discovered.push(relative(baseDir, full).replaceAll('\\', '/'));
      }
    }
  }
  walk(rootDir);
  return discovered;
}

function main() {
  const rawArgs = process.argv.slice(2);
  let listOnly = false;
  const targets = [];
  const passthrough = [];
  for (const arg of rawArgs) {
    if (arg === '--list') listOnly = true;
    else if (arg.startsWith('--')) passthrough.push(arg);
    else targets.push(arg);
  }
  const files = targets.length > 0 ? targets : discoverCliTests();
  if (listOnly) {
    console.log(files.join('\n'));
    return;
  }
  const res = spawnSync(process.execPath, ['--test', ...passthrough, ...files], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  if (res.error) throw res.error;
  process.exit(res.status ?? 1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
