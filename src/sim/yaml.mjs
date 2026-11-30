/**
 * [INPUT]: 无依赖（零依赖手写解析器）。
 * [OUTPUT]: 对外提供 parseYaml(text, {rawKeys?})。
 * [POS]: sim 的场景文件解析器，被 scenario.mjs 消费。
 * 仿真场景用的 YAML 子集：缩进映射、`- ` 列表（含列表项内映射）、流式 `{a: 1}` / `[1, 2]`、单双引号字符串、`#` 注释。
 * 不支持锚点、多文档、块标量 `|`/`>`。
 * 标量只按 YAML 1.2 core schema 解释：null/~、true/false、十进制/0o/0x 整数、浮点、.inf/.nan；
 * yes/no/on/off 是字符串（YAML 1.1 的布尔陷阱不复现）。rawKeys 里的键（场景用 serial）其整棵值保留源文本：
 * `serial: 007` 是 "007" 而不是 7。键用 defineProperty 写成自有属性：`__proto__:` 不会改原型，仍会被未知键校验抓到；
 * 重复键报错。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/** @param {string} text @param {{rawKeys?:Iterable<string>}} [opts] @returns {any} */
export function parseYaml(text, opts = {}) {
  const lines = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const stripped = stripComment(raw);
    if (!stripped.trim() || stripped.trim() === '---') continue;
    if (/\t/.test(stripped.match(/^\s*/)[0])) throw yamlError(i + 1, 'tabs are not allowed for indentation');
    lines.push({ indent: stripped.match(/^ */)[0].length, text: stripped.trim(), no: i + 1 });
  }
  if (!lines.length) return null;
  const state = { lines, pos: 0, rawKeys: new Set(opts.rawKeys ?? []) };
  const value = parseBlock(state, lines[0].indent, false);
  if (state.pos < lines.length) throw yamlError(lines[state.pos].no, `unexpected content "${lines[state.pos].text}"`);
  return value;
}

function yamlError(line, msg) {
  const e = new Error(`YAML line ${line}: ${msg}`);
  e.code = 'YAML_PARSE';
  return e;
}

/* ------------------------------------------------------------------ *
 * 引号与注释
 * ------------------------------------------------------------------ */

/** s[i] 是引号：返回配对的闭引号下标（双引号内 `\x` 整体跳过，单引号内 `''` 是转义），未闭合返回 -1。 */
function quotedEnd(s, i) {
  const q = s[i];
  for (let j = i + 1; j < s.length; j++) {
    if (q === '"' && s[j] === '\\') { j++; continue; }
    if (s[j] !== q) continue;
    if (q === "'" && s[j + 1] === "'") { j++; continue; }
    return j;
  }
  return -1;
}

/** 引号只在标量开头才算引号（`it's` 里的撇号不是）。 */
const opensQuote = (line, i) => (line[i] === '"' || line[i] === "'") && (i === 0 || /[\s[{,:]/.test(line[i - 1]));

function stripComment(line) {
  for (let i = 0; i < line.length; i++) {
    if (opensQuote(line, i)) {
      const end = quotedEnd(line, i);
      if (end < 0) break;
      i = end;
    } else if (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).replace(/\s+$/, '');
  }
  return line.replace(/\s+$/, '');
}

/** 自有属性写入：`__proto__` 也只是普通键。 */
function setKey(obj, key, value, no) {
  if (Object.hasOwn(obj, key)) throw yamlError(no, `duplicate key "${key}"`);
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

/* ------------------------------------------------------------------ *
 * 块结构
 * ------------------------------------------------------------------ */

function parseBlock(state, indent, raw) {
  const first = state.lines[state.pos];
  if (first.text.startsWith('- ') || first.text === '-') return parseList(state, indent, raw);
  return parseMap(state, indent, raw);
}

function parseList(state, indent, raw) {
  const out = [];
  while (state.pos < state.lines.length) {
    const line = state.lines[state.pos];
    if (line.indent < indent) break;
    if (line.indent > indent) throw yamlError(line.no, 'bad indentation in list');
    if (!(line.text.startsWith('- ') || line.text === '-')) break;
    const rest = line.text === '-' ? '' : line.text.slice(2).trim();
    state.pos++;
    if (!rest) {
      const next = state.lines[state.pos];
      out.push(next && next.indent > indent ? parseBlock(state, next.indent, raw) : null);
    } else if (isMapEntry(rest)) {
      // "- key: v" 开启一个映射，其后续键缩进到 indent + 2
      const childIndent = indent + 2 + (line.text.slice(2).length - line.text.slice(2).trimStart().length);
      state.lines.splice(state.pos, 0, { indent: childIndent, text: rest, no: line.no });
      out.push(parseMap(state, childIndent, raw));
    } else {
      out.push(parseScalar(rest, line.no, raw, state.rawKeys));
    }
  }
  return out;
}

function isMapEntry(text) {
  if (/^[{["']/.test(text)) return false;
  return /^[^:]+?:(\s|$)/.test(text);
}

function parseMap(state, indent, raw) {
  const out = {};
  while (state.pos < state.lines.length) {
    const line = state.lines[state.pos];
    if (line.indent < indent) break;
    if (line.indent > indent) throw yamlError(line.no, 'bad indentation in mapping');
    if (line.text.startsWith('- ')) break;
    const m = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:]+?):(?:\s+(.*))?$/.exec(line.text);
    if (!m) throw yamlError(line.no, `expected "key: value", got "${line.text}"`);
    const key = unquote(m[1].trim());
    const rest = (m[2] ?? '').trim();
    const rawValue = raw || state.rawKeys.has(key);
    state.pos++;
    setKey(out, key, rest ? parseScalar(rest, line.no, rawValue, state.rawKeys) : parseNested(state, indent, rawValue), line.no);
  }
  return out;
}

/** `key:` 后面换行：更深缩进或同级 `- ` 列表是它的值，否则为 null。 */
function parseNested(state, indent, raw) {
  const next = state.lines[state.pos];
  if (next && (next.indent > indent || (next.indent === indent && next.text.startsWith('- ')))) return parseBlock(state, next.indent, raw);
  return null;
}

function unquote(s) {
  if (s.startsWith('"') && s.endsWith('"')) return JSON.parse(s);
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

/* ------------------------------------------------------------------ *
 * 标量：YAML 1.2 core schema
 * ------------------------------------------------------------------ */

const CORE_SCHEMA = [
  [/^(?:null|Null|NULL|~)?$/, () => null],
  [/^(?:true|True|TRUE)$/, () => true],
  [/^(?:false|False|FALSE)$/, () => false],
  [/^[-+]?[0-9]+$/, (s) => Number(s)],
  [/^0o[0-7]+$/, (s) => parseInt(s.slice(2), 8)],
  [/^0x[0-9a-fA-F]+$/, (s) => parseInt(s.slice(2), 16)],
  [/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/, (s) => Number(s)],
  [/^[-+]?\.(?:inf|Inf|INF)$/, (s) => (s.startsWith('-') ? -Infinity : Infinity)],
  [/^\.(?:nan|NaN|NAN)$/, () => NaN],
];

/** @param {string} s */
function parseScalar(s, no, raw, rawKeys) {
  if (s.startsWith('{') || s.startsWith('[')) {
    const p = { s, i: 0, no, rawKeys };
    const v = parseFlow(p, raw);
    skipWs(p);
    if (p.i < s.length) throw yamlError(no, `trailing characters in flow value "${s}"`);
    return v;
  }
  return plain(s, raw);
}

function plain(s, raw) {
  s = s.trim();
  if (s.startsWith('"') || s.startsWith("'")) return unquote(s);
  if (raw) return s === '' ? null : s;
  const hit = CORE_SCHEMA.find(([re]) => re.test(s));
  return hit ? hit[1](s) : s;
}

/* ------------------------------------------------------------------ *
 * 流式 {a: 1} / [1, 2]
 * ------------------------------------------------------------------ */

function skipWs(p) { while (p.i < p.s.length && /\s/.test(p.s[p.i])) p.i++; }

function parseFlow(p, raw) {
  skipWs(p);
  const c = p.s[p.i];
  if (c === '{') return parseFlowMap(p, raw);
  if (c === '[') return parseFlowSeq(p, raw);
  return readToken(p, ',}]', raw, true);
}

function parseFlowMap(p, raw) {
  p.i++; const out = {};
  for (;;) {
    skipWs(p);
    if (p.s[p.i] === '}') { p.i++; return out; }
    const key = String(readToken(p, ':', true, false));
    if (p.s[p.i] !== ':') throw yamlError(p.no, 'expected ":" in flow mapping');
    p.i++;
    setKey(out, key, parseFlow(p, raw || p.rawKeys.has(key)), p.no);
    skipWs(p);
    if (p.s[p.i] === ',') { p.i++; continue; }
    if (p.s[p.i] === '}') { p.i++; return out; }
    throw yamlError(p.no, 'expected "," or "}" in flow mapping');
  }
}

function parseFlowSeq(p, raw) {
  p.i++; const out = [];
  for (;;) {
    skipWs(p);
    if (p.s[p.i] === ']') { p.i++; return out; }
    out.push(parseFlow(p, raw));
    skipWs(p);
    if (p.s[p.i] === ',') { p.i++; continue; }
    if (p.s[p.i] === ']') { p.i++; return out; }
    throw yamlError(p.no, 'expected "," or "]" in flow sequence');
  }
}

function readToken(p, stops, raw, asValue) {
  skipWs(p);
  if (p.s[p.i] === '"' || p.s[p.i] === "'") {
    const end = quotedEnd(p.s, p.i);
    if (end < 0) throw yamlError(p.no, 'unterminated quoted string');
    const quoted = p.s.slice(p.i, end + 1);
    p.i = end + 1; skipWs(p);
    return unquote(quoted);
  }
  let j = p.i;
  while (j < p.s.length && !stops.includes(p.s[j])) j++;
  const text = p.s.slice(p.i, j).trim();
  p.i = j;
  return asValue ? plain(text, raw) : text;
}
