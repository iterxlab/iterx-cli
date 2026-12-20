/**
 * [INPUT]: MCP 工具目录、模拟命令与真实 stdio 子进程。
 * [OUTPUT]: 校验参数投影、工具数与 public/account 两级权限。
 * [POS]: MCP 协议回归。界面控制和桌面聊天由 ui-control.test.mjs 验证。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import { parseArgs } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFile } from 'node:fs/promises';
import { callTool, listTools, validateArgs, TOOLS } from '../src/mcp/tools.mjs';
import { usageError } from '../src/bridge/args.mjs';
import { handleMessage } from '../src/mcp/server.mjs';
import { loggedIn } from './helpers/auth.mjs';
import { startFakeBridge } from './helpers/fake-bridge.mjs';

/** 已登录的 env（ITERX_TOKEN + 新鲜校验缓存，临时 ITERX_HOME），进程内与子进程共用。 */
const AUTH = loggedIn({ ...process.env, ITERX_HOME: '' });

const cliUrl = new URL('../src/cli.mjs', import.meta.url).href;
const root = fileURLToPath(new URL('..', import.meta.url));

function spawnServer(env = AUTH) {
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { main } from ${JSON.stringify(cliUrl)}; process.exitCode = await main(['mcp']);`], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiters = new Map();
  const msgs = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    buf += c; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = JSON.parse(line); msgs.push(m);
      const w = waiters.get(m.id); if (w) { waiters.delete(m.id); w(m); }
    }
  });
  const request = (id, method, params) => new Promise((res) => {
    waiters.set(id, res);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
  });
  const notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  return { child, request, notify, msgs };
}

test('stdio server: initialize, tools/list, ping, tools/call, errors', { timeout: 30000 }, async () => {
  const s = spawnServer();
  const init = await s.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'iterx');
  assert.ok(init.result.capabilities.tools);
  s.notify('notifications/initialized');

  const list = await s.request(2, 'tools/list');
  const names = list.result.tools.map((t) => t.name);
  for (const n of ['search_parts', 'get_part', 'get_rules', 'check_project', 'sync_project', 'build_project', 'sim_run', 'list_devices', 'render_wiring']) assert.ok(names.includes(n), n);
  for (const t of list.result.tools) assert.equal(t.inputSchema.type, 'object');

  assert.deepEqual((await s.request(3, 'ping')).result, {});
  const nf = await s.request(4, 'nope/method');
  assert.equal(nf.error.code, -32601);

  const bad = await s.request(5, 'tools/call', { name: 'search_parts', arguments: {} });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /INVALID_ARGUMENTS[\s\S]*fix:/);

  const unk = await s.request(6, 'tools/call', { name: 'does_not_exist', arguments: {} });
  assert.equal(unk.result.isError, true);
  assert.match(unk.result.content[0].text, /UNKNOWN_TOOL/);

  // 真实规则读取只访问本地文件，必须成功返回 selection 合同。
  const r = await s.request(7, 'tools/call', { name: 'get_rules', arguments: { topic: 'selection' } });
  assert.equal(r.result.isError, false, JSON.stringify(r.result.structuredContent));
  assert.equal(r.result.structuredContent.ok, true);
  assert.equal(r.result.structuredContent.data.topic, 'selection');
  assert.match(r.result.structuredContent.data.content, /docs\/01-selection\.json/);
  assert.deepEqual(r.result.structuredContent.data.runtimeOwnedFields, ['version', 'updated_at', 'selection_mode']);
  assert.deepEqual(JSON.parse(r.result.content.at(-1).text), r.result.structuredContent);

  s.child.stdin.write('{not json\n');
  await new Promise((res) => setTimeout(res, 200));
  assert.ok(s.msgs.some((m) => m.error?.code === -32700));

  s.child.stdin.end();
  const code = await new Promise((res) => s.child.on('close', res));
  assert.equal(code, 0);
});

test('stdio server exposes all desktop tools and carries screenshots and turn receipts', { timeout: 30000 }, async (t) => {
  const env = loggedIn();
  const turn = { windowId: 8, target: 'evan', threadId: 'thread', turnId: 'turn' };
  const bridge = await startFakeBridge({
    home: env.ITERX_HOME, features: ['ui.control'],
    handlers: { 'ui.control': ({ action }) => {
      if (action === 'windows') return [{ id: turn.windowId, kind: 'app' }];
      if (action === 'screenshot') return { windowId: 8, mimeType: 'image/png', base64: 'aW1hZ2U=' };
      if (action === 'chat.send') return { ...turn, submitted: true };
      return { ...turn, status: 'worked', assistantText: 'done' };
    } },
  });
  const s = spawnServer(env);
  t.after(async () => {
    s.child.stdin.end();
    await bridge.close();
    await rm(env.ITERX_HOME, { recursive: true, force: true });
  });
  const init = await s.request(1, 'initialize', { protocolVersion: '2025-06-18' });
  assert.match(init.result.instructions, /desktop_control/);
  s.notify('notifications/initialized');
  const names = (await s.request(2, 'tools/list')).result.tools.map((tool) => tool.name);
  const call = async (id, name, args) => {
    assert.ok(names.includes(name));
    const { result } = await s.request(id, 'tools/call', { name, arguments: args });
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent.error));
    return result;
  };
  const windows = await call(3, 'desktop_control', { action: 'windows' });
  const { id: windowId } = windows.structuredContent.data[0];
  const image = await call(4, 'desktop_screenshot', { windowId });
  assert.equal(image.content[0].type, 'image');
  assert.equal(image.content[0].data, 'aW1hZ2U=');
  assert.equal(image.structuredContent.data.base64, undefined);
  const send = await call(5, 'desktop_chat_send', { target: 'evan', text: 'test', windowId });
  const { submitted, ...receipt } = send.structuredContent.data;
  assert.equal(submitted, true);
  const complete = await call(6, 'desktop_chat_wait', receipt);
  assert.equal(complete.structuredContent.data.assistantText, 'done');
  assert.deepEqual(bridge.requests.filter((r) => r.action === 'ui.control').map((r) => r.body.action),
    ['windows', 'screenshot', 'chat.send', 'chat.status']);
});

const fakeLoad = (mods) => async (name) => mods[name] ?? null;

test('callTool maps argv/cwd and envelope success', async () => {
  let seen;
  const load = fakeLoad({ parts: { run: async (ctx) => { seen = ctx; return { ok: true, status: 'ok', data: { items: [1] }, error: null, warnings: [] }; } } });
  const r = await callTool('search_parts', { query: 'esp32', limit: 3 }, { env: AUTH, load, cwd: '/tmp' });
  assert.equal(r.isError, false);
  assert.deepEqual(seen.argv, ['search', '--limit=3', '--json', '--', 'esp32']);
  assert.equal(seen.json, true);
  assert.deepEqual(r.structuredContent.data, { items: [1] });
  assert.ok(JSON.parse(r.content.at(-1).text).ok);
});

test('callTool: projectPath sets cwd; error envelope -> isError with fix', async () => {
  let seen;
  const load = fakeLoad({ check: { run: async (ctx) => { seen = ctx; return { ok: false, status: 'error', data: null, error: { code: 'NETLIST_INVALID', message: 'bad pin', fix: 'edit board/netlist.json' }, warnings: [], exitCode: 4 }; } } });
  const r = await callTool('check_project', { projectPath: '/tmp/proj' }, { env: AUTH, load });
  assert.equal(seen.cwd, (await import('node:path')).resolve('/tmp/proj'));
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /NETLIST_INVALID: bad pin\nfix: edit board\/netlist\.json/);
  assert.equal(r.structuredContent.exitCode, undefined);
});

test('callTool: missing module and throwing module', async () => {
  const r1 = await callTool('build_project', {}, { env: AUTH, load: fakeLoad({}) });
  assert.equal(r1.isError, true);
  assert.match(r1.content[0].text, /COMMAND_UNAVAILABLE[\s\S]*fix:/);
  const r2 = await callTool('build_project', {}, { env: AUTH, load: async () => { throw new Error('Cannot find module'); } });
  assert.match(r2.content[0].text, /COMMAND_UNAVAILABLE/);
  const r3 = await callTool('list_devices', {}, { env: AUTH, load: fakeLoad({ devices: { run: async () => { throw new Error('boom'); } } }) });
  assert.match(r3.content[0].text, /INTERNAL: boom/);
});

test('render_wiring returns SVG text from --out file', async () => {
  const load = fakeLoad({ render: { run: async (ctx) => {
    const out = ctx.argv.find((a) => a.startsWith('--out=')).slice('--out='.length);
    await writeFile(out, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    return { ok: true, status: 'ok', data: { out }, error: null, warnings: [] };
  } } });
  const r = await callTool('render_wiring', {}, { env: AUTH, load });
  assert.equal(r.isError, false);
  assert.match(r.content[0].text, /^<svg/);
});

test('sim_run / get_part argv mapping and schema validation', async () => {
  const seen = [];
  const run = async (ctx) => { seen.push(ctx.argv); return { ok: true, status: 'ok', data: null, error: null, warnings: [] }; };
  const load = fakeLoad({ sim: { run }, parts: { run } });
  await callTool('sim_run', { duration: '5s', scenario: 'sim/a.yaml' }, { env: AUTH, load });
  await callTool('get_part', { id: 'dht22', facts: ['pins', 'lib'] }, { env: AUTH, load });
  await callTool('sim_run', { plan: 'sim/smoke.plan.json' }, { env: AUTH, load });
  assert.deepEqual(seen[0], ['run', '--duration=5s', '--scenario=sim/a.yaml', '--json']);
  assert.deepEqual(seen[1], ['get', '--facts=pins,lib', '--json', '--', 'dht22']);
  assert.deepEqual(seen[2], ['run', '--plan=sim/smoke.plan.json', '--json']);
  assert.match(validateArgs(listTools().find((t) => t.name === 'get_part').inputSchema, { id: 'x', facts: ['nope'] }), /facts/);
  assert.match(validateArgs({ type: 'object', properties: {}, additionalProperties: false }, { x: 1 }), /unknown/);
});

test('get_rules topic enum is exactly what `iterx rules` accepts', async () => {
  const { RULE_TOPICS } = await import('../src/project/rules.mjs');
  assert.deepEqual(listTools().find((t) => t.name === 'get_rules').inputSchema.properties.topic.enum, [...RULE_TOPICS]);
});

test('ensure_toolchain source enum is exactly what `iterx toolchain ensure --source` accepts', async () => {
  const { TOOLCHAIN_SOURCES } = await import('../src/commands/toolchain.mjs');
  const schema = listTools().find((t) => t.name === 'ensure_toolchain').inputSchema;
  assert.deepEqual(schema.properties.source.enum, [...TOOLCHAIN_SOURCES]);
  // 旧枚举里的 arduino 命令行从不接受，MCP 必须在校验阶段拒绝，而不是转成 USAGE 失败
  assert.match(validateArgs(schema, { source: 'arduino' }), /source/);
  // 0.9 删除了旧仿真组件来源：仿真器属于 iterb，按需下载
  for (const gone of ['iterx', 'espressif']) assert.match(validateArgs(schema, { source: gone }), /source/);
  const seen = [];
  const run = async (ctx) => { seen.push(ctx.argv); return { ok: true, status: 'ok', data: null, error: null, warnings: [] }; };
  for (const source of TOOLCHAIN_SOURCES) {
    assert.equal(validateArgs(schema, { source }), null, source);
    await callTool('ensure_toolchain', { board: 'uno', source, check: true }, { env: AUTH, load: fakeLoad({ toolchain: { run } }) });
  }
  assert.deepEqual(seen.map((argv) => argv.find((x) => x.startsWith('--source='))), TOOLCHAIN_SOURCES.map((s) => `--source=${s}`));
});

test('handleMessage: notifications return null, invalid request', async () => {
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, { version: '0' }), null);
  const r = await handleMessage({ foo: 1 }, { version: '0' });
  assert.equal(r.error.code, -32600);
  const v = await handleMessage({ jsonrpc: '2.0', id: 9, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, { version: '0' });
  assert.equal(v.result.protocolVersion, '2025-06-18');
});

test('values starting with "-" stay values: query after `--`, option values as --opt=value (strict parsers accept them)', async () => {
  let parsed;
  // 与 commands/parts.mjs 同一种 strict 解析
  const run = async (ctx) => {
    parsed = parseArgs({ args: ctx.argv, allowPositionals: true, strict: true, options: { board: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' } } });
    return { ok: true, status: 'ok', data: null, error: null, warnings: [] };
  };
  const r = await callTool('search_parts', { query: '-5V regulator', board: '-weird-board' }, { env: AUTH, load: fakeLoad({ parts: { run } }) });
  assert.equal(r.isError, false, JSON.stringify(r.structuredContent));
  assert.deepEqual(parsed.positionals, ['search', '-5V regulator']);
  assert.equal(parsed.values.board, '-weird-board');
  assert.equal(parsed.values.json, true);
});

test('real create_project with a dir that starts with "-" (dry run) is not parsed as a flag', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'iterx-mcp-dash-'));
  try {
    const r = await callTool('create_project', { dir: '-5V-lamp', dryRun: true }, { env: { ...AUTH, ITERX_NO_BRIDGE: '1' }, cwd });
    assert.equal(r.isError, false, JSON.stringify(r.structuredContent));
    assert.match(JSON.stringify(r.structuredContent.data), /-5V-lamp/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('a usage error thrown by the argument parser comes back as USAGE, not INTERNAL', async () => {
  const load = fakeLoad({ devices: { run: async () => { throw usageError('--port needs a value', '--port <value>'); } } });
  const r = await callTool('list_devices', {}, { env: AUTH, load });
  assert.equal(r.structuredContent.error.code, 'USAGE');
  assert.equal(r.structuredContent.error.fix, '--port <value>');
});

test('no standalone model API; tiers are only public/account', () => {
  const tools = listTools();
  assert.equal(tools.length, TOOLS.length);
  for (const t of tools) {
    assert.doesNotMatch(t.name, /import_part_pdf|ai_status/);
    assert.ok(['public', 'account'].includes(t._meta['iterx/tier']), t.name);
    assert.doesNotMatch(t.description, /AI quota|cloud AI/i);
  }
  assert.equal(tools.find((x) => x.name === 'whoami')._meta['iterx/tier'], 'public');
  assert.equal(tools.find((x) => x.name === 'search_parts')._meta['iterx/tier'], 'account');
});

test('project transaction tools project their payload onto `iterx project` as one --args JSON', async () => {
  const seen = [];
  const load = fakeLoad({ project: { run: async (ctx) => { seen.push(ctx); return { ok: true, status: 'ok', data: { via: 'desktop', changes: [] }, error: null, warnings: [] }; } } });
  const files = [{ path: 'docs/00-requirement.md', content: '-dash first' }, { path: 'design/constraints.json', content: { version: 1 } }];
  const w = await callTool('write_project_files', { files, requestId: '-r1', projectPath: '/p' }, { env: AUTH, load, cwd: '/tmp' });
  assert.equal(w.isError, false, JSON.stringify(w.structuredContent));
  const p = await callTool('patch_project_files', { patches: [{ path: 'src/main.ino', oldText: 'a', newText: 'b' }] }, { env: AUTH, load });
  const d = await callTool('delete_project_files', { paths: ['docs/old.md'] }, { env: AUTH, load });
  assert.equal(p.isError || d.isError, false);
  const parsed = seen.map((ctx) => parseArgs({ args: ctx.argv, allowPositionals: true, strict: true, options: { args: { type: 'string' }, 'request-id': { type: 'string' }, json: { type: 'boolean' } } }));
  assert.deepEqual(parsed.map((x) => x.positionals), [['write'], ['patch'], ['delete']]);
  assert.deepEqual(JSON.parse(parsed[0].values.args), { files });
  assert.equal(parsed[0].values['request-id'], '-r1');
  assert.ok(seen[0].cwd.endsWith('p'), 'projectPath becomes the command cwd');
  assert.deepEqual(JSON.parse(parsed[1].values.args), { patches: [{ path: 'src/main.ino', oldText: 'a', newText: 'b' }] });
  assert.deepEqual(JSON.parse(parsed[2].values.args), { paths: ['docs/old.md'] });
  // 形状错误在 MCP 层就拦下
  assert.equal((await callTool('write_project_files', { files: ['x'] }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('delete_project_files', { paths: [1] }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('write_project_files', { files: [], pin_assignment: [] }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  // 桌面合同没有 userRequest（用户点名的例外经 selection 里的 decision_ref 核对）：不是工具参数
  assert.equal((await callTool('write_project_files', { files, userRequest: '做一个台灯' }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('patch_project_files', { patches: [], userRequest: 'x' }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
});

test('sim_devices, sim_capabilities and tool_list map onto their CLI subcommands', async () => {
  const seen = {};
  const run = (name) => async (ctx) => { seen[name] = ctx.argv; return { ok: true, status: 'ok', data: {}, error: null, warnings: [] }; };
  const load = fakeLoad({ sim: { run: run('sim') }, tool: { run: run('tool') } });
  await callTool('sim_devices', {}, { env: AUTH, load });
  assert.deepEqual(seen.sim, ['devices', '--json']);
  await callTool('sim_capabilities', { board: 'esp32-s3' }, { env: AUTH, load });
  assert.deepEqual(seen.sim, ['capabilities', '--board=esp32-s3', '--json']);
  await callTool('tool_list', {}, { env: AUTH, load });
  assert.deepEqual(seen.tool, ['list', '--json']);
});

test('tool_run only runs tools the desktop marks bridgeRunnable; others are refused before tool.run', async () => {
  const calls = [];
  const tools = [
    { name: 'verify_iterx_project', bridgeRunnable: true },
    { name: 'write_project_files', bridgeRunnable: false, standalone: 'iterx project write --json' },
    { name: 'legacy_tool' },
  ];
  const load = fakeLoad({ tool: { run: async (ctx) => {
    calls.push(ctx.argv);
    if (ctx.argv[0] === 'list') return { ok: true, status: 'ok', data: { tools }, error: null, warnings: [] };
    return { ok: true, status: 'ok', data: { name: ctx.argv.at(-1), result: { ok: true } }, error: null, warnings: [] };
  } } });
  const ran = await callTool('tool_run', { name: 'verify_iterx_project', args: { target: 'simulation' }, timeout: '20m' }, { env: AUTH, load });
  assert.equal(ran.isError, false, JSON.stringify(ran.structuredContent));
  assert.deepEqual(calls.at(-1), ['run', '--args={"target":"simulation"}', '--timeout=20m', '--json', '--', 'verify_iterx_project']);
  for (const [name, fix] of [['write_project_files', /iterx project write/], ['legacy_tool', /desktop AI chat/]]) {
    calls.length = 0;
    const r = await callTool('tool_run', { name }, { env: AUTH, load });
    assert.equal(r.structuredContent.error.code, 'TOOL_ROUTE_UNAVAILABLE', name);
    assert.match(r.structuredContent.error.fix, fix);
    assert.deepEqual(calls.map((a) => a[0]), ['list'], `${name}: tool.run must not be called`);
  }
  assert.equal((await callTool('tool_run', { name: 'nope' }, { env: AUTH, load })).structuredContent.error.code, 'UNKNOWN_TOOL');
});

test('flash, monitor and publish stay CLI-only (no MCP tool runs them)', () => {
  const commands = new Set(TOOLS.map((t) => t.command).filter(Boolean));
  for (const c of ['flash', 'monitor', 'publish']) assert.equal(commands.has(c), false, c);
});

test('search_parts (--kind/--full), remove_part, and disconnect_pins project safely onto CLI argv', async () => {
  const seen = [];
  const run = (cmd) => async (ctx) => { seen.push({ cmd, argv: ctx.argv }); return { ok: true, status: 'ok', data: {}, error: null, warnings: [] }; };
  const load = fakeLoad({ parts: { run: run('parts') }, netlist: { run: run('netlist') } });

  const s = await callTool('search_parts', { query: '-5V sensor', board: 'esp32', kind: 'sensor', limit: 25, full: true }, { env: AUTH, load });
  assert.equal(s.isError, false, JSON.stringify(s.structuredContent));
  assert.deepEqual(seen.at(-1), { cmd: 'parts', argv: ['search', '--board=esp32', '--kind=sensor', '--limit=25', '--full', '--json', '--', '-5V sensor'] });

  const rem = await callTool('remove_part', { ref: '-S1', projectPath: '/tmp/p' }, { env: AUTH, load });
  assert.equal(rem.isError, false, JSON.stringify(rem.structuredContent));
  assert.deepEqual(seen.at(-1), { cmd: 'parts', argv: ['remove', '--json', '--', '-S1'] });

  const disc = await callTool('disconnect_pins', { pins: ['U1.GP4', '-D1.SDA'] }, { env: AUTH, load });
  assert.equal(disc.isError, false, JSON.stringify(disc.structuredContent));
  assert.deepEqual(seen.at(-1), { cmd: 'netlist', argv: ['disconnect', '--json', '--', 'U1.GP4', '-D1.SDA'] });

  assert.equal((await callTool('remove_part', {}, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('disconnect_pins', { pins: [] }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('search_parts', { query: 'led', full: 'yes' }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
});

test('verify_project (--trial/--test-ids), sim_preview_tests, and sim_facts project onto CLI subcommands', async () => {
  const seen = [];
  const run = (cmd) => async (ctx) => { seen.push({ cmd, argv: ctx.argv }); return { ok: true, status: 'ok', data: {}, error: null, warnings: [] }; };
  const load = fakeLoad({ verify: { run: run('verify') }, sim: { run: run('sim') } });

  const v1 = await callTool('verify_project', { target: 'simulation', trial: true, test_ids: ['t1', 't2'], timeout: '10m' }, { env: AUTH, load });
  assert.equal(v1.isError, false, JSON.stringify(v1.structuredContent));
  assert.deepEqual(seen.at(-1), { cmd: 'verify', argv: ['--trial', '--test-ids=t1,t2', '--timeout=10m', '--json', '--', 'simulation'] });

  const v2 = await callTool('verify_project', { target: 'firmware' }, { env: AUTH, load });
  assert.equal(v2.isError, false);
  assert.deepEqual(seen.at(-1), { cmd: 'verify', argv: ['--json', '--', 'firmware'] });

  const vTool = TOOLS.find((t) => t.name === 'verify_project');
  assert.match(vTool.description, /project:trial-simulation/);
  assert.match(vTool.description, /non-receipt/i);
  assert.equal((await callTool('verify_project', { target: 'simulation', trial: true, test_ids: [] }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');

  const draft = { version: 1, tests: [{ id: 't1', steps: [] }] };
  const pv = await callTool('sim_preview_tests', { simulationTests: draft, constraintsVersion: 'missing' }, { env: AUTH, load });
  assert.equal(pv.isError, false, JSON.stringify(pv.structuredContent));
  const parsedPv = parseArgs({
    args: seen.at(-1).argv,
    allowPositionals: true,
    strict: true,
    options: { args: { type: 'string' }, 'constraints-version': { type: 'string' }, json: { type: 'boolean' } },
  });
  assert.deepEqual(parsedPv.positionals, ['preview-tests']);
  assert.deepEqual(JSON.parse(parsedPv.values.args), { simulationTests: draft });
  assert.equal(parsedPv.values['constraints-version'], 'missing');

  const facts = await callTool('sim_facts', { projectPath: '/tmp/p' }, { env: AUTH, load });
  assert.equal(facts.isError, false);
  assert.deepEqual(seen.at(-1), { cmd: 'sim', argv: ['facts', '--json'] });

  assert.equal((await callTool('sim_preview_tests', {}, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
});

test('generate_board matches board.mjs flags, validates numeric bounds, and drops stale FIRMWARE_REVALIDATION_REQUIRED', async () => {
  const seen = [];
  const load = fakeLoad({ board: { run: async (ctx) => { seen.push(ctx.argv); return { ok: true, status: 'ok', data: {}, error: null, warnings: [] }; } } });
  const tool = TOOLS.find((t) => t.name === 'generate_board');
  assert.doesNotMatch(tool.description, /FIRMWARE_REVALIDATION_REQUIRED/);
  assert.match(tool.description, /FIRMWARE_EVIDENCE/);

  const r1 = await callTool('generate_board', { mode: 'prototype', prototypePlacement: 'adjust', outlineScale: 1.2 }, { env: AUTH, load });
  assert.equal(r1.isError, false, JSON.stringify(r1.structuredContent));
  assert.deepEqual(seen.at(-1), ['generate', '--mode=prototype', '--prototype-placement=adjust', '--outline-scale=1.2', '--json']);

  const r2 = await callTool('generate_board', { mode: 'plan', planningPlacement: 'adjust', outlineScales: [1.05, 1.15] }, { env: AUTH, load });
  assert.equal(r2.isError, false, JSON.stringify(r2.structuredContent));
  assert.deepEqual(seen.at(-1), ['generate', '--mode=plan', '--planning-placement=adjust', '--outline-scales=[1.05,1.15]', '--json']);

  const r3 = await callTool('generate_board', { mode: 'layout', layoutPlacement: 'adjust', resumeManufacturing: true }, { env: AUTH, load });
  assert.equal(r3.isError, false);
  assert.deepEqual(seen.at(-1), ['generate', '--mode=layout', '--layout-placement=adjust', '--resume-manufacturing=true', '--json']);

  assert.equal((await callTool('generate_board', { outlineScale: '1.2' }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('generate_board', { outlineScales: [5] }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
});

test('3D assembly and standard parts MCP tools map cleanly to `iterx assembly` subcommands', async () => {
  const seen = [];
  const load = fakeLoad({ assembly: { run: async (ctx) => { seen.push(ctx.argv); return { ok: true, status: 'ok', data: {}, error: null, warnings: [] }; } } });

  const { STANDARD_CATEGORIES } = await import('../src/commands/assembly.mjs');
  const spSchema = listTools().find((t) => t.name === 'search_standard_parts').inputSchema;
  assert.equal(STANDARD_CATEGORIES.length, 15);
  assert.deepEqual(spSchema.properties.category.enum, [...STANDARD_CATEGORIES]);

  for (const [toolName, sub] of [
    ['assembly_prepare', 'prepare'],
    ['assembly_read', 'read'],
    ['assembly_inspect', 'inspect'],
    ['assembly_simulate', 'simulate'],
    ['assembly_undo', 'undo'],
    ['assembly_candidates', 'candidates'],
    ['assembly_installation_choices', 'installation-choices'],
  ]) {
    const r = await callTool(toolName, { projectPath: '/tmp/p' }, { env: AUTH, load });
    assert.equal(r.isError, false, `${toolName}: ${JSON.stringify(r.structuredContent)}`);
    assert.deepEqual(seen.at(-1), [sub, '--json']);
  }

  const prevCand = await callTool('assembly_preview_candidate', { candidateId: '-slim-box' }, { env: AUTH, load });
  assert.equal(prevCand.isError, false, JSON.stringify(prevCand.structuredContent));
  assert.deepEqual(seen.at(-1), ['preview-candidate', '--candidate-id=-slim-box', '--json']);

  const inspInst = await callTool('assembly_inspect_installation', { expectedVersion: 'v2', choiceIds: ['ch-1', 'ch-2'] }, { env: AUTH, load });
  assert.equal(inspInst.isError, false, JSON.stringify(inspInst.structuredContent));
  assert.deepEqual(seen.at(-1), ['inspect-installation', '--expected-version=v2', '--choice-ids=ch-1,ch-2', '--json']);

  const gen = await callTool('assembly_generate', {
    design: { schemaVersion: 3, title: 'Box' },
    contextHandle: 'ctx_123',
    expectedVersion: 'null',
    preview: true,
    prepareSource: true,
  }, { env: AUTH, load });
  assert.equal(gen.isError, false, JSON.stringify(gen.structuredContent));
  const genParsed = parseArgs({
    args: seen.at(-1),
    allowPositionals: true,
    strict: true,
    options: { args: { type: 'string' }, preview: { type: 'boolean' }, 'prepare-source': { type: 'boolean' }, json: { type: 'boolean' } },
  });
  assert.deepEqual(genParsed.positionals, ['generate']);
  assert.equal(genParsed.values.preview, true);
  assert.equal(genParsed.values['prepare-source'], true);
  assert.deepEqual(JSON.parse(genParsed.values.args), { design: { schemaVersion: 3, title: 'Box' }, contextHandle: 'ctx_123', expectedVersion: null });

  const spSearch = await callTool('search_standard_parts', { query: 'M3', category: 'screw', shape: 'socket-head-screw', includeUnplaceable: true, limit: 20 }, { env: AUTH, load });
  assert.equal(spSearch.isError, false, JSON.stringify(spSearch.structuredContent));
  assert.deepEqual(seen.at(-1), ['standard-parts', '--query=M3', '--category=screw', '--shape=socket-head-screw', '--include-unplaceable', '--limit=20', '--json']);

  const spGet = await callTool('search_standard_parts', { id: 'iso-4762' }, { env: AUTH, load });
  assert.equal(spGet.isError, false, JSON.stringify(spGet.structuredContent));
  assert.deepEqual(seen.at(-1), ['standard-parts', '--id=iso-4762', '--json']);

  const spActuator = await callTool('search_standard_parts', { category: 'actuator', query: 'servo' }, { env: AUTH, load });
  assert.equal(spActuator.isError, false, JSON.stringify(spActuator.structuredContent));
  assert.deepEqual(seen.at(-1), ['standard-parts', '--query=servo', '--category=actuator', '--json']);

  const motorReq = { family: 'dc-gearmotor-37gb', variant: 'encoder', voltageV: 12, loadTorqueNm: 0.03, requiredTorqueNm: 0.04, minRpm: 100, reference: 'chassis' };
  const spMotor = await callTool('search_standard_parts', { motorSelection: motorReq }, { env: AUTH, load });
  assert.equal(spMotor.isError, false, JSON.stringify(spMotor.structuredContent));
  assert.deepEqual(seen.at(-1), ['standard-parts', `--motor-selection=${JSON.stringify(motorReq)}`, '--json']);

  assert.equal((await callTool('assembly_preview_candidate', {}, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('assembly_inspect_installation', { choiceIds: [] }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('search_standard_parts', { category: 'bogus' }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('search_standard_parts', { limit: 0 }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
});

test('delivery_ai_verify MCP tool projects onto `iterx deliver ai-verify`, validates schema, and never exposes human confirm/reset', async () => {
  const seen = [];
  const load = fakeLoad({ deliver: { run: async (ctx) => { seen.push(ctx.argv); return { ok: true, status: 'ok', data: { verifiedBy: 'cli-ai' }, error: null, warnings: [] }; } } });

  const tool = TOOLS.find((t) => t.name === 'delivery_ai_verify');
  assert.ok(tool, 'delivery_ai_verify must be registered');
  assert.match(tool.description, /deliver confirm/);
  assert.match(tool.description, /passed.*failed|failed.*passed/i);
  assert.match(tool.description, /inspect/i);

  const evidences = [{ kind: 'image', ref: '选型/btn/photo.jpg', summary: 'verified 90-deg bent header on SKU photo' }];
  const pinOrientations = [{ ref: 'BTN1', actualPinStyle: 'rework-planned', note: 'swap before assembly' }];
  const r = await callTool('delivery_ai_verify', {
    projectPath: '/tmp/p',
    target: 'checklist:pin-orientation',
    verdict: 'passed',
    model: 'claude-sonnet-4-6',
    summary: 'inspected SKU photos for all pinned modules',
    evidences,
    fingerprint: 'fnv1a64:0123456789abcdef',
    concerns: ['BTN1 requires bent-pin rework'],
    pinOrientations,
    offline: true,
  }, { env: AUTH, load });
  assert.equal(r.isError, false, JSON.stringify(r.structuredContent));
  const parsed = parseArgs({
    args: seen.at(-1),
    allowPositionals: true,
    strict: true,
    options: {
      target: { type: 'string' },
      verdict: { type: 'string' },
      model: { type: 'string' },
      summary: { type: 'string' },
      'evidence-json': { type: 'string' },
      fingerprint: { type: 'string' },
      'concerns-json': { type: 'string' },
      'pins-json': { type: 'string' },
      offline: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  assert.deepEqual(parsed.positionals, ['ai-verify']);
  assert.equal(parsed.values.target, 'checklist:pin-orientation');
  assert.equal(parsed.values.verdict, 'passed');
  assert.equal(parsed.values.model, 'claude-sonnet-4-6');
  assert.deepEqual(JSON.parse(parsed.values['evidence-json']), evidences);
  assert.deepEqual(JSON.parse(parsed.values['pins-json']), pinOrientations);
  assert.deepEqual(JSON.parse(parsed.values['concerns-json']), ['BTN1 requires bent-pin rework']);
  assert.equal(parsed.values.offline, true);

  // 空证据 / 未知 target / 非法 verdict / 缺失必填字段在 MCP 层直接拦截
  assert.equal((await callTool('delivery_ai_verify', {
    target: 'web-geometry', verdict: 'passed', model: 'm', summary: 'long enough summary', evidences: [],
  }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('delivery_ai_verify', {
    target: 'bogus-target', verdict: 'passed', model: 'm', summary: 'long enough summary', evidences,
  }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('delivery_ai_verify', {
    target: 'web-geometry', verdict: 'maybe', model: 'm', summary: 'long enough summary', evidences,
  }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
  assert.equal((await callTool('delivery_ai_verify', {
    target: 'web-geometry', verdict: 'passed', evidences,
  }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
});

test('delivery_ai_prepare MCP tool projects onto `iterx deliver ai-prepare` for single target and --all', async () => {
  const seen = [];
  const load = fakeLoad({ deliver: { run: async (ctx) => { seen.push(ctx.argv); return { ok: true, status: 'ok', data: { canVerify: true }, error: null, warnings: [] }; } } });

  const r1 = await callTool('delivery_ai_prepare', {
    projectPath: '/tmp/p',
    target: 'checklist:pin-orientation',
    offline: true,
  }, { env: AUTH, load });
  assert.equal(r1.isError, false, JSON.stringify(r1.structuredContent));
  assert.deepEqual(seen.at(-1), ['ai-prepare', '--target=checklist:pin-orientation', '--offline', '--json']);

  const r2 = await callTool('delivery_ai_prepare', {
    projectPath: '/tmp/p',
    all: true,
  }, { env: AUTH, load });
  assert.equal(r2.isError, false, JSON.stringify(r2.structuredContent));
  assert.deepEqual(seen.at(-1), ['ai-prepare', '--all', '--json']);

  assert.equal((await callTool('delivery_ai_prepare', { target: 'bogus' }, { env: AUTH, load })).structuredContent.error.code, 'INVALID_ARGUMENTS');
});

test('render_verification_visuals & verify_project(target="all") project onto CLI flags correctly', async () => {
  const seenRender = [];
  const seenVerify = [];
  const load = fakeLoad({
    render: { run: async (ctx) => { seenRender.push(ctx.argv); return { ok: true, status: 'ok', data: { files: [] }, error: null, warnings: [] }; } },
    verify: { run: async (ctx) => { seenVerify.push(ctx.argv); return { ok: true, status: 'ok', data: { target: 'all', passed: true, stages: [], blockers: [] }, error: null, warnings: [] }; } },
  });

  const r1 = await callTool('render_verification_visuals', {
    projectPath: '/tmp/p',
    views: ['pcb-top', 'pcb-drill'],
    outDir: 'exports/verify',
  }, { env: AUTH, load });
  assert.equal(r1.isError, false, JSON.stringify(r1.structuredContent));
  assert.deepEqual(seenRender.at(-1), ['--view=pcb-top,pcb-drill', '--out-dir=exports/verify', '--json']);

  const r2 = await callTool('verify_project', {
    projectPath: '/tmp/p',
    target: 'all',
    renderVisuals: false,
    timeout: '5m',
  }, { env: AUTH, load });
  assert.equal(r2.isError, false, JSON.stringify(r2.structuredContent));
  assert.deepEqual(seenVerify.at(-1), ['--render-visuals=false', '--timeout=5m', '--json', '--', 'all']);
});

test('TOOLS registry has unique names and exact expected count (56)', () => {
  const names = TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, 'duplicate MCP tool names');
  assert.equal(TOOLS.length, 56);
  assert.ok(names.includes('render_verification_visuals'), 'render_verification_visuals MCP tool must be registered');
  assert.ok(names.includes('delivery_check'), 'delivery_check MCP tool must be registered');
  assert.ok(names.includes('delivery_ai_prepare'), 'delivery_ai_prepare MCP tool must be registered');
  assert.ok(names.includes('delivery_ai_verify'), 'delivery_ai_verify MCP tool must be registered');
  assert.ok(!names.includes('delivery_confirm'), 'delivery_confirm must remain user-only CLI/UI');
  assert.ok(!names.includes('delivery_reset'), 'delivery_reset must remain CLI/UI only');
});
