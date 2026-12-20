/**
 * [INPUT]: 依赖 node:test、假工具链与桌面端板卡表。
 * [OUTPUT]: 校验编译输入、构建回执和串口命令。
 * [POS]: toolchain 回归入口，真实编译仅在显式启用时运行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 *
 * toolchain 模块测试：统一板卡表（core/boards + 旧模块 re-export + 桌面端 registry 漂移）、gcc 诊断解析、
 * 共享源码摘要与回执过期、iterb 端口映射与端口选择、库依赖（声明来源 / LIBRARY_MISSING / ensure 安装），
 * 用 iterb 假平台 + 假 serial-discovery/serial-monitor 测 devices/monitor/flash 编排（绝不真实烧录），
 * 以及 Uno blink / dht-oled 的真实编译（ITERX_E2E=1 才跑，联网）。
 */
import { test } from 'node:test';
import { desktopRepo, exporterArgs } from '../scripts/check-contracts.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, stat, utimes } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveBoard, guessBoardsByUsb, BOARDS } from '../src/toolchain/boards.mjs';
import * as core from '../src/core/boards.mjs';
import * as fwBoards from '../src/project/firmware-boards.mjs';
import { parseCompilerErrors } from '../src/toolchain/diagnostics.mjs';
import { toPort } from '../src/toolchain/iterb.mjs';
import { sourceSha256, verifyReceipt, writeReceipt, collectArtifacts } from '../src/toolchain/project.mjs';
import { pickPort, parseDuration } from '../src/toolchain/common.mjs';
import { main } from '../src/cli.mjs';
import { fakeIterbPlatform, fakeLibrary, fakeIterbSerial, fakeLibraryIndex, FAKE_PORT } from './helpers/fake-iterb.mjs';
import { gateEnv } from './helpers/auth.mjs';

const BLINK = 'void setup() {\n  pinMode(LED_BUILTIN, OUTPUT);\n}\n\nvoid loop() {\n  digitalWrite(LED_BUILTIN, HIGH);\n  delay(500);\n  digitalWrite(LED_BUILTIN, LOW);\n  delay(500);\n}\n';

async function makeProject(ino = BLINK, boardId = 'arduino-uno') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterx-tc-'));
  await mkdir(path.join(dir, 'src'));
  await writeFile(path.join(dir, 'iterx.json'), JSON.stringify({ name: 'blink', firmware: { boardId } }));
  await writeFile(path.join(dir, 'src', 'main.ino'), ino);
  return dir;
}

const tmpHome = () => mkdtemp(path.join(os.tmpdir(), 'iterx-home-'));

async function runCli(args, env = {}) {
  let out = '', err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  // 碰工具链的测试都显式传临时 ITERX_HOME（假 iterb 平台），绝不往真实 ~/.iterx 下载
  const code = await main([...args, '--json'], io, gateEnv(args, { ...process.env, ITERX_NO_BRIDGE: '1', ...env }));
  return { code, env: JSON.parse(out.trim().split('\n').pop()), err };
}

/** 临时 ITERX_HOME：假 iterb 平台（编译 + 上传配方）+ 假 serial-discovery / serial-monitor。 */
async function fakeHome() {
  const home = await tmpHome();
  return { home, plat: await fakeIterbPlatform(home), serial: await fakeIterbSerial(home) };
}

test('board map resolves ids, aliases and FQBNs', () => {
  assert.equal(resolveBoard('uno').fqbn, 'arduino:avr:uno');
  assert.equal(resolveBoard('arduino:avr:mega').id, 'arduino-mega-2560');
  assert.equal(resolveBoard('ESP32-S3-GENERIC').fqbn, 'esp32:esp32:esp32s3');
  assert.equal(resolveBoard('nope'), null);
  assert.ok(BOARDS.every((b) => b.fqbn && b.core && b.coreVersion && b.protocol));
  // 芯片取自桌面芯片画像：ESP 族有，AVR/RP2040 没有芯片画像时为 null（不在 CLI 另写一份）。
  assert.equal(resolveBoard('esp32-s3-generic').chip, 'esp32s3');
  assert.equal(resolveBoard('uno').chip, null);
  // PlatformIO 板（ESP8266）的 Arduino FQBN 来自芯片画像，与桌面 iterbBoardFqbn 同一规则。
  assert.equal(resolveBoard('esp8266-nodemcu').fqbn, 'esp8266:esp8266:nodemcuv2');
  assert.deepEqual(guessBoardsByUsb('0x2341', '0x0043').map((b) => b.id), ['arduino-uno']);
});

test('parseCompilerErrors extracts file/line/col/message/fix and maps paths', () => {
  const text = "/tmp/x/main/main.ino: In function 'void loop()':\n/tmp/x/main/main.ino:2:13: error: 'foo' was not declared in this scope\n/tmp/x/main/main.ino:2:13: note: suggested alternative: 'feof'\n/tmp/x/main/main.ino:1:10: fatal error: Servo2.h: No such file or directory\n";
  const errs = parseCompilerErrors(text, (f) => f.replace('/tmp/x/main/', 'src/'));
  assert.equal(errs.length, 2);
  assert.deepEqual({ ...errs[0], fix: undefined }, { file: 'src/main.ino', line: 2, col: 13, severity: 'error', message: "'foo' was not declared in this scope", fix: undefined });
  assert.match(errs[0].fix, /foo/);
  assert.match(errs[1].fix, /iterx toolchain ensure/);
});

test('stageSketch.mapFile maps compiler paths back to src/ whatever separator the compiler prints', async () => {
  const dir = await makeProject();
  const { stageSketch } = await import('../src/toolchain/project.mjs');
  const staged = await stageSketch(dir);
  try {
    const native = path.join(staged.sketchDir, 'main.ino');
    assert.equal(staged.mapFile(native), 'src/main.ino');
    assert.equal(staged.mapFile(native.replaceAll('\\', '/')), 'src/main.ino'); // gcc on Windows prints D:/…/main.ino
    assert.equal(staged.mapFile('/elsewhere/x.cpp'), '/elsewhere/x.cpp');
  } finally { await staged.cleanup(); await rm(dir, { recursive: true, force: true }); }
});

test('parseDuration', () => {
  assert.equal(parseDuration('15s', 0), 15000);
  assert.equal(parseDuration('500ms', 0), 500);
  assert.equal(parseDuration(undefined, 7), 7);
  assert.ok(Number.isNaN(parseDuration('abc', 0)));
});

test('sourceSha256 changes with sources; verifyReceipt detects stale and tampered artifacts', async () => {
  const dir = await makeProject();
  try {
    assert.equal((await verifyReceipt(dir, 'arduino-uno')).code, 'RECEIPT_MISSING');
    const s1 = await sourceSha256(dir);
    await mkdir(path.join(dir, 'build'));
    await writeFile(path.join(dir, 'build', 'main.ino.hex'), ':00000001FF\n');
    await writeReceipt(dir, { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: s1.sha256, artifacts: await collectArtifacts(dir), createdAt: new Date().toISOString() });
    assert.equal((await verifyReceipt(dir, 'arduino-uno')).ok, true);
    assert.equal((await verifyReceipt(dir, 'arduino-mega-2560')).code, 'RECEIPT_STALE');
    await writeFile(path.join(dir, 'build', 'main.ino.hex'), ':tampered\n');
    assert.equal((await verifyReceipt(dir, 'arduino-uno')).code, 'ARTIFACT_MISMATCH');
    await writeFile(path.join(dir, 'src', 'main.ino'), BLINK + '// edit\n');
    assert.notEqual((await sourceSha256(dir)).sha256, s1.sha256);
    assert.equal((await verifyReceipt(dir, 'arduino-uno')).code, 'RECEIPT_STALE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('iterb ports → iterx ports (toPort) + pickPort choose the matching board', () => {
  const uno = resolveBoard('arduino-uno');
  const ports = [
    { address: '/dev/a', protocol: 'serial', vid: '0x2341', pid: '0x0042', boards: ['arduino:avr:mega'] },
    { address: '/dev/b', protocol: 'serial', vid: '0x2341', pid: '0x0043', boards: [] },
  ].map((p) => toPort(p, uno));
  assert.equal(ports[0].matchesProject, false);
  assert.equal(ports[1].matchesProject, true);
  assert.equal(ports[1].vidPid, '2341:0043');
  assert.equal(pickPort(ports, 'auto', uno).port, '/dev/b');
  assert.equal(pickPort([], 'auto', uno).error.error.code, 'NO_DEVICE');
});

test('flash refuses without a receipt (RECEIPT_MISSING) and when stale', async () => {
  const dir = await makeProject();
  try {
    const r = await runCli(['flash', '--cwd', dir], { ITERX_HOME: await tmpHome() });
    assert.equal(r.code, 1);
    assert.equal(r.env.error.code, 'RECEIPT_MISSING');
    assert.match(r.env.error.fix, /iterx build/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('iterb (fake platform + serial pluggables): devices, monitor --until, flash orchestration (no real hardware)', { skip: process.platform === 'win32' ? 'serial pluggable fakes are scripts; iterb runs the real .exe on Windows' : false }, async () => {
  const dir = await makeProject();
  try {
    const fh = await fakeHome();
    const env = { ITERX_HOME: fh.home };
    const d = await runCli(['devices', '--cwd', dir], env);
    assert.equal(d.code, 0);
    assert.equal(d.env.data.ports[0].matchesProject, true);
    assert.deepEqual(d.env.data.ports[0].guessedBoards, ['arduino-uno']);

    const m = await runCli(['monitor', '--cwd', dir, '--until', 'ready t=\\d+', '--timeout', '5s'], env);
    assert.equal(m.code, 0, JSON.stringify(m.env));
    assert.equal(m.env.data.match, 'ready t=42');
    assert.equal(m.env.data.port, FAKE_PORT);
    assert.match(await readFile(fh.serial.log, 'utf8'), /CONFIGURE baudrate 9600\nOPEN 127\.0\.0\.1:\d+ \/dev\/cu\.usbmodem1101/, 'the project default baud reaches serial-monitor');
    assert.ok(m.env.data.durationMs < 4000);

    const t = await runCli(['monitor', '--cwd', dir, '--until', 'never', '--timeout', '600ms', '--port', '/dev/cu.usbmodem1101'], env);
    assert.equal(t.code, 4);
    assert.equal(t.env.error.code, 'MONITOR_UNTIL_NOT_MATCHED');

    // 伪造合法回执后，flash 应经 iterb 执行平台的上传配方（烧回执快照里的那份产物）
    await mkdir(path.join(dir, 'build'));
    await writeFile(path.join(dir, 'build', 'main.ino.hex'), ':00000001FF\n');
    await writeReceipt(dir, { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: (await sourceSha256(dir)).sha256, artifacts: await collectArtifacts(dir), createdAt: new Date().toISOString() });
    const f = await runCli(['flash', '--cwd', dir], env);
    assert.equal(f.code, 0, JSON.stringify(f.env));
    assert.match(await readFile(fh.plat.log, 'utf8'), /^upload \/dev\/cu\.usbmodem1101 \S*iterx-flash-\S*\/main\.ino\.hex$/m);
    assert.equal(f.env.data.artifact.path, 'build/main.ino.hex');
    assert.equal(f.env.data.bridge.used, false);

    await writeFile(path.join(dir, 'src', 'main.ino'), BLINK + '//x\n');
    const s = await runCli(['flash', '--cwd', dir], env);
    assert.equal(s.env.error.code, 'RECEIPT_STALE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// 真编译（iterb 联网按需装核心到 ~/.iterx/runtime/iterb）只在显式 ITERX_E2E=1 时跑，默认套件保持离线
const E2E = process.env.ITERX_E2E === '1';
test('real compile of Uno blink writes receipt; broken sketch yields structured errors', { skip: E2E ? false : 'set ITERX_E2E=1 (network: iterb installs arduino:avr into ~/.iterx/runtime/iterb)', timeout: 600_000 }, async () => {
  const dir = await makeProject();
  try {
    const t = await runCli(['toolchain', 'ensure', '--cwd', dir]);
    assert.equal(t.code, 0, JSON.stringify(t.env));
    assert.equal(t.env.data.ready, true);

    const b = await runCli(['build', '--cwd', dir]);
    assert.equal(b.code, 0, JSON.stringify(b.env));
    const receipt = JSON.parse(await readFile(path.join(dir, 'build', 'receipt.json'), 'utf8'));
    assert.equal(receipt.fqbn, 'arduino:avr:uno');
    assert.equal(receipt.sourceSha256, (await sourceSha256(dir)).sha256);
    assert.ok(receipt.artifacts.some((a) => a.path === 'build/main.ino.hex' && a.sha256.length === 64 && a.size > 0));
    assert.ok(receipt.size.flash.used > 0 && receipt.size.flash.max === 32256);
    assert.equal((await verifyReceipt(dir, 'arduino-uno')).ok, true);

    await writeFile(path.join(dir, 'src', 'main.ino'), 'void setup(){}\nvoid loop(){ foo(); }\n');
    const bad = await runCli(['build', '--cwd', dir]);
    assert.equal(bad.code, 1);
    assert.equal(bad.env.error.code, 'BUILD_FAILED');
    const e = bad.env.data.errors[0];
    assert.equal(e.file, 'src/main.ino');
    assert.equal(e.line, 2);
    assert.match(e.message, /foo/);
    assert.ok(e.fix);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// ---- 统一板卡表 ----

test('core/boards is the single source: old modules re-export it', () => {
  assert.equal(BOARDS, core.BOARDS);
  assert.equal(fwBoards.FIRMWARE_BOARDS, core.FIRMWARE_BOARDS);
  assert.equal(fwBoards.firmwareBoard, core.firmwareBoard);
  // registry 视图：PlatformIO 板无 fqbn，aliases = desktop routeAliases
  assert.equal(core.firmwareBoard('d1_mini').id, 'esp8266-d1-mini');
  assert.equal('fqbn' in core.firmwareBoard('esp8266-nodemcu'), false);
  assert.equal(resolveBoard('esp8266-nodemcu').fqbn, 'esp8266:esp8266:nodemcuv2');
  // CLI 便捷别名只进 resolveBoard，不进桌面端 routeAliases
  assert.equal(resolveBoard('esp32').id, 'esp32-devkit');
  assert.equal(core.firmwareBoard('esp32'), null);
  assert.equal(resolveBoard('arduino-uno').coreVersion, '1.8.8');
  assert.equal(core.boardFromSelection({ items: [{ id: 'arduino-uno-1e10d27b-a893d4aa-9f-1e54723d' }] }).boardId, 'arduino-uno');
});

test('scaffold table from core/boards matches templates/boards.json', () => {
  const tpl = JSON.parse(readFileSync(new URL('../templates/boards.json', import.meta.url), 'utf8')).boards;
  const table = core.scaffoldBoardTable();
  assert.deepEqual(Object.keys(table).sort(), Object.keys(tpl).sort());
  for (const [id, t] of Object.entries(tpl)) {
    assert.deepEqual(table[id].firmware, t.firmware, `${id} firmware spec`);
    assert.equal(table[id].mcuPartId, t.mcuPartId, `${id} mcuPartId`);
    for (const a of t.aliases) assert.equal(resolveBoard(a)?.id, id, `${id} alias ${a}`);
  }
});

// 漂移门：板卡表、库表、闸门与仿真翻译只来自桌面端导出的 cli-core 生成包；给出桌面端仓时以 --check 重跑导出器，必须逐字节一致。
// 没给出桌面端仓才跳过；给错路径必须失败，而不是悄悄跳过漂移门。
const located = desktopRepo([], process.env);
test('cli-core generated bundle and skill references equal what the desktop exporter renders', { skip: process.env.ITERX_DESKTOP_REPO ? false : 'set ITERX_DESKTOP_REPO=<iterxAI checkout> to run the contract drift gate' }, () => {
  assert.ok(located.repo, located.error);
  const r = spawnSync(process.execPath, exporterArgs(false), { cwd: located.repo, encoding: 'utf8' });
  assert.equal(r.status, 0, `generated contracts are stale against ${located.repo}: ${r.stderr}\nFix: npm run check:contracts -- --write`);
});

test('check-contracts: no default desktop path; a wrong path names its source and the fix', async () => {
  const none = desktopRepo([], {});
  assert.equal(none.repo, null);
  assert.equal(none.exit, 2);
  assert.match(none.error, /--desktop=<iterxAI checkout>.*ITERX_DESKTOP_REPO=<iterxAI checkout>/);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterx-reg-'));
  try {
    const bad = desktopRepo([], { ITERX_DESKTOP_REPO: dir });
    assert.equal(bad.repo, null);
    assert.match(bad.error, /^ITERX_DESKTOP_REPO=.* has no scripts\/export-contracts\.mjs/);
    await mkdir(path.join(dir, 'scripts'), { recursive: true });
    await writeFile(path.join(dir, 'scripts/export-contracts.mjs'), '');
    // 显式参数优先，给错时不退回环境变量。
    assert.match(desktopRepo([`--desktop=${path.join(dir, 'nope')}`], { ITERX_DESKTOP_REPO: dir }).error, /^--desktop=.* has no scripts/);
    assert.equal(desktopRepo([`--desktop=${dir}`], {}).repo, path.resolve(dir));
    assert.deepEqual(exporterArgs(false).slice(-1), ['--check']);
    const env = { ...process.env };
    delete env.ITERX_DESKTOP_REPO;
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/check-contracts.mjs', import.meta.url))], { env, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /desktop repo not given\. Fix: pass --desktop=/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- 共享源码摘要 ----

test('receipt staleness uses the shared source rule: desktop-derived files do not stale it', async () => {
  const dir = await makeProject();
  try {
    await mkdir(path.join(dir, 'build'));
    await writeFile(path.join(dir, 'build', 'main.ino.hex'), ':00000001FF\n');
    const src = await sourceSha256(dir);
    await writeReceipt(dir, { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: src.sha256, sourceDigest: src.sourceDigest, firmwareDigest: src.firmwareDigest, artifacts: await collectArtifacts(dir) });
    // 非源码文件不参与编译摘要
    await writeFile(path.join(dir, 'src', 'metadata.xml'), '<xml/>');
    await writeFile(path.join(dir, 'src', 'metadata.json'), '{}');
    assert.equal((await verifyReceipt(dir, 'arduino-uno')).ok, true);
    // firmware 目标变化 → 过期
    await writeFile(path.join(dir, 'iterx.json'), JSON.stringify({ name: 'blink', firmware: { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno' } }));
    const v = await verifyReceipt(dir, 'arduino-uno');
    assert.equal(v.code, 'RECEIPT_STALE');
    assert.match(v.message, /firmware target/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// ---- 库依赖：桌面端同一份依赖闸门（cli-core），iterb lockedLibraries 版本库

test('dependency gate (shared rules, CLI hints): unlocked registry library, excluded library, architecture, closure, unknown header', async () => {
  const { resolveProjectDependencies, missingHeaders, missingHeaderIssue, dependencyFix, CLI_FIRMWARE_DEPENDENCY_HINTS } = await import('../src/toolchain/libraries.mjs');
  const { firmwareSpecOf } = core;
  const { firmwareLibraryLock, iterbLibraryInstallSpecs } = await import('../src/generated/cli-core.generated.js');
  const uno = firmwareSpecOf('arduino-uno');
  const esp = firmwareSpecOf('esp32-devkit');
  const lock = (id) => firmwareLibraryLock(id);
  // registry 库没锁：LIBRARY_NOT_LOCKED，下一步是 iterx sync
  let r = resolveProjectDependencies('#include <Wire.h>\n#include <DHT.h>\n', uno);
  assert.equal(r.ok, false);
  assert.equal(r.issue.code, 'LIBRARY_NOT_LOCKED');
  assert.match(r.message, /header DHT\.h belongs to firmware library dht-sensor-library but is not locked by the manifest/);
  assert.match(dependencyFix(r.issue), /^run `iterx sync`/);
  // 锁了但闭包不全（DHT → Adafruit Unified Sensor）
  r = resolveProjectDependencies('#include <DHT.h>\n', { ...uno, dependencies: [lock('dht-sensor-library')] });
  assert.equal(r.issue.code, 'CLOSURE_NOT_LOCKED');
  // 锁全：精确闭包，iterb 规格依赖它的在前
  r = resolveProjectDependencies('#include <Adafruit_SSD1306.h>\n', { ...uno, dependencies: ['adafruit-busio', 'adafruit-gfx', 'adafruit-ssd1306'].map(lock) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.specs, ['Adafruit SSD1306@2.5.17', 'Adafruit GFX Library@1.13.0', 'Adafruit BusIO@1.17.4']);
  assert.deepEqual(iterbLibraryInstallSpecs([lock('adafruit-busio'), lock('adafruit-ssd1306'), lock('adafruit-gfx')]), { ok: true, specs: r.specs });
  // 排除名单：LiquidCrystal_I2C 不是可用库，提示指向 CLI 命令
  r = resolveProjectDependencies('#include <LiquidCrystal_I2C.h>\n', uno);
  assert.equal(r.issue.code, 'LIBRARY_EXCLUDED');
  assert.ok(r.message.includes(CLI_FIRMWARE_DEPENDENCY_HINTS.recommendedLibraries) || r.message.includes(CLI_FIRMWARE_DEPENDENCY_HINTS.directDriver), r.message);
  assert.doesNotMatch(r.message, /get_catalog_part|get_agent_rules/, 'no desktop tool names in CLI hints');
  // GPL 库只提醒不拦截：锁上就和其他 registry 库一样放行
  r = resolveProjectDependencies('#include <AccelStepper.h>\n', { ...uno, dependencies: [lock('accelstepper')] });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.specs, [`AccelStepper@${lock('accelstepper').version}`]);
  // 架构不符：Servo 不支持 ESP32
  r = resolveProjectDependencies('#include <Servo.h>\n', { ...esp, dependencies: [lock('servo')] });
  assert.equal(r.issue.code, 'ARCHITECTURE_UNSUPPORTED');
  // 跨芯片 builtin：ESP8266 的 Servo.h 在 Uno 上没有，registry 没有锁时如实指出
  // registry 不认识的头：写入期延后给编译器证明；编译器报缺失后成为 HEADER_UNAVAILABLE
  r = resolveProjectDependencies('#include <Foo.h>\n', uno);
  assert.equal(r.ok, true);
  assert.deepEqual(missingHeaders('x.ino:2:10: fatal error: Foo.h: No such file or directory\nfoo.cpp:1:1: fatal error: Foo.h: No such file or directory'), ['Foo.h']);
  const missing = missingHeaderIssue('#include <Foo.h>\n', uno, ['Foo.h']);
  assert.equal(missing.issue.code, 'HEADER_UNAVAILABLE');
  assert.match(missing.message, /header Foo\.h is absent from the trusted toolchain for arduino-uno/);
});

test('sync locks registry libraries named by #include (with closure) and keeps selection driver locks', async () => {
  const dir = await makeProject('#include <Wire.h>\n#include <U8g2lib.h>\n#include <DHT.h>\nvoid setup(){}\nvoid loop(){}\n');
  try {
    await mkdir(path.join(dir, 'docs'));
    await writeFile(path.join(dir, 'docs', '01-selection.json'), JSON.stringify({ items: [{ source: 'catalog', id: 'arduino-uno-1e10d27b-a893d4aa-9f-1e54723d', instance_id: 'U1', qty: 1, firmware_board_id: 'arduino-uno' }, { source: 'catalog', id: 'x', instance_id: 'M1', qty: 1, driver_library: { name: 'Adafruit SSD1306' } }], connections: [] }));
    const s = await runCli(['sync', '--cwd', dir]);
    assert.equal(s.code, 0, JSON.stringify(s.env));
    const deps = JSON.parse(await readFile(path.join(dir, 'iterx.json'), 'utf8')).firmware.dependencies;
    // 规范顺序（cli-core canonicalFirmwareDependencies，与桌面写入方一致）：根库按 id 排、依赖在前，与方案条目和 #include 的先后无关
    assert.deepEqual(deps.map((d) => d.id), ['adafruit-busio', 'adafruit-gfx', 'adafruit-ssd1306', 'adafruit-unified-sensor', 'dht-sensor-library', 'u8g2']);
    // 排除名单的头：sync 不能补锁，如实写进 skipped
    await writeFile(path.join(dir, 'src', 'main.ino'), '#include <LiquidCrystal_I2C.h>\nvoid setup(){}\nvoid loop(){}\n');
    const s2 = await runCli(['sync', '--cwd', dir]);
    const skipped = s2.env.warnings.find((x) => x.code === 'DEPENDENCY_UNDECLARED'); // sync 的 skipped 以警告交回
    assert.match(skipped.message, /LiquidCrystal I2C, which is not an available firmware library/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('build: an unlocked registry library fails before compiling (DEPENDENCY_UNDECLARED → iterx sync); ensure installs the locked closure into the iterb version store; build passes them as lockedLibraries', async () => {
  const dir = await makeProject('#include <DHT.h>\nvoid setup(){}\nvoid loop(){}\n');
  const fh = await fakeHome();
  const index = await fakeLibraryIndex(fh.home, [{ name: 'DHT sensor library', version: '1.4.7', header: 'DHT.h' }, { name: 'Adafruit Unified Sensor', version: '1.1.15', header: 'Adafruit_Sensor.h' }]);
  try {
    const env = { ITERX_HOME: fh.home };
    const b = await runCli(['build', '--cwd', path.join(dir, 'src')], env); // 从子目录向上找项目根
    assert.equal(b.code, 1, JSON.stringify(b.env));
    assert.equal(b.env.error.code, 'DEPENDENCY_UNDECLARED');
    assert.equal(b.env.error.details.issue.code, 'LIBRARY_NOT_LOCKED');
    assert.match(b.env.error.fix, /^run `iterx sync`/);
    assert.equal(existsSync(fh.plat.log), false, 'the gate fails before iterb compiles anything');

    const manifest = JSON.parse(await readFile(path.join(dir, 'iterx.json'), 'utf8'));
    const { declareRegisteredFirmwareDependencies } = await import('../src/generated/cli-core.generated.js');
    manifest.firmware = { ...core.firmwareSpecOf('arduino-uno'), ...manifest.firmware };
    await writeFile(path.join(dir, 'iterx.json'), JSON.stringify(declareRegisteredFirmwareDependencies('#include <DHT.h>\n', manifest).manifest));

    const t = await runCli(['toolchain', 'ensure', '--check', '--cwd', dir], env);
    assert.equal(t.env.error.code, 'LIBRARY_MISSING');
    assert.deepEqual(t.env.data.missing.map((m) => `${m.id}@${m.version}`), ['DHT sensor library@1.4.7', 'Adafruit Unified Sensor@1.1.15']);
    assert.equal(index.hits.length, 0, '--check downloads nothing');
    const i = await runCli(['toolchain', 'ensure', '--source', 'firmware', '--cwd', dir], env);
    assert.equal(i.code, 0, JSON.stringify(i.env));
    assert.deepEqual(i.env.data.installed, ['DHT sensor library@1.4.7', 'Adafruit Unified Sensor@1.1.15']);
    assert.deepEqual(i.env.data.libraries, [{ name: 'DHT sensor library', version: '1.4.7', installed: true }, { name: 'Adafruit Unified Sensor', version: '1.1.15', installed: true }]);
    // 版本库布局：libraries/<名称>/<版本>/
    assert.ok(existsSync(path.join(fh.home, 'runtime', 'iterb', 'libraries', 'DHT_sensor_library', '1.4.7')) || existsSync(path.join(fh.home, 'runtime', 'iterb', 'libraries', 'DHT sensor library', '1.4.7')));
    const again = await runCli(['build', '--cwd', dir], env);
    assert.equal(again.code, 0, JSON.stringify(again.env));
    assert.deepEqual(again.env.data.toolchain.lockedLibraries, ['DHT sensor library@1.4.7', 'Adafruit Unified Sensor@1.1.15']);
    assert.deepEqual(again.env.data.toolchain.libraries.map((l) => `${l.name}@${l.version}`), ['DHT sensor library@1.4.7']);
    // 许可证提醒（只提醒、不拦截）：板卡核心 + 实际链接的第三方库，每类一句分发义务
    const lic = again.env.data.licenses;
    assert.deepEqual(lic.items.map((x) => [x.kind, x.id, x.version, x.license, x.licenseClass]), [
      ['core', 'arduino-avr-core', '1.8.8', 'LGPL-2.1-or-later', 'lgpl'],
      ['library', 'dht-sensor-library', '1.4.7', 'MIT', 'permissive'],
    ]);
    assert.deepEqual(lic.obligations.map((o) => o.licenseClass), ['permissive', 'lgpl']);
    assert.match(lic.note, /不分发/);
    // 人话输出（非 --json）末行指向 licenses 字段
    let human = '';
    const humanIo = { stdout: { write: (x) => { human += x; } }, stderr: { write: () => {} } };
    assert.equal(await main(['build', '--cwd', dir], humanIo, gateEnv(['build'], { ...process.env, ITERX_NO_BRIDGE: '1', ...env })), 0);
    assert.match(human, /用到 1 个开源库，其中 GPL 0 个，分发前请看 licenses/);
  } finally { await index.close(); await rm(dir, { recursive: true, force: true }); await rm(fh.home, { recursive: true, force: true }); }
});

test('build: a header the toolchain does not have becomes the shared HEADER_UNAVAILABLE issue, not a raw compiler error', async () => {
  const dir = await makeProject('#include <NotAThing.h>\nvoid setup(){}\nvoid loop(){}\n');
  const fh = await fakeHome();
  try {
    const b = await runCli(['build', '--cwd', dir], { ITERX_HOME: fh.home });
    assert.equal(b.code, 1, JSON.stringify(b.env));
    assert.equal(b.env.error.code, 'DEPENDENCY_UNDECLARED');
    assert.equal(b.env.error.details.issue.code, 'HEADER_UNAVAILABLE');
    assert.match(b.env.error.message, /NotAThing\.h is absent from the trusted toolchain for arduino-uno/);
  } finally { await rm(dir, { recursive: true, force: true }); await rm(fh.home, { recursive: true, force: true }); }
});

/** 真 iterb 的工具链/库缓存：E2E 复用本机 ITERB_HOME（默认 ~/.iterx/runtime/iterb），不每次重下。 */
const E2E_ITERB_HOME = process.env.ITERB_HOME ?? path.join(os.homedir(), '.iterx', 'runtime', 'iterb');

test('real compile of the dht-oled template (locked libraries in the iterb version store)', { skip: E2E ? false : 'set ITERX_E2E=1 (network: iterb installs the core and the dht-oled libraries)', timeout: 900_000 }, async () => {
  const dir = path.join(await mkdtemp(path.join(os.tmpdir(), 'iterx-dht-')), 'dht');
  try {
    const c = await runCli(['create', dir, '--recipe', 'dht-oled', '--board', 'arduino-uno'], { ITERB_HOME: E2E_ITERB_HOME });
    assert.equal(c.code, 0, JSON.stringify(c.env));
    const t = await runCli(['toolchain', 'ensure', '--source', 'firmware', '--cwd', dir], { ITERB_HOME: E2E_ITERB_HOME });
    assert.equal(t.code, 0, JSON.stringify(t.env));
    const b = await runCli(['build', '--cwd', path.join(dir, 'src')], { ITERB_HOME: E2E_ITERB_HOME });
    assert.equal(b.code, 0, JSON.stringify(b.env));
    const names = b.env.data.toolchain.libraries.map((l) => l.name);
    for (const n of ['DHT sensor library', 'Adafruit SSD1306', 'Adafruit GFX Library']) assert.ok(names.includes(n), n);
    assert.ok(b.env.data.artifacts.some((a) => a.path === 'build/main.ino.hex'));
  } finally { await rm(path.dirname(dir), { recursive: true, force: true }); }
});

test('real sync + build of an ESP32 project using U8g2 + WiFiManager (the desktop accepts the same locks)', { skip: E2E ? false : 'set ITERX_E2E=1 (network: iterb installs esp32:esp32, U8g2 and WiFiManager)', timeout: 1_800_000 }, async () => {
  const dir = path.join(await mkdtemp(path.join(os.tmpdir(), 'iterx-wm-')), 'wm');
  try {
    const c = await runCli(['create', dir, '--recipe', 'blink', '--board', 'esp32-devkit'], { ITERB_HOME: E2E_ITERB_HOME });
    assert.equal(c.code, 0, JSON.stringify(c.env));
    await writeFile(path.join(dir, 'src', 'main.ino'), '#include <WiFiManager.h>\n#include <U8g2lib.h>\n#include <Wire.h>\nU8G2_SSD1306_128X64_NONAME_F_HW_I2C u8g2(U8G2_R0);\nWiFiManager wm;\nvoid setup(){ u8g2.begin(); wm.autoConnect("iterx"); }\nvoid loop(){}\n');
    const s = await runCli(['sync', '--cwd', dir], { ITERB_HOME: E2E_ITERB_HOME });
    assert.equal(s.code, 0, JSON.stringify(s.env));
    const deps = JSON.parse(await readFile(path.join(dir, 'iterx.json'), 'utf8')).firmware.dependencies.map((d) => d.id).sort();
    assert.deepEqual(deps, ['u8g2', 'wifimanager']);
    const b = await runCli(['build', '--cwd', dir], { ITERB_HOME: E2E_ITERB_HOME });
    assert.equal(b.code, 0, JSON.stringify(b.env).slice(0, 4000));
    assert.deepEqual(b.env.data.toolchain.lockedLibraries.sort(), ['U8g2@2.36.19', 'WiFiManager@2.0.17']);
  } finally { await rm(path.dirname(dir), { recursive: true, force: true }); }
});

// ---------- 子进程监管、端口身份、代理配置、项目写锁

test('core/process: a timeout is a hard bound — the whole process tree is killed, TERM-ignoring trees get SIGKILL, orphans holding pipes do not block', { skip: process.platform === 'win32' ? 'POSIX sh' : false }, async () => {
  const { run, liveChildren } = await import('../src/core/process.mjs');
  let t = Date.now();
  const r = await run('sh', ['-c', 'sleep 6; true'], { timeoutMs: 1000 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - t < 4000, `returned after ${Date.now() - t} ms`);
  t = Date.now();
  const stubborn = await run('sh', ['-c', 'trap "" TERM; sleep 8 & wait; true'], { timeoutMs: 500 });
  assert.equal(stubborn.timedOut, true);
  assert.ok(Date.now() - t < 6500, `TERM-ignoring tree returned after ${Date.now() - t} ms`);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterx-proc-'));
  try {
    const pidFile = path.join(dir, 'pid');
    t = Date.now();
    const held = await run('sh', ['-c', `(sleep 9 & echo $! > "${pidFile}"; wait) & echo hi`]);
    assert.equal(held.stdout, 'hi\n');
    assert.ok(Date.now() - t < 2000, 'a grandchild holding stdout must not block the result');
    await new Promise((res) => setTimeout(res, 100));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), /ESRCH/, 'orphaned grandchild was killed');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    assert.equal((await run('sleep', ['5'], { signal: ac.signal })).aborted, true);
    const missing = await run(path.join(dir, 'nope'), []);
    assert.equal(missing.code, null); assert.equal(missing.error.code, 'ENOENT');
    assert.equal(liveChildren(), 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('flash: an upload that hits the timeout is reported as FLASH_TIMEOUT (killed), not a generic failure', async () => {
  const { uploadFailure } = await import('../src/commands/flash.mjs');
  const t = uploadFailure({ code: null, timedOut: true, stdout: 'Uploading...', stderr: '', durationMs: 300_000 }, '/dev/x', { online: false });
  assert.equal(t.error.code, 'FLASH_TIMEOUT');
  assert.match(t.error.message, /killed/);
  assert.match(t.error.fix, /iterx flash/);
  assert.equal(uploadFailure({ code: 1, timedOut: false, stdout: '', stderr: 'stk500_recv(): programmer is not responding' }, '/dev/x', {}).error.code, 'FLASH_FAILED');
});

test('pickPort: flash refuses to auto-select a single port whose board identity is ambiguous (CH340); devices/monitor still pick it', () => {
  const nano = resolveBoard('arduino-nano-new');
  const ports = [toPort({ address: '/dev/cu.wchusbserial1', protocol: 'serial', vid: '0x1A86', pid: '0x7523', boards: [] }, nano)];
  assert.equal(ports[0].matchesProject, null, 'CH340 could be several boards');
  const refused = pickPort(ports, 'auto', nano, { requireVerified: true });
  assert.equal(refused.error.error.code, 'BOARD_UNVERIFIED');
  assert.match(refused.error.error.fix, /iterx flash --port \/dev\/cu\.wchusbserial1/);
  assert.equal(pickPort(ports, 'auto', nano).port, '/dev/cu.wchusbserial1', 'monitor/devices keep the old behaviour');
  assert.equal(pickPort(ports, '/dev/cu.wchusbserial1', nano, { requireVerified: true }).port, '/dev/cu.wchusbserial1', 'an explicit --port is the user\'s decision');
});

test('build: concurrent local builds serialize on the project write lock; the receipt digest is the staged bytes', async () => {
  const dir = await makeProject();
  const home = await tmpHome();
  try {
    const { stageSketch } = await import('../src/toolchain/project.mjs');
    const staged = await stageSketch(dir);
    try {
      const bytes = await readFile(path.join(staged.sketchDir, 'main.ino'));
      assert.equal(staged.source.sourceDigest, (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex'));
      assert.equal(staged.source.firmwareDigest, (await sourceSha256(dir)).firmwareDigest);
    } finally { await staged.cleanup(); }
    await fakeIterbPlatform(home);
    const env = { ITERX_HOME: home };
    const [a, b] = await Promise.all([runCli(['build', '--cwd', dir], env), runCli(['build', '--cwd', dir], env)]);
    assert.equal(a.code, 0, JSON.stringify(a.env)); assert.equal(b.code, 0, JSON.stringify(b.env));
    assert.equal((await verifyReceipt(dir, 'arduino-uno')).ok, true);
    assert.equal(existsSync(path.join(dir, '.iterx', 'project.lock')), false, 'lock released');
  } finally { await rm(dir, { recursive: true, force: true }); await rm(home, { recursive: true, force: true }); }
});

test('interruption: follows an outer signal without hooking process signals, otherwise turns Ctrl+C into an abort once', async () => {
  const { interruption } = await import('../src/core/process.mjs');
  const outer = new AbortController();
  const before = process.listenerCount('SIGINT');
  const a = interruption(outer.signal);
  assert.equal(process.listenerCount('SIGINT'), before, 'an outer signal owns cancellation: no process listener');
  outer.abort('SIGTERM');
  assert.equal(a.signal.aborted, true);
  assert.equal(a.signal.reason, 'SIGTERM');
  a.dispose();

  const b = interruption(undefined);
  assert.equal(process.listenerCount('SIGINT'), before + 1);
  process.emit('SIGINT', 'SIGINT');
  assert.equal(b.signal.aborted, true);
  assert.equal(b.signal.reason, 'SIGINT');
  b.dispose();
  assert.equal(process.listenerCount('SIGINT'), before, 'listeners are removed after use');
});

test('CLI-058: stageSketch, sync, check, build and sim support project-local src/*.h/*.hpp/*.c/*.cpp while still rejecting nonexistent headers', async (t) => {
  const dir = await makeProject('#include <Arduino.h>\n#include "xuanji_glyphs.h"\n#include "utils.h"\nvoid setup() {}\nvoid loop() {}\n');
  const home = await tmpHome();
  try {
    await mkdir(path.join(dir, 'docs'), { recursive: true });
    await writeFile(path.join(dir, 'docs', '01-selection.json'), JSON.stringify({
      version: '1.3.0',
      items: [{ source: 'catalog', id: 'arduino-uno-r3-board', instance_id: 'U1', qty: 1, firmware_board_id: 'arduino-uno' }],
    }, null, 2));
    await writeFile(path.join(dir, 'src', 'xuanji_glyphs.h'), '#pragma once\nstatic const int GLYPH_COUNT = 306;\n');
    // utils.h deliberately shares a filename with a registry/excluded header: quoted local #include "utils.h" must resolve to src/utils.h, not external library gates
    await writeFile(path.join(dir, 'src', 'utils.h'), '#pragma once\nint xuanjiHelper();\n');
    await writeFile(path.join(dir, 'src', 'utils.cpp'), '#include "utils.h"\nint xuanjiHelper() { return 42; }\n');
    await fakeIterbPlatform(home);
    const env = { ITERX_HOME: home };

    const { stageSketch } = await import('../src/toolchain/project.mjs');
    const staged = await stageSketch(dir);
    try {
      assert.equal(existsSync(path.join(staged.sketchDir, 'xuanji_glyphs.h')), true, 'stageSketch must stage src/xuanji_glyphs.h');
      assert.equal(existsSync(path.join(staged.sketchDir, 'utils.h')), true, 'stageSketch must stage src/utils.h');
      assert.equal(existsSync(path.join(staged.sketchDir, 'utils.cpp')), true, 'stageSketch must stage src/utils.cpp');
      assert.deepEqual(staged.ignored, [], 'companion C/C++ headers and sources must not be ignored');
    } finally {
      await staged.cleanup();
    }

    const synced = await runCli(['sync', '--cwd', dir], env);
    assert.equal(synced.code, 0, JSON.stringify(synced.env));
    assert.deepEqual(synced.env.data.skipped ?? [], [], 'sync must not treat local src/utils.h as a missing or excluded external library');

    const { makeFakeRuntime } = await import('./helpers/fake-runtime.mjs');
    const { verificationRun } = await import('./helpers/fake-bridge.mjs');
    const { stopRuntime } = await import('../src/bridge/runtime.mjs');
    const rt = await makeFakeRuntime({ version: '9.9.9' });
    try {
      rt.scriptIpc(home, {
        'project:open': { value: { ok: true } },
        'project:verify': {
          value: {
            requestId: '$requestId',
            changedFiles: ['.iterx/verification/project.json'],
            run: verificationRun('project', 'passed'),
          },
        },
      });
      const checked = await runCli(['check', '--project', dir], { ...env, ITERX_RUNTIME_DIR: rt.dir });
      assert.equal(checked.code, 0, JSON.stringify(checked.env));
    } finally {
      await stopRuntime({ ...env, ITERX_RUNTIME_DIR: rt.dir });
      rt.cleanup();
    }

    const built = await runCli(['build', '--local', '--cwd', dir], env);
    assert.equal(built.code, 0, JSON.stringify(built.env));
    assert.equal(built.env.ok, true);
    assert.equal((built.env.warnings ?? []).some((w) => w.code === 'SOURCE_FILES_IGNORED'), false);
    assert.equal((await verifyReceipt(dir, 'arduino-uno')).ok, true);

    // Editing a companion header must mark the receipt stale before flash
    await writeFile(path.join(dir, 'src', 'xuanji_glyphs.h'), '#pragma once\nstatic const int GLYPH_COUNT = 307;\n');
    assert.equal((await verifyReceipt(dir, 'arduino-uno')).code, 'RECEIPT_STALE');

    // Sim run on project with local headers must also pass dependency gate and stage companion files
    const { cp } = await import('node:fs/promises');
    const simDir = path.join(await mkdtemp(path.join(os.tmpdir(), 'iterx-cli058-sim-')), 'proj');
    await cp(new URL('./fixtures/nano-button-counter/', import.meta.url), simDir, { recursive: true });
    await writeFile(path.join(simDir, 'src', 'xuanji_glyphs.h'), '#pragma once\n#define XUANJI_READY 1\n');
    await writeFile(path.join(simDir, 'src', 'utils.h'), '#pragma once\n');
    const origIno = await readFile(path.join(simDir, 'src', 'main.ino'), 'utf8');
    await writeFile(path.join(simDir, 'src', 'main.ino'), `#include "xuanji_glyphs.h"\n#include "utils.h"\n${origIno}`);
    const { fakeSimulation } = await import('./helpers/fake-iterb-sim.mjs');
    const fakeSim = fakeSimulation({ serial: 'ok\n' });
    t.after(fakeSim.restore);
    const simRes = await runCli(['sim', 'run', '--duration', '200ms', '--local', '--cwd', simDir], env);
    assert.equal(simRes.code, 0, JSON.stringify(simRes.env));
    await rm(path.dirname(simDir), { recursive: true, force: true });

    // Nonexistent header in src/main.ino MUST still fail with DEPENDENCY_UNDECLARED (HEADER_UNAVAILABLE)
    await writeFile(path.join(dir, 'src', 'main.ino'), '#include <Arduino.h>\n#include "xuanji_glyphs.h"\n#include "definitely_missing_header.h"\nvoid setup() {}\nvoid loop() {}\n');
    const bad = await runCli(['build', '--local', '--cwd', dir], env);
    assert.notEqual(bad.code, 0);
    assert.equal(bad.env.error.code, 'DEPENDENCY_UNDECLARED');
    assert.equal(bad.env.error.details.issue.code, 'HEADER_UNAVAILABLE');
    assert.equal(bad.env.error.details.issue.include, 'definitely_missing_header.h');
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('perf/track1: stageSketch uses fixed .iterx/stage/main, preserves mtime on unchanged bytes, prunes removed companions, and maps Windows/POSIX paths', async () => {
  const dir = await makeProject('#include "sub/helper.h"\nvoid setup(){}\nvoid loop(){}\n');
  try {
    await mkdir(path.join(dir, 'src', 'sub'), { recursive: true });
    await writeFile(path.join(dir, 'src', 'sub', 'helper.h'), '#pragma once\nint h();\n');
    await writeFile(path.join(dir, 'src', 'sub', 'helper.cpp'), '#include "helper.h"\nint h(){ return 1; }\n');

    const { stageSketch } = await import('../src/toolchain/project.mjs');
    const s1 = await stageSketch(dir);
    assert.match(s1.sketchDir.replaceAll('\\', '/'), /\.iterx\/stage\/main$/);
    const mainFile = path.join(s1.sketchDir, 'main.ino');
    const helperFile = path.join(s1.sketchDir, 'sub', 'helper.h');
    const past = new Date(Date.now() - 60_000);
    await utimes(mainFile, past, past);
    await utimes(helperFile, past, past);
    const m1 = (await stat(mainFile)).mtimeMs;
    const h1 = (await stat(helperFile)).mtimeMs;
    await s1.cleanup();
    assert.equal(existsSync(mainFile), true, 'cleanup() keeps .iterx/stage for incremental hits');

    // Second stage with identical bytes must NOT rewrite files (mtime preserved)
    const s2 = await stageSketch(dir);
    assert.equal((await stat(mainFile)).mtimeMs, m1);
    assert.equal((await stat(helperFile)).mtimeMs, h1);

    // mapFile handles forward/backslashes and Windows case differences
    assert.equal(s2.mapFile(`${s2.sketchDir.replaceAll('/', '\\')}\\sub\\helper.cpp`), 'src/sub/helper.cpp');
    if (process.platform === 'win32') {
      assert.equal(s2.mapFile(`${s2.sketchDir.toUpperCase()}/main.ino`), 'src/main.ino');
    }

    // Removing companion files prunes stale files & empty subdirectories
    await rm(path.join(dir, 'src', 'sub'), { recursive: true, force: true });
    await writeFile(path.join(dir, 'src', 'main.ino'), 'void setup(){}\nvoid loop(){}\n');
    const s3 = await stageSketch(dir);
    assert.equal(existsSync(path.join(s3.sketchDir, 'sub')), false, 'empty stale subdir must be pruned');
    assert.ok((await stat(mainFile)).mtimeMs > m1, 'modified main.ino gets updated');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('perf/track1: build uses fixed .iterx/build, skips recompile/link on no-change rebuild, keeps internal files out of build/, and --with-sim passes deviceBuild', async (t) => {
  const dir = await makeProject();
  const home = await tmpHome();
  try {
    const plat = await fakeIterbPlatform(home);
    const env = { ITERX_HOME: home };

    const b1 = await runCli(['build', '--local', '--cwd', dir], env);
    assert.equal(b1.code, 0, JSON.stringify(b1.env));
    assert.equal(existsSync(path.join(dir, '.iterx', 'build', 'link.stamp.json')), true);
    assert.equal(existsSync(path.join(dir, '.iterx', 'device-build.json')), true);
    // build/ must only contain firmware artifacts + receipt.json, never .iterx/build internals
    for (const internal of ['build.options.json', 'link.stamp.json', 'compile_commands.json', 'includes.cache.json']) {
      assert.equal(existsSync(path.join(dir, 'build', internal)), false, `build/ must not contain ${internal}`);
    }
    const logAfterFirst = await readFile(plat.log, 'utf8');
    assert.match(logAfterFirst, /^compile /m);
    assert.match(logAfterFirst, /^link /m);

    // Second build with no changes: zero compile and zero link calls (link.stamp.json skipped link!)
    await writeFile(plat.log, '');
    const b2 = await runCli(['build', '--local', '--cwd', dir], env);
    assert.equal(b2.code, 0, JSON.stringify(b2.env));
    const logAfterSecond = await readFile(plat.log, 'utf8');
    assert.equal(/^compile /m.test(logAfterSecond), false, `expected 0 compiles on no-change rebuild, got:\n${logAfterSecond}`);
    assert.equal(/^link /m.test(logAfterSecond), false, `expected link skipped on no-change rebuild, got:\n${logAfterSecond}`);

    // --with-sim runs prepareSimulation in the same process with deviceBuild
    const { fakeSimulation } = await import('./helpers/fake-iterb-sim.mjs');
    const fakeSim = fakeSimulation({ serial: 'ok\n' });
    t.after(fakeSim.restore);
    const b3 = await runCli(['build', '--local', '--with-sim', '--cwd', dir], env);
    assert.equal(b3.code, 0, JSON.stringify(b3.env));
    assert.equal(b3.env.data.sim.prepared, true);
    assert.equal(b3.env.data.sim.engine, 'avr8js');
    const prep = fakeSim.calls.find((c) => c.kind === 'prepare');
    assert.ok(prep, 'prepareSimulation must be called by --with-sim');
    assert.ok(prep.req.deviceBuild?.identity?.schema, 'deviceBuild must be passed to prepareSimulation');
    assert.match(prep.req.buildDir.replaceAll('\\', '/'), /\.iterx\/sim\/build$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
