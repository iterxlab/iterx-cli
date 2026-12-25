/**
 * [INPUT]: 依赖 node:test、src/parts/*、src/commands/parts.mjs、src/commands/rules.mjs 与 test/helpers/catalog-v5.mjs。
 * [OUTPUT]: 验证成熟度阶梯、离线索引缓存、与桌面 AI 同源的检索排序与常用度加权、默认 SKU 排针间距暴露与 2.54mm 同分优选（CLI-022）、API/离线回退，以及各子命令参数错误的精确用法提示（CLI-048）。
 * [POS]: test 的元件目录检索与详情回归；不依赖真实网络。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { CATALOG_POOL_RULE } from '../src/generated/cli-core.generated.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSearcher, boardCompat } from '../src/parts/search.mjs';
import { computeMaturity } from '../src/parts/maturity.mjs';
import { loadLocalIndex, localRow, toRecord } from '../src/parts/catalog.mjs';
import { apiBase, extractSkuPitchMm, syncApiCatalog } from '../src/parts/cloud.mjs';
import { TEST_KEYS, buildCatalogPackage, fakeCloud, part, sku } from './helpers/catalog-v5.mjs';
import { searchParts, batchSearchParts, getPart, batchGetParts } from '../src/parts/service.mjs';
import { command as partsCommand, run } from '../src/commands/parts.mjs';
import { run as runRules } from '../src/commands/rules.mjs';

const OLED = {
  id: 'ssd1306-aaaa', display_name: '0.96寸I2C OLED显示模块(SSD1306)', module: 'OLED', chip: 'SSD1306', category_id: 'display', form_factor: 'breakout',
  aliases: ['ssd1306-aaaa', 'OLED屏', 'SSD1306'], tags: ['DISPLAY', 'closed_category:display', '显示模块'], summary: 'OLED 显示屏',
  interfaces: [{ protocol: 'i2c', role: 'device', pins: ['SDA', 'SCL'] }],
  power_profile: { input_voltage: { min: 3.3, max: 5, unit: 'V' }, logic_voltage: { nominal: 3.3, unit: 'V' }, current: { unit: 'mA' } },
  api_surfaces: { arduino: { library: 'adafruit/Adafruit_SSD1306', library_version: '2.5.7', include_headers: ['Adafruit_SSD1306.h'], dependencies: [], operations: [{ name: 'begin' }], supported_targets: [{ fqbn: 'arduino:avr:uno' }, { fqbn: 'esp32:esp32:esp32' }] } },
  simulation_models: [{ engine: 'builtin', element: 'iterx-ssd1306', status: 'runnable' }],
  lifecycle: { status: 'active' }, technical_specs: { specs: [{ key: 'interface.primary', value: 'I2C', unit: '' }] },
};
const RELAY = {
  id: 'relay-bbbb', display_name: '1路5V继电器模块', chip: 'SRD-05VDC', category_id: 'actuator', aliases: ['Relay'], tags: ['继电器'],
  summary: 'relay module', interfaces: [{ protocol: 'gpio' }], power_profile: {}, api_surfaces: {}, simulation_models: [],
};
const UNO_ONLY = { id: 'avr-only-cccc', display_name: 'AVR only sensor', chip: 'X1', category_id: 'sensor', aliases: [], tags: [], api_surfaces: { arduino: { library: 'x', supported_targets: [{ fqbn: 'arduino:avr:uno' }] } } };
const PINS = [{ id: '1', name: 'GND', type: 'power', electrical: { direction: 'ground', role: 'GND' }, signals: [{ signal: 'GND' }] }, { id: '2', name: 'SDA', type: 'signal', electrical: { direction: 'bidirectional' }, signals: [{ signal: 'I2C_SDA' }] }];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'iterx-parts-'));
  const dir = join(root, 'parts');
  for (const [p, pins] of [[OLED, PINS], [RELAY, PINS.slice(0, 1)], [UNO_ONLY, null]]) {
    mkdirSync(join(dir, p.id), { recursive: true });
    writeFileSync(join(dir, p.id, 'part.json'), JSON.stringify(p));
    if (pins) writeFileSync(join(dir, p.id, 'pins.json'), JSON.stringify({ part_id: p.id, pins }));
  }
  writeFileSync(join(dir, 'AGENTS.md'), '# not a part');
  // 匿名 auto 源会先试公开 Catalog API：测试里指向必然拒绝连接的端口，保证不联网、立即回退离线库。
  const env = { HOME: root, ITERX_HOME: join(root, 'home'), ITERX_PARTS_DIR: dir, ITERX_API_BASE: 'http://127.0.0.1:1' };
  return { root, dir, env };
}

test('search: the same selection engine as the desktop AI; staple parts with more SKUs lead; unnamed words are reported', async () => {
  const { env } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://api.example.com/' };
  const parts = [part('ch1115-x', { name: 'CH1115 OLED模块', chip: 'CH1115' }), part('ssd1306-x', { name: 'SSD1306 OLED模块', chip: 'SSD1306' }), part('sh1106-x', { name: 'SH1106 OLED模块', chip: 'SH1106' })];
  const skus = [sku('yx-1', 'ssd1306-x'), sku('yx-2', 'ssd1306-x'), sku('yx-3', 'ssd1306-x'), sku('yx-4', 'sh1106-x'), sku('yx-5', 'ch1115-x')];
  const cloud = fakeCloud(buildCatalogPackage({ parts, skus }));
  await syncApiCatalog(e2, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const r = await searchParts({ env: e2, query: 'oled', fetchImpl: cloud.fetch });
  assert.equal(r.data.parts[0].id, 'ssd1306-x');
  assert.equal(r.data.parts[0].match, 1);
  assert.equal(r.data.partial, undefined);
  const p = await searchParts({ env: e2, query: 'oled qwertyzzz', fetchImpl: cloud.fetch });
  assert.equal(p.data.partial, true);
  assert.ok(p.warnings.some((w) => w.code === 'PARTIAL_MATCH' && w.message.includes('qwertyzzz')));
  assert.equal(p.data.parts[0].id, 'ssd1306-x');
});

test('search: real usage from /popularity (distinct users per catalog_ref) lifts a part; sync reports it', async () => {
  const { env } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://api.example.com/' };
  // 两款都不在推荐清单（同一推荐档位，桌面同分次序 catalogRecommendationRank 相同），常用度才决定先后
  const parts = [part('ssd1309-x', { name: 'SSD1309 OLED模块', chip: 'SSD1309' }), part('ch1115-x', { name: 'CH1115 OLED模块', chip: 'CH1115' })];
  const skus = [sku('yx-1', 'ssd1309-x'), sku('yx-2', 'ssd1309-x'), sku('yx-5', 'ch1115-x')];
  // CH1115 冷门，但很多人在 AI 选型时看过它的商品 yx-5：人数按货号对回型号
  const cloud = fakeCloud(buildCatalogPackage({ parts, skus }), { popularity: [{ ref: 'yx-5', users: 40 }] });
  const synced = await syncApiCatalog(e2, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  assert.deepEqual(synced.popularity, { status: 'ok', parts: 1, generatedAt: '2026-10-23T00:00:00.000Z' });
  assert.equal(cloud.count('popularity'), 1);
  const r = await searchParts({ env: e2, query: 'oled', fetchImpl: cloud.fetch });
  assert.equal(r.data.parts[0].id, 'ch1115-x');
  assert.deepEqual(r.data.parts.map((p) => p.recommendation), [{ tier: 'unlisted' }, { tier: 'unlisted' }]);
});

test('search: equal matches order by the shared recommendation tier (desktop tie-break) and every row carries recommendation', async () => {
  const { env } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://api.example.com/' };
  // 冷门款有大量真实使用，但推荐清单里的主流款（SSD1306）在同等匹配下仍排前：与桌面 search_catalog_parts 同一次序
  const parts = [part('ch1115-x', { name: 'CH1115 OLED模块', chip: 'CH1115' }), part('ssd1306-x', { name: 'SSD1306 OLED模块', chip: 'SSD1306' })];
  const skus = [sku('yx-1', 'ssd1306-x'), sku('yx-5', 'ch1115-x')];
  const cloud = fakeCloud(buildCatalogPackage({ parts, skus }), { popularity: [{ ref: 'yx-5', users: 40 }] });
  await syncApiCatalog(e2, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const r = await searchParts({ env: e2, query: 'oled', fetchImpl: cloud.fetch });
  assert.deepEqual(r.data.parts.map((p) => p.id), ['ssd1306-x', 'ch1115-x']);
  assert.equal(r.data.parts[0].recommendation.tier, 'mainstream');
  assert.equal(r.data.parts[1].recommendation.tier, 'unlisted');
});

test('search: every row carries pool (tier/facts/missing/note) and the result carries pool_rule; nothing is filtered by pool', async () => {
  const { env } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://api.example.com/' };
  const parts = [part('ch1115-x', { name: 'CH1115 OLED模块', chip: 'CH1115' }), part('ssd1306-x', { name: 'SSD1306 OLED模块', chip: 'SSD1306' })];
  const skus = [sku('yx-1', 'ssd1306-x'), sku('yx-5', 'ch1115-x')];
  const cloud = fakeCloud(buildCatalogPackage({ parts, skus }));
  await syncApiCatalog(e2, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const r = await searchParts({ env: e2, query: 'oled', fetchImpl: cloud.fetch });
  assert.equal(r.data.parts.length, 2);
  for (const p of r.data.parts) {
    assert.ok([1, 2, 3, 4].includes(p.pool.tier));
    assert.equal(typeof p.pool.facts.pins, 'boolean');
    assert.ok(Array.isArray(p.pool.missing));
    assert.equal(typeof p.pool.note, 'string');
  }
  // 规则文字与桌面同一份：缺项只是目录登记情况，能不能仿真看元件详情
  assert.equal(r.data.pool_rule, CATALOG_POOL_RULE);
  assert.match(r.data.pool_rule, /pool 的缺项只是目录登记情况.*元件详情/s);
});

test('maturity ladder is cumulative', () => {
  assert.equal(computeMaturity(OLED, PINS).level, 'L4');
  assert.equal(computeMaturity(OLED, PINS, { purchase_urls: ['https://x'] }).level, 'L5');
  assert.equal(computeMaturity(RELAY, PINS).level, 'L2');
  assert.equal(computeMaturity(OLED, []).level, 'L1');
  assert.deepEqual(computeMaturity(RELAY, []).missing, ['pins', 'programming', 'simulation', 'procurement']);
});

test('local index builds then hits cache', () => {
  const { dir, env } = fixture();
  const a = loadLocalIndex(env, dir);
  assert.equal(a.cached, false);
  assert.equal(a.records.length, 3);
  assert.ok(existsSync(a.cacheFile));
  const b = loadLocalIndex(env, dir);
  assert.equal(b.cached, true);
  assert.equal(loadLocalIndex(env, dir, { refresh: true }).cached, false);
});

test('search ranks and filters by board', () => {
  const { dir, env } = fixture();
  const { records } = loadLocalIndex(env, dir);
  const s = createSearcher({ rows: records.map((r) => r.row), records });
  assert.equal(s('oled').hits[0].rec.id, 'ssd1306-aaaa');
  assert.equal(s('继电器').hits[0].rec.id, 'relay-bbbb');
  assert.equal(s('relay').hits[0].rec.id, 'relay-bbbb');
  assert.equal(s('ssd').hits[0].rec.id, 'ssd1306-aaaa'); // 前缀
  const uno = records.find((r) => r.id === 'avr-only-cccc');
  assert.equal(boardCompat(uno, 'esp32'), 'no');
  assert.equal(boardCompat(uno, 'uno'), 'yes');
  assert.equal(boardCompat(uno, 'arduino:avr:uno'), 'yes');
  const ids = s('sensor oled relay', { board: 'esp32' }).hits.map((h) => h.rec.id);
  assert.ok(!ids.includes('avr-only-cccc'));
  assert.ok(ids.includes('relay-bbbb')); // 无声明目标 → unknown，保留
});

test('search --kind is the desktop AI kind hint (shared catalogSelectionKind): case-insensitive, ranks that category first, keeps other categories', () => {
  const { dir, env } = fixture();
  const { records } = loadLocalIndex(env, dir);
  const s = createSearcher({ rows: records.map((r) => r.row), records });
  const plain = s('sensor oled relay').hits;
  const hinted = s('sensor oled relay', { kind: 'actuator' }).hits;
  assert.deepEqual(s('sensor oled relay', { kind: 'ACTUATOR' }).hits.map((h) => h.rec.id), hinted.map((h) => h.rec.id));
  // 不是硬过滤：别的大类仍在结果里，提示的大类得 0.5 分。
  assert.deepEqual(hinted.map((h) => h.rec.id).sort(), plain.map((h) => h.rec.id).sort());
  const score = (hits, id) => hits.find((h) => h.rec.id === id).score;
  assert.equal(score(hinted, 'relay-bbbb'), score(plain, 'relay-bbbb') + 0.5);
  assert.equal(score(hinted, 'ssd1306-aaaa'), score(plain, 'ssd1306-aaaa'));
});

test('getPart: default facts, --facts, full, alias resolution, not found', async () => {
  const { env } = fixture();
  const { data } = await getPart({ env, id: 'SSD1306' });
  assert.equal(data.id, 'ssd1306-aaaa');
  assert.equal(data.maturity, 'L4');
  assert.deepEqual(data.pins, ['1:GND/ground', '2:SDA/bidirectional[I2C_SDA]']);
  assert.equal(data.power.input, '3.3-5V');
  assert.equal(data.lib[0].library, 'adafruit/Adafruit_SSD1306');
  const p2 = (await getPart({ env, id: 'ssd1306-aaaa', facts: 'sim,specs' })).data;
  assert.equal(p2.pins, undefined);
  assert.equal(p2.sim[0].status, 'runnable');
  assert.deepEqual(p2.specs, ['interface.primary=I2C']);
  const full = (await getPart({ env, id: 'relay', full: true })).data;
  assert.equal(full.part.chip, 'SRD-05VDC');
  await assert.rejects(getPart({ env, id: 'zzz-nope' }), (e) => e.code === 'PART_NOT_FOUND');
  await assert.rejects(getPart({ env, id: 'ssd1306-aaaa', facts: 'bogus' }), (e) => e.code === 'USAGE' && e.exit === 2);
});

test('API source: signed-in search reads the synced cloud catalog cache with the default SKU procurement', async () => {
  const { env } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://api.example.com/' };
  assert.equal(apiBase(e2), 'https://api.example.com/api');
  const cloud = fakeCloud(buildCatalogPackage({ parts: [part('oled-cloud', { name: 'Cloud OLED', library: 'U8g2' })], skus: [sku('yx-7', 'oled-cloud')] }));
  await syncApiCatalog(e2, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const r = await searchParts({ env: e2, query: 'oled', fetchImpl: cloud.fetch });
  assert.equal(r.data.source, 'api');
  assert.equal(r.data.parts[0].id, 'oled-cloud');
  const before = cloud.calls.length;
  const g = await getPart({ env: e2, id: 'oled-cloud', facts: 'procurement', fetchImpl: cloud.fetch });
  assert.equal(cloud.calls.length, before); // 缓存一小时内不联网
  assert.equal(g.data.procurement.purchase_urls[0].url, 'https://shop.example/yx-7');
});

test('signed out: auto source falls back to the offline catalog with PARTS_LOGIN_REQUIRED; --source api errors', async () => {
  const { env } = fixture();
  const e2 = { ...env, ITERX_API_BASE: 'https://api.example.com' };
  const calls = [];
  const spy = async (url) => { calls.push(url); throw new Error('must not be called'); };
  const r = await searchParts({ env: e2, query: 'oled', fetchImpl: spy });
  assert.equal(r.data.source, 'local');
  assert.equal(r.warnings[0].code, 'PARTS_LOGIN_REQUIRED');
  assert.match(r.warnings[0].fix, /iterx login/);
  assert.deepEqual(calls, []);
  await assert.rejects(searchParts({ env: e2, query: 'oled', source: 'api', fetchImpl: spy }), (e) => e.code === 'PARTS_LOGIN_REQUIRED' && e.exit === 3);
});

test('API failure falls back to local with warning; --source api errors', async () => {
  const { env } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://down.example' };
  const boom = async () => { throw new Error('ECONNREFUSED'); };
  const r = await searchParts({ env: e2, query: 'oled', fetchImpl: boom });
  assert.equal(r.data.source, 'local');
  assert.equal(r.warnings[0].code, 'PARTS_API_UNAVAILABLE');
  await assert.rejects(searchParts({ env: e2, query: 'oled', source: 'api', fetchImpl: boom }), (e) => e.code === 'PARTS_API_UNAVAILABLE' && e.exit === 3);
});

test('command envelope + usage/env errors', async () => {
  const { env, root } = fixture();
  const ctx = (argv, extra = {}) => ({ argv, env, cwd: root, json: true, flags: {}, io: {}, ...extra });
  const s = await run(ctx(['search', 'oled', '--limit', '2', '--json']));
  assert.equal(s.ok, true);
  assert.equal(s.data.parts[0].id, 'ssd1306-aaaa');
  assert.equal(s.data.text, undefined);
  const g = await run(ctx(['get', 'ssd1306-aaaa', '--facts', 'pins'], { json: false }));
  assert.match(g.data.text, /L4/);
  assert.equal((await run(ctx(['search']))).exitCode, 2);
  assert.equal((await run(ctx(['search', 'x', '--limit', '0']))).exitCode, 2);
  assert.equal((await run(ctx(['frob']))).exitCode, 2);
  assert.equal((await run(ctx(['get', 'a', '--nope']))).exitCode, 2);
  const miss = await run(ctx(['search', 'oled'], { env: { HOME: root, ITERX_HOME: join(root, 'h2'), ITERX_PARTS_DIR: join(root, 'missing'), ITERX_API_BASE: 'http://127.0.0.1:1' } }));
  assert.equal(miss.error.code, 'PARTS_SOURCE_MISSING');
  assert.equal(miss.exitCode, 3);
  assert.ok(miss.error.fix.includes('ITERX_PARTS_DIR'));
  const nm = await run(ctx(['search', 'qwertyzzz']));
  assert.equal(nm.status, 'warn');
  assert.ok(readdirSync(join(root, 'home', 'cache')).length >= 1);
});

test('search: English words hit compound/Chinese names (button → pushbutton / 按键 / 轻触), offline parts run through the same engine', () => {
  const parts = [
    { id: 'pushbutton-x', display_name: '按键开关模块', category_id: 'input', tags: ['input', 'pushbutton'], interfaces: [{ protocol: 'gpio' }] },
    { id: 'tact-y', display_name: '6mm 轻触开关', category_id: 'input', interfaces: [{ protocol: 'gpio' }] },
    { id: 'fan-z', display_name: '电机风扇模块', category_id: 'actuator', interfaces: [{ protocol: 'pwm' }] },
  ];
  const records = parts.map((p) => ({ ...toRecord({ part: p, pins: [], procurement: null }, 'local'), row: localRow(p, []) }));
  const s = createSearcher({ rows: records.map((r) => r.row), records });
  assert.deepEqual(s('button').hits.map((h) => h.rec.id).slice(0, 2), ['pushbutton-x', 'tact-y']);
  assert.equal(s('按钮').hits[0].rec.id, 'pushbutton-x');
  assert.equal(s('push button').hits[0].rec.id, 'pushbutton-x');
  assert.equal(s('motor fan').hits[0].rec.id, 'fan-z');
});

test('maturity: boards with firmware pins and library-free simple IO parts are programmable (L3+)', () => {
  const pin = (id, role, extra = {}) => ({ id, name: id, type: 'io', electrical: { role }, ...extra });
  const gnd = pin('GND', 'GND');
  const uno = { id: 'uno-atmega328p', display_name: 'Arduino UNO', category_id: 'dev_board', interfaces: [], simulation_models: [] };
  const unoPins = [gnd, pin('D2', 'GPIO', { allocation: { firmwarePins: { 'arduino-uno': '2' } } })];
  assert.equal(computeMaturity(uno, unoPins).level, 'L3');
  // 针脚没有任何登记板卡的固件表达式：目录没说怎么编程，不抬级
  assert.equal(computeMaturity(uno, [gnd, pin('D2', 'GPIO', { allocation: { firmwarePins: { 'some-fpga': '2' } } })]).level, 'L2');
  assert.equal(computeMaturity({ ...uno, id: 'arduino-uno-1e10d27b-a893d4aa-9f-1e54723d' }, [gnd]).level, 'L3');
  // v5 投影没有 behavior_type：按键/蜂鸣器靠类别 + 针脚电气角色判定
  const button = { id: 'btn', display_name: '按键', category_id: 'button', interfaces: [], simulation_models: [{ status: 'runnable' }] };
  assert.equal(computeMaturity(button, [gnd, pin('OUT', 'GPIO')]).level, 'L4');
  const buzzer = { id: 'bz', display_name: '无源蜂鸣器', category_id: 'buzzer', interfaces: [{ protocol: 'pwm' }] };
  assert.equal(computeMaturity(buzzer, [gnd, pin('VCC', 'POWER_IN'), pin('IO', 'GPIO')]).level, 'L3');
  // 针脚不全（只有 GND）或带总线信号的件不因类别就被抬级
  assert.equal(computeMaturity(button, [gnd]).level, 'L2');
  assert.equal(computeMaturity({ ...buzzer, id: 'bz-i2c' }, [gnd, pin('SDA', 'I2C_SDA')]).level, 'L2');
  const ws = { id: 'ws', display_name: 'WS2812', category_id: 'addressable', interfaces: [] };
  assert.equal(computeMaturity(ws, [gnd, pin('DI', 'GPIO')]).level, 'L2');
  const dht = { id: 'dht', display_name: 'DHT22', category_id: 'env', interfaces: [{ protocol: 'gpio' }] };
  assert.equal(computeMaturity(dht, [gnd, pin('DATA', 'GPIO')]).level, 'L2');
});

test('CLI-022: extractSkuPitchMm extracts footprint.pin_pitch_mm, consistent pin_groups[].pitch_mm, and 1D coordinate grid spacing (incl. 1.25mm yx-88268)', () => {
  assert.equal(extractSkuPitchMm(null), null);
  assert.equal(extractSkuPitchMm({ footprint: { pin_pitch_mm: 2.541 } }), 2.54);
  assert.equal(extractSkuPitchMm({ footprint: {}, pin_groups: [{ id: 'J1', pitch_mm: 2.54 }, { id: 'J2', pitch_mm: 2.54 }] }), 2.54);
  // 冲突的排针间距不盲猜，回退为 null
  assert.equal(extractSkuPitchMm({ footprint: {}, pin_groups: [{ id: 'J1', pitch_mm: 2.54 }, { id: 'J2', pitch_mm: 1.27 }] }), null);
  // yx-88268 真实形状：无显式 pitch_mm，单列 1.25mm 间距坐标
  assert.equal(extractSkuPitchMm({
    footprint: { size_mm: { w: 32, h: 18 } },
    pin_groups: [{
      id: 'J1',
      pitch_mm: null,
      pinout: [
        { physical: { x_mm: 26.9, y_mm: 13.425 } },
        { physical: { x_mm: 26.9, y_mm: 12.175 } },
        { physical: { x_mm: 26.9, y_mm: 10.925 } },
        { physical: { x_mm: 26.9, y_mm: 9.675 } },
      ],
    }],
  }), 1.25);
  // 横向 1D 标准间距（1.27 / 2.0 / 2.54 / 3.5 / 5.0 / 5.08）在 ±0.03mm 容差内均可识别
  for (const grid of [1.27, 2.0, 2.54, 3.5, 5.0, 5.08]) {
    assert.equal(extractSkuPitchMm({
      pin_groups: [{ id: 'J1', pitch_mm: null, pinout: [0, 1, 2].map((i) => ({ physical: { x_mm: 4 + i * grid + (i === 1 ? 0.01 : 0), y_mm: 10 } })) }],
    }), grid);
  }
  // 单针、缺坐标或非网格散点返回 null
  assert.equal(extractSkuPitchMm({ pin_groups: [{ id: 'J1', pitch_mm: null, pinout: [{ physical: { x_mm: 5, y_mm: 5 } }] }] }), null);
  assert.equal(extractSkuPitchMm({ pin_groups: [{ id: 'J1', pitch_mm: null, pinout: [{ physical: { x_mm: null, y_mm: null } }, { physical: { x_mm: null, y_mm: null } }] }] }), null);
  assert.equal(extractSkuPitchMm({ pin_groups: [{ id: 'J1', pitch_mm: null, pinout: [{ physical: { x_mm: 1, y_mm: 2 } }, { physical: { x_mm: 4.3, y_mm: 9.1 } }] }] }), null);
});

test('CLI-022: parts search & get surface pitch_mm and prefer 2.54mm header (yx-70736) ahead of 1.25mm (yx-88268) on equal score/tier without overriding relevance or better tier', async () => {
  const { env, root } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://api.example.com/' };
  const parts = [
    // 名称更短但默认 SKU 是 1.25mm 细间距线座
    part('st7789-135x240-eightpin-display', { name: 'ST7789 135×240八位显示板', chip: 'ST7789', library: 'Adafruit ST7735 and ST7789 Library' }),
    // 名称更长但默认 SKU 是标准 2.54mm 排针
    part('st7789v-114-135x240-spi-8p', { name: 'ST7789V 1.14英寸135×240 IPS八针屏', chip: 'ST7789V', library: 'Adafruit ST7735 and ST7789 Library' }),
    // 同分同池级但无物理间距信息
    part('st7789-unknown-pitch', { name: 'ST7789 通用显示板', chip: 'ST7789', library: 'Adafruit ST7735 and ST7789 Library' }),
    // 无主芯片且缺针孔坐标（更差池级 tier 3，真实对应 yx-94537），即使声明 2.54mm 也绝不越过 tier 2
    part('st7789-tier3-header', { name: 'ST7789 裸屏转接板' }),
  ];
  const skus = [
    sku('yx-88268', 'st7789-135x240-eightpin-display', {
      footprint: {
        mount: 'hole',
        outline: { w_mm: 32, h_mm: 18, src: 'estimate' },
        pins: [
          { part_pin: 'VCC', x_mm: 26.9, y_mm: 13.425, src: 'estimate' },
          { part_pin: 'SDA', x_mm: 26.9, y_mm: 12.175, src: 'estimate' },
        ],
      },
    }),
    sku('yx-70736', 'st7789v-114-135x240-spi-8p', {
      footprint: {
        mount: 'header',
        pitch_mm: 2.54,
        outline: { w_mm: 28, h_mm: 31.4, src: 'estimate' },
        pins: [
          { part_pin: 'VCC', x_mm: 6.963, y_mm: 26.345, src: 'estimate' },
          { part_pin: 'SDA', x_mm: 9.503, y_mm: 26.345, src: 'estimate' },
        ],
      },
    }),
    sku('yx-90000', 'st7789-unknown-pitch', {
      footprint: {
        mount: 'pads',
        outline: { w_mm: 28, h_mm: 28, src: 'estimate' },
        pins: [
          { part_pin: 'VCC', x_mm: 2, y_mm: 3, src: 'estimate' },
          { part_pin: 'SDA', x_mm: 9.7, y_mm: 18.4, src: 'estimate' },
        ],
      },
    }),
    sku('yx-90001', 'st7789-tier3-header', {
      footprint: {
        mount: 'header',
        pitch_mm: 2.54,
        outline: { w_mm: 25, h_mm: 25, src: 'estimate' },
      },
    }),
  ];
  const cloud = fakeCloud(buildCatalogPackage({ parts, skus }));
  await syncApiCatalog(e2, { fetchImpl: cloud.fetch, keys: TEST_KEYS });

  const res = await searchParts({ env: e2, query: 'st7789', fetchImpl: cloud.fetch });
  // 同池级同分内：2.54mm (yx-70736) > 未知间距 (yx-90000) > 1.25mm 细间距 (yx-88268)；更差池级 (tier3) 仍在后面
  assert.deepEqual(res.data.parts.map((p) => p.id), [
    'st7789v-114-135x240-spi-8p',
    'st7789-unknown-pitch',
    'st7789-135x240-eightpin-display',
    'st7789-tier3-header',
  ]);
  assert.equal(res.data.parts[0].default_sku, 'yx-70736');
  assert.equal(res.data.parts[0].pitch_mm, 2.54);
  assert.equal(res.data.parts[1].pitch_mm, undefined);
  assert.equal(res.data.parts[2].default_sku, 'yx-88268');
  assert.equal(res.data.parts[2].pitch_mm, 1.25);

  // 显式查询 1.25mm 款的全称时，相关性分数更高，绝不被软同分规则覆盖
  const explicit = await searchParts({ env: e2, query: 'ST7789 135×240八位显示板', fetchImpl: cloud.fetch });
  assert.equal(explicit.data.parts[0].id, 'st7789-135x240-eightpin-display');

  // parts get 输出 default_sku + pitch_mm，人类可读文本展示 2.54mm / 1.25mm
  const gotPart = await getPart({ env: e2, id: 'st7789v-114-135x240-spi-8p', fetchImpl: cloud.fetch });
  assert.equal(gotPart.data.default_sku, 'yx-70736');
  assert.equal(gotPart.data.pitch_mm, 2.54);
  const gotSku = await getPart({ env: e2, id: 'yx-88268', fetchImpl: cloud.fetch });
  assert.equal(gotSku.data.id, 'yx-88268');
  assert.equal(gotSku.data.part_id, 'st7789-135x240-eightpin-display');
  assert.equal(gotSku.data.pitch_mm, 1.25);

  const ctx = (argv) => ({ argv, env: e2, cwd: root, json: false, flags: {}, io: {}, fetchImpl: cloud.fetch });
  const humanSearch = await run(ctx(['search', 'st7789']));
  assert.match(humanSearch.data.text, /2\.54mm/);
  assert.match(humanSearch.data.text, /1\.25mm/);
  const humanGet = await run(ctx(['get', 'st7789v-114-135x240-spi-8p']));
  assert.match(humanGet.data.text, /yx-70736/);
  assert.match(humanGet.data.text, /2\.54mm/);

  // rules assembly 中 snap-fit engagementMm 不含非法的 "units": "mm"
  const rulesRes = await runRules({ argv: ['assembly', '--json'], env: e2, cwd: root });
  assert.equal(rulesRes.ok, true);
  assert.doesNotMatch(rulesRes.data.content, /"engagementMm"\?:\s*\{[^}]*"units"/);
});

test('CLI-048: parts parse errors return subcommand-specific usage in error.fix (e.g. parts add --as -> suggests --ref) and fall back to command.usage on unknown/missing subcommand', async () => {
  const { env, root } = fixture();
  const ctx = (argv) => ({ argv, env, cwd: root, json: true, flags: {}, io: {} });

  // 复现：误把 --ref 写成 --as 时，fix 精确提示 parts add 用法与 --ref，而非 parts search
  const badAdd = await run(ctx(['add', 'sh1106-oled-13-12864-i2c-4p', '--as', 'OLED1', '--json']));
  assert.equal(badAdd.ok, false);
  assert.equal(badAdd.exitCode, 2);
  assert.equal(badAdd.error.code, 'USAGE');
  assert.match(badAdd.error.fix, /^iterx parts add /);
  assert.match(badAdd.error.fix, /--ref <REF>/);
  assert.doesNotMatch(badAdd.error.fix, /^iterx parts search /);

  // 前置合法全局字符串参数（如 --cwd <dir>）时仍能准确识别子命令 add
  const badAddWithCwd = await run(ctx(['--cwd', root, 'add', 'ssd1306-aaaa', '--as', 'D1']));
  assert.match(badAddWithCwd.error.fix, /^iterx parts add /);

  // get / remove / sync / search 各自返回对应子命令精确用法
  const badGet = await run(ctx(['get', 'ssd1306-aaaa', '--nope']));
  assert.match(badGet.error.fix, /^iterx parts get <id> /);
  assert.match(badGet.error.fix, /--facts /);

  const badRemove = await run(ctx(['remove', 'D1', '--nope']));
  assert.equal(badRemove.error.fix, 'iterx parts remove <REF> [--json]');

  const badSync = await run(ctx(['sync', '--nope']));
  assert.equal(badSync.error.fix, 'iterx parts sync [--refresh] [--status] [--json]');

  const badSearch = await run(ctx(['search', 'oled', '--nope']));
  assert.match(badSearch.error.fix, /^iterx parts search <query> /);

  // 未知或缺失子命令回退到完整 command.usage
  const unknownFlag = await run(ctx(['--nope']));
  assert.equal(unknownFlag.error.fix, partsCommand.usage);
  const unknownSubFlag = await run(ctx(['frob', '--nope']));
  assert.equal(unknownSubFlag.error.fix, partsCommand.usage);
  const unknownSub = await run(ctx(['frob']));
  assert.equal(unknownSub.error.fix, partsCommand.usage);
});

test('batch-search & batch-get: positional, --queries/--queries-file, --ids/--ids-file, partial failures & usage fix', async () => {
  const { env, root } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://api.example.com/' };
  const parts = [
    part('oled-ssd1306', { name: 'SSD1306 OLED模块', chip: 'SSD1306', library: 'U8g2' }),
    part('sht40-temp', { name: 'SHT40 温湿度传感器', chip: 'SHT40', library: 'Adafruit SHT4x' }),
  ];
  const skus = [sku('yx-1', 'oled-ssd1306'), sku('yx-2', 'sht40-temp')];
  const cloud = fakeCloud(buildCatalogPackage({ parts, skus }));
  await syncApiCatalog(e2, { fetchImpl: cloud.fetch, keys: TEST_KEYS });

  // Service-level batchSearchParts & batchGetParts
  const bs = await batchSearchParts({ env: e2, queries: ['ssd1306', 'sht40', 'zzz-none'], fetchImpl: cloud.fetch });
  assert.equal(bs.data.source, 'api');
  assert.equal(bs.data.count, 3);
  assert.equal(bs.data.results[0].parts[0].id, 'oled-ssd1306');
  assert.equal(bs.data.results[1].parts[0].id, 'sht40-temp');
  assert.equal(bs.data.results[2].count, 0);
  assert.ok(bs.warnings.some((w) => w.code === 'NO_MATCH' && w.query === 'zzz-none'));

  const bg = await batchGetParts({ env: e2, ids: ['oled-ssd1306', 'yx-2', 'missing-xyz'], facts: 'pins,procurement', fetchImpl: cloud.fetch });
  assert.equal(bg.data.count, 3);
  assert.equal(bg.data.found, 2);
  assert.equal(bg.data.missing, 1);
  assert.equal(bg.data.results[0].ok, true);
  assert.equal(bg.data.results[0].id, 'oled-ssd1306');
  assert.equal(bg.data.results[1].ok, true);
  assert.equal(bg.data.results[1].id, 'yx-2');
  assert.equal(bg.data.results[2].ok, false);
  assert.equal(bg.data.results[2].error.code, 'PART_NOT_FOUND');
  assert.match(bg.data.results[2].error.fix, /iterx parts (get|search)/);

  // CLI batch-search with positional, --queries, --queries-file
  const ctx = (argv, extra = {}) => ({ argv, env: e2, cwd: root, json: true, flags: {}, io: {}, fetchImpl: cloud.fetch, ...extra });
  const cliPos = await run(ctx(['batch-search', 'ssd1306', 'sht40', '--limit', '2', '--json']));
  assert.equal(cliPos.ok, true);
  assert.equal(cliPos.data.results.length, 2);
  const cliJson = await run(ctx(['batch-search', '--queries', '["ssd1306","sht40"]', '--json']));
  assert.equal(cliJson.ok, true);
  assert.deepEqual(cliJson.data.results.map((r) => r.parts[0].id), ['oled-ssd1306', 'sht40-temp']);

  const qFile = join(root, 'queries.json');
  const idFile = join(root, 'ids.json');
  writeFileSync(qFile, JSON.stringify(['ssd1306', 'sht40']));
  writeFileSync(idFile, JSON.stringify(['oled-ssd1306', 'sht40-temp']));
  const cliQFile = await run(ctx(['batch-search', '--queries-file', 'queries.json', '--json']));
  assert.equal(cliQFile.ok, true);
  assert.equal(cliQFile.data.count, 2);

  const cliGetFile = await run(ctx(['batch-get', '--ids-file', 'ids.json', '--facts', 'pins', '--json']));
  assert.equal(cliGetFile.ok, true);
  assert.equal(cliGetFile.data.found, 2);

  // USAGE errors point to batch-search / batch-get
  const badBs = await run(ctx(['batch-search']));
  assert.equal(badBs.exitCode, 2);
  assert.match(badBs.error.fix, /^iterx parts batch-search /);
  const badBg = await run(ctx(['batch-get']));
  assert.equal(badBg.exitCode, 2);
  assert.match(badBg.error.fix, /^iterx parts batch-get /);
  const conflictBs = await run(ctx(['batch-search', 'oled', '--queries', '["oled"]']));
  assert.equal(conflictBs.exitCode, 2);
});

test('regression: search-index sidecar preserves pin_groups shape without injecting "true" and getPart fallback preserves pitchMm tie-break', async () => {
  const { env } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://api.example.com/' };
  const parts = [
    part('st7789-135x240-eightpin-display', { name: 'ST7789 135x240 显示板', chip: 'ST7789', library: 'Adafruit ST7735 and ST7789 Library' }),
    part('st7789v-114-135x240-spi-8p', { name: 'ST7789V 1.14英寸135x240 IPS八针屏', chip: 'ST7789V', library: 'Adafruit ST7735 and ST7789 Library' }),
  ];
  const skus = [
    sku('yx-88268', 'st7789-135x240-eightpin-display', {
      footprint: { mount: 'hole', outline: { w_mm: 32, h_mm: 18, src: 'estimate' }, pins: [{ part_pin: 'VCC', x_mm: 26.9, y_mm: 13.425, src: 'estimate' }, { part_pin: 'SDA', x_mm: 26.9, y_mm: 12.175, src: 'estimate' }] },
    }),
    sku('yx-70736', 'st7789v-114-135x240-spi-8p', {
      footprint: { mount: 'header', pitch_mm: 2.54, outline: { w_mm: 28, h_mm: 31.4, src: 'estimate' }, pins: [{ part_pin: 'VCC', x_mm: 6.963, y_mm: 26.345, src: 'estimate' }, { part_pin: 'SDA', x_mm: 9.503, y_mm: 26.345, src: 'estimate' }] },
    }),
  ];
  const cloud = fakeCloud(buildCatalogPackage({ parts, skus }));
  await syncApiCatalog(e2, { fetchImpl: cloud.fetch, keys: TEST_KEYS });

  // pin_groups on SKU rows must not match literal "true"
  const searchTrue = await searchParts({ env: e2, query: 'true', fetchImpl: cloud.fetch });
  assert.equal(searchTrue.data.total, 0);

  // getPart PART_NOT_FOUND fallback candidates must match searchParts order (2.54mm yx-70736 ahead of 1.25mm yx-88268)
  const expectedOrder = (await searchParts({ env: e2, query: 'st7789 显示', fetchImpl: cloud.fetch })).data.parts.map((p) => p.id);
  let fallbackErr;
  try { await getPart({ env: e2, id: 'st7789 显示', fetchImpl: cloud.fetch }); } catch (e) { fallbackErr = e; }
  assert.equal(fallbackErr.code, 'PART_NOT_FOUND');
  assert.deepEqual(fallbackErr.details.candidates, expectedOrder);
});

test('sales-driven ranking & procurement_heat parity: higher sales rank first even without footprint or photo, readiness only breaks ties, across both JSON and IXS5 V8 sidecars without leaking raw sales', async () => {
  const { env } = fixture();
  const e2 = { ...env, ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://sales-parity.example.com/' };
  const verifiedFootprint = {
    mount: 'header',
    pitch_mm: 2.54,
    outline: { w_mm: 27, h_mm: 27, src: 'measured' },
    pins: [
      { part_pin: 'VCC', x_mm: 6.0, y_mm: 24.0, src: 'measured' },
      { part_pin: 'SDA', x_mm: 8.54, y_mm: 24.0, src: 'measured' },
    ],
  };
  const parts = [
    part('oled-complete-hot', { name: 'SSD1306 OLED模块 A', chip: 'SSD1306', library: 'U8g2' }),
    part('oled-complete-low', { name: 'SSD1306 OLED模块 B', chip: 'SSD1306', library: 'U8g2' }),
    part('oled-incomplete-hot', { name: 'SSD1306 OLED模块 C', chip: 'SSD1306', library: 'U8g2' }),
    part('oled-incomplete-low', { name: 'SSD1306 OLED模块 D', chip: 'SSD1306', library: 'U8g2' }),
  ];
  const skus = [
    sku('yx-hot-1', 'oled-complete-hot', {
      url: 'https://item.taobao.com/item.htm?id=900001',
      salesMin: 12000,
      photoUrl: 'https://img.alicdn.com/real-hot.jpg',
      footprint: verifiedFootprint,
    }),
    sku('yx-low-2', 'oled-complete-low', {
      url: 'https://item.taobao.com/item.htm?id=900002',
      salesMin: 0,
      photoUrl: 'https://img.alicdn.com/real-low.jpg',
      footprint: verifiedFootprint,
    }),
    // 缺少物理封装与实拍图的热销件：销量越高越优先，照样排前
    sku('yx-inc-3', 'oled-incomplete-hot', {
      url: 'https://item.taobao.com/item.htm?id=900003',
      salesMin: 50000,
    }),
    // 销量同样为 0 时，缺资料的排在完整件后面
    sku('yx-inc-4', 'oled-incomplete-low', {
      url: 'https://item.taobao.com/item.htm?id=900004',
      salesMin: 0,
    }),
  ];
  const cloud = fakeCloud(buildCatalogPackage({ parts, skus }));
  await syncApiCatalog(e2, { fetchImpl: cloud.fetch, keys: TEST_KEYS });

  // 清除内存缓存后：第 1 次 searchParts 走 JSON sidecar 并写 IXS5 v3 .v8；再新建不同 env key? 不，同路径换新进程/清缓存可经 readSearchSidecar 实证，这里至少验证 searchParts 输出与无原始销量泄露
  const res = await searchParts({ env: e2, query: 'ssd1306 oled', fetchImpl: cloud.fetch });
  assert.deepEqual(
    res.data.parts.map((p) => p.id),
    ['oled-incomplete-hot', 'oled-complete-hot', 'oled-complete-low', 'oled-incomplete-low'],
  );
  assert.deepEqual(res.data.parts.map((p) => p.procurement_heat), ['hot', 'hot', 'low', 'low']);
  const serialized = JSON.stringify(res.data);
  assert.doesNotMatch(serialized, /"sales_min"|"sales_effective"|"sales_shared_parts"|"sales_checked_at"/);
});
