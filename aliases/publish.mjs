#!/usr/bin/env node
/**
 * [INPUT]: 依赖根 package.json 的 version/license/author/bugs/repository 与根 LICENSE/NOTICE（Apache-2.0 §4(a)/(d) 要求随包附许可原文与署名），本目录的垫片与 README，npm CLI。
 * [OUTPUT]: `node aliases/publish.mjs` 逐个发布裸名别名包；`--pack <dir>` 只打 tarball 供本地安装验证。
 * [POS]: aliases 的唯一构建/发布脚本，别名名单的唯一真相源；不随 @iterx/cli 发布。
 *        别名依赖 @iterx/cli@>=当前版本，装到的永远是最新 CLI，平时不需要随 CLI 重发。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/* ------------------------------------------------------------------ *
 * 别名名单：npm 把去掉 - . _ 后相同的名字视为同名，
 * 所以 iterx-cli 同时挡住 iterxcli，以此类推。
 * 裸名 iterx 不在名单：npm 以「与 inert、xterm 过于相似」永久拒绝（2026-10-24 PUT 403）。
 * ------------------------------------------------------------------ */
const ALIASES = {
  'iterx-cli': 'iterx.mjs',
  'iterxai': 'iterx.mjs',
  'iterxai-cli': 'iterx.mjs',
  'iterx-mcp': 'iterx-mcp.mjs',
};

const here = dirname(fileURLToPath(import.meta.url));
const root = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));

function manifest(name, shim) {
  const bin = shim === 'iterx.mjs' ? 'iterx' : name;
  return {
    name,
    version: root.version,
    description: `Alias of @iterx/cli — the IterxAI hardware CLI for AI agents. Installs @iterx/cli and provides the \`${bin}\` command.`,
    keywords: ['iterx', 'iterxai', 'iterx-cli', 'cli', 'mcp', 'arduino', 'esp32', 'hardware', 'agent'],
    homepage: root.homepage,
    repository: { ...root.repository, directory: 'aliases' },
    bugs: root.bugs,
    license: root.license,
    author: root.author,
    type: 'module',
    bin: { [bin]: shim },
    files: [shim, 'README.md', 'LICENSE', 'NOTICE'],
    engines: root.engines,
    dependencies: { '@iterx/cli': `>=${root.version}` },
    publishConfig: { access: 'public' },
  };
}

function stage(name, shim) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest(name, shim), null, 2) + '\n');
  for (const f of [shim, 'README.md']) copyFileSync(join(here, f), join(dir, f));
  copyFileSync(join(here, '..', 'LICENSE'), join(dir, 'LICENSE'));
  copyFileSync(join(here, '..', 'NOTICE'), join(dir, 'NOTICE'));
  return dir;
}

const npm = (args, cwd) => spawnSync('npm', args, { cwd, stdio: 'inherit' }).status;
const published = (name) =>
  spawnSync('npm', ['view', `${name}@${root.version}`, 'version', '--prefer-online'], { encoding: 'utf8' }).stdout.trim() === root.version;

const packDir = process.argv[2] === '--pack' ? resolve(process.argv[3] ?? '.') : null;
if (packDir) mkdirSync(packDir, { recursive: true });

let failed = 0;
for (const [name, shim] of Object.entries(ALIASES)) {
  if (!packDir && published(name)) { console.log(`= ${name}@${root.version} 已发布，跳过`); continue; }
  const status = packDir ? npm(['pack', '--pack-destination', packDir], stage(name, shim)) : npm(['publish'], stage(name, shim));
  console.log(`${status === 0 ? '✓' : '✗'} ${name}@${root.version}`);
  if (status !== 0) failed++;
}
process.exitCode = failed ? 1 : 0;
