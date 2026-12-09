/**
 * [INPUT]: 依赖 preview 的模型、布局和 SVG 渲染函数。
 * [OUTPUT]: 提供 render 命令，生成确定性的静态 SVG 文件与摘要。
 * [POS]: commands 的静态图导出入口；完整交互界面由 preview 委托桌面端提供。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
/**
 * iterx render：把项目渲染成确定性静态 SVG，供 agent 附图/对比（完整工作台界面见 iterx preview）。
 */
import { parseArgs } from 'node:util';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { hash as cryptoHash } from 'node:crypto';
import { ok, fail, EXIT } from '../core/output.mjs';
import { findProjectRoot, loadModel } from '../preview/model.mjs';
import { layoutModel, renderSvg } from '../preview/layout.mjs';
import { findAssetsDir, loadAssetIndex } from '../preview/assets.mjs';

export const command = {
  name: 'render',
  summary: 'Render the project wiring to a deterministic static SVG',
  usage: 'iterx render --out wiring.svg [--view wiring] [--json]',
};
const VIEWS = ['wiring'];

export async function run(ctx) {
  let values;
  try {
    ({ values } = parseArgs({ args: ctx.argv, strict: true, allowPositionals: false, options: {
      out: { type: 'string', short: 'o' }, view: { type: 'string', default: 'wiring' },
      json: { type: 'boolean' }, cwd: { type: 'string' }, verbose: { type: 'boolean' },
    } }));
  } catch (e) {
    return fail('USAGE', e.message, { fix: command.usage, exit: EXIT.USAGE });
  }
  if (!values.out) return fail('USAGE', '--out <file.svg> is required', { fix: 'iterx render --out wiring.svg', exit: EXIT.USAGE });
  if (!VIEWS.includes(values.view)) return fail('USAGE', `unknown view "${values.view}" (available: ${VIEWS.join(', ')})`, { fix: 'iterx render --out wiring.svg --view wiring', exit: EXIT.USAGE });
  const root = findProjectRoot(ctx.cwd);
  if (!root) return fail('NOT_A_PROJECT', `no iterx.json or board/netlist.json at or above ${ctx.cwd}`, { fix: 'cd into a project or pass --cwd <project>; create one with `iterx create <dir>`' });

  const model = loadModel(root, { includeSim: false });
  const svg = renderSvg(layoutModel(model, { assets: loadAssetIndex(findAssetsDir({ env: ctx.env })) }));
  const out = resolve(ctx.cwd, values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, svg);
  const warnings = model.issues.filter((i) => i.severity !== 'info').map((i) => ({ code: i.code, message: i.message, fix: 'iterx check' }));
  const data = {
    out, view: values.view, bytes: Buffer.byteLength(svg), sha256: cryptoHash('sha256', svg, 'hex'),
    components: model.components.length, nets: model.nets.length, issues: model.issues.length,
    text: `wrote ${out} (${model.components.length} components, ${model.nets.length} nets)`,
  };
  return ok(data, warnings);
}
