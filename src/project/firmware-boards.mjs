/**
 * 兼容入口：桌面端固件板型 registry 视图已统一到 src/core/boards.mjs（FIRMWARE_BOARDS 形状不变）。
 * 这里只做 re-export，新代码请直接 import '../core/boards.mjs'。
 */
export { FIRMWARE_BOARDS, firmwareBoard, boardFromSelection } from '../core/boards.mjs';
