/**
 * [INPUT]: 依赖 node:crypto、node:fs、node:path、project/catalog-snapshots 的 readProjectComponentSnapshots、project/delivery-board-offline 的 B 组板级双轨逻辑与 generated/cli-core.generated.js（evaluateDeliveryChecklist、boardWithCurrentDesignConstraints、parseProjectDesignConstraintsContent、boardIssueCategory、computeDeliveryBoardContractPreflight、inspectNominalAndEstimatedPadGeometry、unverifiedPadAcceptanceState、webGeometryConfirmationState、PROJECT_TRUTH_PATHS_BY_TARGET、joinStructureFiles 等同源规则）。
 * [OUTPUT]: 对外提供 readOptionalJson、evaluateDeliveryChecklistOffline(root) 以及委托封装的 inspectBoardConfirmationsOffline(root)、submitBoardAiVerificationOffline(root, req)、resetBoardConfirmationOffline(root, group, track)：离线读取项目文件、刷新设计约束以检验 DRC 有效性、核对名义/估计焊盘与知晓记录、核对 .iterx/verification/*.json 证据文件 SHA-256 与 选型/ 目录快照摘要新鲜度（无法证明新鲜度或存在未执行实时 OCCT/物理检查的 3D 结构时严格 fail-closed 阻断）。
 * [POS]: project 的离线最终交付评估入口，被 commands/deliver.mjs 消费；与桌面主进程 project-delivery-checklist.ts 共享同一份 cli-core 判定口径。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { readProjectComponentSnapshots } from './catalog-snapshots.mjs';
import { validateBoardDimensionsOffline } from './board-dimensions-offline.mjs';
import {
  detectSupersededPadIndicators,
  inspectBoardConfirmationsOffline as inspectBoardConfirmationsImpl,
  resetBoardConfirmationOffline as resetBoardConfirmationImpl,
  submitBoardAiVerificationOffline as submitBoardAiVerificationImpl,
} from './delivery-board-offline.mjs';
import {
  boardIssueCategory,
  BoardNetlistSchema,
  BoardSchema,
  boardWithCurrentDesignConstraints,
  computeDeliveryBoardContractPreflight,
  DELIVERY_CHECKLIST_PATH,
  DESIGN_CONSTRAINTS_INVALID_MESSAGE,
  DESIGN_CONSTRAINTS_PATH,
  evaluateDeliveryChecklist,
  inspectNominalAndEstimatedPadGeometry,
  joinStructureFiles,
  MechanicalRelationsDocumentSchema,
  MountingDocumentSchema,
  parseDeliveryChecklistRecord,
  parseProjectDesignConstraintsContent,
  ProductAssemblySchema,
  PROJECT_TRUTH_PATHS_BY_TARGET,
  UNVERIFIED_PAD_ACCEPTANCE_PATH,
  UnverifiedPadAcceptanceRecordSchema,
  unverifiedPadAcceptanceState,
  WEB_GEOMETRY_CONFIRMATION_PATH,
  WebGeometryConfirmationRecordSchema,
  webGeometryConfirmationState,
} from '../generated/cli-core.generated.js';

const VALID_VERIFICATION_VERDICTS = new Set(['passed', 'failed', 'blocked', 'partial', 'unverifiable']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;

async function readTextTracked(root, rel) {
  try {
    return { status: 'ok', text: await readFile(join(root, rel), 'utf8') };
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'corrupt', reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function readJsonTracked(root, rel) {
  const raw = await readTextTracked(root, rel);
  if (raw.status !== 'ok') return raw;
  try {
    return { status: 'ok', data: JSON.parse(raw.text.replace(/^\uFEFF/u, '')) };
  } catch (error) {
    return { status: 'corrupt', reason: error instanceof Error ? error.message : 'invalid JSON' };
  }
}

export async function readOptionalJson(root, rel) {
  const res = await readJsonTracked(root, rel);
  return res.status === 'ok' ? res.data : null;
}

async function fileExists(root, rel) {
  try {
    return (await stat(join(root, rel))).isFile();
  } catch {
    return false;
  }
}

const CATALOG_JSON_FIELDS = [
  'power',
  'footprint',
  'pin_groups',
  'part_model',
  'part_pins',
  'simulation_pin_map',
  'blocks',
  'driver',
  'compatibility',
  'tags',
  'purchase_urls',
  'taobao_image_urls',
  'specs',
  'meta_ext',
];

/** 与桌面 shared toCatalogPart() 等价：把目录 Raw 形态的 JSON 字符串字段安全解析为对象/数组，保证离线与在线口径一致。 */
export function normalizeCatalogSnapshotPart(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const out = { ...raw };
  for (const field of CATALOG_JSON_FIELDS) {
    const value = raw[field];
    if (typeof value === 'string') {
      try {
        out[field] = JSON.parse(value);
      } catch {
        out[field] = null;
      }
    }
  }
  return out;
}

/** 扫描项目 选型/ 目录下所有采用快照（skus/*.json 优先于 part.json），统一做 toCatalogPart 规范化，损坏快照计入 corruptFiles（fail-closed）。 */
async function readCatalogSnapshotsLocal(root, corruptFiles = []) {
  const records = [];
  const corruptSnapshots = [];
  const base = join(root, '选型');
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const perEntry = await Promise.all(entries.map(async (entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      if (!entry.isFile() || !entry.name.endsWith('.json')) return [];
      const rel = normalizeProjectRelPath(relative(root, full));
      try {
        const parsed = JSON.parse((await readFile(full, 'utf8')).replace(/^\uFEFF/u, ''));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return [normalizeCatalogSnapshotPart(parsed)];
        }
        const entryErr = { path: rel, reason: 'catalog snapshot must be a JSON object' };
        corruptSnapshots.push(entryErr);
        corruptFiles.push(entryErr);
      } catch (error) {
        const entryErr = {
          path: rel,
          reason: error instanceof Error ? error.message : 'invalid JSON in catalog snapshot',
        };
        corruptSnapshots.push(entryErr);
        corruptFiles.push(entryErr);
      }
      return [];
    }));
    return perEntry.flat();
  }
  records.push(...(await walk(base)));
  records.sort((a, b) => {
    const aIsSku = Boolean(a.sku_id);
    const bIsSku = Boolean(b.sku_id);
    return aIsSku === bIsSku ? 0 : aIsSku ? -1 : 1;
  });
  const map = {};
  for (const parsed of records) {
    const keys = parsed.sku_id
      ? [parsed.sku_id, parsed.slug, parsed.id, parsed.part_id]
      : [parsed.part_id, parsed.slug, parsed.id];
    for (const key of keys) {
      if (typeof key === 'string' && key.trim() && !map[key.trim()]) {
        map[key.trim()] = parsed;
      }
    }
  }
  return { map, corruptSnapshots };
}

function normalizeProjectRelPath(rawPath) {
  return String(rawPath ?? '').replace(/\\/gu, '/').trim();
}

function resolveContainedPath(root, relPath) {
  const clean = normalizeProjectRelPath(relPath);
  if (!clean) return null;
  const full = resolve(root, clean);
  const rel = relative(root, full);
  if (!rel || isAbsolute(rel) || rel.startsWith('..')) return null;
  return full;
}

/** 与桌面 project-truth-project-catalog.projectCatalogDigest 同源计算 选型/ 采用快照 SHA-256。 */
export async function computeProjectCatalogDigestLocal(root) {
  try {
    const snapshots = await readProjectComponentSnapshots(root);
    const sorted = [...snapshots].sort((a, b) => a.path.localeCompare(b.path, 'en-US'));
    return {
      ok: true,
      digest: createHash('sha256').update(JSON.stringify(sorted)).digest('hex'),
    };
  } catch {
    return { ok: false, digest: null };
  }
}

/** 提取验证报告内记录的 选型/ 目录快照摘要前缀（catalog_revision.etag 的 `<projectCatalogDigest>:<libEtag>`）。 */
function extractRecordedProjectCatalogDigests(report) {
  const digests = new Set();
  if (!Array.isArray(report.checks)) return digests;
  for (const check of report.checks) {
    const nested = check?.evidence?.checks;
    if (!Array.isArray(nested)) continue;
    for (const item of nested) {
      const etag = item?.details?.catalog_revision?.etag;
      if (typeof etag !== 'string' || !etag.includes(':')) continue;
      const prefix = etag.slice(0, etag.indexOf(':')).trim().toLowerCase();
      if (SHA256_HEX_RE.test(prefix)) digests.add(prefix);
    }
  }
  return digests;
}

/**
 * 离线读取 .iterx/verification/<target>.json 并核验其中记录的文件 SHA-256 证据与 选型/ 快照摘要：
 * - 任一记录文件的存在性、SHA-256 或 选型/ 快照摘要与磁盘不一致 → stale=true；
 * - 缺少 input_digest、target 不匹配、缺少文件哈希证据或漏覆盖目标文件集合中磁盘存在的文件 → freshnessUnverified=true（fail-closed）；
 * - 报告 JSON 损坏 → verdict='blocked', freshnessUnverified=true。
 */
export async function readLocalVerificationSummary(root, target, localCatalogDigest) {
  const tracked = await readJsonTracked(root, `.iterx/verification/${target}.json`);
  if (tracked.status === 'missing') return { present: false };
  if (tracked.status === 'corrupt' || !tracked.data || typeof tracked.data !== 'object' || Array.isArray(tracked.data)) {
    return {
      present: true,
      verdict: 'blocked',
      stale: false,
      freshnessUnverified: true,
      summary: `验证报告 .iterx/verification/${target}.json 损坏无法解析`,
    };
  }
  const report = tracked.data;
  if (typeof report.target === 'string' && report.target !== target) {
    return {
      present: true,
      verdict: 'blocked',
      stale: false,
      freshnessUnverified: true,
      summary: `验证报告目标不匹配（期望 ${target}，实际 ${report.target}）`,
    };
  }
  const verdict = VALID_VERIFICATION_VERDICTS.has(report.verdict) ? report.verdict : 'blocked';

  const consistencyCheck = Array.isArray(report.checks)
    ? report.checks.find((c) => c?.check === 'consistency' && Array.isArray(c?.evidence?.files)) ??
      report.checks.find((c) => Array.isArray(c?.evidence?.files) && c.evidence.files.length > 0)
    : null;
  const evidenceFiles = consistencyCheck?.evidence?.files ?? null;

  let stale = false;
  let freshnessUnverified = typeof report.input_digest !== 'string' || !report.input_digest.trim();

  if (!evidenceFiles || evidenceFiles.length === 0) {
    // 桌面端真实 `verify assembly` 回执的 `input_digest` 为 null 且无 `evidence.files[]`，
    // 其密码学新鲜度锚定在 `product_assembly_verification` 的 `stale`/`mechanicalRelationsStale`
    // 与 `installationInspection.{inputDigest,version,relationsVersion}` 上。
    const asmCheck =
      target === 'assembly' && Array.isArray(report.checks)
        ? report.checks.find((c) => c?.evidence?.kind === 'product_assembly_verification')
        : null;
    const ev = asmCheck?.evidence;
    const inst = ev?.installationInspection;
    const recordedInputDigest = typeof inst?.inputDigest === 'string' ? inst.inputDigest.trim() : '';
    if (ev && (ev.stale === true || ev.mechanicalRelationsStale === true)) {
      stale = true;
      freshnessUnverified = false;
    } else if (
      ev &&
      ev.stale === false &&
      ev.mechanicalRelationsStale === false &&
      recordedInputDigest
    ) {
      const asmPath = resolveContainedPath(root, 'design/structure/assembly.json');
      if (!asmPath) {
        freshnessUnverified = true;
      } else {
        try {
          const asmBytes = await readFile(asmPath);
          const asmDoc = JSON.parse(asmBytes.toString('utf8'));
          const diskInputDigest = typeof asmDoc?.inputDigest === 'string' ? asmDoc.inputDigest.trim() : '';
          if (!diskInputDigest) {
            freshnessUnverified = true;
          } else if (diskInputDigest !== recordedInputDigest) {
            stale = true;
            freshnessUnverified = false;
          } else {
            let anchorStale = false;
            const recordedVersion = typeof inst?.version === 'string' ? inst.version.trim().toLowerCase() : '';
            if (recordedVersion.startsWith('sha256:')) {
              const actualAsmVersion = `sha256:${createHash('sha256').update(asmBytes).digest('hex')}`;
              if (actualAsmVersion !== recordedVersion) anchorStale = true;
            }
            const recordedRelVer =
              typeof inst?.relationsVersion === 'string'
                ? inst.relationsVersion.trim().toLowerCase().replace(/^sha256:/, '')
                : '';
            if (!anchorStale && recordedRelVer) {
              const relPath = resolveContainedPath(root, 'design/mechanical-relations.json');
              if (!relPath) {
                freshnessUnverified = true;
              } else {
                try {
                  const relBytes = await readFile(relPath);
                  const actualRelSha = createHash('sha256').update(relBytes).digest('hex');
                  if (actualRelSha !== recordedRelVer) anchorStale = true;
                } catch {
                  anchorStale = true;
                }
              }
            }
            if (anchorStale) {
              stale = true;
              freshnessUnverified = false;
            } else if (!recordedRelVer || resolveContainedPath(root, 'design/mechanical-relations.json')) {
              freshnessUnverified = false;
            }
          }
        } catch {
          freshnessUnverified = true;
        }
      }
    } else {
      freshnessUnverified = true;
    }
  } else {
    const coveredPaths = new Set();
    const checks = await Promise.all(evidenceFiles.map(async (entry) => {
      if (!entry || typeof entry !== 'object') return { freshnessUnverified: true };
      const normPath = normalizeProjectRelPath(entry.path);
      const fullPath = resolveContainedPath(root, normPath);
      if (!fullPath) return { freshnessUnverified: true };
      coveredPaths.add(normPath);

      if (entry.present === false) {
        return (await fileExists(root, normPath)) ? { stale: true } : {};
      }
      if (entry.present !== true) return { freshnessUnverified: true };
      const expectedSha = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
      if (!expectedSha) return { freshnessUnverified: true };
      try {
        const bytes = await readFile(fullPath);
        const actualSha = createHash('sha256').update(bytes).digest('hex');
        return actualSha !== expectedSha ? { stale: true } : {};
      } catch {
        return { stale: true };
      }
    }));
    for (const r of checks) {
      if (r.stale) stale = true;
      if (r.freshnessUnverified) freshnessUnverified = true;
    }

    // 关键输入文件覆盖核对：与桌面 PROJECT_TRUTH_PATHS_BY_TARGET 同源，防止漏覆关键输入文件的残缺报告在离线被误判新鲜。
    const requiredCandidates = PROJECT_TRUTH_PATHS_BY_TARGET[target] ?? ['src/main.ino'];
    const missingCoverage = await Promise.all(
      requiredCandidates.map(async (candidate) => !coveredPaths.has(candidate) && (await fileExists(root, candidate))),
    );
    if (missingCoverage.some(Boolean)) freshnessUnverified = true;
  }

  // 核对 选型/ 采用快照目录摘要：与桌面 projectCatalogDigest 同源，修改 选型/ 快照即令验证过期。
  const recordedCatalogDigests = extractRecordedProjectCatalogDigests(report);
  if (recordedCatalogDigests.size > 0) {
    if (!localCatalogDigest?.ok || !localCatalogDigest.digest) {
      freshnessUnverified = true;
    } else if ([...recordedCatalogDigests].some((d) => d !== localCatalogDigest.digest)) {
      stale = true;
    }
  }

  return {
    present: true,
    verdict,
    stale,
    ...(freshnessUnverified && !stale ? { freshnessUnverified: true } : {}),
    unverifiableCount: report.functional_acceptance?.unverifiable?.length ?? report.unverifiable?.length ?? 0,
    unconfirmedCount: report.functional_acceptance?.unconfirmed?.length ?? 0,
    summary: typeof report.verdict_message === 'string' ? report.verdict_message : undefined,
  };
}

async function readLocalProductAssemblyTracked(root) {
  const assemblyPath = join(root, 'design', 'structure', 'assembly.json');
  let rawText;
  try {
    rawText = await readFile(assemblyPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'corrupt', reason: error instanceof Error ? error.message : String(error) };
  }
  const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
  const readPart = (rel) => {
    try {
      return readFileSync(join(root, 'design', 'structure', rel), 'utf8');
    } catch {
      return null;
    }
  };
  try {
    return { status: 'ok', data: joinStructureFiles(rawText, readPart, sha256) };
  } catch (joinErr) {
    try {
      const parsed = ProductAssemblySchema.safeParse(JSON.parse(rawText.replace(/^\uFEFF/u, '')));
      if (parsed.success) return { status: 'ok', data: parsed.data };
      return {
        status: 'corrupt',
        reason: parsed.error.issues[0]?.message ?? (joinErr instanceof Error ? joinErr.message : 'invalid assembly'),
      };
    } catch (parseErr) {
      return {
        status: 'corrupt',
        reason: parseErr instanceof Error ? parseErr.message : 'invalid assembly JSON',
      };
    }
  }
}

/** 离线/本地兜底评估：使用与桌面端完全相同的 cli-core 规则；刷新设计约束验证 DRC 有效性、核验验证报告文件哈希，存在 3D 外壳时保持 liveCheckRan=false（受阻）。 */
export async function evaluateDeliveryChecklistOffline(root) {
  const corruptFiles = [];
  const localCatalogDigest = await computeProjectCatalogDigestLocal(root);
  const [
    selectionRead,
    catalogRead,
    netlistRead,
    boardRead,
    constraintsRead,
    mountingRead,
    relationsRead,
    enclosureIntentRead,
    assemblyRead,
    rawChecklist,
    jlcWorkflowRead,
    rawWebGeo,
    rawUnverifiedPadAcceptance,
    hasFirmwareSource,
    firmwareVerification,
    simulationVerification,
  ] = await Promise.all([
    readJsonTracked(root, 'docs/01-selection.json'),
    readCatalogSnapshotsLocal(root, corruptFiles),
    readJsonTracked(root, 'board/netlist.json'),
    readJsonTracked(root, 'board/board.json'),
    readTextTracked(root, DESIGN_CONSTRAINTS_PATH),
    readJsonTracked(root, 'design/mounting.json'),
    readJsonTracked(root, 'design/mechanical-relations.json'),
    readJsonTracked(root, 'design/enclosure-intent.json'),
    readLocalProductAssemblyTracked(root),
    readOptionalJson(root, DELIVERY_CHECKLIST_PATH),
    readJsonTracked(root, 'jlc-workflow.json'),
    readOptionalJson(root, WEB_GEOMETRY_CONFIRMATION_PATH),
    readOptionalJson(root, UNVERIFIED_PAD_ACCEPTANCE_PATH),
    fileExists(root, 'src/main.ino'),
    readLocalVerificationSummary(root, 'firmware', localCatalogDigest),
    readLocalVerificationSummary(root, 'simulation', localCatalogDigest),
  ]);

  const catalogSnapshots = catalogRead.map;
  const corruptCatalogSnapshots = catalogRead.corruptSnapshots;

  if (selectionRead.status === 'corrupt') {
    corruptFiles.push({ path: 'docs/01-selection.json', reason: selectionRead.reason });
  }
  const rawSelection = selectionRead.status === 'ok' ? selectionRead.data : null;

  let currentConstraints;
  let constraintsCorrupt = false;
  if (constraintsRead.status === 'corrupt') {
    constraintsCorrupt = true;
    corruptFiles.push({ path: DESIGN_CONSTRAINTS_PATH, reason: constraintsRead.reason });
  } else if (constraintsRead.status === 'ok') {
    const parsedConstraints = parseProjectDesignConstraintsContent(
      constraintsRead.text.replace(/^\uFEFF/u, ''),
    );
    if (parsedConstraints.ok) {
      currentConstraints = parsedConstraints.constraints;
    } else {
      constraintsCorrupt = true;
      corruptFiles.push({ path: DESIGN_CONSTRAINTS_PATH, reason: DESIGN_CONSTRAINTS_INVALID_MESSAGE });
    }
  }

  let board = null;
  if (boardRead.status === 'corrupt') {
    corruptFiles.push({ path: 'board/board.json', reason: boardRead.reason });
  } else if (boardRead.status === 'ok') {
    const parsedBoard = BoardSchema.safeParse(boardRead.data);
    if (parsedBoard.success) {
      // 与桌面主进程 refreshBoardDesignConstraints 保持同源：板图相关约束变更即令旧 DRC 缓存失效。
      board = constraintsCorrupt
        ? parsedBoard.data
        : boardWithCurrentDesignConstraints(parsedBoard.data, currentConstraints);
    } else {
      corruptFiles.push({
        path: 'board/board.json',
        reason: parsedBoard.error.issues[0]?.message ?? 'invalid board schema',
      });
    }
  }

  let validNetlist = null;
  if (netlistRead.status === 'corrupt') {
    corruptFiles.push({ path: 'board/netlist.json', reason: netlistRead.reason });
  } else if (netlistRead.status === 'ok') {
    const parsedNetlist = BoardNetlistSchema.safeParse(netlistRead.data);
    if (parsedNetlist.success) {
      validNetlist = parsedNetlist.data;
    } else {
      corruptFiles.push({
        path: 'board/netlist.json',
        reason: parsedNetlist.error.issues[0]?.message ?? 'invalid netlist schema',
      });
    }
  }
  const netlist = validNetlist
    ? {
        nets: validNetlist.nets.map((net) => ({
          id: net.id,
          name: net.name,
          endpoints: (net.pins ?? [])
            .map((pin) => {
              const dot = pin.lastIndexOf('.');
              if (dot <= 0 || dot === pin.length - 1) return null;
              return { componentRef: pin.slice(0, dot), partPinId: pin.slice(dot + 1) };
            })
            .filter(Boolean),
        })),
      }
    : null;

  let mounting = null;
  if (mountingRead.status === 'corrupt') {
    corruptFiles.push({ path: 'design/mounting.json', reason: mountingRead.reason });
  } else if (mountingRead.status === 'ok') {
    const parsedMounting = MountingDocumentSchema.safeParse(mountingRead.data);
    if (parsedMounting.success) {
      mounting = parsedMounting.data;
    } else {
      corruptFiles.push({
        path: 'design/mounting.json',
        reason: parsedMounting.error.issues[0]?.message ?? 'invalid mounting schema',
      });
    }
  }

  let mechanicalRelations = null;
  if (relationsRead.status === 'corrupt') {
    corruptFiles.push({ path: 'design/mechanical-relations.json', reason: relationsRead.reason });
  } else if (relationsRead.status === 'ok') {
    const parsedRelations = MechanicalRelationsDocumentSchema.safeParse(relationsRead.data);
    if (parsedRelations.success) {
      mechanicalRelations = parsedRelations.data;
    } else {
      corruptFiles.push({
        path: 'design/mechanical-relations.json',
        reason: parsedRelations.error.issues[0]?.message ?? 'invalid mechanical relations schema',
      });
    }
  }

  if (enclosureIntentRead.status === 'corrupt') {
    corruptFiles.push({ path: 'design/enclosure-intent.json', reason: enclosureIntentRead.reason });
  }
  const rawEnclosureIntent = enclosureIntentRead.status === 'ok' ? enclosureIntentRead.data : null;

  let assembly = null;
  if (assemblyRead.status === 'corrupt') {
    corruptFiles.push({ path: 'design/structure/assembly.json', reason: assemblyRead.reason });
  } else if (assemblyRead.status === 'ok') {
    assembly = assemblyRead.data;
  }

  const existingRecord = rawChecklist ? parseDeliveryChecklistRecord(rawChecklist) : null;

  if (jlcWorkflowRead.status === 'corrupt') {
    corruptFiles.push({ path: 'jlc-workflow.json', reason: jlcWorkflowRead.reason });
  }
  const rawJlcWorkflow = jlcWorkflowRead.status === 'ok' ? jlcWorkflowRead.data : null;

  let boardPreflight = null;
  if (board) {
    const issues = board.drcResult?.issues ?? [];
    const jlcBlockers = [];
    let jlcReady;
    if (rawJlcWorkflow && typeof rawJlcWorkflow === 'object') {
      jlcReady = rawJlcWorkflow.ok === true;
      if (rawJlcWorkflow.preflight && typeof rawJlcWorkflow.preflight === 'object') {
        for (const val of Object.values(rawJlcWorkflow.preflight)) {
          if (val && typeof val === 'object' && Array.isArray(val.blockers)) {
            for (const b of val.blockers) {
              const s = String(b ?? '').trim();
              if (s && !jlcBlockers.includes(s)) jlcBlockers.push(s);
            }
          }
        }
      }
    }
    const parsedWebGeo = rawWebGeo ? WebGeometryConfirmationRecordSchema.safeParse(rawWebGeo) : null;
    const webState = webGeometryConfirmationState(board, parsedWebGeo?.success ? parsedWebGeo.data : null);
    const unverifiedPads = inspectNominalAndEstimatedPadGeometry(board).filter((item) => item.padIds.length > 0);
    const supersededRefs = detectSupersededPadIndicators(boardRead.data, board);
    const parsedPadAccept = rawUnverifiedPadAcceptance
      ? UnverifiedPadAcceptanceRecordSchema.safeParse(rawUnverifiedPadAcceptance)
      : null;
    const padAcceptance = unverifiedPadAcceptanceState(
      board,
      unverifiedPads,
      parsedPadAccept?.success ? parsedPadAccept.data : null,
    );
    const blockingUnverifiedRefs = new Set(
      (padAcceptance.accepted ? [] : unverifiedPads).map((item) => item.ref),
    );
    // superseded 封装绝不可通过人工或 AI 确认绕过，始终计入阻断未核实焊盘清单
    for (const ref of supersededRefs) blockingUnverifiedRefs.add(ref);
    const dimensionErrors = validateBoardDimensionsOffline(board).filter(
      (item) => item.severity === 'error',
    ).length;
    const contractPreflight = computeDeliveryBoardContractPreflight({
      selection: rawSelection,
      netlist: validNetlist,
      board,
    });
    boardPreflight = {
      drcErrors: issues.filter((i) => boardIssueCategory(i) === 'drc' && i.severity === 'error').length,
      drcWarnings: issues.filter((i) => boardIssueCategory(i) === 'drc' && i.severity === 'warn').length,
      ercErrors: issues.filter((i) => boardIssueCategory(i) === 'erc' && i.severity === 'error').length,
      reviewErrors: issues.filter((i) => boardIssueCategory(i) === 'constraint' && i.severity === 'error').length,
      dimensionErrors,
      unresolvedTraces: (board.traces ?? []).filter((t) => Boolean(t.unresolved)).length,
      networkDesignStale: contractPreflight.networkDesignStale,
      manufacturingContractErrors: contractPreflight.manufacturingContractErrors,
      unverifiedPadRefs: [...blockingUnverifiedRefs],
      webGeometryUnconfirmedRefs: webState.required && !webState.confirmed ? webState.items.map((item) => item.ref) : [],
      ...(jlcReady !== undefined ? { jlcReady } : {}),
      ...(jlcBlockers.length ? { jlcBlockers } : {}),
    };
  }

  const assemblyVerification = assembly
    ? {
        present: true,
        stale: false,
        interferenceStatus: 'unchecked',
        placeholderModelRefs: assembly.modules.filter((m) => !m.modelSha256).map((m) => m.ref),
        liveCheckRan: false,
      }
    : { present: false };

  const report = evaluateDeliveryChecklist({
    selection: rawSelection && typeof rawSelection === 'object' ? rawSelection : null,
    catalogSnapshots,
    netlist,
    board,
    mounting,
    assembly,
    mechanicalRelations,
    enclosureIntent: rawEnclosureIntent && typeof rawEnclosureIntent === 'object' ? rawEnclosureIntent : null,
    boardPreflight,
    assemblyVerification,
    assemblySimulations: [],
    firmwareVerification,
    simulationVerification,
    hasFirmwareSource,
    hasStructureFiles: assemblyRead.status !== 'missing',
    corruptFiles,
    existingRecord,
  });

  // 选型/ 下存在损坏 JSON 快照时严格 fail-closed：硬阻断 pin-orientation 并刷新总状态
  if (corruptCatalogSnapshots.length > 0) {
    const corruptFindings = corruptCatalogSnapshots.map((entry) => ({
      severity: 'error',
      code: 'CATALOG_SNAPSHOT_CORRUPT',
      ref: entry.path,
      message: `元件快照 ${entry.path} 损坏无法解析：${entry.reason}`,
    }));
    const items = report.items.map((item) => {
      if (item.id !== 'pin-orientation') return item;
      return {
        ...item,
        status: 'failed',
        canConfirm: false,
        summary: `选型/ 存在 ${corruptCatalogSnapshots.length} 份损坏元件快照，禁止放行`,
        findings: [...corruptFindings, ...item.findings],
        requiredAction: '修复或重新采用损坏的 选型/ 元件快照后重跑校验',
      };
    });
    const summary = {
      total: items.length,
      passed: items.filter((i) => i.status === 'passed').length,
      failed: items.filter((i) => i.status === 'failed').length,
      blocked: items.filter((i) => i.status === 'blocked').length,
      needsConfirmation: items.filter((i) => i.status === 'needs_confirmation').length,
    };
    return {
      ...report,
      ready: false,
      verdict: 'failed',
      items,
      summary,
    };
  }

  return report;
}

const ioHelpers = { readJsonTracked, readOptionalJson };

export function inspectBoardConfirmationsOffline(root) {
  return inspectBoardConfirmationsImpl(root, ioHelpers);
}

export function submitBoardAiVerificationOffline(root, req) {
  return submitBoardAiVerificationImpl(root, req, ioHelpers);
}

export function resetBoardConfirmationOffline(root, group, track = 'all') {
  return resetBoardConfirmationImpl(root, group, track, ioHelpers);
}
