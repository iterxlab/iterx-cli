/**
 * [INPUT]: 依赖 src/toolchain/iterb.mjs 的测试接缝 setIterbEngine 与 @iterx/builder 的 IterError。
 * [OUTPUT]: fakeSimulation(world, opts) → {calls, restore}：把 iterb 的 simulate / prepareSimulation / simCapabilities 换成按 world 回答的离线替身
 *           （world.pin(name, ms) → 0|1|null、world.device(id, path, ms) → 值、world.serial → 串口文本），按 HOST_CONTRACT §6 的规则
 *           回答 circuit.probes（按声明顺序）与 circuit.expect（at / [from,to) 时间窗 always|never|ever，firstAt 微秒），
 *           断言不成立时与真 iterb 一样抛 SIM_EXPECTATION_FAILED 并在 details 带完整结果；calls 记录每次请求供断言。
 *           能力表与结果都带 iterb（simulation.seed 特性起总有）的 random，取值与真 iterb 对 avr8js 的一致（种子不起作用）；
 *           lifecycle 带 deepSleep / lightSleep / firmwareRestart（simulation.deepSleep / simulation.restarts 起，取值与真 iterb 对 avr8js 一致）。
 *           运行中按虚拟时间经上下文日志发 simtime（与真 iterb 同一条 eventLogger 通路），world.sleeps 给出固件被快进的深睡
 *           （宿主事件 deep-sleep / sleep-skip 经 onDeviceEvent、结果 sleep 与 esp/sleep.mjs 同形）；req.signal 中止时与真 iterb 一样
 *           停在当前虚拟时刻、字符串 reason 写进 stoppedBy；calls 里 simulate 一项另记 result。
 *           world.fault（{at, reason, pc, backtrace, report}，与 iterb parseFaultReport 同形）让运行停在 at 毫秒：stoppedBy 'fault'、结果带 fault；
 *           world.deviceState(id, endMs) 写入 result.devices[id].state，opts.capabilities.clock 与 opts.text 同步投影到结果 clock/text（离线复刻 QEMU 墙钟引擎）。
 * [POS]: test/helpers 的仿真替身：默认套件离线、不起模拟器；CLI 的编排（网表 → 电路 → 时间表 → 结果翻译）全部是真实代码路径，
 *        只有 iterb 引擎本身被替换。真引擎在 ITERX_E2E=1 的测试里跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { IterError } from '@iterx/builder';
import { setIterbEngine } from '../../src/toolchain/iterb.mjs';

const toMs = (t) => {
  if (typeof t === 'number') return t;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/.exec(String(t).trim());
  if (!m) throw new Error(`fake iterb: bad time ${t}`);
  const n = Number(m[1]);
  return m[2] === 'ms' ? n : m[2] === 'm' ? n * 60000 : n * 1000;
};
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const readPath = (value, p) => p.split('.').reduce((v, k) => (v == null ? undefined : v[k]), value);

/** iterb（sim/index.mjs 的 unseeded）对 AVR 随机数的说明：能力表 random.seed.reason 与结果 random.reason 同一句。 */
const AVR_UNSEEDED = "AVR has no hardware random number generator; random() is the C library generator and follows the firmware's own randomSeed()";

/** 真 iterb deepSleepCaps('esp32s3')（esp-emu 接电路）同形：深睡按定时器快进。睡眠测试用它覆盖 lifecycle.deepSleep。 */
export const FAST_FORWARD_DEEP_SLEEP = Object.freeze({
  supported: true, requires: 'circuit', level: 'library', via: 'hal-shim', fastForward: true,
  timerWakeup: true, gpioWakeup: true, wakeSources: ['timer', 'ext0', 'ext1'], inertSources: ['touch'], unmodelledSources: ['ulp'],
  rtcMemoryPreserved: true, wakeCause: true, pinHold: true,
});

/** 虚拟时钟每走这么多毫秒发一次 simtime（真 iterb 按墙钟约每秒一次；替身没有墙钟，按虚拟时间等距发）。 */
const SIMTIME_STEP_MS = 1000;

/** 默认能力：AVR 受控时钟、能接电路、所有设备类型；random 与 iterb 对 avr8js 的能力表一致（种子不起作用，没有 reproducible）。 */
export const FAKE_CAPABILITIES = Object.freeze({
  schema: 'iterb.sim-capabilities/1', fqbn: 'arduino:avr:uno', mcu: 'atmega328p', engine: 'avr8js',
  clock: { controlled: true }, circuit: { supported: true }, capabilities: ['gpio', 'i2c', 'spi', 'uart', 'adc', 'pwm'],
  deviceTypes: ['button', 'led', 'ssd1306', 'dht', 'servo', 'buzzer', 'speaker', 'potentiometer', 'i2c-monitor', 'spi-monitor', 'uart-peer', 'wifi-ap'],
  eeprom: { size: 1024 },
  lifecycle: {
    reset: { supported: false, reason: 'no reset stimulus' },
    deepSleep: { supported: false, fastForward: false, reason: 'avr8js has no deep-sleep model' },
    lightSleep: { supported: false, fastForward: false, reason: 'esp_light_sleep_start is not taken over' },
    firmwareRestart: { reported: false, panics: false, reason: 'firmware restarts and panics are reported by the ESP32-family firmware shim only' },
    powerCycle: { supported: true, preservesStorage: true },
    devicePower: { supported: true },
    storage: { eeprom: { size: 1024, preset: true, preservedOnPowerCycle: true }, flash: { preservedOnPowerCycle: false, reason: 'not modelled' } },
  },
  random: { seed: { supported: false, reason: AVR_UNSEEDED } },
});

/**
 * @param {{ pin?:(name:string, ms:number)=>0|1|null, device?:(id:string, path:string, ms:number)=>any, text?:(id:string, ms:number)=>string, serial?:string, sleeps?:Array<{fromMs:number, toMs:number}>, fault?:{at:number, reason:string|null, pc:string|null, backtrace:Array<object>, report:string} }} world
 *   sleeps：固件进深睡的虚拟时段（升序、不重叠），每段按定时器唤醒被快进。
 * @param {{ capabilities?:object, engine?:string, boot?:object|null }} [opts]
 */
export function fakeSimulation(world = {}, opts = {}) {
  const calls = [];
  const engine = opts.engine ?? 'avr8js';
  const value = (target, ms) => {
    if (target.pin) {
      if (target.path === 'level') return world.pin?.(target.pin, ms) ?? null;
      if (target.path === 'transitions') {
        let n = 0; let prev = world.pin?.(target.pin, 0) ?? null;
        for (let t = 1; t <= ms; t++) { const v = world.pin?.(target.pin, t) ?? null; if (v !== prev) n++; prev = v; }
        return n;
      }
      return null;
    }
    if (target.text) return world.text?.(target.text, ms) ?? '';
    return world.device?.(target.device, target.path, ms) ?? null;
  };
  const satisfies = (e, v) => {
    if ('equals' in e && !deepEqual(v, e.equals)) return false;
    if (e.near && !(typeof v === 'number' && Math.abs(v - e.near[0]) <= e.near[1])) return false;
    if (e.min !== undefined && !(v >= e.min)) return false;
    if (e.max !== undefined && !(v <= e.max)) return false;
    if (e.matches !== undefined && !new RegExp(e.matches).test(String(v))) return false;
    return true;
  };
  const check = (e, endMs) => {
    const echo = { ...e };
    if (e.at !== undefined) {
      const at = toMs(e.at);
      if (at > endMs) return { ...echo, ok: null, actual: null, level: 'unverifiable', code: 'CHECK_NOT_REACHED' };
      const v = value(e, at);
      return { ...echo, ok: satisfies(e, v), actual: v, level: 'device' };
    }
    if (e.from === undefined) { const v = value(e, endMs); return { ...echo, ok: satisfies(e, v), actual: v, level: 'device' }; }
    const from = toMs(e.from); const to = toMs(e.to); const every = e.every === undefined ? 1 : toMs(e.every);
    let firstAt; let samples = 0;
    for (let t = from; t < to || (t === from && from === to); t += every) {
      samples++;
      const ok = satisfies(e, value(e, t));
      if (e.mode === 'always' && !ok) { firstAt = t; break; }
      if (e.mode === 'never' && ok) { firstAt = t; break; }
      if (e.mode === 'ever' && ok) { firstAt = t; break; }
      if (from === to) break;
    }
    const passed = e.mode === 'ever' ? firstAt !== undefined : firstAt === undefined;
    return { ...echo, ok: passed, actual: value(e, firstAt ?? to), ...(firstAt !== undefined ? { firstAt: Math.round(firstAt * 1000) } : {}), samples, level: 'device' };
  };
  /** 虚拟时间推进到 targetMs：醒着时按 SIMTIME_STEP_MS 发 simtime，深睡段发 deep-sleep、整段快进后发 sleep-skip；中止即停。 */
  const advance = (ctx, req, targetMs) => {
    const sleeps = world.sleeps ?? [];
    const deepSleeps = [];
    const host = (kind, ms, data) => req.onDeviceEvent?.({ us: Math.round(ms * 1000), device: null, kind, data });
    let now = 0;
    while (now < targetMs && !req.signal?.aborted) {
      const sleep = sleeps.find((s) => s.fromMs <= now && now < s.toMs);
      if (sleep) {
        const toMs = Math.min(sleep.toMs, targetMs);
        const entry = { fromUs: now * 1000, toUs: toMs === sleep.toMs ? toMs * 1000 : null, timerUs: (sleep.toMs - sleep.fromMs) * 1000, wakeAtUs: sleep.toMs * 1000, sources: [{ source: 'timer' }], held: [], wake: toMs === sleep.toMs ? { source: 'timer' } : null, fastForward: true };
        deepSleeps.push(entry);
        host('deep-sleep', now, { wakeAtUs: entry.wakeAtUs, sources: entry.sources, held: entry.held });
        if (entry.toUs !== null) host('sleep-skip', toMs, { fromUs: entry.fromUs, toUs: entry.toUs, wake: entry.wake });
        now = toMs;
      } else {
        const nextSleep = sleeps.find((s) => s.fromMs > now)?.fromMs ?? Infinity;
        now = Math.min(now + SIMTIME_STEP_MS, nextSleep, targetMs);
      }
      ctx.log.simtime({ clock: 'virtual', virtualMs: now, targetMs, speed: null });
    }
    const sleptUs = deepSleeps.reduce((sum, e) => sum + ((e.toUs ?? now * 1000) - e.fromUs), 0);
    return {
      endMs: now,
      stoppedBy: req.signal?.aborted ? (typeof req.signal.reason === 'string' ? req.signal.reason : 'stopped') : 'duration',
      sleep: world.sleeps ? { level: 'library', via: 'hal-shim', deepSleeps, sleptUs, awakeUs: now * 1000 - sleptUs } : null,
    };
  };
  const simulate = async (ctx, req) => {
    const call = { kind: 'simulate', req };
    calls.push(call);
    // world.fault：模拟器在 fault.at（仿真毫秒）因固件 CPU 故障停机，与真 iterb（esp-emu 1.1.0）一样停在那一刻，stoppedBy 'fault' 并带 fault
    const durationMs = toMs(req.duration);
    const faulted = world.fault && world.fault.at < durationMs ? world.fault : null;
    const run = advance(ctx, req, faulted ? faulted.at : durationMs);
    if (faulted) run.stoppedBy = 'fault';
    const endMs = run.endMs;
    const c = req.circuit ?? {};
    const probes = (c.probes ?? []).map((p) => ({ ...p, values: [{ us: Math.round(toMs(p.at ?? endMs) * 1000), value: value(p, toMs(p.at ?? endMs)) }], complete: true }));
    const checks = (c.expect ?? []).map((e) => check(e, endMs));
    const fqbn = req.artifact?.fqbn ?? req.fqbn;
    const result = {
      engine, fqbn, simulatedMs: endMs, serial: world.serial ?? '', pins: {}, stoppedBy: run.stoppedBy, notes: [],
      clock: opts.capabilities?.clock ?? { controlled: true }, firmware: { fqbn, elf: { path: 'fake.elf', sha256: 'f'.repeat(64) } },
      devices: Object.fromEntries((c.devices ?? []).map((d) => [d.id, { type: d.type, powered: true, events: 0, state: world.deviceState?.(d.id, endMs) ?? {}, level: 'device' }])),
      checks, probes, unsupported: [],
      text: opts.text ?? { level: 'unverifiable', code: 'TEXT_UNOBSERVABLE', reason: 'fake engine' },
      boot: opts.boot === undefined ? { level: 'unverifiable', setup: null, reason: 'fake engine' } : opts.boot,
      random: { level: 'unverifiable', seed: null, reason: AVR_UNSEEDED },
      ...(run.sleep ? { sleep: run.sleep } : {}),
      ...(faulted ? { fault: faulted } : {}),
    };
    call.result = result;
    if (checks.some((x) => x.ok === false)) throw new IterError('SIM_EXPECTATION_FAILED', 'expectations failed', { details: result, exit: 4 });
    return result;
  };
  const prepareSimulation = async (ctx, req) => {
    calls.push({ kind: 'prepare', req });
    return { schema: 'iterb.sim-artifact/1', fqbn: req.fqbn, wired: req.wired, sketch: req.sketch, buildDir: req.buildDir };
  };
  const simCapabilities = async (ctx, req) => {
    calls.push({ kind: 'capabilities', req });
    const caps = { ...FAKE_CAPABILITIES, fqbn: req.fqbn, engine, ...(opts.capabilities ?? {}) };
    // 与 iterb randomCaps(null, reason) 同形：没有仿真器时 random 只说明原因
    if (!caps.engine && !opts.capabilities?.random) caps.random = { seed: { supported: false, reason: caps.reason } };
    return caps;
  };
  const restore = setIterbEngine({ simulate, prepareSimulation, simCapabilities });
  return { calls, restore };
}
