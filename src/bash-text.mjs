// A command's text made readable: its words, bodies lifted out and put back, comments dropped, segments and operators.
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';


// A word as the shell hands it to the command: quotes taken off, backslash escapes undone (`a\&b.js` is a&b.js; the
// backslash was kept until 2026-11-13) and $NAME / ${NAME} replaced by the value the command itself gave the variable
// (`vars`: name -> { value, exported }, or { value: null, why } when it set it to something not known here). What
// cannot be known before the command runs (a variable from outside it, a $( ) or `...`, ${NAME:-x}, $1) is kept in the
// text between two \0 characters and listed in `unknown` with why, so a path holding it is never named as a file.
export const HOLE = '\0';

// Words of one command segment, quotes kept together; good enough for the shapes above, not a shell parser.
// A command's words without its redirects: `< x`, `2>/dev/null`, `>&2` and the word after a bare operator. The
// targets of > and >> are taken from the segment itself; the rest are not files this command's arguments name.
// The redirect operators as the shell reads them: each is a token of its own wherever it stands, glued to a word or not
// (`echo hi>f` is echo, hi, >, f; `x=1>f` and `a->b` write too), and the digits of a word made only of digits right
// before one are its file descriptor (`2>f`). words() splits them off, redirects() finds them in the segment and
// withoutRedirects() drops them with their target, all from this one list: until 2026-11-13 redirects() took a > only
// after a space or a digit, so `echo hi>file`, `ls>out` and `cat a>b` wrote nothing readfirst could see.
export const OPERATOR = String.raw`&>>|&>|<<<|<<-|<<|<>|<&|<|>>|>\||>&|>`;

// A word runs on through quotes, a $( ) (one level of parentheses inside it) and backticks: `sed -i ... $(grep -rl x src
// docs)` was split inside the $( ), and its src and `docs)` were named as the files sed writes (2026-11-10). Such a word
// holds a $ or a backtick, so add() leaves it out: what it expands to is not known here.
// A backslash keeps the next character in the word: `my\ file.txt` is one word (it was two until 2026-11-13).
// A $( ), backtick or "..." the segment ends inside (the command was split at a | ; or && inside it:
// `S=$(echo b | tr b c)`) runs to the segment's end as one word, so `S=$(echo b` is still read as an assignment, of a
// value not known; until 2026-11-13 it was not, and S kept its old value.
// A redirect operator is a word of its own (OPERATOR), with the digits before it when they make a word alone (`2>`).
// Read by the bracket table (2026-11-14; a regex went one ( deep, so `$(( (1+2)*3 ))` was cut into words): a quote,
// $( ), backtick or arithmetic is passed whole to where it closes; one that never closes runs to the end ("...,
// $( and a backtick) or, a ', is no part of any word. ( and ) are letters of the word, as before (`(cd`, `f.txt)`).
const OPERATOR_WORD = new RegExp(String.raw`\d*(?:${OPERATOR})`, 'uy');
export function words(segment) {
  const out = [];
  const n = segment.length;
  for (let i = 0; i < n;) {
    if (/\s/u.test(segment[i])) { i++; continue; }
    OPERATOR_WORD.lastIndex = i;
    const op = OPERATOR_WORD.exec(segment);
    if (op) { out.push(op[0]); i += op[0].length; continue; }
    if (segment[i] === "'" && closeOf(segment, i) < 0) { i++; continue; }
    let j = i;
    while (j < n) {
      const c = segment[j];
      if (/\s/u.test(c) || c === '<' || c === '>' || (c === '&' && segment[j + 1] === '>')) break;
      if (c === '\\') { if (j + 1 >= n) break; j += 2; continue; }
      if (c === "'" || c === '"' || c === '`' || (c === '$' && (segment[j + 1] === '(' || segment[j + 1] === '['))) {
        const e = closeOf(segment, j);
        if (e > j) { j = e; continue; }
        if (c === "'") break;
        if (c !== '$' || segment[j + 1] === '(') { j = n; break; } // "..., $( or a backtick that never closes
      }
      j++;
    }
    if (j > i) out.push(segment.slice(i, j)); else i++;
    i = Math.max(j, i);
  }
  return out;
}
// Where `cd target` moves from `from`: null when that cannot be known (a variable: `cd $D`, `cd "$(dirname x)"`), and
// relative paths after it are then not named at all rather than named under the wrong folder (2026-11-08: `cd $D`
// made the hook show `$D/a.test.js`).
// The folder after a cd-like word: pushd works as cd; `cd -`, a bare `cd`, `popd` and `pushd` with no folder leave
// it unknown (null), so relative paths after them are not named rather than named in the wrong folder.
export const CD = /^(?:cd|pushd|popd)$/u;
export const stepTo = (from, cmd, arg) => (cmd === 'popd' || !arg || arg === '-' || arg.startsWith('+') || arg.startsWith('-') ? null : moveTo(from, arg));
// target: the word as shellWord gives it; one holding something not known (between \0s) goes nowhere known.
const moveTo = (from, t) => {
  if (t.includes(HOLE)) return null;
  if (t === '~' || t.startsWith('~/')) return join(homedir(), t.slice(1));
  if (isAbsolute(t)) return t;
  return from == null ? null : resolve(from, t);
};

// The bracket table of some shell text (2026-11-14): one pass over its characters, with a stack and no recursion, that
// finds where each quote, $( ), backtick, (( )), $(( )), $[ ], ( ) and <( ) / >( ) opens and closes, by the shell's
// quoting rules (quotes open again inside $( ), a ' is a plain character inside "...", nothing opens inside '...').
// Every reader asks this one table: blank, closeOf, arithEnd, words and lift. Until then each read the brackets its own
// way (a regex that went one ( deep in words, a closeOf that called itself once per level and ran out of stack on
// `"$( ` 4,000 times, an arithEnd and a blank that scanned again from each opener, quadratic on unclosed chains), and
// the command was split at a ; | or && inside a $( ), so `(echo $(cd /a; pwd) > f)` and `cp $(cat l; echo x) dest`
// lost their writes.
// end: the index past an opener's closer; -1 when it never closes; -2 for a (( or $(( that is a ( or $( holding a
// subshell (bash reads (( as arithmetic only when the ) that closes its inner ( is followed at once by the outer ),
// so `$((echo 1) > b)` writes b), whose end is in subEnd.
// spans: each construct with its kind, where it opens and closes, and the length of its opener and closer.
// A quote, ( or (( that never closes is a plain character, as before; a $( ), backtick or <( ) that never closes is a
// command bash cannot parse, and its text is hidden (spans, unclosed).
// doc: the text is the body of a here-document whose tag is not quoted. There, as inside "...", only backslashes, $( ),
// backticks and arithmetic are the shell's; a quote is a plain character and nothing closes the body.
function scanText(s, doc = false) {
  const end = new Map();
  const subEnd = new Map();
  const spans = [];
  const stack = [];
  const push = (kind, from, ctx, open, extra = {}) => stack.push({ kind, from, ctx, open, ...extra });
  // The (( inside a $(( is an opener too, for a reader that asks there (hereDocs steps past a $(( that never closes
  // one character at a time: each ask scanned the rest of the text again, quadratic, 2026-11-14): it ends where the
  // $(( does. A (( or $(( that holds a subshell (`sub`) answers -2 there, and its end in subEnd.
  const closeTop = (to, close) => {
    const f = stack.pop();
    (f.sub ? subEnd : end).set(f.from, to);
    if (f.sub) end.set(f.from, -2);
    if (f.twice) { (f.sub ? subEnd : end).set(f.from + 1, to); if (f.sub) end.set(f.from + 1, -2); }
    spans.push({ from: f.from, to, kind: f.kind, open: f.open, close });
  };
  // A ' that no ' follows never closes: it is a plain character, as the readers take it (until 2026-11-14 the rest of
  // the text was read as quoted, so a reader that went on past it asked about openers the table did not hold).
  const lastQuote = s.lastIndexOf("'");
  // Whether the (( at j (the first of its two brackets) is arithmetic: bash reads it so only when the ) that closes its
  // second ( is followed at once by another ) (`$((echo 1) > b)` is a $( holding a subshell, and writes b). Decided
  // where it opens, from where each ( closes (`pairs`), so what stands in its first ( ) is read as commands from the
  // start: it was read as arithmetic until the ) and then taken back, and a <( ) or (( )) in it had no place in the
  // table (`$((cd a; ((n>1))) && echo hi)` wrote a file 1, 2026-11-14). One that never closes is arithmetic, as before.
  const closes = pairs(s, lastQuote, doc);
  const arith = (j) => { const k = closes[j + 1]; return k < 0 || s[k + 1] === ')'; };
  for (let j = 0; j < s.length; j++) {
    const f = stack.at(-1);
    const ctx = f ? f.ctx : doc ? 'doc' : 'code';
    const c = s[j];
    if (ctx === 'sq') { if (c === "'") closeTop(j + 1, 1); continue; }
    if (c === '\\') { j++; continue; }
    if (ctx === 'bt') { if (c === '`') closeTop(j + 1, 1); continue; }
    if (c === '`') { push('`', j, 'bt', 1); continue; }
    if (c === '$' && s[j + 1] === '(') {
      if (s[j + 2] === '(' && arith(j + 1)) { push('$((', j, 'arith', 3, { depth: 2, twice: true }); j += 2; continue; }
      // A $( holding a subshell: the ( after it is read as any ( is.
      push('$(', j, 'code', 2, s[j + 2] === '(' ? { sub: true, twice: true } : {});
      j++;
      continue;
    }
    if (c === '$' && s[j + 1] === '[') { push('$[', j, 'arith', 2, { depth: 1, square: true }); j++; continue; }
    if (ctx === 'dq' || ctx === 'doc') { if (c === '"' && ctx === 'dq') closeTop(j + 1, 1); continue; }
    if (c === "'") { if (j < lastQuote) push("'", j, 'sq', 1); else end.set(j, -1); continue; }
    if (c === '"') { push('"', j, 'dq', 1); continue; }
    if (ctx === 'arith') {
      if (f.square) { if (c === '[') f.depth++; else if (c === ']' && --f.depth === 0) closeTop(j + 1, 1); continue; }
      if (c === '(') f.depth++;
      else if (c === ')' && --f.depth === 1) { closeTop(j + 2, 2); j++; }
      continue;
    }
    if ((c === '<' || c === '>') && s[j + 1] === '(') { push('<(', j, 'code', 2); j++; continue; }
    if (c === '(') {
      if (s[j + 1] !== '(') push('(', j, 'code', 1);
      else if (arith(j)) { push('((', j, 'arith', 2, { depth: 2 }); j++; } else push('(', j, 'code', 1, { sub: true });
      continue;
    }
    if (c === ')' && f) closeTop(j + 1, 1);
  }
  for (const f of stack) {
    for (const at of f.twice ? [f.from, f.from + 1] : [f.from]) { if (f.sub) { end.set(at, -2); subEnd.set(at, -1); } else end.set(at, -1); }
    if (LIFTED.has(f.kind)) spans.push({ from: f.from, to: s.length, kind: f.kind, open: f.open, close: 0, unclosed: true });
  }
  spans.sort((a, b) => a.from - b.from);
  return { end, subEnd, spans };
}
// Where each ( closes in some shell text: closes[i] is the index of the ) that closes the ( at i, or -1. Quotes,
// backticks, $( and $[ ] are read as scanText reads them (a ( or ) in quotes, backticks or $[ ] is none), and every
// other ( and ) pairs, wherever it stands: a ( in arithmetic and a ( of commands close at the same ), so this can be
// known before what a (( is has been decided. lastQuote: the last ' in the text (a ' after it never closes).
function pairs(s, lastQuote, doc = false) {
  const closes = new Int32Array(s.length).fill(-1);
  const stack = []; // a ( (its index), or the kind of quote: "'", '"', '`', '[' for $[ ] (with its depth)
  for (let j = 0; j < s.length; j++) {
    const f = stack.at(-1);
    const c = s[j];
    if (f === "'") { if (c === "'") stack.pop(); continue; }
    if (c === '\\') { j++; continue; }
    if (f === '`') { if (c === '`') stack.pop(); continue; }
    if (c === '`') { stack.push('`'); continue; }
    if (c === '$' && s[j + 1] === '(') { stack.push(j + 1); j++; continue; }
    if (c === '$' && s[j + 1] === '[') { stack.push({ depth: 1 }); j++; continue; }
    if (f === '"') { if (c === '"') stack.pop(); continue; }
    if (doc && f === undefined) continue; // a here-document's body: as inside "...", and nothing closes it
    if (c === "'") { if (j < lastQuote) stack.push("'"); continue; }
    if (c === '"') { stack.push('"'); continue; }
    if (typeof f === 'object') { if (c === '[') f.depth++; else if (c === ']' && --f.depth === 0) stack.pop(); continue; }
    if (c === '(') stack.push(j);
    else if (c === ')' && typeof f === 'number') closes[stack.pop()] = j;
  }
  return closes;
}
// The $( ) and backticks of a here-document's body whose tag is not quoted, as written, the outermost of each (one
// inside another is read with it). A <( ) there is plain text, as bash leaves it.
export function docSubstitutions(body) {
  const out = [];
  let past = 0;
  for (const x of scanText(body, true).spans) {
    if (x.unclosed || x.from < past || (x.kind !== '$(' && x.kind !== '`')) continue;
    out.push(body.slice(x.from, x.to));
    past = x.to;
  }
  return out;
}
// The command substitutions, whose text is commands run by a subshell of their own: $( ), backticks, <( ) and >( ).
const LIFTED = new Set(['$(', '`', '<(']);
// Constructs whose own text is not commands: quotes and arithmetic (a $( ) in them still holds commands).
const NOT_CODE = new Set(["'", '"', '$((', '((', '$[']);
// The table of the last texts asked about: the readers ask about one segment again and again.
let tables = new Map();
function table(s) {
  let t = tables.get(s);
  if (!t) {
    if (tables.size > 256) tables = new Map();
    t = scanText(s);
    tables.set(s, t);
  }
  return t;
}
// Where the arithmetic that opens at i ends: $(( )), $[ ] or a (( )) command (the index past its last bracket), -1 when
// it never closes, -2 when it is a $( or ( holding a subshell. Its > and | compare and compute, and were read as a
// redirect or a pipe (`echo $((1 > 0))` wrote a file 0, `$[1>0]` a file `0]`, until 2026-11-13).
// An i the table holds no opener at (inside quotes or arithmetic, or no opener at all) is -1, for both: until
// 2026-11-14 the text from i was scanned again on its own, so a reader asking at each character took time by the
// square of the length.
export function arithEnd(s, i) {
  return table(s).end.get(i) ?? -1;
}
// Where the quoted text, $( ), backtick or arithmetic that opens at i ends (the index past its last character), or -1
// when it never closes.
export function closeOf(s, i) {
  const t = table(s);
  const e = t.end.get(i);
  return e === -2 ? t.subEnd.get(i) : e ?? -1;
}

// Quoted text and arithmetic blanked to spaces, same length, so positions found in it hold in the original. A $( ) in
// "..." or in arithmetic stays visible: it holds commands, and its own quotes are blanked in turn. A regex took
// `"$(python3 -c "` for one quoted string and the code after it for commands, so `i>=0` was a write to the file `=0`
// (2026-11-09). A quote that never closes is read as a plain character, as before; a $( ) that never closes is hidden.
// One sweep over the table's spans: the innermost span around a character decides.
export function blank(s) {
  const { spans } = table(s);
  if (!spans.length) return s;
  const out = s.split('');
  const open = [];
  let k = 0;
  let dead = 0; // inside an unclosed $( ), backtick or <( )
  for (let p = 0; p < s.length; p++) {
    while (open.length && open.at(-1).to <= p) { if (open.pop().unclosed) dead--; }
    while (k < spans.length && spans[k].from === p) { open.push(spans[k]); if (spans[k].unclosed) dead++; k++; }
    if (!open.length) continue;
    const top = open.at(-1);
    const inside = p >= top.from + top.open && p < top.to - top.close;
    let shown;
    if (dead) shown = false;
    // A (( )) command keeps its (( and )) where a reader looks for them (parens, writesIn); what is inside is hidden.
    else if (NOT_CODE.has(top.kind) && (inside || top.kind !== '((')) shown = false;
    else if (inside) shown = true; // the commands inside it
    else { const parent = open.at(-2); shown = !parent || !NOT_CODE.has(parent.kind); } // its brackets: as where it stands
    if (!shown) out[p] = ' ';
  }
  return out.join('');
}

// Command substitutions taken out of some shell text (2026-11-14): each $( ), backtick, <( ) and >( ) that closes is
// replaced by a placeholder that keeps its place, `$(@N)`, `` `@N` ``, or `/dev/fd/@N` for <( ) and >( ) (@: PLACE)
// (a file name the shell makes, never one in a repository), and its text, with its own substitutions taken out the same
// way, is kept as body N. The command around it is then split, and its words read, with nothing inside a substitution
// to mislead them; each body is read on its own as the commands of a subshell (shellWrites). One sweep, no recursion:
// each character goes to one text.
// BODIES: N -> { text: the body with its substitutions taken out, root, from, to: where it stands in the text given,
// at, past: where the whole substitution, its brackets too, stands }. Kept while a shellWrites, bashReads or
// commandWords runs (`liftDepth`), and dropped with the tables when the outermost one returns (`liftDone`).
// A private-use character the text does not hold (U+E000 to U+F8FF), or null when it holds every one of them. A command
// can hold any character, so a fixed mark read what the user wrote as its own: \x01 and a number in a redirect, a cd or
// a value (`echo hi > \x010`) was read as body 0, and shellWrites threw when there was none (review of #206, 2026-11-14).
const freeMark = (text) => {
  const used = new Set(text.match(/[\uE000-\uF8FF]/gu) ?? []);
  for (let c = 0xe000; c <= 0xf8ff; c++) if (!used.has(String.fromCharCode(c))) return String.fromCharCode(c);
  return null;
};
// The mark of a placeholder (PLACE, and PLACED: it and its number), chosen when the outermost reader starts
// (`liftBegin`) from the command it reads: the texts read inside it (bodies, `bash -c` strings, here-documents) are
// parts of that command.
export let PLACE = '\uE000';
let PLACED = new RegExp(`${PLACE}(\\d+)`, 'gu');
// Where a here-document opens, in the text writesOf walks once for their states: another character the text does not
// hold (not PLACE), followed by the document's number (not a blank: segmentsAndOps trims blanks). null when none is
// free: then each here-document is read on its own walk.
export const docMark = (text) => freeMark(text + PLACE);
export const BODIES = new Map();
let nextBody = 0;
let liftDepth = 0;
// A reader starts: false when the outermost holds every private-use character, and no mark is free (it reads nothing
// then, and says why). Each call is ended by liftDone, whatever it returns.
export const liftBegin = (text) => {
  if (liftDepth++ > 0) return true;
  const mark = freeMark(String(text ?? ''));
  if (!mark) return false;
  if (mark !== PLACE) { PLACE = mark; PLACED = new RegExp(`${PLACE}(\\d+)`, 'gu'); }
  return true;
};
export const NO_MARK = 'it holds every private-use character (U+E000 to U+F8FF), and readfirst marks the places of its substitutions with one the command does not hold';
export function lift(s) {
  const { spans } = table(s);
  if (!spans.some((x) => LIFTED.has(x.kind) && !x.unclosed)) return s;
  const parts = [[]];
  const open = []; // every span around p
  const bodies = []; // the lifted ones among them, innermost last
  let k = 0;
  let dead = 0; // inside a $( ) that never closes: nothing in it is taken out
  const leave = () => {
    const o = open.pop();
    if (o.unclosed) dead--;
    if (o.id !== undefined) { bodies.pop(); BODIES.get(o.id).text = parts.pop().join(''); }
  };
  for (let p = 0; p < s.length; p++) {
    while (open.length && open.at(-1).to <= p) leave();
    while (k < spans.length && spans[k].from === p) {
      const x = spans[k++];
      if (x.unclosed) dead++;
      // One already taken out (a body read again, eachCommand lifts every text it walks) stays as it is.
      const placed = s[x.from + x.open] === PLACE;
      if (!LIFTED.has(x.kind) || x.unclosed || dead || placed) { open.push({ to: x.to, unclosed: x.unclosed }); continue; }
      const id = nextBody++;
      BODIES.set(id, { text: '', root: s, from: x.from + x.open, to: x.to - x.close, at: x.from, past: x.to });
      parts.at(-1).push(x.kind === '$(' ? `$(${PLACE}${id})` : x.kind === '`' ? `\`${PLACE}${id}\`` : `/dev/fd/${PLACE}${id}`);
      parts.push([]);
      const o = { to: x.to, id, inFrom: x.from + x.open, inTo: x.to - x.close };
      open.push(o);
      bodies.push(o);
    }
    const top = bodies.at(-1);
    if (top && (p < top.inFrom || p >= top.inTo)) continue; // its own brackets: in the placeholder
    parts.at(-1).push(s[p]);
  }
  while (open.length) leave();
  return parts[0].join('');
}
// A text with its placeholders put back: what the shell text said there (for a word not known, as the hook names it).
// A root may itself hold placeholders (a `bash -c` string taken from a command already lifted): put back again until
// none is left that BODIES knows. `/dev/fd/@N` is put back whole, with its <( or >( and ): it was put back as
// `/dev/fd/` and the body (`tee >(cat > f)` named the word `tee /dev/fd/cat > f`, 2026-11-14).
export const unlift = (t) => {
  for (let before = null; t.includes(PLACE) && t !== before;) {
    before = t;
    t = t.replace(new RegExp(`(/dev/fd/)?${PLACE}(\\d+)`, 'gu'), (m, fd, n) => { const b = BODIES.get(Number(n)); return !b ? m : fd ? b.root.slice(b.at, b.past) : b.root.slice(b.from, b.to); });
  }
  return t;
};
// The text with a space inside each (( the table reads as a ( holding a subshell (not the (( of a $((, which lift
// has taken out with its body or which never closes).
export function spaced(s) {
  const at = [];
  for (const [i, e] of table(s).end) if (e === -2 && s[i - 1] !== '$' && s.startsWith('((', i)) at.push(i);
  if (!at.length) return s;
  at.sort((x, y) => x - y);
  let out = '';
  let from = 0;
  for (const i of at) { out += `${s.slice(from, i + 1)} `; from = i + 1; }
  return out + s.slice(from);
}
export const liftDone = () => { if (--liftDepth === 0) { BODIES.clear(); nextBody = 0; tables = new Map(); } };
// The bodies a text holds: their numbers, in order.
export const bodiesIn = (t) => (t.includes(PLACE) ? [...t.matchAll(PLACED)].map((m) => Number(m[1])) : []);
// Command segments split at && || ; | and newlines outside quotes: node -e "a; fs.writeFileSync(...)" is one segment
// (split inside the quotes, the write call never reached its -e argument, 2026-11-08).
// An unquoted `#` at the start of a word begins a comment to the end of the line: `cp a b # c d` copies to b.
export function withoutComments(text) {
  const b = blank(text);
  let out = '';
  let at = 0;
  // A # starts a comment where a word starts: after a blank, the line start, or ; & | < > (`|# c`, `&# c`); not after
  // a ), which may close a $( ) the word goes on after (`$(x)#y`). The character before it is read in the text itself:
  // in the blanked text a quote just closed is a space, so `'[1]'#x` and `echo 'a'#b > f` lost the rest of the word and
  // the redirect (2026-11-14; bash reads `[1]#x`). A blank escaped by a backslash is part of the word (`echo a\ #b > f`
  // writes f), as is one after an odd count of backslashes.
  for (const m of b.matchAll(/(?<=^|[ \t;&|<>])#[^\n]*/gmu)) {
    const before = text[m.index - 1];
    if (m.index > 0 && !/[\s;&|<>]/u.test(before)) continue;
    if (m.index > 0 && /\s/u.test(before)) { let k = m.index - 2; while (k >= 0 && text[k] === '\\') k--; if ((m.index - 2 - k) % 2) continue; }
    out += text.slice(at, m.index);
    at = m.index + m[0].length;
  }
  return out + text.slice(at);
}
// How a command segment opens and closes subshells, given how many are open before it: `lead` ( at its start, `body`
// the segment up to the first ) that closes one opened earlier, `closes` how many it closes, `tail` what follows the
// last of them (a redirect of the subshell's output), `opened` the ( left open at its end (`x=$(cd d` continues in the
// next segment). A ) with nothing open is not counted (a case pattern `a)`), and a pair that opens and closes inside
// the segment ($( ), (( ))) changes nothing.
export function parens(segment, open) {
  const b = blank(segment);
  // The ( of a subshell opens after the words that open a loop's or an if's body too: `do (cd h && ...)`, after the
  // words that open its condition (`if (cd /a; ...); then`: its cd was taken past the `)`, and after `until` or `elif`
  // the `)` stuck to the folder, `/a)/g`), and after `time` (`time (cd /a; ...)` lost its cd inside it), until 2026-11-13.
  // Those words may stand inside such a ( too: `time (time (cd /a; ...))` opens two (the inner one was taken for a
  // ( that opens and closes inside the segment, so its cd was not followed, until 2026-11-13).
  let i = 0;
  let lead = 0;
  for (;;) {
    // And after the { of a group: `{ ( cd a; echo > g); }` (its cd was taken past the `)`, review of #217).
    i += b.slice(i).match(/^\s*(?:(?:do|then|else|elif|if|while|until|!|\{|time(?:\s+-p)?)\s+)*/u)[0].length;
    // (( )) is arithmetic, not two subshells, after those words too: `if ((x)); then cd /a; fi` was read as two
    // subshells whose ) put back the state from before the if, so the if and its cd were taken as sure (2026-11-13).
    if (b.startsWith('((', i) && arithEnd(segment, i) >= 0) { if (!lead) return { lead: 0, body: segment, closes: 0, tail: '', opened: 0 }; break; }
    if (b[i] !== '(') break;
    lead++;
    i++;
  }
  let depth = open + lead;
  let local = 0;
  let end = -1;
  let tailAt = segment.length;
  let closes = 0;
  for (let k = i; k < b.length; k++) {
    if (b[k] === '(') local++;
    else if (b[k] === ')') {
      if (local > 0) local--;
      else if (depth > 0) { depth--; closes++; if (end < 0) end = k; tailAt = k + 1; }
    }
  }
  return { lead, body: end < 0 ? segment : segment.slice(0, end), closes, tail: end < 0 ? '' : segment.slice(tailAt), opened: local };
}
// Each command of some shell text with the operator after it ('' after the last): `|` and `|&` mean its output goes
// to the next command, not to whoever ran it, and `&` that the command runs in the background.
export const segmentsAndOps = (shell) => {
  const out = [];
  let at = 0;
  // No \s* before the separator: a blanked quote is all spaces and would be taken with it.
  // `>|` is a redirect, not a pipe; `|&` pipes stderr too and is one operator (2026-11-09).
  // A single & ends a command too (`cmd & sed -i x f` once read sed as cmd's arguments, so its write was not seen,
  // 2026-11-13); the & of &&, >&2, 2>&1, &>, <& does not. A character a backslash escapes (outside quotes, which
  // blank takes out) is no operator: `\;`, `\|` and `\&` are words. `find . -exec echo {} \; -exec cp a b \;` was two
  // commands, the second `-exec cp a b`, and `echo a \; cp x y` named y, until 2026-11-14 (only \& was kept, by a
  // lookbehind that also kept the & after an escaped backslash, `\\&`).
  const b = blank(shell).split('');
  for (let i = 0; i < b.length; i++) if (b[i] === '\\') { if (i + 1 < b.length && b[i + 1] !== '\n') b[i + 1] = ' '; i++; }
  for (const m of b.join('').matchAll(/&&|\|\||;|(?<!>)\|&?|(?<![>&<])&(?![&>])|\n/gu)) { out.push({ text: shell.slice(at, m.index).trim(), op: m[0] }); at = m.index + m[0].length; }
  out.push({ text: shell.slice(at).trim(), op: '' });
  return out;
};
export const segments = (shell) => segmentsAndOps(shell).map((s) => s.text);
