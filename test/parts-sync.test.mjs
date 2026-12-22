/**
 * 云端 v5 元件库：登录后取签名版本 → 下载 .iterxlib → shared 生成产物核签名/清单/记录 → 投影成索引缓存；
 * 版本没变只续期、变了重下，过期缓存先用旧版并标 stale；非官方、被改、错环境、未发布与接口缺失都给受控错误且不写缓存；
 * service 与 `iterx parts sync` 命令消费同一份缓存。包由 helpers/catalog-v5 用测试密钥现场签名。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { syncApiCatalog, loadApiIndex, apiCachePaths, catalogLane, API_TTL_MS, readSearchSidecar, readGetSidecar, memCacheSet } from '../src/parts/cloud.mjs';
import { CATALOG_V5_PROJECTION_REV } from '../src/generated/cli-core.generated.js';
import { createSearcher } from '../src/parts/search.mjs';
import { searchParts, getPart } from '../src/parts/service.mjs';
import { run } from '../src/commands/parts.mjs';
import { TEST_KEYS, buildCatalogPackage, fakeCloud, part, sku } from './helpers/catalog-v5.mjs';

const PARTS = [part('oled-ssd1306', { name: 'SSD1306 OLED 0.96', chip: 'SSD1306', aliases: ['OLED 128x64'], library: 'Adafruit SSD1306' }), part('relay-1ch', { name: 'Relay module' })];
const SKUS = [sku('yx-1001', 'oled-ssd1306')];
const PKG = buildCatalogPackage({ parts: PARTS, skus: SKUS });

function env(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'iterx-cloud-'));
  // 指向不存在的离线目录：只验证云端路径，不让仓库旁的离线库参与回退
  return { HOME: root, ITERX_HOME: join(root, 'home'), ITERX_TOKEN: 'tok', ITERX_API_BASE: 'https://staging.example.test', ITERX_PARTS_DIR: join(root, 'no-offline-parts'), ...extra };
}

const json = (status, body) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('lane follows the backend: only api.iterx.ai is product', () => {
  assert.equal(catalogLane({ ITERX_API_BASE: 'https://api.iterx.ai' }), 'product');
  assert.equal(catalogLane({}), 'product');
  assert.equal(catalogLane({ ITERX_API_BASE: 'https://staging.example.test' }), 'dev');
  assert.equal(catalogLane({ ITERX_API_BASE: 'http://127.0.0.1:19876' }), 'dev');
});

/** 包按块到达，每块之前先走 gapMs（假时钟）；stallAfter 块之后不再有数据，直到被中止。 */
function trickleCloud(t, gapMs, { stallAfter = Infinity } = {}) {
  const cloud = fakeCloud(PKG);
  return async (url, init) => {
    const res = await cloud.fetch(url, init);
    if (/release|popularity/.test(String(url))) return res;
    const bytes = new Uint8Array(await res.arrayBuffer());
    const size = Math.ceil(bytes.length / 6);
    async function* body() {
      for (let i = 0; i * size < bytes.length; i += 1) {
        if (i >= stallAfter) await new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }); t.mock.timers.tick(gapMs); });
        t.mock.timers.tick(gapMs);
        init.signal?.throwIfAborted();
        yield bytes.subarray(i * size, (i + 1) * size);
      }
    }
    return { ok: true, status: 200, body: body() };
  };
}

test('a slow download keeps going as long as data arrives; a stalled one says it stalled and how far it got', async (t) => {
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return c.signal;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = await syncApiCatalog(env(), { fetchImpl: trickleCloud(t, 50_000), keys: TEST_KEYS });
  assert.equal(slow.status, 'complete');
  await assert.rejects(syncApiCatalog(env(), { fetchImpl: trickleCloud(t, 61_000, { stallAfter: 0 }), keys: TEST_KEYS }), (e) => {
    assert.equal(e.code, 'PARTS_API_UNAVAILABLE');
    assert.match(e.message, /no data for 60 s after 0\/\d+ bytes/);
    return true;
  });
});

test('sync downloads the signed package once, then only renews while the version is unchanged', async () => {
  const e = env();
  const cloud = fakeCloud(PKG);
  const first = await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  assert.equal(first.status, 'complete');
  assert.deepEqual(first.counts, { parts: 2, skus: 1 });
  assert.deepEqual(first.records.map((r) => r.id).sort(), ['oled-ssd1306', 'relay-1ch']);
  assert.equal(cloud.calls[0].url, 'https://staging.example.test/api/v1/catalog-cloud/release?contract=visual-pin-map-v3');
  assert.equal(cloud.calls[0].auth, 'Bearer tok');
  assert.ok(existsSync(apiCachePaths(e).cacheFile));

  const again = await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  assert.equal(again.status, 'current');
  assert.equal(cloud.count('package'), 1, 'unchanged version must not download the package again');

  const next = buildCatalogPackage({ parts: [...PARTS, part('buzzer-1', { name: 'Buzzer' })], skus: SKUS });
  cloud.setPackage(next);
  const third = await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  assert.equal(third.status, 'complete');
  assert.equal(third.manifestSha256, next.manifestSha256);
  assert.equal(third.counts.parts, 3);
});

test('projected entries carry v2.5 facts and the default SKU procurement', async () => {
  const e = env();
  const { entries } = await syncApiCatalog(e, { fetchImpl: fakeCloud(PKG).fetch, keys: TEST_KEYS });
  const oled = entries.get('oled-ssd1306');
  assert.equal(oled.part.chip, 'SSD1306');
  assert.deepEqual(oled.part.aliases, ['OLED 128x64']);
  assert.equal(oled.part.api_surfaces.arduino.library, 'Adafruit SSD1306');
  assert.deepEqual(oled.pins.map((p) => p.id), ['VCC', 'SDA']);
  assert.equal(oled.procurement.sku_id, 'yx-1001');
  assert.deepEqual(oled.procurement.skus, ['yx-1001']);
  assert.equal(oled.procurement.purchase_urls[0].url, 'https://shop.example/yx-1001');
  assert.equal(entries.get('relay-1ch').procurement.sku_id, null);
});

test('loadApiIndex: fresh cache answers offline; expired cache re-checks the version and flags a newer one as stale', async () => {
  const e = env();
  const cloud = fakeCloud(PKG);
  await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const calls = cloud.calls.length;

  const fresh = await loadApiIndex(e, { fetchImpl: cloud.fetch });
  assert.equal(fresh.cached, true);
  assert.equal(cloud.calls.length, calls, 'within the TTL the cache is used without any request');

  const later = Date.now() + API_TTL_MS + 1000;
  const same = await loadApiIndex(e, { fetchImpl: cloud.fetch, now: later });
  assert.equal(same.stale, undefined);
  assert.equal(cloud.count('release'), 2);
  assert.equal(cloud.count('package'), 1);

  cloud.setPackage(buildCatalogPackage({ parts: PARTS.slice(0, 1), skus: SKUS }));
  const changed = await loadApiIndex(e, { fetchImpl: cloud.fetch, now: later + API_TTL_MS + 1000 });
  assert.equal(changed.stale.reason, 'changed');
  assert.equal(changed.stale.background, false, 'injected fetch never spawns a background process');
  assert.equal(changed.records.length, 2, 'the cached catalog keeps answering until the new one is downloaded');
});

test('a cache projected by an older revision keeps answering, then sync rebuilds it although the catalog version is unchanged', async () => {
  const e = env();
  const cloud = fakeCloud(PKG);
  await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const { cacheFile, getIndexFile, getV8File, searchIndexFile, searchV8File } = apiCachePaths(e);
  // 上一版 CLI 留下的缓存：投影修订 33，附属索引也是 33
  const old = readFileSync(cacheFile, 'utf8').replace(/"projectionRev":\d+/, '"projectionRev":33');
  writeFileSync(cacheFile, old);
  utimesSync(cacheFile, new Date(), new Date(Date.now() - 5_000)); // 大小没变，换个时间，进程内缓存才认得出文件换过
  for (const f of [getIndexFile, getV8File, searchIndexFile, searchV8File]) rmSync(f, { force: true });

  const offline = await loadApiIndex(e, { fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(offline.records.length, 2, 'no network: the old cache still answers');
  assert.equal(offline.stale.reason, 'unverified');
  const online = await loadApiIndex(e, { fetchImpl: cloud.fetch });
  assert.equal(online.stale.reason, 'changed', 'same catalog version, older projection: rebuild is due');

  for (const f of [getIndexFile, searchIndexFile]) assert.equal(existsSync(f), false, 'old rows must not be stamped with the current revision');

  const rebuilt = await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  assert.equal(rebuilt.status, 'complete');
  assert.equal(cloud.count('package'), 2);
  assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).projectionRev, CATALOG_V5_PROJECTION_REV);
  assert.equal((await loadApiIndex(e, { fetchImpl: cloud.fetch })).stale, undefined);
});

test('untrusted packages are rejected and never cached', async () => {
  const cases = [
    ['official key not in the table', () => syncApiCatalog(env(), { fetchImpl: fakeCloud(PKG).fetch })],
    ['tampered signature', () => syncApiCatalog(env(), { fetchImpl: fakeCloud(buildCatalogPackage({ parts: PARTS, skus: SKUS, tamper: true })).fetch, keys: TEST_KEYS })],
    ['signed for another lane', () => syncApiCatalog(env(), { fetchImpl: fakeCloud(buildCatalogPackage({ parts: PARTS, skus: SKUS, lane: 'product' })).fetch, keys: TEST_KEYS })],
  ];
  for (const [name, go] of cases) await assert.rejects(go(), /signature|签名/u, name);

  const e = env();
  const cloud = fakeCloud(PKG);
  const swapped = buildCatalogPackage({ parts: PARTS.slice(0, 1), skus: SKUS });
  const fetchImpl = async (url, init) => (url.includes('tos.example') ? new Response(swapped.bytes) : cloud.fetch(url, init));
  await assert.rejects(syncApiCatalog(e, { fetchImpl, keys: TEST_KEYS }), (err) => err.code === 'PARTS_CATALOG_UNTRUSTED');
  assert.equal(existsSync(apiCachePaths(e).cacheFile), false);
});

test('controlled errors: signed out, rejected token, unpublished, missing endpoint, backend reason, wrong lane', async () => {
  const noToken = { ...env(), ITERX_TOKEN: undefined };
  const cloud = fakeCloud(PKG);
  await assert.rejects(syncApiCatalog(noToken, { fetchImpl: cloud.fetch }), (e) => e.code === 'PARTS_LOGIN_REQUIRED');
  assert.equal(cloud.calls.length, 0, 'signed out never contacts the backend');

  const expect = async (release, code, pattern) => {
    await assert.rejects(syncApiCatalog(env(), { fetchImpl: fakeCloud(PKG, { release }).fetch, keys: TEST_KEYS }), (e) => e.code === code && (!pattern || pattern.test(e.message)));
  };
  await expect(json(401, { success: false, code: 'UNAUTHORIZED' }), 'PARTS_LOGIN_REQUIRED');
  await expect(json(404, { success: false, code: 'ERR_NOT_FOUND', message: '云端元件库尚未发布签名版本' }), 'PARTS_CATALOG_UNPUBLISHED');
  await expect(json(404, { message: 'Route GET:/api/v1/catalog-cloud/release not found', error: 'Not Found', statusCode: 404 }), 'PARTS_API_UNAVAILABLE', /no cloud catalog endpoint/);
  // 后端配置错误（本机后端没配 TOS）：原因照原文带出，不只是 “HTTP 400”
  await expect(json(400, { success: false, code: 'ERR_BAD_REQUEST', message: '官方元件库需要 TOS 存储配置' }), 'PARTS_API_UNAVAILABLE', /HTTP 400 \(ERR_BAD_REQUEST: 官方元件库需要 TOS 存储配置\)/);
  await assert.rejects(syncApiCatalog(env(), { fetchImpl: fakeCloud(PKG, { lane: 'product' }).fetch, keys: TEST_KEYS }), /this client belongs to dev/);
});

test('service and `iterx parts sync` read the same cache', async () => {
  const e = env();
  const cloud = fakeCloud(PKG);
  const ctx = (argv) => ({ argv, env: e, cwd: e.HOME, json: true, flags: {}, io: {}, fetchImpl: cloud.fetch });

  const none = await run(ctx(['sync', '--status']));
  assert.equal(none.data.cache, null);
  assert.equal(none.data.lane, 'dev');

  await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const status = await run(ctx(['sync', '--status']));
  assert.deepEqual([status.data.cache.parts, status.data.cache.skus, status.data.cache.lane], [2, 1, 'dev']);

  const synced = await run(ctx(['sync']));
  assert.equal(synced.data.upToDate, true);

  const r = await searchParts({ env: e, query: 'oled', fetchImpl: cloud.fetch });
  assert.equal(r.data.source, 'api');
  assert.equal(r.data.parts[0].id, 'oled-ssd1306');
  assert.deepEqual(r.warnings, []);
  const g = await getPart({ env: e, id: 'OLED 128x64', facts: 'procurement,lib', fetchImpl: cloud.fetch });
  assert.equal(g.data.id, 'oled-ssd1306');
  assert.equal(g.data.procurement.sku_id, 'yx-1001');
  assert.equal(g.data.lib[0].library, 'Adafruit SSD1306');
});

test('search-index sidecar invalidates cleanly when main cacheFile is modified or deleted, and tracks popularity updates', async () => {
  const e = env();
  const cloud = fakeCloud(PKG);
  await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const paths = apiCachePaths(e);
  assert.ok(existsSync(paths.searchIndexFile), 'sync writes search-index sidecar');

  // Deleting sidecar + bumping cacheFile mtime (simulating cold process / cache update) rebuilds sidecar from cacheFile
  rmSync(paths.searchIndexFile);
  const nextTime = new Date(Date.now() + 2000);
  utimesSync(paths.cacheFile, nextTime, nextTime);
  const rebuilt = await searchParts({ env: e, query: 'SSD1306', fetchImpl: cloud.fetch });
  assert.equal(rebuilt.data.parts[0].id, 'oled-ssd1306');
  assert.ok(existsSync(paths.searchIndexFile));

  // If main cacheFile is modified directly (e.g. a test writes cacheFile), stale sidecar is NOT used
  const raw = JSON.parse(readFileSync(paths.cacheFile, 'utf8'));
  raw.rows = raw.rows.filter((r) => r.part_id !== 'oled-ssd1306');
  writeFileSync(paths.cacheFile, JSON.stringify(raw));
  const afterModify = await searchParts({ env: e, query: 'SSD1306', fetchImpl: cloud.fetch });
  assert.equal(afterModify.data.count, 0, 'modified main cacheFile must invalidate sidecar and mem cache');

  // If main cacheFile is deleted, orphaned sidecar is ignored (does not serve stale hits)
  rmSync(paths.cacheFile);
  assert.equal(readSearchSidecar(paths.searchIndexFile, paths.cacheFile, paths.popularityFile, { base: paths.base, lane: paths.lane }), null);
  assert.equal(readGetSidecar(paths.getIndexFile, paths.cacheFile, { base: paths.base, lane: paths.lane }, 'api'), null);
  const cloud2 = fakeCloud(PKG);
  await assert.rejects(loadApiIndex(e, { fetchImpl: cloud2.fetch, searchOnly: true }), (err) => err.code === 'PARTS_CATALOG_UNTRUSTED');
});

test('cloud get-index sidecar is written by sync, rebuilt from existing cacheFile when absent, and invalidated on cacheFile mutation', async () => {
  const e = env();
  const cloud = fakeCloud(PKG);
  await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const paths = apiCachePaths(e);
  assert.ok(existsSync(paths.getIndexFile), 'sync writes get-index sidecar');

  // Remove get-index sidecar and bump cacheFile mtime (simulating cold process with legacy cacheFile) -> rebuilt automatically
  rmSync(paths.getIndexFile);
  const t1 = new Date(Date.now() + 2000);
  utimesSync(paths.cacheFile, t1, t1);
  const g1 = await getPart({ env: e, id: 'oled-ssd1306', facts: 'pins,procurement', fetchImpl: cloud.fetch });
  assert.equal(g1.data.id, 'oled-ssd1306');
  assert.equal(g1.data.procurement.sku_id, 'yx-1001');
  assert.ok(existsSync(paths.getIndexFile), 'getPart rebuilds missing get-index sidecar from existing cacheFile');

  // Direct mutation of cacheFile invalidates get-index sidecar
  const raw = JSON.parse(readFileSync(paths.cacheFile, 'utf8'));
  raw.rows = raw.rows.filter((r) => r.part_id !== 'oled-ssd1306');
  writeFileSync(paths.cacheFile, JSON.stringify(raw));
  assert.equal(readGetSidecar(paths.getIndexFile, paths.cacheFile, { base: paths.base, lane: paths.lane }, 'api'), null);
  await assert.rejects(getPart({ env: e, id: 'oled-ssd1306', fetchImpl: cloud.fetch }), (err) => err.code === 'PART_NOT_FOUND');
});

test('IXS5 lazy V8 sidecar + TTL popularity refresh preserves search-index.json/.v8 and updates popularity cleanly', async () => {
  const e = env();
  const cloud = fakeCloud(PKG, { popularity: [{ ref: 'oled-ssd1306', users: 5 }] });
  await syncApiCatalog(e, { fetchImpl: cloud.fetch, keys: TEST_KEYS });
  const paths = apiCachePaths(e);

  // Warm IXS5 .v8 file from JSON sidecar, then evict in-process MEM_CACHE (4 dummy keys) so loadApiIndex hits lazy IXS5 .v8 from disk
  readSearchSidecar(paths.searchIndexFile, paths.cacheFile, paths.popularityFile, { base: paths.base, lane: paths.lane });
  assert.ok(existsSync(paths.searchV8File), 'IXS5 v8 sidecar created');
  for (let i = 0; i < 4; i++) memCacheSet(`evict:pop-test:${i}`, { dummy: i });

  const before = await loadApiIndex(e, { fetchImpl: cloud.fetch, searchOnly: true });
  assert.equal(before.prebuiltIndex?._lazyV8, true, 'cold searchOnly hits lazy IXS5 v8 sidecar');
  const sBefore = createSearcher(before)('SSD1306', { limit: 5 });
  assert.equal(sBefore.hits.length, 1);
  assert.equal(sBefore.hits[0].rec.id, 'oled-ssd1306');
  assert.equal(sBefore.hits[0].pool.facts.popularity, 5);

  // Advance past TTL and update backend popularity -> must NOT overwrite search-index.json with empty rows!
  cloud.popularity = [{ ref: 'oled-ssd1306', users: 42 }, { ref: 'relay-1ch', users: 17 }];
  const tLater = Date.now() + API_TTL_MS + 5000;
  const refreshed = await loadApiIndex(e, { fetchImpl: cloud.fetch, searchOnly: true, now: tLater });
  assert.equal(Boolean(refreshed.prebuiltIndex?._lazyV8), false, 'TTL refresh reloaded full search rows from JSON sidecar');
  const diskJson = JSON.parse(readFileSync(paths.searchIndexFile, 'utf8'));
  assert.ok(diskJson.rows.length >= 2 && diskJson.records.length >= 2, 'disk search-index.json must keep all rows/records after TTL popularity refresh');
  const sRefreshed = createSearcher(refreshed)('SSD1306', { limit: 5 });
  assert.equal(sRefreshed.hits.length, 1);
  assert.equal(sRefreshed.hits[0].rec.id, 'oled-ssd1306');
  assert.equal(sRefreshed.hits[0].pool.facts.popularity, 42, 'refreshed index carries updated popularity immediately');

  // Second TTL refresh while non-lazy search base (with prebuiltIndex) is still in MEM_CACHE must rebuild prebuiltIndex + .v8
  cloud.popularity = [{ ref: 'oled-ssd1306', users: 999 }];
  const refreshed2 = await loadApiIndex(e, { fetchImpl: cloud.fetch, searchOnly: true, now: Date.now() + API_TTL_MS + 5000 });
  const sRefreshed2 = createSearcher(refreshed2)('SSD1306', { limit: 5 });
  assert.equal(sRefreshed2.hits.length, 1);
  assert.equal(sRefreshed2.hits[0].pool.facts.popularity, 999, 'non-lazy base rebuilds prebuiltIndex with new popularity');

  // Next cold search within TTL (evict MEM_CACHE) must hit the updated IXS5 .v8 sidecar with all parts and popularity=999
  for (let i = 0; i < 4; i++) memCacheSet(`evict:pop-test2:${i}`, { dummy: i });
  const afterCold = await loadApiIndex(e, { fetchImpl: cloud.fetch, searchOnly: true });
  assert.equal(afterCold.prebuiltIndex?._lazyV8, true, 'subsequent cold search hits freshly rebuilt IXS5 v8 sidecar');
  const sAfterCold = createSearcher(afterCold)('SSD1306', { limit: 5 });
  assert.equal(sAfterCold.hits.length, 1);
  assert.equal(sAfterCold.hits[0].rec.id, 'oled-ssd1306');
  assert.equal(sAfterCold.hits[0].pool.facts.popularity, 999);

  // If search-index.json is missing while lazy .v8 is in memory, TTL popularity refresh cleanly falls back to cacheFile
  rmSync(paths.searchIndexFile);
  for (let i = 0; i < 4; i++) memCacheSet(`evict:pop-test3:${i}`, { dummy: i });
  const v8Only = await loadApiIndex(e, { fetchImpl: cloud.fetch, searchOnly: true });
  assert.equal(v8Only.prebuiltIndex?._lazyV8, true);
  cloud.popularity = [{ ref: 'oled-ssd1306', users: 12345 }];
  const recovered = await loadApiIndex(e, { fetchImpl: cloud.fetch, searchOnly: true, now: Date.now() + API_TTL_MS + 10000 });
  assert.ok(existsSync(paths.searchIndexFile), 'fallback to cacheFile restores search-index.json');
  const sRecovered = createSearcher(recovered)('SSD1306', { limit: 5 });
  assert.equal(sRecovered.hits.length, 1);
  assert.equal(sRecovered.hits[0].pool.facts.popularity, 12345);
});
