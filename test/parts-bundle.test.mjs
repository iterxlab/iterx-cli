/**
 * ITERX_CATALOG_V5_BUNDLE：本地制作验证包（解压后的版本目录）。来源判定、核验与投影来自 cli-core（与桌面 catalog-sync 同一份）：
 * 给了目录就读这个包、不连云端，结果与同一份记录经云端包得到的完全相同；remote 或未设走云端；off/none/0/false/URL 关闭云端；
 * 清单没变用缓存的投影行（同桌面），被改坏的包整包拒收（PARTS_BUNDLE_INVALID，退出码 3），不回退别的来源；--source local 不受影响。
 * 夹具由 helpers/catalog-v5 现场写出（writeCatalogBundleDir）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { syncApiCatalog, scanJsonRowsOffsets, writeCacheWithRowOffsets, writeSearchSidecar, readSearchSidecar, readGetSidecar } from '../src/parts/cloud.mjs';
import { catalogBundleSource, loadBundleIndex } from '../src/parts/bundle.mjs';
import { searchParts, getPart, batchGetParts, openCatalog } from '../src/parts/service.mjs';
import { openAdoptionCatalog } from '../src/parts/adopt.mjs';
import { createSearcher } from '../src/parts/search.mjs';
import { buildCatalogSelectionIndex } from '../src/generated/cli-core.generated.js';
import { run } from '../src/commands/parts.mjs';
import { TEST_KEYS, buildCatalogPackage, fakeCloud, part, sku, writeCatalogBundleDir } from './helpers/catalog-v5.mjs';

const PARTS = [
  part('oled-ssd1306', { name: 'SSD1306 OLED 0.96', chip: 'SSD1306', aliases: ['OLED 128x64'], library: 'Adafruit SSD1306' }),
  part('oled-sh1106', { name: 'SH1106 OLED 1.3', chip: 'SH1106' }),
  part('relay-1ch', { name: 'Relay module' }),
];
const SKUS = [sku('yx-1001', 'oled-ssd1306'), sku('yx-1002', 'oled-ssd1306', { price: 7.5 })];

function setup(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'iterx-bundle-'));
  const bundle = writeCatalogBundleDir(join(root, 'releases', 'v1'), { parts: PARTS, skus: SKUS });
  // 离线目录指向不存在的位置：只验证验证包/云端路径
  const env = { HOME: root, ITERX_HOME: join(root, 'home'), ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://staging.example.test', ITERX_PARTS_DIR: join(root, 'no-offline-parts'), ITERX_CATALOG_V5_BUNDLE: bundle.dir, ...extra };
  return { root, bundle, env };
}

/** 任何联网都算错：验证包路径不能碰云端。 */
const noNetwork = async (url) => { throw new Error(`unexpected network call ${url}`); };

test('source rules come from cli-core: directory / remote / disabled, directory resolved against cwd', () => {
  assert.deepEqual(catalogBundleSource({}), { kind: 'remote' });
  assert.deepEqual(catalogBundleSource({ ITERX_CATALOG_V5_BUNDLE: ' Remote ' }), { kind: 'remote' });
  for (const value of ['off', 'none', '0', 'FALSE', 'https://tos.example/x']) assert.deepEqual(catalogBundleSource({ ITERX_CATALOG_V5_BUNDLE: value }), { kind: 'disabled', value });
  const cwd = mkdtempSync(join(tmpdir(), 'iterx-bundle-cwd-'));
  const local = catalogBundleSource({ ITERX_CATALOG_V5_BUNDLE: 'rel/v1' }, cwd);
  assert.equal(local.kind, 'local');
  assert.equal(local.dir, join(cwd, 'rel', 'v1'));
});

test('a bundle directory replaces the cloud: same rows, records and ranking as the same records through the signed package', async () => {
  const { env } = setup();
  const local = await searchParts({ env, query: 'SSD1306 0.96 OLED I2C', fetchImpl: noNetwork });
  assert.equal(local.data.source, 'bundle');
  assert.deepEqual(local.warnings.filter((w) => w.code !== 'PARTIAL_MATCH'), []);

  // 同一份记录经云端签名包
  const cloudEnv = { ...env, ITERX_CATALOG_V5_BUNDLE: 'remote', ITERX_HOME: join(env.HOME, 'cloud-home') };
  const cloud = fakeCloud(buildCatalogPackage({ parts: PARTS, skus: SKUS }));
  await syncApiCatalog(cloudEnv, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const remote = await searchParts({ env: cloudEnv, query: 'SSD1306 0.96 OLED I2C', fetchImpl: cloud.fetch });
  assert.equal(remote.data.source, 'api');
  assert.deepEqual(local.data.parts, remote.data.parts, 'bundle and cloud give the same hits in the same order');
  assert.equal(local.data.parts[0].id, 'oled-ssd1306');

  const opened = await openCatalog({ env, fetchImpl: noNetwork });
  const openedCloud = await openCatalog({ env: cloudEnv, fetchImpl: cloud.fetch });
  assert.deepEqual(opened.rows, openedCloud.rows, 'projected rows are identical');
});

test('get reads parts and SKUs from the bundle with procurement aggregated across SKUs', async () => {
  const { env } = setup();
  const r = await getPart({ env, id: 'oled-ssd1306', facts: 'procurement', fetchImpl: noNetwork });
  assert.equal(r.data.source, 'bundle');
  assert.deepEqual(r.data.procurement.skus.map((s) => s.sku_id).sort(), ['yx-1001', 'yx-1002']);
  const skuGet = await getPart({ env, id: 'yx-1002', facts: 'procurement', fetchImpl: noNetwork });
  assert.equal(skuGet.data.id, 'yx-1002');
});

test('an unchanged manifest reuses the cached projection (like the desktop); --refresh re-verifies and rejects a tampered bundle', async () => {
  const { env, bundle } = setup();
  const first = loadBundleIndex(env, bundle.dir);
  assert.equal(first.cached, false);
  assert.equal(first.manifestSha256, bundle.manifestSha256);
  assert.match(first.etag, new RegExp(`^v5:${bundle.manifestSha256}\\+p\\d+$`));
  const second = loadBundleIndex(env, bundle.dir);
  assert.equal(second.cached, true);
  assert.deepEqual(second.rows, first.rows);

  writeFileSync(join(bundle.dir, 'skus.jsonl'), readFileSync(join(bundle.dir, 'skus.jsonl'), 'utf8').replace('yx-1002', 'yx-9999'));
  await assert.rejects(searchParts({ env, query: 'oled', refresh: true, fetchImpl: noNetwork }), (e) => {
    assert.equal(e.code, 'PARTS_BUNDLE_INVALID');
    assert.equal(e.exit, 3);
    assert.match(e.message, /skus\.jsonl/);
    assert.match(e.fix, /ITERX_CATALOG_V5_BUNDLE/);
    return true;
  });
});

test('a directory without a manifest is PARTS_BUNDLE_INVALID even in auto mode (no silent fallback to the cloud or offline parts)', async () => {
  const { env, root } = setup();
  const missing = { ...env, ITERX_CATALOG_V5_BUNDLE: join(root, 'does-not-exist') };
  await assert.rejects(searchParts({ env: missing, query: 'oled', fetchImpl: noNetwork }), (e) => e.code === 'PARTS_BUNDLE_INVALID' && e.exit === 3);
});

test('remote keeps the cloud path; off disables the cloud (auto → offline catalog, api → PARTS_CLOUD_DISABLED); --source local ignores the bundle', async () => {
  const { env } = setup();
  const cloud = fakeCloud(buildCatalogPackage({ parts: PARTS, skus: SKUS }));
  const remoteEnv = { ...env, ITERX_CATALOG_V5_BUNDLE: 'remote' };
  await syncApiCatalog(remoteEnv, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const remote = await searchParts({ env: remoteEnv, query: 'oled', fetchImpl: cloud.fetch });
  assert.equal(remote.data.source, 'api');
  assert.ok(cloud.count('release') >= 1);

  const off = { ...env, ITERX_CATALOG_V5_BUNDLE: 'off' };
  await assert.rejects(searchParts({ env: off, query: 'oled', fetchImpl: noNetwork }), (e) => e.code === 'PARTS_SOURCE_MISSING');
  await assert.rejects(searchParts({ env: off, query: 'oled', source: 'api', fetchImpl: noNetwork }), (e) => e.code === 'PARTS_CLOUD_DISABLED' && e.exit === 3);

  await assert.rejects(searchParts({ env, query: 'oled', source: 'local', fetchImpl: noNetwork }), (e) => e.code === 'PARTS_SOURCE_MISSING', '--source local only reads the offline catalog');
});

test('iterx parts sync verifies the bundle instead of downloading; off refuses to sync', async () => {
  const { env, bundle } = setup();
  const ctx = (argv, e = env) => ({ argv, env: e, cwd: e.HOME, json: true, flags: {}, io: {}, fetchImpl: noNetwork });
  const synced = await run(ctx(['sync']));
  assert.equal(synced.ok, true, JSON.stringify(synced));
  assert.equal(synced.data.source, 'bundle');
  assert.equal(synced.data.bundle, bundle.dir);
  assert.deepEqual([synced.data.parts, synced.data.skus, synced.data.upToDate], [3, 2, false]);
  const again = await run(ctx(['sync']));
  assert.equal(again.data.upToDate, true);
  const off = await run(ctx(['sync'], { ...env, ITERX_CATALOG_V5_BUNDLE: 'none' }));
  assert.equal(off.ok, false);
  assert.equal(off.error.code, 'PARTS_CLOUD_DISABLED');
});

test('bundle search-index sidecar gives 100% identical results to full bundle load and stays valid across manifest changes', async () => {
  const { env, bundle } = setup();
  const full = loadBundleIndex(env, bundle.dir);
  const fullHits = createSearcher(full)('SSD1306 oled', { limit: 10 });
  const sidecarSearch = await searchParts({ env, query: 'SSD1306 oled', fetchImpl: noNetwork });
  assert.equal(sidecarSearch.data.total, fullHits.total);
  assert.equal(sidecarSearch.data.parts.length, fullHits.hits.length);
  for (let i = 0; i < fullHits.hits.length; i++) {
    assert.equal(sidecarSearch.data.parts[i].id, fullHits.hits[i].rec.id);
    assert.equal(sidecarSearch.data.parts[i].score, Math.round(fullHits.hits[i].score * 10) / 10);
    assert.deepEqual(sidecarSearch.data.parts[i].recommendation, fullHits.hits[i].recommendation);
    assert.deepEqual(sidecarSearch.data.parts[i].pool, fullHits.hits[i].pool);
  }

  // Replacing the bundle manifest invalidates both mem cache and sidecar
  const b2 = writeCatalogBundleDir(bundle.dir, { parts: PARTS.slice(1), skus: [] });
  assert.notEqual(b2.manifestSha256, bundle.manifestSha256);
  const afterUpdate = await searchParts({ env, query: 'SSD1306', fetchImpl: noNetwork });
  assert.equal(afterUpdate.data.count, 0);
});

test('bundle get-index byte-offset sidecar matches full load across get/batch-get/adopt and handles JSON escapes & invalidation', async () => {
  const { env, bundle } = setup();
  const full = loadBundleIndex(env, bundle.dir);
  const cacheDir = join(env.ITERX_HOME, 'cache');
  const cacheFile = join(cacheDir, (await import('node:fs')).readdirSync(cacheDir).find((f) => f.endsWith('.json') && !f.includes('.search-index.') && !f.includes('.get-index.')));
  const getIndexFile = cacheFile.replace(/\.json$/, '.get-index.json');
  assert.ok(existsSync(getIndexFile), 'loadBundleIndex writes *.get-index.json sidecar');

  // Verify direct offset-backed lookup returns 100% identical part & SKU entries to full bundle
  const sidecar = readGetSidecar(getIndexFile, cacheFile, { dir: bundle.dir, etag: full.etag, manifestSha256: full.manifestSha256 }, 'bundle');
  assert.ok(sidecar?.lookup?.offsetBacked);
  const directPart = sidecar.lookup.resolveEntry('oled-ssd1306');
  assert.equal(directPart.part.id, 'oled-ssd1306');
  assert.deepEqual(directPart.procurement.skus.map((s) => s.sku_id).sort(), ['yx-1001', 'yx-1002']);
  const directSku = sidecar.lookup.resolveEntry('yx-1002');
  assert.equal(directSku.catalogId, 'yx-1002');

  // getPart (--facts all, --full, alias, SKU), batchGetParts, and openAdoptionCatalog all work seamlessly
  const gAll = await getPart({ env, id: 'oled-ssd1306', facts: 'all', fetchImpl: noNetwork });
  const gFull = await getPart({ env, id: 'OLED 128x64', full: true, fetchImpl: noNetwork });
  assert.equal(gAll.data.id, 'oled-ssd1306');
  assert.ok(Array.isArray(gAll.data.pins) && gAll.data.pins.length > 0);
  assert.equal(gAll.data.procurement.skus.length, 2);
  assert.equal(gFull.data.part.id, 'oled-ssd1306');

  const bg = await batchGetParts({ env, ids: ['oled-ssd1306', 'yx-1002', 'missing-xyz'], facts: 'pins,procurement', fetchImpl: noNetwork });
  assert.equal(bg.data.found, 2);
  assert.equal(bg.data.missing, 1);
  assert.equal(bg.data.results[0].id, 'oled-ssd1306');
  assert.equal(bg.data.results[1].id, 'yx-1002');

  const adoptCat = await openAdoptionCatalog({ env, fetchImpl: noNetwork });
  const adopted = await adoptCat.resolve('oled-ssd1306');
  assert.equal(adopted.partId, 'oled-ssd1306');

  // scanJsonRowsOffsets handles pretty-printed JSON, escaped quotes/backslashes, nested "rows":[ strings, and UTF-8
  const tricky = {
    version: 1,
    note: 'fake "rows":[1,2] \\"escaped\\" 中文',
    nested: { rows: [{ ignored: true }] },
    rows: [
      { id: 'r1', text: 'line "with" \\\\ quotes 中文🚀' },
      { id: 'r2', arr: [{ a: 1 }, { b: ']}' }] },
    ],
  };
  const prettyBuf = Buffer.from(JSON.stringify(tricky, null, 2), 'utf8');
  const offs = scanJsonRowsOffsets(prettyBuf);
  assert.equal(offs.length, 2);
  assert.deepEqual(JSON.parse(prettyBuf.subarray(offs[0][0], offs[0][0] + offs[0][1]).toString('utf8')), tricky.rows[0]);
  assert.deepEqual(JSON.parse(prettyBuf.subarray(offs[1][0], offs[1][0] + offs[1][1]).toString('utf8')), tricky.rows[1]);

  // Deleting main cacheFile invalidates get-index sidecar immediately
  rmSync(cacheFile);
  assert.equal(readGetSidecar(getIndexFile, cacheFile, { dir: bundle.dir, etag: full.etag, manifestSha256: full.manifestSha256 }, 'bundle'), null);
});

test('writeCacheWithRowOffsets newline framing + scanJsonRowsOffsets fast path, fallback & IXS5 columnar sidecar roundtrip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iterx-r2-cache-'));
  try {
    // 1) Framed fast path: empty rows, minimal {}, escaped newlines & ", \n" inside strings, UTF-8
    const emptyFile = join(dir, 'empty.json');
    const emptyOffs = writeCacheWithRowOffsets(emptyFile, { version: 4 }, []);
    assert.deepEqual(emptyOffs, []);
    const emptyBuf = readFileSync(emptyFile);
    assert.deepEqual(JSON.parse(emptyBuf.toString('utf8')), { version: 4, rows: [] });
    assert.deepEqual(scanJsonRowsOffsets(emptyBuf), []);

    const rows = [
      {},
      { id: 'r1', text: 'embedded\nnewline, \n "quotes" \\\\ 中文🚀', nested: [{ a: 1 }, { b: ' \n]}' }] },
      { id: 'r2', arr: [1, 2, 3] },
    ];
    const framedFile = join(dir, 'framed.json');
    const writtenOffs = writeCacheWithRowOffsets(framedFile, { version: 4, base: 'https://api.iterx.ai/api' }, rows);
    const framedBuf = readFileSync(framedFile);
    assert.deepEqual(JSON.parse(framedBuf.toString('utf8')).rows, rows);
    const scannedOffs = scanJsonRowsOffsets(framedBuf, rows.length);
    assert.deepEqual(scannedOffs, writtenOffs);
    for (let i = 0; i < rows.length; i++) {
      const [off, len] = scannedOffs[i];
      assert.deepEqual(JSON.parse(framedBuf.subarray(off, off + len).toString('utf8')), rows[i]);
    }

    // 2) Adversarial crafted JSON with raw newline inside nested array must fall back safely to RFC 8259 scanner
    const crafted = Buffer.from('{"rows":[\n{"a":[{"x":1},\n{"y":2}]}\n]}', 'utf8');
    const craftedOffs = scanJsonRowsOffsets(crafted);
    assert.equal(craftedOffs.length, 1);
    assert.deepEqual(JSON.parse(crafted.subarray(craftedOffs[0][0], craftedOffs[0][0] + craftedOffs[0][1]).toString('utf8')), { a: [{ x: 1 }, { y: 2 }] });

    // 3) IXS5 columnar V8 search sidecar roundtrip (including canWire=true/false/null, board filter, and NUL char lossless fallback)
    for (const withNul of [false, true]) {
      const tag = withNul ? 'nul' : 'blob';
      const cFile = join(dir, `cat-${tag}.json`);
      const scFile = join(dir, `cat-${tag}.search-index.json`);
      const v8File = join(dir, `cat-${tag}.search-index.v8`);
      const popFile = join(dir, `cat-${tag}.pop.json`);
      const sampleRows = [
        {
          id: 'p-wire-true', slug: 'p-wire-true', part_id: 'p-wire-true', sku_id: null,
          display_name: withNul ? 'Temp\0Sensor A' : 'Temp Sensor A', kind: 'SENSOR', subcategory: 'temperature',
          model_number: 'DHT22', keywords: 'sensor temp humidity', summary: 'wireable sensor',
          part_model: { id: 'p-wire-true', display_name: 'Temp Sensor A', chip: 'DHT22', aliases: ['dht22'], category_id: 'sensor' },
          part_pins: { pins: [{ id: 'VCC', name: 'VCC', type: 'power' }] },
          meta_ext: { catalog_v5: { part_id: 'p-wire-true', index: { part_id: 'p-wire-true', category: 'sensor', subcategory: 'temperature', name: 'Temp Sensor A', aliases: ['dht22'], chip: 'DHT22', search_text: 'temp sensor', can_wire: true, can_flash: false, can_simulate: true, has_3d: true, can_board: true, sku_count: 1 } } },
        },
        {
          id: 'p-wire-false', slug: 'p-wire-false', part_id: 'p-wire-false', sku_id: null,
          display_name: 'Temp Sensor B', kind: 'SENSOR', subcategory: 'temperature',
          model_number: 'DHT11', keywords: 'sensor temp', summary: 'not wireable',
          part_model: { id: 'p-wire-false', display_name: 'Temp Sensor B', chip: 'DHT11', aliases: [], category_id: 'sensor' },
          meta_ext: { catalog_v5: { part_id: 'p-wire-false', index: { part_id: 'p-wire-false', category: 'sensor', subcategory: 'temperature', name: 'Temp Sensor B', aliases: [], chip: 'DHT11', search_text: 'temp sensor', can_wire: false, can_flash: false, can_simulate: false, has_3d: false, can_board: false, sku_count: 1 } } },
        },
        {
          id: 'p-wire-null', slug: 'p-wire-null', part_id: 'p-wire-null', sku_id: null,
          display_name: 'Temp Sensor C', kind: 'SENSOR', subcategory: 'temperature',
          model_number: 'SHT40', keywords: 'sensor temp', summary: 'unknown wireable',
          part_model: { id: 'p-wire-null', display_name: 'Temp Sensor C', chip: 'SHT40', aliases: [], category_id: 'sensor' },
        },
      ];
      const sampleRecs = [
        { id: 'p-wire-true', identity: 'p-wire-true', name: 'Temp Sensor A', chip: 'DHT22', kind: 'sensor', aliases: ['dht22'], tags: [], interfaces: ['i2c'], fqbns: ['any'], libs: [], missing: [], codes: [], platforms: [], maturity: 'L3', voltage: '3.3V', sim: null, status: null, defaultSku: null, pitchMm: 2.54, category: 'sensor', subcategory: '', subcategoryEn: '', skuCount: 1, canWire: true, canFlash: false, canSimulate: true, form: '', summary: '' },
        { id: 'p-wire-false', identity: 'p-wire-false', name: 'Temp Sensor B', chip: 'DHT11', kind: 'sensor', aliases: [], tags: [], interfaces: [], fqbns: ['esp32:esp32:esp32'], libs: [], missing: [], codes: [], platforms: [], maturity: 'L2', voltage: '5V', sim: null, status: null, defaultSku: null, pitchMm: null, category: 'sensor', subcategory: '', subcategoryEn: '', skuCount: 1, canWire: false, canFlash: false, canSimulate: false, form: '', summary: '' },
        { id: 'p-wire-null', identity: 'p-wire-null', name: 'Temp Sensor C', chip: 'SHT40', kind: 'sensor', aliases: [], tags: [], interfaces: ['i2c'], fqbns: ['arduino:avr:uno'], libs: [], missing: [], codes: [], platforms: [], maturity: 'L2', voltage: '3.3V', sim: null, status: null, defaultSku: null, pitchMm: 1.27, category: 'sensor', subcategory: '', subcategoryEn: '', skuCount: 0, canWire: false, canFlash: false, canSimulate: false, form: '', summary: '' },
      ];
      const meta = { base: 'https://api.iterx.ai/api', lane: 'product', manifestSha256: 'a'.repeat(64), counts: { parts: 3, skus: 0 }, fetchedAt: new Date().toISOString() };
      writeCacheWithRowOffsets(cFile, { version: 4, ...meta }, sampleRows);
      writeSearchSidecar(scFile, cFile, popFile, sampleRows, sampleRecs, meta);
      const fromJson = readSearchSidecar(scFile, cFile, popFile, { base: meta.base, lane: meta.lane });
      assert.ok(existsSync(v8File), `IXS5 v8 file written (${tag})`);
      assert.equal(readFileSync(v8File).subarray(0, 4).toString('ascii'), 'IXS5');
      const fromV8 = readSearchSidecar(scFile, cFile, popFile, { base: meta.base, lane: meta.lane });
      assert.equal(fromV8.prebuiltIndex._lazyV8, true);
      assert.equal(fromV8.prebuiltIndex.allDocsHaveRecord, true);
      assert.deepEqual(fromV8.prebuiltIndex.docs.map((d) => d.canWire), [true, false, null]);
      assert.deepEqual(fromV8.prebuiltIndex.docs.map((d) => d.identityId), fromJson.prebuiltIndex.docs.map((d) => d.identityId));
      assert.deepEqual(fromV8.prebuiltIndex.docs.map((d) => d.sharedKeywordId), fromJson.prebuiltIndex.docs.map((d) => d.sharedKeywordId));
      assert.deepEqual(fromV8.prebuiltIndex.docs.map((d) => d.sharedDetailId), fromJson.prebuiltIndex.docs.map((d) => d.sharedDetailId));
      assert.deepEqual(fromV8.prebuiltIndex.docs.map((d) => d.info.sharedKeyword ?? null), fromJson.prebuiltIndex.docs.map((d) => d.info.sharedKeyword ?? null));
      assert.deepEqual(fromV8.prebuiltIndex.docs.map((d) => d.info.sharedDetail ?? null), fromJson.prebuiltIndex.docs.map((d) => d.info.sharedDetail ?? null));
      assert.equal(fromV8.prebuiltIndex.sharedKeywordCount, fromJson.prebuiltIndex.sharedKeywordCount);
      assert.equal(fromV8.prebuiltIndex.sharedDetailCount, fromJson.prebuiltIndex.sharedDetailCount);
      assert.deepEqual([...fromV8.prebuiltIndex.powerDocIds], [...fromJson.prebuiltIndex.powerDocIds]);
      if (withNul) assert.equal(fromV8.prebuiltIndex.docs[0].name, 'Temp\0Sensor A');

      const sJson = createSearcher(fromJson);
      const sV8 = createSearcher(fromV8);
      const rJson = sJson('sensor', { limit: 10 });
      const rV8 = sV8('sensor', { limit: 10 });
      assert.equal(rV8.total, rJson.total);
      assert.deepEqual(rV8.hits.map((h) => [h.rec.id, h.score, h.pool.tier]), rJson.hits.map((h) => [h.rec.id, h.score, h.pool.tier]));
      const rbJson = sJson('sensor', { board: 'uno', limit: 10 });
      const rbV8 = sV8('sensor', { board: 'uno', limit: 10 });
      assert.equal(rbV8.total, rbJson.total);
      assert.deepEqual(rbV8.hits.map((h) => h.rec.id), rbJson.hits.map((h) => h.rec.id));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('IXS5 v3 V8 sidecar preserves admission, bundled-reference exact lookup, salesDelta, and sku/part admission maps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iterx-ixs5-v3-'));
  try {
    const cFile = join(dir, 'cat.json');
    const scFile = join(dir, 'cat.search-index.json');
    const popFile = join(dir, 'cat.pop.json');
    const validFootprint = {
      coordinate_frame: 'module_front_bottom_left_v1',
      size_mm: { w: 28, h: 28 },
    };
    const validPinGroups = [
      { id: 'J1', pinout: [{ id: 'VCC', part_pin_id: 'VCC', physical: { x_mm: 2, y_mm: 2 } }, { id: 'SDA', part_pin_id: 'SDA', physical: { x_mm: 4.54, y_mm: 2 } }] },
    ];
    const sampleRows = [
      {
        id: 'p-hot', slug: 'p-hot', part_id: 'p-hot', sku_id: null,
        display_name: 'Temp Sensor Hot', kind: 'SENSOR', subcategory: 'temperature',
        model_number: 'SHT40', keywords: 'sensor temp', summary: 'complete hot sensor',
        part_model: { id: 'p-hot', display_name: 'Temp Sensor Hot', chip: 'SHT40', aliases: [], category_id: 'sensor' },
        part_pins: { pins: [{ id: 'VCC', name: 'VCC', type: 'power' }] },
        meta_ext: {
          default_sku_slug: 'yx-hot',
          catalog_v5: {
            part_id: 'p-hot',
            pool_grade: '1',
            index: {
              part_id: 'p-hot', category: 'SENSOR', subcategory: 'temperature', name: 'Temp Sensor Hot',
              aliases: [], chip: 'SHT40', search_text: 'temp sensor', default_sku: 'yx-hot',
              sales_min: 9000, sales_effective: 9000, pool_grade: '1',
              can_wire: true, can_flash: false, can_simulate: true, has_3d: true, can_board: true, board_src: 'measured', sku_count: 1,
            },
          },
        },
      },
      {
        id: 'yx-hot', slug: 'yx-hot', part_id: 'p-hot', sku_id: 'yx-hot',
        display_name: 'Temp Sensor Hot SKU', kind: 'SENSOR', subcategory: 'temperature',
        image_url: 'https://img.alicdn.com/real-hot.jpg',
        footprint: validFootprint,
        pin_groups: validPinGroups,
        meta_ext: { catalog_v5: { part_id: 'p-hot', version: { pool_grade: '1' } } },
      },
      {
        id: 'p-low', slug: 'p-low', part_id: 'p-low', sku_id: null,
        display_name: 'Temp Sensor Low', kind: 'SENSOR', subcategory: 'temperature',
        model_number: 'SHT40', keywords: 'sensor temp', summary: 'complete zero-sales sensor',
        part_model: { id: 'p-low', display_name: 'Temp Sensor Low', chip: 'SHT40', aliases: [], category_id: 'sensor' },
        part_pins: { pins: [{ id: 'VCC', name: 'VCC', type: 'power' }] },
        meta_ext: {
          default_sku_slug: 'yx-low',
          catalog_v5: {
            part_id: 'p-low',
            pool_grade: '1',
            index: {
              part_id: 'p-low', category: 'SENSOR', subcategory: 'temperature', name: 'Temp Sensor Low',
              aliases: [], chip: 'SHT40', search_text: 'temp sensor', default_sku: 'yx-low',
              sales_min: 0, sales_effective: 0, pool_grade: '1',
              can_wire: true, can_flash: false, can_simulate: true, has_3d: true, can_board: true, board_src: 'measured', sku_count: 1,
            },
          },
        },
      },
      {
        id: 'yx-low', slug: 'yx-low', part_id: 'p-low', sku_id: 'yx-low',
        display_name: 'Temp Sensor Low SKU', kind: 'SENSOR', subcategory: 'temperature',
        image_url: 'https://img.alicdn.com/real-low.jpg',
        footprint: validFootprint,
        pin_groups: validPinGroups,
        meta_ext: { catalog_v5: { part_id: 'p-low', version: { pool_grade: '1' } } },
      },
      {
        id: 'local-iterx-board-demo', slug: 'local-iterx-board-demo', part_id: 'local-iterx-board-demo', sku_id: null,
        display_name: 'Temp Sensor Blocked Ref', kind: 'SENSOR', subcategory: 'temperature',
        source_note: 'local-bundled-firmware-board',
        keywords: 'sensor temp',
        meta_ext: {
          bundled_reference_only: true,
          catalog_v5: {
            part_id: 'local-iterx-board-demo',
            index: { part_id: 'local-iterx-board-demo', category: 'SENSOR', subcategory: 'temperature', name: 'Temp Sensor Blocked Ref', search_text: 'temp sensor', can_wire: true, can_flash: false, can_simulate: false, has_3d: false, can_board: false, sku_count: 0 },
          },
        },
      },
    ];
    const mkRec = (id, name, defaultSku) => ({
      id, identity: id, name, chip: 'SHT40', kind: 'sensor', aliases: [], tags: [], interfaces: ['i2c'], fqbns: ['any'],
      libs: [], missing: [], codes: [], platforms: [], maturity: 'L3', voltage: '3.3V', sim: null, status: null,
      defaultSku, pitchMm: 2.54, category: 'sensor', subcategory: '', subcategoryEn: '', skuCount: defaultSku ? 1 : 0,
      canWire: true, canFlash: false, canSimulate: true, form: '', summary: '',
    });
    const sampleRecs = [
      mkRec('p-hot', 'Temp Sensor Hot', 'yx-hot'),
      mkRec('p-low', 'Temp Sensor Low', 'yx-low'),
      mkRec('local-iterx-board-demo', 'Temp Sensor Blocked Ref', null),
    ];
    const meta = { base: 'https://api.iterx.ai/api', lane: 'product', manifestSha256: 'b'.repeat(64), counts: { parts: 3, skus: 2 }, fetchedAt: new Date().toISOString() };
    writeCacheWithRowOffsets(cFile, { version: 4, ...meta }, sampleRows);
    writeSearchSidecar(scFile, cFile, popFile, sampleRows, sampleRecs, meta);

    const fromJson = readSearchSidecar(scFile, cFile, popFile, { base: meta.base, lane: meta.lane });
    const fromV8 = readSearchSidecar(scFile, cFile, popFile, { base: meta.base, lane: meta.lane });
    assert.equal(fromV8.prebuiltIndex._lazyV8, true);
    assert.deepEqual(fromV8.prebuiltIndex.docs.map((d) => d.admission), fromJson.prebuiltIndex.docs.map((d) => d.admission));
    // 与直接用原始行建的索引对照：sidecar 不能丢销量调分
    const built = buildCatalogSelectionIndex(sampleRows);
    const deltaOf = (docs) => Object.fromEntries(docs.map((d) => [d.identity, d.salesDelta]));
    assert.deepEqual(deltaOf(fromV8.prebuiltIndex.docs), deltaOf(built.docs));
    assert.equal(fromV8.prebuiltIndex.skuAdmissionBySlug.size, fromJson.prebuiltIndex.skuAdmissionBySlug.size);
    assert.equal(fromV8.prebuiltIndex.partAdmissionByPartId.size, fromJson.prebuiltIndex.partAdmissionByPartId.size);
    // 高销件带正调分、零销件带微弱负调分；随包参考板记为参考件，缺资料照列只排后
    const hotDoc = fromV8.prebuiltIndex.docs.find((d) => d.identity === 'p-hot');
    const lowDoc = fromV8.prebuiltIndex.docs.find((d) => d.identity === 'p-low');
    const blockedDoc = fromV8.prebuiltIndex.docs.find((d) => d.identity === 'local-iterx-board-demo');
    assert.equal(hotDoc.admission.bundledReferenceOnly, false);
    assert.ok(hotDoc.salesDelta > 0);
    assert.equal(lowDoc.admission.bundledReferenceOnly, false);
    assert.ok(lowDoc.salesDelta < 0);
    assert.equal(blockedDoc.admission.bundledReferenceOnly, true);

    const sJson = createSearcher(fromJson);
    const sV8 = createSearcher(fromV8);
    // 普通检索：参考板照列（缺销量为中性，排在核实零销件之前）；热销完整件排在零销完整件之前，分数/热度与 JSON 路径逐位一致
    const rJson = sJson('temp sensor', { limit: 10 });
    const rV8 = sV8('temp sensor', { limit: 10 });
    const rRows = createSearcher({ rows: sampleRows, records: sampleRecs })('temp sensor', { limit: 10 });
    assert.deepEqual(rV8.hits.map((h) => [h.rec.id, h.score]), rRows.hits.map((h) => [h.rec.id, h.score]));
    assert.deepEqual(rV8.hits.map((h) => [h.rec.id, h.score, h.procurementHeat]), rJson.hits.map((h) => [h.rec.id, h.score, h.procurementHeat]));
    assert.deepEqual(rV8.hits.map((h) => h.rec.id), ['p-hot', 'local-iterx-board-demo', 'p-low']);
    assert.equal(rV8.hits[0].procurementHeat, 'hot');
    assert.equal(rV8.hits[2].procurementHeat, 'low');
    assert.ok(rV8.hits.every((h) => Number.isFinite(h.score)));

    // 精确 ID 点名：随包参考板在懒加载 V8 索引下仍可检出（与 JSON 路径一致）
    const exJson = sJson('local-iterx-board-demo', { limit: 5 });
    const exV8 = sV8('local-iterx-board-demo', { limit: 5 });
    assert.equal(exV8.hits[0].rec.id, 'local-iterx-board-demo');
    assert.deepEqual(exV8.hits.map((h) => h.rec.id), exJson.hits.map((h) => h.rec.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('IXS5 v4 preserves DocFacets disambiguation (integrationRole/subtypeMask/detailSubtypeMask), index.integration_role, and rejects legacy v3 sidecars', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iterx-ixs5-v4-disambig-'));
  try {
    const cFile = join(dir, 'cat.json');
    const scFile = join(dir, 'cat.search-index.json');
    const popFile = join(dir, 'cat.pop.json');
    const validFootprint = { coordinate_frame: 'module_front_bottom_left_v1', size_mm: { w: 28, h: 16 } };
    const validPinGroups = [
      { id: 'J1', pinout: [{ id: 'VCC', part_pin_id: 'VCC', physical: { x_mm: 2, y_mm: 2 } }, { id: 'TX', part_pin_id: 'TX', physical: { x_mm: 4.54, y_mm: 2 } }] },
    ];
    const sampleRows = [
      {
        id: 'p-rs485-ttl', slug: 'p-rs485-ttl', part_id: 'p-rs485-ttl', sku_id: null,
        display_name: 'TTL转RS485模块', kind: 'COMMUNICATION', subcategory: 'rs485',
        model_number: 'MAX485', keywords: 'rs485 ttl uart 模块', summary: '单片机串口转RS485通信模块',
        part_model: { id: 'p-rs485-ttl', display_name: 'TTL转RS485模块', chip: 'MAX485', aliases: [], category_id: 'communication' },
        part_pins: { pins: [{ id: 'VCC', name: 'VCC', type: 'power' }] },
        meta_ext: {
          default_sku_slug: 'yx-rs485-ttl',
          catalog_v5: {
            part_id: 'p-rs485-ttl',
            pool_grade: '1',
            index: {
              part_id: 'p-rs485-ttl', category: 'COMMUNICATION', subcategory: 'rs485', name: 'TTL转RS485模块',
              aliases: ['RS485模块'], chip: 'MAX485', buses: ['uart', 'rs485'], search_text: 'ttl rs485 模块',
              default_sku: 'yx-rs485-ttl', sales_min: 120, sales_effective: 120, pool_grade: '1',
              can_wire: true, can_flash: false, can_simulate: true, has_3d: true, can_board: true, board_src: 'measured', sku_count: 1,
            },
          },
        },
      },
      {
        id: 'yx-rs485-ttl', slug: 'yx-rs485-ttl', part_id: 'p-rs485-ttl', sku_id: 'yx-rs485-ttl',
        display_name: 'TTL转RS485模块 SKU', kind: 'COMMUNICATION', subcategory: 'rs485',
        image_url: 'https://img.alicdn.com/rs485-ttl.jpg', footprint: validFootprint, pin_groups: validPinGroups,
        meta_ext: { catalog_v5: { part_id: 'p-rs485-ttl', version: { pool_grade: '1' } } },
      },
      {
        id: 'p-usb-rs485', slug: 'p-usb-rs485', part_id: 'p-usb-rs485', sku_id: null,
        display_name: 'USB转RS485转换器', kind: 'COMMUNICATION', subcategory: 'rs485',
        model_number: 'CH340', keywords: 'usb rs485 转换器 适配器', summary: '电脑USB转RS485串口调试转换器',
        part_model: { id: 'p-usb-rs485', display_name: 'USB转RS485转换器', chip: 'CH340', aliases: [], category_id: 'communication' },
        part_pins: { pins: [{ id: 'A', name: 'A', type: 'io' }] },
        meta_ext: {
          default_sku_slug: 'yx-usb-rs485',
          catalog_v5: {
            part_id: 'p-usb-rs485',
            pool_grade: '1',
            index: {
              part_id: 'p-usb-rs485', category: 'COMMUNICATION', subcategory: 'rs485', name: 'USB转RS485转换器',
              aliases: ['RS485模块'], chip: 'CH340', buses: ['usb', 'rs485'], search_text: 'usb rs485 转换器',
              default_sku: 'yx-usb-rs485', sales_min: 9500, sales_effective: 9500, pool_grade: '1',
              can_wire: true, can_flash: false, can_simulate: true, has_3d: true, can_board: true, board_src: 'measured', sku_count: 1,
            },
          },
        },
      },
      {
        id: 'yx-usb-rs485', slug: 'yx-usb-rs485', part_id: 'p-usb-rs485', sku_id: 'yx-usb-rs485',
        display_name: 'USB转RS485转换器 SKU', kind: 'COMMUNICATION', subcategory: 'rs485',
        image_url: 'https://img.alicdn.com/usb-rs485.jpg', footprint: validFootprint, pin_groups: validPinGroups,
        meta_ext: { catalog_v5: { part_id: 'p-usb-rs485', version: { pool_grade: '1' } } },
      },
      {
        id: 'p-explicit-standalone', slug: 'p-explicit-standalone', part_id: 'p-explicit-standalone', sku_id: null,
        display_name: 'RS485独立网关终端', kind: 'COMMUNICATION', subcategory: 'rs485',
        model_number: 'GW485', keywords: 'rs485 网关', summary: '带正式 integration_role 的独立成品',
        part_model: { id: 'p-explicit-standalone', display_name: 'RS485独立网关终端', chip: 'GW485', aliases: [], category_id: 'communication' },
        part_pins: { pins: [{ id: 'A', name: 'A', type: 'io' }] },
        meta_ext: {
          default_sku_slug: 'yx-explicit-standalone',
          catalog_v5: {
            part_id: 'p-explicit-standalone',
            pool_grade: '1',
            index: {
              part_id: 'p-explicit-standalone', category: 'COMMUNICATION', subcategory: 'rs485', name: 'RS485独立网关终端',
              aliases: [], chip: 'GW485', buses: ['uart', 'rs485'], search_text: 'rs485 网关',
              integration_role: 'standalone_unit',
              default_sku: 'yx-explicit-standalone', sales_min: 8000, sales_effective: 8000, pool_grade: '1',
              can_wire: true, can_flash: false, can_simulate: true, has_3d: true, can_board: true, board_src: 'measured', sku_count: 1,
            },
          },
        },
      },
      {
        id: 'yx-explicit-standalone', slug: 'yx-explicit-standalone', part_id: 'p-explicit-standalone', sku_id: 'yx-explicit-standalone',
        display_name: 'RS485独立网关终端 SKU', kind: 'COMMUNICATION', subcategory: 'rs485',
        image_url: 'https://img.alicdn.com/gw485.jpg', footprint: validFootprint, pin_groups: validPinGroups,
        meta_ext: { catalog_v5: { part_id: 'p-explicit-standalone', version: { pool_grade: '1' } } },
      },
    ];
    const mkRec = (id, name, chip, defaultSku) => ({
      id, identity: id, name, chip, kind: 'communication', aliases: [], tags: [], interfaces: ['rs485'], fqbns: ['any'],
      libs: [], missing: [], codes: [], platforms: [], maturity: 'L3', voltage: '5V', sim: null, status: null,
      defaultSku, pitchMm: 2.54, category: 'communication', subcategory: 'rs485', subcategoryEn: 'RS485', skuCount: 1,
      canWire: true, canFlash: false, canSimulate: true, form: '', summary: '',
    });
    const sampleRecs = [
      mkRec('p-rs485-ttl', 'TTL转RS485模块', 'MAX485', 'yx-rs485-ttl'),
      mkRec('p-usb-rs485', 'USB转RS485转换器', 'CH340', 'yx-usb-rs485'),
      mkRec('p-explicit-standalone', 'RS485独立网关终端', 'GW485', 'yx-explicit-standalone'),
    ];
    const meta = { base: 'https://api.iterx.ai/api', lane: 'product', manifestSha256: 'c'.repeat(64), counts: { parts: 3, skus: 3 }, fetchedAt: new Date().toISOString() };
    writeCacheWithRowOffsets(cFile, { version: 4, ...meta }, sampleRows);
    writeSearchSidecar(scFile, cFile, popFile, sampleRows, sampleRecs, meta);

    const fromJson = readSearchSidecar(scFile, cFile, popFile, { base: meta.base, lane: meta.lane });
    const fromV8 = readSearchSidecar(scFile, cFile, popFile, { base: meta.base, lane: meta.lane });
    assert.equal(fromV8.prebuiltIndex._lazyV8, true);

    // 1) DocFacets 的 integrationRole / subtypeMask / detailSubtypeMask 经 JSON 与 IXS5 v4 V8 严格保真
    const facetsOf = (idx) => idx.docs.map((d) => ({
      id: d.identity,
      role: d.info.facets.integrationRole,
      sub: d.info.facets.subtypeMask,
      detail: d.info.facets.detailSubtypeMask,
    }));
    assert.deepEqual(facetsOf(fromV8.prebuiltIndex), facetsOf(fromJson.prebuiltIndex));
    const ttlFacet = facetsOf(fromV8.prebuiltIndex).find((x) => x.id === 'p-rs485-ttl');
    const usbFacet = facetsOf(fromV8.prebuiltIndex).find((x) => x.id === 'p-usb-rs485');
    const gwFacet = facetsOf(fromV8.prebuiltIndex).find((x) => x.id === 'p-explicit-standalone');
    assert.equal(ttlFacet.role, 'mcu_module');
    assert.ok(ttlFacet.sub !== 0);
    assert.equal(usbFacet.role, 'pc_tool');
    assert.ok(usbFacet.sub !== 0);
    assert.equal(gwFacet.role, 'standalone_unit');

    // 2) CLI 懒加载 IXS5 v4 与桌面端直建索引消歧排序逐位一致：低销 TTL 单片机模块胜过高销 USB 调试转换器与独立成品
    const sJson = createSearcher(fromJson);
    const sV8 = createSearcher(fromV8);
    const rJson = sJson('RS485 模块', { limit: 10 });
    const rV8 = sV8('RS485 模块', { limit: 10 });
    assert.deepEqual(rV8.hits.map((h) => [h.rec.id, h.score]), rJson.hits.map((h) => [h.rec.id, h.score]));
    assert.equal(rV8.hits[0].rec.id, 'p-rs485-ttl');

    // 3) 旧版 v3 sidecar JSON 必须被拒绝（强制升级重建 IXS5 v4）
    const legacy = JSON.parse(readFileSync(scFile, 'utf8'));
    legacy.version = 3;
    writeFileSync(scFile, JSON.stringify(legacy));
    rmSync(scFile.replace(/\.json$/i, '.v8'), { force: true });
    assert.equal(readSearchSidecar(scFile, cFile, popFile, { base: meta.base, lane: meta.lane }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
