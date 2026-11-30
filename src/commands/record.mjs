/**
 * [INPUT]: 依赖 bridge/client 的 discover/call、bridge/desktop 的 connectDesktop/realPath、bridge/args 的参数解析、project/load 的项目根查找、core/output 的信封构造。
 * [OUTPUT]: 对外提供 WINDOW_RECORD_FEATURE、command、run(ctx)：`iterx record start|stop|status`。
 * [POS]: commands 的桌面窗口高清无弹窗录屏入口；经桥接调用桌面端 window-recorder（record.start / record.stop / record.status），要求对端声明能力 window.record。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { resolve } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { call, discover } from '../bridge/client.mjs';
import { connectDesktop, realPath } from '../bridge/desktop.mjs';
import { parse, usage } from '../bridge/args.mjs';
import { ok, fail, EXIT } from '../core/output.mjs';
import { findProjectRoot } from '../project/load.mjs';

export const WINDOW_RECORD_FEATURE = 'window.record';

const SUBCOMMANDS = ['start', 'stop', 'status'];
const START_ONLY_FLAGS = ['out', 'project', 'window', 'fps', 'crf', 'bitrate', 'width', 'height', 'crop', 'no-launch', 'wait-timeout'];

export const command = {
  name: 'record',
  summary: 'Record an IterxAI desktop window to HD MP4/WebM without OS screen-capture prompts',
  usage: [
    'iterx record start [--out <file>] [--project <dir>] [--window <id>] [--fps <10-60>] [--crf <0-35>] [--bitrate <str>] [--width <160-3840>] [--height <160-2160>] [--crop <selector>] [--no-launch] [--wait-timeout <ms>] [--json]',
    'iterx record stop [--json]',
    'iterx record status [--json]',
  ].join('\n'),
  subcommands: SUBCOMMANDS,
};

/* ------------------------------------------------------------------ *
 * 参数严格校验与桥接能力判定
 * ------------------------------------------------------------------ */

function strictInt(raw, flag, min, max) {
  if (raw === undefined) return { value: undefined };
  const text = String(raw).trim();
  const rangeDesc = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
  if (!/^-?\d+$/.test(text)) {
    return { error: usage(`${flag} must be an integer ${rangeDesc} (got ${JSON.stringify(raw)})`, command.usage) };
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { error: usage(`${flag} must be an integer ${rangeDesc} (got ${raw})`, command.usage) };
  }
  return { value };
}

function strictTrimmedString(raw, flag, maxLength) {
  if (raw === undefined) return { value: undefined };
  const value = String(raw).trim();
  if (!value || value.length > maxLength) {
    return { error: usage(`${flag} must be a non-empty string of at most ${maxLength} characters`, command.usage) };
  }
  return { value };
}

/** 能力协商只认 ping 声明的 feature（桌面端合同里 window.record 与三个录屏动作同时出现）。 */
function supportsWindowRecord(bridgeData) {
  return Boolean(bridgeData?.features?.includes(WINDOW_RECORD_FEATURE));
}

function desktopTooOld() {
  return fail(
    'DESKTOP_TOO_OLD',
    'the running IterxAI desktop app does not support window recording (missing feature window.record)',
    { fix: 'Update and restart the IterxAI desktop app', exit: EXIT.ENV },
  );
}

/* ------------------------------------------------------------------ *
 * 子命令执行：start / stop / status
 * ------------------------------------------------------------------ */

async function runStart(ctx, values) {
  const windowParsed = strictInt(values.window, '--window', 1, Number.MAX_SAFE_INTEGER);
  if (windowParsed.error) return windowParsed.error;
  const fpsParsed = strictInt(values.fps, '--fps', 10, 60);
  if (fpsParsed.error) return fpsParsed.error;
  const crfParsed = strictInt(values.crf, '--crf', 0, 35);
  if (crfParsed.error) return crfParsed.error;
  const widthParsed = strictInt(values.width, '--width', 160, 3840);
  if (widthParsed.error) return widthParsed.error;
  const heightParsed = strictInt(values.height, '--height', 160, 2160);
  if (heightParsed.error) return heightParsed.error;
  const waitParsed = strictInt(values['wait-timeout'], '--wait-timeout', 1, Number.MAX_SAFE_INTEGER);
  if (waitParsed.error) return waitParsed.error;
  const bitrateParsed = strictTrimmedString(values.bitrate, '--bitrate', 32);
  if (bitrateParsed.error) return bitrateParsed.error;
  const cropParsed = strictTrimmedString(values.crop, '--crop', 512);
  if (cropParsed.error) return cropParsed.error;

  const waitMs = waitParsed.value ?? 20_000;
  /** @type {Record<string, any>} */
  const body = {};

  if (values.out !== undefined) {
    if (!String(values.out).trim()) return usage('--out must be a non-empty file path', command.usage);
    body.outputPath = resolve(ctx.cwd, values.out);
  }

  if (values.project !== undefined) {
    if (!String(values.project).trim()) return usage('--project must be a non-empty directory path', command.usage);
    const proj = resolve(ctx.cwd, values.project);
    if (!existsSync(proj)) {
      return fail('PATH_NOT_FOUND', `no such project directory: ${proj}`, {
        fix: 'iterx create <dir>  (or pass an existing project path)',
        exit: EXIT.ERROR,
      });
    }
    if (!statSync(proj).isDirectory()) {
      return fail('NOT_A_DIRECTORY', `${proj} is not a directory`, {
        fix: 'pass an IterxAI project directory to --project <dir>',
        exit: EXIT.ERROR,
      });
    }
    body.path = realPath((await findProjectRoot(proj)) ?? proj);
  } else if (windowParsed.value === undefined) {
    const foundRoot = await findProjectRoot(ctx.cwd);
    if (foundRoot) body.path = realPath(foundRoot);
  }

  if (windowParsed.value !== undefined) body.windowId = windowParsed.value;
  if (fpsParsed.value !== undefined) body.fps = fpsParsed.value;
  if (crfParsed.value !== undefined) body.crf = crfParsed.value;
  if (bitrateParsed.value !== undefined) body.bitrate = bitrateParsed.value;
  if (widthParsed.value !== undefined) body.width = widthParsed.value;
  if (heightParsed.value !== undefined) body.height = heightParsed.value;
  if (cropParsed.value !== undefined) body.cropSelector = cropParsed.value;

  const desktop = await connectDesktop({
    env: ctx.env,
    noLaunch: Boolean(values['no-launch']),
    wait: true,
    waitMs,
    retry: 'iterx record start',
  });
  if (!desktop.ok) return desktop;

  const bridge = await discover({ env: ctx.env, signal: ctx.signal });
  if (!bridge.ok) return bridge;
  if (!supportsWindowRecord(bridge.data)) return desktopTooOld();

  const res = await call('record.start', body, { env: ctx.env, timeoutMs: 30_000, signal: ctx.signal });
  if (!res.ok) return res;
  const d = res.data ?? {};
  const text = `recording window ${d.windowId ?? '?'} at ${d.fps ?? '?'} fps → ${d.outputPath ?? '(auto)'}`;
  return ok({ ...d, text }, res.warnings);
}

async function runStop(ctx) {
  const bridge = await discover({ env: ctx.env, signal: ctx.signal });
  if (!bridge.ok) return bridge;
  if (!supportsWindowRecord(bridge.data)) return desktopTooOld();

  const res = await call('record.stop', {}, { env: ctx.env, timeoutMs: 30_000, signal: ctx.signal });
  if (!res.ok) return res;
  const d = res.data ?? {};
  const text = `saved recording ${d.outputPath} (${d.width}x${d.height} @ ${d.fps} fps, ${d.encodedFrames} frames, ${d.durationMs}ms, ${d.sizeBytes} bytes)`;
  return ok({ ...d, text }, res.warnings);
}

async function runStatus(ctx) {
  const bridge = await discover({ env: ctx.env, signal: ctx.signal });
  if (!bridge.ok) return bridge;
  if (!supportsWindowRecord(bridge.data)) return desktopTooOld();

  const res = await call('record.status', {}, { env: ctx.env, timeoutMs: 10_000, signal: ctx.signal });
  if (!res.ok) return res;
  const d = res.data ?? {};
  const text = d.recording
    ? `recording active: window ${d.windowId ?? '?'} @ ${d.fps ?? '?'} fps → ${d.outputPath ?? '?'} (${d.encodedFrames ?? 0} frames, ${d.elapsedMs ?? 0}ms)`
    : 'not recording';
  return ok({ ...d, text }, res.warnings);
}

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    out: { type: 'string', short: 'o' },
    project: { type: 'string' },
    window: { type: 'string' },
    fps: { type: 'string' },
    crf: { type: 'string' },
    bitrate: { type: 'string' },
    width: { type: 'string' },
    height: { type: 'string' },
    crop: { type: 'string' },
    'no-launch': { type: 'boolean' },
    'wait-timeout': { type: 'string' },
  });

  const [sub, ...extra] = positionals;
  if (!sub) return usage('missing subcommand (expected start, stop, or status)', command.usage);
  if (!SUBCOMMANDS.includes(sub)) return usage(`unknown record subcommand: ${sub}`, command.usage);
  if (extra.length) return usage(`unexpected argument "${extra[0]}"`, command.usage);

  if (sub !== 'start') {
    const badFlag = START_ONLY_FLAGS.find((k) => values[k] !== undefined);
    if (badFlag) return usage(`--${badFlag} is only valid with "iterx record start"`, command.usage);
  }

  if (sub === 'start') return runStart(ctx, values);
  if (sub === 'stop') return runStop(ctx);
  return runStatus(ctx);
}
