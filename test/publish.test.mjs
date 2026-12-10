/**
 * [INPUT]: 依赖 node:test、node:http 假社区服务、src/cli.mjs、src/commands/publish.mjs、src/commands/work.mjs、src/community/snapshot.mjs 、src/community/client.mjs 与 helpers/auth.mjs。
 * [OUTPUT]: 验证复刻工程来源标注、5xx 步骤定位、429 限流修复提示与 workId 记录实情（CLI-043）、work delete --yes 删除后重新 publish 建新作品（CLI-046）、子命令后传 --version 不被全局版本劫持且引导 --label（CLI-050）、待审作品撤回重提、首发封面/图库/内嵌图去重上传、--attach 附件、INVALID_CATEGORY 分类提示、缺少三维预览告警、瞬断续发与普通写请求防重放。
 * [POS]: test 的社区发布端到端单元回归；不触网，仅连接回环临时假社区。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { main } from '../src/cli.mjs';
import { run } from '../src/commands/publish.mjs';
import { run as runWork } from '../src/commands/work.mjs';
import { readProjectSnapshot } from '../src/community/snapshot.mjs';
import { createClient } from '../src/community/client.mjs';
import { sourceSha256, writeReceipt, collectArtifacts } from '../src/toolchain/project.mjs';
import { PROJECT_TRUTH_PATHS_BY_TARGET } from '../src/generated/cli-core.generated.js';
import { loggedIn, TEST_TOKEN } from './helpers/auth.mjs';

const ID = '11111111-2222-4333-8444-555555555555';

function writeFreshVerificationReceipts(dir, targets = ['firmware', 'simulation', 'board', 'assembly']) {
  mkdirSync(join(dir, '.iterx/verification'), { recursive: true });
  for (const target of targets) {
    const candidates = PROJECT_TRUTH_PATHS_BY_TARGET[target] ?? ['src/main.ino', 'iterx.json'];
    const files = candidates.map((rel) => {
      try {
        const bytes = readFileSync(join(dir, rel));
        return { path: rel, present: true, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      } catch {
        return { path: rel, present: false };
      }
    });
    writeFileSync(join(dir, `.iterx/verification/${target}.json`), JSON.stringify({
      schema_version: 2,
      target,
      verdict: 'passed',
      verdict_message: `${target} passed`,
      input_digest: `sha256:test-${target}`,
      checks: [{ check: 'consistency', status: 'passed', evidence: { files } }],
      unverifiable: [],
    }));
  }
}

const okDeliverCheck = async () => ({
  ok: true,
  status: 'ok',
  data: { mode: 'online', via: 'runtime', offlineOnly: false, finalDeliveryAuthorized: true, ready: true, verdict: 'ready', report: { ready: true, items: [], summary: { passed: 7, total: 7 } } },
  error: null,
  warnings: [],
});

async function project({ withPreview = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'iterx-pub-'));
  const files = {
    'iterx.json': JSON.stringify({ id: ID, name: 'evan-lamp', version: '1.0.0', description: '摸头灯', firmware: { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno' } }),
    'README.md': '# Evan 摸头灯\n', 'docs/00-requirement.md': '# 需求\n', 'docs/01-selection.json': '{"items":[]}', 'docs/cover.png': 'PNG',
    'board/netlist.json': '{"components":[]}', 'board/gerber/top.gbr': 'G04', 'src/main.ino': 'void setup(){}\nvoid loop(){}\n',
    'sim/smoke.yaml': 'name: smoke\n', '.iterx/project.lock': '', 'build/main.ino.hex': ':00000001FF\n',
    'design/structure/assembly.json': '{}', 'design/structure/cad/case.mjs': 'export const main = () => null;\n', 'design/structure-previous/assembly.json': '{}', 'design/structure-previous/cad/case.mjs': 'export const old = 1;\n',
    ...(withPreview ? { 'design/community-preview.json': JSON.stringify({ format: 'iterx-model-v1', meshes: [] }) } : {}),
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  const src = await sourceSha256(dir);
  await writeReceipt(dir, { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: src.sha256, sourceDigest: src.sourceDigest, firmwareDigest: src.firmwareDigest, artifacts: await collectArtifacts(dir) });
  writeFreshVerificationReceipts(dir);
  return dir;
}

/** 极简社区：记录请求序列，作品提交后直接公开；可选开启分类校验。 */
const CATEGORIES = [
  { id: 'cat-1', kind: 'work', slug: 'tools', name: '工具', description: '硬件调试与效率工具', contentCount: 5 },
  { id: 'cat-2', kind: 'work', slug: 'smart-home', name: '智能家居', description: '传感器与家居自动化', contentCount: 3 },
  { id: 'cat-3', kind: 'work', slug: 'robotics', name: '机器人', description: '运动控制与机械结构', contentCount: 2 },
];

async function fakeCommunity({ failProjectUpload = false, review = false, validateCategory = false, rateLimitStep = null, retryAfter = null } = {}) {
  const calls = [];
  const works = new Map();
  let n = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, sha: req.headers['x-content-sha256'], raw });
    const send = (code, data, extraHeaders = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...extraHeaders }); res.end(JSON.stringify(code < 300 ? { success: true, data } : { success: false, error: data })); };
    const u = new URL(req.url, 'http://127.0.0.1');
    const [, , , kind, id, action] = u.pathname.split('/');
    if (kind === 'categories' && req.method === 'GET') {
      const filter = u.searchParams.get('kind');
      return send(200, { items: filter ? CATEGORIES.filter((c) => c.kind === filter) : CATEGORIES });
    }
    if (kind === 'assets' && failProjectUpload && raw.includes('iterx-project.json')) return send(500, { code: 'INTERNAL_ERROR', message: '服务暂时无法完成请求' });
    if (kind === 'assets') return send(201, { id: `asset-${++n}` });
    if (kind === 'versions') {
      const owner = [...works.values()].find((w) => w.versions.some((v) => v.id === id));
      const v = owner?.versions.find((x) => x.id === id);
      return v ? send(200, { id: v.id, workId: owner.id, title: owner.title, label: v.label }) : send(404, { code: 'NOT_FOUND', message: 'not found' });
    }
    if (kind === 'works' && !id) {
      if (rateLimitStep === 'create work')
        return send(429, { code: 'WRITE_RATE_LIMITED', message: '发布太频繁了，请稍后再试' }, retryAfter ? { 'retry-after': String(retryAfter) } : {});
      const parsed = JSON.parse(raw);
      if (parsed.title === 'REJECT_FIELD')
        return send(422, { code: 'VALIDATION_ERROR', message: 'title contains forbidden characters' });
      if (validateCategory && !CATEGORIES.some((c) => c.kind === 'work' && c.name === parsed.category))
        return send(422, { code: 'INVALID_CATEGORY', message: '分类不存在或已停用，请刷新后重新选择' });
      const w = { id: `work-${++n}`, state: 'draft', versions: [], ...parsed };
      works.set(w.id, w);
      return send(201, w);
    }
    const w = works.get(id);
    if (!w || w.deleted) return send(404, { code: 'NOT_FOUND', message: 'not found' });
    if (req.method === 'DELETE' && !action) { w.deleted = true; return send(200, { id: w.id, deleted: true }); }
    if (req.method === 'GET') return send(200, w);
    if (action === 'withdraw') { w.state = 'draft'; return send(200, w); }
    if (action === 'versions' && rateLimitStep === 'create version')
      return send(429, { code: 'WRITE_RATE_LIMITED', message: '发布太频繁了，请稍后再试' }, retryAfter ? { 'retry-after': String(retryAfter) } : {});
    if (action === 'versions' && !['draft', 'published'].includes(w.state)) return send(409, { code: 'CONFLICT', message: '作品待审核或已下架，暂时不能增加版本' });
    if (req.method === 'PUT' && w.state !== 'draft') return send(409, { code: 'CONFLICT', message: '已提交作品不可原位覆盖，请发布新版本' });
    if (action === 'versions') { const v = { id: randomUUID(), ...JSON.parse(raw) }; w.versions.push(v); return send(201, v); }
    if (action === 'submit') { w.state = review ? 'pending' : 'published'; return send(200, w); }
    const next = JSON.parse(raw);
    if (validateCategory && next.category !== w.category && !CATEGORIES.some((c) => c.kind === 'work' && c.name === next.category))
      return send(422, { code: 'INVALID_CATEGORY', message: '分类不存在或已停用，请刷新后重新选择' });
    Object.assign(w, next);
    return send(200, w);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { calls, works, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const publish = (cwd, argv, community, extra = {}) => run({ cwd, argv: [...argv, '--json'], env: loggedIn({ ITERX_COMMUNITY_API_BASE: community, ITERX_COMMUNITY_WEB_BASE: 'https://community.test' }), deliverCheck: okDeliverCheck, ...extra });

test('snapshot keeps public text only (incl. enclosure CAD source .mjs): no hidden dirs, build output, manufacturing files, 3D undo backup or images', async () => {
  const snap = await readProjectSnapshot(await project({ withPreview: false }));
  assert.deepEqual(snap.files, ['board/netlist.json', 'design/structure/assembly.json', 'design/structure/cad/case.mjs', 'docs/00-requirement.md', 'docs/01-selection.json', 'iterx.json', 'README.md', 'sim/smoke.yaml', 'src/main.ino']);
  assert.equal(JSON.parse(snap.content).format, 'iterx-project-v1');
});

test('first publish creates the work, later publishes only add versions; duplicate labels are refused', async () => {
  const dir = await project();
  const c = await fakeCommunity();
  try {
    const first = await publish(dir, ['--category', '工具', '--tags', 'Evan, Uno,Evan', '--cover', 'docs/cover.png'], c.url);
    assert.equal(first.ok, true, JSON.stringify(first.error));
    assert.equal(first.data.created, true);
    assert.equal(first.data.url, `https://community.test/#/work/${first.data.workId}`);
    assert.deepEqual(c.calls.map((x) => `${x.method} ${x.url}`), ['POST /api/v1/assets', 'POST /api/v1/works', 'POST /api/v1/assets', `POST /api/v1/works/${first.data.workId}/versions`, `POST /api/v1/works/${first.data.workId}/submit`]);
    assert.ok(c.calls.every((x) => x.auth === `Bearer ${TEST_TOKEN}`));
    const work = c.works.get(first.data.workId);
    assert.deepEqual(work.tags, ['Evan', 'Uno']);
    assert.equal(work.body, '# Evan 摸头灯\n');
    assert.deepEqual(work.versions[0].manifest, {
      projectId: ID,
      license: 'CC-BY-4.0',
      board: 'arduino-uno',
      projectVersion: '1.0.0',
      verificationSummary: {
        firmware: { status: 'passed', summary: 'firmware passed' },
        simulation: { status: 'passed', summary: 'simulation passed' },
        board: { status: 'passed', summary: 'board passed' },
        assembly: { status: 'passed', summary: 'assembly passed' },
        deliveryGate: { status: 'passed', summary: '双轨交付门禁 7/7 项通过' },
      },
      highlights: {
        mcu: 'arduino-uno',
        enclosureProcess: '3D 打印外壳装配',
        tagline: '摸头灯',
      },
    });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '.iterx/community.json'), 'utf8')), { [c.url]: { workId: first.data.workId } });

    const again = await publish(dir, ['--category', '工具'], c.url);
    assert.equal(again.error.code, 'VERSION_EXISTS');
    const second = await publish(dir, ['--category', '工具', '--label', '1.1.0'], c.url);
    assert.equal(second.ok, true);
    assert.equal(second.data.created, false);
    assert.equal(second.data.workId, first.data.workId);
    assert.ok(second.warnings.some((w) => w.code === 'WORK_METADATA_KEPT'));
    assert.equal(c.works.size, 1);
  } finally { await c.close(); }
});

test('stale receipt or missing category fails before any network call', async () => {
  const dir = await project();
  const c = await fakeCommunity();
  try {
    assert.equal((await publish(dir, [], c.url)).error.code, 'USAGE');
    writeFileSync(join(dir, 'src/main.ino'), 'void setup(){}\nvoid loop(){ }\n');
    const r = await publish(dir, ['--category', '工具'], c.url);
    assert.equal(r.error.code, 'RECEIPT_STALE');
    assert.equal(c.calls.length, 0);
  } finally { await c.close(); }
});

test('a community server error names the failing step and keeps the created work id for the retry', async () => {
  const dir = await project();
  const c = await fakeCommunity({ failProjectUpload: true });
  try {
    const r = await publish(dir, ['--category', '工具'], c.url);
    assert.equal(r.error.code, 'INTERNAL_ERROR');
    assert.match(r.error.message, /^upload project: /);
    assert.deepEqual(r.error.details, { step: 'upload project', status: 500 });
    assert.match(r.error.fix, /community server failed at "upload project"/);
    // 作品在失败前已建好并记录：重试不会再建一个
    assert.equal(c.works.size, 1);
    assert.ok(JSON.parse(readFileSync(join(dir, '.iterx/community.json'), 'utf8'))[c.url].workId);
  } finally { await c.close(); }
});

test('a work still pending review is withdrawn, updated with the new cover/body and version, then submitted again', async () => {
  const dir = await project();
  const c = await fakeCommunity({ review: true });
  try {
    const first = await publish(dir, ['--category', '工具', '--cover', 'docs/cover.png'], c.url);
    assert.equal(first.data.state, 'pending');
    writeFileSync(join(dir, 'README.md'), '# Evan 摸头灯\n\n## 外壳\n');
    const second = await publish(dir, ['--category', '工具', '--cover', 'docs/cover.png', '--label', '1.1.0'], c.url);
    assert.equal(second.ok, true, JSON.stringify(second.error));
    const id = first.data.workId;
    assert.deepEqual(c.calls.slice(5).map((x) => `${x.method} ${x.url}`), [`GET /api/v1/works/${id}`, `POST /api/v1/works/${id}/withdraw`, 'POST /api/v1/assets', `PUT /api/v1/works/${id}`, 'POST /api/v1/assets', `POST /api/v1/works/${id}/versions`, `POST /api/v1/works/${id}/submit`]);
    const work = c.works.get(id);
    assert.equal(work.state, 'pending');
    assert.equal(work.body, '# Evan 摸头灯\n\n## 外壳\n');
    assert.deepEqual(work.versions.map((v) => v.label), ['1.0.0', '1.1.0']);
    assert.ok(second.warnings.some((w) => w.code === 'WORK_RESUBMITTED'));
  } finally { await c.close(); }
});

test('a project imported from the community is published as a new work marked "forked from" its source version', async () => {
  const c = await fakeCommunity();
  try {
    const original = await publish(await project(), ['--category', '工具'], c.url);
    const fork = await project();
    const record = (versionId) => writeFileSync(join(fork, 'docs/community-source.json'), `${JSON.stringify({ format: 'iterx-community-source-v1', versionId }, null, 2)}\n`);
    record(original.data.versionId);
    const r = await publish(fork, ['--category', '工具'], c.url);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.deepEqual(r.data.source, { id: original.data.versionId, workId: original.data.workId, title: 'evan-lamp', label: '1.0.0' });
    assert.equal(c.works.get(r.data.workId).versions[0].sourceVersionId, original.data.versionId);
    assert.match(r.data.text, /forked from evan-lamp 1\.0\.0/);

    // 给自己的作品追加版本不再标注来源，也不再查询
    const before = c.calls.length;
    const next = await publish(fork, ['--category', '工具', '--label', '1.1.0'], c.url);
    assert.equal(next.data.source, null);
    assert.equal(c.works.get(r.data.workId).versions[1].sourceVersionId, undefined);
    assert.ok(c.calls.slice(before).every((x) => !x.url.includes('/versions/')));

    // 来源不可访问：照常发布，告警且不标注
    const orphan = await project();
    writeFileSync(join(orphan, 'docs/community-source.json'), JSON.stringify({ format: 'iterx-community-source-v1', versionId: randomUUID() }));
    const lost = await publish(orphan, ['--category', '工具'], c.url);
    assert.equal(lost.ok, true, JSON.stringify(lost.error));
    assert.equal(lost.data.source, null);
    assert.ok(lost.warnings.some((w) => w.code === 'SOURCE_UNAVAILABLE'));
    assert.equal(c.works.get(lost.data.workId).versions[0].sourceVersionId, undefined);
  } finally { await c.close(); }
});

test('the source record is read only in its exact format; dry-run shows it without any network call', async () => {
  const dir = await project();
  const id = randomUUID();
  writeFileSync(join(dir, 'docs/community-source.json'), JSON.stringify({ format: 'other', versionId: id }));
  assert.equal((await readProjectSnapshot(dir)).sourceVersionId, null);
  writeFileSync(join(dir, 'docs/community-source.json'), JSON.stringify({ format: 'iterx-community-source-v1', versionId: id }));
  assert.equal((await readProjectSnapshot(dir)).sourceVersionId, id);
  const c = await fakeCommunity();
  try {
    const dry = await publish(dir, ['--category', '工具', '--dry-run'], c.url);
    assert.equal(dry.data.sourceVersionId, id);
    assert.equal(c.calls.length, 0);
  } finally { await c.close(); }
});

const sha = (text) => createHash('sha256').update(text).digest('hex');

test('--attach: each file is uploaded with its SHA-256 after the snapshot, and the version lists files in order (no assetId)', async () => {
  const dir = await project();
  writeFileSync(join(dir, 'build/firmware.bin'), 'BIN');
  const outside = mkdtempSync(join(tmpdir(), 'iterx-attach-'));
  writeFileSync(join(outside, 'evan-lamp-setup.zip'), 'PK-installer');
  const c = await fakeCommunity();
  try {
    const r = await publish(dir, ['--category', '工具', '--attach', 'build/firmware.bin', '--attach', join(outside, 'evan-lamp-setup.zip')], c.url);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    const id = r.data.workId;
    assert.deepEqual(c.calls.map((x) => `${x.method} ${x.url}`), ['POST /api/v1/works', 'POST /api/v1/assets', 'POST /api/v1/assets', 'POST /api/v1/assets', `POST /api/v1/works/${id}/versions`, `POST /api/v1/works/${id}/submit`]);
    const [project, bin, zip] = c.calls.slice(1, 4);
    assert.match(project.raw, /filename="project\.iterx-project\.json"/);
    assert.match(bin.raw, /filename="firmware\.bin"/);
    assert.match(bin.raw, /\r\n\r\nBIN\r\n/);
    assert.equal(bin.sha, sha('BIN'));
    assert.match(zip.raw, /filename="evan-lamp-setup\.zip"/);
    assert.equal(zip.sha, sha('PK-installer'));
    const body = JSON.parse(c.calls[4].raw);
    assert.deepEqual(body.files, ['asset-2', 'asset-3', 'asset-4']);
    assert.equal('assetId' in body, false);
    assert.deepEqual(r.data.attachments.map((f) => [f.filename, f.bytes]), [['firmware.bin', 3], ['evan-lamp-setup.zip', 12]]);

    // 不带附件时版本也只用 files
    await publish(dir, ['--category', '工具', '--label', '1.1.0'], c.url);
    const plain = JSON.parse(c.calls.find((x, i) => i > 5 && x.url.endsWith('/versions')).raw);
    assert.deepEqual(plain.files.length, 1);
    assert.equal('assetId' in plain, false);
  } finally { await c.close(); }
});

test('--attach --dry-run lists path, filename, bytes and sha256 without any network call', async () => {
  const dir = await project();
  writeFileSync(join(dir, 'build/firmware.bin'), 'BIN');
  const c = await fakeCommunity();
  try {
    const dry = await publish(dir, ['--category', '工具', '--attach', 'build/firmware.bin', '--dry-run'], c.url);
    assert.equal(dry.ok, true, JSON.stringify(dry.error));
    assert.deepEqual(dry.data.attachments, [{ path: join(dir, 'build/firmware.bin'), filename: 'firmware.bin', bytes: 3, sha256: sha('BIN') }]);
    assert.match(dry.data.text, /1 attachment\(s\): firmware\.bin/);
    assert.equal(c.calls.length, 0);
  } finally { await c.close(); }
});

test('--attach is validated locally before any network call (exit 2)', async () => {
  const dir = await project();
  writeFileSync(join(dir, 'build/firmware.bin'), 'BIN');
  writeFileSync(join(dir, 'build/copy.bin'), 'BIN');
  mkdirSync(join(dir, 'build/other'));
  writeFileSync(join(dir, 'build/other/firmware.bin'), 'BIN2');
  writeFileSync(join(dir, 'build/empty.bin'), '');
  writeFileSync(join(dir, 'old.iterx-project.json'), '{}');
  writeFileSync(join(dir, 'build/huge.bin'), '');
  truncateSync(join(dir, 'build/huge.bin'), 100 * 1024 * 1024 + 1);
  const many = Array.from({ length: 10 }, (_, i) => { writeFileSync(join(dir, `build/p${i}.bin`), `P${i}`); return ['--attach', `build/p${i}.bin`]; }).flat();
  const c = await fakeCommunity();
  const cases = [
    [['--attach', 'build/missing.bin'], 'ATTACHMENT_INVALID', /cannot read attachment build\/missing\.bin \(ENOENT\)/],
    [['--attach', 'build'], 'ATTACHMENT_INVALID', /is not a file/],
    [['--attach', 'build/empty.bin'], 'ATTACHMENT_INVALID', /is empty/],
    [['--attach', 'old.iterx-project.json'], 'ATTACHMENT_INVALID', /generated by iterx publish/],
    [['--attach', 'docs/cover.png'], 'ATTACHMENT_INVALID', /images are not version files/],
    [['--attach', 'build/firmware.bin', '--attach', 'build/firmware.bin'], 'ATTACHMENT_INVALID', /same content/],
    [['--attach', 'build/firmware.bin', '--attach', 'build/copy.bin'], 'ATTACHMENT_INVALID', /same content/],
    [['--attach', 'build/firmware.bin', '--attach', 'build/other/firmware.bin'], 'ATTACHMENT_INVALID', /same file name/],
    [['--attach', 'build/huge.bin'], 'ATTACHMENT_TOO_LARGE', /at most 104857600 B/],
    [many, 'TOO_MANY_ATTACHMENTS', /project snapshot plus 9 attachments \(got 10\)/],
  ];
  try {
    for (const [argv, code, message] of cases) {
      const r = await publish(dir, ['--category', '工具', ...argv], c.url);
      assert.equal(r.error?.code, code, `${argv.join(' ')} → ${JSON.stringify(r.error)}`);
      assert.match(r.error.message, message);
      assert.ok(r.error.fix);
      assert.equal(r.exitCode, 2);
    }
    assert.equal(c.calls.length, 0);
  } finally { await c.close(); }
});

test('publish --images uploads up to 6 gallery images on initial draft creation, deduplicating SHA-256 with --cover', async () => {
  const dir = await project();
  writeFileSync(join(dir, 'docs/shot2.jpg'), 'JPG-2');
  writeFileSync(join(dir, 'docs/shot3.webp'), 'WEBP-3');
  const seven = Array.from({ length: 7 }, (_, i) => {
    const rel = `docs/g${i}.png`;
    writeFileSync(join(dir, rel), `IMG-${i}`);
    return rel;
  }).join(',');
  const c = await fakeCommunity();
  try {
    const tooMany = await publish(dir, ['--category', '工具', '--images', seven], c.url);
    assert.equal(tooMany.error?.code, 'TOO_MANY_IMAGES');
    assert.equal(tooMany.exitCode, 2);
    assert.equal(c.calls.length, 0);

    const dry = await publish(dir, ['--category', '工具', '--cover', 'docs/cover.png', '--images', 'docs/cover.png,docs/shot2.jpg', '--dry-run'], c.url);
    assert.equal(dry.ok, true, JSON.stringify(dry.error));
    assert.deepEqual(dry.data.images.map((x) => x.filename), ['cover.png', 'shot2.jpg']);
    assert.equal(c.calls.length, 0);

    const live = await publish(dir, ['--category', '工具', '--cover', 'docs/cover.png', '--images', 'docs/cover.png,docs/shot2.jpg,docs/shot3.webp'], c.url);
    assert.equal(live.ok, true, JSON.stringify(live.error));
    const work = c.works.get(live.data.workId);
    // cover.png 仅上传一次（asset-1），shot2.jpg（asset-2）、shot3.webp（asset-3）各一次
    assert.equal(work.coverAssetId, 'asset-1');
    assert.deepEqual(work.imageAssetIds, ['asset-1', 'asset-2', 'asset-3']);
    assert.deepEqual(c.calls.map((x) => `${x.method} ${x.url}`), [
      'POST /api/v1/assets',
      'POST /api/v1/assets',
      'POST /api/v1/assets',
      'POST /api/v1/works',
      'POST /api/v1/assets',
      `POST /api/v1/works/${live.data.workId}/versions`,
      `POST /api/v1/works/${live.data.workId}/submit`,
    ]);
  } finally { await c.close(); }
});

test('publish scans relative markdown images in README.md, deduplicates SHA-256, rewrites server body without mutating local or snapshot files', async () => {
  const dir = await project();
  writeFileSync(join(dir, 'docs/wiring.webp'), 'WEBP-wiring');
  const md = [
    '# Evan 摸头灯',
    '',
    '![封面实拍](docs/cover.png)',
    '![接线图](./docs/wiring.webp "接线说明")',
    '![重复封面](docs/cover.png)',
    '',
    '```md',
    '![代码块跳过](docs/not-found.png)',
    '```',
    '',
    '外链 ![外链](https://example.com/pic.png) 与 data ![内联](data:image/png;base64,AAAA) 保留原样。',
    '',
  ].join('\n');
  const c = await fakeCommunity();
  try {
    // 缺失或越界的本地内嵌图片在联网前（含 --dry-run）即拦截
    writeFileSync(join(dir, 'README.md'), '# 坏引用\n![缺图](docs/missing.png)\n');
    const broken = await publish(dir, ['--category', '工具', '--dry-run'], c.url);
    assert.equal(broken.error?.code, 'USAGE');
    assert.equal(broken.exitCode, 2);
    writeFileSync(join(dir, 'README.md'), '# 越界\n![越界](../secret.png)\n');
    assert.equal((await publish(dir, ['--category', '工具', '--dry-run'], c.url)).error?.code, 'USAGE');
    assert.equal(c.calls.length, 0);

    // 正常带内嵌图的 dry-run 报告 inlineImages，零网络调用
    writeFileSync(join(dir, 'README.md'), md);
    const dry = await publish(dir, ['--category', '工具', '--cover', 'docs/cover.png', '--dry-run'], c.url);
    assert.equal(dry.ok, true, JSON.stringify(dry.error));
    assert.deepEqual(dry.data.inlineImages.map((x) => x.path), ['docs/cover.png', 'docs/wiring.webp']);
    assert.equal(c.calls.length, 0);

    // 正式发布：docs/cover.png 与 --cover 共享 SHA-256 仅传一次（asset-1），docs/wiring.webp 为 asset-2
    const live = await publish(dir, ['--category', '工具', '--cover', 'docs/cover.png'], c.url);
    assert.equal(live.ok, true, JSON.stringify(live.error));
    const work = c.works.get(live.data.workId);
    assert.equal(work.coverAssetId, 'asset-1');
    assert.match(work.body, /!\[封面实拍\]\(\/api\/v1\/assets\/asset-1\)/);
    assert.match(work.body, /!\[重复封面\]\(\/api\/v1\/assets\/asset-1\)/);
    assert.match(work.body, /!\[接线图\]\(\/api\/v1\/assets\/asset-2 "接线说明"\)/);
    assert.doesNotMatch(work.body, new RegExp(c.url));
    assert.match(work.body, /!\[代码块跳过\]\(docs\/not-found\.png\)/);
    assert.match(work.body, /!\[外链\]\(https:\/\/example\.com\/pic\.png\)/);
    // 本地 README.md 与上传快照中的 README.md 均保持原相对路径，不被破坏
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), md);
    const snap = await readProjectSnapshot(dir);
    assert.equal(JSON.parse(snap.content).files.find((f) => f.path === 'README.md')?.content, md);
  } finally { await c.close(); }
});

test('publish INVALID_CATEGORY attaches available work category names and slugs to error.fix and error.details', async () => {
  const dir = await project();
  const c = await fakeCommunity({ validateCategory: true });
  try {
    const bySlug = await publish(dir, ['--category', 'tools'], c.url);
    assert.equal(bySlug.ok, false);
    assert.equal(bySlug.error.code, 'INVALID_CATEGORY');
    assert.match(bySlug.error.fix, /工具/);
    assert.match(bySlug.error.fix, /智能家居\/smart-home/);
    assert.doesNotMatch(bySlug.error.fix, /work id is kept/);
    assert.deepEqual(bySlug.error.details.categories.map((x) => [x.name, x.slug]), [['工具', 'tools'], ['智能家居', 'smart-home'], ['机器人', 'robotics']]);
  } finally { await c.close(); }
});

test('CLI-043: 429 WRITE_RATE_LIMITED reports wait-and-retry guidance (with Retry-After) instead of fieldFix, and only claims workId is kept when recorded', async () => {
  const dir1 = await project();
  const c1 = await fakeCommunity({ rateLimitStep: 'create work', retryAfter: '45' });
  try {
    const r = await publish(dir1, ['--category', '工具'], c1.url);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'WRITE_RATE_LIMITED');
    assert.deepEqual(r.error.details, { step: 'create work', status: 429, retryAfter: 45 });
    assert.match(r.error.fix, /rate limited at "create work" \(retry after 45s\); wait before retrying iterx publish without changing valid input fields/);
    assert.doesNotMatch(r.error.fix, /fix the reported field/);
    assert.doesNotMatch(r.error.fix, /work id is kept/);
  } finally { await c1.close(); }

  const dir2 = await project();
  const c2 = await fakeCommunity({ rateLimitStep: 'create version' });
  try {
    const r = await publish(dir2, ['--category', '工具'], c2.url);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'WRITE_RATE_LIMITED');
    assert.deepEqual(r.error.details, { step: 'create version', status: 429 });
    assert.match(r.error.fix, /rate limited at "create version"; wait before retrying iterx publish \(the work id is kept\) without changing valid input fields/);
    assert.doesNotMatch(r.error.fix, /fix the reported field/);
  } finally { await c2.close(); }

  const dir3 = await project();
  const c3 = await fakeCommunity();
  try {
    const r = await publish(dir3, ['--category', '工具', '--title', 'REJECT_FIELD'], c3.url);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'VALIDATION_ERROR');
    assert.equal(r.error.fix, 'fix the reported field, then retry iterx publish');
  } finally { await c3.close(); }
});

test('CLI-046: deleting a stuck/pending work via iterx work delete --yes lets subsequent iterx publish create a fresh work', async () => {
  const dir = await project();
  const c = await fakeCommunity({ review: true });
  try {
    const first = await publish(dir, ['--category', '工具'], c.url);
    assert.equal(first.ok, true, JSON.stringify(first.error));
    const firstId = first.data.workId;
    assert.equal(c.works.get(firstId)?.state, 'pending');

    const del = await runWork({ cwd: dir, argv: ['delete', '--yes', '--json'], env: loggedIn({ ITERX_COMMUNITY_API_BASE: c.url }) });
    assert.equal(del.ok, true, JSON.stringify(del.error));
    assert.equal(del.data.workId, firstId);
    assert.equal(del.data.localRecordCleared, true);

    const second = await publish(dir, ['--category', '工具'], c.url);
    assert.equal(second.ok, true, JSON.stringify(second.error));
    assert.notEqual(second.data.workId, firstId);
  } finally { await c.close(); }
});

test('CLI-050: iterx publish --version <ver> --json is NOT hijacked by top-level pkg.version (returns JSON USAGE with --label hint), while iterx --version and -v still print pkg.version', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const runCli = async (argv, env = {}) => {
    let out = '';
    let err = '';
    const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
    const code = await main(argv, io, loggedIn({ ...process.env, ITERX_NO_BRIDGE: '1', ...env }));
    return { code, out, err };
  };

  // 顶层无子命令时 --version / -v 仍正常输出 CLI 版本号并返回 0
  const vLong = await runCli(['--version']);
  assert.equal(vLong.code, 0);
  assert.equal(vLong.out, `${pkg.version}\n`);
  const vShort = await runCli(['-v']);
  assert.equal(vShort.code, 0);
  assert.equal(vShort.out, `${pkg.version}\n`);

  // 子命令 publish 之后误传 --version 0.1.0：绝不能静默输出 0.9.0 并返回 0，而必须返回 JSON USAGE 信封并提示 --label
  const dir = await project();
  const c = await fakeCommunity();
  try {
    const res = await runCli(['publish', '--cwd', dir, '--category', '工具', '--title', '测试', '--version', '0.1.0', '--json'], {
      ITERX_COMMUNITY_API_BASE: c.url,
    });
    assert.equal(res.code, 2, `expected exit 2, got ${res.code} with stdout=${JSON.stringify(res.out)}`);
    assert.notEqual(res.out.trim(), pkg.version);
    const envl = JSON.parse(res.out);
    assert.equal(envl.ok, false);
    assert.equal(envl.error.code, 'USAGE');
    assert.match(envl.error.fix, /--label <ver>/);
    assert.equal(c.calls.length, 0);
  } finally { await c.close(); }
});

test('CLI-065-1: publish without --notes detects starter template placeholder in iterx.json.description, warns, and uses project summary instead', async () => {
  const blinkSpec = JSON.parse(readFileSync(new URL('../templates/blink/recipe.json', import.meta.url), 'utf8'));
  const dir = await project();
  const manifest = JSON.parse(readFileSync(join(dir, 'iterx.json'), 'utf8'));
  manifest.name = '赛尔号·阿铁打 圆屏桌宠机器人';
  manifest.description = blinkSpec.requirement;
  writeFileSync(join(dir, 'iterx.json'), JSON.stringify(manifest, null, 2));
  writeFreshVerificationReceipts(dir);

  const c = await fakeCommunity();
  try {
    const res = await publish(dir, ['--category', '工具'], c.url);
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.ok(res.warnings.some((w) => w.code === 'STARTER_DESCRIPTION_FALLBACK'), `expected STARTER_DESCRIPTION_FALLBACK warning, got ${JSON.stringify(res.warnings)}`);
    const notes = c.works.get(res.data.workId).versions[0].notes;
    assert.notEqual(notes, blinkSpec.requirement);
    assert.equal(notes, '赛尔号·阿铁打 圆屏桌宠机器人 (arduino-uno)');

    const explicit = await publish(dir, ['--category', '工具', '--label', '1.0.1', '--notes', '首版发布说明'], c.url);
    assert.equal(explicit.ok, true, JSON.stringify(explicit.error));
    assert.equal(explicit.warnings.some((w) => w.code === 'STARTER_DESCRIPTION_FALLBACK'), false);
    assert.equal(c.works.get(res.data.workId).versions[1].notes, '首版发布说明');
  } finally { await c.close(); }
});

test('publish hard-blocks COMMUNITY_PREVIEW_MISSING (exit 4) when assembly.json exists without design/community-preview.json', async () => {
  const dir = await project({ withPreview: false });
  const c = await fakeCommunity();
  try {
    const dryMissing = await publish(dir, ['--category', '工具', '--dry-run'], c.url);
    assert.equal(dryMissing.ok, false);
    assert.equal(dryMissing.exitCode, 4);
    assert.equal(dryMissing.error.code, 'COMMUNITY_PREVIEW_MISSING');

    writeFileSync(join(dir, 'design/community-preview.json'), JSON.stringify({ format: 'iterx-model-v1', meshes: [] }));
    const dryPresent = await publish(dir, ['--category', '工具', '--dry-run'], c.url);
    assert.equal(dryPresent.ok, true, JSON.stringify(dryPresent.error));
    assert.equal(dryPresent.warnings.some((w) => w.code === 'COMMUNITY_PREVIEW_MISSING'), false);
  } finally { await c.close(); }
});

test('community client retries transient 502/503/504 with fresh multipart FormData/Blob and publish resumes draft workId & version idempotently', async () => {
  const dir = await project();
  const zipPath = join(dir, 'jlc.zip');
  writeFileSync(zipPath, Buffer.from('PK\x03\x04fake-jlc-gerber-payload'));
  const expectedZipSha = createHash('sha256').update(readFileSync(zipPath)).digest('hex');

  const works = new Map();
  let assetSeq = 0;
  const assets = new Map();
  let coverFlakes = 2;
  let zipFlakes = 2;
  let submitFlakes = 1;
  let readWorkFlakes = 1;
  let assetUploadsSeen = 0;
  let zipMultipartBodies = [];
  let failSubmitHard = false;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBuf = Buffer.concat(chunks);
    const raw = rawBuf.toString('utf8');
    const send = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(code < 300 ? { success: true, data } : { success: false, error: data }));
    };
    const u = new URL(req.url, 'http://127.0.0.1');
    const [, , , kind, id, action] = u.pathname.split('/');

    if (kind === 'assets' && req.method === 'POST') {
      assetUploadsSeen += 1;
      if (raw.includes('cover.png') && coverFlakes > 0) {
        coverFlakes -= 1;
        return send(502, { code: 'BAD_GATEWAY', message: 'HTTP 502' });
      }
      if (raw.includes('jlc.zip')) {
        zipMultipartBodies.push({ bytes: rawBuf.length, sha: req.headers['x-content-sha256'], hasPayload: raw.includes('fake-jlc-gerber-payload') });
        if (zipFlakes > 0) {
          zipFlakes -= 1;
          return send(503, { code: 'SERVICE_UNAVAILABLE', message: 'HTTP 503' });
        }
      }
      const asset = { id: `asset-${++assetSeq}`, sha256: req.headers['x-content-sha256'] };
      assets.set(asset.id, asset);
      return send(201, asset);
    }
    if (kind === 'works' && !id && req.method === 'POST') {
      const w = { id: 'work-resilient-1', state: 'draft', versions: [], ...JSON.parse(raw) };
      works.set(w.id, w);
      return send(201, w);
    }
    if (kind === 'works' && id && !action && req.method === 'GET') {
      if (readWorkFlakes > 0) {
        readWorkFlakes -= 1;
        return send(503, { code: 'SERVICE_UNAVAILABLE', message: 'HTTP 503' });
      }
      const w = works.get(id);
      return w ? send(200, w) : send(404, { code: 'NOT_FOUND', message: 'not found' });
    }
    if (kind === 'works' && id && !action && req.method === 'PUT') {
      const w = { ...works.get(id), ...JSON.parse(raw) };
      works.set(id, w);
      return send(200, w);
    }
    if (kind === 'works' && id && action === 'versions' && req.method === 'POST') {
      const w = works.get(id);
      const input = JSON.parse(raw);
      const v = { id: `ver-${w.versions.length + 1}`, state: 'draft', ...input, files: input.files.map((id) => assets.get(id)) };
      w.versions.push(v);
      return send(201, v);
    }
    if (kind === 'works' && id && action === 'submit' && req.method === 'POST') {
      if (failSubmitHard) return send(500, { code: 'INTERNAL_ERROR', message: 'submit failed' });
      if (submitFlakes > 0) {
        submitFlakes -= 1;
        return send(504, { code: 'GATEWAY_TIMEOUT', message: 'HTTP 504' });
      }
      const w = works.get(id);
      w.state = 'published';
      return send(200, w);
    }
    send(404, { code: 'NOT_FOUND', message: u.pathname });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const fastEnv = loggedIn({
    ITERX_COMMUNITY_API_BASE: url,
    ITERX_COMMUNITY_RETRY_DELAYS_MS: '5,10,15,20,25',
    ITERX_COMMUNITY_UPLOAD_PACING_MS: '5',
  });

  try {
    // 1. 首发期间 cover 两次 502、附件 jlc.zip 两次 503（验证每次重试都重建有效 multipart 流与 SHA-256）、submit 一次 504 → 全程自动退避重试一次通过
    const first = await run({
      cwd: dir,
      argv: ['--category', '工具', '--cover', 'docs/cover.png', '--attach', 'jlc.zip', '--label', '1.0.0'],
      env: fastEnv,
      json: true,
      deliverCheck: okDeliverCheck,
    });
    assert.equal(first.ok, true, JSON.stringify(first.error));
    assert.equal(first.data.workId, 'work-resilient-1');
    assert.equal(coverFlakes, 0);
    assert.equal(zipFlakes, 0);
    assert.equal(submitFlakes, 0);
    assert.equal(zipMultipartBodies.length, 3);
    assert.ok(zipMultipartBodies.every((b) => b.hasPayload && b.sha === expectedZipSha), JSON.stringify(zipMultipartBodies));
    assert.ok(assetUploadsSeen >= 6);

    // 2. 断点续发场景：草稿已创建且同名版本 2.0.0 已落库但在 submit 失败 → 再次 publish 复用同一 workId 与 2.0.0 顺利提交（不误报 VERSION_EXISTS）
    works.get('work-resilient-1').state = 'draft';
    failSubmitHard = true;
    const interrupted = await run({
      cwd: dir,
      argv: ['--category', '工具', '--label', '2.0.0'],
      env: fastEnv,
      json: true,
      deliverCheck: okDeliverCheck,
    });
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.error.details.step, 'submit');
    assert.equal(works.get('work-resilient-1').versions.filter((v) => v.label === '2.0.0').length, 1);

    failSubmitHard = false;
    const readme = join(dir, 'README.md');
    const originalReadme = readFileSync(readme);
    writeFileSync(readme, '# Updated after the previous submission failed');
    const changed = await run({
      cwd: dir,
      argv: ['--category', '工具', '--label', '2.0.0'],
      env: fastEnv,
      json: true,
      deliverCheck: okDeliverCheck,
    });
    assert.equal(changed.error?.code, 'VERSION_DRAFT_CHANGED');
    assert.equal(works.get('work-resilient-1').state, 'draft');
    writeFileSync(readme, originalReadme);
    const resumed = await run({
      cwd: dir,
      argv: ['--category', '工具', '--label', '2.0.0'],
      env: fastEnv,
      json: true,
      deliverCheck: okDeliverCheck,
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
    assert.equal(resumed.data.workId, 'work-resilient-1');
    assert.equal(resumed.data.state, 'published');
    assert.equal(works.size, 1);
    assert.equal(works.get('work-resilient-1').versions.filter((v) => v.label === '2.0.0').length, 1);

    // 3. 本地记录的 workId 在服务端已 404 不存在 → 优雅重建新作品
    works.clear();
    const recreated = await run({
      cwd: dir,
      argv: ['--category', '工具', '--label', '3.0.0'],
      env: fastEnv,
      json: true,
      deliverCheck: okDeliverCheck,
    });
    assert.equal(recreated.ok, true, JSON.stringify(recreated.error));
    assert.equal(recreated.data.created, true);
    assert.equal(recreated.data.state, 'published');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('does not replay a create request after the community loses its response', async () => {
  let createdWorks = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    createdWorks += 1;
    if (createdWorks === 1) {
      res.destroy();
      return;
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { id: 'duplicate-work' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = createClient({ api: `http://127.0.0.1:${server.address().port}` }, TEST_TOKEN, { retryDelaysMs: [5] });
  try {
    await assert.rejects(client.request('/works', 'POST', { title: 'work' }), { code: 'COMMUNITY_UNREACHABLE' });
    assert.equal(createdWorks, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CLI-149: publish authorizes fresh blocked assembly ONLY when online deliver check passes all 3 structural items, and hard-blocks all adversarial cases', async () => {
  const dir = await project({ withPreview: true });
  const asmReceiptPath = join(dir, '.iterx/verification/assembly.json');
  const simReceiptPath = join(dir, '.iterx/verification/simulation.json');
  const origAsm = JSON.parse(readFileSync(asmReceiptPath, 'utf8'));
  const origSim = JSON.parse(readFileSync(simReceiptPath, 'utf8'));

  const setReceipt = (filePath, orig, patch) => {
    const next = JSON.parse(JSON.stringify(orig));
    if (next.report) Object.assign(next.report, patch);
    else Object.assign(next, patch);
    writeFileSync(filePath, JSON.stringify(next, null, 2));
  };

  const fullOnlineDeliverCheck = (itemOverrides = {}, dataOverrides = {}) => async () => ({
    ok: true,
    status: 'ok',
    data: {
      mode: 'online',
      via: 'runtime',
      offlineOnly: false,
      finalDeliveryAuthorized: true,
      ready: true,
      verdict: 'ready',
      report: {
        ready: true,
        items: [
          { id: 'pin-orientation', status: 'passed' },
          { id: 'pin-connections', status: 'passed' },
          { id: 'board-manufacturing', status: 'passed' },
          { id: 'model-structure', status: itemOverrides['model-structure'] ?? 'passed' },
          { id: 'physical-simulation', status: 'passed' },
          { id: 'assembleability', status: itemOverrides['assembleability'] ?? 'passed' },
          { id: 'structural-integrity', status: itemOverrides['structural-integrity'] ?? 'passed' },
        ],
        summary: { passed: 7, total: 7 },
      },
      ...dataOverrides,
    },
    error: null,
    warnings: [],
  });

  // 1. Positive: fresh assembly verdict=blocked + online authoritative deliver check ready=true & 3 structural items passed -> PASS
  setReceipt(asmReceiptPath, origAsm, { verdict: 'blocked' });
  const passDry = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck(),
  });
  assert.equal(passDry.ok, true, JSON.stringify(passDry.error));
  assert.equal(passDry.data.dryRun, true);

  // 2. Adversarial: assembly verdict=blocked, deliver check missing one of the 3 structural items or status !== 'passed' -> BLOCKED
  const missingItem = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck({ 'model-structure': 'needs_confirmation' }),
  });
  assert.equal(missingItem.ok, false);
  assert.equal(missingItem.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');

  const emptyItems = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: okDeliverCheck,
  });
  assert.equal(emptyItems.ok, false);
  assert.equal(emptyItems.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');

  // 3. Adversarial: assembly verdict=blocked + offlineOnly=true or finalDeliveryAuthorized=false -> BLOCKED
  const offlineBlocked = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck({}, { offlineOnly: true }),
  });
  assert.equal(offlineBlocked.ok, false);
  assert.equal(offlineBlocked.error.code, 'DELIVERY_GATE_BLOCKED');

  const unauthBlocked = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck({}, { finalDeliveryAuthorized: false }),
  });
  assert.equal(unauthBlocked.ok, false);
  assert.equal(unauthBlocked.error.code, 'DELIVERY_GATE_BLOCKED');

  // 4. Adversarial: assembly verdict=failed or partial -> hard-blocked even with full online deliver check
  for (const badVerdict of ['failed', 'partial']) {
    setReceipt(asmReceiptPath, origAsm, { verdict: badVerdict });
    const res = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
      deliverCheck: fullOnlineDeliverCheck(),
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
  }

  // 5. Adversarial: assembly stale (modified assembly.json after receipt) -> hard-blocked even with verdict=blocked + full deliver check
  setReceipt(asmReceiptPath, origAsm, { verdict: 'blocked' });
  const asmJsonPath = join(dir, 'design/structure/assembly.json');
  const origAsmJson = readFileSync(asmJsonPath, 'utf8');
  writeFileSync(asmJsonPath, origAsmJson + '\n');
  const staleRes = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck(),
  });
  writeFileSync(asmJsonPath, origAsmJson);
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
  assert.match(staleRes.error.message, /assembly \(stale\)/);

  // 6. Adversarial: simulation verdict=blocked -> MUST stay hard-blocked (only assembly allowed)
  setReceipt(asmReceiptPath, origAsm, { verdict: 'passed' });
  setReceipt(simReceiptPath, origSim, { verdict: 'blocked' });
  const simBlocked = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck(),
  });
  assert.equal(simBlocked.ok, false);
  assert.equal(simBlocked.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
  assert.match(simBlocked.error.message, /simulation \(verdict:blocked\)/);

  // 7. CLI-149b: real desktop product_assembly_verification receipt (input_digest: null, no evidence.files[])
  setReceipt(simReceiptPath, origSim, { verdict: 'passed' });
  const realInputDigest = 'c3b83eae76a30316b34f36ba2223d19e18a6018d8494a4cb6a3399f733493cae';
  const asmObj = JSON.parse(origAsmJson);
  asmObj.inputDigest = realInputDigest;
  const asmWithDigestStr = JSON.stringify(asmObj, null, 2);
  writeFileSync(asmJsonPath, asmWithDigestStr);
  const asmSha = `sha256:${createHash('sha256').update(Buffer.from(asmWithDigestStr, 'utf8')).digest('hex')}`;
  const mechPath = join(dir, 'design/mechanical-relations.json');
  const mechStr = JSON.stringify({ schemaVersion: 1, choices: [], relations: [] });
  writeFileSync(mechPath, mechStr);
  const mechSha = createHash('sha256').update(Buffer.from(mechStr, 'utf8')).digest('hex');

  const writeRealDesktopAsmReceipt = (evOverrides = {}, instOverrides = {}) => {
    const doc = {
      kind: 'iterx_project_verification',
      target: 'assembly',
      input_digest: null,
      verdict: 'blocked',
      checks: [
        {
          check: 'consistency',
          status: 'blocked',
          evidence: {
            kind: 'product_assembly_verification',
            target: 'assembly',
            verdict: 'blocked',
            stale: false,
            mechanicalRelationsStale: false,
            installationInspection: {
              inputDigest: realInputDigest,
              version: asmSha,
              relationsVersion: mechSha,
              status: 'blocked',
              ...instOverrides,
            },
            ...evOverrides,
          },
        },
      ],
    };
    writeFileSync(asmReceiptPath, JSON.stringify(doc));
  };

  // 7a. Positive: real desktop receipt matching disk inputDigest + version + relationsVersion -> PASS
  writeRealDesktopAsmReceipt();
  const realPass = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck(),
  });
  assert.equal(realPass.ok, true, JSON.stringify(realPass.error));

  // 7b. Adversarial: disk assembly.json bytes modified (version mismatch) -> stale
  writeFileSync(asmJsonPath, asmWithDigestStr + '\n');
  const realAsmByteStale = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck(),
  });
  writeFileSync(asmJsonPath, asmWithDigestStr);
  assert.equal(realAsmByteStale.ok, false);
  assert.equal(realAsmByteStale.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
  assert.match(realAsmByteStale.error.message, /assembly \(stale\)/);

  // 7c. Adversarial: disk mechanical-relations.json modified -> stale
  writeFileSync(mechPath, mechStr + ' ');
  const realRelStale = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck(),
  });
  writeFileSync(mechPath, mechStr);
  assert.equal(realRelStale.ok, false);
  assert.equal(realRelStale.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
  assert.match(realRelStale.error.message, /assembly \(stale\)/);

  // 7d. Adversarial: disk inputDigest differs from receipt -> stale
  writeRealDesktopAsmReceipt({}, { inputDigest: 'deadbeef'.repeat(8) });
  const realDigestStale = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck(),
  });
  assert.equal(realDigestStale.ok, false);
  assert.equal(realDigestStale.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
  assert.match(realDigestStale.error.message, /assembly \(stale\)/);

  // 7e. Adversarial: receipt reports stale: true -> stale
  writeRealDesktopAsmReceipt({ stale: true });
  const realEvStale = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck(),
  });
  assert.equal(realEvStale.ok, false);
  assert.equal(realEvStale.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
  assert.match(realEvStale.error.message, /assembly \(stale\)/);

  // 7f. Adversarial: missing installationInspection.inputDigest -> freshness_unverified
  writeRealDesktopAsmReceipt({}, { inputDigest: '' });
  const realMissingDigest = await publish(dir, ['--category', '工具', '--dry-run'], 'https://community.test', {
    deliverCheck: fullOnlineDeliverCheck(),
  });
  assert.equal(realMissingDigest.ok, false);
  assert.equal(realMissingDigest.error.code, 'VERIFICATION_RECEIPTS_INCOMPLETE');
  assert.match(realMissingDigest.error.message, /assembly \(freshness_unverified\)/);
});

test('publish gracefully falls back to legacy 4-field manifest when community server rejects body/manifest additional properties, without swallowing other 400s (CLI-150)', async () => {
  const ALLOWED_LEGACY_KEYS = new Set(['projectId', 'projectVersion', 'board', 'license']);
  const dir = await project();
  let mode = 'legacy-manifest';
  let failSubmitOnce = false;
  const works = new Map();
  const assets = new Map();
  const versionRequests = [];
  const workCreations = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(status < 400 ? { success: true, data: body } : { success: false, error: body }));
      };
      if (req.url === '/api/v1/assets' && req.method === 'POST') {
        const id = randomUUID();
        const raw = buf.toString('utf8');
        const m = raw.match(/filename="([^"]+)"/);
        const filename = m ? m[1] : 'file.bin';
        const sep = buf.indexOf(Buffer.from('\r\n\r\n'));
        const tail = buf.lastIndexOf(Buffer.from('\r\n--'));
        const fileBytes = sep > 0 && tail > sep ? buf.subarray(sep + 4, tail) : buf;
        const sha256 = createHash('sha256').update(fileBytes).digest('hex');
        assets.set(id, { id, filename, sha256 });
        return send(201, { id, filename, sha256 });
      }
      if (req.url === '/api/v1/works' && req.method === 'POST') {
        const id = randomUUID();
        const body = JSON.parse(buf.toString('utf8'));
        const w = { id, state: 'draft', versions: [], ...body };
        works.set(id, w);
        workCreations.push(id);
        return send(201, w);
      }
      const wm = req.url?.match(/^\/api\/v1\/works\/([^/]+)(?:\/(versions|submit|withdraw))?$/);
      if (!wm) return send(404, { code: 'NOT_FOUND', message: 'not found' });
      const w = works.get(wm[1]);
      if (!w) return send(404, { code: 'NOT_FOUND', message: 'work not found' });
      const action = wm[2];
      if (req.method === 'GET' && !action) return send(200, w);
      if (req.method === 'PUT' && !action) {
        Object.assign(w, JSON.parse(buf.toString('utf8')));
        return send(200, w);
      }
      if (action === 'versions' && req.method === 'POST') {
        const payload = JSON.parse(buf.toString('utf8'));
        versionRequests.push(payload.manifest);
        if (mode === 'non-manifest-400') {
          return send(400, { code: 'VALIDATION_FAILED', message: '请求字段不符合接口要求：body/label must NOT have more than 60 characters' });
        }
        if (mode === 'legacy-manifest') {
          const extras = Object.keys(payload.manifest ?? {}).filter((k) => !ALLOWED_LEGACY_KEYS.has(k));
          if (extras.length > 0) {
            return send(400, { code: 'VALIDATION_FAILED', message: '请求字段不符合接口要求：body/manifest must NOT have additional properties' });
          }
        }
        const files = (payload.files ?? []).map((fid) => assets.get(fid) ?? { id: fid, sha256: '' });
        const v = { id: randomUUID(), state: 'draft', label: payload.label, notes: payload.notes, manifest: payload.manifest, files };
        w.versions.push(v);
        return send(201, v);
      }
      if (action === 'submit' && req.method === 'POST') {
        if (failSubmitOnce) {
          failSubmitOnce = false;
          return send(400, { code: 'VALIDATION_FAILED', message: 'simulated submit error before resume' });
        }
        w.state = 'published';
        for (const v of w.versions) v.state = 'published';
        return send(200, w);
      }
      return send(404, { code: 'NOT_FOUND', message: 'unhandled' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. Existing draft work (no versions yet — exact R11/R4 recovery case) resumes without creating duplicate work, falls back to 4 legacy keys with warning
    const preWorkId = randomUUID();
    works.set(preWorkId, { id: preWorkId, state: 'draft', versions: [], title: 'Old Draft', body: 'x', category: '工具', tags: [] });
    mkdirSync(join(dir, '.iterx'), { recursive: true });
    writeFileSync(join(dir, '.iterx/community.json'), JSON.stringify({ [url]: { workId: preWorkId } }));

    failSubmitOnce = true;
    const first = await publish(dir, ['--category', '工具', '--theme', 'studio', '--cover', 'docs/cover.png'], url);
    assert.equal(first.ok, false);
    assert.equal(workCreations.length, 0, 'must reuse existing draft workId without creating a duplicate work');
    assert.equal(versionRequests.length, 2, 'must try full manifest first, then retry legacy 4-field manifest');
    assert.equal(versionRequests[0].showcaseTheme, 'studio');
    assert.deepEqual(Object.keys(versionRequests[1]).sort(), ['board', 'license', 'projectId', 'projectVersion']);

    // 2. Resuming after submit failure on legacy draft version: changing core field (license) must still throw VERSION_DRAFT_CHANGED
    const licenseChanged = await publish(dir, ['--category', '工具', '--theme', 'studio', '--license', 'MIT', '--cover', 'docs/cover.png'], url);
    assert.equal(licenseChanged.ok, false);
    assert.equal(licenseChanged.error.code, 'VERSION_DRAFT_CHANGED');

    // 3. Resuming with identical inputs succeeds idempotently (does NOT re-post versions)
    const beforeResumeCount = versionRequests.length;
    const resumed = await publish(dir, ['--category', '工具', '--theme', 'studio', '--cover', 'docs/cover.png'], url);
    assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
    assert.equal(resumed.data.workId, preWorkId);
    assert.equal(versionRequests.length, beforeResumeCount, 'resumed legacy draft must not re-create version');
    assert.equal(resumed.data.theme, null, 'legacy draft output must not claim showcaseTheme was saved');

    // 4. Fresh legacy publish (new version 1.1.0) succeeds with COMMUNITY_MANIFEST_LEGACY_FALLBACK warning and accurate manifest
    const v2 = await publish(dir, ['--category', '工具', '--theme', 'studio', '--label', '1.1.0'], url);
    assert.equal(v2.ok, true, JSON.stringify(v2.error));
    assert.ok(v2.warnings.some((w) => w.code === 'COMMUNITY_MANIFEST_LEGACY_FALLBACK'));
    assert.equal(v2.data.theme, null);
    assert.equal(v2.data.manifest.showcaseTheme, undefined);
    assert.equal(v2.data.manifest.verificationSummary, undefined);
    assert.equal(v2.data.manifest.highlights, undefined);
    assert.equal(v2.data.manifest.projectId, ID);
    assert.equal(v2.data.manifest.license, 'CC-BY-4.0');

    // 5. Adversarial: non-manifest HTTP 400 must fail hard immediately with ZERO fallback retry
    mode = 'non-manifest-400';
    const beforeNonManifest = versionRequests.length;
    const hardErr = await publish(dir, ['--category', '工具', '--theme', 'studio', '--label', '1.2.0'], url);
    assert.equal(hardErr.ok, false);
    assert.equal(hardErr.error.code, 'VALIDATION_FAILED');
    assert.equal(versionRequests.length, beforeNonManifest + 1, 'non-manifest 400 must not trigger fallback retry');

    // 6. Modern server accepts full manifest in 1 call with zero fallback warning
    mode = 'modern';
    const beforeModern = versionRequests.length;
    const modern = await publish(dir, ['--category', '工具', '--theme', 'studio', '--label', '1.3.0'], url);
    assert.equal(modern.ok, true, JSON.stringify(modern.error));
    assert.equal(versionRequests.length, beforeModern + 1);
    assert.equal(modern.warnings.some((w) => w.code === 'COMMUNITY_MANIFEST_LEGACY_FALLBACK'), false);
    assert.equal(modern.data.theme, 'studio');
    assert.ok(modern.data.manifest.verificationSummary);
    assert.ok(modern.data.manifest.highlights);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
