/**
 * [INPUT]: 依赖 src/cli.mjs、src/project/rules.mjs、src/mcp/tools.mjs、src/commands/harness.mjs 与 test/helpers/auth.mjs。
 * [OUTPUT]: 验证 `iterx rules acceptance --json`、MCP `get_rules` 枚举与 `RULE_TOPICS` 逐项一致、
 *           `harnessFiles` 随包打包 `references/hardware-acceptance-sop.md`、以及未知 topic 报错提示包含 `acceptance`。
 * [POS]: test 中 `iterx rules` 与第一性原理硬件验收 SOP（`acceptance`）主题的离线回归套件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../src/cli.mjs';
import { RULE_TOPICS, readRule } from '../src/project/rules.mjs';
import { TOOLS, callTool, validateArgs } from '../src/mcp/tools.mjs';
import { harnessFiles } from '../src/commands/harness.mjs';
import { gateEnv, loggedIn } from './helpers/auth.mjs';

async function runCli(argv) {
  let out = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
  const env = gateEnv(argv, { ...process.env, ITERX_NO_BRIDGE: '1', ITERX_AUTO_FEEDBACK: '0' });
  const code = await main(argv, io, env);
  return { code, out, json: JSON.parse(out) };
}

test('iterx rules acceptance --json returns the bundled first-principles hardware acceptance SOP', async () => {
  assert.ok(RULE_TOPICS.includes('acceptance'), 'RULE_TOPICS must include acceptance');
  const rawSop = await readRule('acceptance');
  assert.match(rawSop, /S0/);
  assert.match(rawSop, /S6/);
  assert.match(rawSop, /AI_SYNTHETIC_PART_IMAGE_FORBIDDEN/);
  assert.match(rawSop, /printRotationDeg/);
  assert.match(rawSop, /iterx render --view all-verify --format png/);
  assert.match(rawSop, /iterx deliver ai-prepare --all/);
  assert.match(rawSop, /iterx publish .*--dry-run/);

  const res = await runCli(['rules', 'acceptance', '--json']);
  assert.equal(res.code, 0);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.data.topic, 'acceptance');
  assert.ok(res.json.data.topics.includes('acceptance'));
  assert.equal(res.json.data.content, rawSop);
});

test('MCP get_rules topic enum stays strictly synchronized with RULE_TOPICS and dispatches acceptance', async () => {
  const getRules = TOOLS.find((t) => t.name === 'get_rules');
  assert.ok(getRules, 'MCP get_rules tool must exist');
  assert.deepEqual(
    getRules.inputSchema.properties.topic.enum,
    [...RULE_TOPICS],
    'MCP get_rules topic enum must match RULE_TOPICS',
  );
  assert.deepEqual(getRules.toArgv({ topic: 'acceptance' }), ['--', 'acceptance']);
  assert.equal(validateArgs(getRules.inputSchema, { topic: 'acceptance' }), null);

  const env = loggedIn({ ...process.env, ITERX_NO_BRIDGE: '1', ITERX_AUTO_FEEDBACK: '0' });
  const mcpRes = await callTool('get_rules', { topic: 'acceptance' }, { env });
  assert.equal(mcpRes.isError, false);
  const envelope = mcpRes.structuredContent;
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.topic, 'acceptance');
  assert.match(envelope.data.content, /AI_SYNTHETIC_PART_IMAGE_FORBIDDEN/);
});

test('unknown rules topic fails with USAGE exit 2 and lists acceptance in fix/details', async () => {
  const res = await runCli(['rules', 'nonexistent-topic', '--json']);
  assert.equal(res.code, 2);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error.code, 'RULE_TOPIC_INVALID');
  assert.match(res.json.error.fix, /\bacceptance\b/);
  assert.ok(res.json.error.details.topics.includes('acceptance'));
});

test('harnessFiles bundles references/hardware-acceptance-sop.md into agent skill directory', () => {
  const files = harnessFiles(['codex'], {
    name: 'demo',
    boardId: 'arduino-uno',
    boardName: 'Arduino UNO',
    fqbn: 'arduino:avr:uno',
  });
  const sopKey = Object.keys(files).find((k) => k.endsWith('/references/hardware-acceptance-sop.md'));
  assert.ok(sopKey, 'harnessFiles must bundle references/hardware-acceptance-sop.md');
  assert.match(files[sopKey], /AI_SYNTHETIC_PART_IMAGE_FORBIDDEN/);
});
