/**
 * [INPUT]: 依赖 src/cli.mjs 的 main、commands/index 的注册表、core/usage 的 usageFor。
 * [OUTPUT]: 无导出；表驱动回归：每个命令/子命令的 USAGE 错误，error.fix 必须指向被调用的那个子命令。
 * [POS]: test 中 USAGE 提示的总闸（CLI-048 parts 子命令都提示 search、CLI-050 全局 --version 劫持、`iterx <command> --help` 占位符）；
 *        新增命令或子命令自动进表，不需要逐点补测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.mjs';
import { registry, loadCommand, COMMAND_META } from '../src/commands/index.mjs';
import { DELIVERY_CHECKLIST_ITEM_IDS as MCP_DELIVERY_IDS } from '../src/mcp/delivery-tools.mjs';
import { CATALOG_V5_PROJECTION_REV as META_PROJECTION_REV } from '../src/parts/cache-meta.mjs';
import { PROJECT_LOAD_CONSTANTS } from '../src/project/load.mjs';
import { BOARD_META } from '../src/core/boards-meta.mjs';
import { BOARDS, FIRMWARE_BOARDS } from '../src/core/boards.mjs';
import { CODEX_FALLBACK_RULES_FAST } from '../src/commands/harness.mjs';
import { ITERB_REQUIRED_FEATURES_FAST } from '../src/toolchain/iterb-meta.mjs';
import { trySelectionConnectionSourceDigestFast } from '../src/project/selection-digest-fast.mjs';
import {
  DELIVERY_CHECKLIST_ITEM_IDS as CORE_DELIVERY_IDS,
  CATALOG_V5_PROJECTION_REV as CORE_PROJECTION_REV,
  ITERB_REQUIRED_FEATURES as CORE_ITERB_REQUIRED_FEATURES,
  CODEX_SHELL_FALLBACK_RULES,
  CODEX_SHELL_FALLBACK_RULES_FILE,
  selectionConnectionSourceDigest,
  DESIGN_CONSTRAINTS_PATH,
  PROJECT_FILE_LOCK_PATH,
  PROJECT_FILE_LOCK_POLL_MS,
  PROJECT_FILE_LOCK_STALE_MS,
  PROJECT_FILE_LOCK_WAIT_MS,
} from '../src/generated/cli-core.generated.js';
import { usageFor, declaredSubcommands } from '../src/core/usage.mjs';
import { gateEnv } from './helpers/auth.mjs';

// 宽松解析的命令会放过未知 flag 并真正执行：这些有副作用（登录、起服务、开浏览器、装运行时、发反馈），不拿它们做未知 flag 探针。
const SIDE_EFFECTS = new Set(['login', 'mcp', 'open', 'preview', 'runtime install', 'runtime stop', 'feedback flush', 'sync', 'setup', 'create', 'init']);

async function run(argv) {
  let out = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
  const env = gateEnv(argv, { ...process.env, ITERX_NO_BRIDGE: '1', ITERX_AUTO_FEEDBACK: '0' });
  let code;
  try { code = await main(argv, io, env); } catch (e) { return { code: null, json: null, out, crash: e.message }; }
  let json = null; try { json = JSON.parse(out); } catch { /* text */ }
  return { code, json, out };
}

/** 表：[命令, 子命令|null]，来自注册表与各命令声明的 subcommands，没有手写名单。 */
async function table() {
  const rows = [];
  for (const name of Object.keys(registry)) {
    const { command } = await loadCommand(name);
    const subs = command.subcommands?.length ? command.subcommands : [null];
    for (const sub of subs) rows.push({ name, sub, command });
  }
  return rows;
}

/** fix 必须点名被调用的命令（有子命令则点名该子命令，`work show|edit|…` 这类并列写法也算）。违例收集到 bad，整张表跑完一次报全。 */
function check(bad, { name, sub, command }, fix, label, strict = true) {
  const re = sub ? new RegExp(`iterx ${name}\\s+(?:[\\w-]+\\|)*${sub}\\b`) : new RegExp(`iterx ${name}\\b`);
  if (typeof fix !== 'string') bad.push(`${label}: USAGE error has no fix`);
  else if (/<command>/.test(fix)) bad.push(`${label}: placeholder hint "${fix}"`);
  else if (strict && sub && fix.split('\n').some((l) => l.startsWith(`iterx ${name} `) && !re.test(l))) bad.push(`${label}: fix mixes in a sibling subcommand's usage line: ${fix.slice(0, 160)}`);
  else if (strict && !re.test(fix)) bad.push(`${label}: fix does not name the invoked command: ${fix.slice(0, 120)}`);
  else if (sub && !re.test(fix) && (command.subcommands ?? []).some((o) => new RegExp(`iterx ${name}\\s+(?:[\\w-]+\\|)*${o}\\b`).test(fix))) bad.push(`${label}: fix names a sibling subcommand, not ${sub}: ${fix.slice(0, 120)}`);
}

/** 崩溃（未捕获异常）本身就是违例；USAGE 错误交给 check，其余结果（成功、别的错误码）不在本表范围。 */
/** strict=false：缺参数这类错误的 fix 可以是合法的别处指引（先 cd 进项目、先 login），只禁止指向兄弟子命令。 */
function verdict(bad, row, res, label, strict = true) {
  if (res.crash) bad.push(`${label}: crashed: ${res.crash}`);
  else if (res.json?.error?.code === 'USAGE') check(bad, row, res.json.error.fix, label, strict);
}

async function inTempCwd(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'iterx-usage-'));
  const prev = process.cwd();
  process.chdir(dir);
  try { return await fn(); } finally { process.chdir(prev); rmSync(dir, { recursive: true, force: true }); }
}

test('COMMAND_META matches every registered command module export and MCP delivery ids match cli-core', async () => {
  assert.deepEqual(Object.keys(COMMAND_META).sort(), Object.keys(registry).sort(), 'COMMAND_META keys must match registry');
  for (const name of Object.keys(registry)) {
    const { command } = await loadCommand(name);
    assert.deepEqual(COMMAND_META[name], command, `COMMAND_META.${name} drifted from src/commands/${name}.mjs`);
  }
  assert.deepEqual([...MCP_DELIVERY_IDS], [...CORE_DELIVERY_IDS], 'mcp/delivery-tools DELIVERY_CHECKLIST_ITEM_IDS drifted from cli-core');
  assert.equal(META_PROJECTION_REV, CORE_PROJECTION_REV, 'parts/cache-meta CATALOG_V5_PROJECTION_REV drifted from cli-core');
  assert.deepEqual(PROJECT_LOAD_CONSTANTS, {
    DESIGN_CONSTRAINTS_PATH,
    PROJECT_FILE_LOCK_PATH,
    PROJECT_FILE_LOCK_POLL_MS,
    PROJECT_FILE_LOCK_STALE_MS,
    PROJECT_FILE_LOCK_WAIT_MS,
  }, 'project/load PROJECT_LOAD_CONSTANTS drifted from cli-core');
  assert.deepEqual(
    [...ITERB_REQUIRED_FEATURES_FAST],
    [...CORE_ITERB_REQUIRED_FEATURES],
    'toolchain/iterb-meta ITERB_REQUIRED_FEATURES_FAST drifted from cli-core',
  );
  assert.deepEqual(
    BOARD_META.map((b) => ({ id: b.id, displayName: b.displayName, fqbn: b.fqbn ?? null, aliases: [...b.aliases], partIds: [...b.partIds] })),
    FIRMWARE_BOARDS.map((b) => ({ id: b.id, displayName: b.displayName, fqbn: b.fqbn ?? null, aliases: [...b.aliases], partIds: [...b.partIds] })),
    'core/boards-meta BOARD_META drifted from core/boards FIRMWARE_BOARDS',
  );
  assert.deepEqual(
    BOARD_META.map((b) => ({ id: b.id, core: b.core, coreVersion: b.coreVersion, cliFqbn: b.cliFqbn, cliAliases: [...b.cliAliases] })),
    BOARDS.map((b) => ({ id: b.id, core: b.core, coreVersion: b.coreVersion, cliFqbn: b.fqbn, cliAliases: [...b.aliases] })),
    'core/boards-meta CLI board fields drifted from core/boards BOARDS',
  );
  assert.deepEqual(
    CODEX_FALLBACK_RULES_FAST,
    { file: CODEX_SHELL_FALLBACK_RULES_FILE, content: CODEX_SHELL_FALLBACK_RULES },
    'commands/harness CODEX_FALLBACK_RULES_FAST drifted from cli-core',
  );
  for (const sample of [
    {
      items: [
        { source: 'catalog', id: 'esp32-devkit', sku_id: 'yx-1', instance_id: 'U1', qty: 1, firmware_board_id: 'esp32-devkit' },
        { source: 'catalog', id: 'dht22-mod', qty: 2, attachment_role: 'mechanical' },
        { source: 'virtual_design', instance_id: 'U3', kind: 'sensor', model: 'CustomSensor', qty: 1, requirements: ['3.3V', 'I2C'] },
      ],
      libraries: [{ name: 'DHT sensor library', version: '1.4.6' }, { name: 'Wire' }],
    },
    { items: [{ id: 'arduino-uno', qty: 1 }] },
  ]) {
    assert.equal(
      trySelectionConnectionSourceDigestFast(sample),
      selectionConnectionSourceDigest(sample),
      'project/selection-digest-fast drifted from cli-core selectionConnectionSourceDigest',
    );
  }
});

test('every command declares exactly the subcommands its usage text shows', async () => {
  for (const { name, command } of await table()) {
    assert.deepEqual([...(command.subcommands ?? [])].sort(), declaredSubcommands(command).sort(), `${name}: subcommands vs usage`);
  }
});

test('usageFor returns only the lines of the invoked subcommand (never a sibling)', async () => {
  for (const { name, sub, command } of await table()) {
    const u = usageFor(command, sub);
    assert.match(u, new RegExp(`iterx ${name}\\b`), `${name} ${sub}`);
    if (sub) assert.match(u, new RegExp(`iterx ${name}\\s+(?:[\\w-]+\\|)*${sub}\\b`), `${name} ${sub}: ${u}`);
  }
});

test('unknown flag: every USAGE error names the invoked (sub)command', async () => {
  const bad = [];
  await inTempCwd(async () => {
    for (const row of await table()) {
      const label = `${row.name}${row.sub ? ' ' + row.sub : ''}`;
      if (SIDE_EFFECTS.has(label)) continue;
      const res = await run([row.name, ...(row.sub ? [row.sub] : []), '--bogus-flag-zz', '--json']);
      verdict(bad, row, res, `${label} --bogus-flag-zz`);
    }
  });
  assert.deepEqual(bad, []);
});

test('flag without a value: the USAGE error names the invoked (sub)command', async () => {
  const bad = [];
  await inTempCwd(async () => {
    for (const row of await table()) {
      const label = `${row.name}${row.sub ? ' ' + row.sub : ''}`;
      if (row.name === 'mcp') continue; // 不解析参数，直接起 stdio 服务
      const res = await run([row.name, ...(row.sub ? [row.sub] : []), '--json', '--cwd']);
      verdict(bad, row, res, `${label} --cwd(no value)`);
    }
  });
  assert.deepEqual(bad, []);
});

test('missing required arguments: USAGE errors keep pointing at the same subcommand', async () => {
  const bad = [];
  await inTempCwd(async () => {
    for (const row of await table()) {
      const label = `${row.name}${row.sub ? ' ' + row.sub : ''}`;
      if (SIDE_EFFECTS.has(label) || row.name === 'mcp' || row.name === 'login') continue;
      const res = await run([row.name, ...(row.sub ? [row.sub] : []), '--json']);
      verdict(bad, row, res, `${label} (no args)`, false);
    }
  });
  assert.deepEqual(bad, []);
});
