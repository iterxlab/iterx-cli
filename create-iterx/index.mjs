#!/usr/bin/env node
/**
 * create-iterx: entry for `npm create iterx [dir] -- [--board] [--recipe] [--harness]`.
 * Thin delegate to `iterx create`; resolves the @iterx/cli dependency, falling back to the
 * sibling checkout (monorepo dev). Defaults <dir> to "iterx-project". Non-interactive.
 * Before npm publish the equivalent is `npx -y github:iterxlab/iterx-cli create <dir>`.
 */
import { existsSync } from 'node:fs';

async function loadMain() {
  try { return (await import('@iterx/cli/src/cli.mjs')).main; } catch {}
  const local = new URL('../src/cli.mjs', import.meta.url);
  if (existsSync(local)) return (await import(local.href)).main; // 直接用 file: URL；URL.pathname 在 Windows 上会拼出 C:\C:\…
  process.stderr.write('error ENV_MISSING: @iterx/cli not found\nfix: npx -y github:iterxlab/iterx-cli create <dir>  (or: npm i -g github:iterxlab/iterx-cli && iterx create <dir>)\n');
  process.exit(3);
}

const args = process.argv.slice(2);
const hasDir = args.some((a, i) => !a.startsWith('-') && !['--board', '--recipe', '--harness', '--name', '--cwd'].includes(args[i - 1]));
const main = await loadMain();
process.exitCode = await main(['create', ...(hasDir ? [] : ['iterx-project']), ...args]);
