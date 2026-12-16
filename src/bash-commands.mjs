// The commands of a script in the order they run, with the variables, folders and functions known at each.
import { isAbsolute, resolve } from 'node:path';
import { blank, CD, HOLE, lift, parens, segmentsAndOps, spaced, stepTo, withoutComments, words } from './bash-text.mjs';
import { KEYWORDS, opening, shellWord, unquote, unwrap } from './bash-words.mjs';
import { hereDocs, withoutRedirects } from './bash-heredocs.mjs';
import { asFolder, climb, knownFolder, upsAfter } from './bash-options.mjs';


// What a command does to the shell for the commands after it (state: { base, why, vars }): cd, pushd and popd move
// where relative paths start (base; null when that is not known, with `why`: { part, why }); NAME=value words alone set
// variables, in order (`A=/a B=$A/b`), and so do export, declare, typeset, local and readonly; a for-loop's variable,
// read's names and an unset variable have no value known here. NAME=value before a command is that command's alone and
// sets nothing after it. Returns true when the command did only that.
// Until 2026-11-13 variables had no value: after `S=/a; cd $S` relative writes were not named at all, and a write to
// `$F` was dropped, both without a word (every write into a worktree in readfirst's own sessions went that way).
// A value is believed only where the command surely sets it (review of #181, 2026-11-13: each of these left the old
// value named as if sure): a pipeline's stage runs in a subshell and sets nothing after it (`pipe`); an assignment after
// `||` or in a case arm (`maybe`) may not run, so a value it changes is not known; `+=` appends; eval, source and `.`
// may change any variable, and so may calling a function the command defines; printf -v, mapfile, readarray, getopts,
// let and (( )) set the names they are given to values not known here. A value over 4096 characters is not followed.
// Inside an if or a loop a value holds for the commands after it there (`if x; then S=/a; echo > $S/f`; until the
// second review of 2026-11-13 every block made it unknown); what the block changed is not known after it (`blocks`,
// howItRuns), and neither is what an && / || list changed after the command that may fail (`chain`, eachCommand:
// `test -d /a && cd /a; echo > f` was named /a/f). In a loop, a cd to a relative folder and `S=$S/x` are not
// known: each turn starts where the last ended. A loop over a literal list (`for r in a b`) gives its variable those
// values (`values`): a write through it is a write to each.
const ASSIGN = /^([A-Za-z_]\w*)(\+?)=/u;
const DECLARE = /^(?:export|declare|typeset|local|readonly)$/u;
const NAME = /^[A-Za-z_]\w*$/u;
const OPENS = /^(?:if|while|until|for|case|select)$/u;
const CLOSES = /^(?:fi|done|esac)$/u;
const LOOPS = /^(?:while|until|for|select)$/u;
// Whether the command runs in a loop's body, where each turn starts where the last one ended: not inside a ( ) opened
// in the loop, which starts each turn from the same place.
const turning = (state) => Boolean(state.blocks?.some((b) => LOOPS.test(b.kind) && (state.paren ?? 0) <= b.paren));
export const copyVars = (vars) => new Map([...vars].map(([k, v]) => [k, { ...v }]));
export const snapshot = (state) => ({ base: state.base, why: state.why, vars: copyVars(state.vars), fns: new Set(state.fns ?? []), fnInfo: new Map(state.fnInfo ?? []), fnBody: state.fnBody, fnDepth: state.fnDepth ?? 0, blocks: (state.blocks ?? []).map((b) => ({ ...b, changed: new Set(b.changed) })), chain: state.chain ?? null, dirs: [...(state.dirs ?? [])], cdText: state.cdText });
// Makes what changed since `from` (the state before a part of the command that may not run) not known: each variable
// whose value differs, or whose name is in `changed` (changed by an earlier branch), and the folder when it moved.
function unsure(state, from, why, changed = new Set(), moved = false) {
  for (const [k, v] of state.vars) {
    const o = from.vars.get(k);
    const same = o && o.value === v.value && (o.value != null || o.why === v.why);
    if (same && !changed.has(k)) continue;
    state.vars.set(k, { value: null, why: `${k} ${why}`, part: `$${k}`, exported: Boolean(v.exported) });
  }
  if (moved || state.base !== from.base) {
    state.base = null;
    state.why = { part: state.cdText ?? 'cd', why: `the folder ${why}`, prefix: '' };
  }
}
// Another branch of a block starts (`else`, `elif`, a case arm): it runs instead of the branch before it, so it starts
// from what was there before the block, and what that branch changed is kept in `changed` for the block's end.
// fall: the arm before ended with `;&` or `;;&`, so this one may also run after it: it starts from either, and what
// differs between the two is not known (until 2026-11-13 it started from before the case alone).
function branchAgain(state, top, fall = false) {
  for (const [k, v] of state.vars) { const o = top.at.vars.get(k); if (!o || o.value !== v.value || o.why !== v.why) top.changed.add(k); }
  top.moved ||= state.base !== top.at.base;
  if (fall) unsure(state, top.at, 'is set only on some paths through the command (inside case)');
  else Object.assign(state, { base: top.at.base, why: top.at.why, vars: copyVars(top.at.vars) });
}
// The head of a case (`case W in`) at the start of some shell text, and the words before it that open other things
// (`{`, `(`, `if`, `while`, `do`, `time` ...: `if case $v in a) cd /a;; esac; then`), as segments for eachCommand
// to read in turn (the words before, if any; the head; the rest, with the segment's operator `op`), or null. Until
// 2026-11-13 a head after `{`, `if` or a wrapper, or a nested one after an arm's pattern (`a) case $y in b) cd /b`), was
// not split off, so its arms were read as plain commands.
function caseHead(text, op) {
  const h = blank(text).match(/^(\s*(?:[({]\s*|(?:do|then|else|elif|if|while|until|!|time|command|builtin|sudo|nohup)\s+)*)(case\s[^]*?\sin)(?=\s+\S)/u);
  if (!h) return null;
  const head = [{ text: text.slice(h[1].length, h[0].length), op: ';' }, { text: text.slice(h[0].length), op }];
  return h[1].trim() ? [{ text: text.slice(0, h[1].length), op: '' }, ...head] : head;
}
// Whether calling a function the command defines may move where relative paths start: its body runs a cd-like command
// (cd, pushd, popd, source, `.`, eval, exec, builtin, command), a command named by a variable, or a function that
// may; or it was defined twice, or is not known. Until 2026-11-13 every call made the folder not known, though most
// functions only run commands (`run() { npm test; }; run; echo > log`).
const CD_LIKE = /^(?:cd|pushd|popd|source|\.|eval|exec|builtin|command)$/u;
// The functions it calls are followed from one list, not by a call per function: a chain of 8,000 ran out of stack in
// every reader (review of #217).
function mayCd(state, name) {
  const seen = new Set([name]);
  const todo = [name];
  while (todo.length) {
    const info = state.fnInfo?.get(todo.pop());
    if (!info || info.cd) return true;
    for (const c of info.cmds) {
      // A command named by a variable (`"$@"`, `$cmd`) is kept with its unknown part between \0s (shellWord): it may be cd.
      if (CD_LIKE.test(c) || c.startsWith('$') || c.includes(HOLE)) return true;
      if (state.fns?.has(c) && !seen.has(c)) { seen.add(c); todo.push(c); }
    }
  }
  return false;
}
// A function definition at the start of some words (`f()`, `f ()`, `f ( )`, `f(){`, `function f`, `function f ()`):
// its name and the words after the `()`, or null. Until 2026-11-13 `f ( )` was not one: `f ( ) { cd /a; }; f` was
// read as a call of f and a group that runs where it is written.
// A name is any word bash takes for one, not only an identifier: `:() { return 1; }` makes `:` fail (review of
// ae3fea9: the constant results of eachCommand ask whether the command defined the name).
export function definition(ws) {
  const named = ws[0] === 'function' ? 1 : 0;
  const m = (ws[named] ?? '').match(/^([^\s()<>|&;'"$`\\=]+)(\(.*)?$/su);
  if (!m) return null;
  let tail = m[2] ?? '';
  let j = named + 1;
  while (tail.length < 2 && j < ws.length) {
    const joined = tail + ws[j];
    if (!'()'.startsWith(joined) && !joined.startsWith('()')) break;
    tail = joined;
    j++;
  }
  if (!tail.startsWith('()') && !(named && !tail)) return null;
  return { name: m[1], rest: [tail.slice(2), ...ws.slice(j)].filter(Boolean) };
}
// The text of a definition after its head (`f()`, `f ( )`, `function f`): the body, a { } group or a ( ) subshell,
// read again where f is called (eachCommand).
// The name is found as a string, never put in a pattern: a name is any word bash takes for one (`[`, `p?`, `a*`), and
// in a RegExp `[` threw and `p?` matched `p` (review of 05c537f).
function bodyText(text, name) {
  const b = blank(text);
  for (let i = b.indexOf(name); i >= 0 && name; i = b.indexOf(name, i + 1)) {
    if (i > 0 && !/[\s;&|({]/u.test(b[i - 1])) continue;
    const after = i + name.length;
    // A whole word: not the f of `function f`.
    if (after < b.length && !/[\s({]/u.test(b[after])) continue;
    const parens = b.slice(after).match(/^\s*\(\s*\)/u);
    return text.slice(after + (parens ? parens[0].length : 0));
  }
  return '';
}
// The name a command calls as a function: its first word after NAME=value words, `time` (and -p) and `!`, which run it
// in this shell. Not after env, nohup, sudo, timeout, nice, command and the other wrappers (unwrap): they run a program
// of that name, never the function (`env f` was read as a call of f, review of #217).
function callee(raw) {
  let ws = opening(raw);
  for (;;) {
    while (ws.length && ASSIGN.test(ws[0])) ws = ws.slice(1);
    if (ws[0] === 'time') { ws = ws.slice(1); while (ws[0] === '-p') ws = ws.slice(1); continue; }
    if (ws[0] === '!') { ws = ws.slice(1); continue; }
    return unquote(ws[0] ?? '');
  }
}
// How many ( some shell text opens more than it closes, outside quotes.
const parenDepth = (text) => { const b = blank(text); return (b.match(/\(/gu) ?? []).length - (b.match(/\)/gu) ?? []).length; };
// Whether a segment opens a block (if, a loop, case: 1), closes one (-1) or neither (0), by its first command word
// (howItRuns does the same and keeps the block; this only counts).
const blockStep = (text) => {
  let ws = words(text);
  while (/^(?:do|then|else|elif|!|\{|\()$/u.test(ws[0] ?? '')) ws = ws.slice(1);
  return OPENS.test(ws[0] ?? '') ? 1 : CLOSES.test(ws[0] ?? '') ? -1 : 0;
};
// How much some words open { } groups (`depth`: each { less each }), and whether their first word is a `{` (`opens`).
// `{` and `}` are words of the shell's syntax only where a command could start: first, after `(`, `do`, `then`, `!`,
// `time`, a function's `()`, a `)` that closes, or the end of a block (`fi }`); anywhere else they are arguments.
// Until 2026-11-13 every word that began with } or ended with { was counted: `echo {` in a function's body made it
// one deeper, so the { } group after the function was taken for its body and its cd was not followed.
// Read by an index: it runs on every segment of writesOf's walks now (for { } groups), and shift() on a segment of
// 32,000 words took time by the square (review of #217).
function braces(ws) {
  let q = ws;
  let i = 0;
  let depth = 0;
  let at = true;
  const opens = q[0] === '{';
  while (i < q.length) {
    let w = q[i++];
    if (at) {
      w = w.replace(/^\(+/u, '');
      if (!w) continue;
      if (w === '{') { depth++; continue; }
      if (/^\}(?:$|[)<>])/u.test(w)) { depth--; at = /^\}\)*$/u.test(w); continue; }
      if (KEYWORDS.test(w) || CLOSES.test(w)) continue;
      if (w === 'time') { while (q[i] === '-p') i++; continue; }
      const def = definition([w, ...q.slice(i, i + 3)]);
      if (def) { q = [...def.rest, ...q.slice(i + 3)]; i = 0; continue; }
    }
    // After a word that closes more ( than it opens (`/a)`), a command may start; after any other word an argument.
    const b = blank(w);
    at = (b.match(/\)/gu) ?? []).length > (b.match(/\(/gu) ?? []).length;
  }
  return { depth, opens };
}
// How a segment runs, from its words before opening() and the operators around it: { pipe, maybe }. It also keeps the
// blocks the segment opens and closes (state.blocks: what was there before each, to make what it changed not known
// at its end; `else`, `elif` and each case arm start again from before the block).
// The word that opens a block may follow `do`, `then`, `!` or a wrapper (`time for ...`, `do for ...`): until
// 2026-11-13 only the first word was looked at, so `time for f in $L; do S=/b; done` named $S as /b after the loop.
// An operator inside a $( ) or backticks (the shell text was split there: `S=$(echo b | tr b c)`) is not this
// command's: eachCommand passes '' for it.
// rest: the words after a ( ) that closes in the segment (its tail), where a body's } may stand: `f() { cd a; ( echo ) }`
// (the } was not counted, so the body never ended and nothing after it was read, review of #217).
function howItRuns(state, raw, before, after, rest = []) {
  const pipe = /^\|&?$/u.test(before ?? '') || /^\|&?$/u.test(after ?? '');
  // A body whose { stands on the line after the name (`f()` then `{`) is the function's: follow reads the rest of it
  // as the body (it was read as a { } group that runs where it is written, so its cd moved the folder with no call,
  // until 2026-11-13). Here, where the { is still on the words. A blank or comment line between them is no command and
  // leaves it waiting (it took the wait away, so the body after `f ()`, a comment and `{` ran where it was written).
  // `body`: the segment is part of a function's body, which follow does not run. The depth is counted here, on the
  // words before opening() takes a leading { off them (`braces`).
  let body = (state.fnDepth ?? 0) > 0;
  const group = raw.length && (body || state.fnAwait) ? braces(rest.length ? [...raw, ...rest] : raw) : null;
  if (state.fnAwait && raw.length) { state.fnAwait = false; body = group.opens; }
  if (body && group) state.fnDepth = Math.max(0, (state.fnDepth ?? 0) + group.depth);
  let ws = raw;
  for (;;) {
    const head = (ws[0] ?? '').replace(/^[({]+/u, '');
    if (!head && ws.length) { ws = ws.slice(1); continue; } // a word that was only ( or {, as in opening()
    ws = [head, ...ws.slice(1)];
    if (!/^(?:do|then|!)$/u.test(ws[0] ?? '')) break;
    ws = ws.slice(1);
  }
  const first = unwrap(ws)[0] ?? '';
  state.blocks ??= [];
  const top = state.blocks.at(-1);
  if (OPENS.test(first)) {
    // arm: a case waits for its next arm's pattern (each case its own: one nested in an arm has arms of its own).
    state.blocks.push({ kind: first, at: snapshot({ ...state, blocks: [] }), changed: new Set(), moved: false, paren: state.paren ?? 0, arm: first === 'case', fall: false });
  } else if (top?.kind === 'if' && /^(?:else|elif)$/u.test(first)) branchAgain(state, top);
  else if (top && CLOSES.test(first)) {
    state.blocks.pop();
    unsure(state, top.at, `is set only on some paths through the command (inside ${top.kind})`, top.changed, top.moved);
  }
  const maybe = before === '||';
  return { pipe, maybe, body };
}
// Each command of some shell text, with the subshells around it: visit(p, raw, how, op) gets parens()' view of the
// segment, its words, how it runs (howItRuns) and the operator after it; tail(text) gets what follows a `)` that closes
// a subshell. A ( ) restores the folder and variables of before it at its `)`. An operator inside a $( ) or backticks
// (still open on the stack of `outer`, or by an odd number of backticks) is not taken as a pipe, `||` or `;` of the
// command around it: `S=$(echo b | tr b c)` is an assignment, not a pipeline stage.
// A command after && or || runs only if the one before it did or did not fail: what the list changed from there on
// (state.chain: the state before that command) is not known once the list ends at ; & or a newline.
const CHAINED = /^(?:&&|\|\||\|&?)$/u;
// calls (writesOf's walks, 2026-11-14): a function's body is read where the function is called, not where it is
// written. Its segments are kept with the definition (info.segs: a { } group or a ( ) subshell, its head taken off), and
// at a call they are put next in the list, between a begin and an end mark that set $1 to $9 to the call's arguments and
// put them back (a call in a pipeline or in the background reads them on a copy of the state, as a subshell). The
// segments of a body where it is written are read as `body` (nothing in them runs there). Until then a body was read
// where it was written: its writes were named though nothing called it, in the folder of the definition, not of the
// call; a ( ) body ran where it was written; and a call made every variable not known.
// A call of a function from inside its own body is not read again, and the bodies read for one text are capped
// (CALL_BUDGET and 8 per segment of it): such a call is given as `unread`, with why.
const CALL_BUDGET = 20000;
// skip: leave out the commands that never run (bashReads and commandWords, whose readers credit a read, an answer or a
// find: a wrong guess there credits less). shellWrites and stateAt never skip: a write that may not run is still
// named, so a wrong guess can only refuse once more, never let a write through (2026-11-15, after three reviews found
// guesses that hid writes).
export function eachCommand(text, state, visit, tail = () => {}, { calls = false, skip = false } = {}) {
  // Here-documents first, then comments, in one place for every walk (hereDocs): a body's lines are no commands, and a
  // ' in a body (`it's`) would otherwise open a quote for the comment reader. Both are no change on text without them.
  // Each is skipped where it has nothing to find (no << or no #). (stateAt walked the text before each here-document
  // again, and reading it twice more made a command of 2,000 here-documents half as slow again, 2026-11-14; writesOf
  // now finds their states in one walk.)
  // hereDocs also joins the lines a backslash continues (the one place that does): it runs when there is either.
  const docless = text.includes('<<') || text.includes('\\\n') ? hereDocs(text).text : text;
  // Then the substitutions are taken out (lift): a ; or | in a $( ) splits nothing here, and the caller reads the bodies.
  // A (( that is two subshells is written `( (` (spaced): split at the ; inside it, `((echo > e` alone looks like
  // arithmetic that never closes, so opening() kept it as the arithmetic command `((echo` and its write and cd were
  // lost (`((cd d; echo > h) )`, 2026-11-14).
  const shell = spaced(lift(docless.includes('#') ? withoutComments(docless) : docless));
  const outer = [];
  let before = '';
  let ticks = false;
  // Commands the shell never runs (2026-11-15), decided here once for every walk: one is `never` after `false &&` or
  // `true ||` / `: ||` (`status`: the constant result of the list so far, 'true' or 'false', null when it depends on
  // what runs; a command skipped keeps it), inside a block, group or subshell such a command opens (`dead`: how deep it
  // stood; never while deeper), and after an `exit` of this shell itself (top level, not after && or ||, not in a
  // pipeline or the background; dead: -1). Any other && or || may run, as before. A never command is not visited.
  let status = null;
  let dead = null;
  // A command that runs eval, source, `.`, alias, enable or shopt anywhere can redefine a name where readfirst does not
  // see it (`eval 'true() { return 1; }'`, `enable -n exit`): no result in it is constant (review of 05c537f).
  // A command name not written out plainly (`$e`, `\eval`, `"eval"`, `e''val`) may be any of those: from there on no
  // result is constant either (review of 2def059: `e=eval; $e "true() { return 1; }"; true || cd a; readfirst read y`
  // credited y in the wrong folder).
  let aliased = /(?:^|[\s;&|({])(?:eval|source|\.|alias|enable|shopt)(?=[\s;&|)}]|$)/u.test(blank(shell));
  const inSub = (list) => list.some((o) => o.sub);
  // `case W in a) cd /a;;` is one segment up to the first `;`: its head `case W in` opens the block, and the rest is
  // the first arm. Until 2026-11-13 the arm was not read: `a)` stood where the command name should be, so a cd in an
  // arm was not followed and a write after `esac` was named in the folder from before it. The words before a head
  // (`{`, `if`, `time`: caseHead) are read on their own first, so each opens what it opens.
  // Read by an index, the heads a case arm begins with put in front of it (`front`): shift() moves the whole list each
  // time, and 64,000 comment lines took seconds (2026-11-14).
  const queue = segmentsAndOps(shell).flatMap((s) => caseHead(s.text, s.op) ?? [s]);
  const front = [];
  // rec: a body being kept ({ info, kind: '{' or '(', depth: the ( it holds open }); active: the functions whose body is
  // being read, by name; spent: the segments of bodies read so far.
  let rec = null;
  const active = new Map();
  let spent = 0;
  const reading = []; // the calls whose body is being read, the innermost last
  const groups = []; // the { } groups open: { at: the state before it, piped: it reads a pipe }
  let inside = 0; // bodies being read, one inside another
  // cut: the bodies read for one text stop at the budget; a call past it is given as unread, with the number.
  const budget = CALL_BUDGET + 8 * queue.length;
  // front is a stack, its next segment last: putting a function's body in front with unshift() moved all that waited
  // there, the end of each call it is inside included, so a chain of 32,000 calls took 6.8 s.
  const putFront = (items) => { for (let i = items.length - 1; i >= 0; i--) front.push(items[i]); };
  for (let qi = 0; front.length || qi < queue.length;) {
    const seg = front.length ? front.pop() : queue[qi++];
    // A called function's body begins or ends: its arguments, and for a subshell the state, set or put back.
    if (seg.call) {
      const c = seg.call;
      if (seg.begins) {
        // The body starts a list of its own: not after the call's `|` (its first cd was read as a pipeline stage).
        before = '';
        inside++;
        reading.push(c);
        c.blocksAt = state.blocks?.length ?? 0;
        c.outerAt = outer.length;
        active.set(c.name, (active.get(c.name) ?? 0) + 1);
        c.saved = { state: c.isolate ? snapshot(state) : null, args: [] };
        for (let n = 1; n <= 9; n++) {
          const k = String(n);
          c.saved.args.push([k, state.vars.get(k)]);
          const w = c.args[n - 1];
          const r = w === undefined ? { text: '', unknown: [] } : shellWord(w, state.vars);
          state.vars.set(k, r.unknown.length ? { value: null, why: r.unknown[0].why, part: r.unknown[0].part, exported: false } : { value: r.text, exported: false });
        }
      } else {
        inside--;
        reading.pop();
        // A return on some paths only (`[ x ] && return`): what the body changed after it may not have run.
        if (c.returnAt) unsure(state, c.returnAt, 'is set only on some paths through the function (after a return)');
        active.set(c.name, active.get(c.name) - 1);
        if (c.saved.state) Object.assign(state, c.saved.state);
        for (const [k, v] of c.saved.args) { if (v === undefined) state.vars.delete(k); else state.vars.set(k, v); }
        before = c.op;
      }
      continue;
    }
    const { op } = seg;
    let { text } = seg;
    // An arm starts after `case W in` and after each `;;` (which leaves an empty segment): its `pattern)` is taken off,
    // and it starts again from before the case, as `else` does; after `;&` or `;;&` (an empty segment before a single
    // &) it may also run after the arm before it. What follows a pattern may itself begin a case (`a) case $y in b)`).
    const top = state.blocks?.at(-1);
    if (top?.kind === 'case' && !text.trim()) { top.arm = true; if (op === '&') top.fall = true; continue; }
    if (top?.kind === 'case' && top.arm && !/^\s*esac\b/u.test(text)) {
      const pattern = blank(text).match(/^\s*\(?[^()]*\)/u);
      // A pattern with alternatives (`a|b)`) was split at its `|`: the part before it is pattern, not a command.
      if (!pattern && op === '|') continue;
      top.arm = false;
      if (pattern) {
        branchAgain(state, top, top.fall);
        top.fall = false;
        const nested = caseHead(text.slice(pattern[0].length), op);
        if (nested) { putFront(nested); continue; }
        text = text.slice(pattern[0].length);
      }
    }
    const p = parens(text, outer.length);
    const deep = (state.blocks?.length ?? 0) + groups.length + outer.length;
    if (dead !== null && deep <= dead) dead = null;
    const never = skip && (dead !== null || (before === '&&' && status === 'false') || (before === '||' && status === 'true'));
    const subBefore = ticks || inSub(outer);
    if ((blank(text).match(/(?<!\\)`/gu) ?? []).length % 2) ticks = !ticks;
    for (let k = 0; k < p.lead; k++) outer.push(snapshot(state));
    state.paren = outer.length;
    const subAfter = ticks || p.opened > 0 || inSub(outer.slice(0, outer.length - p.closes));
    const raw = words(p.body);
    // depth: the blocks open where the list starts; a block the list opens (`a && for r in x; do`) holds the list open
    // through the ; of its own syntax.
    if (!subBefore && (before === '&&' || before === '||') && !state.chain) state.chain = { ...snapshot({ ...state, blocks: [], chain: null }), depth: state.blocks?.length ?? 0 };
    const rest = p.closes > 0 && p.tail?.trim() ? [')', ...words(p.tail)] : [];
    // A { } group opening: the state before it, for its end (taken before howItRuns, which may count it as a body's).
    const grouped = /[{}]/u.test(text) && !(state.fnDepth > 0 || state.fnAwait || rec || definition(opening(raw))) ? braces(rest.length ? [...raw, ...rest] : raw).depth : 0;
    // Only the folder and the variables: a whole snapshot copies every function, and a chain of 32,000 calls (each body
    // a group) ran out of memory.
    for (let k = 0; k < grouped; k++) groups.push({ at: { base: state.base, why: state.why, vars: copyVars(state.vars), dirs: [...(state.dirs ?? [])] }, piped: before === '|' || before === '|&' });
    const how = howItRuns(state, raw, subBefore ? '' : before, subAfter ? '' : op, rest);
    // A { } group closing: its redirect (`{ cd a; }>o`) opens before the group runs, in the state from before it; a group
    // in a pipeline or the background runs as a subshell, so what it changed does not stay (review of #217).
    const closed = [];
    for (let k = 0; k > grouped; k--) { const g = groups.pop(); if (g) closed.push(g); }
    if (closed.length) how.groupAt = closed.at(-1).at;
    const keeping = rec !== null;
    if (keeping) how.body = true;
    if (inside > 0) how.inCall = true;
    // return ends the body it is in: the rest of it is not read (`f() { cd a; return; cd b; }` stays in a). One that
    // may not run (after && or ||, in a block or a subshell of the body) leaves the rest read, and what it changes not
    // known after the call (review of #217).
    if (never) how.never = true;
    if (calls && inside > 0 && !how.body && !never && unquote(unwrap(opening(raw))[0] ?? '') === 'return') {
      const top = reading.at(-1);
      const maybe = before === '&&' || before === '||' || (state.blocks?.length ?? 0) > top.blocksAt || outer.length > top.outerAt || p.lead > 0 || p.closes > 0 || ticks;
      if (maybe) top.returnAt ??= snapshot(state);
      else {
        while (front.length && !(front.at(-1).call === top && !front.at(-1).begins)) front.pop();
        before = op;
        continue;
      }
    }
    // A call of a function whose body was kept: read next, where it is called.
    let call = null;
    if (calls && !how.body && !never && state.fns?.size) {
      const name = callee(raw);
      const ws = opening(raw).slice(opening(raw).findIndex((w) => unquote(w) === name));
      const info = state.fns?.has(name) ? state.fnInfo?.get(name) : null;
      if (info?.segs) {
        if (active.get(name)) how.unread = `${name} calls itself, and its body is read once for the call it is in`;
        else if (spent + info.segs.length > budget) how.unread = `more than ${budget} commands of function bodies would be read for this command`;
        else {
          // "$@", $@, "$*" and $* stand for the call's words as written (`run() { "$@"; }; run cd a` runs cd a).
          const args = withoutRedirects(ws.slice(1));
          const all = args.join(' ');
          const segs = info.segs.map((s) => (/\$(?:\{[@*]\}|[@*])/u.test(s.text) ? { text: s.text.replace(/"\$(?:\{[@*]\}|[@*])"|\$(?:\{[@*]\}|[@*])/gu, all), op: s.op } : s));
          how.called = true;
          // A copy of the state when the call runs as a subshell: in a pipeline, in the background, or inside a ( ) that
          // closes in its segment (`(f)`: the ) has put the state back before the body is read; review of #217).
          call = { name, args, isolate: how.pipe || op === '&' || p.closes > 0, op, segs };
        }
      }
    }
    const defined = state.fnBody;
    if (!never) visit(p, raw, how, op);
    // Skipped, a command still leaves not known what it may change: the guess that it never runs can be wrong, and
    // then its cd or assignment did run (review of #229: `true || cd a; readfirst read y.md` credited y.md in the
    // first folder). Followed on the state, then made unsure from before it, as the end of an && list does.
    else if (!how.body) {
      const from = snapshot(state);
      follow(state, opening(raw), how);
      unsure(state, from, 'is set only on some paths through the command (in a command that may never run)');
    }
    // A ( ) closing puts back what the shell held, not how deep a function's body is (the text's syntax): put back, the
    // depth of `f() { cd a; ( echo ) }` went back to 1 at the ), so the body never ended (review of #217).
    for (let k = 0; k < p.closes; k++) Object.assign(state, outer.pop(), { fnDepth: state.fnDepth });
    const apart = op === '&' || op === '|' || op === '|&';
    for (const g of closed) if (apart || g.piped) Object.assign(state, g.at);
    // A function's body: its redirects (`f() { ...; } > log`) are read where it is called.
    if (!how.body && !never) tail(p.tail);
    if (call) { spent += call.segs.length; putFront([{ call, begins: true }, ...call.segs, { call }]); }
    // Its body's segments kept as they come, up to the } or ) that ends it (the first with its head taken off).
    // A body that is an if, a loop or a case (`f() if true; then cd a; fi`) ends where that block does (it ran where it
    // was written, review of #217).
    if (calls && keeping) {
      rec.info.segs.push({ text, op });
      rec.depth += rec.kind === '(' ? parenDepth(text) : rec.kind === 'block' ? blockStep(text) : 0;
      if (rec.kind === '{' ? !((state.fnDepth ?? 0) > 0 || state.fnAwait) : rec.depth <= 0) rec = null;
    } else if (calls && state.fnBody !== defined && state.fnBody?.name) {
      const info = state.fnBody;
      const rest = bodyText(text, info.name);
      // Split as the list was: a case head at its start (`f() case x in x) cd a`) is split off by caseHead.
      info.segs = rest.trim() ? caseHead(rest.trim(), op) ?? [{ text: rest, op }] : [];
      // A { first is a group, whatever follows it (`f() { if x; ...; fi; cd b; }` ends at its }, not at the fi).
      const kind = /^\s*\{/u.test(blank(rest)) || !rest.trim() ? '{' : /^\s*\((?!\()/u.test(blank(rest)) ? '(' : blockStep(rest) > 0 ? 'block' : '{';
      const depth = kind === '(' ? parenDepth(rest) : kind === 'block' ? 1 : 0;
      if (kind === '{' ? (state.fnDepth ?? 0) > 0 || state.fnAwait : depth > 0) rec = { info, kind, depth };
    }
    // Not at the end of the text: nothing follows there, and a here-document's walk (stateAt) ends at the command it
    // feeds, inside the list (`cd $S && python3 - <<E` lost its folder for a while on 2026-11-13).
    if (!subAfter && state.chain && op && !CHAINED.test(op) && (state.blocks?.length ?? 0) <= state.chain.depth) { const from = state.chain; state.chain = null; unsure(state, from, 'is set only on some paths through the command (after && or ||)'); }
    for (let k = 0; k < p.opened; k++) outer.push({ ...snapshot(state), sub: true });
    // What a command that ran leaves for the next of its list: a constant result (true, :, false, not negated, not in a
    // pipeline or a subshell), or an exit that ends this shell. One that never ran keeps the status, and makes what it
    // opens never run. Never with a redirect (`true < missing` fails, and bash goes on after `exit < missing`) or a
    // name the command defines as a function (`true() { return 1; }`): review of ae3fea9, which let a write through.
    if (never) { if (dead === null && (state.blocks?.length ?? 0) + groups.length + outer.length > deep) dead = deep; }
    else {
      // The name is the command's first word, or the word after a bare `command` or `builtin` (which run the builtin);
      // after NAME=value, env, exec or any other wrapper it is not read as constant (nor anywhere in a command that can
      // redefine names: `aliased`).
      if (/[$`\\'"]/u.test(unwrap(opening(raw))[0] ?? '')) aliased = true;
      const ow = opening(raw).map(unquote);
      const k = /^(?:command|builtin)$/u.test(ow[0] ?? '') ? 1 : 0;
      const name = ow[k] ?? '';
      const plain = !aliased && !p.lead && !p.closes && !p.opened && !ticks && !raw.includes('!') && !how.pipe && op !== '|' && op !== '|&' && withoutRedirects(raw).length === raw.length && !state.fns?.has(name);
      status = plain && (name === 'true' || name === ':') ? 'true' : plain && name === 'false' ? 'false' : null;
      if (name === 'exit' && plain && deep === 0 && !subBefore && op !== '&' && before !== '&&' && before !== '||' && !how.body && !keeping && inside === 0) dead = -1;
    }
    before = op;
  }
  return state;
}

// called: the command calls a function whose body eachCommand reads next, where it is called (writesOf's walks);
// inCall: the command is in such a body.
// unread: a call of a function whose body eachCommand does not read (it calls itself, or past the budget).
export function follow(state, ws, { pipe = false, maybe = false, body = false, called = false, inCall = false, unread = null } = {}) {
  // A pipeline's stage runs in a subshell: what it sets or where it goes does not stay.
  if (pipe) return follow(snapshot(state), ws, { body, called, inCall, unread });
  state.fns ??= new Set();
  state.fnInfo ??= new Map();
  // time, command and builtin run what follows in this shell: `command cd /a`, `builtin cd /a` and `time { cd /a; }`
  // move it (until 2026-11-13 they were not read as a cd). `command -v cd` only asks where cd is.
  // A { } group or a ( ) subshell after them: what is inside is the command (parens keeps the subshell's folder), and
  // it may begin with them again: `time (time (cd /a; ...))` (only the first was taken off until 2026-11-13). One at a
  // time, as parens counts them: not the ( of (( )), which is arithmetic and keeps its brackets (`time ((n++))`,
  // `time ((cd a))` is no cd), and not a ( after a {, which parens does not open (`time { time (cd a); }` named a)/h for
  // a while on 2026-11-13).
  for (let wrapped = false, grouped = false; ;) {
    if (/^(?:time|command|builtin)$/u.test(unquote(ws[0] ?? ''))) {
      wrapped = true;
      ws = ws.slice(1);
      while (/^-p$/u.test(ws[0] ?? '')) ws = ws.slice(1);
      if (/^-[vV]$/u.test(ws[0] ?? '')) return false;
    } else if (wrapped && (/^\{/u.test(ws[0] ?? '') || (!grouped && /^\((?!\()/u.test(ws[0] ?? '')))) {
      grouped ||= ws[0].startsWith('{');
      const group = ws[0].slice(1);
      ws = group ? [group, ...ws.slice(1)] : ws.slice(1);
    } else break;
  }
  // An assignment has no command name: `E=/s/eval` is not `eval` (it lost every variable for a while on 2026-11-13).
  const cmd = ASSIGN.test(ws[0] ?? '') ? '' : unquote(ws[0] ?? '').split('/').pop();
  const lose = (name, why) => state.vars.set(name, { value: null, why, part: `$${name}`, exported: Boolean(state.vars.get(name)?.exported) });
  const loseAll = (why) => { for (const k of state.vars.keys()) lose(k, why); };
  // A function's { } body runs when it is called, not where it is written: skipped here, and the command each line of
  // it starts with is kept (state.fnBody), for mayCd at the call; a call makes every variable not known.
  // howItRuns counts how deep the body is (`body`: this segment is in it).
  const firstOf = (line) => unquote(unwrap(opening(line))[0] ?? '');
  if (body) {
    const first = firstOf(ws);
    if (first && !first.startsWith('}')) state.fnBody?.cmds.add(first);
    return true;
  }
  // `name ()` and `name ( )` with spaces are definitions as `name()` is (`definition`; until 2026-11-13 `name ()` was
  // read as a call of name, and `name ( )` until later that day).
  const def = definition(ws);
  if (def) {
    // A name defined twice is not known: which body runs depends on where the call is.
    // segs: the body's segments as eachCommand records them, read again where the function is called.
    state.fnBody = { name: def.name, cd: state.fns.has(def.name), cmds: new Set(), segs: null };
    state.fnInfo.set(def.name, state.fnBody);
    state.fns.add(def.name);
    // The body's first command may be on the same line as the name: `f() { cd /z; }`, read as a line of the body is
    // (`f() { if cd /z; then` runs cd: until 2026-11-13 `if` was kept, so a call of f was taken not to cd). A ( ) body
    // is a subshell: its cd never moves the caller (`f() (cd /z)`).
    const first = (def.rest[0] ?? '').startsWith('{') ? firstOf(def.rest) : '';
    if (first && !first.startsWith('}')) state.fnBody.cmds.add(first);
    state.fnDepth = Math.max(0, braces(ws).depth);
    state.fnAwait = !def.rest.length; // the body has not begun on this line
    return true;
  }
  // The function's body may cd too (mayCd): then where relative paths start is not known after the call either (until
  // 2026-11-13 `f() { cd /z; }; f; echo x > g` named g in the folder from before the call).
  // Its body read where it is called (eachCommand puts it after this command): what it changes is followed there.
  if (state.fns.has(cmd) && called) return false;
  // In a called function's body, a command named by something known only when it runs (`$cmd`, an argument) may be cd
  // or a function: the folder and the variables are not known after it (as mayCd had it for such a body).
  if (inCall && !ASSIGN.test(ws[0] ?? '') && (ws[0] ?? '').includes('$') && shellWord(ws[0], state.vars).unknown.length) {
    loseAll(`${ws[0]} names the command, known only when it runs`);
    if (state.base != null) { state.base = null; state.why = { part: ws[0], why: `${ws[0]} names the command, known only when it runs, and it may cd`, prefix: '' }; }
    return false;
  }
  if (state.fns.has(cmd)) {
    loseAll(`${cmd}, a function this command defines, may change it`);
    // A call whose body is not read may cd, as far as anyone here can tell: asking mayCd for each walked the functions
    // behind it again, so 4,000 functions each calling the next twice took time by the square.
    if (state.base != null && (unread || mayCd(state, cmd))) { state.base = null; state.why = { part: cmd, why: `${cmd}, a function this command defines, may cd`, prefix: '' }; }
    return false;
  }
  // The file source and `.` read may cd, as may what eval runs.
  if (/^(?:eval|source|\.)$/u.test(cmd)) {
    loseAll(`${cmd} may change it`);
    if (state.base != null) { state.base = null; state.why = { part: [cmd, ...ws.slice(1, 2)].join(' '), why: `${cmd} may cd`, prefix: '' }; }
    return false;
  }
  // shift and `set --` move a function's arguments ($1 to $9, set while its body is read): not known after them.
  if (cmd === 'shift' || (cmd === 'set' && ws.includes('--'))) { for (let n = 1; n <= 9; n++) if (state.vars.has(String(n))) lose(String(n), `${cmd} changes the arguments`); return false; }
  if (cmd === 'printf') { const v = ws.indexOf('-v'); if (v > 0 && NAME.test(ws[v + 1] ?? '')) lose(ws[v + 1], `printf -v sets ${ws[v + 1]} when it runs`); return false; }
  if (cmd === 'mapfile' || cmd === 'readarray') {
    const names = withoutRedirects(ws.slice(1)).filter((w, k, all) => NAME.test(w) && !/^-[dnOsuCc]$/u.test(all[k - 1] ?? ''));
    lose(names.at(-1) ?? 'MAPFILE', `${cmd} fills it when it runs`);
    return false;
  }
  if (cmd === 'getopts' && NAME.test(ws[2] ?? '')) { lose(ws[2], `getopts sets ${ws[2]} when it runs`); return false; }
  if (cmd === 'let' || cmd.startsWith('((')) {
    for (const m of ws.join(' ').matchAll(/([A-Za-z_]\w*)\s*(?:[-+*/%&|^]|<<|>>)?=(?!=)|([A-Za-z_]\w*)\s*(?:\+\+|--)|(?:\+\+|--)\s*([A-Za-z_]\w*)/gu)) {
      const n = m[1] ?? m[2] ?? m[3];
      lose(n, `${n} is worked out by arithmetic when it runs`);
    }
    return true;
  }
  if (CD.test(cmd)) {
    const arg = ws[1] === undefined ? null : shellWord(ws[1], state.vars);
    const before = state.base;
    state.dirs ??= [];
    state.cdText = [cmd, ...ws.slice(1, 2)].join(' ');
    // `cd -` goes back to $OLDPWD; pushd keeps the folder it leaves and popd goes back to the last one kept (both were
    // not known until 2026-11-13).
    const to = cmd === 'cd' && arg?.text === '-' ? state.vars.get('OLDPWD')?.value ?? null
      : cmd === 'popd' && !arg ? (state.dirs.length ? state.dirs.pop() : null)
        : stepTo(state.base, cmd, arg?.text);
    if (cmd === 'pushd' && arg) state.dirs.push(before);
    // In a loop only a cd to an absolute folder goes to the same place each turn.
    const fixed = arg != null && !arg.text.includes(HOLE) && (isAbsolute(arg.text) || arg.text === '~' || arg.text.startsWith('~/'));
    const turns = !fixed && turning(state);
    state.base = maybe || turns ? null : to;
    if (turns && before != null) state.why = { part: state.cdText, why: `${cmd} inside a loop: each turn starts where the last one ended`, prefix: '' };
    else if (maybe && before != null) state.why = { part: state.cdText, why: `${cmd} runs only on some paths through the command`, prefix: '' };
    // prefix: the folder known to hold where it went (`cd /r/$X` is under /r/, `cd sub/$X` under sub of the folder
    // before), '' when nothing is known, read as a write's is (knownFolder, climb): until 2026-11-15 a relative one was
    // under nothing known, `/a/b/../$X` was under `/a/b/../` and `cd /a/$X/..` under /a/ (it may be /). fresh: it went
    // into a new folder mktemp made there (`cd $(mktemp -d)`), so nothing is below it yet; after a `..` it is not.
    if (state.base == null && !maybe && !turns) {
      const known = arg?.text.includes(HOLE) ? arg.text.slice(0, arg.text.indexOf(HOLE)) : '';
      const first = arg?.unknown[0];
      const made = !known && first?.under != null ? (isAbsolute(first.under) ? first.under : before != null ? resolve(before, first.under) : null) : null;
      const ups = arg?.text.includes(HOLE) ? upsAfter(arg.text.replace(/\0[^\0]*\0/gu, HOLE)) : 0;
      const prefix = made ? climb(asFolder(made), Math.max(0, ups - 1)) : known ? climb(knownFolder(known, before) ?? '', ups) : '';
      state.why = first ? { part: first.part, why: first.why, prefix, fresh: Boolean(made) && !ups } : before == null && state.why ? state.why : { part: state.cdText, why: `where ${state.cdText} goes is not known before it runs`, prefix: '' };
    }
    // The shell keeps where it was and where it is: `cd -` and $OLDPWD go back to the folder before.
    state.vars.set('OLDPWD', before != null ? { value: before, exported: true } : { value: null, why: 'the folder before is not known', part: '$OLDPWD' });
    state.vars.set('PWD', state.base != null ? { value: state.base, exported: true } : { value: null, why: state.why?.why ?? 'the folder is not known', part: state.why?.part ?? '$PWD' });
    return true;
  }
  const declare = DECLARE.test(cmd);
  if (!declare && !(ws.length && ws.every((w) => ASSIGN.test(w)))) {
    const unset = (name, why, values) => state.vars.set(name, { value: null, why, part: `$${name}`, ...(values ? { values } : {}) });
    // `for r in a b`: r takes a, then b. A list with anything the shell expands (a variable, a glob, braces, a $( ))
    // or of more than 64 words gives no values: the loop variable is then not known.
    const list = ws[2] === 'in' ? ws.slice(3) : [];
    const plain = list.length > 0 && list.length <= 64 && list.every((w) => !/[$`*?[{~]/u.test(w));
    if (cmd === 'for' && NAME.test(ws[1] ?? '')) unset(ws[1], `${ws[1]} is a loop variable`, plain ? list.map(unquote) : undefined);
    else if (cmd === 'read') ws.slice(1).filter((w) => NAME.test(w)).forEach((n) => unset(n, `${n} is read when the command runs`));
    // unset -f NAME takes a function away (its call then runs no body: a call of it after was read as one, review of
    // #217); plain `unset NAME` takes the variable, or, with no such variable, the function.
    // -v and -n take only variables, and -f with either is an error that unsets nothing.
    else if (cmd === 'unset') {
      const opts = ws.slice(1).filter((w) => w.startsWith('-')).join('');
      const fns = opts.includes('f');
      const vars = /[vn]/u.test(opts);
      for (const n of fns && vars ? [] : ws.slice(1).filter((w) => NAME.test(w))) {
        if (fns || (!vars && !state.vars.has(n) && state.fns.has(n))) { state.fns.delete(n); state.fnInfo.delete(n); } else unset(n, `${n} is unset`);
      }
    }
    return false;
  }
  // export -n takes the mark off: the shells it starts no longer see the variable.
  const unexport = cmd === 'export' && ws.slice(1).some((w) => /^-\w*n/u.test(w));
  const exported = !unexport && (cmd === 'export' || (declare && ws.slice(1).some((w) => /^-\w*x/u.test(w))));
  for (const w of declare ? ws.slice(1) : ws) {
    const m = w.match(ASSIGN);
    // `export S` with no value marks S for the shells it starts, set now or later (`export S; S=/a; bash -c ...`).
    if (!m) { if ((exported || unexport) && NAME.test(w)) { const old = state.vars.get(w); state.vars.set(w, old ? { ...old, exported } : { value: null, why: `${w} is not set by the command`, part: `$${w}`, exported }); } continue; }
    const [name, append] = [m[1], m[2] === '+'];
    const old = state.vars.get(name);
    // Once exported, a variable stays exported when it is set again.
    const keep = !unexport && (exported || Boolean(old?.exported));
    // In a loop, a value built from itself (`S=$S/x`, `S+=x`) grows each turn.
    if (turning(state) && (append || new RegExp(String.raw`\$\{?${name}\b`, 'u').test(w.slice(m[0].length)))) { state.vars.set(name, { value: null, why: `${name} is built from itself inside a loop: it grows each turn`, part: `$${name}`, exported: keep }); continue; }
    const v = shellWord(w.slice(m[0].length), state.vars);
    // A value that starts with a path mktemp makes keeps where it is made (`R=$(mktemp -d)`, `T=$R/w`).
    const first = v.unknown[0];
    const made = !append && first && v.text.startsWith(`${HOLE}${first.text}${HOLE}`) ? first.under : undefined;
    const under = made == null ? undefined : isAbsolute(made) ? made : state.base != null ? resolve(state.base, made) : undefined;
    let next = v.unknown.length ? { value: null, why: first.why, part: first.part, exported: keep, ...(under != null ? { under } : {}) } : { value: v.text, exported: keep };
    // S+=x adds to what S holds.
    if (append) next = old?.value != null && next.value != null ? { value: old.value + next.value, exported: keep } : old?.value == null && old ? { ...old, exported: keep } : next.value == null ? next : { value: null, why: `${name} is not set by the command`, part: `$${name}`, exported: keep };
    if (next.value != null && next.value.length > 4096) next = { value: null, why: `${name} is too long to follow`, part: `$${name}`, exported: keep };
    // On a path that may not run, the value is known only when it is the one already there.
    if (maybe && !(old && old.value != null && old.value === next.value)) next = { value: null, why: `${name} is set only on some paths through the command`, part: `$${name}`, exported: keep };
    state.vars.set(name, next);
  }
  return true;
}
