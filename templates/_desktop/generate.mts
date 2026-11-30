/**
 * Desktop parity tool for `iterx create` templates. Runs the IterxAI desktop's own TypeScript sources
 * (read-only) through tsx; it never starts the desktop app.
 *
 *   DESKTOP_REPO=<iterxAI checkout> node <desktop>/node_modules/.pnpm/tsx@<ver>/node_modules/tsx/dist/cli.mjs \
 *     templates/_desktop/generate.mts [--verify]
 *
 * generate: templates/<recipe>/main.ino (+ recipe.json boards[*].vars) → desktop parseArduinoMainIno →
 *   renderArduinoProgram → templates/<recipe>/generated/<board>/main.ino, and
 *   projectArduinoProgramToBlocklyXml → generated/<board>/main.blocks.xml (same as ProjectService.create).
 * --verify: builds every recipe × board with the CLI's src/project/scaffold.mjs and checks each file is a
 *   fixed point of the desktop schema/serializer that owns it (ProjectManifestSchema, SelectionDocumentSchema,
 *   serializeNetworkDesignDocument + selectionConnectionSourceDigest, BoardIntentSchema, BoardSchema,
 *   renderArduinoProgram, Blockly projection, defaultProjectStageBindings).
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const D = process.env.DESKTOP_REPO;
if (!D) throw new Error('set DESKTOP_REPO to the iterxAI desktop checkout');
const T = new URL('../', import.meta.url);
// import() 只收 URL：POSIX 绝对路径碰巧能当相对 URL 解析，Windows 的 D:\... 会被当成 d: 协议，所以统一转 file:// URL。
const desktop = (rel: string) => import(pathToFileURL(join(D, rel)).href);
const codegen = await desktop('apps/desktop/src/features/codegen/arduino-codegen.ts');
const parser = await desktop('apps/desktop/src/features/codegen/arduino-parser.ts');
const projection = await desktop('apps/desktop/src/features/codegen/arduino-blockly-projection.ts');

const fill = (s: string, v: Record<string, string>) => s.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in v ? v[k] : m));
const recipes = readdirSync(T).filter((d) => !d.startsWith('_') && existsSync(new URL(`${d}/recipe.json`, T)));
let failures = 0;
const fail = (msg: string) => { failures++; console.error(`FAIL ${msg}`); };

function canonicalFirmware(src: string, where: string) {
  const program = parser.parseArduinoMainIno(src);
  if (program.diagnostics.length) fail(`${where}: parser diagnostics ${JSON.stringify(program.diagnostics)}`);
  const ino = codegen.renderArduinoProgram(program);
  const again = codegen.renderArduinoProgram(parser.parseArduinoMainIno(ino));
  if (again !== ino) fail(`${where}: render is not idempotent`);
  return { ino, xml: `${projection.projectArduinoProgramToBlocklyXml(parser.parseArduinoMainIno(ino)).xml}\n` };
}

if (!process.argv.includes('--verify')) {
  for (const recipe of recipes) {
    const spec = JSON.parse(readFileSync(new URL(`${recipe}/recipe.json`, T), 'utf8'));
    const tpl = readFileSync(new URL(`${recipe}/main.ino`, T), 'utf8');
    for (const [boardId, variant] of Object.entries<any>(spec.boards)) {
      const filled = fill(tpl, variant.vars ?? {});
      if (/\{\{/.test(filled)) fail(`${recipe}/${boardId}: unfilled placeholder`);
      const { ino, xml } = canonicalFirmware(filled, `${recipe}/${boardId}`);
      if (ino !== filled) console.warn(`note ${recipe}/${boardId}: template normalized by desktop renderer`);
      const out = new URL(`${recipe}/generated/${boardId}/`, T);
      mkdirSync(out, { recursive: true });
      writeFileSync(new URL('main.ino', out), ino);
      writeFileSync(new URL('main.blocks.xml', out), xml);
      console.log(`generated ${recipe}/${boardId}`);
    }
  }
} else {
  const selectionModel = await desktop('packages/shared/src/models/selection.ts');
  const netlistModel = await desktop('packages/shared/src/models/board-netlist.ts');
  const network = await desktop('packages/shared/src/models/network-design.ts');
  const boardModel = await desktop('packages/shared/src/models/board.ts');
  const ipc = await desktop('packages/shared/src/ipc/index.ts');
  const scaffold = await import(new URL('../../src/project/scaffold.mjs', import.meta.url).href);
  const boards = (await import(new URL('../../src/core/boards.mjs', import.meta.url).href)).scaffoldBoardTable();
  const j = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  const same = (label: string, actual: string, expected: string) => {
    if (actual !== expected) fail(`${label}\n--- cli\n${actual}\n--- desktop\n${expected}`);
  };
  if (j(scaffold.defaultProjectStageBindings()) !== j(ipc.defaultProjectStageBindings().map((s: any) => ipc.ProjectStageBindingSchema.parse(s)))) fail('stage bindings differ');
  if (scaffold.PROJECT_MIN_APP_VERSION !== ipc.PROJECT_MIN_APP_VERSION) fail('minAppVersion differs');
  for (const recipe of recipes) {
    const spec = JSON.parse(readFileSync(new URL(`${recipe}/recipe.json`, T), 'utf8'));
    for (const boardId of Object.keys(spec.boards)) {
      const at = `${recipe}/${boardId}`;
      const { files } = scaffold.projectFiles({ name: 'parity', boardId, board: boards[boardId], recipe, spec, now: new Date('2026-10-07T00:00:00.000Z'), id: '00000000-0000-4000-8000-000000000000' });
      same(`${at} iterx.json`, files['iterx.json'], j(ipc.ProjectManifestSchema.parse(JSON.parse(files['iterx.json']))));
      const selection = selectionModel.SelectionDocumentSchema.parse(JSON.parse(files['docs/01-selection.json']));
      same(`${at} selection`, files['docs/01-selection.json'], j(selection));
      const netlist = JSON.parse(files['board/netlist.json']);
      netlistModel.BoardNetlistSchema.parse(netlist);
      same(`${at} netlist`, files['board/netlist.json'], network.serializeNetworkDesignDocument(netlistModel.networkDesignDocumentFromBoardNetlist(netlist)));
      if (netlist.source.selectionDigest !== selectionModel.selectionConnectionSourceDigest(selection)) fail(`${at} selectionDigest differs`);
      if (!netlist.nets.length) fail(`${at} has no nets`);
      same(`${at} intent`, files['board/intent.json'], j(boardModel.BoardIntentSchema.parse(JSON.parse(files['board/intent.json']))));
      same(`${at} board`, files['board/board.json'], j(boardModel.BoardSchema.parse(JSON.parse(files['board/board.json']))));
      const fw = canonicalFirmware(files['src/main.ino'], at);
      same(`${at} main.ino`, files['src/main.ino'], fw.ino);
      same(`${at} main.blocks.xml`, files['src/main.blocks.xml'], fw.xml);
      for (const k of ['board/cam/.gitkeep', 'board/gerber/.gitkeep', 'board/jlc/.gitkeep', 'simulation/.gitkeep', 'simulation/firmware/.gitkeep']) if (files[k] !== '') fail(`${at} missing ${k}`);
      console.log(`verified ${at}`);
    }
  }
}
if (failures) { console.error(`${failures} failure(s)`); process.exit(1); }
