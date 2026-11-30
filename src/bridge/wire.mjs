/**
 * [INPUT]: 无依赖；镜像桌面端 apps/desktop/electron/web-host/codec.ts 的线格式。
 * [OUTPUT]: 对外提供 encodeWire / decodeWire：Uint8Array、Date、Map、Set 与数组里的 undefined 打成带 $iterxWire 标签的 JSON。
 * [POS]: bridge 的网页宿主线格式，workspace.mjs 唯一消费者；与桌面端 codec.ts 逐字段同形，改动两边一起改（test/workspace.test.mjs 锁住样例）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const TAG = '$iterxWire';

function toWire(value) {
  if (value instanceof Uint8Array) return { [TAG]: 'bytes', b64: Buffer.from(value).toString('base64') };
  if (value instanceof ArrayBuffer) return { [TAG]: 'bytes', b64: Buffer.from(value).toString('base64') };
  if (value instanceof Date) return { [TAG]: 'date', iso: value.toISOString() };
  if (value instanceof Map) return { [TAG]: 'map', entries: [...value].map(toWire) };
  if (value instanceof Set) return { [TAG]: 'set', values: [...value].map(toWire) };
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? { [TAG]: 'undefined' } : toWire(v)));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = toWire(v);
    return out;
  }
  return value;
}

const FROM = {
  bytes: (t) => new Uint8Array(Buffer.from(t.b64, 'base64')),
  date: (t) => new Date(t.iso),
  map: (t) => new Map(t.entries.map(fromWire)),
  set: (t) => new Set(t.values.map(fromWire)),
  undefined: () => undefined,
};

function fromWire(value) {
  if (Array.isArray(value)) return value.map(fromWire);
  if (!value || typeof value !== 'object') return value;
  if (Object.hasOwn(value, TAG)) return FROM[value[TAG]](value);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromWire(v)]));
}

export function encodeWire(value) {
  return value === undefined ? '{"v":null,"u":1}' : JSON.stringify({ v: toWire(value) });
}

export function decodeWire(text) {
  if (!text) return undefined;
  const parsed = JSON.parse(text);
  return parsed.u ? undefined : fromWire(parsed.v);
}
