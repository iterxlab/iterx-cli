/**
 * [INPUT]: 依赖 cli-core 的选型连接摘要 selectionConnectionSourceDigest 与 declareRegisteredFirmwareDependencies、./network.mjs 的网表写边界 serializeNetlist，
 *          以及 templates/ 下的预生成固件、配方定义、冒烟计划与 harness 模板（并接收 create 注入的目录采用结果 adopted）。
 * [OUTPUT]: 对外提供 HARNESSES、RECIPES、HARNESS_FILES、harnessFiles、starterProjectSummary、starterBuildGuide、starterTemplateRequirements、projectFiles 等脚手架文件组装函数（网表成员只存连接实例引用，针脚与身份在 选型/ 采用快照；选型不存模块关系；iterx.json.description、docs/02-build-guide.md 与 README.md 默认使用基于项目名与主控板型的中性文案，不泄漏 Blink 点灯占位词）。
 * [POS]: project 的起步工程生成层：逐文件复刻桌面端 ProjectService.create 输出格式，供 commands/create、init、setup 消费；同时向 commands/publish 提供起步模板占位文案识别与项目摘要格式。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/**
 * 项目骨架：逐文件复刻桌面端 ProjectService.create（apps/desktop/electron/services/project.ts）
 * 对“需求起步/社区样板”模板写出的文件包（community-project-templates.ts communityProjectTemplateFiles）
 * 与 stageTemplates / .gitkeep 目录占位，格式与桌面端逐字节一致（2 空格 JSON + 结尾换行）：
 *
 * | 文件 | 桌面端来源 | 格式 |
 * |---|---|---|
 * | iterx.json | project.ts create + manifest-store.ts writeWithinLock | ProjectManifestSchema（schemaVersion 2，stages=defaultProjectStageBindings，minAppVersion 2.0.0） |
 * | README.md | community-project-templates.ts sampleReadme | markdown |
 * | docs/00-requirement.md | communityProjectTemplateFiles | `# <name>\n\n<需求>\n` |
 * | docs/01-selection.json | createSelection → SelectionDocumentSchema | version 1.3.0，items[{source,id,instance_id,qty,firmware_board_id?}]（无 connections：模块关系由网表派生） |
 * | docs/02-build-guide.md | communityProjectTemplateFiles | `# 搭建与验收\n\n…\n` |
 * | docs/project-origin.json | communityProjectTemplateFiles（starter 来源记录） | {schemaVersion 1, source, projectId, profileId, projectVersion, generatedAt} |
 * | src/main.ino | renderArduinoProgram(IR) | 固定 7 分区；模板经 templates/_desktop/generate.mts 用桌面端 parser/codegen 规范化 |
 * | src/main.blocks.xml | projectArduinoProgramToBlocklyXml(IR).xml + '\n' | 由同一 generate.mts 预生成，与 main.ino 同源 |
 * | board/netlist.json | serializeNetworkDesignDocument（network-design.ts） | v2：source.selectionDigest + endpoints/binding，成员不含 part_model/part_pins |
 * | board/intent.json | project.ts defaultBoardIntentJson | BoardIntent 1.0.0 空占位（无 connections） |
 * | board/board.json | project.ts defaultBoardJson | Board 1.0.0，100×100 mm 空板 |
 * | board/{cam,gerber,jlc}/.gitkeep, simulation/.gitkeep, simulation/firmware/.gitkeep | project.ts create 第 3 步 | 空文件 |
 *
 * 桌面端不在创建时写 src/main.blocks.json（Blockly 编辑器缓存）与 simulation/* 派生物，这里同样不写。
 * CLI 额外文件：sim/smoke.plan.json（iterx sim run --plan 的 SimScenarioPlan，模板变量与主控位号 U1 已填好）与 .gitignore。
 * iterx.json firmware.dependencies：按 src/main.ino 的 #include 用桌面端 declareRegisteredFirmwareDependencies（cli-core）写入 registry 精确锁与依赖闭包，
 * 与桌面写项目时的自动补锁同一规则，新项目不必先 sync 就能过依赖闸门。
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { serializeNetlist } from './network.mjs';
import { declareRegisteredFirmwareDependencies, selectionConnectionSourceDigest } from '../generated/cli-core.generated.js';

const TEMPLATES = new URL('../../templates/', import.meta.url);

/** packages/shared/src/ipc/index.ts PROJECT_MIN_APP_VERSION */
export const PROJECT_MIN_APP_VERSION = '2.0.0';

/** packages/shared/src/ipc/index.ts DEFAULT_PROJECT_STAGE_BINDINGS，键序按 ProjectStageBindingSchema（id,order,title,file,files,dir,kind）。 */
export function defaultProjectStageBindings() {
  return [
    { id: 'need', order: 0, title: '需求', file: 'docs/00-requirement.md', kind: 'markdown' },
    { id: 'select', order: 1, title: '方案', file: 'docs/01-selection.json', kind: 'json' },
    { id: 'code', order: 2, title: '行为编程', file: 'src/main.blocks.xml', kind: 'blockly' },
    {
      id: 'connection', order: 3, title: '连接', file: 'board/netlist.json',
      files: [
        { path: 'board/netlist.json', kind: 'json' },
        { path: 'simulation/manifest.json', kind: 'json' },
        { path: 'simulation/scene.json', kind: 'json' },
        { path: 'simulation/firmware/main.ino', kind: 'code' },
        { path: 'simulation/firmware/main.py', kind: 'code' },
        { path: 'simulation/runtime-profile.json', kind: 'json' },
        { path: 'simulation/sim-report.json', kind: 'json' },
      ],
      kind: 'json',
    },
    {
      id: 'board', order: 4, title: '成板',
      files: [
        { path: 'board/netlist.json', kind: 'json' },
        { path: 'board/intent.json', kind: 'json' },
        { path: 'board/board.json', kind: 'json' },
        { path: 'board/manufacturing-settings.json', kind: 'json' },
        { path: 'board/jlc-plan.json', kind: 'json' },
        { path: 'board/design-report.md', kind: 'markdown' },
      ],
      dir: 'board/', kind: 'multi',
    },
    {
      id: 'make', order: 5, title: '打板',
      files: [
        { path: 'jlc-workflow.json', kind: 'json' },
        { path: 'board/jlc/jlc-upload-manifest.json', kind: 'json' },
      ],
      dir: 'board/jlc/', kind: 'multi',
    },
  ];
}

/** project.ts create 第 3 步：这些目录为空时写 .gitkeep。 */
export const STAGE_DIRS = Object.freeze(['board', 'board/cam', 'board/gerber', 'board/jlc', 'simulation', 'simulation/firmware']);

const j = (v) => `${JSON.stringify(v, null, 2)}\n`;

/** project.ts defaultBoardIntentJson */
export function defaultBoardIntentJson() {
  return j({ version: '1.0.0', source: 'docs/00-requirement.md', summary: '', requirements: [] });
}

/** project.ts defaultBoardJson（键序按 BoardSchema 解析结果） */
export function defaultBoardJson(projectName, iso) {
  return j({
    $schema: 'https://iterx.ai/schema/board.json',
    version: '1.0.0',
    meta: { name: projectName, units: 'mm', angleUnit: 'deg', origin: 'bottom-left', generator: 'iterxAI/project-template', createdAt: iso, updatedAt: iso },
    intent: { version: '1.0.0', source: 'board/intent.json', summary: '', requirements: [] },
    outline: { shape: 'rect', width: 100, height: 100, cornerRadius: 2, cutouts: [] },
    designRules: { minTraceWidth: 0.4, minClearance: 0.4, minHoleClearance: 0.4, boardEdgeClearance: 0.5, minDrillDiameter: 0.8, minAnnularRing: 0.3, componentClearance: 0.6, routeAngle: '45' },
    components: [], nets: [], traces: [], vias: [], drills: [], keepouts: [], copperZones: [],
  });
}

export function fillVars(text, vars) {
  return text.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

/** templates/<recipe>/generated/<boardId>/{main.ino,main.blocks.xml}（generate.mts 产物）。 */
export function generatedFirmware(recipe, boardId) {
  const dir = new URL(`${recipe}/generated/${boardId}/`, TEMPLATES);
  const ino = new URL('main.ino', dir), xml = new URL('main.blocks.xml', dir);
  if (!existsSync(ino) || !existsSync(xml)) return null;
  return { ino: readFileSync(ino, 'utf8'), xml: readFileSync(xml, 'utf8') };
}

export function generatedBoards(recipe) {
  const dir = new URL(`${recipe}/generated/`, TEMPLATES);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** 起步工程在 iterx.json.description 中的简洁项目摘要（不泄漏模板通用点灯占位文案）。 */
export function starterProjectSummary(name, boardId) {
  return boardId ? `${name} (${boardId})` : String(name ?? '');
}

/** 起步工程在 docs/02-build-guide.md 中的中性搭建与验收引导（基于项目名与主控板型，不硬编码 Blink 点灯占位步骤）。 */
export function starterBuildGuide(name, boardId, board = null) {
  const target = board?.displayName && board.displayName !== boardId
    ? `${board.displayName}（\`${boardId}\`）`
    : `\`${boardId}\``;
  return [
    `# ${name} 搭建与验收`,
    '',
    `目标主控：${target}`,
    '',
    '1. 断电状态下按 `docs/01-selection.json` 与 `board/netlist.json` 完成接线，并用 `iterx netlist pins` / `iterx parts get <id> --facts pins` 核对实物丝印；确认电源与地无短路前不要上电。',
    '2. 修改选型、网表或固件引脚后运行 `iterx sync` 与 `iterx check`，确保结构与依赖锁一致。',
    `3. 运行 \`iterx build\` 编译 \`${boardId}\` 固件，再运行 \`iterx sim run --plan sim/smoke.plan.json\`（或本项目定制的仿真计划）验证核心行为与串口输出。`,
    '4. 取得明确确认后执行 `iterx flash` 烧录，随后通过 `iterx monitor` 与实物操作逐项核对 `docs/00-requirement.md` 的验收标准。',
    '',
  ].join('\n');
}

/** 所有内置起步模板的 requirement 占位文案集合（用于 publish 防误发占位说明）。 */
export function starterTemplateRequirements() {
  const out = [];
  for (const dir of readdirSync(TEMPLATES)) {
    if (dir.startsWith('_')) continue;
    const recipeFile = new URL(`${dir}/recipe.json`, TEMPLATES);
    if (!existsSync(recipeFile)) continue;
    const req = JSON.parse(readFileSync(recipeFile, 'utf8')).requirement;
    if (typeof req === 'string' && req.trim()) out.push(req.trim());
  }
  return out;
}

function sampleReadme(name, boardId) {
  return `# ${name}

这是由 iterx CLI 基于 ${boardId} 创建的可编辑硬件项目，文件格式与 IterxAI 桌面端新建工程一致。

## 已带入

- 需求说明、模块方案与连接阶段成员
- 按真实 Part 针脚 id 写好的连接网络（board/netlist.json）
- 与固件目标 ${boardId} 绑定的可编译行为源码
- 同源 Blockly 投影和搭建验收指引

## 开始使用

1. 先在“方案”检查模块型号与采购变体（\`iterx parts get <id> --facts pins\`）。
2. 在“连接”按手头模块丝印确认每根针脚，未确认前不要接电。
3. 在“行为”阅读并调整 \`src/main.ino\` 的引脚常量。
4. \`iterx check\` 与 \`iterx build\` 通过后再连接实物，并按 \`docs/02-build-guide.md\` 验收。
`;
}

/**
 * @param {{ name:string, boardId:string, board:any, recipe:string, spec:any, now?:Date, id?:string, adopted?:Map<string, any>, description?:string, buildGuide?:string }} opts
 *   adopted：目录 id → 采用结果（parts/adopt.mjs，shared adoptCatalogPart）。有采用结果的成员写目录事实（kind/slug）与 选型/ 快照（针脚表在快照里），配方网络的针脚 id 以目录为准——
 *   配方引用了目录里不存在的针脚时，该成员退回静态写法并警告（不阻塞建工程）；没有针脚表的目录件照写、warning 里如实说明缺什么。
 * @returns {{ files: Record<string,string>, warnings: Array<{code:string,message:string,fix?:string}> }}
 */
export function projectFiles({ name, boardId, board, recipe, spec, now = new Date(), id = randomUUID(), adopted = new Map(), description, buildGuide }) {
  const iso = now.toISOString();
  const variant = spec.boards[boardId];
  const vars = variant.vars ?? {};
  const firmware = generatedFirmware(recipe, boardId);
  if (!firmware) throw new Error(`templates/${recipe}/generated/${boardId} missing; run templates/_desktop/generate.mts`);
  const parts = [{ ref: 'U1', id: board.mcuPartId, model: board.mcuModel, kind: 'mcu', role: '主控', firmwareBoardId: boardId }, ...spec.parts];

  const manifest = {
    schemaVersion: 2, id, name, version: '0.1.0', description: description ?? starterProjectSummary(name, boardId),
    createdAt: now.getTime(), updatedAt: now.getTime(), stages: defaultProjectStageBindings(),
    editMode: 'blockly_driven', minAppVersion: PROJECT_MIN_APP_VERSION, firmware: board.firmware, firmwareData: null,
  };
  const declared = declareRegisteredFirmwareDependencies(firmware.ino, manifest);
  if (declared) manifest.firmware = declared.manifest.firmware;
  // 键序与 SelectionDocumentSchema.parse 输出一致（桌面端 createSelection 落盘的就是解析结果）：version/updated_at 在最后。
  const usable = new Map();
  const warnings = [];
  const wired = new Map();
  for (const net of variant.nets ?? []) for (const pin of net.pins ?? []) { const i = pin.indexOf('.'); if (i > 0) (wired.get(pin.slice(0, i)) ?? wired.set(pin.slice(0, i), new Set()).get(pin.slice(0, i))).add(pin.slice(i + 1)); }
  for (const p of parts) {
    const a = adopted.get(p.id);
    if (!a) continue;
    const unknown = a.pinIds.length ? [...(wired.get(p.ref) ?? [])].filter((pin) => !a.pinIds.includes(pin)) : [];
    if (unknown.length) {
      warnings.push({ code: 'RECIPE_PINS_NOT_IN_CATALOG', message: `${p.ref} (${p.id}): the recipe wires pin(s) ${unknown.join(', ')} that the catalog part does not have (catalog pins: ${a.pinIds.join(', ')}); kept the static recipe form for ${p.ref} without the 选型/ adoption snapshot`, fix: `iterx netlist pins ${p.ref}, then fix the net with iterx netlist connect / disconnect (or iterx parts add ${p.id} --ref ${p.ref} to adopt it)` });
      continue;
    }
    if (a.missing.length && !p.firmwareBoardId) warnings.push({ code: 'RECIPE_PART_FACTS_MISSING', message: `${p.ref} (${p.id}) has no ${a.missing.join(', ')} in the catalog; the project is created without it (pin names are not verified and the part cannot be simulated as a device)`, fix: 'keep the part, wire by the module pin names, and tell the user; iterx parts add <id> re-adopts it once the catalog has the data' });
    usable.set(p.ref, a);
  }
  const selection = {
    items: parts.map((p) => {
      const a = usable.get(p.ref);
      return { ...(a ? a.selectionItem : { source: 'catalog', id: p.id }), instance_id: p.ref, qty: 1, ...(p.firmwareBoardId ? { firmware_board_id: p.firmwareBoardId } : {}) };
    }),
    notes: `基于 ${boardId} 起步工程创建；采购变体与针脚必须在实物接线前复核。`,
    version: '1.3.0', updated_at: iso,
  };
  const netlist = serializeNetlist({
    $schema: 'https://iterx.ai/schema/board-netlist.json',
    source: { selectionDigest: selectionConnectionSourceDigest(selection) },
    components: parts.map((p) => {
      const a = usable.get(p.ref);
      if (!a) return { ref: p.ref, model: p.model, kind: p.kind, catalog_ref: p.id, notes: p.role };
      const { model, kind, catalog_ref, slug } = a.component;
      return { ref: p.ref, model, kind, catalog_ref, ...(slug ? { slug } : {}), notes: p.role };
    }),
    nets: variant.nets ?? [],
    notes: '起步工程已按目录 Part 针脚 id 写好逻辑网络；真实针脚连接需按手头模块版本在连接阶段复核。',
    updatedAt: iso,
  });

  const files = {
    'iterx.json': j(manifest),
    'README.md': sampleReadme(name, boardId),
    'docs/00-requirement.md': `# ${name}\n\n${spec.requirement}\n`,
    'docs/01-selection.json': j(selection),
    'docs/02-build-guide.md': buildGuide ?? starterBuildGuide(name, boardId, board),
    'docs/project-origin.json': j({ schemaVersion: 1, source: 'iterx-cli-recipe', projectId: recipe, profileId: boardId, projectVersion: '1.0.0', generatedAt: iso }),
    'src/main.ino': firmware.ino,
    'src/main.blocks.xml': firmware.xml,
    'board/netlist.json': netlist,
    'board/intent.json': defaultBoardIntentJson(),
    'board/board.json': defaultBoardJson(name, iso),
  };
  for (const d of STAGE_DIRS) {
    if (!Object.keys(files).some((f) => f.startsWith(`${d}/`))) files[`${d}/.gitkeep`] = '';
  }
  // 板型变体可覆盖计划里的顶层字段（null = 删除）：例如 RP2040 的 USB CDC 串口在 setup() 之后才接上，仿真抓不到启动那一行，该变体不断言它。
  const plan = JSON.parse(fillVars(readFileSync(new URL(`${recipe}/smoke.plan.json`, TEMPLATES), 'utf8'), vars));
  for (const [k, v] of Object.entries(variant.plan ?? {})) { if (v === null) delete plan[k]; else plan[k] = v; }
  // 外设断言（配方 peripheralAsserts，板型可用 null 关掉）：只在该外设已按目录采用（有针脚表和快照）时加，没采用的外设建不成仿真设备，写了只会得到 scenario-output-path-unknown。
  const peripheral = (variant.peripheralAsserts !== undefined ? variant.peripheralAsserts : spec.peripheralAsserts) ?? [];
  const asserts = peripheral.filter((a) => usable.get(a.ref)?.pinIds.length).map(({ ref, path, ...rest }) => ({ ref, path, ...rest }));
  if (asserts.length && plan.steps?.[0]) plan.steps[0] = { ...plan.steps[0], expect: [...(plan.steps[0].expect ?? []), ...asserts] };
  files['sim/smoke.plan.json'] = j(plan);
  files['.gitignore'] = 'build/\n.iterx/\n';

  for (const a of usable.values()) for (const f of a.snapshotFiles) files[f.path] = f.content;
  const unverified = spec.parts.filter((p) => p.verify).map((p) => p.id);
  if (unverified.length) {
    warnings.push({ code: 'RECIPE_PARTS_UNVERIFIED', message: `recipe part ids not yet verified against the catalog: ${unverified.join(', ')}`, fix: 'iterx parts search <part> --json, then update docs/01-selection.json and run iterx sync' });
  }
  if (spec.libraries?.length) {
    warnings.push({ code: 'LIBRARIES_REQUIRED', message: `firmware needs Arduino libraries: ${spec.libraries.join(', ')}`, fix: `iterx toolchain ensure --board ${boardId}` });
  }
  return { files, warnings };
}
