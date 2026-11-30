/**
 * [INPUT]: 依赖 cli-core 生成包里桌面端自己的 zod Schema（SelectionDocumentSchema、BoardNetlistWriteSchema、DesignConstraintsSchema）。
 * [OUTPUT]: 对外提供 desktopShapeIssues(dir)：CLI 写出的 docs/01-selection.json、board/netlist.json（写入合同：不含 part_model/part_pins）
 *           与（存在时）design/constraints.json（version 2）按桌面端合同解析，返回问题列表（空 = 合规）。
 * [POS]: test/helpers 的项目文件形状校验；iterx check 的判定改由 IterxAI 引擎给出后（设计一），离线测试只用它确认 CLI 写出的文件桌面端读得进，
 *        不再有 CLI 自己的一致性规则。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BoardNetlistWriteSchema, DesignConstraintsSchema, SelectionDocumentSchema } from '../../src/generated/cli-core.generated.js';

export function desktopShapeIssues(dir) {
  const issues = [];
  const files = [['docs/01-selection.json', SelectionDocumentSchema], ['board/netlist.json', BoardNetlistWriteSchema], ['design/constraints.json', DesignConstraintsSchema]];
  for (const [file, schema] of files) {
    if (file === 'design/constraints.json' && !existsSync(join(dir, file))) continue;
    const parsed = schema.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
    if (!parsed.success) issues.push(...parsed.error.issues.map((i) => `${file}#${i.path.join('.')}: ${i.message}`));
  }
  return issues;
}
