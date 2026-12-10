/**
 * 独立运行（无桌面端、无 arduino-cli）：iterb 工具链就绪（离线假平台编译 + 上传工具 + 仿真能力报告）与 doctor。
 * 全部使用本机假平台与 iterb 仿真替身，绝不联网、绝不碰真实 ~/.iterx。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.mjs';
import { fakeIterbPlatform, fakeIterbSerial } from './helpers/fake-iterb.mjs';
import { fakeSimulation } from './helpers/fake-iterb-sim.mjs';
import { gateEnv } from './helpers/auth.mjs';
import { ITERB_REQUIRED_FEATURES, iterbRuntime, iterbPackageVersionStatus, setIterbEngine } from '../src/toolchain/iterb.mjs';

const tmp = (p = 'iterx-sa-') => mkdtemp(path.join(os.tmpdir(), p));

async function runCli(args, env) {
  let out = '', err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main([...args, '--json'], io, gateEnv(args, { PATH: process.env.PATH, HOME: process.env.HOME, ITERX_NO_BRIDGE: '1', ITERX_NO_FALLBACK_DIRS: '1', ...env }));
  return { code, env: JSON.parse(out.trim().split('\n').pop()), err };
}

test('toolchain ensure (iterb, no arduino-cli): --check reports, ensure warms the compiler + prepares the uploader with NDJSON progress, reports the iterb simulator, --offline stays offline, build uses it', { skip: process.platform === 'win32' ? 'sh fake' : false }, async (t) => {
  const home = await tmp();
  const fake = fakeSimulation({});
  t.after(fake.restore);
  try {
    const env = { ITERX_HOME: home, PATH: '/usr/bin:/bin' };
    const chk = await runCli(['toolchain', 'ensure', '--board', 'uno', '--check'], env);
    assert.equal(chk.code, 3);
    assert.equal(chk.env.error.code, 'TOOLCHAIN_CORE_MISSING');
    assert.equal(chk.env.data.missing[0].kind, 'build');

    // 已装平台（假 iterb 平台，版本 = 桌面端钉的版本）+ 假 serial 工具：ensure 全程不联网
    const plat = await fakeIterbPlatform(home); await fakeIterbSerial(home);
    const r = await runCli(['toolchain', 'ensure', '--board', 'uno'], env);
    assert.equal(r.code, 0, JSON.stringify(r.env));
    assert.equal(r.env.data.ready, true);
    assert.deepEqual(r.env.data.build, { backend: 'iterb', ready: true, installed: false, platform: `arduino:avr@${plat.version}` });
    assert.equal(r.env.data.upload.uploader, 'fakeup');
    assert.match(await readFile(plat.log, 'utf8'), /warm\.ino\.cpp/, 'ensure warms the iterb compiler with a blank sketch');
    assert.deepEqual(r.env.data.simulation, { available: true, engine: 'avr8js', mcu: 'atmega328p', clock: { controlled: true }, circuit: { supported: true }, deviceTypes: 12 });
    assert.equal(fake.calls.find((c) => c.kind === 'capabilities').req.platformVersion, plat.version);
    const progress = r.err.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(progress.every((p) => p.type === 'progress'));
    assert.ok(progress.some((p) => p.phase === 'toolchain' && /build warm/.test(p.message)), 'iterb steps arrive as iterx progress events');

    const again = await runCli(['toolchain', 'ensure', '--board', 'uno', '--offline'], env);
    assert.equal(again.code, 0, JSON.stringify(again.env));
    assert.deepEqual(again.env.data.installed, []);
    assert.equal(again.env.data.simulation, undefined, '--offline does not query the simulator');
    const proj = path.join(home, 'p');
    await mkdir(path.join(proj, 'src'), { recursive: true });
    await writeFile(path.join(proj, 'iterx.json'), JSON.stringify({ name: 'p', firmware: { boardId: 'arduino-uno' } }));
    await writeFile(path.join(proj, 'src', 'main.ino'), 'void setup(){}\nvoid loop(){}\n');
    const b = await runCli(['build', '--local', '--cwd', proj], env);
    assert.equal(b.code, 0, JSON.stringify(b.env).slice(0, 1500));
    assert.equal(b.env.data.toolchain.backend, 'iterb');
    assert.equal(b.env.data.toolchain.core, `arduino:avr@${plat.version}`, 'pinned to the desktop core version');
    assert.deepEqual(b.env.data.toolchain.lockedLibraries, [], 'no library is visible unless locked');
    assert.deepEqual(b.env.data.size.flash, { used: 1234, max: 100000, percent: 1.2 });
    assert.match(await readFile(plat.log, 'utf8'), /^compile .*main\.ino\.cpp /m);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('toolchain --source rejects the removed simulator-component sources', async () => {
  for (const source of ['iterx', 'espressif']) {
    const r = await runCli(['toolchain', 'ensure', '--board', 'uno', '--source', source], { ITERX_HOME: await tmp() });
    assert.equal(r.code, 2);
    assert.match(r.env.error.fix, /--source auto\|firmware.*first `iterx sim run`/);
  }
});

test('doctor reports every area offline with fixes and never fails the exit code', async () => {
  const home = await tmp();
  try {
    const r = await runCli(['doctor', '--offline', '--board', 'esp32-devkit'], { ITERX_HOME: home, PATH: '/nonexistent' });
    assert.equal(r.code, 0);
    const ids = r.env.data.checks.map((c) => c.id);
    for (const id of ['node', 'home', 'toolchain', 'iterb-runtime', 'sim', 'network', 'bridge', 'login']) assert.ok(ids.includes(id), id);
    const tc = r.env.data.checks.find((c) => c.id === 'toolchain');
    assert.equal(tc.status, 'fail');
    assert.match(tc.message, /esp32:esp32@3\.3\.11 not installed/);
    assert.match(tc.fix, /iterx toolchain ensure --board esp32-devkit/);
    // iterb 实现身份：真 runtimeInfo（不联网），cli-core 必需能力齐全（清单来自生成包）
    const rt = r.env.data.checks.find((c) => c.id === 'iterb-runtime');
    assert.equal(rt.status, 'ok', rt.message);
    assert.ok(rt.message.includes(ITERB_REQUIRED_FEATURES.join(', ')), rt.message);
    assert.match(r.env.data.iterb.implementation.digest, /^[0-9a-f]{64}$/);
    // 平台没装时不为读能力表去装平台
    assert.equal(r.env.data.checks.find((c) => c.id === 'sim').status, 'skip');
    assert.equal(r.env.data.toolchain.backend, 'iterb');
    assert.equal(r.env.data.ready, false);
    const login = r.env.data.checks.find((c) => c.id === 'login');
    assert.equal(login.status, 'fail');
    assert.match(login.message, /requires an IterxAI account/);
    assert.match(login.fix, /^iterx login/);
    assert.ok(r.env.warnings.some((w) => w.code === 'DOCTOR_LOGIN'));
    assert.ok(r.env.warnings.some((w) => w.code === 'DOCTOR_TOOLCHAIN'));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('CLI-066: doctor detects @iterx/builder drift between package.json and loaded node_modules/@iterx/builder', async (t) => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const declared = pkg.dependencies['@iterx/builder'];
  const realInfo = (await iterbRuntime()).info;

  const home = await tmp();
  t.after(() => rm(home, { recursive: true, force: true }));

  const aligned = await runCli(['doctor', '--offline'], { ITERX_HOME: home, PATH: '/nonexistent' });
  assert.equal(aligned.code, 0);
  const pkgOk = aligned.env.data.checks.find((c) => c.id === 'iterb-package');
  assert.equal(pkgOk?.status, 'ok', JSON.stringify(aligned.env.data.checks));
  assert.equal(pkgOk?.pinned, true);
  assert.equal(pkgOk?.sourceKind, 'github');
  const expectedBranch = declared.includes('#') ? declared.split('#')[1] : null;
  assert.equal(pkgOk?.branch, expectedBranch);
  assert.doesNotMatch(pkgOk.message, /unpinned/);
  assert.equal(aligned.env.warnings.some((w) => w.code === 'DOCTOR_ITERB_PACKAGE'), false);

  const restore = setIterbEngine({
    runtimeInfo: async () => ({ ...realInfo, package: { ...realInfo.package, version: '0.2.2' } }),
  });
  t.after(restore);

  const drifted = await runCli(['doctor', '--offline'], { ITERX_HOME: home, PATH: '/nonexistent' });
  assert.equal(drifted.code, 0);
  const pkgWarn = drifted.env.data.checks.find((c) => c.id === 'iterb-package');
  assert.equal(pkgWarn?.status, 'warn', JSON.stringify(drifted.env.data.checks));
  assert.match(pkgWarn.message, new RegExp(`0\\.2\\.2.*${declared.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(pkgWarn.fix, /npm ci|npm install/);
  assert.ok(drifted.env.warnings.some((w) => w.code === 'DOCTOR_ITERB_PACKAGE'));
});

test('iterbPackageVersionStatus recognizes github:iterxlab/iter-builder#(main|dev) as pinned and detects lock drift', async (t) => {
  const dir = await tmp();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkgPath = path.join(dir, 'package.json');
  const lockPath = path.join(dir, 'package-lock.json');

  for (const branch of ['dev', 'main']) {
    const spec = `github:iterxlab/iter-builder#${branch}`;
    await writeFile(pkgPath, JSON.stringify({ dependencies: { '@iterx/builder': spec } }));
    await writeFile(lockPath, JSON.stringify({
      packages: {
        '': { dependencies: { '@iterx/builder': spec } },
        'node_modules/@iterx/builder': { version: '0.2.5', resolved: 'git+ssh://git@github.com/iterxlab/iter-builder.git#abc' },
      },
    }));
    const ok = iterbPackageVersionStatus({ pkgPath, lockPath, loadedVersion: '0.2.5' });
    assert.deepEqual(
      { declared: ok.declared, pinned: ok.pinned, sourceKind: ok.sourceKind, branch: ok.branch, drifted: ok.drifted },
      { declared: spec, pinned: true, sourceKind: 'github', branch, drifted: false },
    );

    const noLock = iterbPackageVersionStatus({ pkgPath, lockPath: null, loadedVersion: '0.2.5' });
    assert.equal(noLock.pinned, true);
    assert.equal(noLock.sourceKind, 'github');
    assert.equal(noLock.drifted, false);

    const versionDrift = iterbPackageVersionStatus({ pkgPath, lockPath, loadedVersion: '0.2.2' });
    assert.equal(versionDrift.drifted, true);
  }

  // Lockfile source differs from package.json (e.g. switched #main -> #dev without npm install)
  await writeFile(pkgPath, JSON.stringify({ dependencies: { '@iterx/builder': 'github:iterxlab/iter-builder#dev' } }));
  await writeFile(lockPath, JSON.stringify({
    packages: {
      '': { dependencies: { '@iterx/builder': 'github:iterxlab/iter-builder#main' } },
      'node_modules/@iterx/builder': { version: '0.2.5', resolved: 'git+ssh://git@github.com/iterxlab/iter-builder.git#abc' },
    },
  }));
  assert.equal(iterbPackageVersionStatus({ pkgPath, lockPath, loadedVersion: '0.2.5' }).drifted, true);

  // Semver vs caret unpinned
  await writeFile(pkgPath, JSON.stringify({ dependencies: { '@iterx/builder': '0.2.5' } }));
  assert.equal(iterbPackageVersionStatus({ pkgPath, lockPath: null, loadedVersion: '0.2.5' }).drifted, false);
  assert.equal(iterbPackageVersionStatus({ pkgPath, lockPath: null, loadedVersion: '0.2.4' }).drifted, true);
  await writeFile(pkgPath, JSON.stringify({ dependencies: { '@iterx/builder': '^0.2.5' } }));
  assert.equal(iterbPackageVersionStatus({ pkgPath, lockPath: null, loadedVersion: '0.2.5' }).pinned, false);
});
