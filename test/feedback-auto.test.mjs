/**
 * [INPUT]: 依赖 node:test、src/cli.mjs、mcp/server、mcp/tools 与 feedback/auto。
 * [OUTPUT]: 验证已知信号自动留言（search 无命中/PARTIAL_MATCH、create 无模板、引擎能力限制、连续失败 3 次、开关、启动补发与去重）的 CLI 与 MCP 入口。
 * [POS]: test 的自动反馈回归。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { serve } from '../src/mcp/server.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { detectSignal, observeOutcome, drainAutoReports, autoFeedbackEnabled, resetAutoFeedbackForTests, AUTO_FEEDBACK_NOTE } from '../src/feedback/auto.mjs';
import { CONTINUE_NOTE, queuePath } from '../src/feedback/report.mjs';
import { EXIT } from '../src/core/output.mjs';
import { loggedIn } from './helpers/auth.mjs';

beforeEach(() => resetAutoFeedbackForTests());

async function backend() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push(raw ? JSON.parse(raw) : null);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, code: 'OK', data: { id: `r${seen.length}`, deduped: false }, reqId: 'q' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) };
}
const on = (base, extra = {}) => loggedIn({ ITERX_API_BASE: base, ITERX_AUTO_FEEDBACK: '1', ...extra });
const stub = (envl) => async () => ({ run: async () => structuredClone(envl) });
const search = (data, warnings = []) => ({ ok: true, status: 'ok', data: { query: 'radon sensor', source: 'api', total: 0, count: 0, parts: [], ...data }, error: null, warnings });
const codes = (r) => r.structuredContent.warnings.map((w) => w.code);

test('detectSignal: only the four known signals, nothing else', () => {
  assert.deepEqual(
    (({ category, subject }) => ({ category, subject }))(detectSignal('parts', search({ query: 'RD200M' }))),
    { category: 'missing_part', subject: 'RD200M' });
  assert.equal(detectSignal('parts', search({ query: 'oled', count: 2, total: 2, partial: true }))?.category, 'missing_part');
  assert.equal(detectSignal('parts', search({ query: 'oled', count: 2, total: 2 })), null);
  assert.equal(detectSignal('parts', { ok: true, data: { id: 'x' } }), null);
  const unk = { ok: false, error: { code: 'UNKNOWN_BOARD', message: 'unknown board: arduino-mega-2560' } };
  assert.deepEqual((({ category, subject }) => ({ category, subject }))(detectSignal('create', unk)), { category: 'capability_gap', subject: 'arduino-mega-2560' });
  assert.equal(detectSignal('create', { ok: false, error: { code: 'RECIPE_BOARD_UNSUPPORTED', message: 'recipe dht-oled has no variant for rp2040-pico' } }).subject, 'dht-oled/rp2040-pico');
  const rej = (rejection) => ({ ok: false, data: { boardId: 'esp32-devkit' }, error: { code: 'SIM_SCENARIO_REJECTED', message: 'x', details: { rejection, reason: rejection } } });
  assert.equal(detectSignal('sim', rej('firmware-cycle-scenario-unsupported')).category, 'capability_gap');
  assert.equal(detectSignal('sim', rej('scenario-output-not-observable')).category, 'sim_bug');
  assert.equal(detectSignal('sim', rej('scenario-output-clock-unsupported')).category, 'sim_bug');
  assert.equal(detectSignal('sim', rej('scenario-output-ref-unknown')), null, 'a wrong plan is the project, not the engine');
  assert.equal(detectSignal('sim', { ok: false, data: { boardId: 'esp8266-nodemcu' }, error: { code: 'SIM_ENGINE_UNAVAILABLE', message: 'no simulator' } }).category, 'capability_gap');
  assert.equal(detectSignal('build', { ok: false, error: { code: 'BUILD_FAILED', message: 'x' } }), null);
});

test('MCP search_parts without a hit: one async report, warning in the receipt, same signature is not sent twice', async () => {
  const b = await backend();
  try {
    const opts = { env: on(b.base), load: stub(search({ query: 'radon RD200M' })) };
    const r1 = await callTool('search_parts', { query: 'radon RD200M' }, opts);
    assert.equal(r1.isError, false);
    assert.ok(codes(r1).includes('AUTO_FEEDBACK'));
    assert.ok(r1.structuredContent.warnings.find((w) => w.code === 'AUTO_FEEDBACK').message.startsWith(AUTO_FEEDBACK_NOTE));
    assert.equal(r1.structuredContent.status, 'ok', 'the note does not change the result status');
    await drainAutoReports();
    assert.equal(b.seen.length, 1);
    assert.equal(b.seen[0].category, 'missing_part');
    assert.equal(b.seen[0].subject_ref, 'radon RD200M');
    assert.deepEqual(b.seen[0].tags, ['auto']);
    assert.equal(b.seen[0].client.surface, 'mcp');
    const r2 = await callTool('search_parts', { query: 'radon RD200M' }, opts);
    assert.ok(codes(r2).includes('AUTO_FEEDBACK'), 'the model is still told it need not report');
    await drainAutoReports();
    assert.equal(b.seen.length, 1, 'same signature: at most once per process');
  } finally { await b.close(); }
});

test('switch: ITERX_AUTO_FEEDBACK=0, config.json autoFeedback:false, logged out and offline all send nothing and add no note', async () => {
  const b = await backend();
  try {
    const home = mkdtempSync(join(tmpdir(), 'iterx-auto-'));
    writeFileSync(join(home, 'config.json'), JSON.stringify({ autoFeedback: false }));
    assert.equal(autoFeedbackEnabled({ ITERX_HOME: home }), false);
    assert.equal(autoFeedbackEnabled({ ITERX_HOME: home, ITERX_AUTO_FEEDBACK: '1' }), true, 'the env var wins');
    assert.equal(autoFeedbackEnabled({ ITERX_HOME: mkdtempSync(join(tmpdir(), 'iterx-auto-')) }), true, 'default on');
    const envs = [on(b.base, { ITERX_AUTO_FEEDBACK: '0' }), on(b.base, { ITERX_HOME: home, ITERX_AUTO_FEEDBACK: undefined }), on(b.base, { ITERX_OFFLINE: '1' })];
    for (const env of envs) {
      const r = await callTool('search_parts', { query: 'q' }, { env, load: stub(search({ query: 'q' })) });
      assert.equal(codes(r).includes('AUTO_FEEDBACK'), false);
    }
    const noTok = observeOutcome({ tool: 'search_parts', command: 'parts', env: { ITERX_HOME: mkdtempSync(join(tmpdir(), 'iterx-auto-')), ITERX_AUTO_FEEDBACK: '1' } }, search({ query: 'q' }));
    assert.equal(noTok.warnings.length, 0);
    await drainAutoReports();
    assert.equal(b.seen.length, 0);
  } finally { await b.close(); }
});

test('the same tool failing 3 times in a row reports tool_failure once; a success or a user error resets/ignores', async () => {
  const b = await backend();
  try {
    const bad = (code, exitCode) => ({ ok: false, status: 'error', data: null, error: { code, message: 'x' }, warnings: [], exitCode });
    const env = on(b.base);
    const call = (envl) => callTool('check_project', {}, { env, load: stub(envl) });
    assert.equal(codes(await call(bad('BRIDGE_UNAVAILABLE', EXIT.ENV))).includes('AUTO_FEEDBACK'), false);
    assert.equal(codes(await call(bad('BRIDGE_UNAVAILABLE', EXIT.ENV))).includes('AUTO_FEEDBACK'), false);
    assert.equal(codes(await call(bad('BRIDGE_UNAVAILABLE', EXIT.ENV))).includes('AUTO_FEEDBACK'), true);
    await drainAutoReports();
    assert.equal(b.seen.length, 1);
    assert.equal(b.seen[0].category, 'tool_failure');
    assert.equal(b.seen[0].subject_ref, 'check_project');
    for (let i = 0; i < 5; i++) await call(bad('USAGE', EXIT.USAGE));
    for (let i = 0; i < 5; i++) await call(bad('SIM_ASSERTION_FAILED', EXIT.CHECK));
    await call(bad('X_UNAVAILABLE', EXIT.ENV)); await call(bad('X_UNAVAILABLE', EXIT.ENV));
    await call({ ok: true, status: 'ok', data: {}, error: null, warnings: [] });
    await call(bad('X_UNAVAILABLE', EXIT.ENV));
    await drainAutoReports();
    assert.equal(b.seen.length, 1, 'usage errors and failed checks never count; a success resets the streak');
  } finally { await b.close(); }
});

test('report_issue receipt tells the model to keep going', async () => {
  const b = await backend();
  try {
    const r = await callTool('report_issue', { category: 'other', title: 'x' }, { env: on(b.base) });
    assert.equal(r.structuredContent.data.next, CONTINUE_NOTE);
    assert.match(r.content[0].text, /直接继续原任务/);
    assert.equal(r.structuredContent.data.receipt, '已记录，谢谢');
  } finally { await b.close(); }
});

test('CLI: iterx create with a board that has no scaffold reports capability_gap and notes it in the result', async () => {
  const b = await backend();
  try {
    let out = '';
    const io = { stdout: { isTTY: false, write: (s) => { out += s; } }, stderr: { write: () => {} } };
    const code = await main(['create', join(mkdtempSync(join(tmpdir(), 'iterx-auto-')), 'p'), '--board', 'arduino-leonardo', '--json'], io, on(b.base), {});
    assert.equal(code, 2);
    const json = JSON.parse(out.trim().split('\n').pop());
    assert.equal(json.error.code, 'UNKNOWN_BOARD');
    assert.ok(json.warnings.some((w) => w.code === 'AUTO_FEEDBACK'));
    assert.equal(b.seen.length, 1, 'the CLI waits for the async send before exiting');
    assert.equal(b.seen[0].category, 'capability_gap');
    assert.equal(b.seen[0].subject_ref, 'arduino-leonardo');
    assert.equal(b.seen[0].client.surface, 'cli');
  } finally { await b.close(); }
});

test('MCP/auto-feedback fast-path handles empty error.code with exitCode === EXIT.ENV symmetrically', async () => {
  const b = await backend();
  try {
    const env = on(b.base);
    const blankEnvErr = { ok: false, status: 'error', data: null, error: { code: '', message: 'env failure' }, warnings: [], exitCode: EXIT.ENV };
    const call = () => callTool('check_project', {}, { env, load: stub(blankEnvErr) });
    assert.equal(codes(await call()).includes('AUTO_FEEDBACK'), false);
    assert.equal(codes(await call()).includes('AUTO_FEEDBACK'), false);
    assert.equal(codes(await call()).includes('AUTO_FEEDBACK'), true);
    await drainAutoReports();
    assert.equal(b.seen.length, 1);
    assert.equal(b.seen[0].category, 'tool_failure');
    assert.equal(b.seen[0].subject_ref, 'check_project');
  } finally { await b.close(); }
});

test('MCP startup leaves queued reports untouched when automatic feedback is disabled or offline', async (t) => {
  const env = loggedIn();
  t.after(() => rmSync(env.ITERX_HOME, { recursive: true, force: true }));
  writeFileSync(queuePath(env), JSON.stringify({ version: 1, items: [{ id: 'one', body: { title: 'offline' } }] }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  const start = (config) => serve({ input: Readable.from([]), output: { write() {} }, env: config });
  await start(env);
  await start({ ...env, ITERX_AUTO_FEEDBACK: '1', ITERX_OFFLINE: '1' });
  writeFileSync(join(env.ITERX_HOME, 'config.json'), JSON.stringify({ autoFeedback: false }));
  await start({ ...env, ITERX_AUTO_FEEDBACK: undefined });
  assert.equal(fetch.mock.callCount(), 0);
  await start({ ...env, ITERX_AUTO_FEEDBACK: '1' });
  assert.equal(fetch.mock.callCount(), 1);
});
