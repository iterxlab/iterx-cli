/**
 * `iterx setup <harness>[,<harness>...]` — write only the agent harness files (AGENTS.md, rules,
 * skills, MCP config) for codex / claude / trae / workbuddy into the project. Never touches
 * project data files; existing files are kept unless --force.
 */
import { resolve, basename } from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import { parseScaffoldArgs, parseHarnesses, harnessFiles, writePlan, readManifest, skippedWarnings, summaryText, HARNESSES } from './harness.mjs';

export const command = {
  name: 'setup',
  summary: 'Install agent harness files (codex, claude, trae, workbuddy)',
  usage: 'iterx setup <codex|claude|trae|workbuddy|all>[,...] [--force] [--dry-run] [--json]',
};

export async function run(ctx) {
  const { values, positionals } = parseScaffoldArgs(ctx.argv);
  if (!positionals[0]) return fail('USAGE', 'missing <harness>', { exit: EXIT.USAGE, fix: `iterx setup ${HARNESSES.join(',')}` });
  const h = parseHarnesses(positionals.join(','));
  if (h.bad.length || !h.list.length) {
    return fail('UNKNOWN_HARNESS', `unknown harness: ${h.bad.join(', ')}`, { exit: EXIT.USAGE, fix: `iterx setup ${HARNESSES.join(',')}` });
  }
  const dir = resolve(ctx.cwd);
  const manifest = readManifest(dir);
  const warnings = manifest ? [] : [{ code: 'NO_PROJECT', message: `${dir} has no iterx.json`, fix: 'iterx init' }];
  const vars = {
    NAME: manifest?.name ?? basename(dir), BOARD_ID: manifest?.firmware?.boardId ?? 'unset',
    FQBN: manifest?.firmware?.fqbn ?? 'unset', RECIPE: 'custom', MCU_PART_ID: '',
  };
  const plan = writePlan(dir, harnessFiles(h.list, vars), { force: values.force, dryRun: values['dry-run'] });
  return ok({ dir, harnesses: h.list, dryRun: Boolean(values['dry-run']), ...plan, text: summaryText('setup', dir, plan) },
    [...warnings, ...skippedWarnings(plan.skipped)]);
}
