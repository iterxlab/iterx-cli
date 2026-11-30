/**
 * 桌面端内置实体核心板（`local-iterx-board-*` 目录 Part）的针脚身份。
 * 这些 Part 不在离线 canonical 目录/后端 catalog 里，而是桌面端由
 * packages/shared/src/firmware/reference-board.ts + chip-profile.ts logicalPartPins
 * （芯片 pinCapabilities → `logical-<gpio>`）+ esp-board-pins.ts（板级 GND/3V3/5V/EN 辅助脚）生成。
 * 这里只收录 `iterx create` 会用到的板，供 check 校验网表端点；其余 local 板视为“无法离线判断”，不报 unknown。
 */
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i));

/** esp32c3.json pinCapabilities：digital 0–13,18–21（analog/pwm/总线脚均在其中）；esp32-c3-devkitm-1 辅助脚。 */
const ESP32_C3_DEVKITM_1 = [...range(0, 13), '18', '19', '20', '21'].map((n) => `logical-${n}`).concat(['GND', '3V3', '5V', 'EN']);

export const REFERENCE_BOARD_PINS = Object.freeze({
  'local-iterx-board-esp32-c3': Object.freeze(ESP32_C3_DEVKITM_1),
});

export const isReferenceBoardPart = (id) => typeof id === 'string' && id.startsWith('local-iterx-board-');

/** @returns {{ id:string, pins:Array<{id:string}> } | undefined} undefined = 未收录（无法判断） */
export function referenceBoardPart(id) {
  const pins = REFERENCE_BOARD_PINS[id];
  return pins ? { id, pins: pins.map((p) => ({ id: p })) } : undefined;
}
