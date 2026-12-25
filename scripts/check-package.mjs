#!/usr/bin/env node
/**
 * [INPUT]: 依赖根 package.json、create-iterx/package.json、server.json、LICENSE、NOTICE、skills/ 与 templates/；`--release` 时读取 ITERX_DESKTOP_REPO。
 * [OUTPUT]: 对外提供 shippedFiles、publicContentProblems、isAllowedBuilderSpec、isExactReleaseBuilderSpec、iterbReleaseGates，以及 `npm run check:package` / `check:release` 校验入口。
 * [POS]: scripts 的打包与发布门禁：
 *   - 默认（`npm run check:package`，面向所有外部贡献者与 CI）：无需私有桌面仓库，核对运行时文件齐全、create-iterx 依赖与 LICENSE/NOTICE 一致、
 *     @iterx/builder 为 github:iterxlab/iter-builder#(main|dev) 或已发布 npm semver（拒绝 file:/其他仓库/任意 git ref）、以及公开内容闸门（随包文件不含本机绝对路径与大模型服务端点）。
 *   - `--release`（`npm run check:release` / `prepublishOnly`，面向维护者发版）：额外执行 iterbReleaseGates，
 *     允许 github:iterxlab/iter-builder#(main|dev) 或精确 semver，并比对 ITERX_DESKTOP_REPO 中桌面端锁定的 @iterx/builder 同一来源/版本；
 *     桌面端带本地补丁时，命令行必须对公开版引擎仿不了的部分如实降级（见 patchDependencyProblem），否则拦下。
 * 刻意不挂在 prepack/prepare 上：npm 对带这些脚本的 git 依赖会先在克隆里 npm install，
 * 而 `npm install -g github:...` 在 npm 10 下因此装出空目录。
 * 打包内容白名单本身由 package.json "files" 决定，test/package.test.mjs 用 `npm pack --dry-run --json` 复核。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const GITHUB_BUILDER_RE = /^github:iterxlab\/iter-builder#(main|dev)$/;
const NPM_SEMVER_BUILDER_RE = /^\^?\d+\.\d+\.\d+$/;
const EXACT_NPM_SEMVER_BUILDER_RE = /^\d+\.\d+\.\d+$/;

/** 允许的 @iterx/builder 依赖格式：iterxlab/iter-builder 的 main/dev 分支，或已发布 npm semver。 */
export function isAllowedBuilderSpec(spec) {
  return typeof spec === 'string' && (GITHUB_BUILDER_RE.test(spec) || NPM_SEMVER_BUILDER_RE.test(spec));
}

/** `--release` 发布闸门允许的精确锁定格式：iterxlab/iter-builder#(main|dev) 或精确 npm semver（不允许 ^）。 */
export function isExactReleaseBuilderSpec(spec) {
  return typeof spec === 'string' && (GITHUB_BUILDER_RE.test(spec) || EXACT_NPM_SEMVER_BUILDER_RE.test(spec));
}

function runChecks(argv = process.argv.slice(2), env = process.env) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const problems = [];
  const need = (p, why) => { if (!existsSync(join(root, p))) problems.push(`missing ${p} (${why})`); };

  for (const [name, rel] of Object.entries(pkg.bin ?? {})) {
    need(rel, `bin ${name}`);
    if (existsSync(join(root, rel)) && !readFileSync(join(root, rel), 'utf8').startsWith('#!/usr/bin/env node')) {
      problems.push(`${rel} lacks "#!/usr/bin/env node"`);
    }
  }
  for (const entry of pkg.files ?? []) if (!entry.startsWith('!')) need(entry, 'package.json "files"');
  need('src/cli.mjs', 'CLI entry');
  need('src/commands/index.mjs', 'command registry');
  need('src/parts/cloud.mjs', 'signed cloud catalog transport');
  need('src/generated/cli-core.generated.js', 'shared cli-core rules (catalog client, registry, dependency gate, iterb translation)');
  need('templates/boards.json', 'board table');
  for (const f of ['AGENTS.md', 'CLAUDE.md', 'trae-rule.md', 'workbuddy-rule.md']) need(`templates/_harness/${f}`, 'harness template');
  need('skills/iterx-hardware/SKILL.md', 'agent skill');

  const skill = existsSync(join(root, 'skills/iterx-hardware/SKILL.md')) ? readFileSync(join(root, 'skills/iterx-hardware/SKILL.md'), 'utf8').replace(/\r\n/g, '\n') : '';
  if (!/^---\nname: iterx-hardware\ndescription: .{20,}\n/m.test(skill)) problems.push('skills/iterx-hardware/SKILL.md frontmatter must start with name + description');
  for (const ref of skill.matchAll(/`(references\/[\w/-]+\.md)`/g)) need(`skills/iterx-hardware/${ref[1]}`, 'SKILL.md reference');

  // 每个 recipe 必须带预生成固件（scaffold 运行时读取 generated/<boardId>/，而 generate.mts 不随包发布）。
  for (const recipe of readdirSync(join(root, 'templates')).filter((d) => !d.startsWith('_') && statSync(join(root, 'templates', d)).isDirectory())) {
    need(`templates/${recipe}/recipe.json`, `recipe ${recipe}`);
    need(`templates/${recipe}/generated`, `recipe ${recipe} pre-generated firmware`);
  }

  // create-iterx 只委托给 @iterx/cli：依赖范围盖不住当前版本，`npm create iterx` 就会装到旧 CLI。
  // 0.x 下 ^0.a.b 只匹配 0.a.x，所以这里按 caret 语义复核，而不是靠发版时记得改。
  const createPkg = JSON.parse(readFileSync(join(root, 'create-iterx/package.json'), 'utf8'));
  const range = createPkg.dependencies?.[pkg.name] ?? '';
  if (!caretCovers(range, pkg.version)) problems.push(`create-iterx depends on ${pkg.name}@"${range}", which excludes ${pkg.version} (set "^${pkg.version}")`);

  // MCP 官方 registry 按 server.json 的 name 回查 npm 包的 mcpName，版本号也必须指向本次发布。
  const server = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8'));
  if (pkg.mcpName !== server.name) problems.push(`package.json mcpName "${pkg.mcpName}" must equal server.json name "${server.name}"`);
  for (const v of [server.version, ...server.packages.map((p) => p.version)]) {
    if (v !== pkg.version) problems.push(`server.json version ${v} must equal ${pkg.version}`);
  }

  // create-iterx 单独发布，Apache-2.0 §4(a)/(d) 要求随包附许可原文与 NOTICE：均须与根目录逐字节相同。
  const sameLicense = existsSync(join(root, 'create-iterx/LICENSE')) && readFileSync(join(root, 'create-iterx/LICENSE'), 'utf8') === readFileSync(join(root, 'LICENSE'), 'utf8');
  if (!sameLicense) problems.push('create-iterx/LICENSE must be a copy of the root LICENSE (cp LICENSE create-iterx/LICENSE)');
  const sameNotice = existsSync(join(root, 'create-iterx/NOTICE')) && readFileSync(join(root, 'create-iterx/NOTICE'), 'utf8') === readFileSync(join(root, 'NOTICE'), 'utf8');
  if (!sameNotice) problems.push('create-iterx/NOTICE must be a copy of the root NOTICE (cp NOTICE create-iterx/NOTICE)');

  // 所有构建/PR 都必须校验 @iterx/builder 是受控 GitHub 分支（#main/#dev）或已发布 npm semver，拒绝 file:/其他仓库/任意 git ref。
  const builderSpec = pkg.dependencies?.['@iterx/builder'] ?? '';
  if (!isAllowedBuilderSpec(builderSpec)) {
    problems.push(`@iterx/builder dependency "${builderSpec}" must be github:iterxlab/iter-builder#main, github:iterxlab/iter-builder#dev, or a published npm semver version (e.g. "0.2.5" or "^0.2.5")`);
  }

  problems.push(...publicContentProblems(shippedFiles(pkg)));
  if (argv.includes('--release')) {
    problems.push(...iterbReleaseGates(pkg, env));
  }

  if (problems.length) {
    process.stderr.write(`check-package: ${problems.length} problem(s)\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-package: ${pkg.name}@${pkg.version} ok\n`);
}

/** caret 范围 ^M.m.p 是否包含 version（仅正式版号）：首个非零位锁定，其余不得低于下限。 */
function caretCovers(range, version) {
  const lo = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range)?.slice(1).map(Number);
  const v = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);
  if (!lo || !v) return false;
  const lock = lo[0] > 0 ? 1 : lo[1] > 0 ? 2 : 3;
  for (let i = 0; i < lock; i++) if (v[i] !== lo[i]) return false;
  return v[0] * 1e12 + v[1] * 1e6 + v[2] >= lo[0] * 1e12 + lo[1] * 1e6 + lo[2];
}

/* ------------------------------------------------------------------ *
 * 公开内容闸门：npm 包对所有人可读。
 *   - 不带维护者本机绝对路径；
 *   - 不带大模型服务端点：iterx 自身不调用 LLM，
 *     cli-core 生成包若卷入外部模型服务商目录，这里拦下。
 * ------------------------------------------------------------------ */
function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}

/** package.json "files" 白名单展开成文件列表（支持目录、文件与 "!目录/glob" 排除），另加 npm 总会带上的 README/LICENSE。 */
export function shippedFiles(pkgJson) {
  const entries = pkgJson.files ?? [];
  const excluded = entries.filter((e) => e.startsWith('!')).map((e) => e.slice(1));
  const excludeMatchers = excluded.map((x) => (x.includes('*') ? globToRegExp(x) : null));
  const walk = (rel) => (statSync(join(root, rel)).isDirectory() ? readdirSync(join(root, rel)).flatMap((n) => walk(`${rel}/${n}`)) : [rel]);
  const files = entries.filter((e) => !e.startsWith('!') && existsSync(join(root, e))).flatMap(walk);
  return ['README.md', 'LICENSE', ...files].filter((f) => !excluded.some((x, i) => (
    excludeMatchers[i] ? excludeMatchers[i].test(f) : f === x || f.startsWith(`${x}/`)
  )));
}

/** 返回每个违规文件的一条问题，附命中的原文片段，便于定位。 */
export function publicContentProblems(files) {
  const rules = [
    [/\/Users\/[\w.-]+\/|\/home\/[a-z][\w-]*\/|[A-Z]:[\\/]Users[\\/]/, 'a maintainer-machine absolute path'],
    [/chat\/completions|api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com/, 'an LLM service endpoint (iterx never calls an LLM)'],
  ];
  return files.flatMap((file) => {
    const text = readFileSync(join(root, file), 'utf8');
    return rules.flatMap(([re, what]) => (re.test(text) ? [`${file} contains ${what}: "${re.exec(text)[0]}"`] : []));
  });
}

/**
 * 桌面端给 iterb 打了补丁时，命令行的用户装到的仍是不带补丁的公开版。能发的条件：命令行对公开版仿不了的部分如实降级。
 * 两项实测：`sim run` 整条链上的降级回归通过；桌面端装好的补丁版引擎比公开版多出的器件、参数、取值、引脚全部摘得掉。
 * 拿不到补丁版引擎（没装依赖、装的不是打过补丁的那份）就无从核对，照样拦。返回问题描述或 null。
 */
function patchDependencyProblem(desktop, patch, env) {
  const engine = join(desktop, 'apps/desktop/node_modules/@iterx/builder');
  const patchFile = join(desktop, patch);
  const added = existsSync(patchFile)
    ? [...readFileSync(patchFile, 'utf8').matchAll(/^diff --git a\/(\S+) b\/\S+\r?\nnew file mode/gm)].map((m) => m[1])
    : null;
  if (!added || !existsSync(join(engine, 'src/index.mjs')) || added.some((file) => !existsSync(join(engine, file)))) {
    return `the patched engine cannot be inspected (need ${patch} and an installed, patched apps/desktop/node_modules/@iterx/builder; run pnpm install there)`;
  }
  const { NODE_TEST_CONTEXT, ...clean } = env; // 带着它，嵌套的 node --test 会直接当作通过
  const run = (args) => spawnSync(process.execPath, args, { cwd: root, env: clean, encoding: 'utf8' });
  const degrade = run(['--test', 'test/engine-fit.test.mjs']);
  if (degrade.status !== 0) return 'the CLI no longer degrades unsupported devices (node --test test/engine-fit.test.mjs fails)';
  const probe = run(['scripts/probe-engine-fit.mjs', engine]);
  if (probe.status !== 0) return `the CLI would hand the published engine something only the patched one accepts: ${probe.stderr.trim().slice(0, 600)}`;
  return null;
}

/**
 * iterb 发布闸门（仅 --release 启用）：CLI 与桌面端（含运行时）必须锁同一个来源/版本（github:iterxlab/iter-builder#(main|dev) 或精确 semver）。
 * 返回问题列表；每条以 ITERB_RELEASE_GATE 开头。
 */
export function iterbReleaseGates(pkgJson, env) {
  const gates = [];
  const spec = pkgJson.dependencies?.['@iterx/builder'] ?? '';
  if (!isExactReleaseBuilderSpec(spec)) {
    gates.push(`ITERB_RELEASE_GATE: @iterx/builder is "${spec}", not an exact pinned source (use github:iterxlab/iter-builder#main, github:iterxlab/iter-builder#dev, or an exact published npm version like "0.2.5", then npm install)`);
  }
  const desktop = env.ITERX_DESKTOP_REPO;
  if (!desktop) {
    gates.push('ITERB_RELEASE_GATE: set ITERX_DESKTOP_REPO=<iterxAI checkout> so the release check can compare the iterb version the desktop app and runtime lock');
    return gates;
  }
  const desktopPkg = join(desktop, 'apps/desktop/package.json');
  if (!existsSync(desktopPkg)) {
    gates.push(`ITERB_RELEASE_GATE: ITERX_DESKTOP_REPO=${desktop} has no apps/desktop/package.json (point it at the iterxAI repo root)`);
    return gates;
  }
  const desktopSpec = JSON.parse(readFileSync(desktopPkg, 'utf8')).dependencies?.['@iterx/builder'] ?? '';
  if (desktopSpec !== spec) gates.push(`ITERB_RELEASE_GATE: desktop locks @iterx/builder "${desktopSpec}" but the CLI locks "${spec}"; both must lock the exact same specifier`);
  const rootPkg = join(desktop, 'package.json');
  const patches = existsSync(rootPkg) ? Object.entries(JSON.parse(readFileSync(rootPkg, 'utf8')).pnpm?.patchedDependencies ?? {}).filter(([k]) => k.startsWith('@iterx/builder@')) : [];
  for (const [name, patch] of patches) {
    const problem = patchDependencyProblem(desktop, patch, env);
    if (problem) gates.push(`ITERB_RELEASE_GATE: desktop patches ${name} and ${problem}`);
  }
  return gates;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runChecks();
