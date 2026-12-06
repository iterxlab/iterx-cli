/**
 * [INPUT]: 依赖 core/boards.mjs 的固件板卡表与 canonical Part 的针脚、仿真和采购事实。
 * [OUTPUT]: 对外提供 computeMaturity，返回连续满足的成熟度等级与各级事实。
 * [POS]: parts 的成熟度推导，被离线目录与服务层复用，不参与下载或选型排序。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 *
 * 元件成熟度：从 canonical Part v2.5（+ pins.json + 采购信息）推导 L1-L5 事实阶梯。
 * L1 身份（id/名称/类别）→ L2 针脚 → L3 可编程（库或 FQBN；或针脚带某块登记主控板固件表达式的主控板；或只用内建
 * digitalRead/digitalWrite/analogRead/tone/pulseIn 就能驱动的简单 IO 件，如按键、蜂鸣器、继电器、电位器）→ L4 可仿真
 * （runnable 模型）→ L5 可采购（购买链接/SKU）。
 * 等级取"连续满足"的最高级；facts 给出每一级的布尔事实，供 agent 判断缺什么。
 * 云端 v5 投影不带 behavior_type、多数件没有 api_surfaces：可编程事实以针脚自身（固件表达式、电气角色）为准，不靠零件 id 名单。
 */

import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
let boardSets = null;
function getBoardSets() {
  if (!boardSets) {
    const { FIRMWARE_BOARDS } = req('../core/boards.mjs');
    boardSets = {
      ids: new Set(FIRMWARE_BOARDS.map((b) => b.id)),
      partIds: new Set(FIRMWARE_BOARDS.flatMap((b) => b.partIds)),
    };
  }
  return boardSets;
}
const BOARD_CATEGORIES = new Set(['mcu', 'dev_board', 'core_board']);
// 只靠 Arduino 内建 API 就能驱动的类别；带总线或专用时序（WS2812、DHT、74HC595…）的件不在其列
const BUILTIN_IO_CATEGORIES = new Set([
  'button', 'switch_type', 'touch_key', 'keypad', 'potentiometer', 'joystick', 'buzzer', 'relay', 'ssr', 'mosfet_switch',
  'single_color', 'bicolor', 'rgb', 'traffic_light', 'light', 'sound', 'force', 'distance',
]);
const BUILTIN_PROTOCOLS = new Set(['gpio', 'analog', 'pwm', 'power']);
const POWER_ROLES = new Set(['GND', 'POWER_IN', 'POWER_OUT', 'POWER_IO', 'NC']);
const SIGNAL_ROLES = new Set(['GPIO', 'ANALOG', 'PWM', 'INTERRUPT']);

/** 主控板：板卡表登记的零件，或任一针脚给出了某块登记板卡的固件表达式（目录本身已说清"在哪块板上怎么编程"）。 */
function programmableBoard(part, pins) {
  if (!BOARD_CATEGORIES.has(part?.category_id)) return false;
  const { ids, partIds } = getBoardSets();
  return partIds.has(part.id)
    || pins.some((p) => Object.keys(p?.allocation?.firmwarePins ?? {}).some((id) => ids.has(id)));
}

/** 简单 IO 件：类别可由内建 API 驱动、接口不含总线、每个非电源针脚都是 GPIO/模拟/PWM/中断信号。 */
function builtinIo(part, pins) {
  const ifs = Array.isArray(part?.interfaces) ? part.interfaces.map((i) => String(i?.protocol || '').toLowerCase()) : [];
  const signals = pins.filter((p) => !POWER_ROLES.has(p?.electrical?.role));
  return BUILTIN_IO_CATEGORIES.has(part?.category_id) && ifs.every((p) => BUILTIN_PROTOCOLS.has(p))
    && signals.length > 0 && signals.every((p) => SIGNAL_ROLES.has(p?.electrical?.role));
}

/** @param {any} part @param {any[]} pins @param {any} [procurement] */
export function computeMaturity(part, pins, procurement) {
  pins = Array.isArray(pins) ? pins : [];
  const surfaces = part?.api_surfaces && typeof part.api_surfaces === 'object' ? Object.values(part.api_surfaces) : [];
  const sims = Array.isArray(part?.simulation_models) ? part.simulation_models : [];
  const facts = {
    identity: Boolean(part?.id && (part.display_name || part.module) && part.category_id),
    pins: pins.some((p) => p?.electrical?.role || p?.electrical?.direction || p?.type),
    programming: surfaces.some((s) => s && (s.library || (Array.isArray(s.supported_targets) && s.supported_targets.some((t) => t?.fqbn && t.fqbn !== ''))))
      || programmableBoard(part, pins)
      || builtinIo(part, pins),
    simulation: sims.some((m) => m?.status === 'runnable'),
    procurement: Boolean(procurement && ((Array.isArray(procurement.purchase_urls) && procurement.purchase_urls.length) || (procurement.purchase_urls && typeof procurement.purchase_urls === 'object' && Object.keys(procurement.purchase_urls).length) || procurement.sku_id)),
  };
  const order = ['identity', 'pins', 'programming', 'simulation', 'procurement'];
  let level = 0;
  for (const k of order) { if (facts[k]) level++; else break; }
  const missing = order.filter((k) => !facts[k]);
  return { level: level ? `L${level}` : 'L0', facts, missing };
}
