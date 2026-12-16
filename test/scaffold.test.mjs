/**
 * [INPUT]: 依赖 node:test、src/cli.mjs、create-iterx、core/boards、project/scaffold、parts/cloud、sim/iterb-sim 与 starter-v5-rows 夹具。
 * [OUTPUT]: 验证 iterx create / init / setup、DeepSeek 项目补丁与启动命令、create-iterx 委托、桌面端字节格式同构、固件预生成一致性，
 *           以及 CLI-002 / CLI-069 全板型（uno/nano/mega/esp32/esp32-s3/esp32-c3/esp8266/rp2040）× 全配方在真实 v5 目录下的完整采用、非空针脚、默认 SKU、接线、仿真投影与中性搭建引导闭环。
 * [POS]: test 的项目脚手架与起步模板回归。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync as readdirSyncFs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { main } from '../src/cli.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { BoardNetlistWriteSchema, CODEX_SHELL_FALLBACK_RULES, CODEX_SHELL_FALLBACK_RULES_FILE } from '../src/generated/cli-core.generated.js';
import { desktopShapeIssues } from './helpers/project-shape.mjs';

function cap() {
  const out = { s: '', e: '' };
  return { out, io: { stdout: { write: (x) => { out.s += x; } }, stderr: { write: (x) => { out.e += x; } } } };
}
async function iterx(args, cwd) {
  const { out, io } = cap();
  const code = await main([...args, '--json', '--cwd', cwd], io, gateEnv(args, {}));
  return { code, env: JSON.parse(out.s.trim().split('\n').pop()) };
}
const tmp = () => mkdtempSync(join(tmpdir(), 'iterx-scaffold-'));
const rd = (...p) => readFileSync(join(...p), 'utf8');

test('create blink/uno writes full project with all harnesses', async () => {
  const base = tmp();
  const { code, env } = await iterx(['create', 'p1', '--board', 'uno'], base);
  assert.equal(code, 0, JSON.stringify(env));
  assert.equal(env.data.boardId, 'arduino-uno');
  const d = join(base, 'p1');
  for (const f of ['iterx.json', 'docs/01-selection.json', 'board/netlist.json', 'src/main.ino', 'sim/smoke.plan.json', 'AGENTS.md', 'CLAUDE.md',
    '.trae/rules/iterx.md', '.claude/skills/iterx-hardware/SKILL.md', '.mcp.json', '.codex/config.toml', '.trae/mcp.json', '.workbuddy/mcp.json',
    '.codebuddy/rules/iterx.md', '.codebuddy/skills/iterx-hardware/SKILL.md', '.workbuddy/skills/iterx-hardware/SKILL.md',
    'board/intent.json', 'board/board.json', 'docs/00-requirement.md', 'docs/02-build-guide.md', 'README.md',
    'board/cam/.gitkeep', 'board/gerber/.gitkeep', 'board/jlc/.gitkeep', 'simulation/.gitkeep', 'simulation/firmware/.gitkeep']) {
    assert.ok(existsSync(join(d, f)), f);
  }
  const m = JSON.parse(rd(d, 'iterx.json'));
  assert.equal(m.schemaVersion, 2);
  assert.equal(m.firmware.boardId, 'arduino-uno');
  assert.equal(m.firmware.fqbn, 'arduino:avr:uno');
  assert.equal(m.editMode, 'code_driven');
  const sel = JSON.parse(rd(d, 'docs/01-selection.json'));
  assert.equal(sel.version, '1.3.0');
  assert.equal(sel.items[0].firmware_board_id, 'arduino-uno');
  const net = JSON.parse(rd(d, 'board/netlist.json'));
  assert.equal(net.version, '2.0.0');
  assert.equal(net.components[0].ref, 'U1');
  assert.match(net.source.selectionDigest, /^fnv1a64:[0-9a-f]{16}$/);
  assert.deepEqual(net.nets.map((n) => n.name), ['LED_R', 'GND']);
  assert.deepEqual(net.nets[0].endpoints.map((e) => `${e.binding.componentRef}.${e.binding.partPinId}`), ['U1.D13', 'LED1.R']);
  assert.deepEqual(readdirSyncFs(join(d, 'src')), ['main.ino']);
  assert.ok(!existsSync(join(d, '.workbuddy/rules/iterx.md')));
  assert.match(rd(d, '.codebuddy/rules/iterx.md'), /^---\nalwaysApply: true\n---/);
  assert.equal(JSON.parse(rd(d, '.mcp.json')).mcpServers.iterx.type, 'stdio');
  assert.match(rd(d, 'src/main.ino'), /LED_PIN = 13;/);
  assert.doesNotMatch(rd(d, 'src/main.ino'), /\{\{/);
  assert.match(rd(d, 'CLAUDE.md'), /^@AGENTS\.md$/m);
  assert.match(rd(d, 'AGENTS.md'), /Never invent pins/);
  assert.match(rd(d, '.codex/config.toml'), /\[mcp_servers\.iterx\]/);
  // Windows 上 Codex 的 shell 退回拒绝规则：与桌面 CODEX_HOME 同一份字节（cli-core）。
  assert.equal(rd(d, `.codex/rules/${CODEX_SHELL_FALLBACK_RULES_FILE}`), CODEX_SHELL_FALLBACK_RULES);
  assert.equal(JSON.parse(rd(d, '.mcp.json')).mcpServers.iterx.args.at(-1), 'mcp');
});

test('create dht-oled/esp32 fills board variant and warns about required libraries', async () => {
  const base = tmp();
  const { code, env } = await iterx(['create', 'p2', '--board', 'esp32-devkit', '--recipe', 'dht-oled', '--harness', 'codex'], base);
  assert.equal(code, 0);
  assert.equal(env.status, 'warn');
  assert.ok(env.warnings.some((w) => w.code === 'LIBRARIES_REQUIRED'));
  assert.ok(!env.warnings.some((w) => w.code === 'RECIPE_PARTS_UNVERIFIED'));
  const ino = rd(base, 'p2', 'src/main.ino');
  assert.match(ino, /DHT_PIN = 4;/);
  assert.match(ino, /Wire\.begin\(SDA_PIN, SCL_PIN\);/);
  assert.ok(!existsSync(join(base, 'p2', 'CLAUDE.md')));
  assert.equal(JSON.parse(rd(base, 'p2', 'docs/01-selection.json')).items.length, 3);
  const nets = JSON.parse(rd(base, 'p2', 'board/netlist.json')).nets;
  assert.deepEqual(nets.map((n) => n.name), ['DHT_DATA', 'I2C_SDA', 'I2C_SCL', '3V3', 'GND']);
  assert.ok(nets[1].endpoints.some((e) => e.binding.componentRef === 'U1' && e.binding.partPinId === 'GPIO21'));
  // 依赖锁按 #include 由桌面同一规则（declareRegisteredFirmwareDependencies）写入：DHT、SSD1306 及其依赖闭包，全部是 registry 精确锁
  const deps = JSON.parse(rd(base, 'p2', 'iterx.json')).firmware.dependencies;
  assert.deepEqual(deps.map((d) => d.id).sort(), ['adafruit-busio', 'adafruit-gfx', 'adafruit-ssd1306', 'adafruit-unified-sensor', 'dht-sensor-library']);
  const { firmwareLibraryLock } = await import('../src/generated/cli-core.generated.js');
  for (const d of deps) assert.deepEqual(d, firmwareLibraryLock(d.id));
  // 仿真计划：模板变量与主控位号已填好，是合法的 SimScenarioPlan
  const { validatePlan } = await import('../src/sim/iterb-sim.mjs');
  const plan = JSON.parse(rd(base, 'p2', 'sim/smoke.plan.json'));
  assert.equal(validatePlan(plan).error, undefined);
  assert.doesNotMatch(rd(base, 'p2', 'sim/smoke.plan.json'), /\{\{/);
});

test('create usage and validation errors', async () => {
  const base = tmp();
  assert.equal((await iterx(['create'], base)).code, 2);
  const b = await iterx(['create', 'x', '--board', 'nope'], base);
  assert.equal(b.code, 2); assert.equal(b.env.error.code, 'UNKNOWN_BOARD'); assert.ok(b.env.error.fix);
  assert.equal((await iterx(['create', 'x', '--recipe', 'nope'], base)).env.error.code, 'UNKNOWN_RECIPE');
  assert.equal((await iterx(['create', 'x', '--harness', 'vim'], base)).env.error.code, 'UNKNOWN_HARNESS');
});

test('create refuses existing project without --force, overwrites with --force', async () => {
  const base = tmp();
  await iterx(['create', 'p'], base);
  writeFileSync(join(base, 'p', 'src/main.ino'), '// mine\n');
  const again = await iterx(['create', 'p'], base);
  assert.equal(again.code, 1); assert.equal(again.env.error.code, 'PROJECT_EXISTS');
  const forced = await iterx(['create', 'p', '--force'], base);
  assert.equal(forced.code, 0);
  assert.ok(forced.env.data.overwritten.includes('src/main.ino'));
  assert.match(rd(base, 'p', 'src/main.ino'), /LED_PIN/);
});

test('init keeps existing files and reuses manifest board', async () => {
  const base = tmp();
  writeFileSync(join(base, 'README.md'), 'hi');
  mkdirSync(join(base, 'src'));
  writeFileSync(join(base, 'src/main.ino'), '// user code\n');
  const r = await iterx(['init', '--board', 'esp32-s3'], base);
  assert.equal(r.code, 0, JSON.stringify(r.env));
  assert.equal(rd(base, 'src/main.ino'), '// user code\n');
  assert.ok(r.env.data.skipped.includes('src/main.ino'));
  assert.ok(r.env.warnings.some((w) => w.code === 'FILES_EXIST'));
  assert.equal(JSON.parse(rd(base, 'iterx.json')).firmware.boardId, 'esp32-s3-generic');
  const r2 = await iterx(['init'], base);
  assert.equal(r2.env.data.boardId, 'esp32-s3-generic');
  assert.equal(r2.env.data.written.length, 0);
  assert.equal((await iterx(['init', '--board', 'uno'], base)).env.error.code, 'BOARD_MISMATCH');
});

test('setup writes only harness files', async () => {
  const base = tmp();
  await iterx(['create', 'p', '--harness', 'codex'], base);
  const d = join(base, 'p');
  const r = await iterx(['setup', 'trae'], d);
  assert.equal(r.code, 0);
  assert.deepEqual(r.env.data.written.sort(), ['.trae/mcp.json', '.trae/rules/iterx.md']);
  assert.ok(r.env.data.skipped.includes('AGENTS.md'));
  const w = await iterx(['setup', 'workbuddy,claude', '--dry-run'], d);
  assert.ok(w.env.data.written.includes('CLAUDE.md'));
  assert.ok(!existsSync(join(d, 'CLAUDE.md')));
  assert.equal((await iterx(['setup'], d)).code, 2);
  assert.equal((await iterx(['setup', 'emacs'], d)).env.error.code, 'UNKNOWN_HARNESS');
  const none = await iterx(['setup', 'codex'], tmp());
  assert.ok(none.env.warnings.some((x) => x.code === 'NO_PROJECT'));
});

test('setup deepseek installs only project instructions and the hardware integration', async () => {
  const { mcpServer } = await import('../src/commands/harness.mjs');
  const dir = join(tmp(), '验收 工程');
  mkdirSync(dir);
  const preview = await iterx(['setup', 'deepseek', '--dry-run'], dir);
  assert.equal(preview.code, 0, JSON.stringify(preview.env));
  assert.deepEqual(readdirSyncFs(dir), []);
  const { code, env } = await iterx(['setup', 'deepseek'], dir);
  assert.equal(code, 0, JSON.stringify(env));
  assert.deepEqual(env.data.harnesses, ['deepseek']);
  assert.deepEqual(env.data.written, preview.env.data.written);
  const launch = 'dsh web --patch .dsh/iterx.patch.yml';
  assert.deepEqual(env.data.next, [launch]);
  assert.deepEqual(preview.env.data.next, [launch]);
  const { io, out } = cap();
  const args = ['setup', 'deepseek', '--cwd', dir, '--dry-run'];
  assert.equal(await main(args, io, gateEnv(args, {})), 0);
  assert.ok(out.s.includes(launch));
  const profileDir = join(dir, 'profiles/web');
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@iterx/dsh-plugin'] } } }));
  const installed = cap();
  assert.equal(await main([...args, '--json'], installed.io, gateEnv(args, { DSH_HOME: dir })), 0);
  assert.deepEqual(JSON.parse(installed.out.s).data.next, ['dsh web']);
  assert.deepEqual(JSON.parse(rd(dir, '.dsh/iterx.patch.yml')), [{ insert: [{
    id: 'mcp-server-iterx', name: '@deepseek-ai/dsh-mcp-manager/server',
    config: { serverName: 'iterx', transport: 'stdio', ...mcpServer(), cwd: dir, toolCallTimeoutMs: 660000 },
  }] }]);
  assert.match(rd(dir, 'AGENTS.md'), /Never invent pins/);
  assert.match(rd(dir, '.agents/skills/iterx-hardware/SKILL.md'), /name: iterx-hardware/);
  assert.ok(!existsSync(join(dir, '.codex')));
  assert.ok(!existsSync(join(dir, 'iterx.json')));
  const repeat = await iterx(['setup', 'deepseek'], dir);
  assert.deepEqual(repeat.env.data.skipped, env.data.written);
});

test('create-iterx delegates to iterx create', () => {
  const base = tmp();
  const bin = fileURLToPath(new URL('../create-iterx/index.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [bin, 'demo', '--board', 'uno', '--json'], { cwd: base, env: gateEnv(['create'], { ...process.env }), encoding: 'utf8' });
  assert.equal(JSON.parse(out.trim()).ok, true);
  assert.ok(existsSync(join(base, 'demo', 'iterx.json')));
});

test('project files use the desktop byte format (key order, trailing newline, sections)', async () => {
  const { projectFiles, defaultProjectStageBindings } = await import('../src/project/scaffold.mjs');
  const { scaffoldBoardTable } = await import('../src/core/boards.mjs');
  const spec = JSON.parse(readFileSync(new URL('../templates/blink/recipe.json', import.meta.url), 'utf8'));
  const { files } = projectFiles({ name: 'fmt', boardId: 'esp32-devkit', board: scaffoldBoardTable()['esp32-devkit'], recipe: 'blink', spec, now: new Date(0), id: 'x' });
  for (const f of Object.keys(files).filter((k) => k.endsWith('.json'))) {
    assert.equal(files[f], `${JSON.stringify(JSON.parse(files[f]), null, 2)}\n`, f);
  }
  const m = JSON.parse(files['iterx.json']);
  assert.deepEqual(Object.keys(m), ['schemaVersion', 'id', 'name', 'version', 'description', 'createdAt', 'updatedAt', 'stages', 'editMode', 'minAppVersion', 'firmware', 'firmwareData']);
  assert.deepEqual(m.stages, defaultProjectStageBindings());
  assert.deepEqual(Object.keys(m.stages[4]), ['id', 'order', 'title', 'files', 'dir', 'kind']);
  assert.deepEqual(Object.keys(JSON.parse(files['docs/01-selection.json'])), ['items', 'notes', 'version', 'updated_at']);
  assert.deepEqual(Object.keys(JSON.parse(files['board/netlist.json'])), ['$schema', 'version', 'source', 'components', 'nets', 'notes', 'updatedAt']);
  assert.equal(JSON.parse(files['board/board.json']).meta.generator, 'iterxAI/project-template');
  assert.ok(files['src/main.ino'].startsWith('// ===== INCLUDES =====\n'));
  assert.ok(files['src/main.ino'].endsWith('// ===== FUNCTIONS =====\n'));
  assert.deepEqual(m.stages.find((stage) => stage.id === 'code'), {
    id: 'code', order: 2, title: '行为编程', file: 'src/main.ino', kind: 'code',
  });
});

test('generated firmware matches the templates (rerun templates/_desktop/generate.mts after edits)', async () => {
  const { generatedFirmware, fillVars } = await import('../src/project/scaffold.mjs');
  for (const recipe of ['blink', 'dht-oled']) {
    const spec = JSON.parse(readFileSync(new URL(`../templates/${recipe}/recipe.json`, import.meta.url), 'utf8'));
    const tpl = readFileSync(new URL(`../templates/${recipe}/main.ino`, import.meta.url), 'utf8');
    for (const [boardId, v] of Object.entries(spec.boards)) {
      assert.deepEqual(readdirSyncFs(new URL(`../templates/${recipe}/generated/${boardId}/`, import.meta.url)), ['main.ino']);
      const g = generatedFirmware(recipe, boardId);
      assert.ok(g, `${recipe}/${boardId} generated`);
      assert.equal(g, fillVars(tpl, v.vars), `${recipe}/${boardId} main.ino is stale`);
      for (const [k, val] of Object.entries(v.vars)) if (/_PIN$/.test(k)) assert.ok(g.includes(val), `${recipe}/${boardId} main.ino has ${k}`);
    }
  }
});

const DESKTOP = process.env.ITERX_DESKTOP_REPO;
test('desktop schema/serializer parity (needs ITERX_DESKTOP_REPO)', { skip: !DESKTOP || !existsSync(join(DESKTOP ?? '', 'node_modules/.pnpm')) }, () => {
  const tsxDir = readdirSyncFs(join(DESKTOP, 'node_modules/.pnpm')).find((d) => d.startsWith('tsx@'));
  const tsx = join(DESKTOP, 'node_modules/.pnpm', tsxDir, 'node_modules/tsx/dist/cli.mjs');
  const script = fileURLToPath(new URL('../templates/_desktop/generate.mts', import.meta.url));
  const out = execFileSync(process.execPath, [tsx, script, '--verify'], { env: { ...process.env, DESKTOP_REPO: DESKTOP }, encoding: 'utf8' });
  assert.match(out, /verified dht-oled\/esp32-c3-generic/);
});

test('MCP launch command: `iterx mcp` when this install is on PATH, absolute fallback otherwise; doctor-style config check', async () => {
  const { mcpServer, mcpConfigProblems } = await import('../src/commands/create.mjs');
  const { symlinkSync, mkdtempSync: mk, writeFileSync: wf, mkdirSync: md } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: pj, delimiter } = await import('node:path');
  const { fileURLToPath: fu } = await import('node:url');
  const bin = fu(new URL('../bin/iterx.mjs', import.meta.url));
  const pkgRoot = fu(new URL('../', import.meta.url));
  const dir = mk(pj(td(), 'iterx-mcp-'));
  // 夹具按真实全局安装形态：POSIX 上 npm 把 <prefix>/bin/iterx 符号链接到包里的 bin/iterx.mjs；
  // Windows 上 npm 在 <prefix> 写 cmd shim iterx.cmd（另有给 sh/PowerShell 的 iterx、iterx.ps1），由它带上 node_modules 下的脚本；
  // npm link / 本地目录安装时 node_modules/@iterx/cli 是指向检出的 junction（普通用户可建，不需要符号链接权限）。
  const npmCmdShim = (script) => [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${script}" %*`, '',
  ].join('\r\n');
  /** 在 prefix 下按本平台的 npm 全局安装形态装一个 iterx 命令，指向 pkg（null = 指向已不存在的包）。 */
  const install = (prefix, pkg) => {
    md(prefix, { recursive: true });
    if (process.platform !== 'win32') return symlinkSync(pj(pkg ?? pj(prefix, 'gone'), 'bin', 'iterx.mjs'), pj(prefix, 'iterx'));
    if (pkg) { md(pj(prefix, 'node_modules', '@iterx'), { recursive: true }); symlinkSync(pkg, pj(prefix, 'node_modules', '@iterx', 'cli'), 'junction'); }
    wf(pj(prefix, 'iterx'), '#!/bin/sh\n'); // sh shim：无扩展名，cmd.exe/CreateProcess 不会把它当命令
    wf(pj(prefix, 'iterx.ps1'), '#!/usr/bin/env pwsh\n');
    wf(pj(prefix, 'iterx.cmd'), npmCmdShim('node_modules\\@iterx\\cli\\bin\\iterx.mjs'));
  };
  install(pj(dir, 'bin'), pkgRoot);
  assert.deepEqual(mcpServer({ PATH: pj(dir, 'bin') }), { command: 'iterx', args: ['mcp'] });
  const abs = mcpServer({ PATH: pj(dir, 'nowhere') });
  assert.equal(abs.command, process.execPath);
  assert.deepEqual(abs.args, [bin, 'mcp']);
  assert.equal(mcpServer({ PATH: pj(dir, 'bin'), ITERX_MCP_ABSOLUTE: '1' }).command, process.execPath);
  // 另一份 iterx（不是本安装）不被冒用：别处的另一个包、或指向已不存在的包
  const otherPkg = pj(dir, 'other-pkg');
  md(pj(otherPkg, 'bin'), { recursive: true });
  wf(pj(otherPkg, 'bin', 'iterx.mjs'), '');
  install(pj(dir, 'other'), otherPkg);
  assert.equal(mcpServer({ PATH: pj(dir, 'other') }).command, process.execPath);
  install(pj(dir, 'stale'), null);
  assert.equal(mcpServer({ PATH: pj(dir, 'stale') }).command, process.execPath);
  // harness 启动的是 PATH 上排在最前的那个 iterx
  assert.equal(mcpServer({ PATH: [pj(dir, 'other'), pj(dir, 'bin')].join(delimiter) }).command, process.execPath);
  assert.deepEqual(mcpServer({ PATH: [pj(dir, 'bin'), pj(dir, 'other')].join(delimiter) }), { command: 'iterx', args: ['mcp'] });

  const proj = pj(dir, 'proj');
  md(pj(proj, '.codex'), { recursive: true });
  wf(pj(proj, '.mcp.json'), JSON.stringify({ mcpServers: { iterx: { type: 'stdio', command: '/old/nvm/v22.1.0/bin/node', args: ['/old/lib/node_modules/@iterx/cli/bin/iterx.mjs', 'mcp'] } } }));
  wf(pj(proj, '.codex/config.toml'), `[mcp_servers.iterx]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(bin)}, "mcp"]\n`);
  const probs = mcpConfigProblems(proj, { PATH: '' });
  assert.deepEqual(probs.map((p) => p.file), ['.mcp.json', '.mcp.json']);
  assert.match(probs[0].problem, /command not found/);
  assert.match(probs[1].problem, /script not found/);
});

test('create blink/rp2040-pico: alias, Pico firmware spec, selection part, netlist pins from the catalog Part, no setup()-time serial assertion', async () => {
  const base = tmp();
  for (const alias of ['rp2040', 'pico', 'rpipico', 'rp2040-pico']) {
    const r = await iterx(['create', `p-${alias}`, '--board', alias, '--harness', 'claude'], base);
    assert.equal(r.code, 0, alias);
    assert.equal(r.env.data.boardId, 'rp2040-pico');
  }
  const dir = join(base, 'p-pico');
  const manifest = JSON.parse(rd(dir, 'iterx.json'));
  assert.equal(manifest.firmware.boardId, 'rp2040-pico');
  assert.equal(manifest.firmware.fqbn, 'rp2040:rp2040:rpipico');
  assert.equal(manifest.firmware.transport.protocol, 'rp2040-uf2');
  const selection = JSON.parse(rd(dir, 'docs/01-selection.json'));
  assert.equal(selection.items[0].id, 'rp2040-ce0b8cd8');
  assert.equal(selection.items[0].firmware_board_id, 'rp2040-pico');
  const netlist = JSON.parse(rd(dir, 'board/netlist.json'));
  const led = netlist.nets.find((n) => n.name === 'LED_R');
  assert.deepEqual(led.endpoints.map((e) => e.label), ['U1.GP15', 'LED1.R']);
  assert.match(rd(dir, 'src/main.ino'), /LED_PIN = 15/);
  const plan = JSON.parse(rd(dir, 'sim/smoke.plan.json'));
  assert.equal(plan.serial_expect, undefined, 'rp2040js attaches USB CDC after setup(): the first Serial line is never captured');
  assert.equal(plan.steps[0].expect[0].path, 'pins.GP15');
});

test('a recipe without a variant for the board points at the recipes that do have one', async () => {
  const r = await iterx(['create', 'x', '--board', 'rp2040', '--recipe', 'dht-oled'], tmp());
  assert.equal(r.env.error.code, 'RECIPE_BOARD_UNSUPPORTED');
  assert.match(r.env.error.fix, /--recipe \(blink\)/);
});

test('every built-in recipe x board plan only asserts what a fresh project can be observed on (no display_on on a part the netlist cannot model)', async () => {
  const base = tmp();
  for (const recipe of ['blink', 'dht-oled']) {
    const spec = JSON.parse(readFileSync(new URL(`../templates/${recipe}/recipe.json`, import.meta.url), 'utf8'));
    for (const board of Object.keys(spec.boards)) {
      const r = await iterx(['create', `${recipe}-${board}`, '--board', board, '--recipe', recipe, '--harness', 'codex'], base);
      assert.equal(r.code, 0, `${recipe}/${board}`);
      const plan = JSON.parse(rd(base, `${recipe}-${board}`, 'sim/smoke.plan.json'));
      const refs = plan.steps.flatMap((s) => (s.expect ?? []).map((e) => `${e.ref}:${e.path}`));
      assert.ok(refs.length > 0, `${recipe}/${board} has an output assertion`);
      for (const ref of refs) assert.match(ref, /^U1:(pins\.|serial\.text$)/, `${recipe}/${board}: ${ref}`);
    }
  }
});

test('CLI-002: every starter board alias & recipe adopts mature v5 catalog modules (snapshots with non-empty part_pins, netlist without part_model/part_pins), default SKU, matching main.ino pins, and clean iterb circuit', async () => {
  const { apiCachePaths } = await import('../src/parts/cloud.mjs');
  const { loadRuntimeNetlist, prepareProjectRun } = await import('../src/sim/iterb-sim.mjs');
  const { resolveBoard } = await import('../src/commands/create.mjs');

  const cacheSrc = process.env.ITERX_V5_CACHE_FILE
    ? JSON.parse(readFileSync(process.env.ITERX_V5_CACHE_FILE, 'utf8'))
    : JSON.parse(readFileSync(new URL('./fixtures/starter-v5-rows.json', import.meta.url), 'utf8'));
  const home = tmp();
  const baseEnv = gateEnv(['create'], { ITERX_HOME: home, ITERX_PARTS_SOURCE: 'api', ITERX_NO_BRIDGE: '1' });
  const paths = apiCachePaths(baseEnv);
  mkdirSync(join(home, 'cache'), { recursive: true });
  writeFileSync(paths.cacheFile, JSON.stringify({
    version: 4,
    base: paths.base,
    lane: paths.lane,
    manifestSha256: cacheSrc.manifestSha256,
    projectionRev: cacheSrc.projectionRev,
    counts: { parts: cacheSrc.rows.filter((r) => !r.sku_id).length, skus: cacheSrc.rows.filter((r) => r.sku_id).length },
    fetchedAt: Date.now(),
    rows: cacheSrc.rows,
  }));
  writeFileSync(paths.checkedFile, String(Date.now()));

  const runEnv = async (args, cwd) => {
    const { out, io } = cap();
    const code = await main([...args, '--json', '--cwd', cwd], io, baseEnv);
    return { code, env: JSON.parse(out.s.trim().split('\n').pop()) };
  };

  const base = tmp();
  for (const recipe of ['blink', 'dht-oled']) {
    const spec = JSON.parse(readFileSync(new URL(`../templates/${recipe}/recipe.json`, import.meta.url), 'utf8'));
    for (const boardId of Object.keys(spec.boards)) {
      const label = `${recipe}/${boardId}`;
      const dir = join(base, `${recipe}-${boardId}`);
      const cr = await runEnv(['create', dir, '--board', boardId, '--recipe', recipe, '--harness', 'codex'], base);
      assert.equal(cr.code, 0, `${label}: ${JSON.stringify(cr.env)}`);
      const warnCodes = (cr.env.warnings ?? []).map((w) => w.code);
      for (const bad of ['RECIPE_PART_FACTS_MISSING', 'RECIPE_PINS_NOT_IN_CATALOG', 'RECIPE_ADOPTION_PARTIAL', 'RECIPE_ADOPTION_SKIPPED', 'RECIPE_PARTS_UNVERIFIED']) {
        assert.equal(warnCodes.includes(bad), false, `${label} unexpected warning ${bad}: ${JSON.stringify(cr.env.warnings)}`);
      }

      const sel = JSON.parse(rd(dir, 'docs/01-selection.json'));
      assert.equal(sel.items[0].firmware_board_id, boardId, `${label} U1 firmware_board_id`);
      for (const item of sel.items) {
        assert.equal(item.source, 'catalog', `${label} ${item.instance_id} source`);
        assert.equal(item.id.startsWith('local-iterx-board-'), false, `${label} ${item.instance_id} must be a real v5 catalog part`);
        assert.ok(typeof item.sku_id === 'string' && item.sku_id.length > 0, `${label} ${item.instance_id} (${item.id}) missing default sku_id`);
        const partSnap = JSON.parse(rd(dir, '选型', item.id, 'part.json'));
        assert.ok(existsSync(join(dir, '选型', item.id, 'skus', `${item.sku_id}.json`)), `${label} ${item.id} sku snapshot`);
        assert.ok(['development_board', 'finished_module'].includes(partSnap.part_model?.product_identity), `${label} ${item.id} must be a pin-header board/module, got ${partSnap.part_model?.product_identity}`);
        assert.equal(partSnap.part_model?.schema_version, '2.5.0', `${label} ${item.id} part_model.schema_version`);
        assert.ok(Array.isArray(partSnap.part_pins?.pins) && partSnap.part_pins.pins.length > 0, `${label} ${item.id} snapshot has empty part_pins`);
      }

      const net = JSON.parse(rd(dir, 'board/netlist.json'));
      for (const comp of net.components) {
        assert.equal('part_model' in comp || 'part_pins' in comp, false, `${label} ${comp.ref}: board/netlist.json stores only connection instance references`);
      }
      assert.equal(BoardNetlistWriteSchema.safeParse(net).success, true, `${label} netlist passes the desktop write contract`);
      const pinsRes = await runEnv(['netlist', 'pins'], dir);
      assert.equal(pinsRes.code, 0, `${label} netlist pins`);
      for (const comp of pinsRes.env.data.components) {
        assert.ok(comp.pins.length > 0, `${label} netlist pins ${comp.ref} empty`);
      }

      const ino = rd(dir, 'src/main.ino');
      const pinConst = (name) => new RegExp(`constexpr\\s+int\\s+${name}\\s*=\\s*([A-Za-z0-9_]+)\\s*;`).exec(ino)?.[1];
      const u1PinOnNet = (netName) => net.nets.find((n) => n.name === netName)?.endpoints.find((e) => e.binding.componentRef === 'U1')?.binding.partPinId;
      const matchesConst = (u1Pin, cVal) => u1Pin === cVal || u1Pin === `D${cVal}` || u1Pin === `GPIO${cVal}` || u1Pin === `GP${cVal}`;
      if (recipe === 'blink') {
        assert.ok(matchesConst(u1PinOnNet('LED_R'), pinConst('LED_PIN')), `${label} LED_R (${u1PinOnNet('LED_R')}) != LED_PIN (${pinConst('LED_PIN')})`);
      } else {
        assert.ok(matchesConst(u1PinOnNet('DHT_DATA'), pinConst('DHT_PIN')), `${label} DHT_DATA != DHT_PIN`);
        assert.ok(matchesConst(u1PinOnNet('I2C_SDA'), pinConst('SDA_PIN')), `${label} I2C_SDA != SDA_PIN`);
        assert.ok(matchesConst(u1PinOnNet('I2C_SCL'), pinConst('SCL_PIN')), `${label} I2C_SCL != SCL_PIN`);
      }

      assert.deepEqual(desktopShapeIssues(dir), [], `${label} files the desktop cannot read`);

      const manifest = JSON.parse(rd(dir, 'iterx.json'));
      const fqbn = manifest.firmware.fqbn ?? 'esp8266:esp8266:nodemcuv2';
      const rtNet = await loadRuntimeNetlist(dir);
      const run = prepareProjectRun(rtNet, fqbn, null);
      assert.equal(run.ok, true, `${label} iterb circuit ok`);
      const { circuit } = run;
      assert.deepEqual(circuit.gaps, [], `${label} iterb circuit gaps`);
      assert.deepEqual(circuit.warnings, [], `${label} iterb circuit warnings`);
    }
  }

  for (const alias of ['uno', 'nano', 'mega', 'mega2560', 'esp32', 'esp32-s3', 'esp32-c3', 'esp8266', 'rp2040']) {
    assert.ok(resolveBoard(alias), `starter scaffold must support --board ${alias}`);
  }
});

test('CLI-065-1: iterx create writes a project summary in iterx.json.description instead of the starter recipe requirement placeholder', async () => {
  const base = tmp();
  for (const [dirName, board, recipe] of [['lamp-demo', 'uno', 'blink'], ['meteo-demo', 'esp32-s3', 'dht-oled']]) {
    const spec = JSON.parse(readFileSync(new URL(`../templates/${recipe}/recipe.json`, import.meta.url), 'utf8'));
    const r = await iterx(['create', dirName, '--board', board, '--recipe', recipe, '--harness', 'codex'], base);
    assert.equal(r.code, 0, JSON.stringify(r.env));
    const manifest = JSON.parse(rd(base, dirName, 'iterx.json'));
    assert.notEqual(manifest.description, spec.requirement, `${recipe} must not leak starter requirement into iterx.json.description`);
    assert.ok(manifest.description.includes(dirName), `${recipe} description should summarize the project name`);
    assert.match(rd(base, dirName, 'docs/00-requirement.md'), new RegExp(spec.requirement.slice(0, 12)));
  }
});

test('CLI-069a: create --board arduino-mega-2560 (and mega/mega2560 aliases) scaffolds complete blink and dht-oled projects', async () => {
  const base = tmp();
  for (const alias of ['arduino-mega-2560', 'mega', 'mega2560', 'arduino:avr:mega']) {
    const r = await iterx(['create', `p-${alias.replace(/:/g, '_')}`, '--board', alias, '--harness', 'codex'], base);
    assert.equal(r.code, 0, `${alias}: ${JSON.stringify(r.env)}`);
    assert.equal(r.env.data.boardId, 'arduino-mega-2560');
  }
  const dir = join(base, 'p-arduino-mega-2560');
  const manifest = JSON.parse(rd(dir, 'iterx.json'));
  assert.equal(manifest.firmware.boardId, 'arduino-mega-2560');
  assert.equal(manifest.firmware.fqbn, 'arduino:avr:mega');
  assert.equal(manifest.firmware.transport.protocol, 'wiring');
  const sel = JSON.parse(rd(dir, 'docs/01-selection.json'));
  assert.equal(sel.items[0].id, 'mega2560-pro-70gpio');
  assert.equal(sel.items[0].firmware_board_id, 'arduino-mega-2560');
  const net = JSON.parse(rd(dir, 'board/netlist.json'));
  assert.deepEqual(net.nets.find((n) => n.name === 'LED_R').endpoints.map((e) => e.label), ['U1.D13', 'LED1.R']);
  assert.match(rd(dir, 'src/main.ino'), /LED_PIN = 13;/);

  const dht = await iterx(['create', 'mega-dht', '--board', 'mega2560', '--recipe', 'dht-oled', '--harness', 'codex'], base);
  assert.equal(dht.code, 0, JSON.stringify(dht.env));
  const dhtDir = join(base, 'mega-dht');
  const dhtNet = JSON.parse(rd(dhtDir, 'board/netlist.json'));
  assert.deepEqual(dhtNet.nets.find((n) => n.name === 'I2C_SDA').endpoints.map((e) => e.label), ['U1.D20', 'D1.SDA']);
  assert.deepEqual(dhtNet.nets.find((n) => n.name === 'I2C_SCL').endpoints.map((e) => e.label), ['U1.D21', 'D1.SCL']);
  assert.deepEqual(dhtNet.nets.find((n) => n.name === '5V').endpoints.map((e) => e.label), ['U1.V5', 'S1.VCC', 'D1.VCC']);
  assert.match(rd(dhtDir, 'src/main.ino'), /SDA_PIN = 20;/);
  assert.match(rd(dhtDir, 'src/main.ino'), /SCL_PIN = 21;/);
});

test('CLI-069b: iterx create writes neutral project/board-specific docs/02-build-guide.md and README.md without hardcoded Blink placeholder copy', async () => {
  const base = tmp();
  for (const [dirName, board, expectedBoardId, recipeArgs] of [
    ['chrono-bench', 'arduino-mega-2560', 'arduino-mega-2560', []],
    ['lamp-demo', 'uno', 'arduino-uno', ['--recipe', 'blink']],
    ['meteo-demo', 'esp32-s3', 'esp32-s3-generic', ['--recipe', 'dht-oled']],
  ]) {
    const r = await iterx(['create', dirName, '--board', board, ...recipeArgs, '--harness', 'codex'], base);
    assert.equal(r.code, 0, `${dirName}: ${JSON.stringify(r.env)}`);
    const guide = rd(base, dirName, 'docs/02-build-guide.md');
    assert.ok(guide.includes(dirName), `${dirName}: docs/02-build-guide.md should include project name`);
    assert.ok(guide.includes(expectedBoardId), `${dirName}: docs/02-build-guide.md should include board id`);
    for (const bad of ['LED1.R', 'RGB 模块', 'led:on', 'led:off', '1 Hz', '同步闪烁', 'DHT22/AM2302']) {
      assert.equal(guide.includes(bad), false, `${dirName}: docs/02-build-guide.md must not hardcode recipe placeholder "${bad}"`);
    }
    const readme = rd(base, dirName, 'README.md');
    assert.ok(readme.includes(dirName), `${dirName}: README.md should include project name`);
    assert.ok(readme.includes(expectedBoardId), `${dirName}: README.md should include board id`);
    assert.equal(/从“Blink”|起步方案：Blink/.test(readme), false, `${dirName}: README.md must not leak Blink starter title`);
  }
});
