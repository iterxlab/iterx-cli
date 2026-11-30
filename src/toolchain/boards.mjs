/**
 * 兼容入口：板卡表已统一到 src/core/boards.mjs（桌面端 firmware registry 快照 + CLI 补充字段）。
 * 这里只做 re-export，新代码请直接 import '../core/boards.mjs'。
 */
export { BOARDS, ESP32_INDEX_URL, ESP8266_INDEX_URL, resolveBoard, fqbnBase, guessBoardsByUsb, boardsByFqbn, boardIds } from '../core/boards.mjs';
