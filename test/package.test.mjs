/**
 * [INPUT]: 读取 CLI、DSH 插件和 create-iterx 的发布清单与 npm 打包结果。
 * [OUTPUT]: 验证运行文件完整性、发布约束和许可证。
 * [POS]: test 的离线打包回归，防止发布后缺少插件配置。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { isAllowedBuilderSpec, isExactReleaseBuilderSpec, iterbReleaseGates } from '../scripts/check-package.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const npm = (args, cwd) => execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' }); // Node 拒绝不经 shell 启动 .cmd
const packFiles = (cwd) => JSON.parse(npm(['pack', '--dry-run', '--json', '--ignore-scripts'], cwd))[0].files.map((f) => f.path);

test('@iterx/cli tarball contains runtime files only', () => {
  const files = packFiles(root);
  for (const f of ['package.json', 'README.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'bin/iterx.mjs', 'src/cli.mjs', 'src/commands/index.mjs',
    'plugins/dsh-plugin-iterx/package.json', 'plugins/dsh-plugin-iterx/cordis.patch.yml',
    'templates/boards.json', 'templates/_harness/AGENTS.md', 'skills/iterx-hardware/SKILL.md', 'templates/blink/generated/arduino-uno/main.ino']) {
    assert.ok(files.includes(f), `tarball missing ${f}`);
  }
  for (const f of files) {
    assert.doesNotMatch(f, /^(test|docs|scripts|create-iterx|node_modules)\//, `unexpected ${f}`);
    assert.doesNotMatch(f, /^templates\/_desktop\//, `dev-only generator shipped: ${f}`);
    assert.doesNotMatch(f, /^SPEC\.md$/, `internal spec should not be shipped: ${f}`);
    assert.doesNotMatch(f, /^src\/.*\.d\.ts$/, `type declarations should not be shipped: ${f}`);
    assert.doesNotMatch(f, /^src\/.*\/CLAUDE\.md$/, `internal GEB docs should not be shipped: ${f}`);
    assert.doesNotMatch(f, /(^|\/)(fixtures|\.DS_Store)|\.log$|\.tgz$/, `unexpected ${f}`);
  }
});

/** 运行打包或发布检查：返回 {status, problems[]}（problems 为 stderr 中的条目）。 */
function checkPackage(env, extraArgs = []) {
  try {
    return { status: 0, out: execFileSync(process.execPath, [join(root, 'scripts/check-package.mjs'), ...extraArgs], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }), problems: [] };
  } catch (e) {
    return { status: e.status, out: e.stdout, problems: String(e.stderr).split('\n').filter((l) => l.startsWith('  - ')).map((l) => l.slice(4)) };
  }
}

test('package check passes offline without ITERX_DESKTOP_REPO (external contributor PR gate)', () => {
  const { ITERX_DESKTOP_REPO: _desktop, ...env } = process.env;
  const r = checkPackage(env);
  assert.equal(r.status, 0, r.problems.join('\n') || r.out);
});

test('release check (--release) requires ITERX_DESKTOP_REPO for iterb lock comparison', () => {
  const { ITERX_DESKTOP_REPO: _desktop, ...env } = process.env;
  const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const exact = isExactReleaseBuilderSpec(dependencies['@iterx/builder']);
  const r = checkPackage(env, ['--release']);
  // --release 不给 ITERX_DESKTOP_REPO 时发布闸门必须拦下发布（无法核对桌面端版本），且除此之外没有别的问题。
  assert.equal(r.status, 1, r.out);
  assert.ok(r.problems.length > 0);
  for (const p of r.problems) assert.match(p, /^ITERB_RELEASE_GATE: /, p);
  assert.equal(r.problems.some((p) => /not an exact pinned source/.test(p)), !exact);
  assert.ok(r.problems.some((p) => /set ITERX_DESKTOP_REPO/.test(p)), 'release check must require the desktop repo for the version comparison');
});

test('iterb package & release gates allow github:iterxlab/iter-builder#(main|dev) or semver and catch mismatches', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');

  for (const ok of ['github:iterxlab/iter-builder#main', 'github:iterxlab/iter-builder#dev', '0.2.5', '^0.2.5']) {
    assert.equal(isAllowedBuilderSpec(ok), true, `expected allowed: ${ok}`);
  }
  for (const bad of ['file:../iter-builder', 'github:other/iter-builder#dev', 'github:iterxlab/iter-builder#feature', 'github:iterxlab/iter-builder', 'git+https://github.com/iterxlab/iter-builder.git#dev', '*', '']) {
    assert.equal(isAllowedBuilderSpec(bad), false, `expected rejected: ${bad}`);
    assert.equal(isExactReleaseBuilderSpec(bad), false, `expected release rejected: ${bad}`);
  }
  assert.equal(isExactReleaseBuilderSpec('^0.2.5'), false, 'caret semver is rejected by release gate');
  assert.equal(isExactReleaseBuilderSpec('github:iterxlab/iter-builder#dev'), true);
  assert.equal(isExactReleaseBuilderSpec('github:iterxlab/iter-builder#main'), true);

  const dir = mkdtempSync(join(tmpdir(), 'iterx-desktop-'));
  try {
    mkdirSync(join(dir, 'apps/desktop'), { recursive: true });
    writeFileSync(join(dir, 'apps/desktop/package.json'), JSON.stringify({ dependencies: { '@iterx/builder': 'github:iterxlab/iter-builder#dev' } }));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({}));
    assert.deepEqual(iterbReleaseGates({ dependencies: { '@iterx/builder': 'github:iterxlab/iter-builder#dev' } }, { ITERX_DESKTOP_REPO: dir }), []);

    const branchMismatch = iterbReleaseGates({ dependencies: { '@iterx/builder': 'github:iterxlab/iter-builder#main' } }, { ITERX_DESKTOP_REPO: dir });
    assert.equal(branchMismatch.length, 1);
    assert.match(branchMismatch[0], /^ITERB_RELEASE_GATE: desktop locks @iterx\/builder "github:iterxlab\/iter-builder#dev" but the CLI locks "github:iterxlab\/iter-builder#main"/);

    writeFileSync(join(dir, 'apps/desktop/package.json'), JSON.stringify({ dependencies: { '@iterx/builder': 'github:iterxlab/iter-builder#main' } }));
    assert.deepEqual(iterbReleaseGates({ dependencies: { '@iterx/builder': 'github:iterxlab/iter-builder#main' } }, { ITERX_DESKTOP_REPO: dir }), []);

    const fileRejected = iterbReleaseGates({ dependencies: { '@iterx/builder': 'file:../iter-builder' } }, { ITERX_DESKTOP_REPO: dir });
    assert.ok(fileRejected.some((g) => /not an exact pinned source/.test(g)), fileRejected.join('\n'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('iterb release gate compares the desktop lock and rejects a patched desktop iterb it cannot inspect', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'iterx-desktop-'));
  try {
    mkdirSync(join(dir, 'apps/desktop'), { recursive: true });
    writeFileSync(join(dir, 'apps/desktop/package.json'), JSON.stringify({ dependencies: { '@iterx/builder': '0.2.0' } }));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ pnpm: { patchedDependencies: { '@iterx/builder@0.2.0': 'patches/x.patch' } } }));
    const r = checkPackage({ ...process.env, ITERX_DESKTOP_REPO: dir }, ['--release']);
    assert.equal(r.status, 1);
    assert.ok(r.problems.some((p) => /desktop locks @iterx\/builder "0.2.0" but the CLI locks/.test(p)), r.problems.join('\n'));
    assert.ok(r.problems.some((p) => /desktop patches @iterx\/builder@0.2.0 and the patched engine cannot be inspected/.test(p)), r.problems.join('\n'));
    for (const p of r.problems) assert.match(p, /^ITERB_RELEASE_GATE: /, p);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('iterb release gate lets a patched desktop through only when the CLI degrades what the patch adds', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'iterx-desktop-'));
  const engine = join(dir, 'apps/desktop/node_modules/@iterx/builder');
  const spec = 'github:iterxlab/iter-builder#main';
  const published = await (await import('@iterx/builder')).simDevices();
  const gates = (catalog) => {
    writeFileSync(join(engine, 'src/index.mjs'), `export const simDevices = () => ${JSON.stringify(catalog)};\n`);
    // 每次换一个引擎内容都在子进程里加载，不受本进程模块缓存影响
    return iterbReleaseGates({ dependencies: { '@iterx/builder': spec } }, { ...process.env, ITERX_DESKTOP_REPO: dir });
  };
  try {
    mkdirSync(join(engine, 'src'), { recursive: true });
    mkdirSync(join(dir, 'patches'), { recursive: true });
    writeFileSync(join(dir, 'apps/desktop/package.json'), JSON.stringify({ dependencies: { '@iterx/builder': spec } }));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ pnpm: { patchedDependencies: { '@iterx/builder@0.3.0': 'patches/x.patch' } } }));
    writeFileSync(join(dir, 'patches/x.patch'), 'diff --git a/src/new.mjs b/src/new.mjs\nnew file mode 100644\n');

    assert.match(gates(published)[0], /cannot be inspected/); // 补丁新增的文件没装上
    writeFileSync(join(engine, 'src/new.mjs'), '');

    // 补丁多出整种器件：命令行按目录摘得掉，放行
    const extra = { type: 'only-patched', pins: ['a'], optionalPins: [], params: {} };
    assert.deepEqual(gates([...published, extra]), []);

    // 公开版认得这个参数、不认得这个取值，且目录没把它写成清单：命令行摘不掉，拦下
    const servo = published.find((d) => d.type === 'servo');
    const widened = { ...servo, params: { ...servo.params, range: { default: 180, hint: 'wide | narrow' } } };
    const blocked = gates([widened]);
    assert.equal(blocked.length, 1);
    assert.match(blocked[0], /only the patched one accepts: servo range=wide, servo range=narrow/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no git-install lifecycle scripts', () => {
  // npm runs these for git dependencies; with them `npm install -g github:iterxlab/iterx-cli` installs an empty package.
  const { scripts = {} } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const s of ['prepare', 'prepack', 'preinstall', 'install', 'postinstall', 'build']) assert.ok(!scripts[s], `package.json must not define "${s}"`);
});

test('create-iterx tarball ships only its entry and Apache-2.0 legal files', () => {
  const files = packFiles(join(root, 'create-iterx')).sort();
  assert.deepEqual(files, ['LICENSE', 'NOTICE', 'README.md', 'index.mjs', 'package.json']);
});
