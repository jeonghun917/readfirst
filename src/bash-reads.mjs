// What a command reads: the readfirst runs in it, and its words.
import { isAbsolute, resolve } from 'node:path';
import { blank, HOLE, liftBegin, liftDone, PLACE, unlift, withoutComments } from './bash-text.mjs';
import { opening, shellWord, unwrap } from './bash-words.mjs';
import { hereDocs, REDIRECT, withoutRedirects } from './bash-heredocs.mjs';
import { copyVars, definition, eachCommand, follow } from './bash-commands.mjs';


// The files each `readfirst read` in a shell command asks for, and whether its whole output reaches whoever ran the
// command: { files (absolute), seen, why }. Not seen when stdout goes to a file or /dev/null (`>`, `>>`, `1>`, `&>`),
// into a pipe (`| head`, `| grep`: cut or filtered), to the background (`&`) or when --limit cuts the list. 2> and >&2
// leave stdout where it is. It is read from the command before it runs (a PreToolUse hook): a read that then fails
// (npx cannot install, the file is not tracked) still counts.
// The command runs readfirst as `readfirstRun` reads it, with `read` as its subcommand; a -c string is read the same
// way (three deep); any other way of running it (an alias, a script, inside $( )) is not seen here. Relative paths
// start where the cds before it moved to, or at --root when it is given, as `readfirst read` resolves them.
// readfirst's options that take a value: the one list, for parse() in src/cli.mjs and every reader of a readfirst
// command here (until 2026-11-15 the two kept a copy each).
export const VALUES = new Set(['root', 'limit', 'timeout', 'base', 'out', 'for', 'labels', 'lang']);
// Where one command's words run readfirst, for every reader of a readfirst command (bashReads, answerRuns and
// findQueries through readfirstAt, readfirstHookOf; until 2026-11-15 each had a spelling pattern of its own, and each
// missed forms another knew): the words that launch it (a shell, node, npx, npm exec or x, pnpm or yarn dlx, bun x,
// bunx, env, `--`, NAME=value and their options, skipping the value of one that takes a value such as -p <package>),
// then the readfirst program (readfirst, readfirst@<any version>, a path ending in readfirst or readfirst.mjs, read as
// written so a backslash stays a separator), then its own options (VALUES take a value) up to its subcommand.
// words: [{ text, raw }]. { program, sub }: the indexes of the program and of its subcommand (words.length when there
// is none); { code }: the text of a -c string (sh -c, bash -lc, npx -c or --call), to be read as a command of its own;
// null: no readfirst is run here.
const RUN_LAUNCHERS = new Set(['sh', 'bash', 'zsh', 'dash', 'node', 'npx', 'npm', 'bun', 'bunx', 'pnpm', 'yarn', 'dlx', 'exec', 'x', 'env', '--']);
const RUN_VALUE = /^(?:-[prC]|--(?:package|require|import|loader|experimental-loader|conditions|env-file|workspace|prefix|dir|cache))$/u;
const RUN_CODE = /^(?:-[a-z]*c|--call)$/u;
export function readfirstRun(words) {
  const said = (k) => String(words[k]?.raw ?? words[k]?.text ?? '').replace(/^["']|["']$/gu, '');
  let i = 0;
  while (i < words.length) {
    const w = said(i);
    if (!RUN_LAUNCHERS.has(w.split(/[\\/]/u).pop()) && !w.startsWith('-') && !/^\w+=/u.test(w)) break;
    if (i > 0 && RUN_CODE.test(w)) return { code: words[i + 1]?.text ?? '' };
    i += RUN_VALUE.test(w) ? 2 : 1;
  }
  if (!/^readfirst(?:@\S+)?(?:\.mjs)?$/u.test(said(i).split(/[\\/]/u).pop())) return null;
  let j = i + 1;
  while (j < words.length && String(words[j].text).startsWith('-')) j += !words[j].text.includes('=') && VALUES.has(words[j].text.replace(/^--?/u, '')) ? 2 : 1;
  return { program: i, sub: Math.min(j, words.length) };
}
// Each command of a shell text as commandWords gives it, with the commands of a -c string (readfirstRun's code) read
// in its place, three deep, so every reader of a readfirst command sees `sh -c "readfirst ..."`. An inner command runs
// where the outer one does, in its pipeline or body; when the string is not written out, none of its words is known,
// nor when it takes anything from a variable, even one the command sets (`X='{}'; sh -c "readfirst answer \"$X\""`
// was an answer in the first draft of this, 2026-11-15): a $ or backtick in the outer words as written is enough.
export function readfirstCommands(command, cwd = process.cwd(), depth = 0) {
  const out = [];
  for (const c of commandWords(command, cwd)) {
    const run = readfirstRun(c.words);
    if (!run || !('code' in run)) { out.push(c); continue; }
    if (depth >= 3) continue;
    const known = c.words.every((w) => w.known && !/[$`]/u.test(String(w.raw ?? '')));
    for (const inner of readfirstCommands(run.code, c.at ?? cwd, depth + 1)) {
      out.push({ ...inner, words: known ? inner.words : inner.words.map((w) => ({ ...w, known: false })), pipe: c.pipe || inner.pipe, body: c.body || inner.body, at: c.at == null ? null : inner.at });
    }
  }
  return out;
}
export function bashReads(command, cwd = process.cwd(), { vars = new Map(), depth = 0 } = {}) {
  const out = [];
  // cd and the variables the command sets are followed as bashWrites follows them (`S=/a; cd $S && readfirst read f`);
  // `vars`: those it starts with (the hook's environment).
  const state = { base: cwd, why: null, vars: copyVars(vars) };
  // eachCommand takes here-documents and then comments out: a `readfirst read` in a document's body is no read (it
  // counted until 2026-11-14, so a note that only quoted the command let the gate through). It takes the bodies of
  // substitutions out too (lift): a `readfirst read` inside a $( ) is not seen (its output goes to the command around it).
  const shell = String(command ?? ''); // eachCommand joins the continued lines (hereDocs)
  // No mark free (liftBegin): no read is counted.
  try { if (!liftBegin(shell)) return out; eachCommand(shell, state, (p, raw, how, op) => {
    const opened = opening(raw);
    const said = unwrap(opened).map((w) => ({ raw: w, text: shellWord(w, state.vars).text }));
    const ws = said.map((w) => w.text);
    const run = readfirstRun(said);
    const base = state.base;
    if (follow(state, opened, how)) { /* a cd or an assignment */ }
    else if (run?.code != null) {
      // A -c string is a command of its own, run where this one is; its reads are not seen when this command sends
      // its output away.
      const away = op === '|' || op === '|&' || op === '&' || ws.some((w) => /^(?:1|&)?>/u.test(w) && !/^(?:1)?>&/u.test(w));
      if (depth < 3) for (const r of bashReads(run.code, base, { vars: new Map([...state.vars].filter(([, x]) => x.exported)), depth: depth + 1 })) out.push(away ? { ...r, seen: false, why: 'its output was sent elsewhere' } : r);
    } else if (run && ws[run.sub] === 'read') {
      const files = [];
      let root = null;
      let limit = false;
      // A pipe takes its output; `&` (the segments split there) sends it to the background, where it need not come
      // back with the call.
      let thrown = op === '|' || op === '|&' || op === '&';
      // readfirst's own options before `read` (`readfirst --root d read f`) are read as those after it.
      const args = [...ws.slice(run.program + 1, run.sub), ...ws.slice(run.sub + 1)];
      let names = false; // after `--` every word but a redirect is a file
      for (let i = 0; i < args.length; i++) {
        const w = args[i];
        const redirect = w.match(REDIRECT);
        if (redirect) {
          if (/^(?:1|&)?>/u.test(w) && !/^(?:1)?>&/u.test(w)) thrown = true;
          if (w.length === redirect[0].length) i++;
          continue;
        }
        if (names) { files.push(w); continue; }
        if (w === '--') { names = true; continue; }
        const opt = w.match(/^--([\w-]+)(=.*)?$/u);
        if (opt && VALUES.has(opt[1])) {
          const value = opt[2] !== undefined ? opt[2].slice(1) : args[++i];
          if (opt[1] === 'root') root = value ?? null;
          if (opt[1] === 'limit') limit = true;
          continue;
        }
        if (w.startsWith('-')) continue;
        files.push(w);
      }
      const from = root ? (base == null && !isAbsolute(root) ? null : resolve(base ?? '/', root)) : base;
      const abs = files.filter((f) => !f.includes(HOLE) && !/[*?]/u.test(f)).map((f) => (isAbsolute(f) ? f : from == null ? null : resolve(from, f))).filter(Boolean);
      if (abs.length) out.push({ files: abs, seen: !thrown && !limit, why: thrown ? 'its output was sent elsewhere' : limit ? '--limit cut the list' : null });
    }
  }, undefined, { skip: true }); } finally { liftDone(); }
  return out;
}

// Each command of some shell text with its words as the shell hands them to it (after NAME=value words and wrappers,
// `unwrap`, and without redirects and their targets, `withoutRedirects`), for a caller that takes an argument's text
// from the command line, as `readfirst answer '<json>'` will: [{ words: [{ text, known }], op, pipe }]. `text` is the
// word with quotes and backslash escapes undone (shellWord: `'it'\''s'` is it's, `"a\"b"` is a"b); `known` is false
// when any part of it is set only when the command runs (a variable from outside it, a $( ), backticks), and then
// `text` holds that part between \0s and must not be taken as the argument. `op` is the operator after the command and
// `pipe` whether its output goes to the next one. The commands are walked with eachCommand and follow, as bashWrites
// and bashReads walk them, so a variable the command set earlier is known (`J='[]'; readfirst answer "$J"`). A
// here-document or a pipe into the command is no word of it. A word the shell may expand by what is on disk or in the
// home folder (`expands`) is not known either: unquoted JSON such as [{"a":1}] is a glob, and {"a":1,"b":2} brace
// expansion (bash passes `a:1 b:2`).
// Whether the shell may hand a word over other than as written: an unquoted, unescaped * ? [ or { (a glob, brace
// expansion), a ~ at its start, <( or >( (process substitution: a /dev/fd path), an unquoted $ (the value is split at
// spaces and globbed: `V="a b"; x $V` is two words; quoted, "$V" is one), a quote that never closes (bash refuses the
// command) or a backslash at its end. The review of 2026-11-14 found each given as known.
function expands(word) {
  const b = blank(word);
  // A ~ at the start, and in a word shaped like an assignment, after its = or a : (`a=~/x`, `PATH=~:~`: bash expands
  // those in arguments too; `--r=~/x` and `a:~` it leaves).
  if (b.startsWith('~') || (/^[A-Za-z_]\w*=/u.test(b) && /^[A-Za-z_]\w*=~|:~/u.test(b))) return true;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === '\\') { if (i + 1 >= b.length) return true; i++; continue; }
    if ('*?[{$\'"'.includes(b[i]) || (/[<>]/u.test(b[i]) && b[i + 1] === '(')) return true;
  }
  return false;
}
// A here-document's body is left out (hereDocs): its lines are data or another program's code, not commands of this
// shell (`cat > notes.md <<E` with `readfirst answer '[]'` in it is no answer). `body` is true for a function's
// definition and the commands of its body: they run when the function is called, not where they are written.
export function commandWords(command, cwd = process.cwd(), { vars = new Map() } = {}) {
  const out = [];
  const state = { base: cwd, why: null, vars: copyVars(vars) };
  const shell = withoutComments(hereDocs(String(command ?? '')).text);
  // A quote that never closes or a backslash at the very end: bash refuses the command or hands over another word, and
  // `words` drops the character, so it is looked for in the whole text (each word known: false).
  const b = blank(shell);
  let refused = false;
  for (let i = 0; i < b.length && !refused; i++) { if (b[i] === '\\') { refused = i + 1 >= b.length; i++; } else refused = b[i] === "'" || b[i] === '"'; }
  // The commands are those of the text lift gives, as in shellWrites: a ; or | inside a $( ) splits nothing, and the
  // commands inside it are not this shell's. Each word is handed back as written (unlift). No mark free (liftBegin): no
  // command is handed back.
  try {
    if (!liftBegin(command)) return out;
    eachCommand(shell, state, (p, raw, how, op) => {
      const opened = opening(raw);
      // <( ) and >( ) hand over a /dev/fd path (lift leaves `/dev/fd/` and its placeholder): no word of such a command
      // is known.
      const substituted = raw.some((w, k) => w.includes(`/dev/fd/${PLACE}`) || /^[<>]\(/u.test(w) || (/^[<>]$/u.test(w) && (raw[k + 1] ?? '').startsWith('(')));
      const words = withoutRedirects(unwrap(opened)).map((w) => {
        const { unknown, text } = shellWord(w, state.vars);
        // raw: the word as written, before quotes and variables are read (`"$J"`, `'[...]'`), with what lift took out
        // put back.
        return { text: unlift(text), known: !refused && !substituted && !unknown.length && !expands(w), raw: unlift(w) };
      });
      const body = how.body || Boolean(definition(opened));
      // at: the folder the command runs in, as the shell's cd's leave it (null: readfirst cannot tell).
      const at = state.base;
      follow(state, opened, how);
      if (words.length) out.push({ words, op, pipe: how.pipe, body, at });
    }, undefined, { skip: true });
  } finally { liftDone(); }
  return out;
}
