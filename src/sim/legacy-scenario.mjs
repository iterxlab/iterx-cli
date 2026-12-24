/**
 * [INPUT]: 依赖 ./scenario.mjs 的旧 YAML/JSON 场景规范化结果（steps[{at, input?, expect?, snapshot?}]、durationMs）。
 * [OUTPUT]: legacyScenarioToPlan(scenario, {boardRef, durationMs}) → {plan, notes}：旧场景 → 桌面 SimScenarioPlan
 *           （与桌面 run_simulation(action="scenario") 同一种），或抛 code=SCENARIO_UNCONVERTIBLE 的错误（逐条写明哪一步、为什么、怎么改写）。
 * [POS]: sim 的旧格式兼容层，只做格式转换，不做判定；判定只在 cli-core iterbScenarioResult。
 *        能精确对应的才转换：按键 press/release/click、串口输入、主控引脚电平（时刻 / 窗口内曾达到）、串口子串；
 *        没有对应语义的（任意引脚驱动 pin、模拟电压 analog、@iterx-sim 遥测、正则串口）拒绝并给出 SimScenarioPlan 写法，不近似。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

export function unconvertible(message) {
  const e = new Error(message);
  e.code = 'SCENARIO_UNCONVERTIBLE';
  return e;
}

const PLAN_HINT = 'write a SimScenarioPlan JSON instead (`iterx sim run --plan <file>`; format: `iterx help sim`)';
const utf8 = (text) => [...Buffer.from(text, 'utf8')];

/**
 * @param {{name:string, durationMs:number|null, steps:Array<{index:number, at:number, input?:any, expect?:any, snapshot?:string}>}} scenario
 * @param {{ boardRef:string, durationMs:number }} o  boardRef：运行电路的主控位号（引脚断言写 {ref: 主控, path: "pins.<引脚>"}）
 * @returns {{ plan:any, notes:Array<{code:string, message:string}> }}
 */
export function legacyScenarioToPlan(scenario, { boardRef, durationMs }) {
  const notes = [];
  const end = Math.round(durationMs);
  /** @type {Array<{t:number, order:number, action:any}>} 时刻上的输入（同一时刻按场景书写顺序） */
  const inputs = [];
  /** 时刻判定 {t, pin, level} 与窗口判定 {from, to, pin, level} */
  const atChecks = []; const windowChecks = [];
  const serialTexts = [];
  let order = 0;
  for (const step of scenario.steps) {
    const where = `step ${step.index + 1}`;
    const at = Math.round(step.at);
    if (at > end) throw unconvertible(`${where}: at ${at}ms is after the run ends (${end}ms); lengthen --duration or the scenario duration`);
    if (step.snapshot) notes.push({ code: 'LEGACY_SNAPSHOT_IGNORED', message: `${where}: snapshot has no SimScenarioPlan equivalent; every step result already carries the outputs at its end` });
    const input = step.input;
    if (input?.button) {
      if (input.action === 'click') {
        inputs.push({ t: at, order: order++, action: { action: 'press', component_ref: input.button } });
        inputs.push({ t: Math.min(end, at + Math.round(input.holdMs)), order: order++, action: { action: 'release', component_ref: input.button } });
      } else inputs.push({ t: at, order: order++, action: { action: input.action, component_ref: input.button } });
    } else if (input?.serial !== undefined) {
      inputs.push({ t: at, order: order++, action: { action: 'serial', bytes: utf8(input.serial) } });
    } else if (input?.pin !== undefined) {
      throw unconvertible(`${where}: input {pin: ${input.pin}} drives a raw MCU pin; a SimScenarioPlan presses or sets a component (component_ref of the button/sensor wired to it) — ${PLAN_HINT}`);
    } else if (input?.analog !== undefined) {
      throw unconvertible(`${where}: input {analog: ${input.analog}} sets a raw ADC voltage; a SimScenarioPlan sets a sensor/analog component with {"action":"set","component_ref":…,"value":…,"unit":…} — ${PLAN_HINT}`);
    }
    const expect = step.expect;
    if (!expect) continue;
    if (expect.telemetry !== undefined) throw unconvertible(`${where}: expect.telemetry (@iterx-sim serial patches) is gone; assert the component output instead, e.g. {"ref":"LED1","path":"value","equals":…} — ${PLAN_HINT}`);
    for (const pattern of expect.serial ?? []) {
      if (/^\/.*\/[gimsuy]*$/s.test(pattern)) throw unconvertible(`${where}: serial regex ${pattern} has no SimScenarioPlan equivalent (serial_expect counts lines containing a literal text) — ${PLAN_HINT}`);
      if (pattern.length > 128) throw unconvertible(`${where}: serial text longer than 128 characters`);
      if (!serialTexts.includes(pattern)) serialTexts.push(pattern);
    }
    for (const [pin, level] of Object.entries(expect.gpio ?? {})) {
      if (!/^[A-Za-z0-9_]+$/.test(pin)) throw unconvertible(`${where}: pin name "${pin}" cannot be a pins.<pin> path`);
      if (expect.within === null) atChecks.push({ t: at, pin, level: level === 1, where });
      else windowChecks.push({ from: at, to: Math.min(end, at + Math.round(expect.within)), pin, level: level === 1, where });
    }
  }
  if (serialTexts.length) notes.push({ code: 'LEGACY_SERIAL_COUNT', message: `serial expectations became serial_expect {text, count: 1}: the whole run must print exactly one line containing each of ${serialTexts.map((t) => JSON.stringify(t)).join(', ')} (time windows do not apply)` });

  // 时间边界：输入时刻、判定时刻、窗口两端、结束时刻
  const bounds = new Set([0, end]);
  for (const i of inputs) bounds.add(i.t);
  for (const c of atChecks) bounds.add(c.t);
  for (const w of windowChecks) { bounds.add(w.from); bounds.add(w.to); }
  const times = [...bounds].sort((a, b) => a - b);
  inputs.sort((a, b) => a.t - b.t || a.order - b.order);

  /** @type {any[]} */
  const steps = [];
  for (let k = 0; k < times.length - 1 || (times.length === 1 && k === 0); k++) {
    const from = times[k]; const to = times[k + 1] ?? from;
    const here = inputs.filter((i) => i.t === from);
    // 同一时刻多个输入：前面的各占一个 0ms 步，最后一个带上本区间
    for (const extra of here.slice(0, -1)) steps.push({ ...extra.action, duration_ms: 0 });
    const step = { ...(here.at(-1)?.action ?? { action: 'wait' }), duration_ms: to - from };
    steps.push(step);
    const expect = [];
    for (const c of atChecks.filter((x) => x.t === to)) expect.push({ ref: boardRef, path: `pins.${c.pin}`, equals: c.level });
    for (const w of windowChecks.filter((x) => x.from === from)) {
      if (w.to !== to) throw unconvertible(`${w.where}: the ${w.from}–${w.to}ms window for ${w.pin} spans another input or check at ${to}ms; a plan step asserts "ever" within one step only — ${PLAN_HINT}`);
      expect.push({ ref: boardRef, path: `pins.${w.pin}`, equals: w.level, ever: true });
    }
    if (expect.length) step.expect = expect;
    if (times.length === 1) break;
  }
  // 时刻判定落在 0：没有“之前的一步”，补一个 0ms 的起始步承载它
  const atZero = atChecks.filter((c) => c.t === 0);
  if (atZero.length) steps.unshift({ action: 'wait', duration_ms: 0, expect: atZero.map((c) => ({ ref: boardRef, path: `pins.${c.pin}`, equals: c.level })) });
  return { plan: { steps, ...(serialTexts.length ? { serial_expect: serialTexts.map((text) => ({ text, count: 1 })) } : {}) }, notes };
}
