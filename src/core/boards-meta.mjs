/**
 * [INPUT]: 零 cli-core 依赖；内联桌面 firmware registry 22 块板卡的只读摘要与核心平台钉住版本（由 test/usage-hints.test.mjs 守卫与 core/boards.mjs BOARDS/FIRMWARE_BOARDS 逐项一致）。
 * [OUTPUT]: 对外提供 BOARD_META、BOARD_IDS_SET、BOARD_PART_IDS_SET、firmwareBoardMeta(id)、resolveBoardMeta(key)、boardMetaIds()。
 * [POS]: core 的轻量板卡摘要叶子；供 parts/maturity.mjs、commands/status.mjs、commands/doctor.mjs 与 toolchain/common.mjs 避免为查板名、FQBN、core/coreVersion 或主控登记表而提前解析 2 MB cli-core.generated.js。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

export const BOARD_META = Object.freeze([
  Object.freeze({
    id: 'arduino-uno',
    displayName: 'Arduino Uno R3',
    fqbn: 'arduino:avr:uno',
    cliFqbn: 'arduino:avr:uno',
    core: 'arduino:avr',
    coreVersion: '1.8.8',
    aliases: Object.freeze(['arduino-uno', 'uno', 'uno-r3', 'arduino:avr:uno']),
    cliAliases: Object.freeze(['uno', 'uno-r3', 'arduino:avr:uno']),
    partIds: Object.freeze(['arduino-uno-1e10d27b-a893d4aa-9f-1e54723d', 'atmega16u2-and-atmega328p-96a77af8']),
  }),
  Object.freeze({
    id: 'arduino-nano-old',
    displayName: 'Arduino Nano（旧引导程序）',
    fqbn: 'arduino:avr:nano:cpu=atmega328old',
    cliFqbn: 'arduino:avr:nano:cpu=atmega328old',
    core: 'arduino:avr',
    coreVersion: '1.8.8',
    aliases: Object.freeze(['arduino-nano-old', 'nano-old', 'arduino:avr:nano:cpu=atmega328old']),
    cliAliases: Object.freeze(['nano-old', 'arduino:avr:nano:cpu=atmega328old']),
    partIds: Object.freeze(['atmega168p-and-atmega328p-and-atmega328pb-a9438fbb', 'nano-expansion-board-5a5ef0ba-80-8ac9ffee', 'local-iterx-board-arduino-nano']),
  }),
  Object.freeze({
    id: 'arduino-nano-new',
    displayName: 'Arduino Nano（新引导程序）',
    fqbn: 'arduino:avr:nano:cpu=atmega328',
    cliFqbn: 'arduino:avr:nano:cpu=atmega328',
    core: 'arduino:avr',
    coreVersion: '1.8.8',
    aliases: Object.freeze(['arduino-nano-new', 'nano-new', 'arduino:avr:nano:cpu=atmega328']),
    cliAliases: Object.freeze(['nano-new', 'arduino:avr:nano:cpu=atmega328', 'nano', 'arduino-nano', 'arduino:avr:nano']),
    partIds: Object.freeze(['atmega168p-and-atmega328p-and-atmega328pb-a9438fbb', 'nano-expansion-board-5a5ef0ba-80-8ac9ffee', 'local-iterx-board-arduino-nano']),
  }),
  Object.freeze({
    id: 'arduino-mega-2560',
    displayName: 'Arduino Mega 2560',
    fqbn: 'arduino:avr:mega',
    cliFqbn: 'arduino:avr:mega',
    core: 'arduino:avr',
    coreVersion: '1.8.8',
    aliases: Object.freeze(['arduino-mega-2560', 'mega', 'mega2560', 'arduino:avr:mega']),
    cliAliases: Object.freeze(['mega', 'mega2560', 'arduino:avr:mega', 'mega-2560']),
    partIds: Object.freeze(['arduino-3a208ace-4f5685ed-83a1a1-1b4e55da', 'local-iterx-board-arduino-mega-2560']),
  }),
  Object.freeze({
    id: 'arduino-leonardo',
    displayName: 'Arduino Leonardo',
    fqbn: 'arduino:avr:leonardo',
    cliFqbn: 'arduino:avr:leonardo',
    core: 'arduino:avr',
    coreVersion: '1.8.8',
    aliases: Object.freeze(['arduino-leonardo', 'leonardo', 'arduino:avr:leonardo']),
    cliAliases: Object.freeze(['leonardo', 'arduino:avr:leonardo']),
    partIds: Object.freeze(['atmega32u4-d9208a4f']),
  }),
  Object.freeze({
    id: 'arduino-micro',
    displayName: 'Arduino Micro',
    fqbn: 'arduino:avr:micro',
    cliFqbn: 'arduino:avr:micro',
    core: 'arduino:avr',
    coreVersion: '1.8.8',
    aliases: Object.freeze(['arduino-micro', 'micro', 'arduino:avr:micro']),
    cliAliases: Object.freeze(['micro', 'arduino:avr:micro']),
    partIds: Object.freeze(['atmega32u4-d9208a4f']),
  }),
  Object.freeze({
    id: 'esp32-devkit',
    displayName: 'ESP32 DevKit V1',
    fqbn: 'esp32:esp32:esp32',
    cliFqbn: 'esp32:esp32:esp32',
    core: 'esp32:esp32',
    coreVersion: '3.3.11',
    aliases: Object.freeze(['esp32-devkit', 'esp32dev', 'esp32-devkit-v1']),
    cliAliases: Object.freeze(['esp32dev', 'esp32-devkit-v1', 'esp32', 'esp32-devkitc', 'esp32:esp32:esp32']),
    partIds: Object.freeze([
      'cp2102-and-esp32-wroom-32d-4b44bc74',
      'esp32-41be6b2f',
      'esp32-ac4f8c0a',
      'esp32-and-esp32-pico-d4-and-esp32-pico-zero-3c53d19f',
      'esp32-lyrat-mini-and-esp32-wrover-1a5b4d22',
      'esp32-mini-1-f2b595eb',
      'esp32-pico-mini-o2-3eeaad4c',
      'esp32-wroom-32e-34fe5303',
      'local-iterx-board-esp32-devkit',
    ]),
  }),
  Object.freeze({
    id: 'esp32-s2-generic',
    displayName: 'ESP32-S2 通用开发板',
    fqbn: 'esp32:esp32:esp32s2',
    cliFqbn: 'esp32:esp32:esp32s2',
    core: 'esp32:esp32',
    coreVersion: '3.3.11',
    aliases: Object.freeze(['esp32-s2-generic', 'esp32s2', 'esp32-s2-saola-1']),
    cliAliases: Object.freeze(['esp32s2', 'esp32-s2-saola-1', 'esp32-s2', 'esp32:esp32:esp32s2']),
    partIds: Object.freeze(['esp32-s2-mini-1-4f180895', 'local-iterx-board-esp32-s2']),
  }),
  Object.freeze({
    id: 'esp32-s3-generic',
    displayName: 'ESP32-S3 通用开发板',
    fqbn: 'esp32:esp32:esp32s3',
    cliFqbn: 'esp32:esp32:esp32s3',
    core: 'esp32:esp32',
    coreVersion: '3.3.11',
    aliases: Object.freeze(['esp32-s3-generic', 'esp32s3', 'esp32-s3-devkitc-1']),
    cliAliases: Object.freeze(['esp32s3', 'esp32-s3-devkitc-1', 'esp32-s3', 'esp32:esp32:esp32s3']),
    partIds: Object.freeze(['yd-esp32-s3-coreboard-daa87a51', 'esp32-s3-n16r8-0128a693', 'local-iterx-board-esp32-s3']),
  }),
  Object.freeze({
    id: 'esp32-c3-generic',
    displayName: 'ESP32-C3 通用开发板',
    fqbn: 'esp32:esp32:esp32c3',
    cliFqbn: 'esp32:esp32:esp32c3',
    core: 'esp32:esp32',
    coreVersion: '3.3.11',
    aliases: Object.freeze(['esp32-c3-generic', 'esp32c3', 'esp32-c3-devkitm-1']),
    cliAliases: Object.freeze(['esp32c3', 'esp32-c3-devkitm-1', 'esp32-c3', 'esp32:esp32:esp32c3']),
    partIds: Object.freeze(['esp32-c3-b2a8a659', 'local-iterx-board-esp32-c3']),
  }),
  Object.freeze({
    id: 'esp32-c6-generic',
    displayName: 'ESP32-C6 通用开发板',
    fqbn: 'esp32:esp32:esp32c6',
    cliFqbn: 'esp32:esp32:esp32c6',
    core: 'esp32:esp32',
    coreVersion: '3.3.11',
    aliases: Object.freeze(['esp32-c6-generic', 'esp32c6', 'esp32-c6-devkitc-1']),
    cliAliases: Object.freeze(['esp32c6', 'esp32-c6-devkitc-1', 'esp32-c6', 'esp32:esp32:esp32c6']),
    partIds: Object.freeze(['local-iterx-board-esp32-c6']),
  }),
  Object.freeze({
    id: 'esp32-c5-generic',
    displayName: 'ESP32-C5 通用开发板',
    fqbn: 'esp32:esp32:esp32c5',
    cliFqbn: 'esp32:esp32:esp32c5',
    core: 'esp32:esp32',
    coreVersion: '3.3.11',
    aliases: Object.freeze(['esp32-c5-generic', 'esp32c5', 'esp32-c5-devkitc-1']),
    cliAliases: Object.freeze(['esp32c5', 'esp32-c5-devkitc-1', 'esp32-c5', 'esp32:esp32:esp32c5']),
    partIds: Object.freeze(['local-iterx-board-esp32-c5']),
  }),
  Object.freeze({
    id: 'esp32-h2-generic',
    displayName: 'ESP32-H2 通用开发板',
    fqbn: 'esp32:esp32:esp32h2',
    cliFqbn: 'esp32:esp32:esp32h2',
    core: 'esp32:esp32',
    coreVersion: '3.3.11',
    aliases: Object.freeze(['esp32-h2-generic', 'esp32h2', 'esp32-h2-devkitm-1']),
    cliAliases: Object.freeze(['esp32h2', 'esp32-h2-devkitm-1', 'esp32-h2', 'esp32:esp32:esp32h2']),
    partIds: Object.freeze(['local-iterx-board-esp32-h2']),
  }),
  Object.freeze({
    id: 'esp32-p4-generic',
    displayName: 'ESP32-P4 通用开发板',
    fqbn: 'esp32:esp32:esp32p4',
    cliFqbn: 'esp32:esp32:esp32p4',
    core: 'esp32:esp32',
    coreVersion: '3.3.11',
    aliases: Object.freeze(['esp32-p4-generic', 'esp32p4', 'esp32-p4-function-ev-board']),
    cliAliases: Object.freeze(['esp32p4', 'esp32-p4-function-ev-board', 'esp32-p4', 'esp32:esp32:esp32p4']),
    partIds: Object.freeze(['local-iterx-board-esp32-p4']),
  }),
  Object.freeze({
    id: 'esp8266-nodemcu',
    displayName: 'ESP8266 NodeMCU',
    fqbn: null,
    cliFqbn: 'esp8266:esp8266:nodemcuv2',
    core: 'esp8266:esp8266',
    coreVersion: '3.1.2',
    aliases: Object.freeze(['esp8266-nodemcu', 'nodemcuv2', 'nodemcu-esp8266']),
    cliAliases: Object.freeze(['nodemcuv2', 'nodemcu-esp8266', 'esp8266', 'nodemcu', 'esp8266:esp8266:nodemcuv2']),
    partIds: Object.freeze(['esp8266-10059983', 'esp-12s-2814a663', 'esp8266-fec4d0db', 'local-iterx-board-esp8266-nodemcu']),
  }),
  Object.freeze({
    id: 'esp8266-d1-mini',
    displayName: 'Wemos D1 mini',
    fqbn: null,
    cliFqbn: 'esp8266:esp8266:d1_mini',
    core: 'esp8266:esp8266',
    coreVersion: '3.1.2',
    aliases: Object.freeze(['esp8266-d1-mini', 'd1-mini', 'd1_mini']),
    cliAliases: Object.freeze(['d1-mini', 'd1_mini', 'esp8266:esp8266:d1_mini']),
    partIds: Object.freeze(['d1-0c332a52', 'local-iterx-board-esp8266-d1-mini']),
  }),
  Object.freeze({
    id: 'rp2040-pico',
    displayName: 'Raspberry Pi Pico（RP2040）',
    fqbn: 'rp2040:rp2040:rpipico',
    cliFqbn: 'rp2040:rp2040:rpipico',
    core: 'rp2040:rp2040',
    coreVersion: '6.3.1',
    aliases: Object.freeze(['rp2040-pico', 'rpipico', 'raspberry-pi-pico', 'rp2040:rp2040:rpipico']),
    cliAliases: Object.freeze(['rpipico', 'raspberry-pi-pico', 'rp2040:rp2040:rpipico', 'rp2040', 'pico']),
    partIds: Object.freeze(['rp2040-ce0b8cd8']),
  }),
  Object.freeze({
    id: 'stm32f103-bluepill-c8',
    displayName: 'STM32F103C8/CB Blue Pill',
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8',
    cliFqbn: 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8',
    core: 'STMicroelectronics:stm32',
    coreVersion: '3.1.0',
    aliases: Object.freeze(['stm32f103-bluepill-c8', 'bluepill', 'bluepill-f103c8', 'stm32f103c8t6', 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8']),
    cliAliases: Object.freeze(['bluepill', 'bluepill-f103c8', 'stm32f103c8t6', 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8', 'stm32', 'stm32f103', 'stm32f103c8']),
    partIds: Object.freeze(['stm32f103c8t6-blue-pill-35gpio']),
  }),
  Object.freeze({
    id: 'stm32f103-bluepill-c6',
    displayName: 'STM32F103C6 Blue Pill',
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C6',
    cliFqbn: 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C6',
    core: 'STMicroelectronics:stm32',
    coreVersion: '3.1.0',
    aliases: Object.freeze(['stm32f103-bluepill-c6', 'bluepill-f103c6', 'stm32f103c6t6', 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C6']),
    cliAliases: Object.freeze(['bluepill-f103c6', 'stm32f103c6t6', 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C6', 'stm32f103c6']),
    partIds: Object.freeze(['stm32f103c6t6-blue-pill-34io']),
  }),
  Object.freeze({
    id: 'stm32f103-generic-rc',
    displayName: 'STM32F103RB/RC 通用开发板',
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103RCTX',
    cliFqbn: 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103RCTX',
    core: 'STMicroelectronics:stm32',
    coreVersion: '3.1.0',
    aliases: Object.freeze(['stm32f103-generic-rc', 'stm32f103rct6', 'stm32f103rbt6', 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103RCTX']),
    cliAliases: Object.freeze(['stm32f103rct6', 'stm32f103rbt6', 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103RCTX', 'stm32f103rc', 'stm32f103rb']),
    partIds: Object.freeze(['stm32f103rc-mini64-core', 'stm32f103rc-devbox-d2v-49gpio']),
  }),
  Object.freeze({
    id: 'stm32f103-generic-ve',
    displayName: 'STM32F103VE 通用开发板',
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103VETX',
    cliFqbn: 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103VETX',
    core: 'STMicroelectronics:stm32',
    coreVersion: '3.1.0',
    aliases: Object.freeze(['stm32f103-generic-ve', 'stm32f103vet6', 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103VETX']),
    cliAliases: Object.freeze(['stm32f103vet6', 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103VETX', 'stm32f103ve']),
    partIds: Object.freeze(['stm32f103vet6-typec-tft20-core']),
  }),
  Object.freeze({
    id: 'stm32f103-generic-ze',
    displayName: 'STM32F103ZE 通用开发板',
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103ZETX',
    cliFqbn: 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103ZETX',
    core: 'STMicroelectronics:stm32',
    coreVersion: '3.1.0',
    aliases: Object.freeze(['stm32f103-generic-ze', 'stm32f103zet6', 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103ZETX']),
    cliAliases: Object.freeze(['stm32f103zet6', 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103ZETX', 'stm32f103ze']),
    partIds: Object.freeze(['stm32f103ze-newtft-110gpio']),
  }),
]);

export const BOARD_IDS_SET = new Set(BOARD_META.map((b) => b.id));
export const BOARD_PART_IDS_SET = new Set(BOARD_META.flatMap((b) => b.partIds));

const BY_ID = new Map(BOARD_META.map((b) => [b.id, b]));
const BY_ALIAS = new Map();
const BY_CLI_KEY = new Map();
for (const b of BOARD_META) {
  for (const a of b.aliases) {
    if (!BY_ALIAS.has(a)) BY_ALIAS.set(a, b);
  }
  const addKey = (k) => { const l = String(k).toLowerCase(); if (!BY_CLI_KEY.has(l)) BY_CLI_KEY.set(l, b); };
  addKey(b.id);
  addKey(b.cliFqbn);
  for (const a of b.cliAliases) addKey(a);
}

/** 按 id 或 desktop routeAlias 查找板卡轻量摘要（不加载 cli-core）。 @param {string|null|undefined} id */
export function firmwareBoardMeta(id) {
  if (!id) return null;
  return BY_ID.get(id) ?? BY_ALIAS.get(id) ?? null;
}

/** 按 CLI 板卡解析口径（id / CLI 别名 / FQBN，大小写不敏感）查找轻量板卡摘要（不加载 cli-core）。 */
export function resolveBoardMeta(key) {
  if (!key) return null;
  return BY_CLI_KEY.get(String(key).trim().toLowerCase()) ?? null;
}

export function boardMetaIds() {
  return BOARD_META.map((b) => b.id);
}
