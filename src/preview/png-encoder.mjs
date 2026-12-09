/**
 * [INPUT]: 依赖 node:zlib 的 deflateSync、node:fs 的只读文件扫描与 node:path。
 * [OUTPUT]: 对外提供 encodePngRgba(width, height, rgba)、decodeDisplayFrameToRgba(frame) 与 extractSimFramesFromProject(root)：
 *           零外部依赖将真实仿真屏幕像素帧（mono / rgb565 / rgba / rgb / 2D 数组）无损编码为标准 PNG 字节流；无像素帧时如实返回空数组，绝不造假。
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

/** 将 mono / rgb565 / rgba / rgb / 2D 像素帧解码为统一 RGBA Uint8Array；若无真实像素数据返回 null。 */
export function decodeDisplayFrameToRgba(frame) {
  if (!frame || typeof frame !== 'object') return null;
  const width = Math.floor(Number(frame.width ?? frame.w ?? 0));
  const height = Math.floor(Number(frame.height ?? frame.h ?? 0));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > 2048 || height > 2048) {
    return null;
  }
  const pixelSource = frame.rgba ?? frame.pixels ?? frame.buffer ?? frame.data ?? frame.framebuffer;
  if (pixelSource == null) return null;

  const totalPixels = width * height;
  const format = String(frame.format ?? frame.encoding ?? '').toLowerCase();
  const out = new Uint8Array(totalPixels * 4);

  // 1. Hex color string array (e.g. ['#000000', '#ffffff', ...])
  if (Array.isArray(pixelSource)) {
    const flat = pixelSource.length > 0 && Array.isArray(pixelSource[0]) ? pixelSource.flat() : pixelSource;
    if (flat.length === totalPixels && typeof flat[0] === 'string' && flat[0].startsWith('#')) {
      for (let i = 0; i < totalPixels; i += 1) {
        const rgba = parseHexPixel(flat[i]) ?? [0, 0, 0, 255];
        out.set(rgba, i * 4);
      }
      return { width, height, rgba: out };
    }
  }

  const raw = toByteArray(pixelSource);
  if (!raw || raw.length === 0) return null;

  // 2. RGBA bytes (width * height * 4)
  if ((format === 'rgba' || format === 'rgba8888' || (!format && raw.length === totalPixels * 4)) && raw.length >= totalPixels * 4) {
    for (let i = 0; i < totalPixels * 4; i += 1) out[i] = Number(raw[i]) & 0xff;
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
    return { width, height, rgba: out };
  }

  // 4. RGB565 (uint16 array of length totalPixels OR byte buffer of length totalPixels * 2)
  if (format === 'rgb565') {
    const isBytePairs = raw.length >= totalPixels * 2;
    const isUint16 = !isBytePairs && raw.length >= totalPixels;
    if (isBytePairs || isUint16) {
      for (let i = 0; i < totalPixels; i += 1) {
        const v = isBytePairs ? ((Number(raw[i * 2]) & 0xff) << 8) | (Number(raw[i * 2 + 1]) & 0xff) : Number(raw[i]) & 0xffff;
        const r = (((v >> 11) & 0x1f) * 255 + 15) / 31;
        const g = (((v >> 5) & 0x3f) * 255 + 31) / 63;
        const b = ((v & 0x1f) * 255 + 15) / 31;
        out[i * 4] = r | 0;
        out[i * 4 + 1] = g | 0;
        out[i * 4 + 2] = b | 0;
        out[i * 4 + 3] = 255;
      }
      return { width, height, rgba: out };
    }
  }

  // 5. Monochrome 1-value-per-pixel (length === totalPixels) or bit-packed (length >= ceil(totalPixels / 8))
  const ON_RGBA = [0xe6, 0xf7, 0xff, 0xff];
  const OFF_RGBA = [0x0a, 0x10, 0x18, 0xff];
  if (raw.length === totalPixels) {
    for (let i = 0; i < totalPixels; i += 1) {
      const v = raw[i];
      const on = typeof v === 'boolean' ? v : Number(v) > 0;
      out.set(on ? ON_RGBA : OFF_RGBA, i * 4);
    }
    return { width, height, rgba: out };
  }
  if (format === 'mono' && raw.length >= Math.ceil(totalPixels / 8)) {
    for (let i = 0; i < totalPixels; i += 1) {
      const byte = Number(raw[i >> 3]) & 0xff;
      const bit = (byte >> (i & 7)) & 1;
      out.set(bit ? ON_RGBA : OFF_RGBA, i * 4);
    }
    return { width, height, rgba: out };
  }

  return null;
}

function collectFrameCandidates(node, sourceLabel, out, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8 || out.length >= 64) return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      collectFrameCandidates(node[i], `${sourceLabel}-${i}`, out, depth + 1);
    }
    return;
  }
  const decoded = decodeDisplayFrameToRgba(node);
  if (decoded) {
    const step = String(node.step ?? node.stepId ?? node.label ?? node.name ?? sourceLabel).replace(/[^a-zA-Z0-9_-]+/gu, '-');
    const ref = String(node.ref ?? node.componentRef ?? node.display ?? 'display').replace(/[^a-zA-Z0-9_-]+/gu, '-');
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
  for (const key of ['frames', 'displayFrames', 'display_frames', 'screenshots', 'checks', 'evidence', 'steps', 'displays', 'outputs', 'run', 'scenario']) {
    if (key in node) {
      collectFrameCandidates(node[key], `${sourceLabel}-${key}`, out, depth + 1);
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
