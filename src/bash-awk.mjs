// The files an awk program writes.


// What an awk program writes and runs, read as awk reads it: { file, expr } for each `print`/`printf ... > f` or
// `>> f`, and { run, expr } for each command it hands to sh (`print ... | "cmd"`, `|&`, `"cmd" | getline`,
// system("cmd")). file and run are the text when the expression is string literals only ("o" "7" is o7, as awk joins
// them), null when it is known only when the program runs (a variable, $2, a function call); expr is the expression as
// written. A > or | is a redirect only in a print or printf statement and outside ( ): `print (a > b)`, `$1 > 5 {print}`
// and `if (n > 3)` compare. Strings, regexes (`/a>b/`, where an operand cannot stand before the /) and # comments
// are skipped. Its own reader: scanText reads shell quotes, and code.mjs's tokens read JS and Python, whose / and #
// are not awk's. Until 2026-11-14 an awk program was not read at all: `awk '{print > "out"}' f` wrote out and
// readfirst named nothing.
export function awkOutputs(prog) {
  const out = [];
  const n = prog.length;
  // The end of the string literal opening at i (the index after its closing quote).
  const strEnd = (i) => { let j = i + 1; while (j < n && prog[j] !== '"' && prog[j] !== '\n') j += prog[j] === '\\' ? 2 : 1; return Math.min(j + 1, n); };
  const regexEnd = (i) => {
    let j = i + 1;
    let inClass = false;
    while (j < n && prog[j] !== '\n') {
      if (prog[j] === '\\') { j += 2; continue; }
      if (inClass) { if (prog[j] === ']') inClass = false; } else if (prog[j] === '[') { inClass = true; if (prog[j + 1] === ']') j++; } else if (prog[j] === '/') return j + 1;
      j++;
    }
    return j;
  };
  const unescape = (s) => s.replace(/\\(.)/gu, (m, c) => ({ n: '\n', t: '\t', '"': '"', '\\': '\\', '/': '/' })[c] ?? m);
  // The text of an expression made only of string literals and blanks, in ( ) or not (`> ("o" "4")`), or null.
  const literal = (expr) => {
    let t = expr.trim();
    while (t.startsWith('(') && t.endsWith(')')) t = t.slice(1, -1).trim();
    if (!t.startsWith('"')) return null;
    let s = '';
    for (let i = 0; i < t.length;) {
      if (/\s/u.test(t[i])) { i++; continue; }
      if (t[i] !== '"') return null;
      let e = i + 1;
      while (e < t.length && t[e] !== '"') e += t[e] === '\\' ? 2 : 1;
      if (e >= t.length) return null;
      s += unescape(t.slice(i + 1, e));
      i = e + 1;
    }
    return s;
  };
  // Whether a / at i starts a regex: no operand (a name, a number, $x, a closing ) or ], a string) ends right before it.
  const regexAt = (i) => {
    let j = i - 1;
    while (j >= 0 && (prog[j] === ' ' || prog[j] === '\t')) j--;
    if (j < 0) return true;
    if (/[)\]"]/u.test(prog[j])) return false;
    if (/\w/u.test(prog[j])) {
      let k = j;
      while (k >= 0 && /\w/u.test(prog[k])) k--;
      return /^(?:print|printf|return|in|getline)$/u.test(prog.slice(k + 1, j + 1));
    }
    return true;
  };
  // Where a statement's expression ends: a ; } newline or # outside ( ) and [ ], or a ) or ] that closes what it
  // stands in.
  const scanTo = (i) => {
    let depth = 0;
    for (let j = i; j < n; j++) {
      const c = prog[j];
      if (c === '"') { j = strEnd(j) - 1; continue; }
      if (c === '/' && regexAt(j)) { j = regexEnd(j) - 1; continue; }
      if (c === '\\' && prog[j + 1] === '\n') { j++; continue; }
      if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') { if (depth === 0) return j; depth--; } else if (depth === 0 && (c === ';' || c === '}' || c === '\n' || c === '#')) return j;
    }
    return n;
  };
  const word = (i) => { let j = i; while (j < n && /\w/u.test(prog[j])) j++; return prog.slice(i, j); };
  for (let i = 0; i < n; i++) {
    const c = prog[i];
    if (c === '"') { i = strEnd(i) - 1; continue; }
    if (c === '#') { while (i < n && prog[i] !== '\n') i++; continue; }
    if (c === '/' && regexAt(i)) { i = regexEnd(i) - 1; continue; }
    if (!/\w/u.test(c) || (i > 0 && /[\w$]/u.test(prog[i - 1]))) continue;
    const w = word(i);
    if (w === 'print' || w === 'printf') {
      const end = scanTo(i + w.length);
      // The first > or | at the statement's own level is its redirect.
      let depth = 0;
      for (let j = i + w.length; j < end; j++) {
        const d = prog[j];
        if (d === '"') { j = strEnd(j) - 1; continue; }
        if (d === '/' && regexAt(j)) { j = regexEnd(j) - 1; continue; }
        if (d === '(' || d === '[') depth++;
        else if (d === ')' || d === ']') depth--;
        else if (depth === 0 && d === '>') {
          const from = prog[j + 1] === '>' ? j + 2 : j + 1;
          const expr = prog.slice(from, scanTo(from)).trim();
          out.push({ file: literal(expr), expr });
          break;
        } else if (depth === 0 && d === '|' && prog[j + 1] !== '|' && prog[j - 1] !== '|') {
          const from = prog[j + 1] === '&' ? j + 2 : j + 1;
          const expr = prog.slice(from, scanTo(from)).trim();
          out.push({ run: literal(expr), expr });
          break;
        }
      }
      i = end - 1;
      continue;
    }
    if (w === 'system') {
      let j = i + w.length;
      while (j < n && /\s/u.test(prog[j])) j++;
      if (prog[j] === '(') {
        const expr = prog.slice(j + 1, scanTo(j + 1)).trim();
        out.push({ run: literal(expr), expr });
      }
    } else if (w === 'getline') {
      // `cmd | getline`: what stands before the | at this level, back to the start of the expression.
      let j = i - 1;
      while (j >= 0 && /\s/u.test(prog[j])) j--;
      if (prog[j] === '&' && prog[j - 1] === '|') j--;
      if (prog[j] === '|' && prog[j - 1] !== '|') {
        let k = j - 1;
        let depth = 0;
        for (; k >= 0; k--) {
          const d = prog[k];
          if (d === ')' || d === ']') depth++;
          else if (d === '(' || d === '[') { if (depth === 0) break; depth--; } else if (depth === 0 && /[;{}\n,!&|]/u.test(d)) break;
          else if (depth === 0 && d === '=' && !/[=!<>]/u.test(prog[k - 1] ?? '') && prog[k + 1] !== '=') break;
        }
        const expr = prog.slice(k + 1, j).trim();
        out.push({ run: literal(expr), expr });
      }
    }
    i += w.length - 1;
  }
  return out;
}
