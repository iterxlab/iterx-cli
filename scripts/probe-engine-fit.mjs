#!/usr/bin/env node
/**
 * [INPUT]: argv[2] = 桌面端装好的（带补丁）@iterx/builder 目录；依赖本仓装到的公开 @iterx/builder 与 src/sim/engine-fit。
 * [OUTPUT]: 补丁版目录比公开版多出的每个器件类型、参数、枚举取值、引脚，命令行都摘得掉则退出 0；否则逐条写到 stderr 并退出 1。
 * [POS]: scripts 的发布门禁探针，只由 check-package --release 调用（不随包发布）；只比目录，不读也不搬补丁内容。
 *        数值范围与运行行为的差异不在目录比对范围内。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { simDevices } from '@iterx/builder';
import { fitCircuitToEngine } from '../src/sim/engine-fit.mjs';

const patched = await import(pathToFileURL(join(process.argv[2], 'src/index.mjs')).href);
const published = await simDevices();
const known = new Map(published.map((entry) => [entry.type, entry]));
const values = (param) => (/ \| /.test(param?.hint ?? '') ? param.hint.split(' | ') : []);
const pinsOf = (entry) => [...entry.pins, ...entry.optionalPins];

/** 一种差异 = 一台只带这处差异的器件。 */
function probes(entry) {
  const base = { id: 'X', type: entry.type, pins: {} };
  const old = known.get(entry.type);
  if (!old) return [[`type ${entry.type}`, base]];
  return [
    ...Object.entries(entry.params).filter(([key]) => !old.params[key]).map(([key, p]) => [`${entry.type} param ${key}`, { ...base, [key]: p.default ?? 0 }]),
    ...Object.entries(entry.params).filter(([key]) => old.params[key]).flatMap(([key, p]) => values(p)
      .filter((v) => !values(old.params[key]).includes(v)).map((v) => [`${entry.type} ${key}=${v}`, { ...base, [key]: v }])),
    ...pinsOf(entry).filter((pin) => !pinsOf(old).includes(pin)).map((pin) => [`${entry.type} pin ${pin}`, { ...base, pins: { [pin]: 'D2' } }]),
  ];
}

const kept = (await patched.simDevices()).flatMap(probes).filter(([, device]) => {
  const circuit = { devices: [device], bindings: [], gaps: [] };
  return !fitCircuitToEngine(circuit, published).unsupported.length;
});
if (kept.length) {
  process.stderr.write(`${kept.map(([what]) => what).join(', ')}\n`);
  process.exit(1);
}
