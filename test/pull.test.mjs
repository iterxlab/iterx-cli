/**
 * [INPUT]: 依赖 node:test、node:http 回环假社区服务、src/cli.mjs、src/commands/pull.mjs、src/community/snapshot.mjs 与 test/helpers/auth.mjs。
 * [OUTPUT]: 验证作品/版本两种拉取入口、顶层 CLI main 分发器下 `iterx pull --version <label>` 不被全局版本拦截（CLI-050）、新项目 id 与来源记录、摘要校验、坏快照整体拒收与目标目录保护。
 * [POS]: test 的社区工程拉取回归；纯离线回环测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { main } from '../src/cli.mjs';
import { run } from '../src/commands/pull.mjs';
import { readProjectSnapshot } from '../src/community/snapshot.mjs';
import { loggedIn, TEST_TOKEN } from './helpers/auth.mjs';

const ORIGIN_ID = '11111111-2222-4333-8444-555555555555';
const WORK = randomUUID(); const V1 = randomUUID(); const V2 = randomUUID(); const V_ZIP = randomUUID();
const FILES = {
  'iterx.json': JSON.stringify({ id: ORIGIN_ID, name: 'evan-lamp', version: '1.0.0', createdAt: 1, firmware: { boardId: 'arduino-uno' } }),
  'docs/00-requirement.md': '# 需求\n', 'docs/01-selection.json': '{"items":[]}', 'board/netlist.json': '{"components":[]}', 'src/main.ino': 'void setup(){}\nvoid loop(){}\n',
  'docs/community-source.json': JSON.stringify({ format: 'iterx-community-source-v1', versionId: randomUUID() }),
};
const snapshot = (files) => Buffer.from(JSON.stringify({ format: 'iterx-project-v1', files: Object.entries(files).map(([path, content]) => ({ path, content })) }));

/** 极简社区：一个作品、两个已发布版本（V2 更新）+ 一个旧 zip 版本；bad 可换成坏快照。 */
async function fakeCommunity({ bodies = {} } = {}) {
  const calls = [];
  const body = (id) => bodies[id] ?? snapshot(FILES);
  const meta = { [V1]: ['1.0.0', 'a.iterx-project.json'], [V2]: ['1.1.0', 'b.iterx-project.json'], [V_ZIP]: ['0.1.0', 'old.zip'] };
  const server = http.createServer((req, res) => {
    calls.push({ url: req.url, auth: req.headers.authorization });
    const send = (code, data, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(code < 300 ? { success: true, data } : { success: false, error: data })); };
    const [, , , kind, id, action] = req.url.split('/');
    if (kind === 'versions' && action === 'download') { const b = body(id); res.writeHead(200, { 'x-content-sha256': bodies[id + ':header'] ?? createHash('sha256').update(b).digest('hex') }); return res.end(b); }
    if (kind === 'versions' && meta[id]) return send(200, { id, workId: WORK, title: '摸头灯', label: meta[id][0], filename: meta[id][1], sha256: createHash('sha256').update(body(id)).digest('hex') });
    if (kind === 'works' && id === WORK) return send(200, { id: WORK, title: '摸头灯', versions: [
      { id: V1, label: '1.0.0', state: 'published', createdAt: '2026-01-01' }, { id: V2, label: '1.1.0', state: 'published', createdAt: '2026-02-01' },
      { id: randomUUID(), label: '2.0.0-draft', state: 'draft', createdAt: '2026-03-01' }] });
    return send(404, { code: 'NOT_FOUND', message: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { calls, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
const pull = (cwd, argv, community) => run({ cwd, argv: [...argv, '--json'], env: loggedIn({ ITERX_COMMUNITY_API_BASE: community, ITERX_COMMUNITY_WEB_BASE: 'https://community.test' }) });

test('pull a work link: latest published version, new project id, source record, authenticated', async () => {
  const c = await fakeCommunity(); const cwd = mkdtempSync(join(tmpdir(), 'iterx-pull-'));
  try {
    const r = await pull(cwd, [`https://community.test/#/work/${WORK}`, 'lamp'], c.url);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.data.versionId, V2);
    const dir = join(cwd, 'lamp');
    const manifest = JSON.parse(readFileSync(join(dir, 'iterx.json'), 'utf8'));
    assert.notEqual(manifest.id, ORIGIN_ID);
    assert.equal(manifest.id, r.data.projectId); assert.equal(manifest.name, 'lamp'); assert.equal(manifest.firmware.boardId, 'arduino-uno');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'docs/community-source.json'), 'utf8')), { format: 'iterx-community-source-v1', versionId: V2 });
    assert.equal((await readProjectSnapshot(dir)).sourceVersionId, V2);
    assert.ok(c.calls.every((x) => x.auth === `Bearer ${TEST_TOKEN}`));
    assert.deepEqual(readdirSync(cwd), ['lamp']);
  } finally { await c.close(); }
});

test('--version picks a label; a version id pulls exactly that version; default dir is the work title', async () => {
  const c = await fakeCommunity(); const cwd = mkdtempSync(join(tmpdir(), 'iterx-pull-'));
  try {
    assert.equal((await pull(cwd, [WORK, 'a', '--version', '1.0.0'], c.url)).data.versionId, V1);
    const r = await pull(cwd, [V1], c.url);
    assert.equal(r.data.versionId, V1); assert.ok(existsSync(join(cwd, '摸头灯', 'iterx.json')));
    assert.equal((await pull(cwd, [WORK, 'b', '--version', '9.9.9'], c.url)).error.code, 'VERSION_NOT_FOUND');
    assert.equal((await pull(cwd, [V1, 'c', '--version', '1.0.0'], c.url)).error.code, 'USAGE');

    // CLI-050：经顶层 main 分发器运行 `iterx pull <work> <dir> --version 1.0.0 --json` 不被 pkg.version 劫持
    let out = '';
    const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
    const code = await main(['pull', WORK, join(cwd, 'via-main'), '--version', '1.0.0', '--json'], io, loggedIn({
      ITERX_NO_BRIDGE: '1', ITERX_COMMUNITY_API_BASE: c.url, ITERX_COMMUNITY_WEB_BASE: 'https://community.test',
    }));
    assert.equal(code, 0, out);
    assert.equal(JSON.parse(out).data.versionId, V1);
  } finally { await c.close(); }
});

test('refuses non-empty target, legacy zip versions, digest mismatch and unsafe snapshots, leaving no directory', async () => {
  const bad = snapshot({ ...FILES, '../evil.md': 'x' });
  const c = await fakeCommunity({ bodies: { [V1 + ':header']: '0'.repeat(64), [V2]: bad } }); const cwd = mkdtempSync(join(tmpdir(), 'iterx-pull-'));
  try {
    await pull(cwd, [V_ZIP, 'z'], c.url).then((r) => assert.equal(r.error.code, 'NOT_A_PROJECT_VERSION'));
    assert.equal((await pull(cwd, [V1, 'm'], c.url)).error.code, 'DOWNLOAD_CORRUPT');
    assert.equal((await pull(cwd, [V2, 'u'], c.url)).error.code, 'SNAPSHOT_INVALID');
    assert.deepEqual(readdirSync(cwd), [], 'no half-written directories');
    assert.equal((await pull(cwd, ['not-an-id'], c.url)).error.code, 'USAGE');
    assert.equal((await pull(cwd, [randomUUID()], c.url)).error.code, 'NOT_FOUND');
  } finally { await c.close(); }
  const c2 = await fakeCommunity(); const cwd2 = mkdtempSync(join(tmpdir(), 'iterx-pull-'));
  try {
    assert.equal((await pull(cwd2, [V1, 'x'], c2.url)).ok, true);
    assert.equal((await pull(cwd2, [V1, 'x'], c2.url)).error.code, 'USAGE');
  } finally { await c2.close(); }
});
