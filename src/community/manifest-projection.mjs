/**
 * [INPUT]: 依赖项目目录内的 iterx.json、docs/01-selection.json、docs/00-requirement.md、board/board.json、design/structure/assembly.json、
 *   .iterx/verification/{firmware,simulation,board,assembly}.json 与 deliver check 权威结果。
 * [OUTPUT]: 对外提供 SHOWCASE_THEMES、validateShowcaseTheme、projectVerificationSummary、projectWorkHighlights 与 stableJsonEqual：
 *   只从真实工程与验收文件投影符合社区后端 VersionManifestSchema（additionalProperties: false）的 showcaseTheme、verificationSummary 与 highlights，绝不伪造未验证数据。
 * [POS]: community 模块的发布元数据投影边界，供 commands/publish.mjs 调用并由单测直接回归（CLI-028 CLI 侧）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SHOWCASE_THEMES = Object.freeze(['editorial', 'blueprint', 'gallery', 'studio']);

const VALID_STAGE_STATUSES = new Set([
  'passed',
  'failed',
  'blocked',
  'partial',
  'unverifiable',
  'skipped',
]);

const VERIFY_TARGETS = Object.freeze(['firmware', 'simulation', 'board', 'assembly']);

function clip(value, maxLen) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/\s+/gu, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function readJsonOptional(absPath) {
  if (!existsSync(absPath)) return null;
  try {
    return JSON.parse(readFileSync(absPath, 'utf8').replace(/^\uFEFF/u, ''));
  } catch {
    return null;
  }
}

function normalizeStageStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return VALID_STAGE_STATUSES.has(s) ? s : null;
}

/** 校验 --theme 可选枚举值。 */
export function validateShowcaseTheme(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: undefined };
  }
  const normalized = String(raw).trim().toLowerCase();
  if (!SHOWCASE_THEMES.includes(normalized)) {
    return {
      ok: false,
      error: `invalid --theme "${raw}" (expected one of: ${SHOWCASE_THEMES.join(', ')})`,
    };
  }
  return { ok: true, value: normalized };
}

/**
 * 从项目真实 `.iterx/verification/*.json` 与在线 `deliver check` 结果投影 `manifest.verificationSummary`。
 * 仅写入磁盘确实存在且状态合法的阶段，绝不伪造未执行的验收阶段。
 */
export function projectVerificationSummary(root, deliveryCheckRes = null, { hasAssembly = undefined } = {}) {
  const summary = {};
  const timestamps = [];
  const includeAssembly =
    hasAssembly !== undefined ? Boolean(hasAssembly) : existsSync(join(root, 'design', 'structure', 'assembly.json'));
  const targets = includeAssembly ? VERIFY_TARGETS : VERIFY_TARGETS.filter((t) => t !== 'assembly');

  for (const target of targets) {
    const receipt = readJsonOptional(join(root, '.iterx', 'verification', `${target}.json`));
    if (!receipt || typeof receipt !== 'object') continue;
    const status = normalizeStageStatus(receipt.verdict ?? receipt.status);
    if (!status) continue;
    const verifiedAt = clip(
      receipt.verifiedAt ?? receipt.verified_at ?? receipt.generatedAt ?? receipt.generated_at ?? receipt.timestamp,
      64,
    );
    const stageSummary = clip(receipt.verdict_message ?? receipt.summary ?? receipt.message, 240);
    if (verifiedAt) timestamps.push(verifiedAt);
    summary[target] = {
      status,
      ...(verifiedAt ? { verifiedAt } : {}),
      ...(stageSummary ? { summary: stageSummary } : {}),
    };
  }

  if (deliveryCheckRes && typeof deliveryCheckRes === 'object') {
    const data = deliveryCheckRes.data ?? {};
    let gateStatus = null;
    if (deliveryCheckRes.ok && data.ready === true && data.offlineOnly !== true) {
      gateStatus = 'passed';
    } else if (data.verdict === 'failed' || deliveryCheckRes.error?.code === 'DELIVERY_GATE_FAILED') {
      gateStatus = 'failed';
    } else if (data.ready === false || deliveryCheckRes.ok === false) {
      gateStatus = 'blocked';
    }
    if (gateStatus) {
      // 严禁使用 new Date() 填充无源时间戳，确保草稿版本中断后重试 publish 时 manifest 完全确定性幂等。
      const gateAt = clip(
        data.report?.evaluatedAt ?? data.report?.generatedAt ?? data.generatedAt,
        64,
      );
      const passedCount = data.report?.summary?.passed;
      const totalCount = data.report?.summary?.total;
      const gateSummary = clip(
        typeof passedCount === 'number' && typeof totalCount === 'number' && totalCount > 0
          ? `双轨交付门禁 ${passedCount}/${totalCount} 项通过`
          : gateStatus === 'passed'
            ? '双轨交付门禁通过'
            : deliveryCheckRes.error?.message,
        240,
      );
      if (gateAt) timestamps.push(gateAt);
      summary.deliveryGate = {
        status: gateStatus,
        ...(gateAt ? { verifiedAt: gateAt } : {}),
        ...(gateSummary ? { summary: gateSummary } : {}),
      };
    }
  }

  if (Object.keys(summary).length === 0) return undefined;
  if (timestamps.length > 0) {
    timestamps.sort();
    summary.verifiedAt = timestamps[timestamps.length - 1];
  }
  return summary;
}

function itemLabel(item) {
  if (!item || typeof item !== 'object') return '';
  return String(item.model ?? item.name ?? item.title ?? item.part_id ?? item.id ?? '').trim();
}

function itemCategoryText(item) {
  return [item?.category, item?.kind, item?.role, item?.type, item?.model, item?.name]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function isMcuItem(item) {
  const cat = String(item?.category ?? item?.kind ?? '').toLowerCase();
  if (cat === 'mcu' || cat === 'controller' || cat === 'board') return true;
  if (item?.firmware_board_id) return true;
  return /\b(esp32|esp8266|arduino|rp2040|stm32|atmega|pico|devkit)\b/i.test(itemCategoryText(item));
}

function isDisplayItem(item) {
  const text = itemCategoryText(item);
  return /\b(display|oled|tft|lcd|ssd1306|sh1106|st7735|st7789|ili9341|e-?ink|epaper|max7219|tm1637|hd44780)\b|显示|屏幕|数码管|点阵/iu.test(text);
}

function isPowerItem(item) {
  const cat = String(item?.category ?? item?.kind ?? '').toLowerCase();
  if (cat === 'power' || cat === 'battery') return true;
  return /\b(battery|lipo|18650|tp4056|ams1117|ldo|buck|boost|usb-?c|power)\b|电源|电池|稳压|充电/iu.test(itemCategoryText(item));
}

function extractRequirementTagline(root) {
  const reqPath = join(root, 'docs', '00-requirement.md');
  if (!existsSync(reqPath)) return undefined;
  try {
    const raw = readFileSync(reqPath, 'utf8').replace(/^\uFEFF/u, '');
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('>') || trimmed.startsWith('```') || /^[-*_]{3,}$/.test(trimmed)) {
        continue;
      }
      const cleaned = trimmed.replace(/^[-*+]\s+/, '').replace(/[`*_]/g, '');
      const clipped = clip(cleaned, 180);
      if (clipped && clipped.length >= 6) return clipped;
    }
  } catch { /* ignore */ }
  return undefined;
}

/**
 * 从项目真实文件（iterx.json / docs/01-selection.json / board/board.json / design/structure/assembly.json / docs/00-requirement.md）
 * 投影符合社区后端 VersionManifestSchema.highlights 白名单的结构化硬件摘要。
 */
export function projectWorkHighlights(root, { manifest = null, snapshotFiles = [], starterDescriptions = [] } = {}) {
  const selection = readJsonOptional(join(root, 'docs', '01-selection.json'));
  const board = readJsonOptional(join(root, 'board', 'board.json'));
  const assembly = readJsonOptional(join(root, 'design', 'structure', 'assembly.json'));
  const items = Array.isArray(selection?.items)
    ? selection.items
    : Array.isArray(selection?.parts)
      ? selection.parts
      : [];

  const highlights = {};

  // 1. MCU
  const mcuItem = items.find(isMcuItem);
  const mcu = clip(itemLabel(mcuItem) || manifest?.firmware?.boardId, 80);
  if (mcu) highlights.mcu = mcu;

  // 2. Display
  const displayItem = items.find(isDisplayItem);
  const display = clip(itemLabel(displayItem), 80);
  if (display) highlights.display = display;

  // 3. Peripherals (exclude primary MCU, display, and pure power modules so the list highlights key sensors/actuators/inputs)
  const peripheralSet = new Set();
  for (const item of items) {
    if (item === mcuItem || item === displayItem || isPowerItem(item)) continue;
    const label = clip(itemLabel(item), 60);
    if (label && !peripheralSet.has(label)) {
      peripheralSet.add(label);
      if (peripheralSet.size >= 12) break;
    }
  }
  if (peripheralSet.size > 0) highlights.peripherals = [...peripheralSet];

  // 4. Power
  const powerItems = items.filter(isPowerItem);
  const explicitPower = selection?.power_supply ?? selection?.power?.summary ?? selection?.power?.source;
  const powerStr = clip(
    typeof explicitPower === 'string'
      ? explicitPower
      : powerItems.length > 0
        ? powerItems.map(itemLabel).filter(Boolean).slice(0, 2).join(' + ')
        : undefined,
    80,
  );
  if (powerStr) highlights.power = powerStr;

  // 5. BOM count & real estimated cost (only when real numeric prices exist)
  const bomCount = items.length > 0
    ? Math.min(500, items.reduce((sum, item) => sum + Math.max(1, Math.floor(Number(item?.quantity ?? 1) || 1)), 0))
    : Array.isArray(board?.components) && board.components.length > 0
      ? Math.min(500, board.components.length)
      : 0;
  if (bomCount > 0) highlights.bomCount = bomCount;

  let pricedCount = 0;
  let totalCny = 0;
  for (const item of items) {
    const unit = Number(item?.price_cny ?? item?.estimated_price_cny ?? item?.unit_price_cny ?? item?.price ?? NaN);
    if (Number.isFinite(unit) && unit > 0) {
      const qty = Math.max(1, Math.floor(Number(item?.quantity ?? 1) || 1));
      totalCny += unit * qty;
      pricedCount += 1;
    }
  }
  if (pricedCount > 0 && totalCny > 0 && totalCny <= 1000000) {
    highlights.estimatedCostCny = Math.round(totalCny * 10) / 10;
  }

  // 6. Enclosure / PCB manufacturing capability (grounded strictly in real board.json / assembly.json presence)
  const hasBoard = Boolean(board) || snapshotFiles.includes('board/board.json');
  const hasAssembly = Boolean(assembly) || snapshotFiles.includes('design/structure/assembly.json');
  const rawProcess =
    assembly?.process ??
    assembly?.manufacturingProcess ??
    assembly?.enclosureProcess ??
    assembly?.material;
  if (typeof rawProcess === 'string' && rawProcess.trim()) {
    const proc = clip(rawProcess, 80);
    if (proc) highlights.enclosureProcess = proc;
  } else if (hasAssembly && hasBoard) {
    highlights.enclosureProcess = '自定义 PCB + 3D 打印外壳装配';
  } else if (hasAssembly) {
    highlights.enclosureProcess = '3D 打印外壳装配';
  } else if (hasBoard) {
    const w = Number(board?.outline?.width);
    const h = Number(board?.outline?.height);
    highlights.enclosureProcess =
      Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0
        ? `自定义 PCB (${w.toFixed(0)}×${h.toFixed(0)} mm)`
        : '自定义 PCB 载板';
  }

  // 7. Tagline (prefer non-starter iterx.json description, else first descriptive line of 00-requirement.md)
  const rawDesc = typeof manifest?.description === 'string' ? manifest.description.trim() : '';
  const usableDesc = rawDesc && !starterDescriptions.includes(rawDesc) ? clip(rawDesc, 180) : undefined;
  const tagline = usableDesc || extractRequirementTagline(root);
  if (tagline) highlights.tagline = tagline;

  return Object.keys(highlights).length > 0 ? highlights : undefined;
}

/** 稳定 JSON 深度比对（忽略对象键顺序与 undefined），用于草稿版本续提幂等校验。 */
export function stableJsonEqual(a, b) {
  const canonical = (val) => {
    if (val === undefined) return null;
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(canonical);
    const out = {};
    for (const key of Object.keys(val).sort()) {
      if (val[key] !== undefined) out[key] = canonical(val[key]);
    }
    return out;
  };
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}
