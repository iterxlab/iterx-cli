/**
 * [INPUT]: 依赖 bridge/args、bridge/desktop 的 realPath、project/load 的 findProjectRoot 与 core/output（零 cli-core 顶层依赖）；
 *          参数与项目根校验通过后按需懒加载 project/delivery-runner（在线/离线双轨门禁）或 project/delivery-offline。
 * [OUTPUT]: 对外提供 command、SUBCOMMANDS、run(ctx)、evaluateDeliveryChecklistOffline：`iterx deliver check|ai-prepare|confirm|ai-verify|reset`，
 *           覆盖 A 组 7 项交付前强阻断清单与 B 组 3 项板级确认（网络来源焊盘、未核实焊盘、网表变更风险）的双轨状态查询、只读 `ai-prepare` 查证准备、只读列出待用户确认项的 `confirm`、受控 `ai-verify` 与只撤 AI 核对的 `reset`；用户确认只能由本人在桌面端做。
 * [POS]: commands 的最终交付门禁轻壳入口；任何失败、受阻或未确认项均以退出码 4 阻断交付；导入及用法/项目根校验阶段不加载 2.2 MB cli-core。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { resolve } from 'node:path';
import { parse, usage } from '../bridge/args.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { findProjectRoot } from '../project/load.mjs';
import { fail, EXIT } from '../core/output.mjs';

export const SUBCOMMANDS = ['check', 'ai-prepare', 'confirm', 'ai-verify', 'reset'];

/* 与 cli-core DELIVERY_CHECKLIST_ITEM_IDS 同源的静态常量（由 test/usage-hints.test.mjs 守卫与 COMMAND_META.deliver 一致） */
const CHECKLIST_ITEM_IDS = [
  'pin-orientation',
  'pin-connections',
  'board-manufacturing',
  'model-structure',
  'physical-simulation',
  'assembleability',
  'structural-integrity',
];
const TARGET_LIST_HINT = `checklist:<${CHECKLIST_ITEM_IDS.join('|')}> | web-geometry | unverified-pads | network-design-risk`;

export const command = {
  name: 'deliver',
  summary: 'Final pre-delivery dual-track blocking gate (Group A 7-domain checklist + Group B web-geometry/unverified-pads/network-design-risk) — any unresolved issue blocks exit 4',
  usage: [
    'iterx deliver check [--project <dir>] [--offline] [--json]',
    `iterx deliver ai-prepare (--target <${TARGET_LIST_HINT}> | --all) [--project <dir>] [--offline] [--json]`,
    'iterx deliver confirm [--project <dir>] [--offline] [--json]',
    `iterx deliver ai-verify --target <${TARGET_LIST_HINT}> --verdict <passed|failed> --model <id> --summary "<conclusion>" (--evidence-json '<json>' | --evidence <kind:ref:summary>...) [--fingerprint <fp>] [--concerns-json '<json>'] [--pin <REF>=<style>]... [--project <dir>] [--offline] [--json]`,
    `iterx deliver reset [--target <${TARGET_LIST_HINT}> | --item <${CHECKLIST_ITEM_IDS.join('|')}>] [--track ai] [--project <dir>] [--offline] [--json]`,
    '  --pin <REF>=<style>   required for EVERY pinned module when AI-passing pin-orientation (styles: straight-down | straight-up | right-angle | unsoldered-header | wire-lead | rework-planned)',
    '  confirm               read-only: lists what is waiting for the user and where to confirm it in the desktop app; the CLI never signs for the user',
    '  --offline             evaluate and persist local files directly without desktop/runtime IPC (live OCCT 3D checks and unprovable verification freshness remain blocked)',
    'exit codes: 0 all 7 delivery gates passed, 2 usage error, 4 blocked or failed (delivery forbidden)',
  ].join('\n'),
  subcommands: SUBCOMMANDS,
};

/** 兼容重导出：按需懒加载 project/delivery-offline，避免仅导入 commands/deliver.mjs 时拉起 cli-core。 */
export async function evaluateDeliveryChecklistOffline(...args) {
  const { evaluateDeliveryChecklistOffline: impl } = await import('../project/delivery-offline.mjs');
  return impl(...args);
}

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    project: { type: 'string' },
    item: { type: 'string' },
    target: { type: 'string' },
    all: { type: 'boolean' },
    track: { type: 'string' },
    note: { type: 'string' },
    verdict: { type: 'string' },
    model: { type: 'string' },
    summary: { type: 'string' },
    'evidence-json': { type: 'string' },
    evidence: { type: 'string', multiple: true },
    'concerns-json': { type: 'string' },
    'pins-json': { type: 'string' },
    fingerprint: { type: 'string' },
    pin: { type: 'string', multiple: true },
    offline: { type: 'boolean' },
  });

  const [sub, ...extra] = positionals;
  if (!sub || !SUBCOMMANDS.includes(sub)) {
    return usage(sub ? `unknown deliver subcommand "${sub}"` : 'missing deliver subcommand (check | ai-prepare | confirm | ai-verify | reset)', command.usage);
  }
  if (extra.length) return usage(`unexpected argument "${extra[0]}"`, command.usage);

  const start = resolve(ctx.cwd, values.project ?? '.');
  const found = await findProjectRoot(start);
  if (!found) {
    return fail('PROJECT_NOT_FOUND', `no iterx.json at or above ${start}`, {
      fix: 'cd into an IterxAI project or pass --project <dir>',
      exit: EXIT.USAGE,
    });
  }
  const root = realPath(found);
  const offline = Boolean(values.offline);
  const { runDeliverSubcommand } = await import('../project/delivery-runner.mjs');
  return runDeliverSubcommand(ctx, sub, root, offline, values);
}
