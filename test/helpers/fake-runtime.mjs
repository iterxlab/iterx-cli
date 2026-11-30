/**
 * test/helpers/fake-runtime：按运行时协议 2 实现的假 IterxAI 运行时目录，供 bridge/runtime 与 preview 的测试经 ITERX_RUNTIME_DIR 使用。
 * 协议 2：清单与握手带 features 与 iterb 运行身份（package/apiVersion/implementation/features/requiredFeatures/home），
 * home 取启动时的 ITERB_HOME 环境变量（与真运行时同一规则：ITERB_HOME ?? $ITERX_HOME/runtime/iterb）。
 *   makeFakeRuntime({ iterbDigest })   // 随包 iterb 的实现摘要；默认与 CLI 自带 iterb 相同（共用目录）
 *
 *   const rt = makeFakeRuntime({ version: '0.1.0' })   // 写好 main.mjs + runtime-manifest.json
 *   env.ITERX_RUNTIME_DIR = rt.dir
 *   rt.starts(home)   // 每次启动记下的 { argv, sessionDigest, pid, cwd }
 *   rt.cleanup()
 *
 * 假运行时与真运行时同一握手：令牌从标准输入读，写 ITERX_HOME/app/runtime.json，stdout 打印握手行，
 * 提供 /web-host/health 与 /web-host/project-url，SIGTERM 退出。FAKE_RUNTIME_PROTOCOL 可改握手协议号。
 * 工作区 IPC：/web-host/session 建会话、/web-host/events 保活、/web-host/ipc/<channel> 按 rt.scriptIpc(home, {channel: 回复})
 * 的脚本回复（{ value } → 200 线格式；{ reject } → 500 与桌面端同形的拒绝文案；{ events: [{channel, payload}] } 先经事件流推给会话，
 * 帧与桌面 web-host/sessions.ts 同形；回复与事件里的 "$requestId" 换成本次请求的 requestId），每次调用记入 rt.ipcCalls(home)。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = String.raw`
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const home = arg('--home');
const apiBaseUrl = arg('--api-base');
const version = process.env.FAKE_RUNTIME_VERSION;
const protocol = Number(process.env.FAKE_RUNTIME_PROTOCOL || 3);
const iterbIdentity = JSON.parse(process.env.FAKE_RUNTIME_ITERB_IDENTITY);

let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const { sessionToken } = JSON.parse(input || '{}');
  const sessionDigest = sessionToken ? createHash('sha256').update(sessionToken).digest('hex').slice(0, 16) : null;
  const token = randomBytes(16).toString('hex');
  const iterb = { ...iterbIdentity, requiredFeatures: iterbIdentity.features, home: process.env.ITERB_HOME || join(home, 'runtime', 'iterb') };
  const features = ['web-host', 'iterb'];
  const streams = new Set();
  const server = createServer((req, res) => {
    if (req.headers['x-iterx-web-token'] !== token) { res.writeHead(401).end(); return; }
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/web-host/health') {
      res.end(JSON.stringify({ kind: 'iterx-runtime', protocol, version, features, iterb, apiBaseUrl, sessionDigest, sessions: 0 }));
    } else if (url.pathname === '/web-host/session' && req.method === 'POST') {
      res.end(JSON.stringify({ sessionId: 'fake-session' }));
    } else if (url.pathname === '/web-host/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('retry: 1000\n\n');
      streams.add(res);
      req.on('close', () => streams.delete(res));
    } else if (url.pathname.startsWith('/web-host/ipc/') && req.method === 'POST') {
      const channel = decodeURIComponent(url.pathname.slice('/web-host/ipc/'.length));
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const session = req.headers['x-iterx-web-session'];
        appendFileSync(join(home, 'app', 'fake-ipc.jsonl'), JSON.stringify({ channel, session, req: JSON.parse(body).v }) + '\n');
        let script = {};
        try { script = JSON.parse(readFileSync(join(home, 'app', 'fake-ipc.json'), 'utf8')); } catch {}
        const request = JSON.parse(body).v;
        // 回复里的 "$requestId" 换成本次请求的 requestId（CLI 每次生成新的 uuid）
        const fill = (value) => JSON.parse(JSON.stringify(value ?? null).replaceAll('"$requestId"', JSON.stringify(request?.requestId ?? null)));
        const reply = script[channel] ?? { value: null };
        // 事件先经事件流推给会话（与桌面 web-host/sessions.ts frame() 同形：payload 是线格式文本），再交回 IPC 结果
        for (const event of reply.events ?? []) {
          const frame = 'data: ' + JSON.stringify({ channel: event.channel, payload: JSON.stringify({ v: fill(event.payload) }) }) + '\n\n';
          for (const stream of streams) stream.write(frame);
        }
        setTimeout(() => {
          if (reply.reject) { res.writeHead(500); res.end(JSON.stringify({ message: "Error invoking remote method '" + channel + "': " + reply.reject })); }
          else res.end(JSON.stringify({ v: fill(reply.value) }));
        }, reply.events?.length ? 100 : 0);
      });
    } else if (url.pathname === '/web-host/project-url' && url.searchParams.get('stage') !== 'nope') {
      res.end(JSON.stringify({ url: origin + '/?iterxWebHost=w#/stage/' + url.searchParams.get('stage') + '?path=' + encodeURIComponent(url.searchParams.get('path')) }));
    } else {
      res.writeHead(404).end('{}');
    }
  });
  let origin = '';
  server.listen(0, '127.0.0.1', () => {
    origin = 'http://127.0.0.1:' + server.address().port;
    const handshake = { kind: 'iterx-runtime', protocol, version, features, iterb, pid: process.pid, origin, token, apiBaseUrl, sessionDigest };
    mkdirSync(join(home, 'app'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, 'app', 'runtime.json'), JSON.stringify(handshake), { mode: 0o600 });
    appendFileSync(join(home, 'app', 'fake-starts.jsonl'), JSON.stringify({ entry: process.argv[1], argv: process.argv.slice(2), sessionDigest, pid: process.pid, cwd: process.cwd(), iterbHome: iterb.home }) + '\n');
    process.stdout.write(JSON.stringify(handshake) + '\n');
  });
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
});
`;

/** 随包 iterb 的运行身份（与 iterb runtimeInfo 同形）；digest 默认取 CLI 自带 iterb 的实现摘要。 */
export async function fakeIterbIdentity(digest) {
  const { runtimeInfo } = await import('@iterx/builder');
  const info = await runtimeInfo();
  return { package: info.package, apiVersion: info.apiVersion, implementation: { ...info.implementation, digest: digest ?? info.implementation.digest }, features: info.features };
}

export async function makeFakeRuntime({ version = '0.1.0', protocol = 3, iterbDigest } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'iterx-fake-runtime-'));
  const iterb = await fakeIterbIdentity(iterbDigest);
  // 版本与协议经环境传给子进程：manifest 与握手各自可控，才能测出两者不一致的分支。
  writeFileSync(join(dir, 'main.mjs'), MAIN.replace("process.env.FAKE_RUNTIME_VERSION", JSON.stringify(version)).replace('JSON.parse(process.env.FAKE_RUNTIME_ITERB_IDENTITY)', JSON.stringify(iterb)));
  writeFileSync(join(dir, 'runtime-manifest.json'), JSON.stringify({ schema: 'iterx.runtime-manifest/1', version, protocol, ...(protocol >= 2 ? { features: ['web-host', 'iterb'], iterb } : {}), node: '>=22', files: [] }));
  return {
    dir,
    starts(home) {
      try {
        return readFileSync(join(home, 'app', 'fake-starts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      } catch { return []; }
    },
    scriptIpc(home, replies) {
      mkdirSync(join(home, 'app'), { recursive: true });
      writeFileSync(join(home, 'app', 'fake-ipc.json'), JSON.stringify(replies));
    },
    ipcCalls(home) {
      try {
        return readFileSync(join(home, 'app', 'fake-ipc.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      } catch { return []; }
    },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}
