/**
 * feedback（AI 留言板）：`iterx feedback report` 与 MCP report_issue 对进程内 fake 后端运行。
 * 覆盖：正常发送（请求体合同、Bearer、surface）、断网进队列后补发、后端 5xx 暂存/400 丢弃、队列上限、宽松整形不硬拒绝、
 * 命令与 MCP schema、MCP 非阻塞回执。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { main } from '../src/cli.mjs';
import { callTool, listTools } from '../src/mcp/tools.mjs';
import { readQueue, queuePath, QUEUE_LIMIT, CATEGORIES } from '../src/feedback/report.mjs';
import { loggedIn, TEST_TOKEN } from './helpers/auth.mjs';

/** fake 后端：mode 控制响应；记录收到的请求。 */
async function backend(mode = { status: 200 }) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      res.writeHead(mode.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mode.status < 300 ? { success: true, code: 'OK', data: { id: `r${seen.length}`, signature: 's', occurrences: 1, deduped: false }, reqId: 'q' } : { success: false, code: 'AUTH_REQUIRED_FOR_AI' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, mode, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) };
}
const envFor = (base) => loggedIn({ ITERX_API_BASE: base });
async function cli(argv, env) {
  let out = '', err = '';
  const io = { stdout: { isTTY: false, write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main(argv, io, env, {});
  let json = null;
  try { json = JSON.parse(out.trim().split('\n').pop()); } catch { /* text */ }
  return { code, json, out, err };
}
const REPORT = ['feedback', 'report', '--category', 'missing_part', '--title', 'No part for INA226', '--subject', 'INA226', '--json'];

test('report sends the contract body with the account token and surface cli', async () => {
  const b = await backend();
  try {
    const env = envFor(b.base);
    const r = await cli([...REPORT, '--detail', 'need a current sensor', '--severity', 'high'], env);
    assert.equal(r.code, 0);
    assert.equal(r.json.data.status, 'sent');
    assert.equal(r.json.data.id, 'r1');
    assert.equal(r.json.data.receipt, '已记录，谢谢');
    const [q] = b.seen;
    assert.equal(q.method, 'POST');
    assert.equal(q.url, '/api/v2/agent/issue-reports');
    assert.equal(q.auth, `Bearer ${TEST_TOKEN}`);
    assert.deepEqual({ ...q.body, client: undefined }, { category: 'missing_part', severity: 'high', title: 'No part for INA226', detail: 'need a current sensor', subject_ref: 'INA226', client: undefined });
    assert.equal(q.body.client.surface, 'cli');
    assert.ok(q.body.client.version);
    assert.equal(existsSync(queuePath(env)), false);
  } finally { await b.close(); }
});

test('network failure queues the note, exits 0, and the next report resends it', async () => {
  const b = await backend();
  const env = envFor('http://127.0.0.1:1'); // 无人监听
  const first = await cli(REPORT, env);
  assert.equal(first.code, 0);
  assert.equal(first.json.data.status, 'queued');
  assert.equal(first.json.data.receipt, '已暂存');
  assert.equal(readQueue(env).length, 1);
  assert.equal(JSON.parse(readFileSync(queuePath(env), 'utf8')).items[0].body.title, 'No part for INA226');
  try {
    env.ITERX_API_BASE = b.base;
    const second = await cli(['feedback', 'report', '--category', 'sim_bug', '--title', 'LED stuck high', '--json'], env);
    assert.equal(second.json.data.status, 'sent');
    assert.deepEqual(b.seen.filter((x) => x.method === 'POST').map((x) => x.body.title), ['LED stuck high', 'No part for INA226']);
    assert.equal(readQueue(env).length, 0);
  } finally { await b.close(); }
});

test('5xx keeps the note queued, 400 drops it, flush resends once the backend is healthy', async () => {
  const b = await backend({ status: 503 });
  try {
    const env = envFor(b.base);
    assert.equal((await cli(REPORT, env)).json.data.status, 'queued');
    b.mode.status = 400;
    assert.equal((await cli(['feedback', 'flush', '--json'], env)).json.data.left, 0);
    assert.equal(readQueue(env).length, 0);
    b.mode.status = 503;
    await cli(REPORT, env);
    b.mode.status = 200;
    const f = await cli(['feedback', 'flush', '--json'], env);
    assert.deepEqual([f.json.data.sent, f.json.data.left], [1, 0]);
  } finally { await b.close(); }
});

test('the queue is capped and drops the oldest notes', async () => {
  const env = envFor('http://127.0.0.1:1');
  for (let i = 0; i < QUEUE_LIMIT + 3; i++) await cli(['feedback', 'report', '--category', 'other', '--title', `n${i}`, '--json'], env);
  const q = readQueue(env);
  assert.equal(q.length, QUEUE_LIMIT);
  assert.equal(q[0].body.title, 'n3');
});

test('input is trimmed to the backend limits instead of rejected; only a missing title is a usage error', async () => {
  const b = await backend();
  try {
    const env = envFor(b.base);
    const r = await cli(['feedback', 'report', '--category', 'weird', '--severity', 'huge', '--title', 'x'.repeat(300), '--detail', 'd'.repeat(5000), '--json'], env);
    assert.equal(r.code, 0);
    const body = b.seen[0].body;
    assert.equal(body.category, 'other');
    assert.equal(body.severity, 'medium');
    assert.equal(body.title.length, 120);
    assert.equal(body.detail.length, 2000);
    assert.equal((await cli(['feedback', 'report', '--category', 'other', '--json'], env)).code, 2);
  } finally { await b.close(); }
});

test('MCP report_issue: schema, surface mcp, short receipt, offline queues without an error result', async () => {
  const tool = listTools({}).find((t) => t.name === 'report_issue');
  assert.deepEqual(tool.inputSchema.required, ['category', 'title']);
  assert.deepEqual(tool.inputSchema.properties.category.enum, [...CATEGORIES]);
  assert.equal(tool.inputSchema.properties.client, undefined);
  assert.match(tool.description, /missing part/);
  assert.match(tool.description, /once per turn/);
  const b = await backend();
  try {
    const env = envFor(b.base);
    const r = await callTool('report_issue', { category: 'tool_failure', title: 'build failed twice' }, { env });
    assert.equal(r.isError, false);
    assert.equal(r.structuredContent.data.receipt, '已记录，谢谢');
    assert.equal(b.seen[0].body.client.surface, 'mcp');
    const off = envFor('http://127.0.0.1:1');
    const r2 = await callTool('report_issue', { category: 'other', title: 'later' }, { env: off });
    assert.equal(r2.isError, false);
    assert.equal(r2.structuredContent.data.receipt, '已暂存');
    assert.equal(readQueue(off).length, 1);
  } finally { await b.close(); }
});
