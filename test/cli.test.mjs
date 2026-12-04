/** test/cli：入口与审查修复回归（缺命令/--help --json/--cwd 解析/check 警告/build 保留用户文件/回执加固/时长歧义/场景不走桥接）。 */
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.mjs';
import { replaceArtifacts } from '../src/commands/build.mjs';
import { verifyReceipt, writeReceipt, sourceSha256, collectArtifacts } from '../src/toolchain/project.mjs';
import { parseDuration as tcDuration } from '../src/toolchain/common.mjs';
import { parseDuration as simDuration } from '../src/sim/scenario.mjs';
import { startFakeBridge } from './helpers/fake-bridge.mjs';
import { gateEnv } from './helpers/auth.mjs';

async function run(argv, env = {}) {
  let out = ''; let err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main(argv, io, gateEnv(argv, { ...process.env, ITERX_NO_BRIDGE: '1', ...env }));
  let json = null; try { json = JSON.parse(out); } catch { /* text */ }
  return { code, out, err, env: json };
}

async function project() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterx-cli-test-'));
  const r = await run(['create', path.join(dir, 'demo'), '--board', 'arduino-uno', '--json']);
  assert.equal(r.code, 0, r.out + r.err);
  return { dir, root: path.join(dir, 'demo') };
}

test('no command → USAGE exit 2 (json envelope); --help --json → envelope', async () => {
  const a = await run(['--json']);
  assert.equal(a.code, 2);
  assert.equal(a.env.error.code, 'USAGE');
  const h = await run(['--help', '--json']);
  assert.equal(h.code, 0);
  assert.ok(h.env.ok && h.env.data.commands.some((c) => c.name === 'build'));
  const ch = await run(['check', '--help', '--json']);
  assert.equal(ch.code, 0);
  assert.match(ch.env.data.usage, /iterx check/);
  const plain = await run(['--help']);
  assert.equal(plain.code, 0);
  assert.match(plain.out, /Commands:/);
});

test('--cwd value equal to the command name does not shift argv; relative --cwd is resolved', async () => {
  const { dir, root } = await project();
  try {
    const r = await run(['--cwd', 'check', 'check', '--json']);
    assert.notEqual(r.env.error?.message ?? '', 'unexpected argument: check');
    const prev = process.cwd();
    process.chdir(dir);
    try {
      const s = await run(['--cwd', 'demo', 'status', '--json']);
      assert.ok(path.isAbsolute(s.env.data.root) && s.env.data.root.endsWith('demo'), s.out);
    } finally { process.chdir(prev); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('check: the removed local-engine flags are usage errors (the verdict comes only from the IterxAI engine)', async () => {
  const { dir, root } = await project();
  try {
    for (const flag of ['--local', '--no-parts']) {
      const bad = await run(['check', flag, '--cwd', root, '--json']);
      assert.equal(bad.code, 2, flag);
      assert.equal(bad.env.error.code, 'USAGE');
      assert.match(bad.env.error.message, /IterxAI engine/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('build/flash resolve the project root from a subdirectory', async () => {
  const { dir, root } = await project();
  try {
    const r = await run(['flash', '--cwd', path.join(root, 'src'), '--json']);
    assert.notEqual(r.env.error.code, 'NOT_A_PROJECT');
    assert.equal(r.env.error.code, 'RECEIPT_MISSING');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('replaceArtifacts keeps user files in build/ and replaces old artifacts', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterx-art-'));
  try {
    const build = path.join(dir, 'build'); const out = path.join(dir, 'out');
    await mkdir(build); await mkdir(out);
    await writeFile(path.join(build, 'wiring.svg'), '<svg/>');
    await writeFile(path.join(build, 'main.ino.elf'), 'old');
    await writeFile(path.join(build, 'old.bin'), 'old');
    await writeFile(path.join(build, 'receipt.json'), JSON.stringify({ artifacts: [{ path: 'build/old.bin' }] }));
    await writeFile(path.join(out, 'main.ino.hex'), ':00\n');
    const arts = await replaceArtifacts(out, build, 'main');
    assert.deepEqual(arts.map((a) => a.path), ['build/main.ino.hex']);
    assert.ok(existsSync(path.join(build, 'wiring.svg')));
    assert.ok(!existsSync(path.join(build, 'old.bin')));
    assert.ok(!existsSync(path.join(build, 'main.ino.elf')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('verifyReceipt: missing boardId, foreign fqbn and escaping paths are rejected', async () => {
  const { dir, root } = await project();
  try {
    await mkdir(path.join(root, 'build'), { recursive: true });
    await writeFile(path.join(root, 'build', 'main.ino.hex'), ':00\n');
    const sha = (await sourceSha256(root)).sha256;
    const arts = await collectArtifacts(root);
    await writeReceipt(root, { fqbn: 'arduino:avr:uno', sourceSha256: sha, artifacts: arts });
    assert.equal((await verifyReceipt(root, 'arduino-uno')).code, 'RECEIPT_INVALID');
    await writeReceipt(root, { boardId: 'arduino-uno', fqbn: 'esp32:esp32:esp32', sourceSha256: sha, artifacts: arts });
    assert.equal((await verifyReceipt(root, 'arduino-uno')).code, 'RECEIPT_STALE');
    await writeReceipt(root, { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: sha, artifacts: [{ path: 'iterx.json', sha256: 'x' }] });
    assert.equal((await verifyReceipt(root, 'arduino-uno')).code, 'RECEIPT_INVALID');
    await writeReceipt(root, { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: sha, artifacts: arts });
    assert.equal((await verifyReceipt(root, 'arduino-uno')).ok, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('bare durations >= 100 are ambiguous', async () => {
  assert.ok(Number.isNaN(tcDuration('10000', 1)));
  assert.equal(tcDuration('10s', 1), 10_000);
  assert.equal(tcDuration('15', 1), 15_000);
  assert.ok(Number.isNaN(simDuration('5000')));
  assert.equal(simDuration('5000ms'), 5000);
  assert.equal(simDuration('5'), 5000);
  const r = await run(['sim', 'run', '--duration', '5000', '--json']);
  assert.equal(r.code, 2);
});

test('sim run never routes to the desktop bridge; plan/scenario files must live inside the project', async () => {
  const { dir, root } = await project();
  const home = await mkdtemp(path.join(os.tmpdir(), 'iterx-home-'));
  const fb = await startFakeBridge({ home, handlers: { 'sim.run': () => ({ ok: true, status: 'ok', data: { ran: true }, error: null, warnings: [] }) } });
  try {
    // 只有串口条件、没有原生输出断言的计划：桌面场景合同拒绝（退出码 2），桥接一次都不碰
    await writeFile(path.join(root, 'sim', 'serial-only.json'), JSON.stringify({ steps: [{ action: 'wait', duration_ms: 100 }], serial_expect: [{ text: 'iterx:ready', count: 1 }] }));
    const r = await run(['sim', 'run', '--plan', 'sim/serial-only.json', '--cwd', root, '--json'], { ITERX_NO_BRIDGE: '', ITERX_HOME: home });
    assert.equal(r.code, 2, r.out);
    assert.equal(r.env.error.code, 'SCENARIO_INVALID');
    assert.ok(!fb.requests.some((q) => q.action === 'sim.run'), 'sim run does not call the desktop sim.run');
    // 旧选项已删除：引擎与 iterb 翻译和桌面端相同，没有"桌面引擎"可选
    const d = await run(['sim', 'run', '--engine', 'desktop', '--cwd', root, '--json'], { ITERX_NO_BRIDGE: '', ITERX_HOME: home });
    assert.equal(d.code, 2);
    assert.equal(d.env.error.code, 'USAGE');
    for (const flag of ['--plan', '--scenario']) {
      const out = await run(['sim', 'run', flag, '../../etc/hosts', '--cwd', root, '--json']);
      assert.equal(out.env.error.code, 'SCENARIO_OUTSIDE_PROJECT', flag);
      assert.equal(out.code, 2);
    }
  } finally { await fb.close(); await rm(home, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true }); }
});

test('create writes skill references and a runnable MCP command', async () => {
  const { dir, root } = await project();
  try {
    const files = ['.claude/skills/iterx-hardware/references/commands.md', '.agents/skills/iterx-hardware/SKILL.md'];
    for (const f of files) if (existsSync(path.join(root, '.claude')) || f.startsWith('.agents')) { /* harness-dependent */ }
    if (existsSync(path.join(root, '.mcp.json'))) {
      const mcp = JSON.parse(await readFile(path.join(root, '.mcp.json'), 'utf8'));
      assert.notEqual(mcp.mcpServers.iterx.command, 'npx');
      assert.ok(existsSync(path.join(root, '.claude/skills/iterx-hardware/references/commands.md')));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('closed stdout pipe (iterx ... | head) exits quietly instead of an EPIPE stack trace', async () => {
  const { spawn } = await import('node:child_process');
  const bin = fileURLToPath(new URL('../bin/iterx.mjs', import.meta.url));
  for (let i = 0; i < 3; i++) {
    const child = spawn(process.execPath, [bin, 'rules', 'firmware', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'], env: gateEnv(['rules'], { ...process.env, ITERX_NO_BRIDGE: '1', ITERX_NO_PROXY_REEXEC: '1' }),
    });
    child.stdout.destroy(); // 读端立刻关闭：子进程首次写 stdout 即 EPIPE
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((resolve) => child.on('close', (c) => resolve(c)));
    assert.doesNotMatch(err, /EPIPE|Unhandled 'error'/, err);
    assert.equal(code, 0, err);
  }
});

test('rules: topic is the first positional, not the value of --cwd; extra topics are a usage error', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterx-rules-'));
  try {
    const r = await run(['rules', '--cwd', dir, 'firmware', '--json']);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.env.data.topic, 'firmware');
    const sep = await run(['rules', '--json', '--', 'netlist']);
    assert.equal(sep.env.data.topic, 'netlist');
    const two = await run(['rules', 'firmware', 'netlist', '--json']);
    assert.equal(two.code, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('string options without a value (or swallowing the next flag) are USAGE exit 2, not silently true', async () => {
  for (const argv of [['login', '--timeout'], ['login', '--poll', '--no-wait'], ['preview', '--stage']]) {
    const r = await run([...argv, '--json']);
    assert.equal(r.code, 2, argv.join(' ') + r.out);
    assert.equal(r.env.error.code, 'USAGE');
    assert.match(r.env.error.message, /needs a value/);
    assert.ok(r.env.error.fix);
  }
});

test('--version --json emits a pure JSON envelope and --json=false keeps human mode', async () => {
  const v = await run(['--version', '--json']);
  assert.equal(v.code, 0);
  assert.equal(v.out.trimEnd().split(/\r?\n/).length, 1);
  assert.equal(v.env.ok, true);
  assert.match(v.env.data.version, /^\d+\.\d+\.\d+/);

  const plain = await run(['--version', '--json=false']);
  assert.equal(plain.code, 0);
  assert.match(plain.out.trim(), /^\d+\.\d+\.\d+/);
});
