/**
 * [INPUT]: 依赖 bridge/client 的本机连接和回环请求、bridge/args 的 JSON 参数入口与桌面动作目录。
 * [OUTPUT]: 提供 iterx ui control。chat.wait 按窗口、角色、会话和回合等候终态。
 * [POS]: CLI 与 MCP 共用桌面操控入口。每个请求锁定同一个应用连接，写操作不重发，聊天只轮询只读状态。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { parse, readPayload, timeoutFlag, usage } from '../bridge/args.mjs';
import { discover, post } from '../bridge/client.mjs';
import { UI_ACTIONS } from '../core/desktop-help.mjs';
import { EXIT, fail } from '../core/output.mjs';
import { COMMAND_META } from './meta.mjs';

export const command = COMMAND_META.ui;
const ACTION = 'ui.control';
const MAX_TIMEOUT_MS = 600_000;
// 切换画布时主进程会短暂繁忙。只延长首次探测，绝不重放已送出的动作。
const DISCOVERY_TIMEOUT_MS = 10_000;
const POLL_MS = 500;
const CHECK_CHAT = 'Check the original window and chat status before another action. Do not repeat the send.';
const flags = { args: { type: 'string' }, 'args-file': { type: 'string' }, window: { type: 'string' }, timeout: { type: 'string' } };

function validateWait(windowId, args) {
  if (!windowId || ![args.threadId, args.turnId].every((v) => typeof v === 'string' && v.trim()))
    return usage('chat.wait needs --window and the threadId and turnId returned by chat.send', command.usage);
  if (Object.keys(args).some((k) => !['target', 'threadId', 'turnId'].includes(k)) ||
      (args.target !== undefined && !['main', 'evan'].includes(args.target)))
    return usage('chat.wait accepts threadId, turnId and optional target (main or evan)', command.usage);
  return null;
}

/** 不把另一回合的话、仍在等待审批的回合或流式中间结果报成完成。 */
function terminal(result, windowId, args) {
  const value = result.data;
  if (!value || value.status === 'mismatch' || value.windowId !== windowId ||
      value.threadId !== args.threadId || value.turnId !== args.turnId || value.target !== args.target)
    return fail('CHAT_TURN_MISMATCH', 'The active chat does not match the requested window and turn.', { fix: CHECK_CHAT });
  const evidence = { data: value, fix: CHECK_CHAT };
  if (value.pendingApproval || value.status === 'pending_approval')
    return fail('CHAT_PENDING_APPROVAL', 'The desktop is waiting for a user decision.', {
      data: value, fix: 'Ask the user to review the request in the desktop, then wait for this same turn again.',
    });
  if (value.status === 'stopped') return fail('CHAT_TURN_STOPPED', 'The turn stopped.', evidence);
  if (value.status === 'failed' || value.error) return fail('CHAT_TURN_FAILED', 'The turn failed.', evidence);
  if (value.status === 'worked' && !value.streaming && !value.pendingToolWork) return result;
  return null;
}

async function waitForTurn(ctx, connection, { windowId, args, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  const target = { ...args, target: args.target ?? 'main' };
  const cancelled = () => fail('CANCELLED', 'Stopped observing the desktop turn.', { fix: CHECK_CHAT });
  while (Date.now() < deadline) {
    if (ctx.signal?.aborted) return cancelled();
    const remaining = Math.max(1, deadline - Date.now());
    const result = await post(connection, ACTION, {
      action: 'chat.status', windowId, args: target, timeoutMs: remaining,
    }, { timeoutMs: remaining, signal: ctx.signal });
    if (ctx.signal?.aborted) return cancelled();
    if (!result.ok && ['BRIDGE_TIMEOUT', 'UI_CONTROL_TIMEOUT'].includes(result.error?.code)) break;
    if (!result.ok) return result;
    const done = terminal(result, windowId, target);
    if (done) return done;
    ctx.onProgress?.({ phase: 'chat.wait', message: result.data.status });
    try {
      await sleep(Math.min(POLL_MS, deadline - Date.now()), undefined, { signal: ctx.signal });
    } catch (error) {
      if (ctx.signal?.aborted) return cancelled();
      throw error;
    }
  }
  return fail('CHAT_WAIT_TIMEOUT', 'The observation deadline expired. The turn may still be running.', {
    data: { windowId, ...target }, fix: 'Wait again with the same windowId, target, threadId and turnId. Do not resend.',
  });
}

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, flags);
  const [sub, action, ...extra] = positionals;
  if (sub !== 'control' || !UI_ACTIONS.includes(action) || extra.length)
    return usage('expected control followed by one desktop UI action (see iterx help ui)', command.usage);
  const unknown = Object.keys(values).find((k) => !Object.hasOwn(flags, k) && !['json', 'cwd', 'verbose'].includes(k));
  if (unknown) return usage('unknown UI option: --' + unknown, command.usage);
  const windowId = values.window === undefined ? undefined : Number(values.window);
  if (windowId !== undefined && (!Number.isSafeInteger(windowId) || windowId < 1))
    return usage('--window needs a positive integer', command.usage);
  const timeoutMs = timeoutFlag(values.timeout, action === 'chat.wait' ? 60_000 : 30_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
    return usage('--timeout must be 1ms to 10m (bare numbers are milliseconds)', command.usage);
  const read = await readPayload(ctx, values, command.usage);
  if (read.error) return usage('provide a single readable JSON object via --args or --args-file', command.usage);
  const args = read.payload ?? {};
  if (action === 'chat.wait') {
    const issue = validateWait(windowId, args);
    if (issue) return issue;
  }
  const bridge = await discover({ env: ctx.env, signal: ctx.signal, timeoutMs: Math.min(timeoutMs, DISCOVERY_TIMEOUT_MS) });
  if (!bridge.ok) return bridge;
  if (!bridge.data.features.includes(ACTION) || !bridge.data.actions?.includes(ACTION))
    return fail('DESKTOP_TOO_OLD', 'This desktop does not advertise ui.control.', { exit: EXIT.ENV, fix: 'Update and restart the IterxAI desktop app.' });

  // 固定本次 ping 校验过的连接。中途切换应用时，旧窗口编号不能误投到新实例。
  const request = { action, windowId, args, timeoutMs };
  if (action === 'chat.wait') return waitForTurn(ctx, bridge._conn, request);
  const result = await post(bridge._conn, ACTION, request, { timeoutMs: timeoutMs + 1000, signal: ctx.signal });
  if (!result.ok) {
    if (action === 'chat.send' && result.error.code !== 'UI_CONTROL_DISABLED') result.error.fix = CHECK_CHAT;
    else if (!result.error.fix || result.error.code === 'BRIDGE_TIMEOUT')
      result.error.fix = 'Check the original window and current UI state before another action.';
  }
  return result;
}
