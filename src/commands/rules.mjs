/**
 * [INPUT]: 依赖 project/rules 的 RULE_TOPICS/RUNTIME_OWNED_FIELDS/readRule、bridge/args、core/output；仅在 topic=firmware 时按需懒加载 project/firmware-boards 与 cli-core。
 * [OUTPUT]: 对外提供 command、run(ctx)：`iterx rules [topic]`。
 * [POS]: commands 的规则与文件格式合同入口：输出桌面端生成的共享规则（overview/hardware-design/firmware-simulation/project-delivery/board-delivery）、
 *        随包第一性原理硬件验收手册（acceptance）与 CLI 创作合同（selection/netlist/firmware/design/assembly），firmware 另附 registry 板卡、受信库、排除名单与无库直接驱动。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { ok, fail, EXIT } from '../core/output.mjs';
import { parse } from '../bridge/args.mjs';
import { RULE_TOPICS, RUNTIME_OWNED_FIELDS, readRule } from '../project/rules.mjs';

export const command = {
  name: 'rules',
  summary: 'Print the IterxAI rules (shared with the desktop app) and project file contracts for agents',
  usage: `iterx rules [${RULE_TOPICS.join('|')}] [--json]`,
};

export async function run(ctx) {
  const { positionals } = parse(ctx.argv, {});
  if (positionals.length > 1) return fail('USAGE', `rules takes one topic, got: ${positionals.join(' ')}`, { fix: command.usage, exit: EXIT.USAGE });
  const topic = positionals[0] ?? 'overview';
  if (!RULE_TOPICS.includes(topic)) {
    return fail('RULE_TOPIC_INVALID', `unknown topic ${topic}`, { fix: `iterx rules <${RULE_TOPICS.join('|')}>`, exit: EXIT.USAGE, details: { topics: RULE_TOPICS } });
  }
  const text = await readRule(topic);
  const data = { topic, topics: RULE_TOPICS, text, runtimeOwnedFields: RUNTIME_OWNED_FIELDS[topic] ?? [] };
  if (topic === 'firmware') {
    const [{ FIRMWARE_BOARDS }, { DIRECT_FIRMWARE_DRIVERS, firmwareLibraries, firmwareRegistry }] = await Promise.all([
      import('../project/firmware-boards.mjs'),
      import('../generated/cli-core.generated.js'),
    ]);
    data.boards = FIRMWARE_BOARDS.map((b) => ({ boardId: b.id, displayName: b.displayName, backend: b.backend, fqbn: b.fqbn ?? null }));
    data.libraries = Object.values(firmwareLibraries).map((l) => ({ id: l.id, arduinoLibrary: l.arduinoLibrary, version: l.version, includes: l.includes, architectures: l.architectures, dependencies: l.dependencies ?? [], license: l.license ?? null }));
    data.excludedLibraries = firmwareRegistry.excludedLibraries.map((l) => ({ arduinoLibrary: l.arduinoLibrary, includes: l.includes ?? [], reason: l.reason }));
    data.directDrivers = DIRECT_FIRMWARE_DRIVERS.map((d) => ({ id: d.id, title: d.title, replacesHeaders: d.replacesHeaders, includes: d.includes, globals: d.globals, functions: d.functions, usage: d.usage, notes: d.notes ?? [] }));
    data.text += '\nBoards: ' + data.boards.map((b) => b.boardId).join(', ') + '\n';
    data.text += 'Libraries (exact locks): ' + data.libraries.map((l) => `${l.arduinoLibrary}@${l.version}`).join(', ') + '\n';
    data.text += 'Excluded: ' + data.excludedLibraries.map((l) => l.arduinoLibrary).join(', ') + '\n';
    data.text += 'Direct drivers: ' + data.directDrivers.map((d) => `${d.id} (replaces ${d.replacesHeaders.join(', ')})`).join('; ') + '\n';
  }
  data.content = data.text; // --json 会去掉 data.text（人类摘要）；规则正文在此保留
  return ok(data);
}
