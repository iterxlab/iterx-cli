/**
 * [INPUT]: 依赖 node:test、临时项目样本及 project 模块。
 * [OUTPUT]: 验证项目加载、摘要、同步、状态和规则命令、网表写边界（cli-core 序列化、剥离 part_model/part_pins、旧 pins 端点 id 与桌面一致）
 *           与接线 v2 迁移入口（project/migrate：一次升级、备份、warning、二次零变更；iterx sync 锁内迁移）（校验改由引擎统一验收，见 verify.test.mjs）。
 * [POS]: test 的项目格式回归；使用隔离目录保存测试文件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
// project 模块测试：loadProject、digest、sync、status、rules 命令、网表边界与接线 v2 迁移（fixtures: blink-uno 合法 / nano-button-counter 旧接线格式）。
// iterx check 的判定已改由 IterxAI 引擎的统一验收给出（verify project），本地规则引擎 src/project/check.mjs 已删除（设计一）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, writeFile, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProject, receiptFreshness, sourceSha256 } from '../src/project/load.mjs';
import { selectionConnectionSourceDigest } from '../src/generated/cli-core.generated.js';
import { planSync } from '../src/project/sync.mjs';
import { main } from '../src/cli.mjs';
import { gateEnv } from './helpers/auth.mjs';

const FIX = fileURLToPath(new URL('./fixtures/', import.meta.url));
const BLINK = join(FIX, 'blink-uno');
const NANO = join(FIX, 'nano-button-counter');

async function copyFixture(dir) {
  const t = await mkdtemp(join(tmpdir(), 'iterx-proj-'));
  await cp(dir, t, { recursive: true });
  return t;
}
async function cli(args) {
  let out = '', err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main([...args, '--json'], io, gateEnv(args, {}));
  return { code, env: JSON.parse(out), err };
}

test('selection digest (cli-core) ignores order, layout and updated_at', () => {
  const a = { items: [{ id: 'x', qty: 1 }, { id: 'y', qty: 2 }], updated_at: '1' };
  const b = { items: [{ id: 'y', qty: 2 }, { id: 'x', qty: 1 }], updated_at: '2', layout: {} };
  assert.equal(selectionConnectionSourceDigest(a), selectionConnectionSourceDigest(b));
  assert.match(selectionConnectionSourceDigest(a), /^fnv1a64:[a-f0-9]{16}$/);
  assert.notEqual(selectionConnectionSourceDigest(a), selectionConnectionSourceDigest({ ...a, items: [{ id: 'x', qty: 2 }, { id: 'y', qty: 2 }] }));
});

test('loadProject finds root from subdirectory and returns null outside', async () => {
  const p = await loadProject(join(BLINK, 'src'));
  assert.equal(p.root, BLINK);
  assert.equal(p.manifest.data.name, 'blink-uno');
  assert.ok(p.firmware.raw.includes('void setup'));
  assert.equal(p.receipt.exists, false);
  assert.equal(await loadProject(tmpdir()), null);
});

test('receipt freshness: fresh then stale after source edit', async () => {
  const dir = await copyFixture(BLINK);
  let p = await loadProject(dir);
  await mkdir(join(dir, 'build'), { recursive: true });
  await writeFile(join(dir, 'build/receipt.json'), JSON.stringify({ boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: await sourceSha256(p), artifacts: [], createdAt: 'now' }));
  p = await loadProject(dir);
  assert.equal((await receiptFreshness(p)).state, 'fresh');
  await writeFile(join(dir, 'src/main.ino'), p.firmware.raw + '\n// edit\n');
  p = await loadProject(dir);
  assert.equal((await receiptFreshness(p)).state, 'stale');
});

test('sync recomputes digest and manifest firmware', async () => {
  const dir = await copyFixture(BLINK);
  const sel = JSON.parse(await readFile(join(dir, 'docs/01-selection.json'), 'utf8'));
  sel.items[1].qty = 2;
  await writeFile(join(dir, 'docs/01-selection.json'), JSON.stringify(sel));
  const man = JSON.parse(await readFile(join(dir, 'iterx.json'), 'utf8'));
  man.firmware = null;
  await writeFile(join(dir, 'iterx.json'), JSON.stringify(man));

  const dry = await cli(['sync', '--dry-run', '--cwd', dir]);
  assert.equal(dry.code, 0);
  assert.equal(dry.env.data.changes.length, 3, JSON.stringify(dry.env.data.changes)); // digest + selection.updated_at（内容变了）+ firmware；非旧格式项目没有迁移项
  assert.deepEqual(planSync(await loadProject(dir)).changes.length, 3); // dry-run wrote nothing

  const res = await cli(['sync', '--cwd', dir]);
  assert.equal(res.code, 0);
  assert.deepEqual(res.env.data.written.sort(), ['board/netlist.json', 'docs/01-selection.json', 'iterx.json']);
  assert.equal(res.env.warnings.some((w) => w.code === 'PROJECT_WIRING_MIGRATED'), false, 'a selection edit is not a wiring migration');
  const after = await loadProject(dir);
  assert.equal(after.manifest.data.firmware.fqbn, 'arduino:avr:uno');
  assert.equal(after.netlist.data.source.selectionDigest, selectionConnectionSourceDigest(sel));
  assert.equal(planSync(after).changes.length, 0);
});

test('selection version/updated_at: sync stamps what the desktop schema rejects', async () => {
  const dir = await copyFixture(BLINK);
  const file = join(dir, 'docs/01-selection.json');
  const sel = JSON.parse(await readFile(file, 'utf8'));
  delete sel.version; delete sel.updated_at;
  sel.selection_mode = 'catalog_resolved';
  sel.title = 'hand-written extra key';
  await writeFile(file, JSON.stringify(sel));
  const res = await cli(['sync', '--cwd', dir]);
  assert.equal(res.code, 0);
  assert.ok(res.env.data.written.includes('docs/01-selection.json'));
  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(after.version, '1.3.0');
  assert.match(after.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal('selection_mode' in after, false);
  assert.deepEqual(Object.keys(after).slice(-2), ['version', 'updated_at']); // 键序同桌面端 parse 输出
  assert.equal(after.title, 'hand-written extra key'); // 未知键不自动删（可能是用户数据）
  // 已合规且内容未变：sync 不改 updated_at
  delete after.title;
  await writeFile(file, JSON.stringify(after));
  assert.equal(planSync(await loadProject(dir)).changes.length, 0);
  // 非 UTC/非 ISO 的 updated_at 也算非法（zod .datetime() 只认 Z 结尾）：sync 重新写成合规格式
  await writeFile(file, JSON.stringify({ ...after, updated_at: '2026-10-07 12:00' }));
  assert.ok(planSync(await loadProject(dir)).changes.length > 0);
});

test('status command summary', async () => {
  const r = await cli(['status', '--cwd', BLINK]);
  assert.equal(r.code, 0);
  assert.equal(r.env.data.name, 'blink-uno');
  assert.equal(r.env.data.board.boardId, 'arduino-uno');
  assert.equal(r.env.data.netlist.source, 'fresh');
  assert.equal(r.env.data.receipt.state, 'missing');
  assert.equal(r.env.data.selection.items, 3);
});

test('rules command topics', async () => {
  for (const t of ['overview', 'selection', 'netlist', 'firmware', 'design', 'assembly', 'hardware-design', 'firmware-simulation', 'project-delivery', 'board-delivery']) {
    const r = await cli(['rules', t]);
    assert.equal(r.code, 0, t);
    assert.ok(r.env.data.content.length > 100);
    assert.equal(r.env.data.text, undefined);
  }
  const designRule = (await cli(['rules', 'design'])).env.data.content;
  for (const key of ['pinAssignment', 'digitalInputs', 'digitalOutputs', 'simulationTests', 'startup', 'withinMs', 'judge', 'effect', 'differsFromControl', 'between', 'productForm', 'boardOutline']) {
    assert.ok(designRule.includes(key), `rules design missing ${key}`);
  }
  const assemblyRule = (await cli(['rules', 'assembly'])).env.data.content;
  for (const key of ['export function build(parameters, facts)', "import * as r from 'replicad'", 'iterx/joints', 'makePrintableThread', 'design/mounting.json', 'design/mechanical-relations.json', 'INSTALLATION_INTENT_MANAGED', 'user-design', 'printed-thread', 'snap-fit', 'captive', 'design/enclosure-intent.json', 'iterx assembly']) {
    assert.ok(assemblyRule.includes(key), `rules assembly missing ${key}`);
  }
  // 规则正文来自桌面端生成的同一份（host:cli 视角，工具名已换成 CLI 命令）
  const { readFileSync } = await import('node:fs');
  const generated = (f) => readFileSync(new URL(`../skills/iterx-hardware/references/generated/${f}`, import.meta.url), 'utf8');
  const overview = await cli(['rules', 'overview']);
  assert.ok(overview.env.data.content.startsWith(generated('rules.md')));
  assert.equal((await cli(['rules', 'firmware-simulation'])).env.data.content, generated('firmware-simulation.md'));
  assert.doesNotMatch(overview.env.data.content, /run_project_simulation_scenario|get_catalog_part\(/);
  const fw = await cli(['rules', 'firmware']);
  assert.ok(fw.env.data.boards.some((b) => b.boardId === 'arduino-uno'));
  assert.ok(fw.env.data.libraries.some((l) => l.id === 'u8g2' && l.version === '2.36.19'));
  assert.ok(fw.env.data.excludedLibraries.some((l) => l.arduinoLibrary === 'LiquidCrystal I2C'));
  assert.ok(fw.env.data.directDrivers.some((d) => d.id === 'hcsr04' && d.replacesHeaders.includes('NewPing.h')));
  const nl = await cli(['rules', 'netlist']);
  assert.deepEqual(nl.env.data.runtimeOwnedFields, ['source.selectionDigest']);
  const bad = await cli(['rules', 'nope']);
  assert.equal(bad.code, 2);
  assert.equal(bad.env.error.code, 'RULE_TOPIC_INVALID');
});

test('receipt source digest covers only src/main.ino + firmware spec (desktop build-receipt parity)', async () => {
  const { firmwareSourceDigest, digestFirmwareSpec, receiptStableJson } = await import('../src/project/sources.mjs');
  const { createHash } = await import('node:crypto');
  const dir = await copyFixture(BLINK);
  const before = await firmwareSourceDigest(dir);
  assert.deepEqual(before.files, ['src/main.ino']);
  assert.equal(before.sourceDigest, createHash('sha256').update(await readFile(join(dir, 'src/main.ino'))).digest('hex'));
  assert.equal(receiptStableJson({ b: 1, a: [{ d: 2, c: 'x' }] }), '{"a":[{"c":"x","d":2}],"b":1}');
  await mkdir(join(dir, 'build'), { recursive: true });
  await writeFile(join(dir, 'build/receipt.json'), JSON.stringify({ boardId: 'arduino-uno', sourceDigest: before.sourceDigest, sourceSha256: before.sha256, firmwareDigest: before.firmwareDigest, artifacts: [] }));
  // Blockly cache, docs and manifest metadata are not compiler inputs.
  await writeFile(join(dir, 'src/main.blocks.xml'), '<xml/>\n');
  await writeFile(join(dir, 'src/main.blocks.json'), '{}\n');
  const m = JSON.parse(await readFile(join(dir, 'iterx.json'), 'utf8'));
  await writeFile(join(dir, 'iterx.json'), JSON.stringify({ ...m, name: 'renamed', updatedAt: 1 }, null, 2));
  assert.equal((await firmwareSourceDigest(dir)).sha256, before.sha256);
  assert.equal((await receiptFreshness(await loadProject(dir))).state, 'fresh');
  // Changing the firmware target is.
  await writeFile(join(dir, 'iterx.json'), JSON.stringify({ ...m, firmware: { ...m.firmware, dependencies: [{ id: 'x' }] } }, null, 2));
  const fr = await receiptFreshness(await loadProject(dir));
  assert.equal(fr.state, 'stale');
  assert.match(fr.reasons.join(), /firmware target/);
  assert.equal(digestFirmwareSpec(null), null);
});

test('netlist boundary: cli-core canonical v2 ids, hand-written endpoint ids equal the desktop legacy upgrade, part_model/part_pins never persisted', async () => {
  const { networkDocument, serializeNetlist, legacyEndpoint, fillNetworkEndpointIds } = await import('../src/project/network.mjs');
  const legacy = { components: [{ ref: 'U1', model: 'Uno', kind: 'mcu' }, { ref: 'LED1', model: 'LED', kind: 'led' }], nets: [{ name: 'GND', kind: 'ground', pins: ['U1.GND.1', 'LED1.GND'] }] };
  const net = networkDocument(legacy).nets[0];
  assert.match(net.id, /^net-[0-9a-f]{16}$/);
  assert.deepEqual(net.endpoints, [legacyEndpoint('U1.GND.1', 0), legacyEndpoint('LED1.GND', 1)], 'sync fills hand-written endpoints with the same ids the desktop derives');
  const filled = fillNetworkEndpointIds({ ...legacy, nets: [{ id: net.id, name: 'GND', kind: 'ground', endpoints: ['U1.GND.1', { binding: { componentRef: 'LED1', partPinId: 'GND' } }] }] });
  assert.deepEqual(filled.data.nets[0].endpoints, net.endpoints);
  const text = serializeNetlist({ ...networkDocument(legacy), components: [{ ref: 'U1', model: 'Uno', kind: 'mcu', part_model: { id: 'uno' }, part_pins: { pins: [] } }, { ref: 'LED1', model: 'LED', kind: 'led' }] });
  assert.deepEqual(JSON.parse(text).components[0], { ref: 'U1', model: 'Uno', kind: 'mcu' });
  const { BoardNetlistWriteSchema } = await import('../src/generated/cli-core.generated.js');
  assert.equal(BoardNetlistWriteSchema.safeParse(JSON.parse(text)).success, true);
  assert.throws(() => serializeNetlist({ components: [{ ref: 'U1', model: 'm', kind: 'mcu' }], nets: [{ name: 'A', pins: ['U1.1', 'X.1'] }] }), /不存在的元件 X/);
  assert.throws(() => networkDocument({ components: [{ ref: 'U1' }], nets: [] }), (e) => e.code === 'NETLIST_INVALID' && /model/.test(e.message));
});

/** 目录下全部文件（相对路径 → 文本），用于比较二次迁移零变更。 */
async function snapshotTree(dir, rel = '') {
  const out = {};
  for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, await snapshotTree(dir, path));
    else out[path] = await readFile(join(dir, path), 'utf8');
  }
  return out;
}

test('wiring v2 migration: legacy project upgraded once with backups and warnings, second run is a no-op', async () => {
  const { migrateProjectWiring } = await import('../src/project/migrate.mjs');
  const dir = await copyFixture(NANO);
  const original = await snapshotTree(dir);
  const first = await migrateProjectWiring(dir);
  assert.deepEqual([...first.migrated].sort(), ['board/board.json', 'board/intent.json', 'board/netlist.json', 'design/constraints.json', 'docs/01-selection.json']);
  assert.ok(first.warnings.some((w) => w.code === 'PROJECT_WIRING_MIGRATED' && w.fix), JSON.stringify(first.warnings));
  const constraints = JSON.parse(await readFile(join(dir, 'design/constraints.json'), 'utf8'));
  assert.equal(constraints.version, 2);
  for (const signal of constraints.pinAssignment.signals) {
    assert.equal('networkId' in signal || 'endpointId' in signal, false);
    assert.equal(signal.controllerRef, 'nano-mcu');
    assert.notEqual(signal.net.componentRef, 'nano-mcu', 'the anchor is a peripheral pin of the net');
  }
  assert.equal('connections' in JSON.parse(await readFile(join(dir, 'docs/01-selection.json'), 'utf8')), false);
  const netlist = JSON.parse(await readFile(join(dir, 'board/netlist.json'), 'utf8'));
  assert.ok(netlist.components.every((c) => !('part_model' in c) && !('part_pins' in c)));
  assert.equal(netlist.source.selectionDigest, selectionConnectionSourceDigest(JSON.parse(await readFile(join(dir, 'docs/01-selection.json'), 'utf8'))));
  assert.equal(await readFile(join(dir, '.iterx/migrations/wiring-v2/design/constraints.json'), 'utf8'), original['design/constraints.json'], 'the original is backed up byte for byte');
  const migrated = await snapshotTree(dir);
  const second = await migrateProjectWiring(dir);
  assert.deepEqual(second, { migrated: [], written: [], warnings: [] });
  assert.deepEqual(await snapshotTree(dir), migrated, 'second run changes nothing');
});

test('iterx sync migrates a legacy project inside the project lock and reports it once', async () => {
  const dir = await copyFixture(NANO);
  const dry = await cli(['sync', '--dry-run', '--cwd', dir]);
  assert.equal(dry.code, 0);
  assert.ok(dry.env.data.changes.some((c) => c.file === 'design/constraints.json' && c.path === '(wiring v2 migration)'));
  assert.equal(JSON.parse(await readFile(join(dir, 'design/constraints.json'), 'utf8')).version, 1, 'dry-run writes nothing');
  const first = await cli(['sync', '--cwd', dir]);
  assert.equal(first.code, 0, JSON.stringify(first.env));
  assert.ok(first.env.warnings.some((w) => w.code === 'PROJECT_WIRING_MIGRATED'));
  assert.equal(JSON.parse(await readFile(join(dir, 'design/constraints.json'), 'utf8')).version, 2);
  const again = await cli(['sync', '--cwd', dir]);
  assert.equal(again.env.warnings.some((w) => w.code === 'PROJECT_WIRING_MIGRATED'), false);
});

test('a locked command that fails after migrating still reports the migration in its error result', async () => {
  const dir = await copyFixture(NANO);
  const r = await cli(['parts', 'remove', 'NO_SUCH', '--cwd', dir]);
  assert.equal(r.env.error.code, 'PART_REF_NOT_FOUND');
  assert.ok(r.env.warnings.some((w) => w.code === 'PROJECT_WIRING_MIGRATED'), JSON.stringify(r.env.warnings));
  assert.equal(JSON.parse(await readFile(join(dir, 'design/constraints.json'), 'utf8')).version, 2, 'the migration stays on disk');
});

test('sync locks desktop-registry libraries from selection driver_library and flags unlisted or off-version ones', async () => {
  const { dependencyLocks } = await import('../src/project/sync.mjs');
  const sel = (driver) => ({ items: [{ id: 'uno-atmega328p', instance_id: 'U1' }, { id: 'ws', instance_id: 'LED1', driver_library: driver }] });
  const dependencyLocksUno = (selection) => dependencyLocks(selection, 'arduino-uno');
  const fastled = dependencyLocksUno(sel({ name: 'fastled', version: '3.10.4' }));
  assert.deepEqual(fastled.dependencies, [{ id: 'fastled', version: '3.10.4', includes: ['FastLED.h'], arduinoLibrary: 'FastLED', platformioPackage: 'fastled/FastLED@3.10.4', bundleFolder: 'FastLED' }]);
  assert.deepEqual(fastled.unresolved, []);
  // 受信库表来自桌面端 registry（不止 FastLED）：按 arduinoLibrary 名、钉死的版本同样能锁
  const neopixel = dependencyLocksUno(sel({ name: 'Adafruit NeoPixel', version: '1.15.5' }));
  assert.deepEqual(neopixel.dependencies, [{ id: 'adafruit-neopixel', version: '1.15.5', includes: ['Adafruit_NeoPixel.h'], arduinoLibrary: 'Adafruit NeoPixel', platformioPackage: 'adafruit/Adafruit NeoPixel@1.15.5', bundleFolder: 'Adafruit_NeoPixel' }]);
  assert.deepEqual(neopixel.unresolved, []);
  // 库表里有但版本不是钉死的那一个、或库表里根本没有：编译会被 DEPENDENCY_UNDECLARED 拒绝，sync 先说出来
  assert.deepEqual(dependencyLocksUno(sel({ name: 'Adafruit NeoPixel', version: '1.12.3' })).unresolved, ['LED1: Adafruit NeoPixel@1.12.3']);
  assert.deepEqual(dependencyLocksUno(sel({ name: 'FastLED', version: '3.9.0' })).unresolved, ['LED1: FastLED@3.9.0']);
  assert.deepEqual(dependencyLocksUno(sel({ name: 'PubSubClient', version: '2.8' })).unresolved, ['LED1: PubSubClient@2.8']);
  // 随板内置（Wire builtin）不进锁也不算未解析；没有已解析板卡时无从判定
  assert.deepEqual(dependencyLocksUno(sel({ name: 'Wire', version: 'builtin' })), { dependencies: [], unresolved: [] });
  assert.deepEqual(dependencyLocks(sel({ name: 'PubSubClient', version: '2.8' }), null), { dependencies: [], unresolved: [] });
});

test('sync writes firmware.dependencies in the canonical order shared with the desktop, whatever the selection item order (CLI-029)', async () => {
  const { dependencyLocks } = await import('../src/project/sync.mjs');
  const { canonicalFirmwareDependencies, firmwareLibraryLock } = await import('../src/generated/cli-core.generated.js');
  const item = (instance_id, name, version) => ({ id: instance_id.toLowerCase(), instance_id, driver_library: { name, version } });
  const items = [item('LED1', 'Adafruit NeoPixel', '1.15.5'), item('OLED1', 'Adafruit SSD1306', '2.5.17')];
  const forward = dependencyLocks({ items }, 'arduino-uno').dependencies;
  const reversed = dependencyLocks({ items: [...items].reverse() }, 'arduino-uno').dependencies;
  assert.deepEqual(reversed, forward);
  // 与桌面写入方同一个规范顺序（cli-core canonicalFirmwareDependencies）：依赖在前，根库按 id 排
  assert.deepEqual(forward, canonicalFirmwareDependencies(['adafruit-ssd1306', 'adafruit-gfx', 'adafruit-busio', 'adafruit-neopixel'].map((id) => firmwareLibraryLock(id))));
});

test('CLI-065-2: iterx sync locks declared library from 选型/ part snapshot api_surfaces (fallback driver), skips core MCU item, and warns on untrusted library', async (t) => {
  const rows = JSON.parse(await readFile(new URL('./fixtures/starter-v5-rows.json', import.meta.url), 'utf8')).rows;
  const rp2040Part = rows.find((r) => !r.sku_id && r.id === 'rp2040-ce0b8cd8');
  const oledPart = rows.find((r) => !r.sku_id && r.id === 'ssd1306-oled-096-12864-i2c-4p');
  assert.ok(rp2040Part && oledPart);

  const dir = await mkdtemp(join(tmpdir(), 'iterx-cli065-2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'docs'), { recursive: true });
  await mkdir(join(dir, 'board'), { recursive: true });
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, '选型/rp2040-ce0b8cd8'), { recursive: true });
  await mkdir(join(dir, '选型/ssd1306-oled-096-12864-i2c-4p'), { recursive: true });

  await writeFile(join(dir, 'iterx.json'), JSON.stringify({
    schemaVersion: 2,
    id: '11111111-2222-4333-8444-555555555555',
    name: 'oled-sync-test',
    version: '0.1.0',
    description: 'oled-sync-test (rp2040-pico)',
    createdAt: 1,
    updatedAt: 1,
    stages: [],
    editMode: 'blockly_driven',
    minAppVersion: '2.0.0',
    firmware: null,
    firmwareData: null,
  }, null, 2));
  await writeFile(join(dir, 'docs/01-selection.json'), JSON.stringify({
    items: [
      { source: 'catalog', id: 'rp2040-ce0b8cd8', instance_id: 'U1', qty: 1, firmware_board_id: 'rp2040-pico' },
      { source: 'catalog', id: 'ssd1306-oled-096-12864-i2c-4p', instance_id: 'OLED1', qty: 1 },
    ],
    version: '1.3.0',
    updated_at: '2026-11-26T00:00:00.000Z',
  }, null, 2));
  await writeFile(join(dir, 'board/netlist.json'), JSON.stringify({
    $schema: 'https://iterx.ai/schema/board-netlist.json',
    version: '2.0.0',
    source: { selectionDigest: 'fnv1a64:0000000000000000' },
    components: [
      { ref: 'U1', model: 'Raspberry Pi Pico', kind: 'mcu', catalog_ref: 'rp2040-ce0b8cd8' },
      { ref: 'OLED1', model: 'SSD1306 OLED', kind: 'display', catalog_ref: 'ssd1306-oled-096-12864-i2c-4p' },
    ],
    nets: [],
  }, null, 2));
  // 源码尚未写 #include <U8g2lib.h>，选型也未手写 driver_library：sync 仍须从 选型/ 快照锁定 u8g2，并跳过主控核心板的 api_surfaces
  await writeFile(join(dir, 'src/main.ino'), 'void setup(){}\nvoid loop(){}\n');
  await writeFile(join(dir, '选型/rp2040-ce0b8cd8/part.json'), JSON.stringify(rp2040Part, null, 2));
  await writeFile(join(dir, '选型/ssd1306-oled-096-12864-i2c-4p/part.json'), JSON.stringify(oledPart, null, 2));

  const synced = await cli(['sync', '--cwd', dir]);
  assert.equal(synced.code, 0, JSON.stringify(synced.env));
  assert.equal(synced.env.warnings.some((w) => w.code === 'DEPENDENCY_UNTRUSTED'), false, `core board item must not trigger DEPENDENCY_UNTRUSTED: ${JSON.stringify(synced.env.warnings)}`);
  const manifest = JSON.parse(await readFile(join(dir, 'iterx.json'), 'utf8'));
  assert.deepEqual(manifest.firmware.dependencies.map((d) => d.id), ['u8g2']);

  // 回退旧 driver 字段：无 api_surfaces 时仍读取 driver.source_package；api_surfaces 存在时优先于 driver
  const neoPart = structuredClone(oledPart);
  neoPart.id = 'ws-legacy-driver';
  neoPart.slug = 'ws-legacy-driver';
  neoPart.part_id = 'ws-legacy-driver';
  neoPart.part_model = { ...neoPart.part_model, id: 'ws-legacy-driver', api_surfaces: {} };
  neoPart.driver = { source_package: 'Adafruit NeoPixel', source_version: '1.15.5', include_headers: ['Adafruit_NeoPixel.h'] };
  await mkdir(join(dir, '选型/ws-legacy-driver'), { recursive: true });
  await writeFile(join(dir, '选型/ws-legacy-driver/part.json'), JSON.stringify(neoPart, null, 2));

  // 未入注册表的外设库：sync 保留已识别锁，同时在 warnings 发出 DEPENDENCY_UNTRUSTED
  const untrustedPart = structuredClone(oledPart);
  untrustedPart.id = 'bme-custom-lib';
  untrustedPart.slug = 'bme-custom-lib';
  untrustedPart.part_id = 'bme-custom-lib';
  untrustedPart.part_model = {
    ...untrustedPart.part_model,
    id: 'bme-custom-lib',
    api_surfaces: { arduino: { library: 'NonRegistrySensorLib', library_version: '1.0.0', include_headers: ['NonRegistry.h'] } },
  };
  untrustedPart.driver = { source_package: 'Adafruit NeoPixel', source_version: '1.15.5' }; // api_surfaces 优先，不能被旧 driver 掩盖
  await mkdir(join(dir, '选型/bme-custom-lib'), { recursive: true });
  await writeFile(join(dir, '选型/bme-custom-lib/part.json'), JSON.stringify(untrustedPart, null, 2));

  const sel = JSON.parse(await readFile(join(dir, 'docs/01-selection.json'), 'utf8'));
  sel.items.push(
    { source: 'catalog', id: 'ws-legacy-driver', instance_id: 'LED1', qty: 1 },
    { source: 'catalog', id: 'bme-custom-lib', instance_id: 'ENV1', qty: 1 },
  );
  await writeFile(join(dir, 'docs/01-selection.json'), JSON.stringify(sel, null, 2));

  const res2 = await cli(['sync', '--cwd', dir]);
  assert.equal(res2.code, 0, JSON.stringify(res2.env));
  const deps2 = JSON.parse(await readFile(join(dir, 'iterx.json'), 'utf8')).firmware.dependencies.map((d) => d.id);
  assert.deepEqual(deps2, ['adafruit-neopixel', 'u8g2']);
  const untrustedWarn = res2.env.warnings.find((w) => w.code === 'DEPENDENCY_UNTRUSTED');
  assert.ok(untrustedWarn, JSON.stringify(res2.env.warnings));
  assert.match(untrustedWarn.message, /ENV1.*NonRegistrySensorLib@1\.0\.0/);
});

test('status command explicitly distinguishes none, prototype-only, routed, and jlc-ready while preserving data.board', async () => {
  const dir = await copyFixture(BLINK);
  try {
    // 1. No board/board.json -> none
    const none = await cli(['status', '--cwd', dir]);
    assert.equal(none.code, 0);
    assert.equal(none.env.data.board.boardId, 'arduino-uno');
    assert.equal(none.env.data.boardStatus, 'none');
    assert.equal(none.env.data.traceCount, 0);
    assert.equal(none.env.data.jlcReady, false);
    assert.equal(none.env.data.pcb.exists, false);

    // 2. traces === 0 (even with stale jlc zip) -> prototype-only
    await mkdir(join(dir, 'board/jlc'), { recursive: true });
    await writeFile(join(dir, 'board/board.json'), JSON.stringify({ traces: [], vias: [] }));
    await writeFile(join(dir, 'board/jlc/iterxai-jlc-ready.zip'), 'stale');
    const proto = await cli(['status', '--cwd', dir]);
    assert.equal(proto.code, 0);
    assert.equal(proto.env.data.boardStatus, 'prototype-only');
    assert.equal(proto.env.data.traceCount, 0);
    assert.equal(proto.env.data.jlcReady, false);

    // 3. traces > 0 without jlc zip -> routed
    await rm(join(dir, 'board/jlc/iterxai-jlc-ready.zip'));
    await writeFile(join(dir, 'board/board.json'), JSON.stringify({ traces: [{ id: 't1' }, { id: 't2' }], vias: [{ id: 'v1' }], drcResult: { issues: [] } }));
    const routed = await cli(['status', '--cwd', dir]);
    assert.equal(routed.code, 0);
    assert.equal(routed.env.data.boardStatus, 'routed');
    assert.equal(routed.env.data.traceCount, 2);
    assert.equal(routed.env.data.jlcReady, false);
    assert.equal(routed.env.data.pcb.viaCount, 1);

    // 4. traces > 0 + jlc zip + DRC error -> still routed (jlcReady false)
    await writeFile(join(dir, 'board/jlc/iterxai-jlc-ready.zip'), 'zip-bytes');
    await writeFile(join(dir, 'board/board.json'), JSON.stringify({ traces: [{ id: 't1' }, { id: 't2' }], vias: [], drcResult: { issues: [{ severity: 'error', code: 'CLEARANCE' }] } }));
    const drcBlocked = await cli(['status', '--cwd', dir]);
    assert.equal(drcBlocked.code, 0);
    assert.equal(drcBlocked.env.data.boardStatus, 'routed');
    assert.equal(drcBlocked.env.data.traceCount, 2);
    assert.equal(drcBlocked.env.data.jlcReady, false);
    assert.equal(drcBlocked.env.data.pcb.drcErrorCount, 1);

    // 5. traces > 0 + 0 DRC errors + jlc zip -> jlc-ready
    await writeFile(join(dir, 'board/board.json'), JSON.stringify({ traces: [{ id: 't1' }, { id: 't2' }], vias: [], drcResult: { issues: [{ severity: 'warn', code: 'SILK' }] } }));
    const ready = await cli(['status', '--cwd', dir]);
    assert.equal(ready.code, 0);
    assert.equal(ready.env.data.boardStatus, 'jlc-ready');
    assert.equal(ready.env.data.traceCount, 2);
    assert.equal(ready.env.data.jlcReady, true);
    assert.equal(ready.env.data.pcb.drcErrorCount, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
