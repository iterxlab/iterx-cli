/**
 * [INPUT]: 依赖 parts/service 的检索与详情、parts/cloud 与 parts/bundle 的云端/本地验证包同步、parts/adopt 与 project/adopt 的元件采用与移除、
 *          project/load 的项目读取、project/migrate 的锁内接线 v2 迁移、core/boards 的板型解析、core/output、core/progress 与 core/usage。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx parts search|batch-search|get|batch-get|add|remove|sync`。
 * [POS]: commands 的元件目录与项目采用入口；search 与 get 返回含 default_sku 与 pitch_mm（已知时）的候选，add 默认绑定默认 SKU 与主控 firmware_board_id（支持 --no-sku；
 *        --replace 换成不同元件时按 shared 换件映射改写网表与约束针脚引用，映射不了 PART_REPLACE_PIN_UNMAPPED 不写），
 *        remove 在项目写锁内移除选型条目与网表成员/端点（约束留给验收报告）；add/remove 锁内先迁移旧接线格式（warning 并入回执）；
 *        sync 核验缓存签名包或本地验证包；参数解析错误经 core/usage 的 usageFor 返回被调用子命令的用法。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { parseArgs } from 'node:util';
import { ok, fail, EXIT } from '../core/output.mjs';
import { readSyncStatus, readCacheSummaryFast, apiBase, catalogLane } from '../parts/cache-meta.mjs';
import { progressReporter } from '../core/progress.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { usageFor, subOf } from '../core/usage.mjs';

export const command = {
  name: 'parts',
  summary: 'Search the IterxAI parts catalog and fetch part facts (pins, power, libraries, maturity L1-L5)',
  usage: [
    'iterx parts search <query> [--board <id|fqbn>] [--kind <category>] [--limit 10] [--full] [--json]',
    'iterx parts batch-search <q1> <q2> ... [--queries <json> | --queries-file <file>] [--board <id|fqbn>] [--kind <category>] [--limit 10] [--full] [--json]',
    'iterx parts get <id> [--facts pins,power,lib,interfaces,sim,specs,evidence,procurement|all] [--full] [--json]',
    'iterx parts batch-get <id1> <id2> ... [--ids <json> | --ids-file <file>] [--facts pins,power,lib,interfaces,sim,specs,evidence,procurement|all] [--full] [--json]',
    'iterx parts add <catalog id|model> [--ref <REF>] [--role <text>] [--board <id>] [--replace] [--no-sku] [--json]   (adopt a part into the project: selection item + netlist component + 选型/ snapshot with its pin table, one step; e.g. --ref U2; --replace rewires the old part\'s netlist pins and design/constraints.json references by same pin id, else unique pin function, or fails PART_REPLACE_PIN_UNMAPPED without writing)',
    'iterx parts remove <REF> [--json]   (remove a component from selection + netlist with its endpoints; design/constraints.json references are reported by iterx check)',
    'iterx parts sync [--refresh] [--status] [--json]   (download/refresh the signed cloud catalog, ~10 MB; same catalog as the desktop app)',
    'common: --source auto|api|local  --refresh',
  ].join('\n'),
  subcommands: ['search', 'batch-search', 'get', 'batch-get', 'add', 'remove', 'sync'],
};

const OPTIONS = {
  board: { type: 'string' }, limit: { type: 'string' }, kind: { type: 'string' }, facts: { type: 'string' },
  queries: { type: 'string' }, 'queries-file': { type: 'string' }, ids: { type: 'string' }, 'ids-file': { type: 'string' },
  full: { type: 'boolean' }, source: { type: 'string' }, refresh: { type: 'boolean' },
  json: { type: 'boolean' }, cwd: { type: 'string' }, verbose: { type: 'boolean' }, status: { type: 'boolean' },
  ref: { type: 'string' }, role: { type: 'string' }, replace: { type: 'boolean' }, 'no-sku': { type: 'boolean' },
};

/** 本机缓存的云端元件库版本（不发请求；优先零 cli-core 读 sidecar 头部，缺失时才回落 cloud.mjs 读主缓存）。 */
async function cacheSummary(env) {
  const fast = readCacheSummaryFast(env);
  if (fast.hit) return fast.summary;
  const { readCacheSummary } = await import('../parts/cloud.mjs');
  return readCacheSummary(env);
}

const SYNC_FIX = {
  PARTS_LOGIN_REQUIRED: 'iterx login, then rerun `iterx parts sync`',
  PARTS_CATALOG_UNPUBLISHED: 'this backend has no cloud catalog release yet; check ITERX_API_BASE',
  PARTS_CATALOG_SYNCING: 'another iterx process is downloading it; rerun `iterx parts sync` in a minute',
};

/** `iterx parts sync`：版本没变只续期，变了（或 --refresh）下载整包、核签名后替换缓存；--status 只报告本机缓存。 */
async function runSync(ctx, values, report) {
  const env = ctx.env;
  const finish = (data) => { if (ctx.json) delete data.text; return ok(data); };
  if (values.status) {
    const cache = await cacheSummary(env);
    const { running } = readSyncStatus(env);
    return finish({ base: apiBase(env), lane: catalogLane(env), cache, running, text: `${cache ? `catalog cache (${cache.lane}): ${cache.parts} parts / ${cache.skus} SKUs, manifest ${cache.manifest} (${cache.fetchedAt})` : 'catalog cache: none'}${running ? '; download running' : ''}` });
  }
  const started = Date.now();
  // 与桌面端元件库同步同一来源规则：给了本地制作验证包就核验并缓存它，不连云端；关闭云端时不下载
  const rawBundle = env.ITERX_CATALOG_V5_BUNDLE?.trim();
  let bundle = { kind: 'remote' };
  let loadBundleIndex = null;
  if (rawBundle && !/^remote$/iu.test(rawBundle)) {
    const bmod = await import('../parts/bundle.mjs');
    bundle = bmod.catalogBundleSource(env, ctx.cwd);
    loadBundleIndex = bmod.loadBundleIndex;
  }
  if (bundle.kind === 'local') {
    let r;
    try { r = loadBundleIndex(env, bundle.dir, { refresh: Boolean(values.refresh) }); } catch (e) {
      if (!e.code) throw e;
      return fail(e.code, e.message, { fix: e.fix, details: { bundle: bundle.dir }, exit: EXIT.ENV });
    }
    report({ phase: 'parts-sync', id: bundle.dir, message: `${r.counts.parts} parts / ${r.counts.skus} SKUs`, done: true });
    return finish({ source: 'bundle', bundle: bundle.dir, manifest: r.manifestSha256.slice(0, 12), etag: r.etag, parts: r.counts.parts, skus: r.counts.skus, upToDate: r.cached, durationMs: Date.now() - started, text: `local catalog bundle ${r.cached ? 'unchanged' : 'verified'}: ${r.counts.parts} parts / ${r.counts.skus} SKUs (${bundle.dir})` });
  }
  if (bundle.kind === 'disabled') return fail('PARTS_CLOUD_DISABLED', `the cloud parts catalog is turned off (ITERX_CATALOG_V5_BUNDLE=${bundle.value})`, { fix: 'unset ITERX_CATALOG_V5_BUNDLE or set it to remote to sync the cloud catalog, or set it to an unpacked catalog version directory', exit: EXIT.ENV });
  const onProgress = ({ received, total }) => report({ phase: 'parts-sync', id: apiBase(env), message: `${Math.round(received / 1024)}/${Math.round(total / 1024)} KB` });
  const { syncApiCatalog } = await import('../parts/cloud.mjs');
  let res;
  try {
    res = await syncApiCatalog(env, { fetchImpl: ctx.fetchImpl || globalThis.fetch, refresh: Boolean(values.refresh), onProgress });
  } catch (e) {
    const code = e.code?.startsWith('PARTS_') ? e.code : 'PARTS_API_UNAVAILABLE';
    return fail(code, `parts catalog sync failed: ${e.message}`, { fix: SYNC_FIX[code] ?? 'check network / ITERX_API_BASE, then rerun `iterx parts sync`', exit: e.status && e.status < 500 && code !== 'PARTS_LOGIN_REQUIRED' ? EXIT.ERROR : EXIT.ENV });
  }
  const upToDate = res.status === 'current';
  report({ phase: 'parts-sync', id: apiBase(env), message: `${res.counts.parts} parts / ${res.counts.skus} SKUs`, done: true });
  return finish({
    source: 'api', ...(await cacheSummary(env)), upToDate, popularity: res.popularity, durationMs: Date.now() - started,
    text: upToDate ? `parts catalog up to date (${res.counts.parts} parts / ${res.counts.skus} SKUs)` : `parts catalog synced: ${res.counts.parts} parts / ${res.counts.skus} SKUs in ${Math.round((Date.now() - started) / 1000)}s`,
  });
}

function textSearch(d) {
  const lines = [`${d.count}/${d.total} parts for "${d.query}"${d.board ? ` (board ${d.board})` : ''} [${d.source}]`];
  for (const p of d.parts) lines.push(`  ${p.id}  ${p.maturity}  ${p.name}${p.chip ? ` (${p.chip})` : ''}${p.pitch_mm != null ? `  ${p.pitch_mm}mm` : ''}${p.if ? `  ${p.if.join('/')}` : ''}${p.v ? `  ${p.v}` : ''}${p.board ? `  board:${p.board}` : ''}`);
  if (d.parts.length) lines.push(`next: iterx parts get ${d.parts[0].id} --json`);
  return lines.join('\n');
}

function textBatchSearch(d) {
  const lines = [`batch-search (${d.count} queries) [${d.source}]`];
  for (const r of d.results) {
    lines.push(`- "${r.query}": ${r.count}/${r.total}`);
    for (const p of r.parts) lines.push(`    ${p.id}  ${p.maturity}  ${p.name}${p.chip ? ` (${p.chip})` : ''}${p.pitch_mm != null ? `  ${p.pitch_mm}mm` : ''}`);
  }
  return lines.join('\n');
}

function textGet(d) {
  if (d.part) return JSON.stringify(d, null, 2);
  const lines = [`${d.id}  ${d.maturity}  ${d.name}${d.chip ? ` (${d.chip})` : ''}${d.default_sku ? `  sku:${d.default_sku}` : ''}${d.pitch_mm != null ? `  ${d.pitch_mm}mm` : ''}  [${d.kind}] [${d.source}]`];
  if (d.summary) lines.push(`  ${d.summary}`);
  if (d.missing?.length) lines.push(`  missing: ${d.missing.join(', ')}`);
  if (d.pins) lines.push(`  pins: ${d.pins.join('  ') || '(none)'}`);
  if (d.power) lines.push(`  power: ${['input', 'logic', 'current'].map((k) => d.power[k] && `${k} ${d.power[k]}`).filter(Boolean).join('; ') || '(unknown)'}`);
  if (d.lib) for (const l of d.lib) lines.push(`  lib ${l.platform}: ${l.library ?? '-'}${l.version ? '@' + l.version : ''}${l.targets.length ? `  targets ${l.targets.join(',')}` : ''}`);
  if (d.lib && !d.lib.length) lines.push('  lib: (none)');
  for (const k of ['interfaces', 'sim', 'specs', 'evidence', 'procurement']) if (d[k] !== undefined) lines.push(`  ${k}: ${JSON.stringify(d[k])}`);
  return lines.join('\n');
}

function textBatchGet(d) {
  const lines = [`batch-get (${d.found}/${d.count} found) [${d.source}]`];
  for (const item of d.results) {
    if (!item.ok) lines.push(`- ${item.query}: ERROR ${item.error.code} (${item.error.fix})`);
    else lines.push(textGet({ source: d.source, ...item }));
  }
  return lines.join('\n');
}

/** 解析批量字符串列表（位置参数 | --flag '<json>' | --flag-file <file>），互斥校验并给出可执行 fix。 */
function parseBatchList(rest, jsonFlag, fileFlag, cwd, sub, exampleFix) {
  const sources = [rest.length > 0, jsonFlag !== undefined, fileFlag !== undefined].filter(Boolean).length;
  if (sources > 1) {
    return { error: fail('USAGE', `pass positional items OR --${sub === 'batch-search' ? 'queries / --queries-file' : 'ids / --ids-file'}, not multiple`, { fix: exampleFix, exit: EXIT.USAGE }) };
  }
  if (sources === 0) {
    return { error: fail('USAGE', `missing ${sub === 'batch-search' ? 'search queries' : 'part ids'}`, { fix: exampleFix, exit: EXIT.USAGE }) };
  }
  let rawList;
  if (rest.length > 0) rawList = rest;
  else {
    let text = jsonFlag;
    if (fileFlag !== undefined) {
      const abs = resolve(cwd, fileFlag);
      if (!existsSync(abs)) return { error: fail('USAGE', `file not found: ${fileFlag}`, { fix: exampleFix, exit: EXIT.USAGE }) };
      try { text = readFileSync(abs, 'utf8'); } catch (e) {
        return { error: fail('USAGE', `cannot read ${fileFlag}: ${e.message}`, { fix: exampleFix, exit: EXIT.USAGE }) };
      }
    }
    try { rawList = JSON.parse(text); } catch (e) {
      return { error: fail('USAGE', `invalid JSON array: ${e.message}`, { fix: exampleFix, exit: EXIT.USAGE }) };
    }
    if (!Array.isArray(rawList) || rawList.some((x) => typeof x !== 'string')) {
      return { error: fail('USAGE', `expected a JSON array of strings`, { fix: exampleFix, exit: EXIT.USAGE }) };
    }
  }
  const items = rawList.map((s) => String(s).trim());
  if (!items.length || items.some((s) => !s)) {
    return { error: fail('USAGE', `entries must be non-empty strings`, { fix: exampleFix, exit: EXIT.USAGE }) };
  }
  return { items };
}

/** `iterx parts add`：目录元件 → 当前项目（选型条目、网表成员、带针脚表的 选型/ 采用快照），在项目写锁内完成。 */
async function runAdd(ctx, values, rest, common) {
  const query = rest.join(' ').trim();
  if (!query) return fail('USAGE', 'missing part id or model', { fix: 'iterx parts add <catalog-id-or-model> --ref U2 --json  # find ids first via: iterx parts search "<query>" --json', exit: EXIT.USAGE });
  const [{ loadProject, projectLockedFailure }, { withMigratedProject, withMigrationWarnings }, { resolveBoard }] = await Promise.all([
    import('../project/load.mjs'),
    import('../project/migrate.mjs'),
    import('../core/boards.mjs'),
  ]);
  const found = await loadProject(ctx.cwd);
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json in ${ctx.cwd} or its parents`, { fix: 'iterx create <dir> --board arduino-uno --json  # or cd into an IterxAI project / pass --cwd <dir>', exit: EXIT.USAGE });
  const explicitBoard = values.board ? resolveBoard(values.board) : null;
  if (values.board && !explicitBoard) return fail('USAGE', `unknown --board ${values.board}`, { fix: 'iterx rules firmware --json  # check supported board ids, then rerun iterx parts add', exit: EXIT.USAGE });
  const { openAdoptionCatalog } = await import('../parts/adopt.mjs');
  const { addPartToProject, AdoptError } = await import('../project/adopt.mjs');
  const catalog = await openAdoptionCatalog(common);
  const adoption = await catalog.resolve(query, { noSku: Boolean(values['no-sku']) });
  let result;
  try {
    result = await withMigratedProject(found.root, async (migration) => ({
      ...(await addPartToProject(await loadProject(found.root), adoption, {
        ref: values.ref,
        role: values.role,
        replace: Boolean(values.replace),
        ...(explicitBoard ? { firmwareBoardId: explicitBoard.id } : {}),
      })),
      migration,
    }));
  } catch (e) {
    const locked = projectLockedFailure(e, found.root);
    if (locked) return fail(locked.code, locked.message, { fix: locked.fix, exit: EXIT.ENV });
    if (e instanceof AdoptError) return withMigrationWarnings(fail(e.code, e.message, { fix: e.fix, ...(e.details ? { details: e.details } : {}) }), e.migration);
    return withMigrationWarnings(fail('PART_ADD_FAILED', e.message, { fix: 'iterx check --json  # fix the reported file, then rerun iterx parts add' }), e?.migration);
  }
  const { migration, ...added } = result;
  result = added;
  const warnings = [...migration.warnings, ...catalog.warnings, ...result.syncSkipped];
  if (result.missing.includes('part_pins')) {
    warnings.push({ code: 'PART_PINS_MISSING', message: `${result.partId} has no pin table in the catalog: ${result.ref} was added without one, so \`netlist connect\` cannot verify its pins and it cannot be simulated as a device`, fix: 'wire it with the pin names on the real module (datasheet), keep the part (do not swap it silently), and tell the user; or pick a catalog variant that lists pins (iterx parts search)' });
  }
  const next = [`iterx netlist pins ${result.ref}`, `iterx netlist connect <REF.PIN> ${result.ref}.<pin> [--name NET]`, 'iterx check --json'];
  const remapped = Object.entries(result.remappedPins ?? {}).map(([from, to]) => `${result.ref}.${from}→${to}`);
  const data = { ...result, root: found.root, next, text: [`added ${result.ref}: ${result.partId}${result.skuId ? ` [sku:${result.skuId}]` : ''} (${result.model}) ${result.replaced ? '[updated existing member]' : ''}`.trim(), `  pins: ${result.pins.join(' ') || '(none in catalog)'}`, ...(remapped.length ? [`  rewired (netlist + design/constraints.json): ${remapped.join(', ')}`] : []), ...result.written.map((f) => `  ~ ${f}`), '', 'next:', ...next.map((c) => `  ${c}`)].join('\n') };
  if (ctx.json) delete data.text;
  return ok(data, warnings);
}

/** `iterx parts remove <REF>`：从选型与网表移除成员及其连接端点；design/constraints.json 不动，残留引用由验收报告指出。 */
async function runRemove(ctx, rest) {
  const [ref, ...extra] = rest;
  if (!ref) return fail('USAGE', 'missing component ref', { fix: 'iterx parts remove <REF> --json  # e.g. iterx parts remove S1', exit: EXIT.USAGE });
  if (extra.length) return fail('USAGE', `unexpected argument: ${extra[0]}`, { fix: 'iterx parts remove <REF> [--json]', exit: EXIT.USAGE });
  const [{ loadProject, projectLockedFailure }, { withMigratedProject, withMigrationWarnings }, { removePartFromProject, AdoptError }] = await Promise.all([
    import('../project/load.mjs'),
    import('../project/migrate.mjs'),
    import('../project/adopt.mjs'),
  ]);
  const found = await loadProject(ctx.cwd);
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json in ${ctx.cwd} or its parents`, { fix: 'iterx create <dir> --board arduino-uno --json  # or cd into an IterxAI project / pass --cwd <dir>', exit: EXIT.USAGE });
  let result;
  try {
    result = await withMigratedProject(found.root, async (migration) => ({ ...(await removePartFromProject(await loadProject(found.root), ref)), migration }));
  } catch (e) {
    const locked = projectLockedFailure(e, found.root);
    if (locked) return fail(locked.code, locked.message, { fix: locked.fix, exit: EXIT.ENV });
    if (e instanceof AdoptError) return withMigrationWarnings(fail(e.code, e.message, { fix: e.fix, ...(e.details ? { details: e.details } : {}) }), e.migration);
    return withMigrationWarnings(fail('PART_REMOVE_FAILED', e.message, { fix: 'iterx check --json  # fix the reported file, then rerun iterx parts remove' }), e?.migration);
  }
  const { migration, ...removed } = result;
  result = removed;
  const data = {
    ...result,
    root: found.root,
    next: ['iterx check --json'],
    text: [`removed ${result.ref}${result.partId ? ` (${result.partId})` : ''}`, ...(result.deletedNets.length ? [`  deleted nets: ${result.deletedNets.join(', ')}`] : []), ...result.written.map((f) => `  ~ ${f}`)].join('\n'),
  };
  if (ctx.json) delete data.text;
  return ok(data, [...migration.warnings, ...result.syncSkipped]);
}

/** @param {{argv:string[], env:any, cwd:string, flags:any}} ctx */
export async function run(ctx) {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({ args: ctx.argv, allowPositionals: true, strict: true, options: OPTIONS }));
  } catch (e) {
    return fail('USAGE', e.message, { fix: usageFor(command, subOf(command, ctx.argv)), exit: EXIT.USAGE });
  }
  const [sub, ...rest] = positionals;
  const report = progressReporter({ io: ctx.io, json: ctx.json, env: ctx.env });
  const onProgress = ({ received, total }) => report({ phase: 'parts-sync', id: 'catalog', message: `${Math.round(received / 1024)}/${Math.round(total / 1024)} KB (first run downloads the catalog once)` });
  const common = { env: ctx.env, cwd: ctx.cwd, source: values.source || ctx.env.ITERX_PARTS_SOURCE || 'auto', refresh: Boolean(values.refresh), full: Boolean(values.full), fetchImpl: ctx.fetchImpl, onProgress };
  try {
    if (sub === 'sync') {
      if (rest.length) return fail('USAGE', `unexpected argument: ${rest[0]}`, { fix: 'iterx parts sync [--refresh] [--status] [--json]', exit: EXIT.USAGE });
      if (values.source === 'local') return fail('USAGE', 'parts sync downloads the API catalog; --source local has nothing to sync', { fix: 'iterx parts sync --json', exit: EXIT.USAGE });
      return await runSync(ctx, values, report);
    }
    if (sub === 'add') return await runAdd(ctx, values, rest, common);
    if (sub === 'remove') return await runRemove(ctx, rest);
    const { searchParts, batchSearchParts, getPart, batchGetParts, PartsError } = await import('../parts/service.mjs');
    try {
      if (sub === 'search') {
        const query = rest.join(' ').trim();
        if (!query) return fail('USAGE', 'missing search query', { fix: 'iterx parts search "oled ssd1306" --json', exit: EXIT.USAGE });
        const limit = values.limit === undefined ? 10 : Number(values.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) return fail('USAGE', `invalid --limit ${values.limit}`, { fix: 'iterx parts search "<query>" --limit 10 --json  # --limit <1-200>', exit: EXIT.USAGE });
        const { data, warnings } = await searchParts({ ...common, query, board: values.board, kind: values.kind, limit });
        data.text = textSearch(data);
        if (ctx.json) delete data.text;
        return ok(data, warnings);
      }
      if (sub === 'batch-search') {
        const parsed = parseBatchList(rest, values.queries, values['queries-file'], ctx.cwd, 'batch-search', 'iterx parts batch-search "oled ssd1306" "sht40" --json');
        if (parsed.error) return parsed.error;
        const limit = values.limit === undefined ? 10 : Number(values.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) return fail('USAGE', `invalid --limit ${values.limit}`, { fix: 'iterx parts batch-search "oled" "sht40" --limit 10 --json  # --limit <1-200>', exit: EXIT.USAGE });
        const { data, warnings } = await batchSearchParts({ ...common, queries: parsed.items, board: values.board, kind: values.kind, limit });
        if (!ctx.json) data.text = textBatchSearch(data);
        return ok(data, warnings);
      }
      if (sub === 'get') {
        const id = rest[0];
        if (!id) return fail('USAGE', 'missing part id', { fix: 'iterx parts get <id> --json  # find ids first via: iterx parts search "<query>" --json', exit: EXIT.USAGE });
        const { data, warnings } = await getPart({ ...common, id, facts: values.facts });
        if (!ctx.json) data.text = textGet(data);
        return ok(data, warnings);
      }
      if (sub === 'batch-get') {
        const parsed = parseBatchList(rest, values.ids, values['ids-file'], ctx.cwd, 'batch-get', 'iterx parts batch-get <id1> <id2> --json  # find ids first via: iterx parts search "<query>" --json');
        if (parsed.error) return parsed.error;
        const { data, warnings } = await batchGetParts({ ...common, ids: parsed.items, facts: values.facts });
        if (!ctx.json) data.text = textBatchGet(data);
        return ok(data, warnings);
      }
      return fail('USAGE', sub ? `unknown subcommand: parts ${sub}` : 'missing subcommand', { fix: command.usage, exit: EXIT.USAGE });
    } catch (e) {
      if (e instanceof PartsError) return fail(e.code, e.message, { fix: e.fix, exit: e.exit, details: e.details });
      throw e;
    }
  } catch (e) {
    if (e?.constructor?.name === 'PartsError') return fail(e.code, e.message, { fix: e.fix, exit: e.exit, details: e.details });
    throw e;
  }
}
