/**
 * [INPUT]: 依赖 CLI 入口、测试身份与临时项目里的合法构建回执。
 * [OUTPUT]: 为桥接协议和固件回归提供 cli、tmpHome、projectWithReceipt。
 * [POS]: 测试只在临时目录执行。可传入信号，模拟调用方取消等待。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/cli.mjs';
import { gateEnv } from './auth.mjs';

export const tmpHome = () => mkdtempSync(join(tmpdir(), 'iterx-bridge-'));

export async function cli(argv, env, deps) {
  let out = '', err = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } };
  const code = await main(argv, io, gateEnv(argv, env), deps);
  let json = null;
  try { json = JSON.parse(out.trim().split('\n').pop()); } catch { /* text mode */ }
  return { code, out, err, json };
}

/** 带合法回执的 Uno 项目（回执按共享源码摘要规则写入）。 */
export async function projectWithReceipt() {
  const { sourceSha256, writeReceipt, collectArtifacts } = await import('../../src/toolchain/project.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'iterx-bproj-'));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'build'));
  writeFileSync(join(dir, 'iterx.json'), JSON.stringify({ name: 'b', firmware: { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno' } }));
  writeFileSync(join(dir, 'src', 'main.ino'), 'void setup(){}\nvoid loop(){}\n');
  writeFileSync(join(dir, 'build', 'main.ino.hex'), ':00000001FF\n');
  const src = await sourceSha256(dir);
  await writeReceipt(dir, { boardId: 'arduino-uno', fqbn: 'arduino:avr:uno', sourceSha256: src.sha256, sourceDigest: src.sourceDigest, firmwareDigest: src.firmwareDigest, artifacts: await collectArtifacts(dir) });
  return dir;
}
