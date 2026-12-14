/**
 * [INPUT]: 登录夹具、回环假桌面、CLI 与 MCP 工具目录。
 * [OUTPUT]: 验证正式版界面动作、截图与按窗口和回合追踪的聊天验收。
 * [POS]: 外部自动化回归。仅连接独立临时目录，不启动桌面，不调用模型。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { run as control } from '../src/commands/ui.mjs';
import { loadDesktopContract, issues } from './helpers/desktop-contract.mjs';
import { loggedIn, loggedOut } from './helpers/auth.mjs';
import { startFakeBridge } from './helpers/fake-bridge.mjs';
import { main } from '../src/cli.mjs';
import { callTool, listTools } from '../src/mcp/tools.mjs';

const turn = { windowId: 3, threadId: 't', turnId: 'u', target: 'main' };
async function setup(t, onAction, extraHandlers = {}) {
  const env = loggedIn();
  const bridge = await startFakeBridge({
    home: env.ITERX_HOME,
    features: onAction ? ['ui.control'] : [],
    handlers: onAction ? { 'ui.control': onAction, ...extraHandlers } : extraHandlers,
  });
  t.after(async () => {
    await bridge.close();
    await rm(env.ITERX_HOME, { recursive: true, force: true });
  });
  return { env, sent: () => bridge.requests.filter((x) => x.action === 'ui.control').map((x) => x.body) };
}

test('a busy desktop may need more than 1.5 seconds to acknowledge the initial check', async (t) => {
  const { env, sent } = await setup(t, () => ({ enabled: true }), {
    ping: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1800));
      return { app: 'iterx-desktop', actions: ['ui.control'], features: ['ui.control'] };
    },
  });
  const response = await callTool('desktop_control', { action: 'status', timeoutMs: 5000 }, { env });
  assert.equal(response.isError, false, response.content[0].text);
  assert.deepEqual(sent().map((entry) => entry.action), ['status']);
});

test('desktop_chat_send submits once and desktop_chat_wait only observes that window and turn', async (t) => {
  let attempts = 0;
  const { env, sent } = await setup(t, ({ action }) => {
    if (action === 'chat.send') return { ...turn, submitted: true, streaming: true };
    attempts++;
    return { ...turn, status: attempts === 1 ? 'working' : 'worked', assistantText: attempts === 1 ? '' : 'ok' };
  });
  const send = await callTool('desktop_chat_send', { text: '读工程', windowId: 3, newSession: true }, { env });
  assert.equal(send.isError, false, send.content[0].text);
  assert.equal(send.structuredContent.data.turnId, turn.turnId);
  const wait = await callTool('desktop_chat_wait', { ...turn, timeoutMs: 3000 }, { env });
  assert.equal(wait.structuredContent.data.assistantText, 'ok');
  assert.deepEqual(sent().map((x) => x.action), ['chat.send', 'chat.status', 'chat.status']);
  assert.ok(sent().every((x) => x.windowId === turn.windowId));
  assert.deepEqual(sent()[1].args, { target: 'main', threadId: 't', turnId: 'u' });
});

async function cli(env, ...args) {
  let out = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write() {} } };
  const code = await main(['ui', 'control', ...args, '--json'], io, env);
  return { code, ...JSON.parse(out) };
}

test('CLI and MCP share the login gate, local off switch, bridge opt-out and explicit upgrade hint', async (t) => {
  const old = await setup(t);
  const noLogin = loggedOut(old.env);
  const locked = await callTool('desktop_control', { action: 'status' }, { env: noLogin });
  assert.equal(locked.structuredContent.error.code, 'LOGIN_REQUIRED');
  assert.equal((await cli(noLogin, 'windows')).error.code, 'LOGIN_REQUIRED');
  const legacy = await cli(old.env, 'windows');
  assert.equal(legacy.code, 3);
  assert.equal(legacy.error.code, 'DESKTOP_TOO_OLD');
  assert.match(legacy.error.fix, /update/i);
  assert.deepEqual(old.sent(), []);

  const { env, sent } = await setup(t, ({ action }) => action === 'status' ? { enabled: false, version: 1 } :
    { ok: false, data: null, error: { code: 'UI_CONTROL_DISABLED', message: 'Disabled in Settings' } });
  assert.equal((await cli({ ...env, ITERX_NO_BRIDGE: '1' }, 'windows')).error.code, 'BRIDGE_DISABLED');
  const status = await callTool('desktop_control', { action: 'status' }, { env });
  assert.deepEqual(status.structuredContent.data, { enabled: false, version: 1 });
  assert.equal((await cli(env, 'windows')).error.code, 'UI_CONTROL_DISABLED');
  assert.deepEqual(sent().map((item) => item.action), ['status', 'windows']);
});

test('CLI file input preserves text and MCP routes to the selected embedded page', async (t) => {
  const { env, sent } = await setup(t, () => ({ windowId: 2, changed: true }));
  const file = join(env.ITERX_HOME, 'input.json');
  const args = { text: '--window 12\n带空格与 "引号" 的内容', surface: 'community' };
  await writeFile(file, '\ufeff' + JSON.stringify(args));
  const result = await cli(env, 'type', '--window', '2', '--timeout', '1.5s', '--args-file', file);
  assert.equal(result.code, 0);
  const drag = { surface: 'browser', from: { x: 2, y: 4 }, to: { x: 3, y: 6 }, button: 'middle', modifiers: ['shift'] };
  const mcp = await callTool('desktop_control', { windowId: 2, action: 'drag', args: drag }, { env });
  assert.equal(mcp.isError, false);
  assert.deepEqual(sent(), [
    { action: 'type', windowId: 2, timeoutMs: 1500, args },
    { action: 'drag', windowId: 2, timeoutMs: 30000, args: drag },
  ]);
});

test('stdin arguments preserve a UTF-8 character split across writes', async (t) => {
  const { env, sent } = await setup(t, () => ({ windowId: 3 }));
  const bytes = Buffer.from('{"text":"测试"}');
  const stdin = Readable.from([bytes.subarray(0, 10), bytes.subarray(10)]);
  const result = await control({ argv: ['control', 'type', '--args', '-'], env, stdin });
  assert.ok(result.ok);
  assert.equal(sent()[0].args.text, '测试');
});

test('rejects malformed or developer-only calls before sending private data', async (t) => {
  const { env, sent } = await setup(t, () => ({}));
  for (const args of [
    ['eval'], ['settings.set'], ['chat.wait'], ['click', '--window', '0'], ['chat.wait', '--window', '2', '--args', '{"turnId":"u"}'],
    ['type', '--args', '{"text":"private-value"'], ['type', '--args', '[]'], ['type', '--args', '{}', '--args-file', '-'],
    ['upload', '--timeout', '11m'], ['screenshot', '--quality=2'],
  ]) {
    const result = await cli(env, ...args);
    assert.equal(result.error.code, 'USAGE', args.join(' '));
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
  }
  for (const [name, args] of [
    ['desktop_control', { action: 'settings.set' }], ['desktop_control', { action: 'click', args: [] }],
    ['desktop_chat_wait', { threadId: 't', turnId: 'u' }], ['desktop_chat_send', { text: '' }],
    ['desktop_screenshot', { surface: 'os' }], ['desktop_chat_send', { target: 'unknown', text: 'hi' }],
  ]) {
    const result = await callTool(name, args, { env });
    assert.equal(result.structuredContent.error?.code, 'INVALID_ARGUMENTS', name);
  }
  assert.deepEqual(sent(), []);
});

test('MCP screenshot returns one image and no duplicate bytes through either tool', async (t) => {
  const base64 = Buffer.alloc(1024 * 1024 + 1, 49).toString('base64');
  const shot = { mimeType: 'image/jpeg', width: 900, height: 600, zoomFactor: 1, windowId: 8 };
  const { env, sent } = await setup(t, () => ({ ...shot, base64 }));
  const args = { format: 'jpeg', quality: 70, surface: 'community' };
  for (const [tool, params] of [
    ['desktop_control', { action: 'screenshot', args }], ['desktop_screenshot', args],
  ]) {
    const result = await callTool(tool, { windowId: 8, ...params }, { env });
    assert.equal(result.isError, false);
    const images = result.content.filter((c) => c.type === 'image');
    assert.deepEqual(images, [{ type: 'image', mimeType: 'image/jpeg', data: base64 }]);
    assert.deepEqual(result.structuredContent.data, shot);
    assert.deepEqual(result.content.filter((c) => c.type === 'text').map((c) => JSON.parse(c.text).data), [shot]);
  }
  assert.deepEqual(sent().map((item) => item.args), [args, args]);
});

test('MCP refuses invalid screenshot payloads and clears failed image content', async (t) => {
  const { env } = await setup(t, ({ args }) => args.format === 'png'
    ? { mimeType: 'text/html', base64: 'sensitive' }
    : { ok: false, error: { code: 'UI_CAPTURE_FAILED', message: 'failed' }, data: { base64: 'sensitive' } });
  for (const [format, code] of [['png', 'SCREENSHOT_INVALID'], ['jpeg', 'UI_CAPTURE_FAILED']]) {
    const result = await callTool('desktop_screenshot', { format }, { env });
    assert.equal(result.structuredContent.error.code, code);
    assert.doesNotMatch(JSON.stringify(result), /sensitive/);
  }
});

test('a failed, stopped, blocked or unrelated turn cannot count as success', async (t) => {
  let state;
  const { env, sent } = await setup(t, () => ({ ...turn, status: 'worked', ...state }));
  for (const [change, code] of [
    [{ status: 'failed' }, 'CHAT_TURN_FAILED'], [{ error: 'failed' }, 'CHAT_TURN_FAILED'],
    [{ status: 'stopped' }, 'CHAT_TURN_STOPPED'], [{ pendingApproval: true }, 'CHAT_PENDING_APPROVAL'],
    [{ status: 'pending_approval' }, 'CHAT_PENDING_APPROVAL'], [{ status: 'mismatch' }, 'CHAT_TURN_MISMATCH'],
    ...[{ target: 'evan' }, { windowId: 4 }, { threadId: 'other' }, { turnId: 'other' }].map((id) => [id, 'CHAT_TURN_MISMATCH']),
  ]) {
    state = { ...change, assistantText: 'wrong-turn' };
    const result = await callTool('desktop_chat_wait', turn, { env });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, code);
    if (code === 'CHAT_TURN_MISMATCH') assert.doesNotMatch(JSON.stringify(result), /wrong-turn/);
  }
  assert.ok(sent().every((x) => x.action === 'chat.status'));
});

test('timeout and cancellation of a busy turn only stop observing it', async (t) => {
  const { env, sent } = await setup(t, () => ({ ...turn, status: 'worked', pendingToolWork: true, streaming: true }));
  const expired = await callTool('desktop_chat_wait', { ...turn, timeoutMs: 220 }, { env });
  assert.equal(expired.structuredContent.error.code, 'CHAT_WAIT_TIMEOUT');
  assert.deepEqual(expired.structuredContent.data, turn);
  const controller = new AbortController();
  const cancelled = await callTool('desktop_chat_wait', turn, {
    env, signal: controller.signal, onProgress: () => controller.abort(),
  });
  assert.equal(cancelled.structuredContent.error.code, 'CANCELLED');
  assert.ok(sent().every((x) => x.action === 'chat.status'));
});

test('no send retry or automatic report even when feedback is enabled', async (t) => {
  let code = 'BRIDGE_TIMEOUT';
  const { env, sent } = await setup(t, () => ({ ok: false, data: null, error: { code, message: 'interrupted' } }));
  let reports = 0;
  const opts = { env: { ...env, ITERX_AUTO_FEEDBACK: '1' }, fetch: async () => { reports++; throw new Error('unexpected report'); } };
  for (let i = 0; i < 3; i++) {
    const res = await callTool('desktop_chat_send', { text: 'private-value' }, opts);
    assert.equal(res.structuredContent.error.code, 'BRIDGE_TIMEOUT');
    assert.match(res.structuredContent.error.fix, /do not repeat/i);
    assert.deepEqual(res.structuredContent.warnings, []);
  }
  assert.deepEqual(sent().map((x) => x.action), ['chat.send', 'chat.send', 'chat.send']);
  assert.equal(reports, 0);
  code = 'UI_CONTROL_TIMEOUT';
  const timeout = await callTool('desktop_chat_send', { text: 'private-value' }, opts);
  assert.match(timeout.structuredContent.error.fix, /do not repeat/i);
  const internal = await callTool('desktop_chat_send', { text: 'private-value' }, {
    env, load: async () => ({ run() { throw new Error('private-value'); } }),
  });
  assert.equal(internal.structuredContent.error.code, 'INTERNAL');
  assert.doesNotMatch(JSON.stringify(internal), /private-value/);
});

test('desktop action catalog and bridge requests match the desktop IPC schema', async (t) => {
  const { env, sent } = await setup(t, () => ({ ...turn, status: 'worked' }));
  const { action } = listTools({ env }).find((tool) => tool.name === 'desktop_control').inputSchema.properties;
  const help = await callTool('get_help', { command: 'ui' }, { env });
  for (const name of action.enum) assert.ok(JSON.stringify(help.structuredContent).includes(name), name);
  const contract = await loadDesktopContract(process.env.ITERX_DESKTOP_REPO);
  if (!contract) return t.skip('set ITERX_DESKTOP_REPO for desktop IPC schema');
  assert.ok(contract.ITERX_CLI_BRIDGE_ACTIONS.includes('ui.control'));
  assert.ok(contract.ITERX_CLI_BRIDGE_FEATURES.includes('ui.control'));
  assert.deepEqual(action.enum.filter((name) => name !== 'chat.wait').sort(), [...contract.ui.DESKTOP_CONTROL_ACTIONS].sort());
  await callTool('desktop_chat_send', { text: 'test' }, { env });
  await callTool('desktop_chat_wait', turn, { env });
  await callTool('desktop_control', { action: 'windows' }, { env });
  assert.equal(sent().length, 3);
  for (const body of sent()) assert.equal(issues(contract.ui.DesktopControlCommandSchema, body), null);
});

test('pin chat to the snapshot project and select existing paths on one app click', async (t) => {
  const { env, sent } = await setup(t, () => ({ ...turn, submitted: true }));
  const expectedProjectPath = env.ITERX_HOME;
  const args = { text: 'test', expectedProjectPath, expectedThreadId: 'session', expectedTurnId: null };
  const invalid = await callTool('desktop_chat_send', { ...args, expectedTurnId: 3 }, { env });
  assert.equal(invalid.isError, true);
  const result = await callTool('desktop_chat_send', { windowId: 3, ...args }, { env });
  assert.equal(result.isError, false, result.content[0].text);
  const pick = { name: 'Open project', role: 'button', pickPaths: [expectedProjectPath] };
  const click = await callTool('desktop_control', { action: 'click', windowId: 3, args: pick }, { env });
  assert.equal(click.isError, false);
  assert.deepEqual(sent().map((r) => r.args), [args, pick]);
  const help = await callTool('get_help', { command: 'ui' }, { env });
  for (const field of ['pickPaths', 'expectedProjectPath', 'snapshot.state.project.path', 'expectedThreadId', 'expectedTurnId'])
    assert.ok(JSON.stringify(help.structuredContent).includes(field), field);
});
