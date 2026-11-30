/**
 * core/evan：IterxAI 的 Evan 在终端里的样子——字符画。
 * 取材于 Evan Studio 的高清原画：按部位（头发/脸/眼睛/腮红/嘴/挑染/发夹）分区，轮廓格按覆盖形状匹配线条字形，
 * 头发格按发丝方向填 / \ | ( ~，再手工画五官：颜文字式的小圆眼 ●、粉色小嘴 ▼ 与腮红 // 同一行，
 * 以及 X 形发夹 + 黄色亮点、刘海尖 \__/。● 与 ▼ 是终端普遍支持的单宽 Unicode，其余全是 ASCII。
 * ART 是字形，INK 是同尺寸部位掩码；有颜色时按部位上色，没有颜色时仍是完整的字符画。
 * 小脸 `~(^v^)~` 跟着结果换表情：help 打招呼（hello），成功开心（happy），出错担心（worried），见 cli.mjs 与 output.mjs。
 * 只在人类终端出现：agent、管道、--json、MCP 永远看不到 Evan，信封与机器输出不受影响。
 */

const ART = [
  "                .-^^~~~~`^-.",
  "              ///((((((\\\\\\\\\\\\,",
  "             >'^^^-.\\((((\\\\\\\\\\,",
  "              ,.--'^^~\\(((||||(",
  "          -'/~~~~~~\\\\\\\\|((/|//~\\\\-.",
  "       .'////~~~~~~~~\\\\||////~~~\\\\\\\\-",
  "     ,///////////((~\\\\~|///~~~\\\\\\\\\\\\\\\\\\",
  "    ///////////(((/////|\\\\\\\\\\\\\\\\\\\\(\\\\(\\\\.",
  "   ///////////(((////||((\\\\///\\\\\\\\\\\\|((\\\\`",
  "  ;|/////////(((//||((|\\((\\\\\\///\\\\\\\\\\\\(((\\\\,",
  "  `|///////(((////||(((\\\\\\(\\\\\\///\\|\\\\\\\\\\((\\|",
  "  |||/////((////  |\\\\\\((\\\\\\\\~\\\\\\\\\\X X |\\\\((|;",
  "  |\\|//((/////    \\(\\\\\\~~~~/\\\\(/\\\\ X *\\\\\\|(||",
  "  |///(/////       \\\\~~~~/     \\\\\\X X \\~\\\\\\/'",
  "  ||((//|/          \\__/          \\\\\\|\\\\((\\\\|",
  " -|||///|    ●               ●      \\\\|\\\\((||",
  "  \\||||(|                           |||(||(|,",
  "   `\\\\\\\\| //         ▼          //  |||(|/~/",
  "     ---.\\,..                  -. ////(///.'",
  "               `^---....---'`    `---^",
];

// h 头发 · s 挑染 · c 发夹 · y 发夹亮点 · f 脸 · e 眼睛 · k 腮红 · m 嘴
const INK = [
  "                hhhhhhhhhhhh",
  "              hhhhhhhhhhhhhhhh",
  "             hhhhhhhhhhhhhhhhhh",
  "              hhhhhhhhhhhhhhhhh",
  "          hhhhhhhhhhhhhhhhhhhhhhhhh",
  "       hhhhhhhhhhhhhhhhhhhhhhhhhhhhhh",
  "     hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh",
  "    hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh",
  "   hhhhhhhhhhhhhhhhhhhhhhhhssshhhhhhhhhhhh",
  "  hhhhhhhhhhhhhhhhhhhhhhhhhhhssshhhhhhhhhhhh",
  "  hhhhhhhhhhhhhhhhhhhhhhhhhhhhssshhhhhhhhhhh",
  "  hhhhhhhhhhhhhh  hhhhhhhhhhhhhhhhc c hhhhhhh",
  "  hhhhhhhhhhhh    hhhhhhhhhhhhhhhh c yhhhhhhh",
  "  hhhhhhhhhh       hhhhhhh     hhhc c hhhhhhh",
  "  hhhhhhhh          hhhh          hhhhhhhhhhh",
  " hhhhhhhh    e               e      hhhhhhhhh",
  "  hhhhhhh                           hhhhhhhhh",
  "   hhhhhh kk         m          kk  hhhhhhhh",
  "     hhhhhhhf                  ff hhhhhhhhhh",
  "               ffffffffffffff    hhhhh",
];

// 头发 75 蓝、脸 180 暖色；眼睛与发夹用前景色加粗（浅底深色、深底亮色），深浅终端都看得清。
const COLORS = { h: '38;5;75', s: '38;5;214', c: '1', y: '38;5;220', f: '38;5;180', e: '1', k: '38;5;211', m: '38;5;204' };

export const MOODS = { hello: '^v^', happy: '^o^', worried: 'o_o' };

const WIDTH = Math.max(...ART.map((r) => r.length));
const BUBBLE_TOP = 7;
const tint = (s, code) => (code ? `\x1b[${code}m${s}\x1b[0m` : s);
const paint = (text, mask, color) => mask.replace(/(.)\1*/g, (run, k, at) => tint(text.slice(at, at + run.length), color && COLORS[k]));

/** 气泡框：尾巴 `<` 在中间一行，指向 Evan。 */
function speech(lines) {
  const w = Math.max(...lines.map((l) => l.length));
  const bar = '-'.repeat(w + 2);
  const mid = Math.floor(lines.length / 2);
  return [`.${bar}.`, ...lines.map((l, i) => `${i === mid ? '<' : '|'} ${l.padEnd(w)} |`), `'${bar}'`];
}

/** 字符画肖像 + 右侧气泡。非 TTY 返回 ''。 */
export function evanPortrait(stream, lines = []) {
  if (!stream?.isTTY) return '';
  const color = Boolean(stream.hasColors?.());
  const bubble = lines.length ? speech(lines) : [];
  return ART.map((row, i) => `${paint(row.padEnd(WIDTH), INK[i].padEnd(WIDTH), color)}  ${bubble[i - BUBBLE_TOP] ?? ''}`.trimEnd()).join('\n') + '\n\n';
}

/** 单行小脸 `~(^v^)~ `，放在一行输出的开头：蓝头发、加粗眼睛、粉色嘴。非 TTY 返回 ''。 */
export function evanFace(mood, stream) {
  if (!stream?.isTTY) return '';
  const [l, m, r] = MOODS[mood];
  return paint(`~(${l}${m}${r})~`, 'hhemehh', Boolean(stream.hasColors?.())) + ' ';
}

export const GREETING = [
  "Hi, I'm Evan!",
  'You dream it up,',
  'your agent builds it,',
  'iterx keeps it real.',
];

export { ART, INK };
