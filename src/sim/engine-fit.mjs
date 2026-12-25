/**
 * [INPUT]: 依赖 iterb 的设备类型目录（toolchain/iterb simDevices：type、pins、optionalPins、params 及枚举 hint）与 cli-core 翻译出的运行电路。
 * [OUTPUT]: 对外提供 fitCircuitToEngine(circuit, catalog) → {circuit, unsupported: [{ref, type, reason}]}。
 * [POS]: sim 的引擎能力对齐：电路合同可能比装到的 iterb 新，iterb 见到一个不认识的类型/字段/取值就拒收整份电路。
 *        这里按引擎自己的目录把收不了的器件整台摘下（不删参数凑合着仿），记进 circuit.gaps（与“没有模型的元件”同一机制：
 *        对它的断言和输入在运行前被拒），其余电路照常仿真。引擎补齐后这里自然什么都不摘。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

/** 设备记录里由电路合同固定给出、不属于参数的字段。 */
const FIXED_FIELDS = new Set(['id', 'type', 'pins', 'power', 'gatedBy']);
/** 目录把枚举参数写成 "a | b | c"；其它写法的 hint 不是取值清单。 */
const ENUM_HINT = /^[\w.+-]+( \| [\w.+-]+)+$/;

/** 地址类枚举目录里写 "0x48"，电路里是数 72，按数值比。 */
const listed = (values, value) => values.some((item) => item === String(value) || Number(item) === value);

function rejection(device, entry) {
  if (!entry) return `the installed simulator engine has no "${device.type}" model`;
  for (const [key, value] of Object.entries(device)) {
    if (FIXED_FIELDS.has(key)) continue;
    const param = entry.params[key];
    if (!param) return `the installed simulator engine does not model "${key}" of ${device.type}`;
    if (ENUM_HINT.test(param.hint ?? '') && !listed(param.hint.split(' | '), value)) {
      return `the installed simulator engine does not model ${device.type} with ${key} "${value}"`;
    }
  }
  const pin = Object.keys(device.pins ?? {}).find((key) => !entry.pins.includes(key) && !entry.optionalPins.includes(key));
  return pin ? `the installed simulator engine does not model the "${pin}" pin of ${device.type}` : null;
}

const nets = (device) => Object.values(device.pins ?? {}).filter((pin) => String(pin).startsWith('net:'));

/** 只靠虚拟网供给的负载（每个脚都是 net:），供给它的器件摘掉后它只会读成“没动”，那不是事实，一并摘下。 */
function rejectOrphans(devices, reasons) {
  const lost = new Set(devices.filter((d) => reasons.has(d.id)).flatMap(nets));
  const orphan = devices.find((d) => !reasons.has(d.id)
    && nets(d).length === Object.keys(d.pins ?? {}).length
    && nets(d).some((net) => lost.has(net)));
  if (!orphan) return;
  reasons.set(orphan.id, 'it is only driven through a part the installed simulator engine cannot simulate');
  rejectOrphans(devices, reasons);
}

export function fitCircuitToEngine(circuit, catalog) {
  const entries = new Map(catalog.map((entry) => [entry.type, entry]));
  const reasons = new Map();
  for (const device of circuit.devices) {
    const reason = rejection(device, entries.get(device.type));
    if (reason) reasons.set(device.id, reason);
  }
  if (!reasons.size) return { circuit, unsupported: [] };
  rejectOrphans(circuit.devices, reasons);

  // 只摘装不上的那一台：同一位号上引擎认识的部分（圆屏的屏幕、驱动板的电流采样）照常仿真。
  const types = new Map(circuit.devices.map((d) => [d.id, d.type]));
  const unsupported = [...reasons].map(([id, reason]) => ({
    ref: circuit.bindings.find((b) => b.id === id)?.ref ?? id, type: types.get(id), reason,
  }));
  const bindings = circuit.bindings.filter((b) => !reasons.has(b.id));
  const operable = (control) => bindings.some((b) => b.ref === control.ref && b.inputs.some((i) => i.controlId === control.id));
  return {
    unsupported,
    circuit: {
      ...circuit,
      devices: circuit.devices.filter((d) => !reasons.has(d.id)),
      bindings,
      modelControls: (circuit.modelControls ?? []).filter(operable),
      gaps: [...circuit.gaps, ...unsupported.map((item) => ({
        ref: item.ref, model: item.type, code: 'COMPONENT_MODEL_UNAVAILABLE', reason: item.reason,
      }))],
    },
  };
}
