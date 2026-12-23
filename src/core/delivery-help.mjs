/**
 * [INPUT]: 依赖最终交付命令的公开用法。
 * [OUTPUT]: 提供交付命令的参数说明、示例与证据要求。
 * [POS]: help.mjs 的交付说明，CLI 帮助与 MCP get_help 共用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
export const DELIVERY_HELP = {
  options: [
    ['check', 'run the strict final pre-delivery dual-track check (Group A 7-domain checklist + Group B web-geometry/unverified-pads/network-design-risk with human/ai verdict, evidence count, staleness and fingerprints); exits 0 when delivery is ready and 4 when the checklist blocks delivery'],
    ['ai-prepare', 'read-only: prepare AI inspection context for one target (--target <...>) or all 10 targets (--all), returning exact fingerprint, canVerify, findings, pinOrientationAudit, boardContext, researchRef (online), availableAssets (SKU photos, board/3D/sim renders, docs, URLs) and localFiles absolute paths'],
    ['confirm', 'read-only: list the items waiting for the user and where to confirm them in the desktop app; exits 4 while anything is waiting, 0 when nothing is; the CLI cannot write a user confirmation'],
    ['ai-verify', 'submit a controlled AI verification verdict (passed|failed, verifiedBy: cli-ai) for Group A checklist:<id> or Group B web-geometry|unverified-pads|network-design-risk with mandatory evidence and fingerprint validation'],
    ['reset', 'revoke AI verifications for one target (--target <...> or legacy --item <id>) or all checklist items; user confirmations can only be revoked in the desktop app'],
    ['--target <target>', '(ai-prepare, ai-verify, reset) checklist:<id> | web-geometry | unverified-pads | network-design-risk'],
    ['--all', '(ai-prepare) batch-prepare all 10 Group A + Group B targets with deduplicated shared assets (mutually exclusive with --target)'],
    ['--item <id>', '(legacy reset) pin-orientation | pin-connections | board-manufacturing | model-structure | physical-simulation | assembleability | structural-integrity'],
    ['--track ai', '(reset) optional; ai is the only accepted value'],
    ['--verdict <passed|failed>', '(ai-verify) honest AI verdict after inspecting images/documents/sources'],
    ['--model <id>', '(ai-verify) identifier of the inspecting AI model'],
    ['--summary <text>', '(ai-verify) concrete inspection conclusion and rationale (8..1200 characters)'],
    ['--evidence-json <json>', '(ai-verify) JSON array of >=1 evidence items: [{kind:"image"|"document"|"web"|"tool", ref, title?, summary, sha256?}]'],
    ['--evidence <kind:ref:summary>', '(ai-verify) repeatable shorthand for one evidence item (combinable with --evidence-json)'],
    ['--concerns-json <json>', '(ai-verify) optional JSON array of failure reasons or residual risks'],
    ['--fingerprint <fp>', '(ai-verify) expected target fingerprint from `iterx deliver check` or `iterx deliver ai-prepare`'],
    ['--pin <REF>=<style>', '(ai-verify passed on pin-orientation) required repeatable per-module pin orientation covering EVERY pinned module (straight-down | straight-up | right-angle | unsoldered-header | wire-lead | rework-planned)'],
    ['--project <dir>', 'project directory (default: the project containing the cwd)'],
    ['--offline', 'evaluate and persist local files directly without desktop/runtime IPC (live 3D OCCT checks remain blocked when assembly exists)'],
  ],
  examples: [
    ['iterx deliver check --json', 'run the full dual-track final pre-delivery check (Group A + Group B)'],
    ['iterx deliver ai-prepare --all --json', 'prepare fingerprints, findings, and local image/doc/URL evidence for all 10 targets before AI inspection'],
    ['iterx deliver ai-prepare --target checklist:pin-orientation --json', 'inspect pinOrientationAudit and SKU photos/URLs for pin-orientation before calling ai-verify'],
    ['iterx deliver confirm --json', 'list what is waiting for the user, then tell the user where to confirm it in the desktop app'],
    ['iterx deliver ai-verify --target checklist:pin-orientation --verdict passed --model claude-sonnet-4-6 --summary "inspected SKU photos and board headers" --evidence image:选型/btn/photo.jpg:"90-deg bent header confirmed, rework planned" --pin BTN1=rework-planned --pin RTC1=straight-down --json', 'controlled AI verification with concrete evidence'],
    ['iterx deliver ai-verify --target network-design-risk --verdict failed --model claude-sonnet-4-6 --summary "stale GND net diverges from routed board" --evidence document:board/netlist.json:"GND net added RTC1.1 after board routing" --json', 'record a blocking failed AI verification for Group B network-design-risk'],
    ['iterx deliver reset --target checklist:pin-orientation --track ai --json', 'revoke the AI verification; the user confirmation stays'],
  ],
  notes: [
    'Only gates final delivery (never blocks early design/layout/simulation iteration).',
    'Recommended AI workflow: run `iterx deliver ai-prepare --all --json` (or `--target <...>`), actually inspect localFiles images/docs and web links, then call `iterx deliver ai-verify` with concrete evidence and the exact fingerprint.',
    'Only the user can confirm an item, in the desktop app. ai-verify records what the AI checked for the user to read; it is not a confirmation. verdict=failed stays visible and keeps delivery blocked (exit 4).',
    'Hard failures (DRC errors, gender mismatch, 3D collisions, disconnected/falling-apart structure, gravity tipping) and superseded pads cannot be bypassed by either human or AI.',
    'Any upstream design edit changes the fingerprint and automatically invalidates both human confirmations and AI verifications.',
    'MCP exposes read-only delivery_check, read-only delivery_ai_prepare, and controlled delivery_ai_verify (verifiedBy: cli-ai only); `deliver confirm` and `deliver reset` are not exposed to MCP.',
  ],
  related: ['board', 'assembly', 'verify', 'preview'],
};
