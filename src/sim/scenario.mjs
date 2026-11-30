/**
 * [INPUT]: 依赖 ./yaml.mjs 的 parseYaml（serial 键保留源文本），node:fs。
 * [OUTPUT]: 对外提供 parseDuration、loadScenarioFile、normalizeScenario、INPUT_SYNTAX、levelOf。
 * [POS]: sim 的旧场景格式层（0.8 及以前的 YAML/JSON 场景）：只做读取与规范化，交给 legacy-scenario.mjs 转成 SimScenarioPlan；判定不在这里。未知键（含 `__proto__`）一律拒绝。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
/**
 * sim/scenario —— 仿真场景（"硬件单元测试"）的加载、校验与断言求值。
 * 场景文件 sim/*.yaml|*.json：
 *   name: blink
 *   duration: 3s
 *   steps:
 *     - at: 0
 *       expect: { serial: "ready", within: 500ms }
 *     - at: 1s
 *       input: { button: SW1, action: press }     # press|release|click(+hold)；或 { pin: D2, value: 0 } / { analog: A0, volts: 1.2 } / { serial: "cmd" }
 *     - at: 1.2s
 *       expect: { gpio: { D13: 1 }, within: 300ms }
 *     - at: 2s
 *       snapshot: true
 * 语义：serial 为子串或 "/regex/flags"，在 [at, at+within] 窗口内出现的串口文本中匹配（未给 within 则到运行结束）；
 * gpio 在窗口内任一时刻电平相等即通过（未给 within 则精确取 at 时刻电平）。
 */
import { readFileSync } from 'node:fs';
import { parseYaml } from './yaml.mjs';

/** "5s" / "200ms" / "1.5" (秒) / 数字(ms 若含 ms 后缀) → 毫秒 */
export function parseDuration(value, fallbackMs = null) {
  if (value === undefined || value === null || value === '') return fallbackMs;
  if (typeof value === 'number') return Number.isFinite(value) && value < 100 ? value * 1000 : NaN; // 无单位 >= 100 有歧义

  const m = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*(ms|s|us|m)?\s*$/i.exec(String(value));
  if (!m) return NaN;
  const n = Number(m[1]);
  if (!m[2] && n >= 100) return NaN; // "5000" 有歧义（秒还是毫秒？）→ 调用方报错，要求写 5s / 5000ms
  const unit = (m[2] ?? 's').toLowerCase();
  return unit === 'ms' ? n : unit === 'us' ? n / 1000 : unit === 'm' ? n * 60000 : n * 1000;
}

/** @param {string} file @returns {{name:string, durationMs:number|null, steps:any[]}} */
export function loadScenarioFile(file) {
  const text = readFileSync(file, 'utf8');
  // serial 文本（输入与期望）保留源文本：`serial: 007` / `serial: yes` 不被当成数字/布尔
  const raw = /\.json$/i.test(file) ? JSON.parse(text) : parseYaml(text, { rawKeys: ['serial'] });
  return normalizeScenario(raw, file);
}

const TOP_KEYS = ['name', 'description', 'duration', 'durationMs', 'steps', 'expect'];
const STEP_KEYS = ['at', 'input', 'expect', 'snapshot', 'name', 'note', 'description'];
const EXPECT_KEYS = ['serial', 'gpio', 'telemetry', 'within'];
const INPUT_KEYS = {
  button: ['button', 'action', 'pressed', 'press', 'hold'],
  pin: ['pin', 'value'],
  analog: ['analog', 'volts'],
  serial: ['serial'],
};
export const INPUT_SYNTAX = '{button: SW1, action: press|release|click[, hold: 200ms]} | {pin: D2, value: 0|1} | {analog: A0, volts: 1.2} | {serial: "text"}';

/** 未知键一律拒绝：静默忽略会让 `pressed: false` 这类写法退化成默认动作，场景"通过"却测的不是想测的东西。 */
function rejectUnknown(obj, allowed, where, hint) {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) throw scenarioError(`${where}: unknown key${extra.length > 1 ? 's' : ''} ${extra.map((k) => `"${k}"`).join(', ')} (allowed: ${allowed.join(', ')})${hint ? `; ${hint}` : ''}`);
}

export function normalizeScenario(raw, source = 'scenario') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw scenarioError(`${source}: scenario must be a mapping with "steps"`);
  rejectUnknown(raw, TOP_KEYS, source);
  let steps = raw.steps ?? [];
  if (!Array.isArray(steps)) throw scenarioError(`${source}: "steps" must be a list`);
  // Shorthand: top-level `expect: [ {serial: ...}, ... ]` == steps at t=0 checked until the end of the run.
  if (raw.expect !== undefined) {
    if (!Array.isArray(raw.expect)) throw scenarioError(`${source}: top-level "expect" must be a list (or use "steps")`);
    steps = [...steps, ...raw.expect.map((e) => ({ at: 0, expect: e }))];
  }
  if (!steps.length) throw scenarioError(`${source}: scenario has no "steps" (nothing to assert)`);
  const durationMs = raw.durationMs !== undefined && raw.duration === undefined ? Number(raw.durationMs) : parseDuration(raw.duration, null);
  if (Number.isNaN(durationMs)) throw scenarioError(`${source}: bad duration "${raw.duration}" (use e.g. 5s or 500ms)`);
  const out = steps.map((step, i) => {
    const where = `${source}: step ${i + 1}`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw scenarioError(`${where} must be a mapping`);
    rejectUnknown(step, STEP_KEYS, where);
    const at = parseDuration(step.at, 0);
    if (Number.isNaN(at)) throw scenarioError(`${where} bad "at" value "${step.at}"`);
    const n = { index: i, at };
    if (step.input !== undefined) n.input = normalizeInput(step.input, where);
    if (step.expect !== undefined) n.expect = normalizeExpect(step.expect, where);
    if (step.snapshot) n.snapshot = step.snapshot === true ? `t${at}` : String(step.snapshot);
    return n;
  }).sort((a, b) => a.at - b.at || a.index - b.index);
  return { name: String(raw.name ?? source), durationMs, steps: out };
}

function normalizeExpect(e, where) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw scenarioError(`${where} expect must be a mapping like {serial: "ready", within: 500ms}`);
  rejectUnknown(e, EXPECT_KEYS, `${where} expect`);
  if (e.serial === undefined && e.gpio === undefined && e.telemetry === undefined) throw scenarioError(`${where} expect needs serial, gpio or telemetry`);
  const within = parseDuration(e.within, null);
  if (Number.isNaN(within)) throw scenarioError(`${where} bad "within" value "${e.within}"`);
  const out = { within };
  if (e.serial !== undefined) out.serial = Array.isArray(e.serial) ? e.serial.map(String) : [String(e.serial)];
  if (e.gpio !== undefined) {
    if (!e.gpio || typeof e.gpio !== 'object' || Array.isArray(e.gpio)) throw scenarioError(`${where} expect.gpio must map pin → level`);
    out.gpio = Object.fromEntries(Object.entries(e.gpio).map(([k, v]) => [k, levelOf(v)]));
  }
  if (e.telemetry !== undefined) out.telemetry = e.telemetry;
  return out;
}

/** 布尔开关（pressed/press）：只接受明确的真假值，其它值报错而不是当作"按下"。 */
function boolOf(v, where, key) {
  if (v === true || /^(true|yes|on|1)$/i.test(String(v))) return true;
  if (v === false || /^(false|no|off|0)$/i.test(String(v))) return false;
  throw scenarioError(`${where} input.${key} must be true or false (got "${v}")`);
}

function normalizeInput(input, where) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw scenarioError(`${where} input must be a mapping: ${INPUT_SYNTAX}`);
  const kinds = Object.keys(INPUT_KEYS).filter((k) => input[k] !== undefined);
  if (kinds.length === 0) throw scenarioError(`${where} input needs button, pin, analog or serial: ${INPUT_SYNTAX}`);
  if (kinds.length > 1) throw scenarioError(`${where} input mixes ${kinds.join(' + ')}; use one input per step: ${INPUT_SYNTAX}`);
  const kind = kinds[0];
  rejectUnknown(input, INPUT_KEYS[kind], `${where} input`, `syntax: ${INPUT_SYNTAX}`);
  if (kind === 'button') {
    // `pressed: true|false`（以及旧写法 `press: bool`）是 action 的别名；与 action 同时给出且矛盾时报错。
    let implied = null;
    for (const key of ['pressed', 'press']) {
      if (input[key] === undefined) continue;
      const a = boolOf(input[key], where, key) ? 'press' : 'release';
      if (implied && implied !== a) throw scenarioError(`${where} input has conflicting "pressed"/"press" values`);
      implied = a;
    }
    const given = input.action === undefined ? null : String(input.action).toLowerCase();
    if (given !== null && !['press', 'release', 'click'].includes(given)) throw scenarioError(`${where} button action must be press|release|click (got "${input.action}")`);
    if (given && implied && !(given === implied || (given === 'click' && implied === 'press'))) {
      throw scenarioError(`${where} input says action: ${given} but ${input.pressed !== undefined ? 'pressed' : 'press'}: ${implied === 'press'}; keep only "action"`);
    }
    const action = given ?? implied ?? 'press';
    if (input.hold !== undefined && action !== 'click') throw scenarioError(`${where} "hold" only applies to action: click (press/release are separate steps)`);
    const holdMs = parseDuration(input.hold, 100);
    if (Number.isNaN(holdMs)) throw scenarioError(`${where} bad "hold" value "${input.hold}" (use e.g. 200ms)`);
    return { button: String(input.button), action, holdMs };
  }
  if (kind === 'pin') return { pin: String(input.pin), value: levelOf(input.value ?? 1) };
  if (kind === 'analog') return { analog: String(input.analog), volts: voltsOf(input.volts, where) };
  return { serial: String(input.serial) };
}

/** 模拟输入电压：0–5 V 的有限数（ADC 以 5 V AVCC 为参考）。 */
function voltsOf(v, where) {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').replace(/\s*v$/i, ''));
  if (v === undefined || v === null || v === '' || !Number.isFinite(n) || n < 0 || n > 5) throw scenarioError(`${where} input.volts must be a number from 0 to 5 (got "${v}")`);
  return n;
}

export function levelOf(v) {
  if (v === true || v === 1 || /^(1|high|on|true)$/i.test(String(v))) return 1;
  if (v === false || v === 0 || /^(0|low|off|false)$/i.test(String(v))) return 0;
  throw scenarioError(`bad level "${v}" (use 0/1/low/high)`);
}

function scenarioError(msg) {
  const e = new Error(msg);
  e.code = 'SCENARIO_INVALID';
  return e;
}
