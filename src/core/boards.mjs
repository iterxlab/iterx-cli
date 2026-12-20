/**
 * [INPUT]: 依赖 src/generated/cli-core.generated.js 的桌面端 firmware registry（firmwareBoards / firmwareRegistry 平台钉住 /
 *          firmwareChipProfileForBoard）与本文件的 CLI 补充参数。
 * [OUTPUT]: 提供板卡身份、编译目标（FQBN、Arduino 平台与钉住版本）、USB 猜测与默认波特率（selection driver_library → 依赖锁的匹配在 shared firmwareDependencyForSignals，见 project/sync）。
 * [POS]: core 的板卡唯一表；scaffold、项目校验和工具链共用身份映射。registry 只来自生成包（禁止手改），这里不复制任何 registry 字段。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/**
 * core/boards：CLI 唯一的板卡真相源（scaffold / check+sync / toolchain 三处共用）。
 *
 * 板卡身份、别名、目录 Part、传输、FQBN、平台版本全部取自桌面端 registry（cli-core 生成包）：
 *   - FQBN：registry 板卡 fqbn，PlatformIO 板（ESP8266）取芯片画像里同 id 板卡的 Arduino FQBN（与桌面 iterbBoardFqbn 同一规则）；
 *   - Arduino 平台 vendor:arch 由 FQBN 推出，版本 = registry resources 里唯一钉住该平台的 platform 资源；
 *   - 芯片 = 芯片画像 id（AVR/RP2040 没有芯片画像时为 null）。
 *
 * CLI_EXTRAS 只放桌面端 registry 没有、CLI 独立执行需要的字段：英文短名、默认串口波特率、USB VID:PID 猜测、CLI 便捷别名，
 * 以及 `iterx create` 的脚手架信息（MCU 目录 Part）。桌面 registry 不记录 USB 身份与监视波特率（已核对 registry.json 与 chips/*.json）。
 *
 * 旧模块 src/toolchain/boards.mjs、src/project/firmware-boards.mjs 现为本文件的薄 re-export；
 * templates/boards.json 由 scaffoldBoardTable() 生成同形数据，测试保证两者一致。
 */

import { firmwareBoards, firmwareChipProfileForBoard, firmwareRegistry } from '../generated/cli-core.generated.js';

/** registry resources 里钉住的 Arduino 平台版本（vendor:arch → version）；与桌面 iterbBoardTarget 同一来源。 */
export const CORE_VERSIONS = Object.freeze(Object.fromEntries(
  firmwareRegistry.resources.filter((r) => r.kind === 'platform' && /^[\w-]+:[\w-]+@/.test(r.coordinate)).map((r) => [r.coordinate.split('@')[0], r.version]),
));

export const ESP32_INDEX_URL = 'https://espressif.github.io/arduino-esp32/package_esp32_index.json';
export const ESP8266_INDEX_URL = 'https://arduino.esp8266.com/stable/package_esp8266com_index.json';
export const RP2040_INDEX_URL = 'https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json';
export const STM32_INDEX_URL = 'https://github.com/stm32duino/BoardManagerFiles/raw/main/package_stmicroelectronics_index.json';
export const CORE_INDEX_URLS = Object.freeze({ 'esp32:esp32': ESP32_INDEX_URL, 'esp8266:esp8266': ESP8266_INDEX_URL, 'rp2040:rp2040': RP2040_INDEX_URL, 'STMicroelectronics:stm32': STM32_INDEX_URL });

const AVR_USB = ['2341:0043', '2341:0001', '2A03:0043', '2341:0243', '1A86:7523', '10C4:EA60', '0403:6001'];
const ESP_NATIVE_USB = ['303A:1001'];

/**
 * CLI 独立执行补充字段（桌面 registry 没有的）。label：英文短名；defaultBaud：monitor 默认波特率；
 * usb：VID:PID 猜测；cliAliases：CLI 额外接受的别名（不进入桌面端 routeAliases）；
 * scaffold：`iterx create` 支持的板（mcuPartId 为 docs/01-selection.json 用的目录 Part）。
 */
export const CLI_EXTRAS = Object.freeze({
  'arduino-uno': { label: 'Arduino Uno R3', defaultBaud: 9600, usb: AVR_USB, cliAliases: [],
    scaffold: { displayName: 'Arduino Uno R3', mcuPartId: 'uno-r3-atmega328p-bridge-isp', mcuModel: 'Arduino UNO R3', aliases: ['uno', 'uno-r3', 'arduino:avr:uno'] } },
  'arduino-nano-old': { label: 'Arduino Nano (old bootloader)', defaultBaud: 9600, usb: ['0403:6001', '1A86:7523'], cliAliases: [] },
  'arduino-nano-new': { label: 'Arduino Nano', defaultBaud: 9600, usb: ['0403:6001', '1A86:7523'], cliAliases: ['nano', 'arduino-nano', 'arduino:avr:nano'],
    scaffold: { displayName: 'Arduino Nano (ATmega328P)', mcuPartId: 'nano-atmega328p', mcuModel: 'Nano ATmega328P', aliases: ['nano', 'arduino-nano', 'nano-new', 'arduino:avr:nano', 'arduino:avr:nano:cpu=atmega328'] } },
  'arduino-mega-2560': { label: 'Arduino Mega 2560', defaultBaud: 9600, usb: ['2341:0010', '2341:0042', '2A03:0042', '2341:0210', '2341:0242', '1A86:7523', '10C4:EA60'], cliAliases: ['mega-2560'],
    scaffold: { displayName: 'Arduino Mega 2560 (ATmega2560)', mcuPartId: 'mega2560-pro-70gpio', mcuModel: 'ATmega2560 70GPIO核心板', aliases: ['mega', 'mega2560', 'mega-2560', 'arduino:avr:mega'] } },
  'arduino-leonardo': { label: 'Arduino Leonardo', defaultBaud: 9600, usb: ['2341:8036', '2341:0036', '2A03:8036', '2A03:0036'], cliAliases: [] },
  'arduino-micro': { label: 'Arduino Micro', defaultBaud: 9600, usb: ['2341:8037', '2341:0037', '2A03:8037'], cliAliases: [] },
  'esp32-devkit': { label: 'ESP32 DevKit', defaultBaud: 115200, usb: ['10C4:EA60', '1A86:7523', '1A86:55D4', '0403:6001'], cliAliases: ['esp32', 'esp32-devkitc'],
    scaffold: { displayName: 'ESP32 DevKit (WROOM-32)', mcuPartId: 'esp32-wroom32-devkit-30p', mcuModel: 'ESP32 ESP-WROOM-32 30针开发板', aliases: ['esp32', 'esp32-devkitc', 'esp32:esp32:esp32'] } },
  'esp32-s2-generic': { label: 'ESP32-S2', defaultBaud: 115200, usb: ['303A:0002', '303A:80C2'], cliAliases: ['esp32-s2'] },
  'esp32-s3-generic': { label: 'ESP32-S3', defaultBaud: 115200, usb: ['303A:1001', '303A:0002'], cliAliases: ['esp32-s3'],
    scaffold: { displayName: 'ESP32-S3 (generic)', mcuPartId: 'esp32-s3-devkitc-v10-33gpio', mcuModel: 'ESP32-S3 DevKitC v1.0 八线PSRAM开发板', aliases: ['esp32-s3', 'esp32s3', 'esp32:esp32:esp32s3'] } },
  'esp32-c3-generic': { label: 'ESP32-C3', defaultBaud: 115200, usb: ESP_NATIVE_USB, cliAliases: ['esp32-c3'],
    scaffold: { displayName: 'ESP32-C3 (generic)', mcuPartId: 'esp32-c3-weact-15gpio-blueled', mcuModel: 'WeAct ESP32-C3 15GPIO蓝灯核心板', aliases: ['esp32-c3', 'esp32c3', 'esp32:esp32:esp32c3'] } },
  'esp32-c6-generic': { label: 'ESP32-C6', defaultBaud: 115200, usb: ESP_NATIVE_USB, cliAliases: ['esp32-c6'] },
  'esp32-c5-generic': { label: 'ESP32-C5', defaultBaud: 115200, usb: ESP_NATIVE_USB, cliAliases: ['esp32-c5'] },
  'esp32-h2-generic': { label: 'ESP32-H2', defaultBaud: 115200, usb: ESP_NATIVE_USB, cliAliases: ['esp32-h2'] },
  'esp32-p4-generic': { label: 'ESP32-P4', defaultBaud: 115200, usb: ESP_NATIVE_USB, cliAliases: ['esp32-p4'] },
  'esp8266-nodemcu': { label: 'ESP8266 NodeMCU', defaultBaud: 115200, usb: ['10C4:EA60', '1A86:7523'], cliAliases: ['esp8266', 'nodemcu'],
    scaffold: { displayName: 'ESP8266 NodeMCU (ESP-12E)', mcuPartId: 'esp8266ex-nodemcu-30p', mcuModel: 'ESP8266 NodeMCU 30针开发板', aliases: ['esp8266', 'nodemcu', 'nodemcuv2', 'esp8266:esp8266:nodemcuv2'] } },
  'esp8266-d1-mini': { label: 'ESP8266 D1 mini', defaultBaud: 115200, usb: ['1A86:7523', '10C4:EA60'], cliAliases: [] },
  // Arduino-Pico（earlephilhower）rpipico 的 USB CDC 身份 2E8A:000A；BOOTSEL 模式是 U 盘不是串口，不列。
  'rp2040-pico': { label: 'Raspberry Pi Pico', defaultBaud: 115200, usb: ['2E8A:000A'], cliAliases: ['rp2040', 'pico'],
    scaffold: { displayName: 'Raspberry Pi Pico (RP2040)', mcuPartId: 'rp2040-ce0b8cd8', mcuModel: 'Raspberry Pi Pico', aliases: ['rp2040', 'pico', 'rpipico', 'raspberry-pi-pico', 'rp2040:rp2040:rpipico'] } },
  'stm32f103-bluepill-c8': { label: 'STM32F103C8/CB Blue Pill', defaultBaud: 115200, usb: ['0483:3748', '0483:374B', '1A86:7523', '10C4:EA60'], cliAliases: ['stm32', 'stm32f103', 'stm32f103c8'],
    scaffold: { displayName: 'STM32F103C8/CB Blue Pill', mcuPartId: 'stm32f103c8t6-blue-pill-35gpio', mcuModel: 'STM32F103C8T6 Blue Pill', aliases: ['stm32', 'stm32f103', 'bluepill', 'bluepill-f103c8', 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8'] } },
  'stm32f103-bluepill-c6': { label: 'STM32F103C6 Blue Pill', defaultBaud: 115200, usb: ['0483:3748', '0483:374B', '1A86:7523', '10C4:EA60'], cliAliases: ['stm32f103c6'] },
  'stm32f103-generic-rc': { label: 'STM32F103RB/RC', defaultBaud: 115200, usb: ['0483:3748', '0483:374B', '1A86:7523', '10C4:EA60'], cliAliases: ['stm32f103rc', 'stm32f103rb'] },
  'stm32f103-generic-ve': { label: 'STM32F103VE', defaultBaud: 115200, usb: ['0483:3748', '0483:374B', '1A86:7523', '10C4:EA60'], cliAliases: ['stm32f103ve'] },
  'stm32f103-generic-ze': { label: 'STM32F103ZE', defaultBaud: 115200, usb: ['0483:3748', '0483:374B', '1A86:7523', '10C4:EA60'], cliAliases: ['stm32f103ze'] },
});

/**
 * @typedef {{ id:string, displayName:string, label:string, aliases:string[], routeAliases:string[], fqbn:string,
 *   core:string, coreVersion:string|null, coreIndexUrl?:string, chip:string, protocol:string, uploadBaudRate:number, defaultBaud:number,
 *   usb:string[], backend:'arduino-cli'|'platformio', desktopBackend:'arduino-cli'|'platformio', capabilityId:string,
 *   platformio?:{platform:string, board:string, environment:string}, transport:{kind:string, protocol:string, uploadBaudRate:number},
 *   partIds:string[], explicitPartIds:string[], requiresExplicitBoardId:boolean, scaffold:any|null }} Board
 */

const uniq = (xs) => [...new Set(xs)];

/** @type {readonly Board[]} 完整板卡记录（registry + CLI 补充）。 */
export const BOARDS = Object.freeze(Object.values(firmwareBoards).map((r) => {
  const x = CLI_EXTRAS[r.id];
  if (!x) throw new Error(`core/boards: CLI_EXTRAS missing ${r.id}`);
  const chip = firmwareChipProfileForBoard(r.id);
  const fqbn = r.fqbn ?? chip?.boards.find((b) => b.id === r.id)?.fqbn;
  if (!fqbn) throw new Error(`core/boards: registry board ${r.id} has no Arduino FQBN`);
  const core = fqbn.split(':').slice(0, 2).join(':');
  return Object.freeze({
    id: r.id,
    displayName: r.displayName,
    label: x.label,
    // CLI 解析别名：desktop routeAliases（去掉 id 本身）+ CLI 便捷别名 + FQBN
    aliases: uniq([...r.routeAliases.filter((a) => a !== r.id), ...x.cliAliases, fqbn]),
    routeAliases: r.routeAliases,
    fqbn,
    core,
    coreVersion: CORE_VERSIONS[core] ?? null,
    ...(CORE_INDEX_URLS[core] ? { coreIndexUrl: CORE_INDEX_URLS[core] } : {}),
    chip: chip?.id ?? null,
    protocol: r.transport.protocol,
    uploadBaudRate: r.transport.uploadBaudRate,
    defaultBaud: x.defaultBaud,
    usb: x.usb,
    backend: r.backend,
    desktopBackend: r.backend,
    capabilityId: r.capabilityId,
    ...(r.platformio ? { platformio: r.platformio } : {}),
    transport: r.transport,
    partIds: uniq([...r.catalogMatch.partIds, ...r.catalogMatch.explicitPartIds]),
    explicitPartIds: r.catalogMatch.explicitPartIds,
    catalogAliases: r.catalogMatch.aliases,
    requiresExplicitBoardId: r.catalogMatch.requiresExplicitBoardId,
    scaffold: x.scaffold ?? null,
  });
}));

/** 按 id / 别名 / FQBN 解析板卡（大小写不敏感）。 @param {string|undefined|null} key @returns {Board|null} */
export function resolveBoard(key) {
  if (!key) return null;
  const k = String(key).trim().toLowerCase();
  return BOARDS.find((b) => b.id === k || b.fqbn.toLowerCase() === k || b.aliases.some((a) => a.toLowerCase() === k)) ?? null;
}

/** FQBN 前三段（vendor:arch:board），用于和 board list 的 matching_boards 比较。 */
export function fqbnBase(fqbn) {
  return String(fqbn ?? '').split(':').slice(0, 3).join(':');
}

/** 按 USB VID:PID 猜测候选板卡。 */
export function guessBoardsByUsb(vid, pid) {
  if (!vid || !pid) return [];
  const norm = (s) => String(s).replace(/^0x/i, '').toUpperCase().padStart(4, '0');
  const key = `${norm(vid)}:${norm(pid)}`;
  return BOARDS.filter((b) => b.usb.includes(key));
}

/** 按 FQBN 精确查找（忽略 menu 选项）。 */
export function boardsByFqbn(fqbn) {
  const base = fqbnBase(fqbn);
  return BOARDS.filter((b) => fqbnBase(b.fqbn) === base);
}

export function boardIds() {
  return BOARDS.map((b) => b.id);
}

// ---- 桌面端 registry 视图（check / sync / rules 使用；字段与 FirmwareSpec 推导一致） ----

/** 旧 project/firmware-boards.mjs 的形状：aliases = desktop routeAliases；PlatformIO 板无 fqbn。 */
export const FIRMWARE_BOARDS = Object.freeze(BOARDS.map((b) => Object.freeze({
  id: b.id,
  displayName: b.displayName,
  aliases: b.routeAliases,
  partIds: b.partIds,
  requiresExplicitBoardId: b.requiresExplicitBoardId,
  backend: b.backend,
  ...(b.backend === 'arduino-cli' ? { fqbn: b.fqbn } : {}),
  ...(b.platformio ? { platformio: b.platformio } : {}),
  transport: b.transport,
})));

/** 按 id 或 desktop routeAlias 查找 registry 视图条目。 @param {string} id */
export function firmwareBoard(id) {
  if (!id) return null;
  return FIRMWARE_BOARDS.find((b) => b.id === id) ?? FIRMWARE_BOARDS.find((b) => (b.aliases || []).includes(id)) ?? null;
}

/**
 * 从 selection 推导固件板型：显式 firmware_board_id 优先，其次目录 Part 命中（requiresExplicitBoardId 的板不隐式命中）。
 * @param {any} selection
 * @returns {{ boardId: string|null, ambiguous: string[] }}
 */
export function boardFromSelection(selection) {
  const items = Array.isArray(selection?.items) ? selection.items : [];
  const found = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.firmware_board_id === 'string' && firmwareBoard(item.firmware_board_id)) { found.add(firmwareBoard(item.firmware_board_id).id); continue; }
    if (typeof item.id !== 'string') continue;
    const hit = FIRMWARE_BOARDS.find((b) => !b.requiresExplicitBoardId && b.partIds.includes(item.id));
    if (hit) found.add(hit.id);
  }
  const list = [...found];
  return { boardId: list.length === 1 ? list[0] : null, ambiguous: list.length > 1 ? list : [] };
}

/** manifest firmware 规格（桌面端 FirmwareSpecBaseSchema 形状，dependencies 为空）。 */
export function firmwareSpecOf(boardOrId) {
  const b = typeof boardOrId === 'string' ? resolveBoard(boardOrId) : boardOrId;
  if (!b) return null;
  return {
    schemaVersion: 1, boardId: b.id, framework: 'arduino', backend: b.backend,
    ...(b.backend === 'arduino-cli' ? { fqbn: b.fqbn } : {}),
    ...(b.platformio ? { platformio: b.platformio } : {}),
    dependencies: [], transport: b.transport,
  };
}

/** `iterx create` 支持的板卡表（与 templates/boards.json 的 boards 同形）。 */
export function scaffoldBoardTable() {
  const out = {};
  for (const b of BOARDS) {
    if (!b.scaffold) continue;
    out[b.id] = { aliases: b.scaffold.aliases, displayName: b.scaffold.displayName, mcuPartId: b.scaffold.mcuPartId, mcuModel: b.scaffold.mcuModel, firmware: firmwareSpecOf(b) };
  }
  return out;
}
