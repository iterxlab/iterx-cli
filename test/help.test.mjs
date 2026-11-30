/** test/help：帮助完整性（每个命令都有分组、示例）、help 命令行为、输错提示、MCP 工具官方参考，以及错误码排查文档覆盖。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { main } from '../src/cli.mjs';
import { registry } from '../src/commands/index.mjs';
import { GROUPS, COMMAND_HELP, suggest } from '../src/core/help.mjs';
import { TOOLS, callTool } from '../src/mcp/tools.mjs';
import { gateEnv, loggedIn } from './helpers/auth.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');

async function run(argv, env = {}) {
  let out = ''; let err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main(argv, io, gateEnv(argv, { ...process.env, ITERX_NO_BRIDGE: '1', ...env }));
  let json = null; try { json = JSON.parse(out); } catch { /* text */ }
  return { code, out, err, env: json };
}

test('every registered command has help: exactly one group, examples, and nothing stale', () => {
  const names = Object.keys(registry);
  for (const n of names) {
    const groups = GROUPS.filter((g) => g.commands.includes(n));
    assert.equal(groups.length, 1, `${n} must be in exactly one help group`);
    assert.ok(COMMAND_HELP[n]?.examples?.length, `${n} needs at least one example`);
    for (const r of COMMAND_HELP[n].related ?? []) assert.ok(registry[r], `${n}: related ${r} is not a command`);
  }
  for (const n of Object.keys(COMMAND_HELP)) assert.ok(registry[n], `help entry for unknown command ${n}`);
  for (const g of GROUPS) for (const n of g.commands) assert.ok(registry[n], `group ${g.id} lists unknown command ${n}`);
});

test('iterx help: grouped overview, exit codes and env; --json carries the same data', async () => {
  const t = await run(['help']);
  assert.equal(t.code, 0);
  for (const g of GROUPS) assert.match(t.out, new RegExp(`${g.title.replace(/[()']/g, '.')}:`));
  assert.match(t.out, /Exit codes:/);
  assert.match(t.out, /ITERX_API_BASE/);
  const j = await run(['help', '--json']);
  assert.equal(j.code, 0);
  assert.ok(j.env.data.groups.length >= GROUPS.length);
  assert.deepEqual(j.env.data.commands.map((c) => c.name).sort(), Object.keys(registry).sort());
  assert.equal(j.env.data.exitCodes.length, 5);
});

test('iterx help <cmd> ≡ iterx <cmd> --help: usage, options, examples', async () => {
  const a = await run(['help', 'sim']);
  const b = await run(['sim', '--help']);
  assert.equal(a.code, 0);
  assert.equal(a.out, b.out);
  assert.match(a.out, /Usage:\n {2}iterx sim run/);
  assert.match(a.out, /Examples:\n {2}\$ iterx sim run/);
  const j = await run(['help', 'parts', '--json']);
  assert.ok(j.env.data.options.some((o) => o.flag.startsWith('--facts')));
  assert.ok(j.env.data.examples.every((e) => typeof e.command === 'string' && e.description));
  assert.equal(j.env.data.group, 'design');
});

test('unknown command suggests the closest one', async () => {
  const r = await run(['biuld', '--json']);
  assert.equal(r.code, 2);
  assert.equal(r.env.error.code, 'UNKNOWN_COMMAND');
  assert.deepEqual(r.env.details ?? r.env.error.details, { suggestions: ['build'] });
  assert.equal(r.env.error.fix, 'iterx help build');
  const h = await run(['help', 'simm', '--json']);
  assert.equal(h.env.error.code, 'UNKNOWN_COMMAND');
  assert.deepEqual(suggest('zzzzzz', Object.keys(registry)), []);
});

test('no command (human mode) prints the overview to stderr and still exits 2', async () => {
  const r = await run([]);
  assert.equal(r.code, 2);
  assert.match(r.err, /Quick start:/);
});

test('MCP get_help returns the overview and per-command help', async () => {
  const all = await callTool('get_help', {});
  assert.equal(all.isError, false);
  assert.ok(all.structuredContent.data.groups.length);
  const one = await callTool('get_help', { command: 'flash' });
  assert.match(one.structuredContent.data.usage, /iterx flash/);
  const bad = await callTool('get_help', { command: 'flsh' });
  assert.equal(bad.isError, true);
  assert.match(bad.structuredContent.error.fix, /flash/);
});

test('MCP create_project → project_status; logged out every non-public tool is LOGIN_REQUIRED', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterx-help-test-'));
  const out = { ...process.env, ITERX_HOME: path.join(dir, 'home-out'), ITERX_NO_BRIDGE: '1', ITERX_TOKEN: '' };
  const env = loggedIn({ ...process.env, ITERX_HOME: path.join(dir, 'home'), ITERX_NO_BRIDGE: '1', ITERX_TOKEN: '' });
  try {
    const denied = await callTool('create_project', { dir: 'demo', board: 'uno' }, { cwd: dir, env: out });
    assert.equal(denied.structuredContent.error.code, 'LOGIN_REQUIRED');
    assert.match(denied.structuredContent.error.fix, /iterx login/);
    assert.equal(existsSync(path.join(dir, 'demo')), false);
    assert.equal((await callTool('get_help', {}, { env: out })).isError, false);
    const c = await callTool('create_project', { dir: 'demo', board: 'uno' }, { cwd: dir, env });
    assert.equal(c.isError, false, JSON.stringify(c.structuredContent));
    const projectDir = path.join(dir, 'demo');
    for (const ref of ['recipes', 'troubleshooting']) {
      assert.ok(existsSync(path.join(projectDir, '.claude/skills/iterx-hardware/references', `${ref}.md`)), `${ref}.md not scaffolded`);
    }
    const s = await callTool('project_status', { projectPath: projectDir }, { cwd: dir, env });
    assert.equal(s.isError, false, JSON.stringify(s.structuredContent));
    assert.equal(s.structuredContent.data.board.boardId, 'arduino-uno');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('command reference lists every MCP tool', () => {
  const doc = read('skills/iterx-hardware/references/commands.md');
  for (const t of TOOLS) assert.ok(doc.includes(`\`${t.name}\``), `command reference missing MCP tool ${t.name}`);
});

test('troubleshooting.md covers every error/warning code raised in src/', () => {
  const doc = read('skills/iterx-hardware/references/troubleshooting.md');
  const files = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = path.join(d, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.mjs')) files.push(p); } };
  walk(path.join(root, 'src'));
  const codes = new Set();
  for (const f of files) {
    const s = readFileSync(f, 'utf8');
    for (const m of s.matchAll(/(?:fail|PartsError)\('([A-Z][A-Z0-9_]{3,})'|code: '([A-Z][A-Z0-9_]{3,})'/g)) codes.add(m[1] ?? m[2]);
  }
  for (const code of ['USAGE', 'LOGIN_REQUIRED', 'RECEIPT_STALE']) {
    assert.ok(codes.has(code), `source scan missed the critical ${code} path`);
  }
  const missing = [...codes].filter((c) => !doc.includes(`\`${c}\``));
  assert.deepEqual(missing, [], `add these codes to troubleshooting.md: ${missing.join(', ')}`);
});
