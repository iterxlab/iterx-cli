/**
 * core/fsx：原子写不留半份、0600 生效；withLock 串行互斥、回收死进程的过期锁、等锁超时报 LOCK_TIMEOUT；
 * 锁协议的确定性交错回归（判定只用一份快照、慢回收者不删继任者、守卫互斥与死守卫回收、解析不了的锁按龄、只删自己那份、
 * 锁文件没有空窗）与多进程读-改-写压力（ITERX_LOCK_STRESS=<轮数> 跑完整规模）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { writeAtomic, withLock, withLockSync, lockHolder, __setLockTestHook } from '../src/core/fsx.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'iterx-fsx-'));

test('writeAtomic: replaces content, applies mode, leaves no temp files', () => {
  const d = dir();
  const p = join(d, 'a.json');
  writeAtomic(p, 'old');
  writeAtomic(p, 'new', { mode: 0o600 });
  assert.equal(readFileSync(p, 'utf8'), 'new');
  if (process.platform !== 'win32') assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(d), ['a.json']);
});

test('withLock: concurrent holders never overlap and the lock is released', async () => {
  const lock = join(dir(), 'x.lock');
  const log = [];
  await Promise.all([1, 2, 3].map((i) => withLock(lock, async () => {
    log.push(`in${i}`);
    await new Promise((r) => setTimeout(r, 30));
    log.push(`out${i}`);
  }, { pollMs: 10 })));
  for (let i = 0; i < log.length; i += 2) assert.equal(log[i].slice(2), log[i + 1].slice(3));
  assert.equal(lockHolder(lock), null);
});

test('withLock: a dead holder is reaped; a live holder times out with LOCK_TIMEOUT', async () => {
  const lock = join(dir(), 'y.lock');
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, at: Date.now() }));
  assert.equal(await withLock(lock, () => 'got', { pollMs: 10 }), 'got');

  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  await assert.rejects(withLock(lock, () => 'never', { waitMs: 50, pollMs: 10 }), (e) => e.code === 'LOCK_TIMEOUT');
  assert.equal(lockHolder(lock)?.pid, process.pid);
});

/* ------------------------------------------------------------------ *
 * 锁协议的确定性回归：用 __setLockTestHook 在协议步骤之间插入「另一个进程」的动作，复现曾经丢更新的交错。
 * ------------------------------------------------------------------ */

const live = (token) => JSON.stringify({ pid: process.pid, at: Date.now(), token });
const DEAD = 2 ** 30;
const isTimeout = (e) => e.code === 'LOCK_TIMEOUT';
/** 只在第 n 次到达 step 时执行一次 act。 */
function onStep(name, act, n = 1) {
  let seen = 0;
  __setLockTestHook((s) => { if (s === name && ++seen === n) act(); });
}
const lockFiles = (d) => readdirSync(d).sort();

test('lock: judging uses one snapshot - a live lock released and re-acquired while being judged is not reclaimed', (t) => {
  t.after(() => __setLockTestHook(null));
  const d = dir();
  const lock = join(d, 'r1.lock');
  writeFileSync(lock, live('X'));
  // 等锁者读到 X（活）之后、判定之前：X 的持有者释放，C 立刻建了自己的锁 Y。
  // 旧实现判定时重读一次 → 读到 ENOENT 或 Y 的空窗 → 把 X 判成过期去回收，改名改走的却是 Y。
  onStep('judged', () => { unlinkSync(lock); writeFileSync(lock, live('Y')); });
  assert.throws(() => withLockSync(lock, () => 'never', { waitMs: 30 }), isTimeout);
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).token, 'Y', 'Y untouched');
  assert.deepEqual(lockFiles(d), ['r1.lock']);
});

test('lock: a slow reclaimer holding a snapshot of an already-reclaimed dead lock never removes the successor', (t) => {
  t.after(() => __setLockTestHook(null));
  const d = dir();
  const lock = join(d, 'r2.lock');
  writeFileSync(lock, JSON.stringify({ pid: DEAD, at: Date.now() }));
  const y = live('Y');
  // 本进程判 X（死进程）过期之后、动手回收之前：另一个回收者先回收了 X，C 建了 Y。
  // 此后每一步 Y 都必须一直在锁名下（旧实现改名走 Y 再 link 放回，中间锁名是空的，第三方趁机建锁 → 双持有）。
  let replaced = false;
  __setLockTestHook((s) => {
    if (!replaced && s === 'judged') { replaced = true; unlinkSync(lock); writeFileSync(lock, y); return; }
    if (replaced) assert.equal(readFileSync(lock, 'utf8'), y, `Y still at the lock name at step ${s}`);
  });
  assert.throws(() => withLockSync(lock, () => 'never', { waitMs: 30 }), isTimeout);
  assert.equal(readFileSync(lock, 'utf8'), y);
  assert.deepEqual(lockFiles(d), ['r2.lock'], 'no guard or temp file left');
});

test('lock: two reclaimers of the same dead lock - only the guard holder removes it; the other cannot acquire meanwhile', (t) => {
  t.after(() => __setLockTestHook(null));
  const lock = join(dir(), 'r3.lock');
  writeFileSync(lock, JSON.stringify({ pid: DEAD, at: Date.now() }));
  let other;
  // 回收者 A 拿到守卫之后：回收者 B 也判 X 过期来回收 → 守卫被占（A 活着）→ B 什么都不删、拿不到锁。
  onStep('guarded', () => {
    try { withLockSync(lock, () => 'B', { waitMs: 30 }); other = 'B acquired'; } catch (e) { other = e.code; }
  });
  assert.equal(withLockSync(lock, () => 'A', { waitMs: 1000 }), 'A');
  assert.equal(other, 'LOCK_TIMEOUT');
  assert.equal(lockHolder(lock), null);
});

test('lock: a guard left by a reclaimer that died is itself reclaimed, then the dead lock is', (t) => {
  t.after(() => __setLockTestHook(null));
  const d = dir();
  const lock = join(d, 'r4.lock');
  writeFileSync(lock, JSON.stringify({ pid: DEAD, at: Date.now() }));
  // 回收者拿到守卫后「死掉」：守卫内容换成死进程的（等同一个已死进程建的守卫），并中断这次回收。
  onStep('guarded', () => {
    const guard = readdirSync(d).find((f) => f.endsWith('.reclaim'));
    writeFileSync(join(d, guard), JSON.stringify({ pid: DEAD, at: Date.now() }));
    throw Object.assign(new Error('reclaimer crashed'), { code: 'CRASH' });
  });
  assert.throws(() => withLockSync(lock, () => 'never', { waitMs: 1000 }), (e) => e.code === 'CRASH');
  assert.equal(readdirSync(d).filter((f) => f.endsWith('.reclaim')).length, 1, 'dead guard left behind');
  __setLockTestHook(null);
  assert.equal(withLockSync(lock, () => 'got', { waitMs: 1000 }), 'got');
  assert.deepEqual(lockFiles(d), [], 'dead lock, dead guard and our lock all gone');
});

test('lock: an unparseable lock (another writer between wx-create and write) counts as held until it is staleMs old', () => {
  const d = dir();
  const lock = join(d, 'r5.lock');
  writeFileSync(lock, '');
  // 旧实现：解析不了即过期 → 立刻回收别人正在写的锁。
  assert.throws(() => withLockSync(lock, () => 'never', { waitMs: 30 }), isTimeout);
  assert.equal(readFileSync(lock, 'utf8'), '');
  const old = new Date(Date.now() - 2 * 3600_000);
  utimesSync(lock, old, old);
  assert.equal(withLockSync(lock, () => 'got', { waitMs: 1000 }), 'got');
  assert.deepEqual(lockFiles(d), []);
});

test('lock: a live reclaimer guard is not stolen even after the lock stale window', (t) => {
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; __setLockTestHook(null); });
  const lock = join(dir(), 'live-guard.lock');
  writeFileSync(lock, JSON.stringify({ pid: DEAD, at: Date.now() }));
  let other;
  onStep('guarded', () => {
    // A can be paused by the OS while holding the guard. B must not expire
    // that live guard and remove the lock while A is between check and unlink.
    Date.now = () => realNow() + 60_000;
    try {
      withLockSync(lock, () => { other = 'acquired'; }, { waitMs: 30, staleMs: 1000 });
    } catch (error) { other = error.code; }
    finally { Date.now = realNow; }
  });
  assert.equal(withLockSync(lock, () => 'A'), 'A');
  assert.equal(other, 'LOCK_TIMEOUT');
});

test('lock: release removes only our own copy - a successor from the same process survives', () => {
  const d = dir();
  const lock = join(d, 'r6.lock');
  // 持有期间本进程这份锁被（超时）回收、同一进程里的另一个持有者建了 Y；旧实现释放时只比 pid，会删掉 Y。
  withLockSync(lock, () => { unlinkSync(lock); writeFileSync(lock, live('Y')); });
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).token, 'Y');
  assert.deepEqual(lockFiles(d), ['r6.lock']);
});

test('lock: the lock name never shows an empty or partial file (complete content is linked into place)', (t) => {
  t.after(() => __setLockTestHook(null));
  const lock = join(dir(), 'r7.lock');
  let seen = null;
  // 建锁那一刻之前锁名不存在（内容在临时名里写完），之后立即是完整 JSON。
  onStep('create', () => { assert.equal(existsSync(lock), false); });
  withLockSync(lock, () => { seen = JSON.parse(readFileSync(lock, 'utf8')); });
  assert.equal(seen.pid, process.pid);
  assert.equal(typeof seen.at, 'number');
});

/* ------------------------------------------------------------------ *
 * 多进程读-改-写压力：默认一轮小规模；ITERX_LOCK_STRESS=<轮数> 每轮 12 进程 x 40 次（同步锁）+ 8 x 15（异步锁）。
 * ------------------------------------------------------------------ */

async function hammer({ procs, iters, sync }) {
  const { spawn } = await import('node:child_process');
  const d = dir();
  const file = join(d, 'n.json');
  writeFileSync(file, '{"n":0}');
  const fsxUrl = new URL('../src/core/fsx.mjs', import.meta.url).href;
  const body = sync
    ? `for (let i = 0; i < ${iters}; i++) withLockSync(lock, rmw);`
    : `for (let i = 0; i < ${iters}; i++) await withLock(lock, rmw, { pollMs: 5 });`;
  const code = `import { withLockSync, withLock, writeAtomic } from ${JSON.stringify(fsxUrl)}; import { readFileSync } from 'node:fs';
    const file = ${JSON.stringify(file)}, lock = file + '.lock';
    const rmw = () => { const v = JSON.parse(readFileSync(file, 'utf8')); v.n++; writeAtomic(file, JSON.stringify(v)); };
    ${body}`;
  const errs = [];
  await Promise.all(Array.from({ length: procs }, () => new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (b) => (err += b));
    c.on('exit', (status) => { if (status !== 0) errs.push(err.trim().split('\n').slice(0, 3).join(' | ')); resolve(); });
  })));
  assert.deepEqual(errs, [], 'no process failed (lock timeout / EPERM / ENOENT)');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).n, procs * iters, 'no lost update');
  assert.deepEqual(lockFiles(d), ['n.json'], 'no lock, guard or temp file left');
}

test('lock stress: concurrent processes doing locked read-modify-write lose no update', async () => {
  await hammer({ procs: 6, iters: 25, sync: true });
});

test('project lock: real desktop and CLI processes share exclusion and lose no updates',
  { skip: process.env.ITERX_DESKTOP_REPO ? false : 'set ITERX_DESKTOP_REPO for cross-host coverage', timeout: 30_000 }, async (t) => {
    const { spawn } = await import('node:child_process');
    const { mkdirSync, rmSync } = await import('node:fs');
    const repo = process.env.ITERX_DESKTOP_REPO;
    const require = createRequire(join(repo, 'apps/desktop/package.json'));
    const { dirname } = await import('node:path');
    const { build } = require(require.resolve('esbuild', { paths: [dirname(require.resolve('vite'))] }));
    const root = dir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const desktopModule = join(root, 'desktop-lock.mjs');
    await build({
      entryPoints: [join(repo, 'apps/desktop/electron/services/project-file-lock.ts')],
      outfile: desktopModule, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
      alias: { '@iterx/shared': join(repo, 'packages/shared/src/project-lock/index.ts') },
    });
    const project = join(root, 'project');
    mkdirSync(join(project, '.iterx'), { recursive: true });
    writeFileSync(join(project, 'counter'), '0');
    // Both hosts encounter the same abandoned lock before beginning real writes.
    writeFileSync(join(project, '.iterx/project.lock'), JSON.stringify({ pid: DEAD, at: Date.now() }));
    const cliModule = new URL('../src/project/load.mjs', import.meta.url).href;
    const outcomes = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise((resolve, reject) => {
      const moduleUrl = i % 2 ? cliModule : pathToFileURL(desktopModule).href;
      const lockName = i % 2 ? 'withProjectLock' : 'withProjectFileLock';
      const code = `
        import { ${lockName} as locked } from ${JSON.stringify(moduleUrl)};
        import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
        import { join } from 'node:path';
        const root = ${JSON.stringify(project)}, counter = join(root, 'counter'), active = join(root, 'active');
        for (let n = 0; n < 20; n++) await locked(root, async () => {
          writeFileSync(active, String(process.pid), { flag: 'wx' });
          const before = Number(readFileSync(counter, 'utf8'));
          await new Promise(resolve => setTimeout(resolve, 1));
          writeFileSync(counter, String(before + 1));
          unlinkSync(active);
        });`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', data => { stderr += data; });
      child.on('error', reject);
      child.on('close', status => resolve({ status, stderr }));
    })));
    assert.deepEqual(outcomes, Array.from({ length: 6 }, () => ({ status: 0, stderr: '' })));
    assert.equal(Number(readFileSync(join(project, 'counter'), 'utf8')), 120);
    assert.deepEqual(readdirSync(join(project, '.iterx')), [], 'no lock, guard or temporary file remains');
    assert.equal(existsSync(join(project, 'active')), false);
  });

const rounds = Number(process.env.ITERX_LOCK_STRESS) || 0;
test('lock stress (ITERX_LOCK_STRESS=<rounds>): 12 processes x 40 sync + 8 x 15 async per round, every round exact',
  { skip: rounds ? false : 'set ITERX_LOCK_STRESS=<rounds> to run', timeout: 60 * 60_000 }, async () => {
    for (let r = 0; r < rounds; r++) {
      await hammer({ procs: 12, iters: 40, sync: true });
      await hammer({ procs: 8, iters: 15, sync: false });
    }
  });
