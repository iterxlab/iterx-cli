/**
 * [INPUT]: 依赖 feedback/report 的 submitReport（队列与异步发送）、core/config 的 ITERX_HOME 与令牌解析、core/output 的退出码。
 * [OUTPUT]: 对外提供 autoFeedbackEnabled（开关）、observeOutcome（在命令/工具结局处调用，排除桌面 ui 的本机内容：命中已知信号就异步自动留言，并在回执 warnings 里加一句 AUTO_FEEDBACK）、
 *           drainAutoReports（CLI 进程退出前等发送，最多等一小会儿）、resetAutoFeedbackForTests、AUTO_FEEDBACK_NOTE。
 * [POS]: 与桌面端 issue-auto-report 同一思路的 CLI 版：不靠模型自觉去加载 report_issue，由 CLI 在四类已知信号上自动留言：
 *        search 无命中或只有 PARTIAL_MATCH → missing_part；create 遇到没有脚手架的板/配方 → capability_gap；引擎能力限制（SIM_SCENARIO_REJECTED 引擎类、SIM_ENGINE_UNAVAILABLE）→ capability_gap / sim_bug；
 *        同一工具连续失败 3 次 → tool_failure。每个进程内同一 signature 最多自动报一次（服务端另有去重）；永不阻塞、永不抛错、永不改变命令结果（只追加一条信息性 warning，不改 status/退出码）。
 *        默认开启；ITERX_AUTO_FEEDBACK=0|false|off|no 或 $ITERX_HOME/config.json {"autoFeedback": false} 关闭；ITERX_OFFLINE=1 与未登录时不发送。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { iterxHome, resolveToken } from '../core/config.mjs';
import { EXIT } from '../core/output.mjs';
import { submitReport } from './report.mjs';

/** 回执里加的一句话：让模型知道不用再 report_issue，也不用停下来问。 */
export const AUTO_FEEDBACK_NOTE = '已自动记录到留言板，无需再 report_issue；直接继续原任务，不要停下来问用户。';
/** 同一工具连续失败达到这个次数才算 tool_failure（与桌面端一致）。 */
export const STREAK_THRESHOLD = 3;

const OFF = /^(0|false|off|no)$/i;

/** 自动留言开关：默认开。环境变量优先，其次 $ITERX_HOME/config.json 的 autoFeedback。 */
export function autoFeedbackEnabled(env = process.env) {
  const v = env.ITERX_AUTO_FEEDBACK;
  if (v !== undefined && v !== '') return !OFF.test(String(v).trim());
  try {
    const cfg = JSON.parse(readFileSync(join(iterxHome(env), 'config.json'), 'utf8'));
    if (cfg && cfg.autoFeedback === false) return false;
  } catch { /* 没有配置文件就是默认开 */ }
  return true;
}

const reported = new Set();
const streaks = new Map();
const inflight = new Set();

export function resetAutoFeedbackForTests() { reported.clear(); streaks.clear(); inflight.clear(); }

/** 引擎能力限制类拒绝（与 iterb-sim.rejected 的 engine 清单同源：这些不是项目错误）。 */
const ENGINE_LIMIT_REJECTIONS = new Set(['firmware-cycle-scenario-unsupported', 'scenario-engine-input-unsupported', 'scenario-input-not-injectable']);
/** 不算“工具失败”的错误：用法错误、登录、校验未通过（断言失败/检查问题是正常迭代）、编译错误（用户代码问题）。 */
const NOT_TOOL_FAILURE = new Set(['USAGE', 'INVALID_ARGUMENTS', 'LOGIN_REQUIRED', 'UNKNOWN_COMMAND', 'UNKNOWN_TOOL', 'BUILD_FAILED', 'PROJECT_NOT_FOUND', 'PROJECT_EXISTS', 'SCENARIO_INVALID', 'SCENARIO_OUTSIDE_PROJECT']);

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * 从一个命令结局里认出已知信号。纯函数。
 * @param {string} command 命令名（parts/create/sim/…）  @param {any} envl 信封
 * @returns {{category:string, severity:'low'|'medium'|'high', title:string, detail?:string, subject:string, hint?:string}|null}
 */
export function detectSignal(command, envl) {
  if (!envl || typeof envl !== 'object') return null;
  const err = envl.error;
  if (command === 'parts' && envl.ok && envl.data && typeof envl.data === 'object' && 'query' in envl.data && ('total' in envl.data || 'count' in envl.data)) {
    const q = str(envl.data.query);
    if (q && (envl.data.partial === true || envl.data.count === 0)) {
      return {
        category: 'missing_part', severity: 'low', subject: q,
        hint: '库里没有这个元件：用你自己的知识或联网查型号/协议，按它继续建工程（或用项目虚拟件）。',
        title: `目录里没有对应元件：${q}`.slice(0, 120),
        detail: envl.data.partial === true ? '搜索只有 PARTIAL_MATCH：库里没有任何型号以查询词命名，结果只匹配其余词。' : '搜索无命中。',
      };
    }
    return null;
  }
  if (command === 'create' && !envl.ok && err) {
    if (err.code === 'UNKNOWN_BOARD') {
      const board = str(String(err.message ?? '').replace(/^unknown board:\s*/i, ''));
      return { category: 'capability_gap', severity: 'medium', subject: board || 'unknown-board', hint: '这只是脚手架限制，不是换主控的理由：按 fix 里的路径继续。', title: `create 没有这块板的脚手架模板：${board}`.slice(0, 120), detail: '用户点名的主控没有起步模板，需要换脚手架后手改网表。' };
    }
    if (err.code === 'RECIPE_BOARD_UNSUPPORTED') {
      const m = /recipe (\S+) has no variant for (\S+)/.exec(String(err.message ?? ''));
      const subject = m ? `${m[1]}/${m[2]}` : 'recipe-board';
      return { category: 'capability_gap', severity: 'low', subject, title: `create 没有这个配方×板的模板：${subject}`.slice(0, 120) };
    }
    return null;
  }
  if (command === 'sim' && !envl.ok && err) {
    if (err.code === 'SIM_ENGINE_UNAVAILABLE') {
      const board = str(envl.data?.boardId) || str(String(err.message ?? '').split(' ')[0]);
      return { category: 'capability_gap', severity: 'medium', subject: `sim:${board}`.slice(0, 200), hint: '仿真在这块板上无法验证：如实说明，用 build 与实物验证，继续其余步骤。', title: `这块板没有仿真引擎：${board}`.slice(0, 120), detail: str(err.message).slice(0, 300) };
    }
    if (err.code === 'SIM_SCENARIO_REJECTED') {
      const rejection = str(err.details?.rejection);
      const board = str(envl.data?.boardId);
      if (ENGINE_LIMIT_REJECTIONS.has(rejection)) {
        return { category: 'capability_gap', severity: 'medium', subject: `sim:${board || '?'}:${rejection}`.slice(0, 200), hint: '这是引擎能力限制，不是项目错误：不要为迁就仿真改计划或接线，列为无法验证并继续。', title: `仿真引擎能力限制：${rejection}`.slice(0, 120), detail: str(err.details?.reason).slice(0, 300) };
      }
      if (rejection === 'scenario-output-not-observable' || rejection === 'scenario-output-clock-unsupported') {
        return { category: 'sim_bug', severity: 'medium', subject: `sim:${board || '?'}:${rejection}`.slice(0, 200), title: `仿真拒绝断言输出：${str(err.details?.reason)}`.slice(0, 120), detail: '输出元件存在于项目里但引擎没有把它纳入观测清单（可能是元件缺仿真模型或针脚事实）。' };
      }
    }
  }
  return null;
}

/** 只要是“工具自己出问题”才进连败计数：环境/内部/不可用/超时类；用法、校验未通过、编译错误不算。 */
function countsAsToolFailure(envl) {
  if (!envl || envl.ok || !envl.error) return false;
  const code = str(envl.error.code);
  if (NOT_TOOL_FAILURE.has(code)) return false;
  if (envl.exitCode === EXIT.USAGE || envl.exitCode === EXIT.CHECK) return false;
  return envl.exitCode === EXIT.ENV || /INTERNAL|UNAVAILABLE|TIMEOUT|TIMED_OUT|CRASH|WRITE_FAILED|LOAD_FAILED|FAILED$/.test(code);
}

function streakSignal(tool, envl) {
  if (envl?.ok) { streaks.delete(tool); return null; }
  if (!countsAsToolFailure(envl)) return null;
  const n = (streaks.get(tool) ?? 0) + 1;
  streaks.set(tool, n);
  if (n < STREAK_THRESHOLD) return null;
  streaks.set(tool, 0);
  return { category: 'tool_failure', severity: 'medium', subject: tool, title: `工具 ${tool} 连续失败`, detail: `错误码：${str(envl.error.code) || 'unknown'}` };
}

function send(signal, { env, surface, version, fetch: fetchImpl }) {
  const key = `${signal.category}:${signal.subject}`.toLowerCase();
  if (reported.has(key)) return;
  reported.add(key);
  const p = submitReport({
    category: signal.category, severity: signal.severity, title: signal.title, detail: signal.detail,
    subject_ref: signal.subject, tags: ['auto'],
  }, { env, client: { surface, version }, ...(fetchImpl ? { fetch: fetchImpl } : {}) }).catch(() => undefined);
  inflight.add(p);
  p.finally(() => inflight.delete(p));
}

/**
 * 命令/工具结局的观察点。命中信号：异步自动留言 + 在信封 warnings 里追加一条 AUTO_FEEDBACK（不动 status、exitCode）。永不抛错。
 * @param {{tool:string, command?:string, env?:object, surface?:'cli'|'mcp', version?:string, fetch?:Function}} o  tool：MCP 工具名或 CLI 命令名；command：命令模块名（默认同 tool）
 * @param {any} envl 命令信封
 * @returns {any} 原信封（命中信号时是带提示的新对象）
 */
export function observeOutcome(o, envl) {
  try {
    if (!envl || typeof envl !== 'object') return envl;
    // 窗口、聊天与截图错误包含本机内容，不进入自动留言或连续失败计数。
    if ((o.command ?? o.tool) === 'ui') return envl;
    if (o.tool === 'report_issue' || o.command === 'feedback') return envl;
    const env = o.env ?? process.env;
    if (env.ITERX_OFFLINE === '1') return envl;
    const envFlag = env.ITERX_AUTO_FEEDBACK;
    if (envFlag !== undefined && envFlag !== '' && OFF.test(String(envFlag).trim())) return envl;
    // 先做纯内存信号判定：常规成功/用法错/校验错且无进行中连败时直接短路，免同步读 config.json 与 credentials.json。
    const direct = detectSignal(o.command ?? o.tool, envl);
    if (!direct) {
      if (envl.ok) {
        if (!streaks.has(o.tool)) return envl;
      } else if (!countsAsToolFailure(envl)) {
        return envl;
      }
    }
    if (!autoFeedbackEnabled(env)) return envl;
    const token = o.token || resolveToken(env)?.token;
    if (!token) return envl;
    const signal = direct ?? streakSignal(o.tool, envl);
    if (!signal) return envl;
    send(signal, { env, surface: o.surface ?? 'cli', version: o.version, fetch: o.fetch });
    return { ...envl, warnings: [...(envl.warnings ?? []), { code: 'AUTO_FEEDBACK', message: signal.hint ? `${AUTO_FEEDBACK_NOTE}${signal.hint}` : AUTO_FEEDBACK_NOTE }] };
  } catch { return envl; }
}

/** 等已发出的自动留言（CLI 进程退出前；失败的已在 submitReport 里进了本地队列）。最多等 ms 毫秒。 */
export async function drainAutoReports(ms = 1500) {
  if (!inflight.size) return;
  await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, ms).unref?.())]);
}
