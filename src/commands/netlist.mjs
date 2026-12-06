/**
 * [INPUT]: 依赖 project/pins-fast 的零 cli-core 针脚快路径、按需懒加载的 project/connect 接线引擎与 project/migrate 锁内接线迁移、project/load 的项目读取与锁失败信封、parts/service 的目录针脚回退、core/output 与 core/usage。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx netlist connect|disconnect|pins`。
 * [POS]: commands 的接线辅助入口：connect <REF.PIN> <REF.PIN>... [--name NET] [--kind power|ground|bus|signal]（新建或并入网络，写前逐针脚校验，未知针脚给出可选列表）、
 *        disconnect <REF.PIN>...（移除端点）、pins [REF]（各成员的针脚 id 表，正常项目走零 cli-core 快路径）。针脚以 选型/ 采用快照的针脚表为准（网表不存针脚表）；逻辑在 src/project/connect.mjs。
 *        写入在项目写锁内原子完成（锁内先迁移旧接线格式，warning 并入回执），网表是 board/netlist.json（v2 endpoints），不手写 JSON。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseArgs } from 'node:util';
import { ok, fail, EXIT } from '../core/output.mjs';
import { usageFor, subOf } from '../core/usage.mjs';
import { loadProject, projectLockedFailure } from '../project/load.mjs';
import { tryListPinsFast } from '../project/pins-fast.mjs';

export const command = {
  name: 'netlist',
  summary: 'Wire pins in board/netlist.json with pin validation (preferred over hand-writing netlist JSON)',
  usage: [
    'iterx netlist connect <REF.PIN> <REF.PIN> [<REF.PIN>...] [--name NET] [--kind power|ground|bus|signal] [--json]',
    'iterx netlist disconnect <REF.PIN> [<REF.PIN>...] [--json]',
    'iterx netlist pins [<REF>] [--json]',
  ].join('\n'),
  subcommands: ['connect', 'disconnect', 'pins'],
};

const OPTIONS = { name: { type: 'string' }, kind: { type: 'string' }, purpose: { type: 'string' }, json: { type: 'boolean' }, cwd: { type: 'string' }, verbose: { type: 'boolean' } };

/** 目录针脚回退查询（按需懒加载：仅在成员缺少 选型/ 针脚快照时才打开目录，避免常规 netlist pins/connect/disconnect 加载元件库）。 */
function createLazyCatalogLookup(ctx) {
  let innerPromise = null;
  return async (id) => {
    if (!innerPromise) {
      innerPromise = import('../parts/service.mjs')
        .then(({ createPartLookup }) => createPartLookup({ env: ctx.env, cwd: ctx.cwd }))
        .catch(() => null);
    }
    const fn = await innerPromise;
    return typeof fn === 'function' ? fn(id) : null;
  };
}

export async function run(ctx) {
  let values, positionals;
  try { ({ values, positionals } = parseArgs({ args: ctx.argv, allowPositionals: true, strict: true, options: OPTIONS })); } catch (e) {
    return fail('USAGE', e.message, { fix: usageFor(command, subOf(command, ctx.argv)), exit: EXIT.USAGE });
  }
  const [sub, ...rest] = positionals;
  if (!['connect', 'disconnect', 'pins'].includes(sub)) return fail('USAGE', sub ? `unknown subcommand: netlist ${sub}` : 'missing subcommand', { fix: command.usage, exit: EXIT.USAGE });
  const isPins = sub === 'pins';
  const found = await loadProject(
    ctx.cwd,
    isPins ? { includeConstraints: false, includeCompanions: false, includeSnapshots: false } : undefined,
  );
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json in ${ctx.cwd} or its parents`, { fix: 'cd into an IterxAI project, pass --cwd <dir>, or run `iterx create <dir>`', exit: EXIT.USAGE });
  const lookup = sub === 'disconnect' ? undefined : createLazyCatalogLookup(ctx);
  try {
    if (isPins) {
      let components = await tryListPinsFast(found, rest[0], lookup);
      if (!components) {
        const { listPins } = await import('../project/connect.mjs');
        components = await listPins(found, rest[0], lookup);
      }
      const text = components.map((c) => `${c.ref}  ${c.model}${c.catalog_ref ? ` [${c.catalog_ref}]` : ''}\n  ${c.pins.length ? c.pins.join('  ') : '(no pin table: wire by the pin names on the module; connect will not verify them)'}`).join('\n');
      return ok({ root: found.root, components, ...(ctx.json ? {} : { text }) });
    }
    const [{ connectPins, disconnectPins, ConnectError }, { withMigratedProject, withMigrationWarnings }] = await Promise.all([
      import('../project/connect.mjs'),
      import('../project/migrate.mjs'),
    ]);
    const write = (fn) => withMigratedProject(found.root, async (migration) => ({ r: await fn(await loadProject(found.root)), migration }));
    try {
      if (sub === 'connect') {
        const { r, migration } = await write((project) => connectPins(project, rest, { name: values.name, kind: values.kind, purpose: values.purpose, lookup }));
        const warnings = r.mismatched.length ? [{ code: 'NETLIST_SIGNAL_MISMATCH', message: `signal names differ from the net: ${r.mismatched.join('; ')}`, fix: 'if that is a wiring mistake, `iterx netlist disconnect <REF.PIN>` and connect it to the right net; otherwise ignore' }] : [];
        if (r.unverified.length) warnings.push(...[{ code: 'NETLIST_PIN_UNVERIFIED', message: `no pin table for ${r.unverified.join(', ')}, so the pin names were not verified`, fix: 'check them against the module silkscreen / datasheet; `iterx parts get <id> --facts pins` shows what the catalog knows' }]);
        const text = `${r.created ? 'created' : 'extended'} net ${r.name ?? r.net} [${r.kind}]: ${r.endpoints.join(' - ')}`;
        return withMigrationWarnings(ok({ root: found.root, ...r, next: ['iterx check --json'], ...(ctx.json ? {} : { text }) }, warnings), migration);
      }
      const { r, migration } = await write((project) => disconnectPins(project, rest, { lookup }));
      return withMigrationWarnings(ok({ root: found.root, ...r, ...(ctx.json ? {} : { text: `removed ${r.removed.join(', ')}${r.deletedNets.length ? `; deleted net(s) left with fewer than 2 endpoints: ${r.deletedNets.join(', ')}` : ''}` }) }), migration);
    } catch (e) {
      if (e instanceof ConnectError) return withMigrationWarnings(fail(e.code, e.message, { fix: e.fix, details: e.details }), e.migration);
      throw e;
    }
  } catch (e) {
    const locked = projectLockedFailure(e, found.root);
    if (locked) return fail(locked.code, locked.message, { fix: locked.fix, exit: EXIT.ENV });
    if (e?.constructor?.name === 'ConnectError') return fail(e.code, e.message, { fix: e.fix, details: e.details });
    throw e;
  }
}
