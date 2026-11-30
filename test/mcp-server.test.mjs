/**
 * mcp/server 传输层测试：notifications/cancelled 中止进行中的 tools/call（signal 交给工具、不再回响应）、
 * stdin 关闭中止全部进行中的调用、progressToken → notifications/progress、空批处理 -32600，
 * 以及真实 bin 子进程的 stdout 纯度（只有 JSON-RPC 帧）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '../src/mcp/server.mjs';

const BIN = fileURLToPath(new URL('../bin/iterx.mjs', import.meta.url));

/** 进程内服务器：callTool 注入，返回 {send(obj|string), end(), frames, done, waitFor(pred)}。 */
function server(callTool) {
  const input = new PassThrough();
  const frames = [];
  const waiters = [];
  const output = { write: (s) => { for (const l of String(s).split('\n').filter(Boolean)) frames.push(JSON.parse(l)); for (const w of [...waiters]) w(); return true; } };
  const done = serve({ input, output, version: '0', callTool });
  const waitFor = (pred) => new Promise((resolve) => {
    const check = () => { const hit = frames.find(pred); if (hit) { waiters.splice(waiters.indexOf(check), 1); resolve(hit); } };
    waiters.push(check); check();
  });
  return { send: (m) => input.write((typeof m === 'string' ? m : JSON.stringify(m)) + '\n'), end: () => input.end(), frames, done, waitFor };
}

const untilAborted = (signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(signal.reason), { once: true }));

test('notifications/cancelled aborts the tool via signal and suppresses its response; progressToken streams notifications/progress', async () => {
  const seen = {};
  const s = server(async (name, args, opts) => {
    opts.onProgress?.({ phase: 'download', id: 'qemu', bytes: 1048576, total: 2097152 });
    seen.reason = await untilAborted(opts.signal);
    return { content: [], isError: true };
  });
  s.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'sim_run', arguments: {}, _meta: { progressToken: 'tok' } } });
  const prog = await s.waitFor((f) => f.method === 'notifications/progress');
  assert.deepEqual(prog.params, { progressToken: 'tok', progress: 1, message: 'download qemu 1.0/2.0 MB' });
  s.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'user stopped' } });
  s.send({ jsonrpc: '2.0', id: 8, method: 'ping' });
  await s.waitFor((f) => f.id === 8);
  s.end();
  await s.done;
  assert.equal(seen.reason.code, 'CLIENT_CANCELLED');
  assert.equal(s.frames.some((f) => f.id === 7), false, 'a cancelled request gets no response');
});

test('stdin closing aborts every in-flight tool call (the envelope it returns is still written)', async () => {
  let reason;
  const s = server(async (name, args, opts) => { reason = await untilAborted(opts.signal); return { content: [{ type: 'text', text: 'stopped' }], isError: true }; });
  s.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sim_run', arguments: {} } });
  s.end();
  await s.done;
  assert.equal(reason.code, 'CLIENT_DISCONNECTED');
  assert.equal(s.frames.find((f) => f.id === 1).result.isError, true);
});

test('empty batch is -32600 Invalid Request; no progressToken → no progress frames', async () => {
  const s = server(async (name, args, opts) => { assert.equal(opts.onProgress, undefined); return { content: [] }; });
  s.send('[]');
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_rules', arguments: {} } });
  s.end();
  await s.done;
  assert.deepEqual(s.frames[0], { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  assert.equal(s.frames.filter((f) => f.method === 'notifications/progress').length, 0);
  assert.ok(s.frames.find((f) => f.id === 2).result);
});

test('real binary: stdout carries only JSON-RPC frames (initialize, tools/list, bad JSON, [], ping)', { timeout: 30_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'iterx-mcp-pure-'));
  const env = { ...process.env, ITERX_HOME: home, ITERX_NO_BRIDGE: '1', ITERX_PROGRESS: '0' };
  delete env.ITERX_TOKEN;
  const child = spawn(process.execPath, [BIN, 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    '{not json',
    '[]',
    { jsonrpc: '2.0', id: 3, method: 'ping' },
  ];
  child.stdin.end(lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0);
  const frames = out.split('\n').filter(Boolean).map((l) => JSON.parse(l)); // 任何非 JSON 行都会在这里抛
  assert.equal(frames.find((f) => f.id === 1).result.serverInfo.name, 'iterx');
  assert.ok(frames.find((f) => f.id === 2).result.tools.length > 5);
  assert.ok(frames.some((f) => f.error?.code === -32700));
  assert.ok(frames.some((f) => f.error?.code === -32600));
  assert.deepEqual(frames.find((f) => f.id === 3).result, {});
  assert.ok(frames.every((f) => f.jsonrpc === '2.0'));
});
