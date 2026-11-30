/**
 * [INPUT]: 依赖 node:child_process 的 spawn/spawnSync（Windows taskkill），node:process 的 kill/exit/信号事件。
 * [OUTPUT]: 对外提供 start（受监管子进程句柄：stop() 杀整棵进程树、done 结算结果）、run（start 后等待结果的有界执行）、
 *           killTree（按进程组 / taskkill /T 杀树）、liveChildren（当前登记的子进程数，测试用）、
 *           interruption(outer)（阻塞等待期间的 Ctrl+C / SIGTERM / 外部 signal 汇成一个 AbortSignal，用完 dispose）。
 * [POS]: core 的子进程原语；通用子进程走这里（编译/烧录/串口/仿真的子进程由 iterb 自己监管）。
 *        超时与中止是硬上界：SIGTERM 整组 → 3 s 后 SIGKILL → 再 2 s 仍无 exit 也照样结算（stdio 主动销毁，孙进程占着管道也阻塞不了）。
 *        子进程退出后仍占着管道的孙进程（无人等待的孤儿）整组 SIGKILL；登记表里的子进程在本进程 exit / SIGINT / SIGTERM 时整组杀掉。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawn, spawnSync } from 'node:child_process';

const WIN = process.platform === 'win32';
const KILL_GRACE_MS = 3000;   // SIGTERM → SIGKILL
const REAP_GRACE_MS = 2000;   // SIGKILL → 放弃等待 exit
const DRAIN_GRACE_MS = 250;   // exit → 等 stdio 读完的最长时间
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

/* ------------------------------------------------------------------ *
 * 登记表：父进程退出/被中断时整组清理
 * ------------------------------------------------------------------ */

const live = new Set();
let hooked = false;

function hookProcess() {
  if (hooked) return;
  hooked = true;
  process.on('exit', () => { for (const c of live) killTree(c, 'SIGKILL'); });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const onSignal = () => {
      for (const c of live) killTree(c, 'SIGKILL');
      // 只有我们在听：恢复默认行为（以该信号退出）；还有别的监听者就交给它们
      if (process.listenerCount(sig) === 1) { process.removeListener(sig, onSignal); process.kill(process.pid, sig); }
    };
    process.on(sig, onSignal);
  }
}

/**
 * 阻塞等待期间的中断：有外部 signal（MCP 取消、测试注入）时只跟随它，不挂进程信号；
 * 否则一次性挂 SIGINT/SIGTERM（reason 为信号名），用完 dispose 摘掉——第二次 Ctrl+C 走默认行为。
 * iterb 0.2 起作为库不再自己接 Ctrl+C，长时间的串口读取靠它体面结束并保留已读输出。
 */
export function interruption(outer) {
  const ac = new AbortController();
  const onOuter = () => ac.abort(typeof outer.reason === 'string' ? outer.reason : 'SIGINT');
  const handlers = outer ? [] : ['SIGINT', 'SIGTERM'].map((sig) => [sig, () => ac.abort(sig)]);
  for (const [sig, h] of handlers) process.once(sig, h);
  if (outer?.aborted) onOuter(); else outer?.addEventListener('abort', onOuter, { once: true });
  return {
    signal: ac.signal,
    dispose() {
      for (const [sig, h] of handlers) process.removeListener(sig, h);
      outer?.removeEventListener('abort', onOuter);
    },
  };
}

/** 当前仍登记的子进程数。 */
export function liveChildren() { return live.size; }

/** 杀整棵进程树：POSIX 发给进程组（子进程以 detached 成为组长），Windows 用 taskkill /T /F。 */
export function killTree(child, signal = 'SIGTERM') {
  if (!child?.pid) return;
  if (WIN) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* 已退出 */ } }
}

/* ------------------------------------------------------------------ *
 * 输出收集：字符串或 Buffer，超过 maxBuffer 即判溢出
 * ------------------------------------------------------------------ */

function collector(encoding, max, keep) {
  const chunks = []; let bytes = 0;
  return {
    push(d) { bytes += d.length; if (keep && bytes <= max) chunks.push(d); return bytes > max; },
    value() { return encoding === 'buffer' ? Buffer.concat(chunks) : chunks.join(''); },
  };
}

/**
 * 启动受监管的子进程。
 * @param {string} cmd @param {string[]} args
 * @param {{ cwd?:string, env?:object, timeoutMs?:number, signal?:AbortSignal, stdin?:'ignore'|'pipe',
 *           onStdout?:(chunk:any)=>void, onStderr?:(chunk:any)=>void, encoding?:'utf8'|'buffer',
 *           maxBuffer?:number, collect?:boolean }} [o]
 *   collect=false 时只回调不保留 stdout（长时间流式读取）；stderr 恒保留最后 64 KB。
 * @returns {{ child:import('node:child_process').ChildProcess|null, stop:(reason?:'aborted'|'timedOut')=>Promise<any>, done:Promise<RunResult>, startedAt:number }}
 *
 * @typedef {{ code:number|null, signal:string|null, stdout:any, stderr:string, timedOut:boolean, aborted:boolean,
 *             overflow:boolean, error:{code:string|null, message:string}|null, durationMs:number }} RunResult
 */
export function start(cmd, args, o = {}) {
  const startedAt = Date.now();
  const encoding = o.encoding ?? 'utf8';
  const out = collector(encoding, o.maxBuffer ?? DEFAULT_MAX_BUFFER, o.collect !== false);
  let stderr = '';
  const state = { timedOut: false, aborted: false, overflow: false, error: null, code: null, signal: null };
  let child;
  try {
    child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: [o.stdin ?? 'ignore', 'pipe', 'pipe'], detached: !WIN, windowsHide: true });
  } catch (e) {
    const r = { ...state, stdout: encoding === 'buffer' ? Buffer.alloc(0) : '', stderr: String(e?.message ?? e), error: { code: e?.code ?? null, message: String(e?.message ?? e) }, durationMs: 0 };
    return { child: null, stop: async () => r, done: Promise.resolve(r), startedAt };
  }
  hookProcess();
  live.add(child);
  const timers = [];
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  let settled = false;
  /** @param {boolean} [orphans] exit 后管道仍被占着（孙进程还活着）：它们已无人等待，整组清掉 */
  const finish = (orphans = false) => {
    if (settled) return;
    settled = true;
    for (const t of timers) clearTimeout(t);
    live.delete(child);
    child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy();
    // 被我们杀的进程：组里可能还有忽略 SIGTERM 的孙进程，补一刀
    if (orphans || state.timedOut || state.aborted || state.overflow) killTree(child, 'SIGKILL');
    settle({ ...state, stdout: out.value(), stderr, durationMs: Date.now() - startedAt });
  };
  const stop = (reason = 'aborted') => {
    if (!settled && !state.timedOut && !state.aborted && !state.overflow) {
      state[reason] = true;
      killTree(child, 'SIGTERM');
      timers.push(setTimeout(() => killTree(child, 'SIGKILL'), KILL_GRACE_MS));
      timers.push(setTimeout(() => finish(true), KILL_GRACE_MS + REAP_GRACE_MS));
    }
    return done;
  };
  if (o.stdin === 'pipe') child.stdin.on('error', () => {});
  if (encoding !== 'buffer') { child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); }
  child.stdout.on('data', (d) => {
    if (out.push(d) && !state.overflow) { stop('overflow'); return; }
    o.onStdout?.(d);
  });
  child.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-64 * 1024);
    o.onStderr?.(d);
  });
  child.on('error', (e) => {
    state.error = { code: e?.code ?? null, message: String(e?.message ?? e) };
    stderr += state.error.message;
    if (!child.pid) finish(); // 根本没启动（ENOENT/EACCES）：不会有 exit
  });
  child.on('exit', (code, signal) => {
    state.code = code; state.signal = signal;
    timers.push(setTimeout(() => finish(true), DRAIN_GRACE_MS));
  });
  child.on('close', () => finish());
  if (o.timeoutMs) timers.push(setTimeout(() => stop('timedOut'), o.timeoutMs));
  if (o.signal) {
    if (o.signal.aborted) stop('aborted');
    else o.signal.addEventListener('abort', () => stop('aborted'), { once: true });
  }
  return { child, stop, done, startedAt };
}

/**
 * 有界执行并收集输出。永不 reject；spawn 失败时 code 为 null 且 error 有值。
 * @param {string} cmd @param {string[]} args @param {Parameters<typeof start>[2]} [o]
 * @returns {Promise<RunResult>}
 */
export function run(cmd, args, o = {}) {
  return start(cmd, args, o).done;
}
