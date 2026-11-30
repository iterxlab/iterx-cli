/**
 * [INPUT]: 依赖 node:test、node:http 回环假社区服务、src/commands/work.mjs、src/community/local.mjs 与 test/helpers/auth.mjs。
 * [OUTPUT]: 验证社区分类查询、INVALID_CATEGORY 合法分类提示、正文内嵌相对路径图片去重上传重写、展示信息编辑撤回重提、以及 work delete（--yes 门禁、--dry-run 预览、DELETE /works/:id、.iterx/community.json 与旧域名记录清理）。
 * [POS]: test 的社区作品管理单元回归；纯离线回环测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { run } from '../src/commands/work.mjs';
import * as local from '../src/community/local.mjs';
import { readRecord, recordedWorkId } from '../src/community/local.mjs';
import { communityBase } from '../src/community/client.mjs';
import { loggedIn, TEST_TOKEN } from './helpers/auth.mjs';

const WORK = '0b9c6a1e-2d3f-4a5b-8c7d-6e5f4a3b2c1d';
const OLD = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'];
const CATEGORIES = [
  { id: 'cat-1', kind: 'work', slug: 'tools', name: '工具', description: '硬件调试与效率工具', contentCount: 5 },
  { id: 'cat-2', kind: 'work', slug: 'smart-home', name: '智能家居', description: '传感器与家居自动化', contentCount: 3 },
  { id: 'cat-3', kind: 'work', slug: 'robotics', name: '机器人', description: '运动控制与机械结构', contentCount: 2 },
  { id: 'cat-4', kind: 'topic', slug: 'qa', name: '技术问答', description: '电路与固件排障', contentCount: 8 },
];

/** 极简社区：一件作品，记录请求序列；可设审核模式、拒绝更新、分类校验。 */
async function fakeCommunity({ state = 'published', review = false, refuseUpdate = false, validateCategory = false } = {}) {
  const calls = [];
  let n = 0;
  const work = {
    id: WORK, state, title: '第二期小飞机', body: '# 小飞机\n', category: '玩具', tags: ['飞机'],
    coverAssetId: OLD[0], imageAssetIds: [...OLD], versions: [{ id: 'v1', label: '1.0.0', state: 'published' }],
  };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, raw });
    const send = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(code < 300 ? { success: true, data } : { success: false, error: data })); };
    const u = new URL(req.url, 'http://127.0.0.1');
    const [, , , kind, id, action] = u.pathname.split('/');
    if (kind === 'categories' && req.method === 'GET') {
      const filter = u.searchParams.get('kind');
      return send(200, { items: filter ? CATEGORIES.filter((c) => c.kind === filter) : CATEGORIES });
    }
    if (kind === 'assets') return send(201, { id: `bbbbbbbb-0000-4000-8000-00000000000${++n}` });
    if (kind !== 'works' || id !== WORK || work.deleted) return send(404, { code: 'NOT_FOUND', message: 'not found' });
    if (req.method === 'DELETE' && !action) { work.deleted = true; return send(200, { id: work.id, deleted: true }); }
    if (req.method === 'GET') return send(200, work);
    if (action === 'withdraw') { work.state = 'draft'; return send(200, work); }
    if (action === 'submit') { work.state = review ? 'pending' : 'published'; return send(200, work); }
    if (work.state !== 'draft') return send(409, { code: 'CONFLICT', message: '已提交作品不可原位覆盖，请发布新版本' });
    if (refuseUpdate) return send(400, { code: 'INVALID_IMAGES', message: '请选择自己上传的图片，最多六张' });
    const next = JSON.parse(raw);
    if (validateCategory && next.category !== work.category && !CATEGORIES.some((c) => c.kind === 'work' && c.name === next.category))
      return send(422, { code: 'INVALID_CATEGORY', message: '分类不存在或已停用，请刷新后重新选择' });
    Object.assign(work, next);
    return send(200, work);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { calls, work, url, close: () => new Promise((r) => server.close(r)) };
}

/** 已发布过的项目目录：.iterx/community.json 记着作品 id，另放两张图。 */
function project(api) {
  const dir = mkdtempSync(join(tmpdir(), 'iterx-work-'));
  mkdirSync(join(dir, '.iterx'));
  mkdirSync(join(dir, 'photos'));
  writeFileSync(join(dir, 'iterx.json'), JSON.stringify({ id: '11111111-2222-4333-8444-555555555555', name: 'plane' }));
  writeFileSync(join(dir, '.iterx/community.json'), JSON.stringify({ [api]: { workId: WORK } }));
  writeFileSync(join(dir, 'photos/hand.jpg'), 'JPG-hand');
  writeFileSync(join(dir, 'photos/poster.png'), 'PNG-poster');
  writeFileSync(join(dir, 'photos/notes.gif'), 'GIF');
  return dir;
}

const work = (cwd, argv, community) => run({ cwd, argv: [...argv, '--json'], env: loggedIn({ ITERX_COMMUNITY_API_BASE: community, ITERX_COMMUNITY_WEB_BASE: 'https://community.test' }) });
const route = (calls) => calls.map((x) => `${x.method} ${x.url.replace('/api/v1', '')}`);

test('adding photos to a published work uploads first (same file once), then withdraws, updates and resubmits; versions stay', async () => {
  const c = await fakeCommunity();
  try {
    const r = await work(project(c.url), ['edit', '--add-images', 'photos/hand.jpg,photos/poster.png', '--cover', 'photos/poster.png'], c.url);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.deepEqual(route(c.calls), [`GET /works/${WORK}`, 'POST /assets', 'POST /assets', `POST /works/${WORK}/withdraw`, `PUT /works/${WORK}`, `POST /works/${WORK}/submit`]);
    assert.ok(c.calls.every((x) => x.auth === `Bearer ${TEST_TOKEN}`));
    const [hand, poster] = ['bbbbbbbb-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000002'];
    assert.deepEqual(c.work.imageAssetIds, [...OLD, hand, poster]);
    assert.equal(c.work.coverAssetId, poster);
    assert.equal(c.work.title, '第二期小飞机');
    assert.deepEqual(c.work.versions, [{ id: 'v1', label: '1.0.0', state: 'published' }]);
    assert.equal(r.data.state, 'published');
    assert.equal(r.data.resubmitted, true);
    assert.equal(r.data.url, `https://community.test/#/work/${WORK}`);
    assert.deepEqual(r.warnings, []);
  } finally { await c.close(); }
});

test('under machine review the resubmitted work reports WORK_PENDING_REVIEW', async () => {
  const c = await fakeCommunity({ review: true });
  try {
    const r = await work(project(c.url), ['edit', '--images', `${OLD[1]},photos/hand.jpg`], c.url);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.data.state, 'pending');
    assert.deepEqual(c.work.imageAssetIds, [OLD[1], 'bbbbbbbb-0000-4000-8000-000000000001']);
    assert.equal(c.work.coverAssetId, OLD[0]);
    assert.ok(r.warnings.some((w) => w.code === 'WORK_PENDING_REVIEW'));
  } finally { await c.close(); }
});

test('a draft is updated in place: no withdraw, no submit', async () => {
  const c = await fakeCommunity({ state: 'draft' });
  try {
    const r = await work(project(c.url), ['edit', '--title', '小飞机 2.0', '--tags', '飞机，太空', '--cover', 'none'], c.url);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.deepEqual(route(c.calls), [`GET /works/${WORK}`, `PUT /works/${WORK}`]);
    assert.equal(c.work.title, '小飞机 2.0');
    assert.deepEqual(c.work.tags, ['飞机', '太空']);
    assert.equal(c.work.coverAssetId, null);
    assert.equal(r.data.resubmitted, false);
  } finally { await c.close(); }
});

test('dry-run only reads the work and shows the resulting showcase', async () => {
  const c = await fakeCommunity();
  try {
    const r = await work(project(c.url), ['edit', '--add-images', 'photos/poster.png', '--cover', 'photos/poster.png', '--dry-run'], c.url);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.deepEqual(route(c.calls), [`GET /works/${WORK}`]);
    assert.equal(r.data.dryRun, true);
    assert.equal(r.data.coverAssetId, 'file:poster.png');
    assert.deepEqual(r.data.imageAssetIds, [...OLD, 'file:poster.png']);
    assert.match(r.data.text, /would withdraw, update and resubmit/);
  } finally { await c.close(); }
});

test('a refused update resubmits the work unchanged before reporting the error', async () => {
  const c = await fakeCommunity({ refuseUpdate: true });
  try {
    const r = await work(project(c.url), ['edit', '--add-images', 'photos/hand.jpg'], c.url);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'INVALID_IMAGES');
    assert.match(r.error.message, /^update work: /);
    assert.match(r.error.fix, /resubmitted as it was \(published\)/);
    assert.deepEqual(route(c.calls).slice(-3), [`POST /works/${WORK}/withdraw`, `PUT /works/${WORK}`, `POST /works/${WORK}/submit`]);
    assert.equal(c.work.state, 'published');
    assert.deepEqual(c.work.imageAssetIds, OLD);
  } finally { await c.close(); }
});

test('local mistakes fail before the network; an over-full gallery fails before any upload or withdraw', async () => {
  const c = await fakeCommunity();
  try {
    const dir = project(c.url);
    assert.equal((await work(dir, ['edit'], c.url)).error.code, 'USAGE');
    assert.equal((await work(dir, ['edit', '--add-images', 'photos/notes.gif'], c.url)).error.code, 'USAGE');
    assert.equal((await work(dir, ['edit', '--cover', 'photos/missing.png'], c.url)).error.code, 'USAGE');
    assert.equal((await work(dir, ['edit', '--title', ' '], c.url)).error.code, 'USAGE');
    assert.equal((await work(dir, ['rename'], c.url)).error.code, 'USAGE');
    assert.equal(c.calls.length, 0);
    const five = [...OLD, 'photos/hand.jpg', 'photos/poster.png', 'cccccccc-0000-4000-8000-000000000001'].join(',');
    const full = await work(dir, ['edit', '--images', five, '--add-images', 'photos/hand.jpg,photos/poster.png'], c.url);
    assert.equal(full.error.code, 'TOO_MANY_IMAGES');
    assert.deepEqual(route(c.calls), [`GET /works/${WORK}`]);
    assert.equal(c.work.state, 'published');
  } finally { await c.close(); }
});

test('show takes a work URL outside any project and lists cover, gallery and versions', async () => {
  const c = await fakeCommunity();
  try {
    const r = await work(mkdtempSync(join(tmpdir(), 'iterx-work-none-')), ['show', '--work', `https://iterxmaker.com/#/work/${WORK}`], c.url);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.data.workId, WORK);
    assert.deepEqual(r.data.imageAssetIds, OLD);
    assert.equal(r.data.assetBase, `${c.url}/api/v1/assets/`);
    assert.deepEqual(r.data.versions, [{ id: 'v1', label: '1.0.0', state: 'published' }]);
    const none = await work(mkdtempSync(join(tmpdir(), 'iterx-work-none-')), ['show'], c.url);
    assert.equal(none.error.code, 'USAGE');
  } finally { await c.close(); }
});

test('a work recorded under the former community domain is found again (publish must not create a duplicate)', () => {
  const record = { 'https://community-api.iterx.ai': { workId: WORK } };
  assert.equal(recordedWorkId(record, 'https://api.iterxmaker.com'), WORK);
  assert.equal(recordedWorkId({ ...record, 'https://api.iterxmaker.com': { workId: OLD[0] } }, 'https://api.iterxmaker.com'), OLD[0]);
  assert.equal(recordedWorkId(record, 'https://community-api.example.test'), null);
});

test('communityBase maps production apiBase and supports ITERX_COMMUNITY_API_URL / ITERX_COMMUNITY_WEB_URL overrides', () => {
  assert.deepEqual(communityBase({}), { api: 'https://api.iterxmaker.com', web: 'https://iterxmaker.com' });
  assert.equal(communityBase({ ITERX_API_BASE: 'https://staging.example.test' }), null);
  assert.deepEqual(
    communityBase({
      ITERX_API_BASE: 'https://staging.example.test',
      ITERX_COMMUNITY_API_URL: 'https://community-api.example.test/',
      ITERX_COMMUNITY_WEB_URL: 'https://community.example.test/',
    }),
    { api: 'https://community-api.example.test', web: 'https://community.example.test' },
  );
});

test('work categories lists public community categories (work default, topic, all) and rejects invalid flags locally', async () => {
  const c = await fakeCommunity();
  const outside = mkdtempSync(join(tmpdir(), 'iterx-work-cats-'));
  try {
    const badKind = await work(outside, ['categories', '--kind', 'bogus'], c.url);
    assert.equal(badKind.error?.code, 'USAGE');
    assert.equal(badKind.exitCode, 2);
    const badFlag = await work(outside, ['categories', '--title', 'nope'], c.url);
    assert.equal(badFlag.error?.code, 'USAGE');
    assert.equal(c.calls.length, 0);

    const w = await work(outside, ['categories'], c.url);
    assert.equal(w.ok, true, JSON.stringify(w.error));
    assert.equal(w.data.kind, 'work');
    assert.deepEqual(w.data.categories.map((x) => [x.name, x.slug]), [['工具', 'tools'], ['智能家居', 'smart-home'], ['机器人', 'robotics']]);
    assert.match(w.data.text, /工具 \(tools\)/);

    const t = await work(outside, ['categories', '--kind', 'topic'], c.url);
    assert.equal(t.ok, true);
    assert.deepEqual(t.data.categories.map((x) => [x.name, x.slug]), [['技术问答', 'qa']]);

    const all = await work(outside, ['categories', '--kind', 'all'], c.url);
    assert.equal(all.ok, true);
    assert.equal(all.data.categories.length, 4);
    assert.deepEqual(route(c.calls), ['GET /categories?kind=work', 'GET /categories?kind=topic', 'GET /categories']);
  } finally { await c.close(); }
});

test('work edit INVALID_CATEGORY attaches available work category names and slugs to error.fix and error.details', async () => {
  const c = await fakeCommunity({ state: 'draft', validateCategory: true });
  try {
    const r = await work(project(c.url), ['edit', '--category', 'tools'], c.url);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'INVALID_CATEGORY');
    assert.match(r.error.fix, /工具/);
    assert.match(r.error.fix, /tools/);
    assert.match(r.error.fix, /智能家居\/smart-home/);
    assert.deepEqual(r.error.details.categories.map((x) => [x.name, x.slug]), [['工具', 'tools'], ['智能家居', 'smart-home'], ['机器人', 'robotics']]);
  } finally { await c.close(); }
});

test('work edit --body scans relative markdown images, deduplicates by SHA-256 with cover, rewrites server body and keeps local file intact', async () => {
  const c = await fakeCommunity({ state: 'draft' });
  try {
    const dir = project(c.url);
    const md = [
      '# 第二期小飞机',
      '',
      '![海报](photos/poster.png)',
      '![手持](./photos/hand.jpg "实物照片")',
      '![复读海报](photos/poster.png)',
      '',
      '```md',
      '![代码块内跳过](photos/missing-in-fence.png)',
      '```',
      '',
      '行内 `![跳过](photos/missing-inline.png)` 与外链 ![外链](https://example.com/a.png) 及已有资产 ![旧图](/api/v1/assets/' + OLD[0] + ') 不变。',
      '',
    ].join('\n');
    writeFileSync(join(dir, 'README.md'), md);

    // 缺失或越界的相对路径图片在联网前即拦截
    writeFileSync(join(dir, 'broken.md'), '# 坏图\n![缺](photos/nope.png)\n');
    assert.equal((await work(dir, ['edit', '--body', 'broken.md'], c.url)).error?.code, 'USAGE');
    writeFileSync(join(dir, 'escape.md'), '# 越界\n![逃](../outside.png)\n');
    assert.equal((await work(dir, ['edit', '--body', 'escape.md'], c.url)).error?.code, 'USAGE');
    assert.equal(c.calls.length, 0);

    // dry-run 报告将上传的内嵌图片列表，不上传也不写入
    const dry = await work(dir, ['edit', '--body', 'README.md', '--cover', 'photos/poster.png', '--dry-run'], c.url);
    assert.equal(dry.ok, true, JSON.stringify(dry.error));
    assert.deepEqual(route(c.calls), [`GET /works/${WORK}`]);
    assert.deepEqual(dry.data.inlineImages.map((x) => x.path), ['photos/poster.png', 'photos/hand.jpg']);

    // 正式更新：poster.png 与 --cover 共享 SHA-256 只上传一次，总共仅 2 次 POST /assets
    const live = await work(dir, ['edit', '--body', 'README.md', '--cover', 'photos/poster.png'], c.url);
    assert.equal(live.ok, true, JSON.stringify(live.error));
    assert.deepEqual(route(c.calls).slice(1), [`GET /works/${WORK}`, 'POST /assets', 'POST /assets', `PUT /works/${WORK}`]);
    const [posterId, handId] = ['bbbbbbbb-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000002'];
    assert.equal(c.work.coverAssetId, posterId);
    assert.match(c.work.body, new RegExp(`!\\[海报\\]\\(/api/v1/assets/${posterId}\\)`));
    assert.match(c.work.body, new RegExp(`!\\[复读海报\\]\\(/api/v1/assets/${posterId}\\)`));
    assert.match(c.work.body, new RegExp(`!\\[手持\\]\\(/api/v1/assets/${handId} "实物照片"\\)`));
    assert.doesNotMatch(c.work.body, new RegExp(c.url));
    assert.match(c.work.body, /!\[代码块内跳过\]\(photos\/missing-in-fence\.png\)/);
    assert.match(c.work.body, /`!\[跳过\]\(photos\/missing-inline\.png\)`/);
    assert.match(c.work.body, /!\[外链\]\(https:\/\/example\.com\/a\.png\)/);
    // 本地 README.md 原封未动
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), md);
  } finally { await c.close(); }
});

test('CLI-046: work delete requires --yes (unless --dry-run), previews via GET on --dry-run, deletes and cleans .iterx/community.json', async () => {
  const c = await fakeCommunity({ state: 'pending' });
  try {
    const dir = project(c.url);
    const otherApi = 'https://other-community.test';
    writeFileSync(join(dir, '.iterx/community.json'), JSON.stringify({
      [c.url]: { workId: WORK },
      [otherApi]: { workId: OLD[0] },
    }));

    // 1. 缺少 --yes（且未传 --dry-run）直接本地拦截 CONFIRMATION_REQUIRED（exit 2），零网络请求
    const noYes = await work(dir, ['delete'], c.url);
    assert.equal(noYes.ok, false);
    assert.equal(noYes.error?.code, 'CONFIRMATION_REQUIRED');
    assert.equal(noYes.exitCode, 2);
    assert.equal(noYes.error?.fix, 'pass --yes to confirm deleting this community work (or --dry-run to preview)');
    assert.equal(c.calls.length, 0);

    // 2. --dry-run 只读 GET /works/:id，返回 workId/title/dryRun:true，不删服务端也不清 .iterx/community.json
    const dry = await work(dir, ['delete', '--dry-run'], c.url);
    assert.equal(dry.ok, true, JSON.stringify(dry.error));
    assert.deepEqual(route(c.calls), [`GET /works/${WORK}`]);
    assert.equal(dry.data.workId, WORK);
    assert.equal(dry.data.title, '第二期小飞机');
    assert.equal(dry.data.dryRun, true);
    assert.equal(dry.data.deleted, false);
    assert.equal(c.work.deleted, undefined);
    assert.equal(recordedWorkId(await readRecord(dir), c.url), WORK);

    // 3. 正式 --yes：调用 DELETE /works/:id，并精确移除当前社区在 .iterx/community.json 的记录（保留其他社区记录）
    assert.equal(typeof local.forgetWork, 'function');
    const del = await work(dir, ['delete', '--yes'], c.url);
    assert.equal(del.ok, true, JSON.stringify(del.error));
    assert.deepEqual(route(c.calls), [`GET /works/${WORK}`, `DELETE /works/${WORK}`]);
    assert.equal(del.data.workId, WORK);
    assert.equal(del.data.deleted, true);
    assert.equal(del.data.dryRun, false);
    assert.equal(del.data.localRecordCleared, true);
    assert.equal(c.work.deleted, true);
    const afterRecord = await readRecord(dir);
    assert.equal(recordedWorkId(afterRecord, c.url), null);
    assert.equal(recordedWorkId(afterRecord, otherApi), OLD[0]);
  } finally { await c.close(); }
});

test('CLI-046: work delete --work <url> --yes works outside any project and does not erase unrelated project workId', async () => {
  const c1 = await fakeCommunity();
  const outside = mkdtempSync(join(tmpdir(), 'iterx-work-del-out-'));
  try {
    const missingId = await work(outside, ['delete', '--yes'], c1.url);
    assert.equal(missingId.error?.code, 'USAGE');
    assert.equal(missingId.exitCode, 2);
    assert.equal(c1.calls.length, 0);

    const outDel = await work(outside, ['delete', '--work', `https://iterxmaker.com/#/work/${WORK}`, '--yes'], c1.url);
    assert.equal(outDel.ok, true, JSON.stringify(outDel.error));
    assert.deepEqual(route(c1.calls), [`DELETE /works/${WORK}`]);
    assert.equal(outDel.data.workId, WORK);
    assert.equal(outDel.data.deleted, true);
    assert.equal(outDel.data.localRecordCleared, false);
    assert.equal(c1.work.deleted, true);
  } finally { await c1.close(); }

  // 在已有项目目录内用 --work 删除另一件作品时，不得误删本项目记录的 workId
  const c2 = await fakeCommunity();
  try {
    const dir = project(c2.url);
    writeFileSync(join(dir, '.iterx/community.json'), JSON.stringify({ [c2.url]: { workId: OLD[1] } }));
    const r = await work(dir, ['delete', '--work', WORK, '--yes'], c2.url);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.data.localRecordCleared, false);
    assert.equal(recordedWorkId(await readRecord(dir), c2.url), OLD[1]);
  } finally { await c2.close(); }

  // 旧社区域名下记录的同一作品 id 在新域名删除时也一并清理
  const formerDir = mkdtempSync(join(tmpdir(), 'iterx-work-former-'));
  mkdirSync(join(formerDir, '.iterx'));
  writeFileSync(join(formerDir, '.iterx/community.json'), JSON.stringify({ 'https://community-api.iterx.ai': { workId: WORK } }));
  assert.equal(await local.forgetWork(formerDir, 'https://api.iterxmaker.com', WORK), true);
  assert.equal(recordedWorkId(await readRecord(formerDir), 'https://api.iterxmaker.com'), null);
});
