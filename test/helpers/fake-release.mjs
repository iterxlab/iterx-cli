/**
 * test/helpers/fake-release：本机假“下载源”，供受管工具链测试（绝不联网）。
 *   makeTar(entries)            → ustar Buffer（可选 gzip）
 *   startStaticServer(routes)   → { base, hits, close }，routes: { '/path': Buffer|string|{status} }，支持 Range
 *   fake7zz(dir)                → 可执行的“7zz”（node 脚本）：l -slt -ba <tar> / x -y -o<dir> <tar>
 */
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';

/** @param {Array<{name:string, data?:Buffer|string, mode?:number, type?:string}>} entries */
export function makeTar(entries, { gzip = true } = {}) {
  const blocks = [];
  for (const e of entries) {
    const data = e.data === undefined ? Buffer.alloc(0) : Buffer.from(e.data);
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100, 'utf8');
    h.write(((e.mode ?? 0o644).toString(8)).padStart(7, '0') + '\0', 100, 8, 'ascii');
    h.write('0000000\0', 108, 8, 'ascii'); h.write('0000000\0', 116, 8, 'ascii');
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    h.write('00000000000\0', 136, 12, 'ascii');
    h.write('        ', 148, 8, 'ascii');
    h.write(e.type ?? '0', 156, 1, 'ascii');
    if (e.type === '2') h.write(e.linkname ?? 'target', 157, 100, 'utf8');
    h.write('ustar\0', 257, 6, 'ascii'); h.write('00', 263, 2, 'ascii');
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  const tar = Buffer.concat(blocks);
  return gzip ? gzipSync(tar) : tar;
}

export function startStaticServer(routes) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    hits.push(url.pathname + url.search);
    let body = routes[url.pathname + url.search] ?? routes[url.pathname];
    if (typeof body === 'function') body = body(url, req);
    if (body === undefined || body?.status) { res.writeHead(body?.status ?? 404); res.end(); return; }
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const range = req.headers.range?.match(/^bytes=(\d+)-$/);
    if (range && Number(range[1]) < buf.length) {
      const start = Number(range[1]);
      res.writeHead(206, { 'content-length': buf.length - start, 'content-range': `bytes ${start}-${buf.length - 1}/${buf.length}` });
      res.end(buf.subarray(start)); return;
    }
    res.writeHead(200, { 'content-length': buf.length });
    res.end(buf);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    base: `http://127.0.0.1:${server.address().port}`, hits,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  })));
}

/** 假 7zz：归档其实是未压缩 tar（目录条目以 / 结尾）。 */
export async function fake7zz(dir) {
  const p = path.join(dir, '7zz');
  const dl = new URL('../../src/toolchain/download.mjs', import.meta.url).href;
  await writeFile(p, `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const [cmd, ...rest] = process.argv.slice(2);
const archive = rest.at(-1);
const buf = fs.readFileSync(archive);
if (cmd === 'l') {
  const out = []; let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512); if (h.every((x) => x === 0)) break;
    const name = h.subarray(0, 100).toString('utf8').replace(/\\0.*$/s, '');
    const size = parseInt(h.subarray(124, 136).toString().replace(/\\0.*$/s, '').trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    out.push('Path = ' + name.replace(/\\/$/, '') + '\\nSize = ' + size + (type === '5' ? '\\nFolder = +' : '') + (type === '2' ? '\\nSymbolic Link = x' : '') + '\\n');
    off += 512 + Math.ceil(size / 512) * 512;
  }
  process.stdout.write(out.join('\\n'));
} else if (cmd === 'x') {
  const o = rest.find((a) => a.startsWith('-o')).slice(2);
  import(${JSON.stringify(dl)}).then((m) => m.extractTar(buf, o)).catch((e) => { console.error(e.message); process.exit(2); });
} else { process.exit(1); }
`);
  await chmod(p, 0o755);
  return p;
}
