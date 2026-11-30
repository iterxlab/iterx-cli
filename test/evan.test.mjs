/** test/evan：Evan 只出现在人类终端；字符画与部位掩码同尺寸；有无颜色都能画；agent/管道/--json 输出逐字节不变。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../src/cli.mjs';
import { ART, INK, MOODS, evanPortrait, evanFace } from '../src/core/evan.mjs';
import { render, ok, fail } from '../src/core/output.mjs';
import { gateEnv } from './helpers/auth.mjs';

const sink = (tty, depth = 1) => {
  const s = { out: '', write: (x) => { s.out += x; } };
  if (tty) Object.assign(s, { isTTY: true, hasColors: () => depth > 1, getColorDepth: () => depth });
  return s;
};
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

test('canvas: every INK row matches its ART row and only names known parts', () => {
  assert.equal(INK.length, ART.length);
  ART.forEach((row, i) => assert.equal(INK[i].length, row.length, `row ${i}`));
  for (const row of INK) assert.match(row, /^[ hsycfekm]*$/);
  for (const face of Object.values(MOODS)) assert.equal(face.length, 3);
});

test('portrait: plain ASCII without colors, tinted with colors, bubble beside Evan, nothing off-TTY', () => {
  const bare = evanPortrait(sink(true), ['hi there']);
  assert.ok(!bare.includes('\x1b['));
  assert.match(bare, /●/);
  assert.match(bare, /< hi there \|/);
  assert.equal(bare.trimEnd().split('\n').length, ART.length);
  const tinted = evanPortrait(sink(true, 8));
  assert.match(tinted, /\x1b\[38;5;75m/);
  assert.equal(plain(tinted), evanPortrait(sink(true)));
  assert.equal(evanPortrait(sink(false), ['hi']), '');
});

test('face: plain without colors, colored with, hidden off-TTY', () => {
  assert.equal(evanFace('worried', sink(true)), '~(o_o)~ ');
  assert.equal(plain(evanFace('happy', sink(true, 24))), '~(^o^)~ ');
  assert.equal(evanFace('hello', sink(false)), '');
});

test('render: TTY shows happy on success and worried on error; JSON and pipes stay clean', () => {
  const io = { stdout: sink(true), stderr: sink(true) };
  render(ok({ text: 'done' }), { json: false, io });
  render(fail('X', 'boom', { fix: 'retry' }), { json: false, io });
  assert.equal(io.stdout.out, '~(^o^)~ done\n');
  assert.equal(io.stderr.out, '~(o_o)~ error X: boom\nfix: retry\n');
  const pipe = { stdout: sink(false), stderr: sink(false) };
  render(fail('X', 'boom'), { json: false, io: pipe });
  assert.equal(pipe.stderr.out, 'error X: boom\n');
  const json = { stdout: sink(true), stderr: sink(true) };
  render(ok({ text: 'done', n: 1 }), { json: true, io: json });
  assert.deepEqual(JSON.parse(json.stdout.out).data, { n: 1 });
});

test('iterx help: Evan greets humans, agents get the same text as before', async () => {
  const env = gateEnv(['help'], { ...process.env, ITERX_NO_BRIDGE: '1' });
  const tty = { stdout: sink(true, 24), stderr: sink(true, 24) };
  assert.equal(await main(['help'], tty, env), 0);
  assert.match(tty.stdout.out, /Hi, I'm Evan!/);
  const pipe = { stdout: sink(false), stderr: sink(false) };
  assert.equal(await main(['help'], pipe, env), 0);
  assert.ok(!pipe.stdout.out.includes('Evan'));
  assert.ok(tty.stdout.out.endsWith(pipe.stdout.out));
  const cmd = { stdout: sink(true), stderr: sink(true) };
  await main(['check', '--help'], cmd, env);
  assert.match(cmd.stdout.out, /^~\(\^v\^\)~ iterx check — /);
});
