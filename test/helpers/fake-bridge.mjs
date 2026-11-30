/**
 * [INPUT]: 依赖 node:http、node:crypto、node:fs、node:path。
 * [OUTPUT]: 对外提供 DEFAULT_TOOLS、verificationReport、assemblyWindowRequiredReport、projectVerifyReply、createFakeWindowRecorder、defaultHandlers、startFakeBridge。
 * [POS]: test/helpers 的假桌面端桥接服务；ping 默认另声明 project.wiring-v2（wiringV2:false 模拟设计二之前的旧桌面端）；features 声明 window.record 时自动挂载有状态的 record.start/stop/status，旧桌面默认不挂载以保留精确 actions 兼容。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/**
 * test/helpers/fake-bridge：用 node:http 实现 SPEC 桌面端桥接协议的假桌面端，供各模块与 E2E 复用。
 *
 *   const fb = await startFakeBridge({ home, handlers: { build: (body) => ({ ok:true, ... }) } });
 *   // 已写入 <home>/bridge/desktop.json（0600），CLI 用 env { ITERX_HOME: home } 即可发现
 *   fb.requests  // [{action, body, headers}]
 *   await fb.close()  // 关闭并删除连接文件
 *
 * 默认 action：ping、project.open、build、flash、devices、sim.run、project.verify-report（passed；verificationRun 造其它结论）、tool.list、tool.run；
 * 当 features 含 'window.record' 时自动挂载有状态的 record.start、record.stop、record.status（也可经 createFakeWindowRecorder / handlers 自定）。
 * handler(body, req) 可返回完整信封、普通对象（包装为 ok(data)）、或 {__status, __envelope} 自定 HTTP 码；
 * handler 也可返回 {__progress:[...], envelope}，当客户端 Accept ndjson 时按行流式输出。
 * 未知 action → 404 UNKNOWN_ACTION；token 错误 → 401 UNAUTHORIZED。
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const okEnv = (data) => ({ ok: true, status: 'ok', data, error: null, warnings: [] });
const errEnv = (code, message, fix) => ({ ok: false, status: 'error', data: null, error: { code, message, ...(fix ? { fix } : {}) }, warnings: [] });

export const DEFAULT_TOOLS = [
  { name: 'echo', description: 'Echo args back' },
  { name: 'project.summary', description: 'Summarize the open project' },
];

/**
 * 桌面端 project.verify-report 的类型化运行（shared ProjectVerificationRunSchema）：报告带全部必需字段，非通过检查带原因码，
 * verdict_code 与 cli-core verificationDecision 同一取法。
 */
export function verificationRun(target, verdict, { checks, repeated } = {}) {
  const status = (s) => (s === 'passed' ? {} : { reasonCode: s === 'failed' ? 'CONSISTENCY_FAILED' : s === 'blocked' ? 'CONSISTENCY_UNPROVEN' : s === 'partial' ? 'BEHAVIOR_NOT_REQUESTED' : 'OUTPUT_NOT_OBSERVABLE' });
  const list = checks ?? [{ check: 'consistency', status: verdict, summary: `${verdict} 说明`, ...status(verdict) }];
  const count = (s) => list.filter((c) => c.status === s).length;
  const code = verdict === 'passed' ? 'PROJECT_VERIFICATION_PASSED'
    : repeated ? (repeated.code === 'REPEATED_FAILURE_REFUSED' ? 'PROJECT_VERIFICATION_REPEATED_FAILURE_REFUSED' : 'PROJECT_VERIFICATION_REPEATED_FAILURE_STOP')
      : list.some((c) => c.reasonCode === 'ASSERTION_PROPERTY_UNKNOWN') ? 'PROJECT_VERIFICATION_ASSERTION_PROPERTY_UNKNOWN'
        : `PROJECT_VERIFICATION_${verdict.toUpperCase()}`;
  return {
    execution: 'completed',
    report: {
      kind: 'iterx_project_verification', project_path: '/p', target, input_digest: `sha256:${'b'.repeat(64)}`,
      requested_require_simulation_change: null, effective_verification_mode: null, actual_run: false, conclusive_for_input: false, reuseEligible: true,
      requested_checks: list.map((c) => c.check), scope: { target_files: [], out_of_target_files: [], statement: '范围说明' }, verdict,
      summary: { passed: count('passed'), failed: count('failed'), blocked: count('blocked'), partial: count('partial'), ...(count('unverifiable') ? { unverifiable: count('unverifiable') } : {}) },
      ...(repeated ? { repeated_failure: repeated } : {}),
      checks: list, verdict_code: code, verdict_message: `${verdict} 说明`,
    },
  };
}

export function defaultHandlers(state) {
  return {
    ping: () => okEnv({ pong: true, appVersion: state.appVersion, actions: state.actions ?? Object.keys(defaultHandlers({})), features: state.features }),
    'project.open': (b) => okEnv({ opened: b.path }),
    build: (b) => okEnv({ path: b.path, receipt: { boardId: 'esp32-s3-devkitc-1' } }),
    flash: (b) => okEnv({ path: b.path, port: b.port ?? 'auto', flashed: true }),
    devices: () => okEnv({ devices: [] }),
    'sim.run': (b) => okEnv({ path: b.path, durationMs: b.durationMs ?? 1000, passed: true }),
    'project.verify-report': (b) => okEnv({ path: b.path, target: b.target, run: verificationRun(b.target, 'passed'), changedFiles: [] }),
    'tool.list': () => okEnv({ tools: DEFAULT_TOOLS }),
    'tool.run': (b) => {
      if (!DEFAULT_TOOLS.some((t) => t.name === b.name)) return { __status: 404, __envelope: errEnv('TOOL_NOT_FOUND', `no tool named ${b.name}`) };
      return { __progress: [{ step: 'start', tool: b.name }], envelope: okEnv({ tool: b.name, args: b.args, projectPath: b.projectPath ?? null }) };
    },
  };
}

/**
 * 有状态的假桌面窗口录屏动作（返回字段与 IterxCliBridgeRecordStatusDataSchema / IterxCliBridgeRecordStopDataSchema 严格一致）。
 * 只在 startFakeBridge({ features: ['window.record'] }) 或调用方显式挂载时注入，不改变默认假桥接的 actions 列表。
 */
export function createFakeWindowRecorder(fallbackDir = '/tmp/iterx-fake') {
  let active = null;
  return {
    'record.start': (b) => {
      if (active) {
        return {
          __status: 200,
          __envelope: {
            ok: false,
            status: 'error',
            data: null,
            error: {
              code: 'RECORD_ALREADY_ACTIVE',
              message: `window recording is already active (${active.outputPath})`,
              fix: 'iterx record stop',
            },
            warnings: [],
            exitCode: 1,
          },
        };
      }
      const width = b.width ?? 1280;
      const height = b.height ?? 720;
      const fps = b.fps ?? 30;
      const windowId = b.windowId ?? 1;
      const outputPath = b.outputPath ?? (b.path ? join(b.path, 'exports', 'recordings', 'iterx-fake.mp4') : join(fallbackDir, 'recordings', 'iterx-fake.mp4'));
      active = { outputPath, windowId, fps, width, height, startedAt: Date.now() };
      return okEnv({
        recording: true,
        outputPath,
        windowId,
        fps,
        srcWidth: width,
        srcHeight: height,
        outputWidth: width,
        outputHeight: height,
        startedAt: active.startedAt,
        elapsedMs: 0,
        encodedFrames: 0,
        compositorFrames: 0,
        droppedFrames: 0,
      });
    },
    'record.status': () => {
      if (!active) return okEnv({ recording: false });
      return okEnv({
        recording: true,
        outputPath: active.outputPath,
        windowId: active.windowId,
        fps: active.fps,
        srcWidth: active.width,
        srcHeight: active.height,
        outputWidth: active.width,
        outputHeight: active.height,
        startedAt: active.startedAt,
        elapsedMs: 250,
        encodedFrames: 15,
        compositorFrames: 16,
        droppedFrames: 0,
      });
    },
    'record.stop': () => {
      if (!active) {
        return {
          __status: 200,
          __envelope: {
            ok: false,
            status: 'error',
            data: null,
            error: {
              code: 'RECORD_NOT_ACTIVE',
              message: 'no window recording is currently active',
              fix: 'iterx record start',
            },
            warnings: [],
            exitCode: 1,
          },
        };
      }
      const done = active;
      active = null;
      return okEnv({
        recording: false,
        outputPath: done.outputPath,
        width: done.width,
        height: done.height,
        fps: done.fps,
        durationMs: 1200,
        encodedFrames: 36,
        compositorFrames: 36,
        droppedFrames: 0,
        sizeBytes: 204800,
      });
    },
  };
}

/**
 * @param {{home?:string, token?:string, pid?:number, appVersion?:string, features?:string[], handlers?:Record<string,Function>, writeFile?:boolean, delayMs?:number}} [opts]
 * features：ping 声明的能力（如 ['flash.artifact']、['window.record']），供 CLI 能力协商测试。
 */
export async function startFakeBridge(opts = {}) {
  // 当前桌面端都按接线 v2 读写项目：默认声明 project.wiring-v2；wiringV2:false 模拟设计二之前的旧桌面端
  const state = { appVersion: opts.appVersion ?? '0.0.0-fake', features: [...(opts.features ?? []), ...(opts.wiringV2 === false ? [] : ['project.wiring-v2'])] };
  const token = opts.token ?? randomBytes(32).toString('hex');
  const recordHandlers = state.features.includes('window.record') ? createFakeWindowRecorder(opts.home) : {};
  const handlers = { ...defaultHandlers(state), ...recordHandlers, ...(opts.handlers ?? {}) };
  state.actions = Object.keys(handlers); // ping 声明的 actions 含自定义 handler（如 auth.*）
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const send = (status, env) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(env)); };
      const m = /^\/v1\/(.+)$/.exec(req.url ?? '');
      if (req.method !== 'POST' || !m) return send(404, errEnv('NOT_FOUND', 'use POST /v1/<action>'));
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, errEnv('UNAUTHORIZED', 'bad bridge token'));
      const action = decodeURIComponent(m[1]);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, errEnv('BAD_JSON', 'body must be JSON')); }
      requests.push({ action, body, headers: req.headers });
      const h = handlers[action];
      if (!h) return send(404, errEnv('UNKNOWN_ACTION', `unknown action: ${action}`));
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      let out;
      try { out = await h(body, req); } catch (e) { return send(500, errEnv('INTERNAL', e.message)); }
      if (out && out.__progress) {
        if (String(req.headers.accept ?? '').includes('ndjson')) {
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          for (const p of out.__progress) res.write(JSON.stringify({ progress: p }) + '\n');
          res.end(JSON.stringify(out.envelope) + '\n');
          return;
        }
        out = out.envelope;
      }
      if (out && out.__envelope) return send(out.__status ?? 200, out.__envelope);
      if (out && typeof out.ok === 'boolean') return send(out.ok ? 200 : 400, out);
      return send(200, okEnv(out ?? null));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = /** @type {any} */ (server.address()).port;
  let file = null;
  if (opts.home && opts.writeFile !== false) {
    const dir = join(opts.home, 'bridge');
    mkdirSync(dir, { recursive: true });
    file = join(dir, 'desktop.json');
    writeFileSync(file, JSON.stringify({ version: 1, pid: opts.pid ?? process.pid, port, token, appVersion: state.appVersion, startedAt: new Date().toISOString() }), { mode: 0o600 });
  }
  return {
    port, token, requests, file, server,
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
      if (file) rmSync(file, { force: true });
    },
  };
}
