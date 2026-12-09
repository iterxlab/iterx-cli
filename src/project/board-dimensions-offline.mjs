/**
 * [INPUT]: 依赖 BoardSchema 结构（outline、designRules、components、nets、traces、drills、meta）。
 * [OUTPUT]: 对外提供 validateBoardDimensionsOffline(board)：与桌面端 board-dimensions.ts 同口径计算打板几何尺寸错误（板框超限、元件超板边/间距冲突、走线过细/超板边、过小钻孔/超板边、焊盘孔距/铜皮间距冲突），供离线最终交付评估计算 dimensionErrors。
 * [POS]: project 的离线 PCB 尺寸规则校验叶子，消除 CLI 离线模式漏算 dimensionErrors 的口径漂移（CLI-ACC-07）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

const GEOMETRY_EPSILON_MM = 1e-4;

const DEFAULT_JLC_RULES = Object.freeze({
  units: 'mm',
  minTraceWidth: 0.15,
  minSignalTraceWidth: 0.15,
  minPowerTraceWidth: 0.3,
  boardEdgeClearance: 0.2,
  componentEdgeClearance: 0.5,
  minStandardDrillDiameter: 0.3,
  minPadHoleToHoleSpacing: 0.45,
  minPadToPadClearance: 0.15,
  componentClearance: 0.6,
});

function issue(severity, code, message, path) {
  return { severity, code, message, path };
}

function round(v) {
  return Math.round(v * 1000) / 1000;
}

function resolveRules(designRules = {}) {
  const out = { ...DEFAULT_JLC_RULES };
  for (const [k, v] of Object.entries(designRules ?? {})) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

function outlineBounds(outline) {
  if (outline?.shape === 'polygon' && Array.isArray(outline.points) && outline.points.length >= 3) {
    const xs = outline.points.map((p) => p[0]);
    const ys = outline.points.map((p) => p[1]);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const maxX = Math.max(...xs);
    const maxY = Math.max(...ys);
    return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
  }
  const width = Number(outline?.width ?? 0);
  const height = Number(outline?.height ?? 0);
  return { minX: 0, minY: 0, maxX: width, maxY: height, width, height };
}

function pointInsideBounds(point, bounds, edge = 0) {
  return (
    point[0] >= bounds.minX + edge - GEOMETRY_EPSILON_MM &&
    point[0] <= bounds.maxX - edge + GEOMETRY_EPSILON_MM &&
    point[1] >= bounds.minY + edge - GEOMETRY_EPSILON_MM &&
    point[1] <= bounds.maxY - edge + GEOMETRY_EPSILON_MM
  );
}

function rotatePoint(x, y, deg) {
  const rad = ((Number(deg) || 0) * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [x * c - y * s, x * s + y * c];
}

function absolutePadPoint(component, pad) {
  const [rx, ry] = rotatePoint(pad.x ?? 0, pad.y ?? 0, component.placement?.rotation ?? 0);
  return [(component.placement?.x ?? 0) + rx, (component.placement?.y ?? 0) + ry];
}

function componentBounds(component) {
  const px = component?.placement?.x;
  const py = component?.placement?.y;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  const rot = component.placement?.rotation ?? 0;

  let localBox = null;
  const bb = component.geometry?.bodyBounds;
  if (bb && [bb.minX, bb.maxX, bb.minY, bb.maxY].every(Number.isFinite)) {
    localBox = bb;
  } else if (component.catalog?.footprint?.size_mm) {
    const w = Number(component.catalog.footprint.size_mm.w);
    const h = Number(component.catalog.footprint.size_mm.h);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      localBox = { minX: -w / 2, maxX: w / 2, minY: -h / 2, maxY: h / 2 };
    }
  }
  if (!localBox && Array.isArray(component.pads) && component.pads.length > 0) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pad of component.pads) {
      const hw = Number(pad.size?.[0] ?? 1.6) / 2;
      const hh = Number(pad.size?.[1] ?? 1.6) / 2;
      minX = Math.min(minX, (pad.x ?? 0) - hw);
      maxX = Math.max(maxX, (pad.x ?? 0) + hw);
      minY = Math.min(minY, (pad.y ?? 0) - hh);
      maxY = Math.max(maxY, (pad.y ?? 0) + hh);
    }
    if (Number.isFinite(minX)) localBox = { minX, maxX, minY, maxY };
  }
  if (!localBox) return null;

  const corners = [
    rotatePoint(localBox.minX, localBox.minY, rot),
    rotatePoint(localBox.maxX, localBox.minY, rot),
    rotatePoint(localBox.maxX, localBox.maxY, rot),
    rotatePoint(localBox.minX, localBox.maxY, rot),
  ].map(([rx, ry]) => [px + rx, py + ry]);

  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
  };
}

function rectsOverlap(a, b, clearance) {
  return (
    a.minX < b.maxX + clearance - GEOMETRY_EPSILON_MM &&
    a.maxX + clearance - GEOMETRY_EPSILON_MM > b.minX &&
    a.minY < b.maxY + clearance - GEOMETRY_EPSILON_MM &&
    a.maxY + clearance - GEOMETRY_EPSILON_MM > b.minY
  );
}

function hasDeclaredEdgeOverhang(component, bounds, outline) {
  const overhang = component?.geometry?.edgeOverhang ?? component?.manufacturing?.edgeOverhang;
  if (!overhang || typeof overhang !== 'object') return false;
  const maxMm = Number(overhang.maxMm ?? 0);
  if (!Number.isFinite(maxMm) || maxMm <= 0) return false;
  const overLeft = Math.max(0, outline.minX - bounds.minX);
  const overRight = Math.max(0, bounds.maxX - outline.maxX);
  const overBottom = Math.max(0, outline.minY - bounds.minY);
  const overTop = Math.max(0, bounds.maxY - outline.maxY);
  return Math.max(overLeft, overRight, overBottom, overTop) <= maxMm + GEOMETRY_EPSILON_MM;
}

function effectiveTraceMinWidth(designRules, net) {
  const rules = resolveRules(designRules);
  const classMin =
    net?.kind === 'power' || net?.kind === 'ground'
      ? rules.minPowerTraceWidth
      : rules.minSignalTraceWidth;
  return Math.max(
    rules.minTraceWidth,
    classMin ?? 0,
    Number(net?.constraints?.width ?? 0) || 0,
  );
}

function padRadius(pad) {
  const w = Number(pad.size?.[0] ?? 0);
  const h = Number(pad.size?.[1] ?? 0);
  return Math.max(w, h) / 2;
}

function padLayers(component, pad) {
  if (Array.isArray(pad.layers) && pad.layers.length) return pad.layers;
  if (Number(pad.drill ?? 0) > 0 || pad.plated === true) return ['top', 'bottom'];
  return (component.placement?.z ?? 1) < 0 ? ['bottom'] : ['top'];
}

/** 与桌面 board-dimensions.ts#validateBoardDimensions 同口径的离线板级几何尺寸检查。 */
export function validateBoardDimensionsOffline(board) {
  if (!board || typeof board !== 'object') return [];
  const issues = [];
  const outline = outlineBounds(board.outline);
  const rules = resolveRules(board.designRules);

  if (board.meta?.units && board.meta.units !== rules.units) {
    issues.push(issue('error', 'DIM_UNITS', `Board units must be ${rules.units}.`, 'meta.units'));
  }
  if (!Number.isFinite(outline.width) || !Number.isFinite(outline.height) || outline.width <= 0 || outline.height <= 0) {
    issues.push(issue('error', 'DIM_BOARD_OUTLINE', 'Board outline width/height are invalid.', 'outline'));
  }
  const maxWidth = typeof board.designRules?.maxBoardWidthMm === 'number' ? board.designRules.maxBoardWidthMm : Infinity;
  const maxHeight = typeof board.designRules?.maxBoardHeightMm === 'number' ? board.designRules.maxBoardHeightMm : Infinity;
  if (
    outline.width > maxWidth + GEOMETRY_EPSILON_MM ||
    outline.height > maxHeight + GEOMETRY_EPSILON_MM
  ) {
    issues.push(
      issue(
        'error',
        'DIM_BOARD_MAX_SIZE',
        `Board outline ${round(outline.width)}×${round(outline.height)}mm exceeds the ${maxWidth}×${maxHeight}mm maximum.`,
        'outline',
      ),
    );
  }

  const componentBoxes = (board.components ?? []).map((component, index) => ({
    component,
    index,
    bounds: componentBounds(component),
  }));

  for (const item of componentBoxes) {
    if (!item.bounds) {
      issues.push(
        issue(
          'error',
          'DIM_COMPONENT_PLACEMENT',
          `${item.component.ref} has invalid placement.`,
          `components[${item.index}].placement`,
        ),
      );
      continue;
    }
    const edge = rules.componentEdgeClearance;
    if (
      item.bounds.minX < outline.minX + edge - GEOMETRY_EPSILON_MM ||
      item.bounds.minY < outline.minY + edge - GEOMETRY_EPSILON_MM ||
      item.bounds.maxX > outline.maxX - edge + GEOMETRY_EPSILON_MM ||
      item.bounds.maxY > outline.maxY - edge + GEOMETRY_EPSILON_MM
    ) {
      if (hasDeclaredEdgeOverhang(item.component, item.bounds, outline)) {
        issues.push(
          issue(
            'warn',
            'DIM_COMPONENT_EDGE_OVERHANG',
            `${item.component.ref} uses declared edge overhang.`,
            `components[${item.index}].placement`,
          ),
        );
      } else {
        issues.push(
          issue(
            'error',
            'DIM_COMPONENT_BOARD_EDGE',
            `${item.component.ref} violates component-to-board-edge clearance ${edge}mm.`,
            `components[${item.index}].placement`,
          ),
        );
      }
    }
  }

  for (let i = 0; i < componentBoxes.length; i += 1) {
    for (let j = i + 1; j < componentBoxes.length; j += 1) {
      const a = componentBoxes[i];
      const b = componentBoxes[j];
      if (!a.bounds || !b.bounds) continue;
      if ((a.component.placement?.z ?? 1) !== (b.component.placement?.z ?? 1)) continue;
      if (rectsOverlap(a.bounds, b.bounds, rules.componentClearance)) {
        issues.push(
          issue(
            'error',
            'DIM_COMPONENT_CLEARANCE',
            `${a.component.ref} and ${b.component.ref} violate component clearance ${rules.componentClearance}mm.`,
            `components[${a.index}]`,
          ),
        );
      }
    }
  }

  const netsByName = new Map((board.nets ?? []).map((n) => [n.name, n]));
  for (const [index, trace] of (board.traces ?? []).entries()) {
    const minWidth = effectiveTraceMinWidth(board.designRules, netsByName.get(trace.net));
    if (Number(trace.width) < minWidth - GEOMETRY_EPSILON_MM) {
      issues.push(
        issue(
          'error',
          'DIM_TRACE_WIDTH',
          `${trace.net} trace width ${trace.width}mm is below JLC board-factory minimum ${minWidth}mm.`,
          `traces[${index}].width`,
        ),
      );
    }
    for (const [pointIndex, point] of (trace.path ?? []).entries()) {
      if (!pointInsideBounds(point, outline, rules.boardEdgeClearance)) {
        issues.push(
          issue(
            'error',
            'DIM_TRACE_BOARD_EDGE',
            `${trace.net} trace point is outside board-edge clearance ${rules.boardEdgeClearance}mm.`,
            `traces[${index}].path[${pointIndex}]`,
          ),
        );
      }
    }
  }

  for (const [index, drill] of (board.drills ?? []).entries()) {
    if (Number(drill.diameter) < rules.minStandardDrillDiameter - GEOMETRY_EPSILON_MM) {
      issues.push(
        issue(
          'error',
          'DIM_DRILL_DIAMETER',
          `Drill diameter ${drill.diameter}mm is below standard JLC board-factory minimum ${rules.minStandardDrillDiameter}mm.`,
          `drills[${index}].diameter`,
        ),
      );
    }
    if (!pointInsideBounds([drill.x, drill.y], outline, rules.boardEdgeClearance)) {
      issues.push(
        issue(
          'error',
          'DIM_DRILL_BOARD_EDGE',
          `Drill at ${drill.x},${drill.y} violates board-edge clearance ${rules.boardEdgeClearance}mm.`,
          `drills[${index}]`,
        ),
      );
    }
  }

  const padEntries = (board.components ?? []).flatMap((component, componentIndex) =>
    (component.pads ?? []).map((pad, padIndex) => ({
      ref: `${component.ref}.${pad.id}`,
      componentIndex,
      padIndex,
      point: absolutePadPoint(component, pad),
      drill: Number(pad.drill ?? 0),
      radius: padRadius(pad),
      layers: padLayers(component, pad),
    })),
  );

  for (let i = 0; i < padEntries.length; i += 1) {
    const pad = padEntries[i];
    if (pad.drill > 0 && pad.drill < rules.minStandardDrillDiameter - GEOMETRY_EPSILON_MM) {
      issues.push(
        issue(
          'error',
          'DIM_PAD_DRILL_DIAMETER',
          `${pad.ref} drill ${pad.drill}mm is below standard JLC board-factory minimum ${rules.minStandardDrillDiameter}mm.`,
          `components[${pad.componentIndex}].pads[${pad.padIndex}].drill`,
        ),
      );
    }
    if (!pointInsideBounds(pad.point, outline, rules.boardEdgeClearance)) {
      issues.push(
        issue(
          'error',
          'DIM_PAD_BOARD_EDGE',
          `${pad.ref} violates board-edge clearance ${rules.boardEdgeClearance}mm.`,
          `components[${pad.componentIndex}].pads[${pad.padIndex}]`,
        ),
      );
    }
    for (let j = i + 1; j < padEntries.length; j += 1) {
      const other = padEntries[j];
      const dist = Math.hypot(pad.point[0] - other.point[0], pad.point[1] - other.point[1]);
      if (pad.drill > 0 && other.drill > 0) {
        const holeGap = dist - pad.drill / 2 - other.drill / 2;
        if (holeGap < rules.minPadHoleToHoleSpacing - GEOMETRY_EPSILON_MM) {
          issues.push(
            issue(
              'error',
              'DIM_PAD_HOLE_CLEARANCE',
              `${pad.ref} and ${other.ref} violate hole-to-hole clearance ${rules.minPadHoleToHoleSpacing}mm.`,
              `components[${pad.componentIndex}].pads[${pad.padIndex}]`,
            ),
          );
        }
      }
      if (!pad.layers.some((layer) => other.layers.includes(layer))) continue;
      const copperGap = dist - pad.radius - other.radius;
      const minClear =
        pad.drill > 0 || other.drill > 0
          ? (rules.minPthToPadClearance ?? rules.minPadToPadClearance)
          : rules.minPadToPadClearance;
      if (copperGap < minClear - GEOMETRY_EPSILON_MM) {
        issues.push(
          issue(
            'error',
            'DIM_PAD_CLEARANCE',
            `${pad.ref} and ${other.ref} violate pad clearance ${minClear}mm.`,
            `components[${pad.componentIndex}].pads[${pad.padIndex}]`,
          ),
        );
      }
    }
  }

  return issues;
}
