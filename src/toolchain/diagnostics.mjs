/**
 * toolchain/diagnostics：gcc / ld 诊断 → 结构化错误 [{file,line,col,severity,message,fix}]，每条带可执行的修复建议。
 * 编译器无关（iterb 透传的是平台 gcc 的原始输出），供 compile.mjs 生成 BUILD_FAILED 信封。
 */

/** 根据诊断消息给出可执行修复建议。 */
export function fixForDiagnostic(message) {
  let m;
  if ((m = message.match(/^([\w./+-]+\.h(?:pp)?): No such file or directory/))) {
    const lib = m[1].replace(/\.h(pp)?$/, '').replace(/^.*\//, '');
    return `missing header ${m[1]}: declare the library in docs/01-selection.json "libraries" (find it with: iterx parts get <partId> --facts lib; hint: ${lib}), then run: iterx toolchain ensure`;
  }
  if ((m = message.match(/'([^']+)' was not declared in this scope/))) return `declare or #include the definition of '${m[1]}' before use (check spelling and required library header)`;
  if (/expected ';'/.test(message)) return "add the missing ';' at the end of the previous statement";
  if (/expected '\}'/.test(message) || /expected declaration/.test(message)) return 'check for unbalanced braces { } near this line';
  if ((m = message.match(/redefinition of '([^']+)'/))) return `remove the duplicate definition of '${m[1]}'`;
  if (/does not name a type/.test(message)) return 'include the header that defines this type, or fix the type name';
  if (/undefined reference to/.test(message)) return 'link error: the function is declared but never defined; implement it or install the library that provides it';
  if (/text.*will not fit|region .* overflowed|Sketch too big/i.test(message)) return 'program too large for this board: reduce code/strings (use F("...")) or choose a board with more flash';
  if (/invalid conversion/.test(message)) return 'fix the type mismatch (add an explicit cast or change the variable type)';
  return 'fix the source at this location and rerun: iterx build';
}

/**
 * gcc/ld 诊断 → [{file,line,col,severity,message,fix}]。
 * @param {string} text @param {(f:string)=>string} [mapFile] 把临时 sketch 路径映射回项目路径
 */
export function parseCompilerErrors(text, mapFile = (f) => f) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    let m = line.match(/^(.+?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning):\s*(.+)$/);
    if (m) {
      const [, file, ln, col, sev, msg] = m;
      const item = { file: mapFile(file), line: Number(ln), col: col ? Number(col) : null, severity: sev === 'warning' ? 'warning' : 'error', message: msg, fix: fixForDiagnostic(msg) };
      const key = `${item.file}:${item.line}:${item.col}:${msg}`;
      if (!seen.has(key)) { seen.add(key); out.push(item); }
      continue;
    }
    m = line.match(/^(?:.*?:\s*)?(undefined reference to .+|region `[^']+' overflowed.*|Sketch too big.*)$/);
    if (m && !line.includes('note:')) {
      const msg = m[1];
      if (!seen.has(msg)) { seen.add(msg); out.push({ file: null, line: null, col: null, severity: 'error', message: msg, fix: fixForDiagnostic(msg) }); }
    }
  }
  return out;
}
