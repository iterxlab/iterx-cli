/**
 * [INPUT]: 依赖调用方传入的 projectPath 属性 schema 与 opt(flag, value) 参数构造器；枚举直接引用 generated/cli-core.generated.js 的 15 类 STANDARD_CATEGORIES。
 * [OUTPUT]: 对外提供 STANDARD_PART_CATEGORIES（15 类）与 createAssemblyTools({ projectPath, opt })，返回 11 个三维装配与标准件库 MCP 工具定义。
 * [POS]: mcp 的三维结构与标准件工具定义子模块，被 mcp/tools.mjs 展开并入 TOOLS，保持单文件职责内聚。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { STANDARD_CATEGORIES } from '../generated/cli-core.generated.js';

/** 与 src/commands/assembly.mjs STANDARD_CATEGORIES 保持同源（15 类，test/mcp.test.mjs 断言一致）。 */
export const STANDARD_PART_CATEGORIES = [...STANDARD_CATEGORIES];

/**
 * 构造 11 个三维装配与标准件库 MCP 工具定义（全部投影到 `iterx assembly <subcommand>`）。
 * @param {{ projectPath: object, opt: (flag: string, v: any) => string[] }} deps
 */
export function createAssemblyTools({ projectPath, opt }) {
  return [
    {
      name: 'assembly_prepare',
      description: 'Prepare 3D product assembly context for the project via product-assembly:prepare: returns CAD runtime readiness, inputDigest, cadFactsDigest, board/component placement facts, existing version and contextHandle. Call before assembly_generate.',
      inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
      command: 'assembly',
      toArgv: () => ['prepare'],
    },
    {
      name: 'assembly_read',
      description: 'Read the saved 3D product assembly state, version, design document and metadata via product-assembly:read (read-only).',
      inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
      command: 'assembly',
      toArgv: () => ['read'],
    },
    {
      name: 'assembly_inspect',
      description: 'Run CAD solid and interference inspection on the saved 3D product assembly via product-assembly:inspect (read-only, supports cancellation).',
      inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
      command: 'assembly',
      toArgv: () => ['inspect'],
    },
    {
      name: 'assembly_simulate',
      description: 'Run mechanical/kinematic simulation on the saved 3D product assembly via product-assembly:simulate (read-only).',
      inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
      command: 'assembly',
      toArgv: () => ['simulate'],
    },
    {
      name: 'assembly_generate',
      description: 'Generate or preview a 3D product assembly via product-assembly:generate (automatically prepares V3 CAD codePackage via product-cad:prepare-source when factsDigest is absent or prepareSource is true; supports cancellation). Failed interference/conflicts exit 4 (ASSEMBLY_CHECK_FAILED) with details.conflicts.',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath,
          payload: { type: 'object', description: 'Assembly generate JSON payload (e.g. { design, contextHandle?, inputDigest?, expectedVersion?, previewHandle?, codeFiles?, ... }). Optional when top-level design or previewHandle is passed.' },
          design: { type: 'object', description: 'V3 assembly design document (alternative to payload.design).' },
          contextHandle: { type: 'string', description: 'Optional contextHandle from assembly_prepare.' },
          inputDigest: { type: 'string', description: 'Optional inputDigest from assembly_prepare.' },
          expectedVersion: { type: 'string', description: 'Optional expected saved assembly version string, or "null" when expecting no prior assembly.' },
          previewHandle: { type: 'string', description: 'Optional previewHandle from a previous preview or assembly_preview_candidate.' },
          codeFiles: { type: 'array', items: { type: 'object' }, description: 'Optional [{path, content|file}] entries merged into design.codePackage.files with automatic sha256.' },
          preview: { type: 'boolean', description: 'Preview without adopting/saving (maps to --preview).' },
          prepareSource: { type: 'boolean', description: 'Force freezing V3 CAD codePackage via product-cad:prepare-source before generating (maps to --prepare-source).' },
          requestId: { type: 'string', description: 'Optional UUID request id for tracking/cancellation.' },
        },
        additionalProperties: false,
      },
      command: 'assembly',
      toArgv: (a) => {
        const body = {
          ...(a.payload ?? {}),
          ...(a.design !== undefined ? { design: a.design } : {}),
          ...(a.contextHandle !== undefined ? { contextHandle: a.contextHandle } : {}),
          ...(a.inputDigest !== undefined ? { inputDigest: a.inputDigest } : {}),
          ...(a.expectedVersion !== undefined ? { expectedVersion: a.expectedVersion === 'null' ? null : a.expectedVersion } : {}),
          ...(a.previewHandle !== undefined ? { previewHandle: a.previewHandle } : {}),
          ...(a.codeFiles !== undefined ? { codeFiles: a.codeFiles } : {}),
          ...(a.requestId !== undefined ? { requestId: a.requestId } : {}),
        };
        return [
          'generate',
          ...(Object.keys(body).length ? [`--args=${JSON.stringify(body)}`] : []),
          ...(a.preview ? ['--preview'] : []),
          ...(a.prepareSource ? ['--prepare-source'] : []),
        ];
      },
    },
    {
      name: 'assembly_undo',
      description: 'Undo the last saved 3D product assembly change via product-assembly:undo.',
      inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
      command: 'assembly',
      toArgv: () => ['undo'],
    },
    {
      name: 'assembly_candidates',
      description: 'List saved 3D product assembly design candidates and the currently chosen candidate via product-assembly:candidates (read-only).',
      inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
      command: 'assembly',
      toArgv: () => ['candidates'],
    },
    {
      name: 'assembly_preview_candidate',
      description: 'Preview a saved 3D product assembly candidate by id via product-assembly:preview-candidate (read-only; returns previewHandle and interference result).',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath,
          candidateId: { type: 'string', description: 'Candidate id from assembly_candidates.' },
        },
        required: ['candidateId'],
        additionalProperties: false,
      },
      command: 'assembly',
      toArgv: (a) => ['preview-candidate', ...opt('--candidate-id', a.candidateId)],
    },
    {
      name: 'assembly_installation_choices',
      description: 'Read the project mechanical installation choices document and staleness state via product-assembly:installation-choices-read (read-only).',
      inputSchema: { type: 'object', properties: { projectPath }, additionalProperties: false },
      command: 'assembly',
      toArgv: () => ['installation-choices'],
    },
    {
      name: 'assembly_inspect_installation',
      description: 'Inspect mechanical installation choices (fastener stacks, clearances, library fits) against the saved assembly via product-assembly:inspect-installation (supports cancellation). Auto-reads the current assembly version when expectedVersion is omitted.',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath,
          expectedVersion: { type: 'string', description: 'Optional expected assembly version string, or "null" when expecting no prior assembly. Omit to auto-read the current version.' },
          choiceIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64, description: 'Optional 1–64 installation choice ids to inspect.' },
        },
        additionalProperties: false,
      },
      command: 'assembly',
      toArgv: (a) => [
        'inspect-installation',
        ...opt('--expected-version', a.expectedVersion),
        ...opt('--choice-ids', Array.isArray(a.choiceIds) && a.choiceIds.length ? a.choiceIds.join(',') : undefined),
      ],
    },
    {
      name: 'search_standard_parts',
      description: 'Search the 15-category IterxAI standard mechanical parts library (screws, nuts, washers, inserts, standoffs, extrusions, brackets, bearings, transmission, actuators, piping, electrical, springs, hardware, other) via standard-parts:list/get. With id: returns displayName, nominal dims, length series, metric-isolated fastener holeSpec, verified actuatorRatings, gearmotorReference (N20/GA25/JGB37), and STANDARD_GEOMETRY (passing a shape id returns candidate family ids). With motorSelection: screens built-in DC gearmotors against rated torque/speed/tolerance/mount criteria. Without id: searches and ranks enclosure screws ahead of set-screws (set-screws carry usageWarning).',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath,
          id: { type: 'string', description: 'Standard part family id (e.g. "iso-4762") to inspect nominal dims, lengths, fastener holeSpec, actuatorRatings, gearmotorReference and geometry. Cannot be combined with search filters.' },
          query: { type: 'string', description: 'Free-text search query (standard number, title, alias or size, e.g. "M3", "DIN 912", "heat insert").' },
          category: { type: 'string', enum: [...STANDARD_PART_CATEGORIES], description: 'Optional standard part category filter (15 categories).' },
          shape: { type: 'string', description: 'Optional geometry shape filter (e.g. "socket-head-screw", "heat-insert").' },
          includeUnplaceable: { type: 'boolean', description: 'Include data-only families without placeable 3D geometry.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max families to return (1–200, default 12).' },
          motorSelection: { type: 'object', description: 'Optional DC gearmotor selection request ({ variant, voltageV, loadTorqueNm, requiredTorqueNm, minRpm, reference, family?, model?, reductionRatio?, stages?, mount?, ratedSpeedTolerance? }). Cannot be combined with search filters.' },
        },
        additionalProperties: false,
      },
      command: 'assembly',
      toArgv: (a) => [
        'standard-parts',
        ...opt('--id', a.id),
        ...opt('--query', a.query),
        ...opt('--category', a.category),
        ...opt('--shape', a.shape),
        ...(a.includeUnplaceable ? ['--include-unplaceable'] : []),
        ...opt('--limit', a.limit),
        ...(a.motorSelection !== undefined ? [`--motor-selection=${JSON.stringify(a.motorSelection)}`] : []),
      ],
    },
  ];
}
