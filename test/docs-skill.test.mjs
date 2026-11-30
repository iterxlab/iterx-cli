// 文档与 Skill 回归：SKILL.md frontmatter、references 链接存在、README 覆盖命令注册表。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { registry } from '../src/commands/index.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('SKILL.md has name/description frontmatter', () => {
  const s = read('skills/iterx-hardware/SKILL.md');
  const m = s.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, 'frontmatter missing');
  assert.match(m[1], /^name: iterx-hardware$/m);
  assert.match(m[1], /^description: .{20,}$/m);
});

test('SKILL.md links the command/error references and preserves safety rules', () => {
  const s = read('skills/iterx-hardware/SKILL.md');
  const refs = [...s.matchAll(/`(references\/[\w/-]+\.md)`/g)].map((ref) => ref[1]);
  for (const ref of ['references/commands.md', 'references/troubleshooting.md']) {
    assert.ok(refs.includes(ref), `SKILL.md must link ${ref}`);
  }
  for (const ref of refs) {
    assert.ok(existsSync(join(root, 'skills/iterx-hardware', ref)), ref);
  }
  assert.match(s, /绝不未经用户当前明确同意就 `iterx flash`/);
  assert.match(s, /绝不自动购买/);
});

test('README command table covers every registered command', () => {
  const r = read('README.md');
  for (const name of Object.keys(registry)) {
    assert.ok(r.includes(`iterx ${name}`), `README missing iterx ${name}`);
  }
});

test('AGENTS.md and CLAUDE.md carry directory and protocol', () => {
  for (const f of ['AGENTS.md', 'CLAUDE.md']) {
    const s = read(f);
    assert.match(s, /<directory>[\s\S]*<\/directory>/);
    assert.match(s, /\[PROTOCOL\]/);
  }
});
