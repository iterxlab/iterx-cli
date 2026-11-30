/**
 * [INPUT]: 依赖 bridge/project-mutation 的 mutateProject（桌面端 project.mutate 或运行时 project:apply-tool-mutation）、bridge/args 的参数解析、
 *          bridge/desktop 的 realPath、project/load 的项目根查找、core/progress。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx project write|patch|delete|mutate`，以及 readPayload（--args / --args-file / --file / stdin 读取 JSON 对象）。
 * [POS]: commands 的项目事务入口：canonical 项目文件（需求、选型、网表、约束、main.ino、iterx.json 等）只经宿主的写入前处理与原子事务采用，
 *        与桌面 AI 的 write_project_files / patch_project_files / delete_project_files 同一份条目合同与服务；本文件只做参数投影，
 *        不直接写任何项目文件，也不持有 CLI 项目写锁（宿主写队列持有同一把 <root>/.iterx/project.lock）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { parse, usage } from '../bridge/args.mjs';
import { realPath } from '../bridge/desktop.mjs';
import { findProjectRoot } from '../project/load.mjs';
import { mutateProject, mutationOperationCount, PROJECT_MUTATE_MAX_OPERATIONS } from '../bridge/project-mutation.mjs';
import { progressReporter } from '../core/progress.mjs';
import { fail, EXIT } from '../core/output.mjs';

const PAYLOAD = "[--args '<json>' | --args-file <file> | --file <file> | --args -]";
export const command = {
  name: 'project',
  summary: 'Write / patch / delete canonical project files through the IterxAI project transaction (same validation as the desktop AI; desktop app or headless runtime)',
  usage: [
    `iterx project write ${PAYLOAD} [--put <rel>=<local file>]... [--project <dir>] [--request-id <id>] [--json]`,
    `iterx project patch ${PAYLOAD} [--project <dir>] [--request-id <id>] [--json]`,
    `iterx project delete <rel path>... | ${PAYLOAD} [--project <dir>] [--json]`,
    `iterx project mutate ${PAYLOAD} [--project <dir>] [--json]`,
    '  write   {"files":[{"path":"docs/01-selection.json","content":{...}|"text"}],"pin_assignment"?:{...}}  (whole files; .json content may be an object)',
    '  patch   {"patches":[{"path":"x.json","json_edits":[{"op":"set|merge|remove","pointer":"/a","value":1}]} | {"path":"src/main.ino","oldText":"...","newText":"...","allowMultiple"?:false}]}',
    '  delete  {"paths":["docs/old.md"]}  (or the paths as arguments)',
    '  mutate  {"files"?,"patches"?,"deletes"?,"pin_assignment"?}  one atomic transaction mixing all four (files → patches → deletes → pin_assignment)',
    `  every call is ONE atomic transaction of 1–${PROJECT_MUTATE_MAX_OPERATIONS} operations; status=error means nothing was written`,
    '  --put       write: add {"path":<rel>,"content":<text of local file>} (repeatable; avoids JSON-escaping source code)',
    '  --request-id    idempotency key: the same id with the same payload replays the same result',
    'routing: desktop app online with bridge feature project.mutate → desktop; desktop closed → IterxAI runtime (installed/started on demand)',
  ].join('\n'),
  subcommands: ['write', 'patch', 'delete', 'mutate'],
};

/** 每个子命令允许的载荷键：write/patch/delete 与桌面三个写入工具的参数同形，mutate 与桥接合同同形。 */
const KEYS = {
  write: ['files', 'pin_assignment'],
  patch: ['patches'],
  delete: ['paths', 'deletes'],
  mutate: ['files', 'patches', 'deletes', 'pin_assignment'],
};
const COMMON = ['requestId'];

/**
 * 读 JSON 对象载荷：--args <json>、--args-file <file>、--file <file>（同 --args-file）、--args - / --args-file - / --file -（stdin）。
 * 返回 {payload} 或 {error 信封}；都没给返回 {payload: null}。
 * @param {{cwd:string, stdin?:NodeJS.ReadableStream}} ctx @param {Record<string, any>} values @param {string} example
 */
export async function readPayload(ctx, values, example) {
  const given = ['args', 'args-file', 'file'].filter((k) => values[k] !== undefined);
  if (given.length > 1) return { error: usage(`use only one of --args, --args-file, --file (got ${given.map((k) => `--${k}`).join(', ')})`, example) };
  if (!given.length) return { payload: null };
  const flag = given[0];
  const source = flag === 'args' ? (values.args === '-' ? '-' : undefined) : values[flag];
  let raw = values.args;
  if (source !== undefined) {
    try {
      raw = source === '-' ? await readStream(ctx.stdin || process.stdin) : await readFile(resolve(ctx.cwd, source), 'utf8');
    } catch (e) {
      return { error: usage(`cannot read the JSON payload from ${source === '-' ? 'stdin' : source}: ${e.message}`, example) };
    }
    raw = raw.replace(/^\uFEFF/, '');
  }
  let payload;
  try { payload = JSON.parse(raw); } catch (e) {
    return { error: usage(`${source === undefined ? '--args' : source === '-' ? 'stdin' : `--${flag} ${source}`} is not valid JSON: ${e.message}`, `${example}  # write the JSON to a file (shells on Windows strip quotes from inline --args)`) };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { error: usage('the payload must be a JSON object', example) };
  return { payload };
}

/** @param {NodeJS.ReadableStream} stream */
async function readStream(stream) {
  let text = '';
  for await (const chunk of stream) text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  return text;
}

const isArr = (v) => v === undefined || Array.isArray(v);

/**
 * 载荷 → 合同的 mutation：只做形状与数量的入口检查（条目内容的校验全在宿主，与桌面 AI 同一份 Schema）。
 * @returns {{mutation:object, requestId?:string} | {error:object}}
 */
function toMutation(sub, payload, extra, example) {
  const allowed = [...KEYS[sub], ...COMMON];
  const unknown = Object.keys(payload).filter((k) => !allowed.includes(k));
  if (unknown.length) return { error: usage(`iterx project ${sub} does not accept ${unknown.map((k) => `"${k}"`).join(', ')} (allowed: ${allowed.join(', ')})`, example) };
  for (const k of ['files', 'patches', 'paths', 'deletes']) if (!isArr(payload[k])) return { error: usage(`"${k}" must be an array`, example) };
  if (payload.pin_assignment !== undefined && (!payload.pin_assignment || typeof payload.pin_assignment !== 'object' || Array.isArray(payload.pin_assignment))) return { error: usage('"pin_assignment" must be an object', example) };
  if (payload.paths && payload.deletes) return { error: usage('give "paths" or "deletes", not both', example) };
  for (const k of COMMON) if (payload[k] !== undefined && typeof payload[k] !== 'string') return { error: usage(`"${k}" must be a string`, example) };
  const files = [...(payload.files ?? []), ...(extra.files ?? [])];
  const deletes = [...(payload.paths ?? payload.deletes ?? []), ...(extra.deletes ?? [])];
  const mutation = {
    ...(files.length || payload.files ? { files } : {}),
    ...(payload.patches ? { patches: payload.patches } : {}),
    ...(deletes.length ? { deletes } : {}),
    ...(payload.pin_assignment ? { pin_assignment: payload.pin_assignment } : {}),
  };
  const n = mutationOperationCount(mutation);
  if (n < 1 || n > PROJECT_MUTATE_MAX_OPERATIONS) return { error: usage(`a transaction needs 1–${PROJECT_MUTATE_MAX_OPERATIONS} operations (got ${n})`, example) };
  const requestId = extra.requestId ?? payload.requestId;
  return { mutation, ...(requestId !== undefined ? { requestId } : {}) };
}

/** --put <rel>=<local>：本地文件原文作为一条整份写入。 */
async function putFiles(ctx, puts, example) {
  const files = [];
  for (const spec of puts) {
    const eq = spec.indexOf('=');
    if (eq <= 0 || eq === spec.length - 1) return { error: usage(`--put needs <project relative path>=<local file> (got "${spec}")`, example) };
    const rel = spec.slice(0, eq);
    const local = spec.slice(eq + 1);
    let content;
    try { content = (await readFile(resolve(ctx.cwd, local), 'utf8')).replace(/^\uFEFF/, ''); } catch (e) {
      return { error: usage(`cannot read --put ${local}: ${e.message}`, example) };
    }
    files.push({ path: rel, content });
  }
  return { files };
}

function summary(data) {
  if (!data || !Array.isArray(data.changes)) return undefined;
  const lines = [`${data.changes.length} file(s) committed via ${data.via}${data.transactionId ? ` (transaction ${data.transactionId})` : ''}`];
  for (const c of data.changes) lines.push(`  ${String(c.action).padEnd(9)} ${c.path}`);
  return lines.join('\n');
}

export async function run(ctx) {
  const { values, positionals } = parse(ctx.argv, {
    args: { type: 'string' }, 'args-file': { type: 'string' }, file: { type: 'string' },
    put: { type: 'string', multiple: true }, project: { type: 'string' },
    'request-id': { type: 'string' },
  });
  const [sub, ...rest] = positionals;
  if (!sub) return usage('missing subcommand (write | patch | delete | mutate)', command.usage);
  if (!KEYS[sub]) return usage(`unknown project subcommand "${sub}" (available: ${Object.keys(KEYS).join(', ')})`, command.usage);
  const example = `iterx project ${sub} --args-file ${sub}.json --json`;
  if (rest.length && sub !== 'delete') return usage(`unexpected argument "${rest[0]}" (iterx project ${sub} takes its operations as JSON)`, command.usage);
  const puts = values.put ? [].concat(values.put) : [];
  if (puts.length && sub !== 'write') return usage('--put only applies to iterx project write', command.usage);

  const read = await readPayload(ctx, values, example);
  if (read.error) return read.error;
  const put = await putFiles(ctx, puts, example);
  if (put.error) return put.error;
  if (!read.payload && !put.files.length && !rest.length) return usage(`iterx project ${sub} needs its operations as a JSON payload`, command.usage);
  const extra = {
    files: put.files, deletes: rest,
    ...(values['request-id'] !== undefined ? { requestId: values['request-id'] } : {}),
  };
  const request = toMutation(sub, read.payload ?? {}, extra, example);
  if (request.error) return request.error;

  const start = resolve(ctx.cwd, values.project ?? '.');
  const found = await findProjectRoot(start);
  if (!found) return fail('PROJECT_NOT_FOUND', `no iterx.json at or above ${start}`, { fix: 'cd into an IterxAI project or pass --project <dir>', exit: EXIT.USAGE });
  const root = realPath(found);
  const reporter = progressReporter({ io: ctx.io, json: ctx.json, env: ctx.env, onProgress: ctx.onProgress });
  const out = await mutateProject(ctx, root, request, { report: reporter });
  if (out.ok) {
    const text = summary(out.data);
    if (text) out.data = { ...out.data, text };
  }
  return out;
}
