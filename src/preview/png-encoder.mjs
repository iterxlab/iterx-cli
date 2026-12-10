/**
 * [INPUT]: 依赖 node:zlib 的 deflateSync、node:fs 的只读文件扫描与 node:path。
 * [OUTPUT]: 对外提供 encodePngRgba(width, height, rgba)、decodeDisplayFrameToRgba(frame) 与 extractSimFramesFromProject(root)：
 *           零外部依赖将真实仿真屏幕像素帧（含 iter-builder 原生 mono1-msb-rows / mono1-lsb-rows / mono / rgb565be / rgb565le / rgb565 / rgb888 / rgba8888 / gray8、
 *           MADCTL.BGR 色序交换与 invert/allOn/on 面板状态、max7219 8x8 级联点阵发光矩阵、ssd1680 黑白/三色 BWR 电子纸）无损编码为标准 PNG 字节流；
 *           无像素帧时如实返回空数组，绝不造假。
 * [POS]: preview 的纯 JS 无损仿真屏幕 PNG 渲染叶子，服务 commands/render.mjs（--view sim-frames / all-verify）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** 零依赖无损编码 RGBA 字节流为标准 8-bit Truecolor+Alpha PNG。 */
export function encodePngRgba(width, height, rgba) {
  const w = Math.floor(Number(width));
  const h = Math.floor(Number(height));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const expected = w * h * 4;
  if (!rgba || rgba.length < expected) {
    throw new Error(`RGBA buffer too short: expected ${expected}, got ${rgba?.length ?? 0}`);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression deflate
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace none

  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // filter type 0 (None)
    const rowIn = y * stride;
    for (let i = 0; i < stride; i += 1) {
      raw[rowOut + 1 + i] = rgba[rowIn + i];
    }
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function toByteArray(raw) {
  if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) {
    if (raw.length > 0 && Array.isArray(raw[0])) {
      return raw.flat();
    }
    return raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return Buffer.from(raw.trim(), 'base64');
    } catch {
      return null;
    }
  }
  return null;
}

function parseHexPixel(val) {
  const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/iu.exec(String(val).trim());
  if (!m) return null;
  const rgb = parseInt(m[1], 16);
  const a = m[2] ? parseInt(m[2], 16) : 255;
  return [(rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff, a];
}

function applyPanelPostEffects(out, totalPixels, { bgr = false, invert = false, allOn = false, panelOff = false, isMono = false }) {
  if (panelOff) {
    const offR = isMono ? 0x0a : 0x00;
    const offG = isMono ? 0x10 : 0x00;
    const offB = isMono ? 0x18 : 0x00;
    for (let i = 0; i < totalPixels; i += 1) {
      const o = i * 4;
      out[o] = offR;
      out[o + 1] = offG;
      out[o + 2] = offB;
      out[o + 3] = 255;
    }
    return;
  }
  if (allOn) {
    const onR = isMono ? 0xe6 : 0xff;
    const onG = isMono ? 0xf7 : 0xff;
    const onB = isMono ? 0xff : 0xff;
    for (let i = 0; i < totalPixels; i += 1) {
      const o = i * 4;
      out[o] = onR;
      out[o + 1] = onG;
      out[o + 2] = onB;
      out[o + 3] = 255;
    }
    return;
  }
  if (bgr) {
    for (let i = 0; i < totalPixels; i += 1) {
      const o = i * 4;
      const tmp = out[o];
      out[o] = out[o + 2];
      out[o + 2] = tmp;
    }
  }
  if (invert && !isMono) {
    for (let i = 0; i < totalPixels; i += 1) {
      const o = i * 4;
      out[o] = 255 - out[o];
      out[o + 1] = 255 - out[o + 1];
      out[o + 2] = 255 - out[o + 2];
    }
  }
}

/** 解码单色行打包位图（mono1-msb-rows / mono1-lsb-rows）为 0/1 像素数组。 */
function unpackMonoRowsBits(raw, width, height, msbFirst) {
  const stride = Math.ceil(width / 8);
  if (!raw || raw.length < stride * height) return null;
  const bits = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const rowBase = y * stride;
    const outBase = y * width;
    for (let x = 0; x < width; x += 1) {
      const byte = Number(raw[rowBase + (x >> 3)]) & 0xff;
      const mask = msbFirst ? (0x80 >> (x & 7)) : (1 << (x & 7));
      bits[outBase + x] = (byte & mask) !== 0 ? 1 : 0;
    }
  }
  return bits;
}

/** 渲染 SSD1680 电子纸黑白 / 三色 BWR（bw + 可选 red）帧：bw 位 1=白纸、0=黑墨；red 位 1=红墨覆盖。 */
function decodeSsd1680EpaperToRgba(frame) {
  const bw = frame?.bw;
  if (!bw || typeof bw !== 'object') return null;
  const width = Math.floor(Number(bw.width ?? bw.w ?? frame.width ?? 0));
  const height = Math.floor(Number(bw.height ?? bw.h ?? frame.height ?? 0));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > 2048 || height > 2048) {
    return null;
  }
  const bwSource = bw.data ?? bw.buffer ?? bw.pixels;
  const bwRaw = toByteArray(bwSource);
  const bwFormat = String(bw.format ?? 'mono1-msb-rows').toLowerCase();
  const bwBits =
    bwFormat === 'mono1-lsb-rows'
      ? unpackMonoRowsBits(bwRaw, width, height, false)
      : unpackMonoRowsBits(bwRaw, width, height, true);
  if (!bwBits) return null;

  let redBits = null;
  const red = frame?.red;
  if (red && typeof red === 'object') {
    const rw = Math.floor(Number(red.width ?? red.w ?? width));
    const rh = Math.floor(Number(red.height ?? red.h ?? height));
    if (rw === width && rh === height) {
      const redRaw = toByteArray(red.data ?? red.buffer ?? red.pixels);
      const redFormat = String(red.format ?? 'mono1-msb-rows').toLowerCase();
      redBits =
        redFormat === 'mono1-lsb-rows'
          ? unpackMonoRowsBits(redRaw, width, height, false)
          : unpackMonoRowsBits(redRaw, width, height, true);
    }
  }

  const PAPER_WHITE = [0xf4, 0xf1, 0xea, 0xff];
  const INK_BLACK = [0x14, 0x16, 0x18, 0xff];
  const INK_RED = [0xd1, 0x24, 0x2f, 0xff];
  const totalPixels = width * height;
  const out = new Uint8Array(totalPixels * 4);
  const invert = frame.invert === true || frame.inverted === true;

  for (let i = 0; i < totalPixels; i += 1) {
    const isRed = redBits !== null && redBits[i] === 1;
    const isWhite = bwBits[i] === 1;
    const color = isRed ? INK_RED : (isWhite !== invert ? PAPER_WHITE : INK_BLACK);
    out.set(color, i * 4);
  }
  return { width, height, rgba: out };
}

const MAX7219_CODE_B = [0x7e, 0x30, 0x6d, 0x79, 0x33, 0x5b, 0x5f, 0x70, 0x7f, 0x7b, 0x01, 0x4f, 0x37, 0x0e, 0x67, 0x00];

/** 解析 MAX7219 单片 8 行段码：优先使用权威 segments；回退 digits 时按芯片真硬件应用 test/shutdown/scanLimit/Code B。 */
function resolveMax7219ModuleRows(mod) {
  if (Array.isArray(mod.segments)) return mod.segments;
  if (mod.test === true) return [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
  if (mod.shutdown === true || mod.on === false) return [0, 0, 0, 0, 0, 0, 0, 0];
  const digits = mod.digits;
  const limit = Number.isInteger(mod.scanLimit) ? mod.scanLimit : 7;
  const dec = Number(mod.decode ?? 0) & 0xff;
  const out = new Array(8);
  for (let row = 0; row < 8; row += 1) {
    if (row > limit) {
      out[row] = 0;
      continue;
    }
    const v = Number(digits[row] ?? 0) & 0xff;
    out[row] = ((dec >> row) & 1) !== 0 ? (MAX7219_CODE_B[v & 0x0f] | (v & 0x80)) : v;
  }
  return out;
}

/** 渲染 MAX7219 8×8 或级联 LED 点阵为高对比度发光圆点矩阵 RGBA（支持 segments/digits 与 intensity 亮度）。 */
function decodeMax7219MatrixToRgba(frame) {
  const modules = Array.isArray(frame?.modules) ? frame.modules : null;
  if (!modules || modules.length === 0 || modules.length > 64) return null;
  const validModule = (m) =>
    m && typeof m === 'object' && (Array.isArray(m.segments) || Array.isArray(m.digits));
  if (!modules.every(validModule)) return null;

  const cellPx = Math.max(4, Math.min(24, Math.floor(Number(frame.cellSize ?? 12))));
  const gapPx = Math.max(2, Math.floor(cellPx / 3));
  const cols = modules.length;
  const width = cols * 8 * cellPx + (cols - 1) * gapPx;
  const height = 8 * cellPx;
  if (width > 2048 || height > 2048) return null;

  const out = new Uint8Array(width * height * 4);
  // 哑光炭黑模块底板
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    out[o] = 0x0b;
    out[o + 1] = 0x0d;
    out[o + 2] = 0x10;
    out[o + 3] = 0xff;
  }

  const radius = cellPx * 0.38;
  const radiusSq = radius * radius;
  const coreRadiusSq = (radius * 0.48) * (radius * 0.48);
  const invert = frame.invert === true || frame.inverted === true;
  const panelOff = frame.on === false;

  for (let mIdx = 0; mIdx < cols; mIdx += 1) {
    const mod = modules[mIdx];
    // MAX7219 Display Test 越过关断；当存在显式 on=false 且非 test 时熄灭
    const modOn = !panelOff && (mod.test === true || (mod.on !== undefined ? Boolean(mod.on) : !mod.shutdown));
    const intensity = Math.max(0, Math.min(15, Number.isFinite(Number(mod.intensity)) ? Number(mod.intensity) : 15));
    const brightness = 0.42 + (intensity / 15) * 0.58;
    const rows = resolveMax7219ModuleRows(mod);
    const xModBase = mIdx * (8 * cellPx + gapPx);

    for (let row = 0; row < 8; row += 1) {
      const rowByte = Number(rows[row] ?? 0) & 0xff;
      for (let col = 0; col < 8; col += 1) {
        const rawLit = modOn && ((rowByte & (1 << col)) !== 0);
        const lit = modOn ? (rawLit !== invert) : false;
        const cx = xModBase + col * cellPx + (cellPx - 1) / 2;
        const cy = row * cellPx + (cellPx - 1) / 2;
        const x0 = xModBase + col * cellPx;
        const y0 = row * cellPx;

        for (let py = y0; py < y0 + cellPx; py += 1) {
          for (let px = x0; px < x0 + cellPx; px += 1) {
            const dx = px - cx;
            const dy = py - cy;
            const d2 = dx * dx + dy * dy;
            if (d2 > radiusSq) continue;
            const o = (py * width + px) * 4;
            if (lit) {
              const core = d2 <= coreRadiusSq;
              out[o] = Math.min(255, Math.round((core ? 255 : 235) * brightness));
              out[o + 1] = Math.min(255, Math.round((core ? 96 : 34) * brightness));
              out[o + 2] = Math.min(255, Math.round((core ? 72 : 30) * brightness));
              out[o + 3] = 255;
            } else {
              // 熄灭态暗红封装槽，清晰区分灯位与底板
              out[o] = 0x26;
              out[o + 1] = 0x14;
              out[o + 2] = 0x16;
              out[o + 3] = 255;
            }
          }
        }
      }
    }
  }
  return { width, height, rgba: out };
}

/**
 * 将仿真显示帧解码为统一 RGBA Uint8Array；若无真实像素数据返回 null。
 * 支持：
 * - iter-builder 原生格式：mono1-msb-rows、mono1-lsb-rows、rgb565be、rgb565le、ssd1680 (bw/red)、max7219 (modules[].segments)
 * - 通用格式：mono、rgb565、rgb888/rgb、rgba8888/rgba、gray8、hex string array、2D 数组
 * - 面板与色彩标志：bgr (MADCTL.BGR 红蓝通道交换)、invert/inverted、allOn、on=false
 */
export function decodeDisplayFrameToRgba(frame) {
  if (!frame || typeof frame !== 'object') return null;

  // 0a. SSD1680 电子纸（bw + 可选 red）
  if (frame.bw && typeof frame.bw === 'object') {
    const epaper = decodeSsd1680EpaperToRgba(frame);
    if (epaper) return epaper;
  }

  // 0b. MAX7219 8×8 / 级联 LED 点阵（modules[].segments / digits）
  if (Array.isArray(frame.modules) && frame.modules.length > 0) {
    const matrix = decodeMax7219MatrixToRgba(frame);
    if (matrix) return matrix;
  }

  const width = Math.floor(Number(frame.width ?? frame.w ?? 0));
  const height = Math.floor(Number(frame.height ?? frame.h ?? 0));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > 2048 || height > 2048) {
    return null;
  }
  const pixelSource = frame.rgba ?? frame.pixels ?? frame.buffer ?? frame.data ?? frame.framebuffer;
  if (pixelSource == null) return null;

  const totalPixels = width * height;
  const format = String(frame.format ?? frame.encoding ?? '').trim().toLowerCase();
  const bgr = frame.bgr === true;
  const invert = frame.invert === true || frame.inverted === true;
  const allOn = frame.allOn === true;
  const panelOff = frame.on === false || frame.allOff === true || frame.sleep === true;
  const out = new Uint8Array(totalPixels * 4);

  // 1. Hex color string array (e.g. ['#000000', '#ffffff', ...])
  if (Array.isArray(pixelSource)) {
    const flat = pixelSource.length > 0 && Array.isArray(pixelSource[0]) ? pixelSource.flat() : pixelSource;
    if (flat.length === totalPixels && typeof flat[0] === 'string' && flat[0].startsWith('#')) {
      for (let i = 0; i < totalPixels; i += 1) {
        const rgba = parseHexPixel(flat[i]) ?? [0, 0, 0, 255];
        out.set(rgba, i * 4);
      }
      applyPanelPostEffects(out, totalPixels, { bgr, invert, allOn, panelOff, isMono: false });
      return { width, height, rgba: out };
    }
  }

  // 1b. Uint16Array 16-bit RGB565 pixel buffer (strict length >= totalPixels, fail-closed on truncation)
  const isUint16Typed = pixelSource instanceof Uint16Array;
  if (isUint16Typed) {
    if (format && format !== 'rgb565' && format !== 'rgb565be' && format !== 'rgb565le') return null;
    if (pixelSource.length < totalPixels) return null;
    for (let i = 0; i < totalPixels; i += 1) {
      const v = pixelSource[i] & 0xffff;
      const cHi = (v >> 11) & 0x1f;
      const cMid = (v >> 5) & 0x3f;
      const cLo = v & 0x1f;
      const hi8 = (cHi << 3) | (cHi >> 2);
      const mid8 = (cMid << 2) | (cMid >> 4);
      const lo8 = (cLo << 3) | (cLo >> 2);
      out[i * 4] = bgr ? lo8 : hi8;
      out[i * 4 + 1] = mid8;
      out[i * 4 + 2] = bgr ? hi8 : lo8;
      out[i * 4 + 3] = 255;
    }
    applyPanelPostEffects(out, totalPixels, { bgr: false, invert, allOn, panelOff, isMono: false });
    return { width, height, rgba: out };
  }

  const isByteSource = pixelSource instanceof Uint8Array || Buffer.isBuffer(pixelSource) || typeof pixelSource === 'string';
  const raw = toByteArray(pixelSource);
  if (!raw || raw.length === 0) return null;

  // 2. RGBA bytes (width * height * 4)
  if ((format === 'rgba' || format === 'rgba8888' || (!format && raw.length === totalPixels * 4)) && raw.length >= totalPixels * 4) {
    for (let i = 0; i < totalPixels * 4; i += 1) out[i] = Number(raw[i]) & 0xff;
    applyPanelPostEffects(out, totalPixels, { bgr, invert, allOn, panelOff, isMono: false });
    return { width, height, rgba: out };
  }

  // 3. RGB bytes (width * height * 3)
  if ((format === 'rgb' || format === 'rgb888' || (!format && raw.length === totalPixels * 3)) && raw.length >= totalPixels * 3) {
    for (let i = 0; i < totalPixels; i += 1) {
      out[i * 4] = Number(raw[i * 3]) & 0xff;
      out[i * 4 + 1] = Number(raw[i * 3 + 1]) & 0xff;
      out[i * 4 + 2] = Number(raw[i * 3 + 2]) & 0xff;
      out[i * 4 + 3] = 255;
    }
    applyPanelPostEffects(out, totalPixels, { bgr, invert, allOn, panelOff, isMono: false });
    return { width, height, rgba: out };
  }

  // 4. RGB565 (rgb565be / rgb565le: strict 2 bytes/pixel, fail-closed on truncated streams; rgb565 Array also accepts 16-bit pixel values)
  if (format === 'rgb565be' || format === 'rgb565le' || format === 'rgb565') {
    const strictBytes = isByteSource || format === 'rgb565be' || format === 'rgb565le';
    const isBytePairs = raw.length >= totalPixels * 2;
    const isPlainUint16Array = !strictBytes && Array.isArray(pixelSource) && raw.length === totalPixels;
    if (!isBytePairs && !isPlainUint16Array) return null;
    const littleEndian = format === 'rgb565le';
    for (let i = 0; i < totalPixels; i += 1) {
      let v;
      if (isBytePairs) {
        const b0 = Number(raw[i * 2]) & 0xff;
        const b1 = Number(raw[i * 2 + 1]) & 0xff;
        v = littleEndian ? ((b1 << 8) | b0) : ((b0 << 8) | b1);
      } else {
        v = Number(raw[i]) & 0xffff;
      }
      const cHi = (v >> 11) & 0x1f;
      const cMid = (v >> 5) & 0x3f;
      const cLo = v & 0x1f;
      // 精确 5/6-bit 位复制扩展到 8-bit（与 iter-builder / client decodeRgb565Frame 一致）
      const hi8 = (cHi << 3) | (cHi >> 2);
      const mid8 = (cMid << 2) | (cMid >> 4);
      const lo8 = (cLo << 3) | (cLo >> 2);
      out[i * 4] = bgr ? lo8 : hi8;
      out[i * 4 + 1] = mid8;
      out[i * 4 + 2] = bgr ? hi8 : lo8;
      out[i * 4 + 3] = 255;
    }
    applyPanelPostEffects(out, totalPixels, { bgr: false, invert, allOn, panelOff, isMono: false });
    return { width, height, rgba: out };
  }

  // 5. Gray8 (1 byte per pixel 0..255)
  if ((format === 'gray8' || format === 'grey8' || format === 'grayscale' || format === 'l8') && raw.length >= totalPixels) {
    for (let i = 0; i < totalPixels; i += 1) {
      const g = Number(raw[i]) & 0xff;
      out[i * 4] = g;
      out[i * 4 + 1] = g;
      out[i * 4 + 2] = g;
      out[i * 4 + 3] = 255;
    }
    applyPanelPostEffects(out, totalPixels, { bgr: false, invert, allOn, panelOff, isMono: false });
    return { width, height, rgba: out };
  }

  // 6. Monochrome: iter-builder mono1-msb-rows / mono1-lsb-rows / 1-value-per-pixel / legacy packed mono
  const ON_RGBA = [0xe6, 0xf7, 0xff, 0xff];
  const OFF_RGBA = [0x0a, 0x10, 0x18, 0xff];

  if (format === 'mono1-msb-rows' || format === 'mono1-lsb-rows') {
    const bits = unpackMonoRowsBits(raw, width, height, format === 'mono1-msb-rows');
    if (!bits) return null;
    for (let i = 0; i < totalPixels; i += 1) {
      const on = bits[i] === 1;
      const lit = allOn ? true : (on !== invert);
      out.set(lit ? ON_RGBA : OFF_RGBA, i * 4);
    }
    if (panelOff) applyPanelPostEffects(out, totalPixels, { panelOff: true, isMono: true });
    return { width, height, rgba: out };
  }

  if (raw.length === totalPixels && (format === '' || format === 'mono' || format === 'mono1')) {
    for (let i = 0; i < totalPixels; i += 1) {
      const v = raw[i];
      const on = typeof v === 'boolean' ? v : Number(v) > 0;
      const lit = allOn ? true : (on !== invert);
      out.set(lit ? ON_RGBA : OFF_RGBA, i * 4);
    }
    if (panelOff) applyPanelPostEffects(out, totalPixels, { panelOff: true, isMono: true });
    return { width, height, rgba: out };
  }

  if ((format === 'mono' || format === 'mono1') && raw.length >= Math.ceil(totalPixels / 8)) {
    for (let i = 0; i < totalPixels; i += 1) {
      const byte = Number(raw[i >> 3]) & 0xff;
      const bit = (byte >> (i & 7)) & 1;
      const lit = allOn ? true : (Boolean(bit) !== invert);
      out.set(lit ? ON_RGBA : OFF_RGBA, i * 4);
    }
    if (panelOff) applyPanelPostEffects(out, totalPixels, { panelOff: true, isMono: true });
    return { width, height, rgba: out };
  }

  return null;
}

function collectFrameCandidates(node, sourceLabel, out, depth = 0, ctxMeta = {}) {
  if (!node || typeof node !== 'object' || depth > 8 || out.length >= 64) return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      collectFrameCandidates(node[i], `${sourceLabel}-${i}`, out, depth + 1, ctxMeta);
    }
    return;
  }

  // 从外层事件/状态继承元数据（如 iter-builder 事件 { device: 'TFT1', kind: 'frame', data: {...} } 或 state { bgr, inverted, on, frame: {...} }）
  const mergedMeta = {
    step: node.step ?? node.stepId ?? node.label ?? node.name ?? ctxMeta.step,
    ref: node.ref ?? node.componentRef ?? node.device ?? node.display ?? ctxMeta.ref,
    ...(typeof node.bgr === 'boolean' ? { bgr: node.bgr } : ctxMeta.bgr !== undefined ? { bgr: ctxMeta.bgr } : {}),
    ...(typeof node.invert === 'boolean' ? { invert: node.invert } : typeof node.inverted === 'boolean' ? { inverted: node.inverted } : ctxMeta.invert !== undefined ? { invert: ctxMeta.invert } : ctxMeta.inverted !== undefined ? { inverted: ctxMeta.inverted } : {}),
    ...(typeof node.allOn === 'boolean' ? { allOn: node.allOn } : ctxMeta.allOn !== undefined ? { allOn: ctxMeta.allOn } : {}),
    ...(typeof node.on === 'boolean' ? { on: node.on } : ctxMeta.on !== undefined ? { on: ctxMeta.on } : {}),
    ...(typeof node.sleep === 'boolean' ? { sleep: node.sleep } : ctxMeta.sleep !== undefined ? { sleep: ctxMeta.sleep } : {}),
  };

  // 若对象本身可解码（含像素帧、ssd1680 bw/red 或 max7219 modules），优先合并父级面板标志解码
  const candidate = {
    ...(mergedMeta.bgr !== undefined && node.bgr === undefined ? { bgr: mergedMeta.bgr } : {}),
    ...(mergedMeta.invert !== undefined && node.invert === undefined && node.inverted === undefined ? { invert: mergedMeta.invert } : {}),
    ...(mergedMeta.inverted !== undefined && node.invert === undefined && node.inverted === undefined ? { inverted: mergedMeta.inverted } : {}),
    ...(mergedMeta.allOn !== undefined && node.allOn === undefined ? { allOn: mergedMeta.allOn } : {}),
    ...(mergedMeta.on !== undefined && node.on === undefined ? { on: mergedMeta.on } : {}),
    ...(mergedMeta.sleep !== undefined && node.sleep === undefined ? { sleep: mergedMeta.sleep } : {}),
    ...node,
  };
  const decoded = decodeDisplayFrameToRgba(candidate);
  if (decoded) {
    const step = String(mergedMeta.step ?? sourceLabel).replace(/[^a-zA-Z0-9_-]+/gu, '-');
    const ref = String(mergedMeta.ref ?? 'display').replace(/[^a-zA-Z0-9_-]+/gu, '-');
    out.push({
      step: step || 'frame',
      ref: ref || 'display',
      width: decoded.width,
      height: decoded.height,
      rgba: decoded.rgba,
      source: sourceLabel,
    });
    return;
  }

  for (const key of [
    'frame',
    'frames',
    'displayFrames',
    'display_frames',
    'screenshots',
    'checks',
    'evidence',
    'steps',
    'displays',
    'outputs',
    'run',
    'scenario',
    'events',
    'devices',
    'state',
    'data',
  ]) {
    if (key in node && node[key] && typeof node[key] === 'object') {
      if (key === 'devices' && !Array.isArray(node[key])) {
        for (const [devId, devVal] of Object.entries(node[key])) {
          collectFrameCandidates(devVal, `${sourceLabel}-${devId}`, out, depth + 1, { ...mergedMeta, ref: devId });
        }
      } else {
        collectFrameCandidates(node[key], `${sourceLabel}-${key}`, out, depth + 1, mergedMeta);
      }
    }
  }
}

/** 扫描 .iterx/verification/simulation.json 与 sim/*.json，提取所有包含真实像素数据的显示帧并解码。 */
export function extractSimFramesFromProject(root) {
  const candidates = [];
  const jsonPaths = [];
  const simReceipt = join(root, '.iterx', 'verification', 'simulation.json');
  if (existsSync(simReceipt)) jsonPaths.push({ path: simReceipt, label: 'sim' });
  const simDir = join(root, 'sim');
  if (existsSync(simDir)) {
    try {
      for (const name of readdirSync(simDir).sort()) {
        if (!name.endsWith('.json') || name.endsWith('.plan.json')) continue;
        jsonPaths.push({ path: join(simDir, name), label: name.replace(/\.json$/u, '') });
      }
    } catch { /* ignore */ }
  }
  for (const item of jsonPaths) {
    try {
      const parsed = JSON.parse(readFileSync(item.path, 'utf8').replace(/^\uFEFF/u, ''));
      collectFrameCandidates(parsed, item.label, candidates);
    } catch { /* ignore unreadable json */ }
  }
  return candidates;
}
