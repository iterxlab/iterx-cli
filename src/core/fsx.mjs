/**
 * [INPUT]: 为 cli-core 的 shared createFileLockProtocol 注入 Node 文件/加密端口；另依赖 node:timers/promises 等待。
 * [OUTPUT]: 对外提供 writeAtomic（临时文件 + rename，可选 mode）、renameRetry（Windows 占用退避）、withLock / withLockSync（跨进程独占锁，异步与同步两种等待）、
 *           lockHolder（只读查询持锁者）、__setLockTestHook（测试接缝：在锁协议步骤之间插入别的进程的动作）。
 * [POS]: core 的文件原语；凭据、回执、下载、安装、目录同步等一切"写了一半就坏"的落盘都走这里，不再各写一份。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { mkdirSync, writeFileSync, renameSync, rmSync, chmodSync } from 'node:fs';
import * as lockFs from 'node:fs';
import { createFileLockProtocol } from '../generated/cli-core.generated.js';
import { createHash, randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/* ------------------------------------------------------------------ *
 * 原子写：读者只会看到旧文件或新文件，永远看不到半份
 * ------------------------------------------------------------------ */

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** rename；Windows 上杀毒/索引短暂占用目标时退避重试（约 1.5 s 内）。 */
export function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return renameSync(from, to); } catch (e) {
      if (process.platform !== 'win32' || !BUSY.has(e.code) || i >= 10) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (i + 1));
    }
  }
}

/** @param {string} p @param {string|Uint8Array} data @param {{mode?:number}} [o] */
export function writeAtomic(p, data, { mode } = {}) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
    if (mode !== undefined) { try { chmodSync(tmp, mode); } catch { /* windows */ } }
    renameRetry(tmp, p);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return p;
}

// The shared engine owns all acquisition/reclamation rules; this host supplies Node IO.
let testHook = null;
export function __setLockTestHook(fn) { testHook = fn ?? null; }

const protocol = createFileLockProtocol({
  fs: lockFs,
  pid: process.pid,
  platform: process.platform,
  randomToken: () => randomBytes(12).toString('hex'),
  fingerprint: (value) => createHash('sha256').update(value).digest('hex').slice(0, 16),
  isAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
  },
  step: (name, path) => testHook?.(name, path),
});

export function lockHolder(lockPath, staleMs = 30 * 60_000) {
  return protocol.holder(lockPath, staleMs);
}

function lockTimeout(lockPath) {
  const holder = lockHolder(lockPath, Infinity);
  return Object.assign(new Error(`${lockPath} is held by another iterx process${holder?.pid ? ` (pid ${holder.pid})` : ''}`), { code: 'LOCK_TIMEOUT', holder });
}

/**
 * withLock 的同步版：给持锁很短、且调用方在同步路径上的读-改-写用（如 auth-check.json）。
 * waitMs 要覆盖多个进程排队的正常耗时；持锁者存活就不回收，staleMs 只防死进程 pid 被复用。
 * @template T
 * @param {string} lockPath @param {() => T} fn
 * @param {{waitMs?:number, staleMs?:number}} [o]
 * @returns {T}
 */
export function withLockSync(lockPath, fn, { waitMs = 10_000, staleMs = 60_000 } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitMs;
  let mine;
  while (!(mine = protocol.tryAcquire(lockPath, staleMs))) {
    if (Date.now() > deadline) throw lockTimeout(lockPath);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  try { return fn(); } finally { protocol.release(lockPath, mine, staleMs); }
}

/**
 * 在 lockPath 上独占执行 fn；等不到锁超过 waitMs 抛 LOCK_TIMEOUT（带 holder 信息）。
 * @template T
 * @param {string} lockPath
 * @param {() => Promise<T>|T} fn
 * @param {{waitMs?:number, staleMs?:number, pollMs?:number}} [o]
 * @returns {Promise<T>}
 */
export async function withLock(lockPath, fn, { waitMs = 10 * 60_000, staleMs = 30 * 60_000, pollMs = 200 } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitMs;
  let mine;
  while (!(mine = protocol.tryAcquire(lockPath, staleMs))) {
    if (Date.now() > deadline) throw lockTimeout(lockPath);
    await sleep(pollMs);
  }
  try { return await fn(); } finally { protocol.release(lockPath, mine, staleMs); }
}
