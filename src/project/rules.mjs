/**
 * [INPUT]: 依赖 skills/iterx-hardware/references/generated/*.md（IterxAI 桌面端 codex-guidance 按 host:cli 生成，规则唯一来源）、
 *          skills/iterx-hardware/references/hardware-acceptance-sop.md（第一性原理硬件验收 SOP）
 *          与 src/project/rules/*.md（CLI 直接写文件时的文件格式合同：selection/netlist/design/firmware 与文件归属表）。
 * [OUTPUT]: RULE_TOPICS、RUNTIME_OWNED_FIELDS 与 readRule(topic)：
 *           overview = 生成的 rules.md（核心规则与路由）+ 文件归属表；hardware-design / firmware-simulation / project-delivery / board-delivery = 生成的同名参考；
 *           acceptance = 第一性原理硬件验收 SOP（零信任公理、S0–S6 七阶段清单、FMEA 与无头审图命令流水线）；
 *           selection / netlist / design / firmware / assembly = CLI 文件格式与 V3 结构创作合同（桌面端经工具分段下发，CLI 聚合为单页参考）。
 * [POS]: project 的规则读取层；生成的共享规则不在 CLI 手写，改共享规则去桌面端 codex-guidance 并重新导出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { readFile } from 'node:fs/promises';

const GENERATED = new URL('../../skills/iterx-hardware/references/generated/', import.meta.url);
const REFERENCES = new URL('../../skills/iterx-hardware/references/', import.meta.url);
const FORMATS = new URL('./rules/', import.meta.url);

/** topic → 来源（generated：桌面端生成的规则；reference：CLI 随包参考手册；format：CLI 文件格式合同）。 */
const SOURCES = Object.freeze({
  overview: [['generated', 'rules.md'], ['format', 'overview.md']],
  selection: [['format', 'selection.md']],
  netlist: [['format', 'netlist.md']],
  firmware: [['format', 'firmware.md']],
  design: [['format', 'design.md']],
  assembly: [['format', 'assembly.md']],
  'hardware-design': [['generated', 'hardware-design.md']],
  'firmware-simulation': [['generated', 'firmware-simulation.md']],
  'project-delivery': [['generated', 'project-delivery.md']],
  'board-delivery': [['generated', 'board-delivery.md']],
  acceptance: [['reference', 'hardware-acceptance-sop.md']],
});

export const RULE_TOPICS = Object.freeze(Object.keys(SOURCES));
export const RUNTIME_OWNED_FIELDS = Object.freeze({
  selection: ['version', 'updated_at', 'selection_mode'],
  netlist: ['source.selectionDigest'],
  firmware: ['iterx.json firmware'],
  design: ['productForm.realization', 'simulationVerification'],
  assembly: ['design/structure/assembly.json', 'design/structure/parts/*.json', 'design/mechanical-relations.json', 'codePackage.factsDigest', 'codePackage.files[].sha256'],
});

const RULE_CACHE = new Map();

/** @param {string} topic */
export async function readRule(topic) {
  let cached = RULE_CACHE.get(topic);
  if (cached !== undefined) return cached;
  const parts = await Promise.all(
    SOURCES[topic].map(([kind, file]) =>
      readFile(new URL(file, kind === 'generated' ? GENERATED : kind === 'reference' ? REFERENCES : FORMATS), 'utf8'),
    ),
  );
  cached = parts.join('\n\n');
  RULE_CACHE.set(topic, cached);
  return cached;
}
