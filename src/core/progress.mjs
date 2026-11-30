/**
 * core/progress：长任务（下载、解压、安装 core）的进度事件，只写 stderr，stdout 永远只有信封。
 * --json：每个事件一行 NDJSON `{"type":"progress","phase":...,"id":...,"bytes":...,"total":...,"message":...}`；
 * 人类模式：节流后的单行文本。ITERX_PROGRESS=0 关闭；MCP 内调用时 io 被捕获，事件不会污染协议帧。
 * ctx.onProgress（MCP 带 progressToken 时注入）收到每个原始事件（不节流），转成 notifications/progress。
 */

/**
 * @param {{ io?:{stderr?:{write:(s:string)=>any}}, json?:boolean, env?:Record<string,string|undefined>, onProgress?:(evt:object)=>void }} ctx
 * @returns {(evt:{phase:string, id?:string, bytes?:number, total?:number|null, message?:string, done?:boolean})=>void}
 */
export function progressReporter(ctx = {}) {
  const forward = ctx.onProgress;
  const out = ctx.io?.stderr;
  if (!out || ctx.env?.ITERX_PROGRESS === '0') return forward ?? (() => {});
  const last = new Map();
  return (evt) => {
    forward?.(evt);
    const key = `${evt.phase}:${evt.id ?? ''}`;
    const now = Date.now();
    const isByteTick = typeof evt.bytes === 'number' && !evt.done;
    if (isByteTick) {
      const prev = last.get(key);
      // 字节进度节流：每 1s 或每 10% 最多一条
      const pct = evt.total ? evt.bytes / evt.total : 0;
      if (prev && now - prev.t < 1000 && pct - prev.pct < 0.1) return;
      last.set(key, { t: now, pct });
    }
    try {
      if (ctx.json) {
        out.write(JSON.stringify({ type: 'progress', ...evt, at: new Date(now).toISOString() }) + '\n');
      } else {
        const mb = (n) => (n / 1048576).toFixed(1);
        const size = typeof evt.bytes === 'number' ? ` ${mb(evt.bytes)}${evt.total ? `/${mb(evt.total)}` : ''} MB` : '';
        out.write(`[iterx] ${evt.phase}${evt.id ? ` ${evt.id}` : ''}${size}${evt.message ? ` — ${evt.message}` : ''}${evt.done ? ' ✓' : ''}\n`);
      }
    } catch { /* stderr 关闭时忽略 */ }
  };
}

export const noProgress = () => {};
