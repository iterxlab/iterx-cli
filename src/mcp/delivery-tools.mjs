/**
 * [INPUT]: 依赖 projectPath 属性 schema 和参数构造器；静态镜像 cli-core 的 7 项交付目标枚举（由 test/usage-hints.test.mjs 守卫一致性），避免 MCP 启动时提前加载 2 MB cli-core。
 * [OUTPUT]: 提供 DELIVERY_CHECKLIST_ITEM_IDS 与交付状态检查、AI 查证准备和受控 AI 轨验证的 MCP 工具定义。
 * [POS]: tools.mjs 的交付工具表。人工确认与撤回由 CLI 和桌面界面提供。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
export const DELIVERY_CHECKLIST_ITEM_IDS = Object.freeze([
  'pin-orientation',
  'pin-connections',
  'board-manufacturing',
  'model-structure',
  'physical-simulation',
  'assembleability',
  'structural-integrity',
]);

export function createDeliveryTools({ projectPath, opt }) {
  return [
    {
      name: 'delivery_check',
      description: 'Run the strict final pre-delivery dual-track blocking check: Group A 7-domain checklist (pin header orientation & factory bent/unsoldered clues, pin connections & male/female pairing, PCB DRC/ERC/pads, 3D model structure, physics/electrical simulation, assembleability, structural integrity) plus Group B board confirmations (web-geometry, unverified-pads, network-design-risk), reporting both human and AI track status, evidence counts, staleness, and fingerprints. Read-only: any failed, blocked, or unconfirmed item exits 4. Never forge human confirmations; use delivery_ai_verify only after actually inspecting evidence, while human sign-off stays exclusive to `iterx deliver confirm` / Desktop Make page.',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath,
          offline: { type: 'boolean', description: 'Evaluate local files directly without desktop/runtime IPC (live 3D OCCT checks stay blocked when assembly exists).' },
        },
        additionalProperties: false,
      },
      command: 'deliver',
      toArgv: (a) => ['check', ...(a.offline ? ['--offline'] : [])],
    },
    {
      name: 'delivery_ai_prepare',
      description: 'Read-only preparation for AI final-delivery verification via `iterx deliver ai-prepare`. Returns the exact current fingerprint, canVerify status, blockedReason (if any), findings, pinOrientationAudit (for checklist:pin-orientation), boardContext (for Group B), researchRef (online), availableAssets (SKU photos, purchase/datasheet URLs, board/3D/simulation images and project docs), and localFiles with absolute paths so the AI can actually inspect photos, docs, and web sources before calling delivery_ai_verify. Pass either target (one item) or all=true (batch all 10 targets).',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath,
          target: {
            type: 'string',
            enum: [
              ...DELIVERY_CHECKLIST_ITEM_IDS.map((id) => `checklist:${id}`),
              'web-geometry',
              'unverified-pads',
              'network-design-risk',
            ],
            description: 'Single verification target: checklist:<itemId> (Group A) or web-geometry | unverified-pads | network-design-risk (Group B). Omit when all=true.',
          },
          all: {
            type: 'boolean',
            description: 'Batch-prepare all 10 Group A + Group B targets in one call with deduplicated shared assets (mutually exclusive with target).',
          },
          offline: {
            type: 'boolean',
            description: 'Read local project files directly without desktop/runtime IPC.',
          },
        },
        additionalProperties: false,
      },
      command: 'deliver',
      toArgv: (a) => [
        'ai-prepare',
        ...(a.all ? ['--all'] : []),
        ...opt('--target', a.target),
        ...(a.offline ? ['--offline'] : []),
      ],
    },
    {
      name: 'delivery_ai_verify',
      description: 'Submit a controlled AI verification verdict ("passed" or "failed") for one final-delivery target (Group A checklist:<id> or Group B web-geometry / unverified-pads / network-design-risk) via `iterx deliver ai-verify`. Writes ONLY to the isolated AI verification track (verifiedBy: "cli-ai") and NEVER impersonates human `iterx deliver confirm` (which is never exposed to MCP). Before calling this tool, the AI MUST actually inspect relevant evidence (product photos/board renders/3D views, datasheets/specs, web sources, or read-only tool receipts) and submit an honest passed/failed verdict with at least 1 concrete evidence entry. When target is "checklist:pin-orientation" and verdict is "passed", pinOrientations MUST cover EVERY pinned module. Hard failures, non-confirmable automated blockers, superseded pads, stale fingerprints, and empty evidence are strictly rejected (exit 4).',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath,
          target: {
            type: 'string',
            enum: [
              ...DELIVERY_CHECKLIST_ITEM_IDS.map((id) => `checklist:${id}`),
              'web-geometry',
              'unverified-pads',
              'network-design-risk',
            ],
            description: 'Verification target: checklist:<itemId> (Group A) or web-geometry | unverified-pads | network-design-risk (Group B).',
          },
          verdict: {
            type: 'string',
            enum: ['passed', 'failed'],
            description: 'Honest AI verification verdict after inspecting evidence: passed or failed.',
          },
          model: {
            type: 'string',
            description: 'Identifier of the AI model that performed the inspection (e.g. "claude-sonnet-4-6").',
          },
          summary: {
            type: 'string',
            description: 'Concrete inspection conclusion and rationale (8–1200 characters).',
          },
          evidences: {
            type: 'array',
            minItems: 1,
            maxItems: 32,
            items: { type: 'object' },
            description: 'At least 1 concrete evidence entry: [{ kind: "image"|"document"|"web"|"tool", ref, title?, summary (>=4 chars), sha256? }].',
          },
          fingerprint: {
            type: 'string',
            description: 'Expected target fingerprint from delivery_check (guards against concurrent design edits).',
          },
          concerns: {
            type: 'array',
            maxItems: 16,
            items: { type: 'string' },
            description: 'Optional failure reasons or residual risk notes.',
          },
          pinOrientations: {
            type: 'array',
            maxItems: 128,
            items: { type: 'object' },
            description: 'Required when target is "checklist:pin-orientation" and verdict is "passed": [{ ref, actualPinStyle, skuId?, note? }] covering EVERY pinned module (actualPinStyle: straight-down | straight-up | right-angle | unsoldered-header | wire-lead | rework-planned).',
          },
          offline: {
            type: 'boolean',
            description: 'Validate and persist locally using cli-core rules without desktop/runtime IPC.',
          },
        },
        required: ['target', 'verdict', 'model', 'summary', 'evidences'],
        additionalProperties: false,
      },
      command: 'deliver',
      toArgv: (a) => [
        'ai-verify',
        ...opt('--target', a.target),
        ...opt('--verdict', a.verdict),
        ...opt('--model', a.model),
        ...opt('--summary', a.summary),
        `--evidence-json=${JSON.stringify(a.evidences)}`,
        ...opt('--fingerprint', a.fingerprint),
        ...(Array.isArray(a.concerns) && a.concerns.length ? [`--concerns-json=${JSON.stringify(a.concerns)}`] : []),
        ...(Array.isArray(a.pinOrientations) && a.pinOrientations.length ? [`--pins-json=${JSON.stringify(a.pinOrientations)}`] : []),
        ...(a.offline ? ['--offline'] : []),
      ],
    },
  ];
}
