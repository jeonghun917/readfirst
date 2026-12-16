// The files code given to an interpreter writes (python -c, node -e), and the temporary ones that do not count.
import { scopes } from './scopes.mjs';
import { PATHISH } from './bash-runners.mjs';
import { HOLE } from './bash-text.mjs';


// A quoted string literal: group 1 the quote, group 2 the text.
export const LIT = String.raw`(['"])((?:\\.|(?!\1)[^\\\n])*)\1`;
// Write calls whose first argument is what they write.
const WRITE_CALLS = [
  /\bopen\(\s*([^,()]+?)\s*,\s*(?:mode\s*=\s*)?['"][wax][^'"]*['"]/gu,
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream)\(\s*([^,()]+?)\s*[,)]/gu,
  /\bPath\(\s*([^()]+?)\s*\)\s*\.(?:write_text|write_bytes|open\(\s*['"][wax])/gu,
  /\b([A-Za-z_]\w*)\.(?:write_text|write_bytes)\(/gu,
  /\bFile\.write\(\s*([^,()]+?)\s*,/gu,
];
export const ARGV = /^(?:sys\.argv|process\.argv)/u;

// What a script writes: the targets of its write calls, as a literal, a variable assigned a literal, a parameter of a
// function called with a literal, a for-loop over literals, or the script's own arguments (sys.argv, process.argv).
// A write whose target none of these names (an f-string, a glob, a path built at run time) falls back to the path-like
// words the script names that exist on disk (`exists`), so a real write is not missed.
// Before 0.26.0 every path-like word in a writing script counted: in readfirst's own sessions 96% of scripts were
// flagged, 4,106 paths for about 500 real targets, among them 0.015, /u.test and test data (2026-11-08).
// `unresolved` (a function) is called when such a write is there, so the caller can give it as not known. With
// `fallback: false` nothing falls back: a whole script file names many paths that exist (a test file names the files
// it reads), and the fallback named README.md and package.json as written by `node test/x.test.mjs` (2026-11-14,
// runScript).
// `inCode` (index -> whether it is code, not a string or a comment) skips a write call whose name stands in a string
// or a comment: a test file holds commands as data (`w("... fs.writeFileSync('a.json', '')")`), and they were read
// as its writes (2026-11-14, runScript).
export function codeTargets(code, { args = [], exists = () => false, glob = () => [], unresolved: onUnresolved = null, fallback = true, inCode = () => true } = {}) {
  const out = new Set();
  // A literal is the target only when it is the whole argument: `open('e' + 'x', 'w')` writes ex and
  // `open('d-%d' % n, 'w')` d-1, not e or d-%d (named with certainty until 2026-11-14).
  const lit = new RegExp(String.raw`^\s*${LIT}\s*$`, 'u');
  const name = (n) => n.replace(/\$/gu, '\\$');
  // The literal must be all the assignment gives: `p = Path('.') / 'x.txt'` named '' (the folder), review of #222.
  const assigned = (n) => [...code.matchAll(new RegExp(String.raw`(?:^|[\s;(,])(?:const |let |var )?${name(n)}\s*=\s*(?:Path\()?${LIT}(?=\s*\)?\s*(?:$|[;#]|\/\/))`, 'gmu'))].map((m) => m[2]);
  const passed = (n) => {
    const got = [];
    for (const m of code.matchAll(new RegExp(String.raw`(?:def|function)\s+(\w+)\s*\(\s*${name(n)}\b`, 'gu'))) for (const c of code.matchAll(new RegExp(String.raw`\b${m[1]}\(\s*${LIT}`, 'gu'))) got.push(c[2]);
    for (const m of code.matchAll(new RegExp(String.raw`for\s+${name(n)}\s+in\s+\[([^\]]*)\]`, 'gu'))) for (const c of m[1].matchAll(new RegExp(LIT, 'gu'))) got.push(c[2]);
    // for p in glob.glob('dir/*.ext') / sorted(glob(...)) / Path('dir').glob('*.ext'): the files it matches now.
    for (const m of code.matchAll(new RegExp(String.raw`for\s+${name(n)}\s+in\s+(?:sorted\()?(?:glob\.)?glob\(\s*${LIT}`, 'gu'))) got.push(...glob(m[2]));
    if (args.length && new RegExp(String.raw`${name(n)}\s*=\s*(?:sys\.argv|process\.argv)`, 'u').test(code)) got.push(...args);
    return got;
  };
  let unresolved = false;
  for (const re of WRITE_CALLS) for (const m of code.matchAll(re)) {
    if (!inCode(m.index)) continue;
    const arg = m[1].trim();
    const l = arg.match(lit);
    if (l) { out.add(l[2]); continue; }
    if (ARGV.test(arg)) { if (args.length) args.forEach((a) => out.add(a)); else unresolved = true; continue; }
    const id = arg.match(/^[A-Za-z_$][\w$]*$/u)?.[0];
    const found = id ? [...assigned(id), ...passed(id)] : [];
    if (found.length) found.forEach((p) => out.add(p)); else unresolved = true;
  }
  // A target holding a part the shell left not known (\0s: `$X`, find's `{}`) is kept, so add() gives it as not known;
  // one holding `${ }` or `{ }` is a template or an f-string, known only when the code runs. Both were dropped with no
  // word until 2026-11-15 (`python3 -c "open('$X','w')"` was silent), and so was a literal holding a plain `$`, which
  // is that text (`open('$E/x', 'w')` in code the shell does not expand).
  const kept = [];
  for (const p of out) {
    if (!p) continue;
    if (p.includes(HOLE)) kept.push(p);
    else if (/\{[^}]*\}/u.test(p)) unresolved = true;
    else kept.push(p);
  }
  if (unresolved) onUnresolved?.();
  if (unresolved && fallback) for (const w of code.match(PATHISH) ?? []) if (exists(w)) kept.push(w);
  return [...new Set(kept)];
}

// A script's text with each write into a temporary folder taken out (its call name made spaces, so neither
// CODE_WRITES nor codeTargets sees it), for runScript: a test file writes into the folders mkdtemp makes, and each
// such write was not known, so the gate refused `node --test test/x.test.mjs` once in 44 of this repository's 75 test
// files (review of #222). Temporary: an expression holding a call that makes or names one (TEMP_SOURCE: mkdtemp,
// mkdtempSync, tmpdir, os.tmpdir, tempfile's mkdtemp, mkstemp, gettempdir, TemporaryDirectory, NamedTemporaryFile, or
// a `mktemp` it runs), or a name the file assigns such an expression once (`const root = mkdtempSync(…)`, `d =
// tempfile.mkdtemp()`, `with tempfile.TemporaryDirectory() as d`). A write is into one when its target is such a name
// or expression, or starts from one through join, resolve, path.join, os.path.join, a template or f-string that opens
// with it, `+`, or Python's `/` (`Path(d) / 'x'`). Every other write stays as it was: one into the repository next to
// one into a temporary folder is still read. inCode: whether an index of the text is code (lex), so a bracket or a
// comma inside a string does not end an argument. Its own scan: code.mjs's closeOf walks tokens, not the text.
const TEMP_SOURCE = /\b(?:mkdtempSync|mkdtemp|mkstemp|gettempdir|TemporaryDirectory|NamedTemporaryFile|tmpdir)\s*\(|\bmktemp\b/u;
const WRITE_NAMES = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|openSync|open|File\.write)\s*\(|\.(?:write_text|write_bytes)\s*\(/gu;
// lang: 'py' or 'js', how scopes (src/scopes.mjs, the table of a file's bindings and what each name refers to) reads
// the text. A name in a write's target is a temporary folder when the binding it refers to there is one: in its
// scope, every binding of the name is an assignment (`const`, `let`, `var`, a plain `=` or `with … as`) of a
// temporary folder, all `const` or only one. Each test's own `const root = mkdtempSync(…)` is one; a `const root =
// repo()` beside it in another test is not, and neither is a name also bound there by `=` to something else, by `+=`,
// as a parameter, or as a loop's or a catch's variable (`p = mkdtempSync(…)` then `p = 'reused.txt'`; `def f(d)`
// beside `d = tempfile.mkdtemp()`): its writes stay not known. Told by the name alone across the file, they went
// silent (review of #222).
export function withoutTempWrites(code, inCode = () => true, lang = 'js') {
  const lines = code.split('\n');
  const lineStarts = [0];
  for (let i = 0; i < code.length; i++) if (code[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (i) => { let lo = 0; let hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= i) lo = mid; else hi = mid - 1; } return lo + 1; };
  const table = TEMP_SOURCE.test(code) ? scopes(lang === 'py' ? 'script.py' : 'script.mjs', code) : null;
  const bindings = table?.bindings ?? [];
  const refAt = new Map();
  for (const r of table?.references ?? []) { const k = `${r.line}\0${r.name}`; if (!refAt.has(k) && r.to?.binding !== undefined) refAt.set(k, r.to.binding); }
  // What a binding gives its name, when it is an assignment of the line's text after `name =` (or `with X as name`).
  const given = (b) => {
    const line = lines[b.line - 1] ?? '';
    const n = b.name.replace(/\$/gu, '\\$');
    if (b.how === 'with') return line.match(new RegExp(String.raw`\bwith\s+(.*)\bas\s+${n}\b`, 'u'))?.[1] ?? null;
    if (!['assign', 'const', 'let', 'var'].includes(b.how)) return null;
    return line.match(new RegExp(String.raw`(?:^|[^\w$.])${n}\s*=(?![=>])\s*(.*)`, 'u'))?.[1] ?? null;
  };
  const LEAD = /^\s*(?:(?:path\.|os\.path\.)?(?:join|resolve)\(\s*|Path\(\s*|\x60\$\{\s*|f?['"]\{\s*|\(\s*)*/u;
  const DIRECT = new RegExp(String.raw`^[^,]*(?:${TEMP_SOURCE.source})`, 'u');
  // Whether an expression on a line is a temporary folder or starts from one; depth: the steps through names left.
  const isTemp = (expr, line, depth) => {
    const rest = expr.replace(LEAD, '');
    if (DIRECT.test(rest)) return true;
    const name = rest.match(/^([A-Za-z_$][\w$]*)(?![\w$]|\s*[.([])/u)?.[1];
    const b = name === undefined ? undefined : refAt.get(`${line}\0${name}`);
    if (b === undefined || depth < 0) return false;
    const group = bindings.filter((x) => x.name === bindings[b].name && x.scope === bindings[b].scope);
    if (!(group.length === 1 || group.every((x) => x.how === 'const'))) return false;
    return group.every((x) => { const g = given(x); return g != null && isTemp(g, x.line, depth - 1); });
  };
  // One step through a name to another (`const event = join(root, …)`), as decided for this change.
  const fromTemp = { test: (target, at) => isTemp(target, lineOf(at), 1) };
  // The arguments of the call whose ( is at i, split at its commas at depth 0, in code.
  const argsOf = (i) => {
    const got = [];
    let depth = 0;
    let from = i + 1;
    for (let j = i + 1; j < code.length; j++) {
      if (!inCode(j)) continue;
      const c = code[j];
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) { if (depth === 0) { got.push(code.slice(from, j)); return got; } depth--; } else if (c === ',' && depth === 0) { got.push(code.slice(from, j)); from = j + 1; }
    }
    got.push(code.slice(from));
    return got;
  };
  // What `.write_text(` is called on: the expression before the dot, back to where it starts.
  const receiver = (dot) => {
    let depth = 0;
    let j = dot - 1;
    for (; j >= 0; j--) {
      // A blank or a line's end at depth 0 ends it, code or not (lex marks blanks ' '): skipping them read the line
      // above into the receiver (review of #222: `(Path('.') / 'x').write_text` after a temporary `(d / 'y')` line).
      if (depth === 0 && /\s/u.test(code[j])) break;
      if (!inCode(j)) continue;
      const c = code[j];
      if (')]'.includes(c)) depth++;
      else if ('(['.includes(c)) { if (depth === 0) break; depth--; } else if (depth === 0 && /[\s=,;:]/u.test(c)) break;
    }
    return code.slice(j + 1, dot);
  };
  const out = code.split('');
  const others = [];
  for (const m of code.matchAll(WRITE_NAMES)) {
    if (!inCode(m.index)) continue;
    const open = m.index + m[0].length - 1;
    const args = m[0].startsWith('.') ? [] : argsOf(open);
    // open writes only with a mode that writes, its second argument or mode=: open(p) and open(p, 'r') read.
    // A mode that is no literal (`open('f', mode)`) may write: such a write is not known, whatever its target.
    let unsure = false;
    if (/^open/u.test(m[0])) {
      const mode = args.find((a) => /^\s*mode\s*=/u.test(a)) ?? (args[1] !== undefined && !/^\s*\w+\s*=/u.test(args[1]) ? args[1] : undefined);
      if (!mode) continue;
      const literal = mode.replace(/^\s*mode\s*=/u, '').match(/^\s*(?:[rbuf]{0,2})?(['"])([^'"]*)\1\s*$/u);
      if (literal && !/[wax+]/u.test(literal[2])) continue;
      unsure = !literal;
    }
    const target = m[0].startsWith('.') ? receiver(m.index) : args[0];
    if (fromTemp.test(target, m.index)) { for (let k = m.index; k < open; k++) out[k] = ' '; } else others.push({ target: target.trim(), unsure });
  }
  return { code: out.join(''), others };
}
