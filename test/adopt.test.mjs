/**
 * [INPUT]: 依赖 node:test、src/cli.mjs、src/mcp/tools.mjs 与 helpers/catalog-v5 现场写出的本地制作验证包（ITERX_CATALOG_V5_BUNDLE）。
 * [OUTPUT]: 验证 `iterx parts search|add|remove`、`iterx netlist connect|disconnect|pins`、create 配方采用、MCP add_part/connect_pins：
 *           默认 SKU 暴露与绑定（含 --no-sku）、主控板 firmware_board_id 回填、parts remove 同步清理选型/网表、
 *           设计二：网表成员不存 part_model/part_pins（身份与针脚只在 选型/ 快照，CLI-030）、选型不存模块关系，
 *           --replace 按 shared 换件映射（先同 id、再唯一功能）同步改写网表 binding 与约束锚点（CLI-040：ILI9341 → ST7735S），映射不了 PART_REPLACE_PIN_UNMAPPED 且不写任何文件。
 * [POS]: test 的元件采用与接线回归；不联网，采用逻辑复用 cli-core 的 shared adoptCatalogPart。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { part, sku, writeCatalogBundleDir } from './helpers/catalog-v5.mjs';
import { resolveSignalEndpoint, selectionConnectionSourceDigest, networkDesignDocumentFromBoardNetlist } from '../src/generated/cli-core.generated.js';
import { desktopShapeIssues } from './helpers/project-shape.mjs';

const UNO = 'uno-r3-atmega328p-bridge-isp';
const OLED = 'ssd1306-oled-096-12864-i2c-4p';
const pin = (name, type, order, functions) => [name, { name, type, order, ...(functions ? { functions } : {}) }];
function withPins(p, pins) {
  if (pins === null) delete p.modules.pins;
  else p.modules.pins.pins = Object.fromEntries(pins);
  return p;
}
const OLED_PINS = [pin('GND', 'ground', 0), pin('VCC', 'power_in', 1), pin('SCL', 'io', 2, ['I2C_SCL']), pin('SDA', 'io', 3, ['I2C_SDA'])];
const DHT_PINS = [pin('VCC', 'power_in', 0), pin('DATA', 'io', 1), pin('GND', 'ground', 2)];

function bundleEnv({ oledPins = OLED_PINS, dhtPins = DHT_PINS, only } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'iterx-adopt-'));
  const all = [
    withPins(part(OLED, { name: 'SSD1306 0.96寸128×64四针I2COLED模块', chip: 'SSD1306' }), oledPins),
    withPins(part('dht22-vcc-data-gnd', { name: 'DHT22 / AM2302 温湿度传感模块' }), dhtPins),
    withPins(part(UNO, { name: 'Uno R3 开发板' }), null),
    withPins(part('lonely-sensor', { name: 'Lonely Sensor', chip: 'LSX1' }), null),
    withPins(part('sht-two', { name: 'SHT two' }), [pin('VIN', 'power_in', 0), pin('GND', 'ground', 1), pin('SCL', 'io', 2, ['I2C_SCL']), pin('SDA', 'io', 3, ['I2C_SDA'])]),
  ].filter((p) => !only || only.includes(p.id));
  const bundle = writeCatalogBundleDir(join(root, 'v1'), { parts: all, skus: [] });
  return gateEnv(['create'], { HOME: root, ITERX_HOME: join(root, 'home'), ITERX_PARTS_DIR: join(root, 'none'), ITERX_CATALOG_V5_BUNDLE: bundle.dir });
}

function cap() { const out = { s: '' }; return { out, io: { stdout: { write: (x) => { out.s += x; } }, stderr: { write: () => {} } } }; }
async function iterx(args, cwd, env) {
  const { out, io } = cap();
  const code = await main([...args, '--json', '--cwd', cwd], io, env);
  return { code, env: JSON.parse(out.s.trim().split('\n').pop()) };
}
const json = (...p) => JSON.parse(readFileSync(join(...p), 'utf8'));

async function created(env, { board = 'uno', recipe = 'dht-oled' } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'iterx-adopt-p-'));
  const r = await iterx(['create', 'p', '--board', board, '--recipe', recipe, '--harness', 'claude'], base, env);
  return { base, dir: join(base, 'p'), ...r };
}
const codes = (env) => env.warnings.map((w) => w.code);

test('create adopts recipe parts: 选型 snapshots carry the pin tables, the netlist only references them, plus an OLED assertion', async () => {
  const env = bundleEnv();
  const { dir, code, env: r } = await created(env);
  assert.equal(code, 0, JSON.stringify(r));
  const net = json(dir, 'board/netlist.json');
  assert.ok(net.components.every((c) => !('part_model' in c) && !('part_pins' in c)), 'board/netlist.json stores only connection instance references');
  assert.deepEqual(json(dir, `选型/${OLED}/part.json`).part_pins.pins.map((p) => p.id), ['GND', 'VCC', 'SCL', 'SDA'], 'D1 pin ids come from the catalog, not the recipe');
  assert.ok(json(dir, '选型/dht22-vcc-data-gnd/part.json').part_pins.pins.some((p) => p.id === 'DATA'));
  const pins = await iterx(['netlist', 'pins', 'D1'], dir, env);
  assert.deepEqual(pins.env.data.components[0].pins, ['GND', 'VCC', 'SCL[I2C_SCL]', 'SDA[I2C_SDA]'], 'pin tables are hydrated from the snapshot');
  const sda = net.nets.find((n) => n.name === 'I2C_SDA');
  assert.deepEqual(sda.endpoints.map((e) => e.label), ['U1.A4', 'D1.SDA']);
  for (const id of [OLED, 'dht22-vcc-data-gnd', UNO]) assert.ok(existsSync(join(dir, '选型', id, 'part.json')), id);
  assert.equal(json(dir, `选型/${OLED}/part.json`).part_pins.pins.length, 4);
  const plan = json(dir, 'sim/smoke.plan.json');
  assert.deepEqual(plan.steps[0].expect.map((e) => `${e.ref}.${e.path}`), ['U1.serial.text', 'D1.display_on']);
  const sel = json(dir, 'docs/01-selection.json');
  assert.deepEqual(sel.items.map((i) => i.instance_id), ['U1', 'S1', 'D1']);
  assert.equal('connections' in sel, false, 'module relations are derived from the netlist, not stored');
  assert.equal(net.source.selectionDigest, selectionConnectionSourceDigest(sel));
  assert.deepEqual(desktopShapeIssues(dir), []);
  assert.equal(codes(r).includes('RECIPE_ADOPTION_SKIPPED'), false);
});

test('create keeps working when the catalog lacks recipe parts or disagrees on pins: static form + warning, no OLED assertion', async () => {
  // 目录里完全没有配方的件
  const none = bundleEnv({ only: ['lonely-sensor'] });
  const a = await created(none);
  assert.equal(a.code, 0, JSON.stringify(a.env));
  assert.ok(codes(a.env).includes('RECIPE_ADOPTION_PARTIAL'));
  assert.equal(existsSync(join(a.dir, '选型')), false);
  assert.equal(json(a.dir, 'sim/smoke.plan.json').steps[0].expect.length, 1, 'no device assertion for a part that was not adopted');
  // 目录的 OLED 针脚 id 与配方不一致：该件退回静态写法并警告，其余照采用
  const odd = bundleEnv({ oledPins: [pin('G', 'ground', 0), pin('V', 'power_in', 1), pin('CL', 'io', 2), pin('DA', 'io', 3)] });
  const b = await created(odd);
  assert.equal(b.code, 0, JSON.stringify(b.env));
  assert.ok(codes(b.env).includes('RECIPE_PINS_NOT_IN_CATALOG'));
  assert.equal(existsSync(join(b.dir, `选型/${OLED}`)), false);
  assert.ok(existsSync(join(b.dir, '选型/dht22-vcc-data-gnd/part.json')));
  // 没有任何目录（离线）：不阻塞
  const offline = gateEnv(['create'], { ITERX_HOME: mkdtempSync(join(tmpdir(), 'iterx-off-')), ITERX_PARTS_SOURCE: 'api', ITERX_CATALOG_V5_BUNDLE: 'off' });
  const c = await created(offline);
  assert.equal(c.code, 0, JSON.stringify(c.env));
  assert.ok(codes(c.env).includes('RECIPE_ADOPTION_SKIPPED'));
});

test('parts add writes selection item, netlist component and snapshot (pins in the snapshot only); re-run is idempotent; ref clash and unknown parts fail clearly', async () => {
  const env = bundleEnv();
  const { dir } = await created(env, { board: 'uno', recipe: 'blink' });
  const add = await iterx(['parts', 'add', 'sht-two', '--ref', 'S1', '--role', '温湿度'], dir, env);
  assert.equal(add.code, 0, JSON.stringify(add.env));
  assert.equal(add.env.data.ref, 'S1');
  assert.deepEqual(add.env.data.pins, ['VIN', 'GND', 'SCL', 'SDA']);
  assert.deepEqual(add.env.data.missing, []);
  const sel = json(dir, 'docs/01-selection.json');
  const item = sel.items.find((i) => i.instance_id === 'S1');
  assert.deepEqual(item, { source: 'catalog', id: 'sht-two', instance_id: 'S1', qty: 1, notes: '温湿度' });
  assert.deepEqual(Object.keys(sel).slice(-2), ['version', 'updated_at']);
  const comp = json(dir, 'board/netlist.json').components.find((c) => c.ref === 'S1');
  assert.deepEqual(Object.keys(comp), ['ref', 'model', 'kind', 'catalog_ref', 'slug', 'notes']);
  assert.equal(json(dir, '选型/sht-two/part.json').part_model?.id, 'sht-two');
  assert.equal(json(dir, 'board/netlist.json').source.selectionDigest, selectionConnectionSourceDigest(sel));

  const again = await iterx(['parts', 'add', 'sht-two', '--ref', 'S1'], dir, env);
  assert.equal(again.code, 0);
  assert.equal(json(dir, 'docs/01-selection.json').items.filter((i) => i.instance_id === 'S1').length, 1, 're-adding the same part to the same ref does not duplicate');
  assert.equal(json(dir, 'board/netlist.json').components.filter((c) => c.ref === 'S1').length, 1);

  const clash = await iterx(['parts', 'add', OLED, '--ref', 'S1'], dir, env);
  assert.equal(clash.code, 1);
  assert.equal(clash.env.error.code, 'REF_IN_USE');
  assert.match(clash.env.error.fix, /--ref/);
  const auto = await iterx(['parts', 'add', 'SSD1306'], dir, env);
  assert.equal(auto.code, 0, JSON.stringify(auto.env));
  assert.equal(auto.env.data.ref, 'D1', 'default ref follows the part kind and is free');
  const unknown = await iterx(['parts', 'add', 'no-such-part-xyz'], dir, env);
  assert.equal(unknown.env.error.code, 'PART_NOT_FOUND');
  assert.deepEqual(desktopShapeIssues(dir), []);
});

test('a part without a pin table is added anyway: missing is reported and wiring it is unverified, not blocked', async () => {
  const env = bundleEnv();
  const { dir } = await created(env, { board: 'uno', recipe: 'blink' });
  const add = await iterx(['parts', 'add', 'lonely-sensor', '--ref', 'S9'], dir, env);
  assert.equal(add.code, 0, JSON.stringify(add.env));
  assert.deepEqual(add.env.data.missing, ['part_pins']);
  assert.ok(codes(add.env).includes('PART_PINS_MISSING'));
  assert.equal(json(dir, 'board/netlist.json').components.find((c) => c.ref === 'S9').part_pins, undefined);
  const wire = await iterx(['netlist', 'connect', 'U1.GND', 'S9.GND', '--name', 'GND', '--kind', 'ground'], dir, env);
  assert.equal(wire.code, 0, JSON.stringify(wire.env));
  assert.ok(codes(wire.env).includes('NETLIST_PIN_UNVERIFIED'));
});

test('netlist connect validates pins, joins nets and refuses shorts; disconnect and pins work', async () => {
  const env = bundleEnv();
  const { dir } = await created(env, { board: 'uno', recipe: 'blink' });
  assert.equal((await iterx(['parts', 'add', OLED, '--ref', 'D1'], dir, env)).code, 0);
  const before = readFileSync(join(dir, 'board/netlist.json'), 'utf8');

  const bad = await iterx(['netlist', 'connect', 'U1.A4', 'D1.SDX'], dir, env);
  assert.equal(bad.code, 1);
  assert.equal(bad.env.error.code, 'NETLIST_UNKNOWN_PIN');
  assert.match(bad.env.error.message, /GND, VCC, SCL\[I2C_SCL\], SDA\[I2C_SDA\]/);
  assert.match(bad.env.error.fix, /did you mean D1\.SDA/);
  assert.equal(readFileSync(join(dir, 'board/netlist.json'), 'utf8'), before, 'nothing is written on a bad pin');
  assert.equal((await iterx(['netlist', 'connect', 'U1.A4', 'X9.SDA'], dir, env)).env.error.code, 'NETLIST_UNKNOWN_REF');

  const ok1 = await iterx(['netlist', 'connect', 'U1.A4', 'd1.sda'], dir, env);
  assert.equal(ok1.code, 0, JSON.stringify(ok1.env));
  assert.equal(ok1.env.data.net, 'I2C_SDA', 'name comes from the catalog signal');
  assert.equal(ok1.env.data.kind, 'bus');
  assert.deepEqual(ok1.env.data.endpoints, ['U1.A4', 'D1.SDA']);
  const gnd = await iterx(['netlist', 'connect', 'D1.GND', 'U1.GND'], dir, env);
  assert.equal(gnd.env.data.created, false, 'GND pin of U1 is already in the GND net: joined, not duplicated');
  assert.ok(gnd.env.data.endpoints.includes('D1.GND'));
  const net = json(dir, 'board/netlist.json');
  assert.equal(net.nets.filter((n) => n.name === 'GND').length, 1);
  assert.ok(net.nets.every((n) => n.endpoints.every((e) => e.id && e.label && e.binding)), 'v2 endpoints carry id/label/binding');

  // 把 SCL 接进 SDA 所在网络：写得进去（一个针脚属于哪个网络由用户定），但警告信号名不符
  const mixed = await iterx(['netlist', 'connect', 'U1.A4', 'D1.SCL'], dir, env);
  assert.equal(mixed.code, 0, JSON.stringify(mixed.env));
  assert.ok(codes(mixed.env).includes('NETLIST_SIGNAL_MISMATCH'), 'SCL joined an I2C_SDA net');
});

test('a pin cannot be in two nets; connect --name extends a net; disconnect frees pins and drops one-ended nets; pins lists tables', async () => {
  const env = bundleEnv();
  const { dir } = await created(env, { board: 'uno', recipe: 'blink' });
  assert.equal((await iterx(['parts', 'add', OLED, '--ref', 'D1'], dir, env)).code, 0);
  assert.equal((await iterx(['parts', 'add', 'sht-two', '--ref', 'S1'], dir, env)).code, 0);
  assert.equal((await iterx(['netlist', 'connect', 'U1.A4', 'D1.SDA', '--name', 'I2C_SDA'], dir, env)).code, 0);
  assert.equal((await iterx(['netlist', 'connect', 'U1.A5', 'D1.SCL', '--name', 'I2C_SCL'], dir, env)).code, 0);
  const more = await iterx(['netlist', 'connect', 'S1.SDA', 'D1.SDA', '--name', 'I2C_SDA'], dir, env);
  assert.equal(more.code, 0, JSON.stringify(more.env));
  assert.deepEqual(more.env.data.added, ['S1.SDA']);
  assert.equal(more.env.data.created, false);
  const two = await iterx(['netlist', 'connect', 'S1.SCL', 'D1.SDA', '--name', 'I2C_SCL'], dir, env);
  assert.equal(two.env.error.code, 'NETLIST_PIN_MULTI_NET', 'D1.SDA is in I2C_SDA, --name I2C_SCL is another net');
  assert.equal((await iterx(['netlist', 'connect', 'S1.VIN', 'S1.VIN'], dir, env)).env.error.code, 'NETLIST_NET_TOO_SMALL');
  assert.equal((await iterx(['netlist', 'connect', 'U1', 'S1.VIN'], dir, env)).env.error.code, 'NETLIST_PIN_FORMAT');
  assert.equal((await iterx(['netlist', 'connect', 'U1.5V', 'S1.VIN', '--kind', 'wire'], dir, env)).env.error.code, 'NETLIST_KIND_INVALID');

  const off = await iterx(['netlist', 'disconnect', 'D1.SCL'], dir, env);
  assert.equal(off.code, 0, JSON.stringify(off.env));
  assert.deepEqual(off.env.data.deletedNets, ['I2C_SCL'], 'a net left with one endpoint is deleted');
  assert.equal((await iterx(['netlist', 'disconnect', 'D1.SCL'], dir, env)).env.error.code, 'NETLIST_PIN_NOT_CONNECTED');

  const pins = await iterx(['netlist', 'pins', 'D1'], dir, env);
  assert.deepEqual(pins.env.data.components[0].pins, ['GND', 'VCC', 'SCL[I2C_SCL]', 'SDA[I2C_SDA]']);
  assert.equal(pins.env.data.components[0].source, 'part_pins');
  assert.deepEqual(desktopShapeIssues(dir), []);
});

test('MCP add_part / connect_pins / list_pins run the same commands in projectPath', async () => {
  const env = bundleEnv();
  const { dir } = await created(env, { board: 'uno', recipe: 'blink' });
  const opts = { env, cwd: tmpdir() };
  const add = await callTool('add_part', { projectPath: dir, part: OLED, ref: 'D1', role: '显示' }, opts);
  assert.equal(add.isError, false, JSON.stringify(add));
  assert.equal(add.structuredContent.data.ref, 'D1');
  const bad = await callTool('connect_pins', { projectPath: dir, pins: ['U1.A4', 'D1.SDQ'] }, opts);
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent.error.code, 'NETLIST_UNKNOWN_PIN');
  const good = await callTool('connect_pins', { projectPath: dir, pins: ['U1.A4', 'D1.SDA'], name: 'I2C_SDA' }, opts);
  assert.equal(good.isError, false, JSON.stringify(good));
  const list = await callTool('list_pins', { projectPath: dir, ref: 'D1' }, opts);
  assert.equal(list.structuredContent.data.components[0].pins.length, 4);
  assert.match((await callTool('connect_pins', { projectPath: dir, pins: ['U1.A4'] }, opts)).structuredContent.error.message, /at least|pins/i);
});

test('MCP ergonomics: id alias, from/to endpoints, example on bad arguments, and the session remembers the project it just created', async () => {
  const env = bundleEnv();
  const base = mkdtempSync(join(tmpdir(), 'iterx-adopt-s-'));
  const state = {};
  const opts = { env, cwd: base, state };
  const made = await callTool('create_project', { dir: join(base, 'proj'), board: 'uno', recipe: 'blink', harness: 'claude' }, opts);
  assert.equal(made.isError, false, JSON.stringify(made));
  // 之后的工具不给 projectPath：服务工作目录（base）不在工程里，沿用刚建的工程
  const add = await callTool('add_part', { id: OLED, ref: 'D1' }, opts);
  assert.equal(add.isError, false, JSON.stringify(add));
  const wire = await callTool('connect_pins', { from: 'U1.A4', to: 'D1.SDA', name: 'I2C_SDA' }, opts);
  assert.equal(wire.isError, false, JSON.stringify(wire));
  assert.deepEqual(wire.structuredContent.data.endpoints, ['U1.A4', 'D1.SDA']);
  const lost = await callTool('check_project', {}, { env, cwd: base });
  assert.equal(lost.structuredContent.error.code, 'PROJECT_NOT_FOUND', 'without session state nothing is guessed');
  const bad = await callTool('connect_pins', { pin1: 'U1.A4' }, opts);
  assert.equal(bad.structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.match(bad.structuredContent.error.fix, /example arguments: .*"pins":\["U1\.GP4","D1\.SDA"\]/);
});

test('CLI-004: parts search default_sku, parts add default SKU / --no-sku / controller firmware_board_id / --replace, parts remove; the selection never stores relations', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iterx-cli004-'));
  const espPart = withPins(part('yd-esp32-s3-coreboard-daa87a51', { name: 'YD-ESP32-S3-COREBOARD V1.4', chip: 'ESP32-S3' }), [
    pin('GND', 'ground', 0), pin('3V3', 'power_out', 1), pin('IO8', 'io', 2, ['I2C_SDA']), pin('IO9', 'io', 3, ['I2C_SCL']), pin('IO4', 'io', 4),
  ]);
  espPart.modules.identity.category = 'MCU';
  const oledPart = withPins(part('ssd1306-b5ac51d2', { name: '0.96寸I2C OLED显示模块', chip: 'SSD1306' }), OLED_PINS);
  const shtPart = withPins(part('sht-two', { name: 'SHT two' }), [pin('VIN', 'power_in', 0), pin('GND', 'ground', 1), pin('SCL', 'io', 2, ['I2C_SCL']), pin('SDA', 'io', 3, ['I2C_SDA'])]);
  const dhtPart = withPins(part('dht22-vcc-data-gnd', { name: 'DHT22 传感模块' }), DHT_PINS);
  const unoPart = withPins(part(UNO, { name: 'Uno R3 开发板' }), null);
  const bundle = writeCatalogBundleDir(join(root, 'v1'), {
    parts: [espPart, oledPart, shtPart, dhtPart, unoPart],
    skus: [sku('yx-oled-1', 'ssd1306-b5ac51d2'), sku('yx-esp32s3-1', 'yd-esp32-s3-coreboard-daa87a51')],
  });
  const env = gateEnv(['create'], { HOME: root, ITERX_HOME: join(root, 'home'), ITERX_PARTS_DIR: join(root, 'none'), ITERX_CATALOG_V5_BUNDLE: bundle.dir });

  // 1) parts search 暴露 default_sku（有默认 SKU 时带出，无 SKU 时省略）
  const searched = await iterx(['parts', 'search', 'SSD1306'], root, env);
  assert.equal(searched.code, 0, JSON.stringify(searched.env));
  assert.equal(searched.env.data.parts[0].id, 'ssd1306-b5ac51d2');
  assert.equal(searched.env.data.parts[0].default_sku, 'yx-oled-1');
  const searchedSht = await iterx(['parts', 'search', 'SHT two'], root, env);
  assert.equal(searchedSht.env.data.parts[0].default_sku, undefined);

  // 2) parts add 默认采用 Part 的默认 SKU（含 sku_id 与 skus/ 快照），--no-sku 则只采用 Part
  const { dir } = await created(env, { board: 'uno', recipe: 'blink' });
  // 先移除 blink 模板自带的 LED1：U1 没有接线后才能原位换成针脚完全不同的主控（换件不猜针脚）
  assert.equal((await iterx(['parts', 'remove', 'LED1'], dir, env)).code, 0);

  const addOled = await iterx(['parts', 'add', 'ssd1306-b5ac51d2', '--ref', 'D1'], dir, env);
  assert.equal(addOled.code, 0, JSON.stringify(addOled.env));
  assert.equal(addOled.env.data.skuId, 'yx-oled-1');
  assert.equal(json(dir, 'docs/01-selection.json').items.find((i) => i.instance_id === 'D1').sku_id, 'yx-oled-1');
  assert.ok(existsSync(join(dir, '选型/ssd1306-b5ac51d2/skus/yx-oled-1.json')));

  const addNoSku = await iterx(['parts', 'add', 'ssd1306-b5ac51d2', '--ref', 'D2', '--no-sku'], dir, env);
  assert.equal(addNoSku.code, 0, JSON.stringify(addNoSku.env));
  assert.equal(addNoSku.env.data.skuId, null);
  assert.equal(json(dir, 'docs/01-selection.json').items.find((i) => i.instance_id === 'D2').sku_id, undefined);

  // 3) parts add --replace 替换同位号不同元件，且主控自动写入 firmware_board_id 并刷新 iterx.json firmware
  const replaceU1 = await iterx(['parts', 'add', 'yd-esp32-s3-coreboard-daa87a51', '--ref', 'U1', '--replace'], dir, env);
  assert.equal(replaceU1.code, 0, JSON.stringify(replaceU1.env));
  const u1Item = json(dir, 'docs/01-selection.json').items.find((i) => i.instance_id === 'U1');
  assert.equal(u1Item.id, 'yd-esp32-s3-coreboard-daa87a51');
  assert.equal(u1Item.sku_id, 'yx-esp32s3-1');
  assert.equal(u1Item.firmware_board_id, 'esp32-s3-generic');
  assert.equal(json(dir, 'iterx.json').firmware.boardId, 'esp32-s3-generic');

  // 4) netlist connect 只改网表（重盖来源印章），模块关系不写回选型
  assert.equal((await iterx(['parts', 'add', 'sht-two', '--ref', 'S1'], dir, env)).code, 0);
  assert.equal((await iterx(['netlist', 'connect', 'U1.3V3', 'D1.VCC', 'S1.VIN', '--name', 'VCC_3V3'], dir, env)).code, 0);
  assert.equal((await iterx(['netlist', 'connect', 'U1.GND', 'D1.GND', 'S1.GND', '--name', 'GND'], dir, env)).code, 0);
  assert.equal((await iterx(['netlist', 'connect', 'U1.IO8', 'D1.SDA', 'S1.SDA', '--name', 'I2C_SDA'], dir, env)).code, 0);
  assert.equal((await iterx(['netlist', 'connect', 'U1.IO9', 'D1.SCL', 'S1.SCL', '--name', 'I2C_SCL'], dir, env)).code, 0);

  const selAfterWire = json(dir, 'docs/01-selection.json');
  assert.equal('connections' in selAfterWire, false);
  assert.equal(json(dir, 'board/netlist.json').source.selectionDigest, selectionConnectionSourceDigest(selAfterWire));

  // 5) parts remove <REF> 删除选型条目、网表成员及端点
  const rmD1 = await iterx(['parts', 'remove', 'D1'], dir, env);
  assert.equal(rmD1.code, 0, JSON.stringify(rmD1.env));
  const rmD2 = await iterx(['parts', 'remove', 'D2'], dir, env);
  assert.equal(rmD2.code, 0, JSON.stringify(rmD2.env));
  const selAfterRm = json(dir, 'docs/01-selection.json');
  assert.deepEqual(selAfterRm.items.map((i) => i.instance_id), ['U1', 'S1']);
  assert.equal('connections' in selAfterRm, false);
  const netAfterRm = json(dir, 'board/netlist.json');
  assert.deepEqual(netAfterRm.components.map((c) => c.ref), ['U1', 'S1']);
  assert.equal(netAfterRm.nets.some((n) => n.endpoints.some((e) => e.binding?.componentRef === 'D1')), false);
  assert.equal(netAfterRm.source.selectionDigest, selectionConnectionSourceDigest(selAfterRm));

  // 6) iterx sync 不派生模块关系
  const synced = await iterx(['sync'], dir, env);
  assert.equal(synced.code, 0, JSON.stringify(synced.env));
  assert.equal('connections' in json(dir, 'docs/01-selection.json'), false);
  assert.deepEqual(desktopShapeIssues(dir), []);

  // 7) 删除不存在的位号报错 PART_REF_NOT_FOUND
  const rmMissing = await iterx(['parts', 'remove', 'NO_SUCH'], dir, env);
  assert.equal(rmMissing.code, 1);
  assert.equal(rmMissing.env.error.code, 'PART_REF_NOT_FOUND');
});


test('CLI-030 / 设计二: create & parts add keep part_model/part_pins out of board/netlist.json; identity lives in 选型/ and a hand-added copy is stripped by the first locked command', async () => {
  const root = mkdtempSync(join(tmpdir(), 'iterx-cli030-'));
  const encPart = withPins(part('lc-encode-ec11-ab-common', { name: 'LC-ENCODE EC11 双相编码器板' }), [pin('VCC', 'power_in', 0), pin('GND', 'ground', 1), pin('A', 'io', 2), pin('B', 'io', 3), pin('SW', 'io', 4)]);
  encPart.modules.identity.category = 'INPUT';
  encPart.modules.identity.subcategory = 'encoder';
  const unoPart = withPins(part(UNO, { name: 'Uno R3 开发板' }), [pin('GND', 'ground', 0), pin('V5', 'power_out', 1), pin('D3', 'io', 2), pin('A4', 'io', 3, ['I2C_SDA']), pin('A5', 'io', 4, ['I2C_SCL']), pin('D2', 'io', 5)]);
  unoPart.modules.identity.category = 'MCU';
  const bundle = writeCatalogBundleDir(join(root, 'v1'), {
    parts: [encPart, withPins(part(OLED, { name: 'SSD1306 OLED', chip: 'SSD1306' }), OLED_PINS), withPins(part('dht22-vcc-data-gnd', { name: 'DHT22 传感模块' }), DHT_PINS), unoPart],
    skus: [sku('yx-ec11-1', 'lc-encode-ec11-ab-common')],
  });
  const env = gateEnv(['create'], { HOME: root, ITERX_HOME: join(root, 'home'), ITERX_PARTS_DIR: join(root, 'none'), ITERX_CATALOG_V5_BUNDLE: bundle.dir });
  const { dir, code } = await created(env, { board: 'uno', recipe: 'dht-oled' });
  assert.equal(code, 0);
  for (const id of [UNO, 'dht22-vcc-data-gnd', OLED]) assert.equal(json(dir, `选型/${id}/part.json`).part_model?.schema_version, '2.5.0', id);
  const addEnc = await iterx(['parts', 'add', 'lc-encode-ec11-ab-common', '--ref', 'ENC1', '--role', '旋钮输入'], dir, env);
  assert.equal(addEnc.code, 0, JSON.stringify(addEnc.env));
  assert.equal(json(dir, '选型/lc-encode-ec11-ab-common/part.json').part_model?.category_id, 'encoder');
  assert.equal((await iterx(['netlist', 'connect', 'U1.D3', 'ENC1.A', '--name', 'ENC_A'], dir, env)).code, 0, 'ENC1 pins are validated from the snapshot');
  assert.ok(json(dir, 'board/netlist.json').components.every((c) => !('part_model' in c) && !('part_pins' in c)));
  assert.deepEqual(desktopShapeIssues(dir), []);

  // 手写回 part_model（旧版写法）：第一个持锁命令按 shared 迁移剥掉它，并如实告知
  const { writeFileSync } = await import('node:fs');
  const legacy = json(dir, 'board/netlist.json');
  for (const c of legacy.components) if (c.ref === 'ENC1') c.part_model = { id: 'lc-encode-ec11-ab-common' };
  writeFileSync(join(dir, 'board/netlist.json'), JSON.stringify(legacy, null, 2) + '\n');
  const synced = await iterx(['sync'], dir, env);
  assert.equal(synced.code, 0, JSON.stringify(synced.env));
  assert.ok(synced.env.warnings.some((w) => w.code === 'PROJECT_WIRING_MIGRATED'));
  assert.equal('part_model' in json(dir, 'board/netlist.json').components.find((c) => c.ref === 'ENC1'), false);
});

// ---------------------------------------------------------------- CLI-040：原位换件（ILI9341 → ST7735S）

const TFT_ILI = [pin('VCC', 'power_in', 0, ['VCC']), pin('GND', 'ground', 1, ['GND']), pin('CS', 'io', 2, ['SPI_CS']), pin('RESET', 'io', 3, ['RESET']), pin('DC', 'io', 4), pin('MOSI', 'io', 5, ['SPI_MOSI']), pin('SCK', 'io', 6, ['SPI_SCK']), pin('LED', 'io', 7, ['EN'])];
const TFT_ST = [pin('GND', 'ground', 0, ['GND']), pin('VCC', 'power_in', 1, ['VCC']), pin('SCL', 'io', 2, ['SPI_SCK']), pin('SDA', 'io', 3, ['SPI_MOSI']), pin('RES', 'io', 4, ['RESET']), pin('DC', 'io', 5, ['SPI_DC']), pin('CS', 'io', 6, ['SPI_CS']), pin('BLK', 'io', 7, ['LED'])];

/** ESP32-C3 主控 + ILI9341（SPI 七线，背光不接）+ design/constraints.json v2（信号锚点、字符串锚点、布线锚点）。 */
async function cli040Project() {
  const root = mkdtempSync(join(tmpdir(), 'iterx-cli040-'));
  const esp = withPins(part('esp32-c3-core-test', { name: 'ESP32-C3 Core', chip: 'ESP32-C3' }), ['GND', '3V3', 'GPIO3', 'GPIO4', 'GPIO5', 'GPIO6', 'GPIO7'].map((id, i) => pin(id, i === 0 ? 'ground' : i === 1 ? 'power_out' : 'io', i)));
  esp.modules.identity.category = 'MCU';
  const bundle = writeCatalogBundleDir(join(root, 'v1'), {
    parts: [esp, withPins(part('ili9341-spi-test', { name: 'ILI9341 2.8寸 SPI', chip: 'ILI9341' }), TFT_ILI), withPins(part('st7735s-test', { name: 'ST7735S 1.8寸 SPI', chip: 'ST7735S' }), TFT_ST), withPins(part(UNO, { name: 'Uno R3' }), null)],
    skus: [],
  });
  const env = gateEnv(['create'], { HOME: root, ITERX_HOME: join(root, 'home'), ITERX_PARTS_DIR: join(root, 'none'), ITERX_CATALOG_V5_BUNDLE: bundle.dir });
  const { dir } = await created(env, { board: 'uno', recipe: 'blink' });
  assert.equal((await iterx(['parts', 'remove', 'LED1'], dir, env)).code, 0);
  assert.equal((await iterx(['parts', 'add', 'esp32-c3-core-test', '--ref', 'U1', '--replace'], dir, env)).code, 0);
  assert.equal((await iterx(['parts', 'add', 'ili9341-spi-test', '--ref', 'D1'], dir, env)).code, 0);
  for (const [mcu, tft, name] of [['GPIO4', 'SCK', 'SPI_SCK'], ['GPIO6', 'MOSI', 'SPI_MOSI'], ['GPIO5', 'RESET', 'TFT_RST'], ['GPIO7', 'CS', 'TFT_CS'], ['GPIO3', 'DC', 'TFT_DC'], ['GND', 'GND', 'GND'], ['3V3', 'VCC', 'VCC_3V3']]) {
    const r = await iterx(['netlist', 'connect', `U1.${mcu}`, `D1.${tft}`, '--name', name], dir, env);
    assert.equal(r.code, 0, JSON.stringify(r.env));
  }
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(join(dir, 'design'), { recursive: true });
  const signal = (id, net, fn, pin) => ({ id, net, controllerRef: 'U1', function: fn, candidatePinIds: [`U1/${pin}`], firmwareSymbol: id.replace('firmware-', '') });
  writeFileSync(join(dir, 'design/constraints.json'), JSON.stringify({
    version: 2,
    pinAssignment: {
      signals: [
        signal('firmware-PIN_TFT_SCK', { componentRef: 'D1', partPinId: 'SCK' }, 'SPI_SCK', 'GPIO4'),
        signal('firmware-PIN_TFT_MOSI', 'D1.MOSI', 'SPI_MOSI', 'GPIO6'),
        signal('firmware-PIN_TFT_RST', { componentRef: 'D1', partPinId: 'RESET' }, 'GPIO', 'GPIO5'),
      ],
      reservedPinIds: [],
    },
    routing: [{ net: { componentRef: 'D1', partPinId: 'SCK' }, maxLengthMm: 30 }],
  }, null, 2) + '\n');
  return { dir, env };
}

const controllerPins = (dir) => {
  const network = networkDesignDocumentFromBoardNetlist(json(dir, 'board/netlist.json'));
  return json(dir, 'design/constraints.json').pinAssignment.signals.map((s) => {
    const net = typeof s.net === 'string' ? { componentRef: s.net.split('.')[0], partPinId: s.net.split('.')[1] } : s.net;
    const r = resolveSignalEndpoint(network, { ...s, net });
    return [s.id, r.status === 'bound' ? `${r.binding.componentRef}.${r.binding.partPinId}@${r.net.id}` : r.status];
  });
};

test('CLI-040: parts add --replace maps pins by same id then unique function (SCK→SCL, MOSI→SDA, RESET→RES), rewrites netlist bindings and constraint anchors in one step, and every signal keeps its controller pin', async () => {
  const { dir, env } = await cli040Project();
  const before = controllerPins(dir);
  assert.ok(before.every(([, pinAt]) => pinAt.startsWith('U1.')), JSON.stringify(before));
  const r = await iterx(['parts', 'add', 'st7735s-test', '--ref', 'D1', '--replace'], dir, env);
  assert.equal(r.code, 0, JSON.stringify(r.env));
  assert.deepEqual(r.env.data.remappedPins, { MOSI: 'SDA', RESET: 'RES', SCK: 'SCL' });
  assert.ok(r.env.data.written.includes('design/constraints.json'));
  const net = json(dir, 'board/netlist.json');
  const bound = net.nets.flatMap((n) => n.endpoints.flatMap((e) => (e.binding?.componentRef === 'D1' ? [e.binding.partPinId] : []))).sort();
  assert.deepEqual(bound, ['CS', 'DC', 'GND', 'RES', 'SCL', 'SDA', 'VCC']);
  const constraints = json(dir, 'design/constraints.json');
  assert.deepEqual(constraints.pinAssignment.signals.map((s) => s.net), [{ componentRef: 'D1', partPinId: 'SCL' }, { componentRef: 'D1', partPinId: 'SDA' }, { componentRef: 'D1', partPinId: 'RES' }]);
  assert.deepEqual(constraints.routing.map((rule) => rule.net), [{ componentRef: 'D1', partPinId: 'SCL' }]);
  assert.deepEqual(constraints.pinAssignment.signals.map((s) => s.candidatePinIds), [['U1/GPIO4'], ['U1/GPIO6'], ['U1/GPIO5']], 'controller pin domains are untouched');
  assert.deepEqual(controllerPins(dir), before, 'same controller pin on the same (id-stable) net for every signal: no stale reference');
  assert.equal(json(dir, 'docs/01-selection.json').items.find((i) => i.instance_id === 'D1').id, 'st7735s-test');
  assert.deepEqual(desktopShapeIssues(dir), []);
});

test('parts add --replace refuses to rewrite constraints holding a field this CLI does not know, names it, and writes nothing', async () => {
  const { dir, env } = await cli040Project();
  const file = join(dir, 'design/constraints.json');
  const { readFileSync, writeFileSync } = await import('node:fs');
  writeFileSync(file, JSON.stringify({ ...json(dir, 'design/constraints.json'), thermalBudget: { pins: ['D1.SCK'] } }));
  const before = [readFileSync(file, 'utf8'), readFileSync(join(dir, 'board/netlist.json'), 'utf8')];
  const r = await iterx(['parts', 'add', 'st7735s-test', '--ref', 'D1', '--replace'], dir, env);
  assert.equal(r.env.error?.code, 'PART_REPLACE_CONSTRAINTS_INVALID', JSON.stringify(r.env));
  assert.match(r.env.error.message, /design\/constraints\.json#thermalBudget/);
  assert.deepEqual([readFileSync(file, 'utf8'), readFileSync(join(dir, 'board/netlist.json'), 'utf8')], before);
});

test('CLI-040: --replace that cannot map a wired pin fails with PART_REPLACE_PIN_UNMAPPED, lists the pin and a fix, and writes nothing', async () => {
  const { dir, env } = await cli040Project();
  assert.equal((await iterx(['parts', 'add', 'st7735s-test', '--ref', 'D1', '--replace'], dir, env)).code, 0);
  assert.equal((await iterx(['netlist', 'connect', 'D1.BLK', 'U1.3V3'], dir, env)).code, 0, 'backlight joins the 3V3 net');
  const files = ['board/netlist.json', 'docs/01-selection.json', 'design/constraints.json', 'iterx.json'];
  const snapshot = () => files.map((f) => readFileSync(join(dir, f), 'utf8'));
  const before = snapshot();
  const r = await iterx(['parts', 'add', 'ili9341-spi-test', '--ref', 'D1', '--replace'], dir, env);
  assert.equal(r.code, 1, JSON.stringify(r.env));
  assert.equal(r.env.error.code, 'PART_REPLACE_PIN_UNMAPPED');
  assert.deepEqual(r.env.error.details.unmapped.map((p) => p.partPinId), ['BLK']);
  assert.match(r.env.error.message, /D1\.BLK/);
  assert.match(r.env.error.fix, /iterx netlist disconnect D1\.BLK/);
  assert.deepEqual(snapshot(), before, 'nothing written');
  assert.equal(existsSync(join(dir, '选型/ili9341-spi-test/part.json')), true, 'the earlier adoption snapshot stays as it was');
});
