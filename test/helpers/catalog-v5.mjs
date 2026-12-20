/**
 * test/helpers/catalog-v5：云端元件库测试夹具。用 shared 生成产物的造包三件套现场造一个真实 .iterxlib：
 * 最小合法的 v5 型号/商品记录 → 重建索引 → gzip → 确定性 zip → 测试密钥签名；再配一个伪后端 fetch（版本授权 + 私有桶下载）。
 *
 *   const pkg = buildCatalogPackage({ parts: [part('oled-1', {...})], skus: [sku('yx-1', 'oled-1', {...})] })
 *   const cloud = fakeCloud(pkg)            // cloud.fetch 注入 syncApiCatalog / loadApiIndex
 *   await syncApiCatalog(env, { fetchImpl: cloud.fetch, keys: TEST_KEYS })
 *   writeCatalogBundleDir(dir, { parts, skus })   // 同一份记录的解压版本目录（ITERX_CATALOG_V5_BUNDLE）
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { catalogSignatureMessage, rebuildCatalogIndex, writeCatalogPackage } from '../../src/generated/cli-core.generated.js';

const T = '2026-10-21T00:00:00Z';
const OFFICIAL = { type: 'official', id: 'official' };
const header = (module, of) => ({ module, of, version: 1, updated_at: T, by: 'test' });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
export const TEST_KEY_ID = 'feedfacecafebeef';
/** 只认测试密钥的“官方公钥表”，经 syncApiCatalog 的 keys 参数传入。 */
export const TEST_KEYS = { [TEST_KEY_ID]: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64') };

export const VOCAB = {
  schema: 'iterx.vocab/6',
  common_variant: [],
  categories: { DISPLAY: { name: '显示', subcategories: { oled: { name: 'OLED' } }, specs: [], variant: [] } },
  media_kinds: { schema: 'iterx.media-kinds/1', version: 1, groups: [], origins: [], kinds: [] },
  visual_slots: { slots: [] },
};

/** 最小合法型号：身份 + 两只针 + 可选驱动库与芯片。 */
export function part(id, { name = id, chip, aliases, library } = {}) {
  const modules = {
    identity: { ...header('identity', id), id, name, category: 'DISPLAY', subcategory: 'oled', form: 'module', status: 'active', owner: OFFICIAL, ...(chip ? { chip } : {}), ...(aliases ? { aliases } : {}) },
    pins: { ...header('pins', id), pins: { VCC: { name: 'VCC', type: 'power_in', order: 0 }, SDA: { name: 'SDA', type: 'io', order: 1, functions: ['I2C_SDA'] } } },
  };
  if (library) modules.programming = { ...header('programming', id), targets: ['arduino'], driver: { library: { name: library } } };
  return { id, modules };
}

/** 最小合法商品：身份 + 一条带链接的采购报价 + 可选物理封装/销量/实拍图。 */
export function sku(id, partId, { url = `https://shop.example/${id}`, price = 9.9, footprint, salesMin, salesPeriod, photoUrl } = {}) {
  const offer = {
    vendor: 'taobao',
    code: id,
    url,
    price_cny: price,
    ...(salesMin !== undefined ? { sales_min: salesMin } : {}),
    ...(salesPeriod !== undefined ? { sales_period: salesPeriod } : {}),
  };
  return {
    id,
    part_id: partId,
    modules: {
      identity: { ...header('identity', id), id, part_id: partId, label: `${partId} 商品`, status: 'active', owner: OFFICIAL },
      purchase: { ...header('purchase', id), offers: [offer] },
      ...(footprint ? { footprint: { ...header('footprint', id), frame: 'top_view_bottom_left', ...footprint } } : {}),
      ...(photoUrl ? { media: { ...header('media', id), items: [{ kind: 'photo_product', asset: { url: photoUrl } }] } } : {}),
    },
  };
}

const enc = (s) => Buffer.from(s, 'utf8');

/** 版本目录的五个文件（manifest.json 与四个数据文件），签名包与解压后的本地制作验证包同一份字节。 */
function bundleFiles(parts, skus) {
  const jsonl = (rows) => enc(rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const data = {
    'parts.jsonl': jsonl(parts),
    'skus.jsonl': jsonl(skus),
    'index.jsonl': jsonl(rebuildCatalogIndex(parts, skus, VOCAB)),
    'vocab.json': enc(JSON.stringify(VOCAB)),
  };
  const manifest = enc(JSON.stringify({ schema: 'iterx.catalog-bundle/6', generated_at: T, counts: { parts: parts.length, skus: skus.length }, files: Object.fromEntries(Object.entries(data).map(([n, b]) => [n, sha256(b)])) }));
  return { manifest, data };
}

/**
 * 写一个解压后的本地制作验证包目录（ITERX_CATALOG_V5_BUNDLE 指向的形状：manifest.json + 四个数据文件）。
 * @returns {{dir:string, manifestSha256:string}}
 */
export function writeCatalogBundleDir(dir, { parts, skus }) {
  const { manifest, data } = bundleFiles(parts, skus);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), manifest);
  for (const [name, bytes] of Object.entries(data)) writeFileSync(join(dir, name), bytes);
  return { dir, manifestSha256: sha256(manifest) };
}

/**
 * 造一个签名元件库包。tamper 改坏签名；lane 指定签名环境；signed=false 不带签名。
 * @returns {{bytes:Uint8Array, manifestSha256:string, sha256:string}}
 */
export function buildCatalogPackage({ parts, skus, lane = 'dev', signed = true, tamper = false }) {
  const { manifest, data } = bundleFiles(parts, skus);
  const manifestSha256 = sha256(manifest);
  const envelope = { schema: 'iterx.catalog-signature/1', alg: 'ed25519', key_id: TEST_KEY_ID, lane, manifest_sha256: manifestSha256, signature: '' };
  const sig = sign(null, catalogSignatureMessage(envelope), privateKey);
  if (tamper) sig[0] ^= 0xff;
  envelope.signature = sig.toString('base64');
  const entries = [
    { name: 'manifest.json', bytes: manifest },
    ...(signed ? [{ name: 'manifest.sig.json', bytes: enc(JSON.stringify(envelope)) }] : []),
    ...Object.entries(data).map(([n, b]) => ({ name: `${n}.gz`, bytes: gzipSync(b) })),
  ];
  const bytes = writeCatalogPackage(entries);
  return { bytes, manifestSha256, sha256: sha256(bytes) };
}

/**
 * 伪云端：/v1/catalog-cloud/release 回版本指针与包地址，包地址回包字节；记录每次请求。
 * release 可改写响应（模拟 404 信封、裸 404、错环境）；setPackage 换新版本。
 */
export function fakeCloud(pkg, { lane = 'dev', release, popularity = [] } = {}) {
  const st = { calls: [], pkg, popularity };
  st.setPackage = (next) => { st.pkg = next; };
  st.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/v1/catalog-cloud/popularity')) {
      st.calls.push({ kind: 'popularity', url, auth: init.headers?.authorization });
      const data = { window_days: 180, min_users: 2, generated_at: '2026-10-23T00:00:00.000Z', parts: st.popularity };
      return new Response(JSON.stringify({ success: true, code: 'OK', data }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname.endsWith('/v1/catalog-cloud/release')) {
      st.calls.push({ kind: 'release', url, auth: init.headers?.authorization });
      if (release) return release(url, init);
      const body = { success: true, code: 'OK', data: { lane, pointer: { schema: 'iterx.catalog-v5-release/1', lane, bundle_schema: 'iterx.catalog-bundle/6', manifest_sha256: st.pkg.manifestSha256, signature: { path: 'x.sig', key_id: TEST_KEY_ID }, package: { path: `${st.pkg.sha256}.iterxlib`, sha256: st.pkg.sha256, bytes: st.pkg.bytes.length } }, package_url: `https://tos.example/${st.pkg.sha256}.iterxlib?sig=1`, expires_in: 600 } };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    st.calls.push({ kind: 'package', url });
    return new Response(st.pkg.bytes, { status: 200 });
  };
  st.count = (kind) => st.calls.filter((c) => c.kind === kind).length;
  return st;
}
