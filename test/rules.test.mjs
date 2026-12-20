/**
 * [INPUT]: 依赖 src/cli.mjs、src/project/rules.mjs、src/project/delivery-cli-helpers.mjs、src/mcp/tools.mjs、src/commands/harness.mjs 与 test/helpers/auth.mjs。
 * [OUTPUT]: 验证 `iterx rules acceptance --json`、MCP `get_rules` 枚举与 `RULE_TOPICS` 逐项一致、
 *           `harnessFiles` 随包打包 `references/hardware-acceptance-sop.md`、未知 topic 报错提示包含 `acceptance`，
 *           以及 SOP 文档内无头审图与交付命令流水线的参数语法真实可执行守卫（禁止 `--pins-file` / `--view all-verify --out` / 缺 `--model` / 4 段 `--evidence`）。
 * [POS]: test 中 `iterx rules` 与第一性原理硬件验收 SOP（`acceptance`）主题的离线回归套件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../src/cli.mjs';
import { RULE_TOPICS, readRule } from '../src/project/rules.mjs';
import { parseEvidencesFlags, parsePinFlags } from '../src/project/delivery-cli-helpers.mjs';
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
  // SOP v2: Batch 1–4 十一目标 + CLI-080 + CLI-089 第一性原理硬门禁覆盖守卫
  assert.match(rawSop, /SOP v2/);
  assert.match(rawSop, /ESP8266_NODEMCU_D_PIN_TO_GPIO/);
  assert.match(rawSop, /GPIO16/);
  assert.match(rawSop, /A6.*A7/);
  assert.match(rawSop, /UART_SAME_DIRECTION_CONFLICT/);
  assert.match(rawSop, /MISSING_COMMON_GROUND/);
  assert.match(rawSop, /SPI_SHARED_CHIP_SELECT_CONFLICT/);
  assert.match(rawSop, /SIM_I2C_ADDRESS_CONFLICT/);
  assert.match(rawSop, /MCU_LOGIC_VOLTAGE_MISMATCH/);
  assert.match(rawSop, /REQUIREMENT_PLACEHOLDER_ONLY/);
  assert.match(rawSop, /REQUIREMENT_SELF_CONTRADICTION/);
  assert.match(rawSop, /SELECTION_CATALOG_PART_UNRESOLVED/);
  assert.doesNotMatch(rawSop, /\bSELECTION_CATALOG_UNRESOLVED\b/);
  assert.match(rawSop, /SELECTION_NO_CONTROLLER/);
  assert.match(rawSop, /COST_SKU_UNRESOLVED/);
  assert.match(rawSop, /requirements -> selection -> connection -> project -> firmware -> pin-consistency -> simulation -> board\(若有\) -> assembly\(若有\) -> procurement -> render all-verify -> deliver check/);
  assert.match(rawSop, /iterx verify selection --json/);
  assert.match(rawSop, /iterx verify procurement --json/);
  assert.match(rawSop, /esp_camera\.h/);
  assert.match(rawSop, /joinStructureFiles/);
  assert.match(rawSop, /STRUCTURAL_NO_ENCLOSURE_JOINTS/);
  assert.match(rawSop, /iterx render --view all-verify --format png --out-dir exports\/verify/);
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

test('hardware-acceptance-sop CLI command examples match real CLI parsers and never hit EXIT 2 USAGE', async () => {
  const rawSop = await readRule('acceptance');

  // 1) 静态语法守卫：杜绝外部 Agent 照抄即报 USAGE 的历史错误写法
  assert.match(rawSop, /iterx render --view all-verify --format png --out-dir exports\/verify --json/);
  assert.doesNotMatch(rawSop, /--view\s+all-verify[^\n]*--out\s/);
  assert.doesNotMatch(rawSop, /--pins-file\b/);
  assert.doesNotMatch(rawSop, /--evidence\s+"image:[^"]*:[^"]*:[^"]*"/);
  assert.match(rawSop, /iterx deliver ai-verify[\s\S]*--model\s+<model-id>/);
  assert.match(rawSop, /--evidence-json\s+'\[/);
  assert.match(rawSop, /--pins-json\s+'\[/);

  // 2) 动态解析守卫：把 SOP 示例里的 --evidence-json / --pins-json / 快捷写法交给真实 parser 验证
  const sampleSha = 'a'.repeat(64);
  const fillPlaceholders = (s) =>
    s
      .replaceAll('<real-sku-photo-rel-path>', 'docs/photo.png')
      .replaceAll('<64-hex-sha256>', sampleSha)
      .replaceAll('<事实摘要>', 'real sku silkscreen checked')
      .replaceAll('<REF>', 'OLED1');

  const evJsonMatch = /--evidence-json\s+'([^']+)'/u.exec(rawSop);
  assert.ok(evJsonMatch, 'SOP must contain a single-quoted --evidence-json example');
  const parsedEvJson = parseEvidencesFlags(fillPlaceholders(evJsonMatch[1]), undefined);
  assert.equal(parsedEvJson.ok, true, `SOP --evidence-json failed parse: ${parsedEvJson.message ?? ''}`);

  const pinsJsonMatch = /--pins-json\s+'([^']+)'/u.exec(rawSop);
  assert.ok(pinsJsonMatch, 'SOP must contain a single-quoted --pins-json example');
  const parsedPinsJson = parsePinFlags(undefined, fillPlaceholders(pinsJsonMatch[1]));
  assert.equal(parsedPinsJson.ok, true, `SOP --pins-json failed parse: ${parsedPinsJson.message ?? ''}`);

  const evShortMatch = /--evidence\s+"([^"]+)"/u.exec(rawSop);
  assert.ok(evShortMatch, 'SOP must contain a 3-segment --evidence shorthand note');
  const parsedEvShort = parseEvidencesFlags(undefined, [fillPlaceholders(evShortMatch[1])]);
  assert.equal(parsedEvShort.ok, true, `SOP --evidence shorthand failed parse: ${parsedEvShort.message ?? ''}`);

  // 3) 真实 CLI main() 端到端参数校验：确保 render all-verify 与 deliver ai-verify 均不触发 EXIT 2 USAGE
  const tmpProj = mkdtempSync(join(tmpdir(), 'iterx-sop-cmd-check-'));
  try {
    writeFileSync(
      join(tmpProj, 'iterx.json'),
      JSON.stringify({ id: 'sop-check', name: 'SOP Check', version: '0.1.0' }),
      'utf8',
    );
    const renderRes = await runCli([
      'render',
      '--view',
      'all-verify',
      '--format',
      'png',
      '--out-dir',
      'exports/verify',
      '--project',
      tmpProj,
      '--json',
    ]);
    assert.notEqual(renderRes.code, 2, `SOP render example hit USAGE: ${renderRes.out}`);

    const verifyRes = await runCli([
      'deliver',
      'ai-verify',
      '--target',
      'checklist:pin-orientation',
      '--fingerprint',
      'fnv1a64:0000000000000000',
      '--verdict',
      'passed',
      '--model',
      'self-test-model',
      '--summary',
      'SOP CLI parameter check',
      '--evidence-json',
      fillPlaceholders(evJsonMatch[1]),
      '--pins-json',
      fillPlaceholders(pinsJsonMatch[1]),
      '--offline',
      '--project',
      tmpProj,
      '--json',
    ]);
    assert.notEqual(verifyRes.code, 2, `SOP deliver ai-verify example hit USAGE: ${verifyRes.out}`);
    assert.equal(verifyRes.json.error?.code, 'AI_EVIDENCE_FILE_NOT_FOUND');
  } finally {
    rmSync(tmpProj, { recursive: true, force: true });
  }
});
