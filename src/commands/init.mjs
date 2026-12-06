/**
 * `iterx init` — turn the current (or --cwd) directory into an IterxAI project in place.
 * Missing project files are generated from a recipe; existing files are kept unless --force.
 * If iterx.json already exists, its firmware.boardId and name are reused.
 */
import { resolve, basename } from 'node:path';
import { ok, fail, EXIT } from '../core/output.mjs';
import {
  parseScaffoldArgs, harnessFiles, writePlan, readManifest,
  skippedWarnings, summaryText,
} from './harness.mjs';

export const command = {
  name: 'init',
  summary: 'Initialize an IterxAI project in an existing directory',
  usage: 'iterx init [dir] [--board <id>] [--recipe <id>] [--harness codex,claude,trae,workbuddy] [--force] [--dry-run] [--json]',
};

export async function run(ctx) {
  const { values, positionals } = parseScaffoldArgs(ctx.argv);
  const dir = resolve(ctx.cwd, positionals[0] ?? '.');
  const manifest = readManifest(dir);
  const { resolveChoice, projectFiles, resolveBoard } = await import('./create.mjs');
  const boardFromManifest = manifest?.firmware?.boardId;
  if (!values.board && boardFromManifest) {
    if (resolveBoard(boardFromManifest)) values.board = boardFromManifest;
  }
  const choice = resolveChoice(values);
  if (choice.error) return choice.error;
  if (manifest && values.board && boardFromManifest && resolveBoard(values.board)?.id !== boardFromManifest && !values.force) {
    return fail('BOARD_MISMATCH', `iterx.json targets ${boardFromManifest}, not ${values.board}`, { exit: EXIT.USAGE, fix: 'drop --board, or pass --force to regenerate project files' });
  }
  const name = values.name ?? manifest?.name ?? basename(dir);
  const { files, warnings } = projectFiles({ name, ...choice });
  const vars = { NAME: name, BOARD_ID: choice.boardId, FQBN: choice.board.firmware.fqbn, RECIPE: choice.recipe, MCU_PART_ID: choice.board.mcuPartId };
  Object.assign(files, harnessFiles(choice.harnesses, vars));
  const plan = writePlan(dir, files, { force: values.force, dryRun: values['dry-run'] });
  return ok({
    dir, name, boardId: choice.boardId, recipe: choice.recipe, harnesses: choice.harnesses,
    existingProject: Boolean(manifest), dryRun: Boolean(values['dry-run']), ...plan,
    next: ['iterx check --json'],
    text: summaryText(values['dry-run'] ? 'would initialize' : 'initialized', dir, plan, ['', 'next: iterx check --json']),
  }, [...(manifest ? [] : warnings), ...skippedWarnings(plan.skipped)]);
}
