/**
 * [INPUT]: 读取仓库内的助手文档路径和根目录 AGENTS.md 内容。
 * [OUTPUT]: 校验文档清单、根文档大小与本机信息泄露。
 * [POS]: 限定仓库导航、插件说明与工程模板的文档边界。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST = [
  'AGENTS.md',
  'CLAUDE.md',
  'plugins/CLAUDE.md',
  'plugins/dsh-plugin-iterx/CLAUDE.md',
  'templates/_harness/AGENTS.md',
  'templates/_harness/CLAUDE.md',
];

function collectAgentDocs(dir, relBase = '') {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectAgentDocs(full, rel));
    } else if (entry.name === 'AGENTS.md' || entry.name === 'CLAUDE.md') {
      results.push(rel);
    }
  }
  return results;
}

test('root AGENTS.md stays compact and free of diary/machine-specific leakage', () => {
  const agentsPath = join(root, 'AGENTS.md');
  assert.ok(existsSync(agentsPath), 'root AGENTS.md must exist');
  const bytes = statSync(agentsPath).size;
  assert.ok(bytes <= 4096, `AGENTS.md must be <= 4096 bytes, got ${bytes}`);
  const text = readFileSync(agentsPath, 'utf8');
  assert.doesNotMatch(text, /\b202[56]-\d{2}-\d{2}\b/, 'AGENTS.md must not contain dated diary entries');
  assert.doesNotMatch(text, /\/Users\/jrenc\//, 'AGENTS.md must not contain maintainer home path');
  assert.doesNotMatch(text, /LunarTrace/, 'AGENTS.md must not contain internal codenames');
});

test('no AGENTS.md or CLAUDE.md exists outside the allowlist', () => {
  const found = collectAgentDocs(root).sort();
  assert.deepEqual(found, [...ALLOWLIST].sort());
});
