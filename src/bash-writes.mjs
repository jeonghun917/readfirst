// The files a shell command writes, so the hook can show their read list before a Bash call as it does before an Edit.
// Agents change files with sed -i, redirects and short scripts as often as with an edit tool; a hook that only looked at
// Edit and Write saw none of those (readfirst's own sessions, 2026-11-07). Only where a command writes counts, not every
// file it names: reading a file into a scratch file, or running the tests, is not a write to the repository.
//   redirects (> f, >> f), sed -i / perl -i, tee, truncate, patch, the destination of cp / mv / install / rsync,
//   git checkout / restore of named paths, and code that writes (open(..., 'w'), writeFile, write_text...) run by
//   python, node, ruby, perl or a shell from -c / -e or a here-document: there the targets of its write calls count
//   (codeTargets), not every path-like word in it.
// A here-document fed to cat or tee is data; only where it goes counts. `cd dir &&` moves where relative paths start.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { lex } from './code.mjs';
import { arithEnd, blank, BODIES, bodiesIn, docMark, docSubstitutions, HOLE, lift, liftBegin, liftDone, NO_MARK, segments, unlift, withoutComments, words } from './bash-text.mjs';
import { AWKS, FOUND, RUNNER, runnerScripts, runsAsScript, SCRIPT_BYTES, SCRIPTS_BUDGET, SHELLS, shellScript, stdinFile } from './bash-runners.mjs';
import { diffPaths, gitPaths, opening, shellWord, unquote, unwrap } from './bash-words.mjs';
import { ARGV, codeTargets, LIT, withoutTempWrites } from './bash-code.mjs';
import { awkOutputs } from './bash-awk.mjs';
import { hereDocs, OPERATOR_AT, withoutRedirects } from './bash-heredocs.mjs';
import { asFolder, backupSuffix, climb, flagGiven, foldDirs, inPlaceSuffix, knownFolder, operand, options, OPTIONS, upsAfter } from './bash-options.mjs';
import { copyVars, definition, eachCommand, follow, snapshot } from './bash-commands.mjs';
export { shellWord } from './bash-words.mjs';
export { codeTargets, withoutTempWrites } from './bash-code.mjs';
export { awkOutputs } from './bash-awk.mjs';
export { VALUES, readfirstRun, readfirstCommands, bashReads, commandWords } from './bash-reads.mjs';


// The files a command writes. A write whose place cannot be known before the command runs is left out here;
// shellWrites lists it.
export function bashWrites(command, cwd = process.cwd()) {
  return shellWrites(command, cwd).files;
}

// Whether a path is below a folder, told by path.relative: on Windows a path the command wrote with / and a folder
// resolve() gave with \ are the same names, where comparing the texts found no file below any folder (a write into a
// checkout the command makes went through with no word there, 2026-12-12).
export function below(path, dir) {
  const r = relative(dir, path);
  return r !== '' && !isAbsolute(r) && r.split(/[\\/]/u)[0] !== '..';
}

// The files a command writes, the writes it makes where readfirst cannot tell before it runs, and the checkouts it
// makes: { files, unknown, repos, noEditTool, worktrees }. unknown: [{ part, word, why, prefix, fresh?, direct? }]: what
// is not known, the word it is in, why, and the folder it is known to be under; a file in a checkout the command makes
// also has `checkout` and `file` (and `removed` when it is only taken away), a script file it runs whose text is not
// read `script` and `runsIn` (the folder it runs in), when both are known. worktrees: [{ at, from, branch, commit,
// detach }], each `git worktree add` whose folder and words are known in full: where the checkout goes, the folder git
// runs in, and what -b/-B, the commit and --detach said (the hook works out the branch: newWorktree in src/cli.mjs).
// A command starts with the variables `vars` gives (the hook: its environment); a here-document or a `bash -c` string is
// read with those of the shell around it that it sees.
export function shellWrites(command, cwd = process.cwd(), options = {}) {
  try {
    if (!liftBegin(command)) return { files: [], unknown: [{ part: 'the command', word: '', why: NO_MARK, prefix: '' }], repos: [], noEditTool: [], worktrees: [] };
    return writesOf(command, cwd, options);
  } finally { liftDone(); }
}
function writesOf(command, cwd, { vars = new Map(), why = null } = {}) {
  const found = new Set();
  // gone: what a removal or a move names (rm, unlink, git rm: the file removed; mv and git mv: where it was and where it
  // goes, which is written, not removed); wrote: what any other write names, mv's backup too. A file only in gone is a
  // `noEditTool` of the result: a write no edit tool can make, so the gate's hint to use one leaves it out (2026-11-15).
  // It is not a list of the files removed: a move's destination is in it.
  const gone = new Set();
  const wrote = new Set();
  let removing = false;
  const addFound = (f) => { found.add(f); (removing ? gone : wrote).add(f); };
  const takeIn = (r) => { for (const f of r.files) { found.add(f); (r.noEditTool?.includes(f) ? gone : wrote).add(f); } };
  const unknown = [];
  // The variables it starts with (the hook passes its own environment: Claude Code starts it with the session's), and
  // $PWD where it starts.
  // A fresh start has no blocks open and no functions (Object.assign from a here-document's walk once carried its
  // `for` into the walk of the whole command, 2026-11-13).
  const start = () => { const v = copyVars(vars); if (cwd != null) v.set('PWD', { value: cwd, exported: true }); return { base: cwd, why: cwd == null ? why : null, vars: v, fns: new Set(), fnInfo: new Map(), fnDepth: 0, blocks: [], chain: null, dirs: [], paren: 0 }; };
  const state = start();
  const here = (w) => { try { return isAbsolute(w) ? existsSync(w) : state.base != null && existsSync(resolve(state.base, w)); } catch { return false; } };
  // A glob with one * in its last part (dir/*.yml), relative to where the command runs; anything wider is not expanded.
  const glob = (pattern) => {
    const dir = dirname(pattern);
    if (state.base == null || dir.includes('*') || (pattern.split('*').length - 1) !== 1) return [];
    const [pre, post] = pattern.slice(dir === '.' ? 0 : dir.length + 1).split('*');
    try { return readdirSync(resolve(state.base, dir)).filter((f) => f.startsWith(pre) && f.endsWith(post)).map((f) => (dir === '.' ? f : join(dir, f))); } catch { return []; }
  };
  // The word's text with what it holds that is not known kept between \0s, and why for each such part.
  const holes = new Map();
  // The folder a known start of a path stands for (knownFolder); relative, with where the command is not known, the
  // folder known to hold where it went.
  const knownPrefix = (text) => knownFolder(text, state.base) ?? state.why?.prefix ?? '';
  // The folder a command's own writes are under, from the folder word it is given (dq'd: `npm --prefix $D`, `git -C`,
  // `--directory`): a part known only when it runs leaves what is known before it (`$D`: anywhere), never the word
  // with its \0s (`<cwd>/\0$D\0/` was the prefix of `npm --prefix $D install` until 2026-11-15), and a `..` after it
  // climbs as in a path (`-d sub/$X/..` may be the folder itself, it was under sub/ until 2026-11-15).
  const folderUnder = (dir) => {
    if (dir.includes(HOLE)) return climb(knownPrefix(dir.slice(0, dir.indexOf(HOLE))), upsAfter(dir.replace(/\0[^\0]*\0/gu, HOLE)));
    return state.base == null && !isAbsolute(dir) ? state.why?.prefix ?? '' : asFolder(resolve(state.base ?? '/', dir));
  };
  const dq = (w) => { const r = shellWord(w, state.vars); for (const u of r.unknown) holes.set(u.text, u); return r.text; };
  // Each part and word once, looked up by key: searched through the list, every call past the budget of function bodies
  // (each one not known) took time by the number already there (8,000 functions each calling the next twice: 10.8 s).
  const listed = new Set();
  // The same part under another folder is another write (`find d e -exec cp {} {}.m \;`: `{}` under d and under e).
  const missing = (u) => { const key = `${u.part}\0${u.word}\0${u.prefix ?? ''}`; if (!listed.has(key)) { listed.add(key); unknown.push(u); } };
  // repos: the checkouts the command makes (git worktree add, clone, init), as a folder or the known start of one;
  // madeAt: those whose folder is known in full; worktrees: the `git worktree add` ones whose words are known in full.
  const repos = new Set();
  const madeAt = new Set();
  const worktrees = [];
  // The texts a word (as dq gives it) takes when everything not known in it is a variable of a loop over a literal list
  // (`for r in a b; do echo > w-$r/f`: w-a/f and w-b/f), one per turn; null otherwise, or past 64 texts (then the
  // write stays not known, never cut to some of them).
  const perTurn = (p) => {
    const parts = [...p.matchAll(/\0([^\0]*)\0/gu)].map((m) => holes.get(m[1]));
    if (!parts.length || !parts.every((u) => u?.values)) return null;
    let all = [p];
    for (const u of new Set(parts)) {
      all = all.flatMap((x) => u.values.map((v) => x.replaceAll(`${HOLE}${u.text}${HOLE}`, v)));
      if (all.length > 64) return null;
    }
    return all;
  };
  // w: a word as dq gives it.
  const add = (w) => {
    let p = String(w).replace(/^file:\/\//u, '');
    const shown = p.replaceAll(HOLE, '');
    if (!shown || shown.startsWith('-') || shown.startsWith('/dev/') || /^[a-z]+:\/\//u.test(shown)) return;
    const turns = perTurn(p);
    if (turns) { turns.forEach(add); return; }
    const h = p.match(/\0([^\0]*)\0/u);
    // prefix: the absolute folder the write is known to be under ('' when nothing is known), so the hook can tell
    // which repositories it could land in: `/tmp/x/$D/f` is under /tmp/x, `$OUT/f` anywhere.
    // A path that starts with one mktemp makes is a new name in that folder (fresh: nothing can be below it yet).
    if (h) {
      const u = holes.get(h[1]);
      const made = p.startsWith(HOLE) && u?.under != null ? (isAbsolute(u.under) ? u.under : state.base != null ? resolve(state.base, u.under) : null) : null;
      // direct: what is not known sits inside the file's own name, after known letters of it (`out-$k.txt`), so the
      // file is in the prefix folder itself, not below it. A part that starts a name (`/s/$r`, `$n.txt`) may hold a
      // whole path and is not direct.
      const q = p.replace(/\0[^\0]*\0/gu, HOLE);
      const lastSlash = q.lastIndexOf('/');
      const direct = !made && q.indexOf(HOLE) > lastSlash + 1;
      // within: what is not known sits inside one folder name of the path, between known letters (`/tmp/zz-$r/f`): the
      // write is below a folder of `dir` whose name starts with `pre` and ends with `post`, not below any folder of dir
      // (2026-11-13: the hook walked all of /tmp for it, 12 s, and asked about every repository there).
      const first = q.indexOf(HOLE);
      const last = q.lastIndexOf(HOLE);
      const from = q.lastIndexOf('/', first) + 1;
      const to = q.indexOf('/', last);
      const dir = !made && from > 0 && to > last && !q.slice(first, last).includes('/') && (isAbsolute(q) || state.base != null) ? knownPrefix(q.slice(0, from)) : '';
      const within = dir ? { dir, pre: q.slice(from, first), post: q.slice(last + 1, to) } : null;
      const known = made ? `${made.replace(/\/$/u, '')}/` : knownPrefix(p.slice(0, p.indexOf(HOLE)));
      // A `..` after what is not known climbs from the folder known before it, as that part may be empty: `sub/$X/../f`
      // may be ./f, so it is under the folder above sub, and neither fresh, direct nor within (until 2026-11-15 it was
      // under sub/, and `$(mktemp -d)/../f` a new name).
      // A name mktemp makes is one folder in `made`, so its first `..` comes back to made.
      const ups = upsAfter(q);
      if (ups) {
        missing({ part: u?.part ?? h[1], word: shown, why: u?.why ?? 'it is not known before the command runs', prefix: climb(known, ups - (made ? 1 : 0)) });
        return;
      }
      missing({ part: u?.part ?? h[1], word: shown, why: u?.why ?? 'it is not known before the command runs', prefix: known, ...(made ? { fresh: true } : {}), ...(direct ? { direct: true } : {}), ...(within ? { within } : {}) });
      return;
    }
    if (p === '~' || p.startsWith('~/')) p = join(homedir(), p.slice(1));
    const relativeUnknown = () => missing({ part: state.why?.part ?? 'cd', word: p, why: state.why?.why ?? 'the folder it is relative to is not known', prefix: state.why?.prefix ?? '', ...(state.why?.fresh ? { fresh: true } : {}) });
    // A glob writes the files it matches (`sed -i ... src/*.js`): one * in the last part is expanded, anything wider
    // or a brace list is left out rather than named as a file called `*.js`.
    if (/[*?[{]/u.test(p)) { if (isAbsolute(p)) return; if (state.base == null) relativeUnknown(); else glob(p).forEach((f) => addFound(resolve(state.base, f))); return; }
    if (isAbsolute(p)) addFound(p);
    else if (state.base != null) addFound(resolve(state.base, p));
    else relativeUnknown();
  };
  // w: a word a removal or a move names (rm, unlink, git rm, mv, git mv), added as add does.
  const takeAway = (w) => { removing = true; try { add(w); } finally { removing = false; } };
  // Where relative paths start, and what the variables are, after some shell text (here-documents already taken out
  // of it). A cd or an assignment inside ( ) ends at its `)`.
  const stateAt = (text) => { const st = start(); return eachCommand(text, st, (p, raw, how) => follow(st, opening(raw), how)); };
  // Shell text read inside this command (a here-document or a `bash -c` string), from where it runs and with the
  // variables it sees.
  const inner = (text, innerVars) => {
    const r = shellWrites(text, state.base, { vars: innerVars, why: state.why });
    takeIn(r);
    r.unknown.forEach(missing);
    r.repos.forEach((x) => repos.add(x));
    worktrees.push(...(r.worktrees ?? []));
  };
  // A string run as commands, by eval (this shell, all its variables) or `bash -c` (a new shell). One holding a part
  // known only when the command runs (`eval "$(cat <<E ...)"`, `bash -c "$X"`) is not read: what it writes is given as
  // not known, with why. Until 2026-11-14 eval's string was not read at all and such a string read as no commands, so
  // their writes were missed in silence (review of #211).
  const runString = (text, by, innerVars) => {
    if (!text.includes(HOLE)) { inner(text, innerVars); return; }
    // A loop variable over a literal list (`for c in 'echo > a' 'echo > b'; do bash -c "$c"`): each string is read.
    const turns = perTurn(text);
    if (turns) { turns.forEach((t) => inner(t, innerVars)); return; }
    const h = text.match(/\0([^\0]*)\0/u);
    missing({ part: holes.get(h[1])?.part ?? h[1], word: `${by} ${text.replaceAll(HOLE, '')}`, why: `${by} runs it as commands, and it is known only when the command runs`, prefix: '' });
  };
  // A script file run by source, `.` or a shell, run as the command itself (`./build.sh`), or fed to a shell's stdin
  // (`bash < build.sh`) (w: its path, as dq gives it; by: what runs it; part: what the command said, `by w` unless
  // given): its text is not read, so what it writes is given as not known. A path that is not there runs nothing (bash
  // fails) and is quiet; a bare name a shell or source is given may be found in PATH (`path`), one read from stdin may
  // not. Run as the command, only a script (runsAsScript) is: a program such as /usr/bin/git is read by its name, as
  // any program is (`script`).
  // The file and the folder it runs in go with it when both are known (`ranFrom`; a bare name a shell is given is the
  // file in that folder when one is there, where bash looks before PATH), so the hook can tell a script outside every
  // repository, run outside them all, from one that may write into one (couldLandIn in src/cli.mjs).
  const runFile = (w, by, { part = null, path = true, script = false } = {}) => {
    if (!w) return;
    const p = w === '~' || w.startsWith('~/') ? join(homedir(), w.slice(1)) : w;
    let file = null;
    if (!p.includes(HOLE) && (isAbsolute(p) || state.base != null)) {
      const at = isAbsolute(p) ? p : resolve(state.base, p);
      if (p.includes('/') || !path) {
        if (!existsSync(at) || (script && !runsAsScript(at))) return;
        file = at;
      } else if (existsSync(at)) file = at;
    }
    const shown = w.replaceAll(HOLE, '');
    missing({ part: part ?? `${by} ${shown}`, word: shown, why: `${by} runs it, and readfirst does not read the file's text`, prefix: '', ...ranFrom(file) });
  };
  const ranFrom = (file) => (file && state.base != null ? { script: file, runsIn: state.base } : {});
  // Code from -c / -e, a here-document or a script file (part: what ran it; why: what to say when a write is not
  // known): the targets of its write calls (codeTargets). A write whose target is not read is not known, whatever else
  // is named. Until 2026-11-15 code from -c, -e or a here-document fell back to the paths it names that exist, and was
  // not known only when that named nothing: `node -e` code that imported one file and wrote computed paths named the
  // imported file, and a write next to a named path was silent (in this session's transcript the fallback was right in
  // 1 command of 4 where it made a difference). `expands` (a here-document under a tag not quoted): bash expands `$`
  // and backticks in the body before the code runs, so a literal target holding one is not known, never that text.
  // Only code counts (runner: what runs it): a write inside a string or a comment is data (lex, the one reader of
  // code, with Python's rules for python, ruby and perl and JavaScript's for the rest). A test file holds commands as
  // data, and `node -e` code quoting `open('e' + 'x', 'w')` named a file it held the path of (2026-11-14).
  // The code inside a template's `${ }` or an f-string's `{ }` is code too (lex marks it 'p'): a write there was
  // missed in silence (review of #222). `read` (a script file read before in this command) keeps its marks; `from` (a
  // script file's: ranFrom) goes with a write it cannot place.
  const codeWrites = (code, runner, args, part, why, { read = null, expands = false, from = {} } = {}) => {
    const marks = read?.marks ?? lex(code.split('\n'), /^(?:python|ruby|perl)/u.test(runner) ? 'py' : 'js').map((r) => r.mark).join('\n');
    if (read) read.marks = marks;
    const inCode = (i) => marks[i] === 'c' || marks[i] === 'p';
    // Its writes into a temporary folder are left out (withoutTempWrites). Each other write call it
    // finds by its brackets (CODE_WRITES' open( misses `open(os.path.join(a, b), 'w')`) names its target when that is
    // a literal or a name assigned one, and is not known otherwise, as is a write codeTargets cannot place.
    // A name assigned a literal names it only when each of its assignments is one (`p = 'x'` then `p = f()` is not
    // known); a write whose mode is not a literal (`unsure`) is not known.
    // What a file gives for its arguments, in the folder it runs from, is worked out once per command (`read.given`):
    // the temporary-folder pass (scopes) took about 35 ms each time, so 60 runs of one 741 KB script took 3.7 s on
    // Node 20 (CI on be7fbaf), against a test's 3 s.
    const key = `${state.base}\0${expands}\0${args.join('\0')}`;
    let result = read?.given?.get(key);
    if (!result) {
      const t = read?.temp ?? withoutTempWrites(code, inCode, /^(?:python|ruby|perl)/u.test(runner) ? 'py' : 'js');
      if (read) read.temp = t;
      let open = false;
      const names = codeTargets(t.code, { args, glob, unresolved: () => { open = true; }, fallback: false, inCode }).filter((v) => {
        if (expands && /[$`]/u.test(v)) { open = true; return false; }
        return true;
      });
      // A literal, or a pathlib path made of one (`Path('p.txt')`, `pathlib.Path('p.txt')`, `pl.Path('p.txt')` after
      // `import pathlib as pl`): the receiver of `.write_text(` is the path, as codeTargets reads it (review of #240:
      // every pathlib write was also not known).
      const plain = new RegExp(String.raw`^${LIT}$`, 'u');
      const path = new RegExp(String.raw`^(?:[A-Za-z_]\w*\.)?Path\(\s*${LIT}\s*\)$`, 'u');
      const lit = { [Symbol.match]: (v) => v.match(plain) ?? v.match(path) };
      for (const { target, unsure } of t.others) {
        if (unsure) { open = true; continue; }
        const l = target.match(lit);
        const id = target.match(/^[A-Za-z_$][\w$]*$/u)?.[0];
        const n = id?.replace(/\$/gu, '\\$');
        // Assignments in code only: ` p = f(x)` inside a string is data (a python here-document holding JavaScript made
        // its `open(p, 'w')` not known until 2026-11-15).
        const all = id ? [...t.code.matchAll(new RegExp(String.raw`(?:^|[^\w$.])${n}\s*(?:[-+*/%|&^]|\*\*|\/\/)?=(?![=>])\s*([^;\n]*)`, 'gmu'))].filter((m) => inCode(m.index + m[0].indexOf(id))).map((m) => m[1].trim()) : [];
        const literals = all.map((v) => v.match(lit)?.[2]).filter((v) => v !== undefined);
        const given = l ? [l[2]] : all.length && literals.length === all.length ? literals : null;
        if (given && expands && given.some((v) => /[$`]/u.test(v))) open = true;
        else if (given) names.push(...given);
        else if (!(ARGV.test(target) && args.length)) open = true;
      }
      result = { names, open };
      if (read) (read.given ??= new Map()).set(key, result);
    }
    result.names.forEach(add);
    if (result.open) missing({ part, word: part, why, prefix: '', ...from });
  };
  // A script file python, node, ruby, perl, deno or bun runs (w: its path as dq gives it; rest: its arguments): its
  // text is read as code from -c or -e is (codeTargets: the targets of its write calls, the script's own arguments
  // for sys.argv / process.argv), without -c's fallback to the paths it names that exist. One with a write call whose
  // target none of those names writes where it is known only when it runs: not known, with why. One with no write call writes nothing readfirst can see (writes made by
  // the modules it imports are not read). A path not there runs nothing and is quiet; one known only when the
  // command runs, or relative where the folder is not known, is not known; one past SCRIPT_BYTES is not read and not
  // known. Until 2026-11-14 `node build.mjs` and `python3 gen.py` were read as writing nothing. Unlike runFile, which
  // gives a shell script as not known without reading it, this reads the text.
  const runScript = (cmd, w, rest) => {
    const shown = w.replaceAll(HOLE, '');
    const part = `${cmd} ${shown}`;
    if (w.includes(HOLE) || (!isAbsolute(w) && state.base == null)) {
      missing({ part, word: shown, why: `${cmd} runs that file, and which file it is is known only when the command runs`, prefix: '' });
      return;
    }
    const at = isAbsolute(w) ? w : resolve(state.base, w);
    let size;
    try { const st = statSync(at); if (!st.isFile()) throw new Error('no file'); size = st.size; } catch {
      if (existsSync(at)) missing({ part, word: shown, why: `${cmd} runs what is in that folder, and readfirst does not read it`, prefix: '' });
      return;
    }
    const from = ranFrom(at);
    if (size > SCRIPT_BYTES) { missing({ part, word: shown, why: `${cmd} runs that file, over ${SCRIPT_BYTES} bytes, and readfirst does not read one that large`, prefix: '', ...from }); return; }
    // Each file is read and lexed once per command, and the files one command reads come to SCRIPTS_BUDGET bytes at
    // most: one command running a 750 KB script 60 times read it 60 times, 7.9 s of the hook's 15 (review of #222).
    const lang = /^(?:python|ruby|perl)/u.test(cmd) ? 'py' : 'js';
    let read = scriptsRead.get(`${lang}\0${at}`);
    if (!read) {
      if (scriptBytes + size > SCRIPTS_BUDGET) { missing({ part, word: shown, why: `${cmd} runs that file, and the files this command runs come to over ${SCRIPTS_BUDGET} bytes, more than readfirst reads for one command`, prefix: '', ...from }); return; }
      let code;
      try { code = readFileSync(at, 'utf8'); } catch { missing({ part, word: shown, why: `${cmd} runs that file, and readfirst could not read it`, prefix: '', ...from }); return; }
      scriptBytes += size;
      read = { code, marks: null };
      scriptsRead.set(`${lang}\0${at}`, read);
    }
    codeWrites(read.code, cmd, rest.filter((a) => !a.startsWith('-')), part, `${cmd} runs that file, and it writes files whose names are known only when it runs`, { read, from });
  };
  const scriptsRead = new Map();
  let scriptBytes = 0;
  const exportedOnly = (v) => new Map([...v].filter(([, x]) => x.exported));
  // The text of a file a command reads (a patch), as dq gives its path: null when it is not there, cannot be read, or
  // is known only when the command runs.
  const readText = (w) => {
    if (!w || w.includes(HOLE) || (!isAbsolute(w) && state.base == null)) return null;
    try { return readFileSync(isAbsolute(w) ? w : resolve(state.base, w), 'utf8'); } catch { return null; }
  };
  // A patch applied to the files it names (by: what applies it; text: the patch, null when it is not read; strip: the
  // -p count, undefined when the command gives none; dir: the folder the paths are under). Without -p, patch reads a
  // name in ways that depend on which files are there, and a patch not read names nothing: either is not known, with
  // why, under where the command runs.
  const applyPatch = (by, text, strip, dir) => {
    const under = folderUnder(dir);
    if (text == null) { missing({ part: by, word: by, why: `${by} changes the files the patch names, and readfirst does not read the patch`, prefix: under }); return; }
    if (strip === undefined) { missing({ part: by, word: by, why: `${by} without -p takes the names in the patch in ways that depend on the files there`, prefix: under }); return; }
    diffPaths(text, strip).forEach((p) => add(foldDirs([dir, p])));
  };
  // A git command that changes tracked files the command does not name (sub: the subcommand; rest: its words; dir:
  // where it runs, as `-C` gives it): merge, rebase, pull, cherry-pick, revert, am, a stash put back (pop, apply,
  // branch) or made (push, save, or no subcommand: it puts the files back as they were), reset --hard / --merge /
  // --keep, clean -f, and a checkout or switch to another commit. Which files is known only when it runs: not known,
  // under the repository. A checkout that only makes a branch where HEAD is (`checkout -b x`, `switch -c x`), and
  // `stash list`, `show`, `drop` or `clear`, change no file. Until 2026-11-14 none of these was read.
  const gitMoves = (sub, rest, dir) => {
    const words = rest.filter((w) => !w.startsWith('-'));
    const flag = (re) => rest.some((w) => re.test(w));
    let moves = false;
    if (/^(?:merge|rebase|pull|cherry-pick|revert|am)$/u.test(sub)) moves = !flag(/^--(?:abort|quit|show-current-patch)$/u);
    else if (sub === 'stash') moves = !/^(?:list|show|drop|clear|create|store)$/u.test(words[0] ?? '');
    else if (sub === 'reset') moves = flag(/^--(?:hard|merge|keep)$/u);
    else if (sub === 'clean') moves = flag(/^(?:-[a-zA-Z]*f[a-zA-Z]*|--force)$/u) && !flag(/^(?:-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/u);
    else if (sub === 'checkout' || sub === 'switch') {
      if (rest.includes('--')) return;
      const make = rest.findIndex((w) => /^(?:-[bBc]|-C|--orphan|--create|--force-create)$/u.test(w));
      const others = rest.filter((w, k) => !w.startsWith('-') && !(make >= 0 && k === make + 1));
      // A checkout of words that are files names those files (gitPaths, above); a word that is no file is a commit.
      const commits = sub === 'checkout' ? others.filter((w) => !here(foldDirs([dir, w]))) : others;
      moves = commits.length > 0 || (rest.includes('-') && make < 0);
    }
    if (!moves) return;
    const part = `git ${sub}`;
    const under = folderUnder(dir);
    // `moves`: a move between commits (all of these but clean, which takes away files where they are): the hook shows
    // it without refusing (refuses in src/cli.mjs), since it can name no file to read first.
    missing({ part, word: part, why: `${part} changes the tracked files it brings, known only when it runs`, prefix: under, ...(sub === 'clean' ? {} : { moves: true }) });
  };
  // cp, mv and install write what lands at their destination: the destination itself, or, when it is a folder, each
  // source's name in it (`cp x src/` writes src/x). The destination is a folder with -t, with more than one source,
  // when it ends in `/` or when it is a folder here; -T (--no-target-directory) makes it the file whatever it is. Until
  // 2026-11-16 a folder was named as the folder, so `cp a.js src/` over a file the map holds went through the gate. mv
  // takes its sources away as rm does: `mv a.txt b.txt` named only b.txt until 2026-11-15, so a file the map holds was
  // moved off without its notes. With a backup (backupSuffix) a file there already that one lands on is kept under its
  // name and the suffix: `cp -b a b` writes b~ when b is there, `mv -b a d` writes d/a~ when d/a is. A source that is a
  // folder (`cp -r sub d`) is named as the folder it makes (d/sub); the files copied below it are not looked up.
  // `install -d` makes each folder it is given.
  const isFolder = (w) => { try { return (isAbsolute(w) || state.base != null) && statSync(isAbsolute(w) ? w : resolve(state.base, w)).isDirectory(); } catch { return false; } };
  const copies = (cmd, args, o) => {
    const files = o.files.map(operand);
    if (cmd === 'install' && flagGiven(args, OPTIONS[cmd], 'd', 'directory')) { files.forEach(add); return; }
    const into = o.values.t ? operand(o.values.t.at(-1)) : files.at(-1);
    const sources = o.values.t ? files : files.slice(0, -1);
    // mv's sources and what lands where they go are writes no edit tool makes (noEditTool); a backup it keeps is a file
    // written.
    if (cmd === 'mv') sources.forEach(takeAway);
    const folder = !flagGiven(args, OPTIONS[cmd], 'T', 'no-target-directory') && (Boolean(o.values.t) || sources.length > 1 || into.endsWith('/') || isFolder(into));
    // operand after join: join takes the ./ off `./-d`, and add() would leave out `-d/a.txt`.
    const targets = folder ? sources.map((s) => operand(join(into, basename(s)))) : [into];
    targets.forEach(cmd === 'mv' ? takeAway : add);
    const backup = backupSuffix(args, OPTIONS[cmd]);
    if (backup == null) return;
    for (const target of targets) {
      if (!here(target)) continue;
      if (backup.suffix !== undefined) { add(`${target}${backup.suffix}`); continue; }
      // A numbered backup: a new name beside the target, known only when the command runs (review of #239: it was left
      // out in silence).
      const at = isAbsolute(target) ? target : resolve(state.base, target);
      missing({ part: `${cmd} --backup=numbered`, word: `${target}.~N~`, why: `${cmd} keeps ${target} as ${target}.~N~, and N is known only when the command runs`, prefix: `${dirname(at)}/`, direct: true });
    }
  };
  // npm, pnpm and yarn. Installing, adding, removing or updating packages writes the lock file (package-lock.json,
  // pnpm-lock.yaml, yarn.lock), package.json when the command names packages, and node_modules: given as not known,
  // with what it writes, and `moves`, so the hook shows it without refusing (it could name no file to read first; the
  // Stop hook checks what changed). `npm ci` writes node_modules only: the same. `npm version` and `npm pkg
  // set|delete|fix` write package.json (and npm version the lock file): named. The folder: --prefix (npm), -C / --dir
  // (pnpm), --cwd (yarn), or where the command runs; options that take a value (-w, --workspace, --filter, ...) are
  // skipped with it (`npm -w pkg install x` took pkg for the subcommand, review of #225).
  const LOCKS = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock' };
  const PKG_VALUES = /^(?:-w|--workspace|--filter|-F|--registry|--tag|--cache|--userconfig|--loglevel|--omit|--include|--save-prefix)$/u;
  const packages = (cmd, args) => {
    let dir = '.';
    const words = [];
    for (let i = 0; i < args.length; i++) {
      const w = args[i];
      const m = w.match(/^--(prefix|dir|cwd)=(.*)$/u);
      if (m) { dir = m[2]; continue; }
      if (/^(?:--prefix|--dir|--cwd|-C)$/u.test(w)) { dir = args[++i] ?? '.'; continue; }
      if (PKG_VALUES.test(w)) { i++; continue; }
      if (!w.startsWith('-')) words.push(w);
    }
    const [sub, ...named] = words;
    if (cmd === 'npm' && (sub === 'version' || (sub === 'pkg' && /^(?:set|delete|fix)$/u.test(named[0] ?? '')))) {
      add(join(dir, 'package.json'));
      if (sub === 'version') add(join(dir, LOCKS.npm));
      return;
    }
    if (!(sub === undefined && cmd === 'yarn') && !/^(?:install|i|ci|add|uninstall|un|remove|rm|update|up|upgrade)$/u.test(sub ?? '')) return;
    const what = sub === 'ci' ? 'node_modules' : `${LOCKS[cmd]}${named.length || /^(?:uninstall|un|remove|rm)$/u.test(sub ?? '') ? ', package.json' : ''} and node_modules`;
    const part = `${cmd}${sub ? ` ${sub}` : ''}`;
    const under = folderUnder(dir);
    missing({ part, word: part, why: `${part} writes ${what}, as the packages it installs make it`, prefix: under, moves: true });
  };
  // find (raw: its words after the name as written, without redirects; args: the same as dq gives them). The command
  // after each -exec, -execdir, -ok or -okdir, up to its `;` (or a `+` after `{}`), runs for each file find finds:
  // it is read as commands, by a program, so with the exported variables only, once for each folder find starts from
  // (the words before its first test or action; `.` with none). Each `{}` is a file under that folder, known only
  // when it runs (`FOUND`, whose why names it), so a write to it is not known, under that folder. -execdir and
  // -okdir run the command in the found file's own folder, below the start: a relative path there is not known,
  // under the start. -fprint, -fprint0, -fprintf and -fls write the file after them. Until 2026-11-14 find's
  // commands were not read: `find . -name '*.md' -exec sed -i s/a/b/ {} \;` wrote and nothing was said.
  const findRun = (raw, args) => {
    // -H, -L, -P, -O<n> and -D <list> come before the starts (`find -L /x -exec …`: the start was taken to be `.`,
    // review of #223).
    let lead = 0;
    while (lead < args.length && /^-(?:[HLP]|O\d*|D)$/u.test(args[lead])) lead += args[lead] === '-D' ? 2 : 1;
    // A `--` after them ends the options (`find -L -- /x -exec …`, review of edb0e8f).
    if (args[lead] === '--') lead++;
    let first = args.findIndex((w, k) => k >= lead && /^[-(!),]/u.test(w) && w !== '-');
    if (first < 0) first = args.length;
    const roots = first > lead ? raw.slice(lead, first) : ['.'];
    // A start that is a file is the one file find finds there: `{}` is that path (`find z.md -exec cp {} {}.f \;`
    // writes z.md.f, review of #223).
    const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
    const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
    for (let i = first; i < args.length; i++) {
      if (/^-(?:fprint0?|fls|fprintf)$/u.test(args[i])) { if (args[i + 1] !== undefined) add(args[i + 1]); i += args[i] === '-fprintf' ? 2 : 1; continue; }
      if (!/^-(?:exec|execdir|ok|okdir)$/u.test(args[i])) continue;
      let j = i + 1;
      while (j < args.length && args[j] !== ';' && !(args[j] === '+' && args[j - 1] === '{}')) j++;
      const inDir = /dir$/u.test(args[i]);
      for (const root of roots) {
        const rootText = dq(root);
        // A start known only when the command runs is written as it was (`$D`): what it holds stays not known.
        const startAt = rootText.includes(HOLE) || state.base == null ? null : resolve(state.base, rootText);
        const one = startAt != null && isFile(startAt);
        const at = rootText.includes(HOLE) ? `${root}/` : quote(`${rootText.replace(/\/+$/u, '')}/`);
        const each = one ? quote(inDir ? `./${rootText.split('/').pop()}` : rootText) : inDir ? `'./'"$${FOUND}"` : `${at}"$${FOUND}"`;
        const text = args.slice(i + 1, j).map((w, k) => (w.includes(HOLE) ? raw[i + 1 + k] : w.split('{}').map(quote).join(each))).join(' ');
        const vars = exportedOnly(state.vars);
        vars.set(FOUND, { value: null, why: `${args[i]} runs it for each file find finds, known only when it runs`, part: '{}', exported: true });
        const r = inDir && one
          ? shellWrites(text, dirname(startAt), { vars, why: state.why })
          : inDir
            ? shellWrites(text, null, { vars, why: { part: `find ${args[i]}`, why: `${args[i]} runs it in the folder of each file find finds, known only when it runs`, prefix: startAt ? `${startAt.replace(/\/$/u, '')}/` : '' } })
            : shellWrites(text, state.base, { vars, why: state.why });
        takeIn(r);
        // What it gives is shown as the command was written: `{}` again, with the start folder put before it, never
        // FOUND (`node ./$__readfirst_found_file` was the part of `find . -exec node {} \;`, review of #222).
        const before = inDir ? './' : rootText.includes(HOLE) ? `${root}/` : `${rootText.replace(/\/+$/u, '')}/`;
        const shown = (v) => (typeof v === 'string' ? v.replaceAll(`${before}$${FOUND}`, '{}').replaceAll(`\${${FOUND}}`, '{}').replaceAll(`$${FOUND}`, '{}') : v);
        r.unknown.forEach((u) => missing(Object.fromEntries(Object.entries(u).map(([k, v]) => [k, shown(v)]))));
        r.repos.forEach((x) => repos.add(x));
      }
      i = j;
    }
  };
  // awk (args: its words after the name, as dq gives them; options read by options() with OPTIONS.awk): the program
  // is the first word that is no option, or the text of each -f / --file / -E file (one not there runs nothing and is
  // quiet; one whose path is known only when the command runs is not known). What it writes and runs is read from the
  // program (awkOutputs): a file it names is written where the command runs, a command it hands to sh is read as
  // `sh -c` would be, and either known only when the program runs is not known, with why. gawk's `-i inplace` writes
  // back each input file it is given (operands that are not NAME=value assignments).
  const awkRun = (cmd, args) => {
    const o = options(args, OPTIONS.awk);
    const progs = [...(o.values.f ?? []), ...(o.values.E ?? [])];
    const operands = progs.length ? o.files : o.files.slice(1);
    const texts = progs.length || !o.files.length ? [] : [o.files[0]];
    for (const path of progs) {
      if (path.includes(HOLE) || (!isAbsolute(path) && state.base == null)) {
        missing({ part: `${cmd} -f ${path.replaceAll(HOLE, '')}`, word: path.replaceAll(HOLE, ''), why: `${cmd} runs the program in that file, and where it is is known only when the command runs`, prefix: '' });
        continue;
      }
      try { texts.push(readFileSync(isAbsolute(path) ? path : resolve(state.base, path), 'utf8')); } catch { /* not there: awk runs nothing */ }
    }
    for (const prog of texts) {
      for (const out of awkOutputs(prog)) {
        const shown = out.expr.replaceAll(HOLE, '');
        if ('file' in out) {
          if (out.file != null) add(out.file);
          else missing({ part: `${cmd}: > ${shown}`, word: shown, why: `${cmd} writes to the file the program names, known only when it runs`, prefix: '' });
        } else if (out.run != null) runString(out.run, `${cmd}'s sh`, exportedOnly(state.vars));
        else missing({ part: `${cmd}: ${shown}`, word: shown, why: `${cmd} hands sh a command the program makes, known only when it runs`, prefix: '' });
      }
    }
    if ((o.values.i ?? []).some((v) => /^inplace(?:\.awk)?$/u.test(v))) operands.filter((w) => !/^[A-Za-z_]\w*=/u.test(w) && w !== '-').forEach(add);
  };
  // Here-documents: their body is code (its write calls name their targets) or data (only the redirect counts).
  // Their paths start where the commands before them moved to: `cd repo && python3 - <<E` writes in repo (2026-11-08:
  // the hook showed another repository's notes for a relative path after a cd).
  // A backslash at the end of a line continues the command on the next one (`sed -i \\` + newline + `-e ... f`): hereDocs
  // takes both characters out where bash does (not in '...', a comment or a body under a quoted tag). They were read as
  // a space first, so in `echo a\\` + newline + `#b > f` the word a#b became a comment and the write was lost (review of
  // #202, 2026-11-14), and then taken out everywhere first, so `# note \\` took the next line into the comment.
  // hereDocs gives each here-document with where it opens in the text without bodies (`at`) and where its line starts.
  const { text: bare, docs } = hereDocs(String(command ?? ''));
  // Each here-document is read where bash expands it: right before its command runs, with the folder and variables
  // where that command stands, not after its own words (`cd a <<E` expands the body before cd runs) and, in a $( ),
  // backticks or ( ), with those inside it (`x=$(cd s; cat <<E` expands it in s). The walk of the segments below reads
  // it when it reaches its mark. Until 2026-11-14 a walk of its own found the state before each command, and one in a
  // $( ) got the state outside it; before that, the text before each document was walked again (stateAt), so n of them
  // took time by the square: 4,000 `cat <<E` took 13 s, near the hook's 15 (readfirst review).
  const isRunner = (w) => RUNNER.test(w.split('/').pop());
  // runner: the command it feeds, as dq gives it, when that is a runner standing before the document (in
  // `node x.mjs; cat > f <<E` it goes to cat, 2026-11-08); args: the script's arguments.
  const readDoc = ({ quote, body }, runner, args) => {
    // A shell fed a here-document runs its body as commands: read them as commands. With a quoted tag (<<'E') the
    // body is read by that shell alone, which sees only exported variables; without, the outer shell expands it first.
    const fed = runner != null && SHELLS.test(runner.split('/').pop());
    if (fed) inner(body, quote ? exportedOnly(state.vars) : state.vars);
    // Code fed to a runner is read whole, as a script file is: CODE_WRITES on the body missed `open(os.path.join(a, b),
    // 'w')` before codeWrites saw it.
    else if (runner != null) { const by = `${runner.split('/').pop()} <<`; codeWrites(body, runner.split('/').pop(), args, by, `${by} runs code that writes files whose names are known only when it runs`, { expands: !quote }); }
    // With a tag not quoted, the shell expands the body before the command gets it: each $( ) and backtick in it runs,
    // as a subshell where the command stands (`cat <<E` with `$(echo > f)` in its body makes f; nothing was named
    // until 2026-11-14). A shell fed the body reads them with its commands (above).
    if (!quote && !fed) { const subs = docSubstitutions(body); if (subs.length) inner(subs.join('\n'), state.vars); }
  };
  const mark = docs.length ? docMark(bare) : null;
  const marked = [];
  if (mark) {
    // The text with a mark where each here-document opens (` N `, N its number: hereDocs left a space there),
    // walked by the segments below: a mark is a word of the command, read by docsIn and taken out of what else reads it.
    // In a $( ), backticks or <( ) it is in the body lift took out, read when the body is (after the command, from a
    // copy of the state where the substitution stood, its own cds followed).
    let from = 0;
    docs.forEach((d, k) => { marked.push(bare.slice(from, d.at), ` ${mark}${k} `); from = d.at + 1; });
    marked.push(bare.slice(from));
  }
  const done = new Set();
  const markWord = mark ? new RegExp(`${mark}\\d+`, 'gu') : null;
  // A segment's text without its marks.
  const unmark = (t) => (mark && t.includes(mark) ? t.replace(markWord, ' ') : t);
  // The here-documents a command opens (raw: its words as written, with their marks), read with the state the walk has
  // there: the one before the command. The script's arguments are its words after the runner, before the mark or after
  // it (`python3 - <<E x1`: sys.argv[1] is x1, missed until 2026-11-14), that are not options, the script itself ('-')
  // or a redirect and its target. Each command's words are read once for all its marks (n on one line: review of #206).
  const docsIn = (raw) => {
    if (!mark || !raw.some((w) => w.startsWith(mark))) return;
    const plain = raw.filter((w) => !w.startsWith(mark));
    const said = plain.map(dq);
    const run = said.findIndex(isRunner);
    const args = run < 0 ? [] : withoutRedirects(plain.slice(run + 1)).map(dq).filter((w) => w !== '-' && !w.startsWith('-'));
    let before = 0;
    for (const w of raw) {
      if (!w.startsWith(mark)) { before++; continue; }
      const k = Number(w.slice(mark.length));
      if (done.has(k) || !docs[k]) continue;
      done.add(k);
      readDoc(docs[k], run >= 0 && run < before ? said[run] : null, args);
    }
  };
  const shell = withoutComments(mark ? marked.join('') : bare);
  Object.assign(state, start()); // the segments below follow the cds and assignments again themselves
  // Redirects anywhere in a segment, not 2> or >&, and not a > inside quotes (an arrow `=>` in node -e "..." code
  // is not a redirect): quoted text is blanked to find them, the target is read from the segment itself. &> and &>>
  // (stdout and stderr to a file) write too; the & before them once kept &> out.
  // 2> err.log, 1> out and >| write too (the digit and the | are part of the operator); 2>&1 and >&2 do not.
  // Every operator of OPERATOR in the code of the segment (blank: not in quotes), glued to a word or not.
  // >&, with a number or - after it (`2>&1`, `>&2`, `>&-`), copies or closes a descriptor; with a word after it and no
  // number before it (`>&log`) it writes that file, as &> does; after a number (`2>&log`) the shell stops with
  // "ambiguous redirect" and writes nothing.
  // A segment the shell cannot parse writes nothing: digits glued right after a < or > are a descriptor where a target
  // was due (`echo a>1>f`, `cat<1>h`: "syntax error near unexpected token `1'"), and a > with no target after it.
  // (bash then runs none of the command, not only this segment: that is not read here.)
  const redirects = (segment) => {
    const b = blank(segment);
    const targets = [];
    for (let i = 0; i < b.length; i++) {
      if (b[i] === '\\') { i++; continue; }
      if (b[i] !== '<' && b[i] !== '>' && b[i] !== '&') continue;
      OPERATOR_AT.lastIndex = i;
      const op = OPERATOR_AT.exec(b)?.[0];
      if (!op) continue;
      let from = i;
      while (from > 0 && /\d/u.test(b[from - 1])) from--;
      const fd = from < i && (from === 0 || /[\s;&|()<>]/u.test(b[from - 1]));
      if (fd && from > 0 && /[<>]/u.test(b[from - 1])) return;
      i += op.length - 1;
      if (!op.includes('>')) continue; // <, <<, <<<, <&: read
      // A target ends at the ) that closes a $( ) (`"$(sort a > b.txt)"` writes b.txt) and at the next operator
      // (`>f3>f4`). Quoted parts and escaped characters run on in the word: `"$S"/f.txt`, `a\&b.js`.
      const t = segment.slice(i + 1).match(/^\s*((?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|\$\(\((?:[^()]|\([^()]*\))*\)\)|\$\((?:[^()]|\([^()]*\))*\)|[^\s;&|)<>'"\\])+)/u);
      if (!t && !/^\s*[)'"]/u.test(segment.slice(i + 1))) return;
      if (!t || (op === '>&' && (fd || /^(?:\d+|-|\$.*)$/u.test(t[1])))) continue;
      targets.push(t[1]);
    }
    targets.forEach((x) => add(dq(x)));
  };
  // how: { pipe, maybe } from howItRuns; piped: its stdin is the output of the command before it (after `|`).
  const writesIn = (segment, how, piped = false) => {
    const raw = words(segment);
    const opened = opening(raw);
    // Arithmetic and tests compare with > and <: `(( x > 0 ))`, `[[ a > b ]]` write nothing; (( )) may set variables.
    // After if, while and the like (opening keeps the (( on its word) and after time (`time (( x > 0 ))` named a file 0).
    let k = 0;
    while (opened[k] === 'time' || (k > 0 && opened[k] === '-p')) k++;
    if (/^(?:\(\(|\[\[)/u.test(opened[k] ?? '')) {
      if (opened[k].startsWith('((')) follow(state, opened.slice(k), how);
      // A redirect after its )) or ]] still writes: `(( n )) > f` and `[[ x ]] > f` make f (they were dropped).
      const b = blank(segment);
      const from = b.search(/\(\(|\[\[/u);
      const past = from < 0 ? -1 : b.startsWith('((', from) ? arithEnd(segment, from) : b.indexOf(']]', from) + 2;
      if (past > 1) redirects(segment.slice(past));
      return;
    }
    // A redirect writes first, with the folder and variables from before the command: `y="$(sort a > b.txt)"` writes
    // b.txt. cd and assignments then change what the commands after them see, and write nothing more.
    redirects(segment);
    // eval and source run in this shell, with its folder and variables: read before follow makes them not known.
    const before = unwrap(opened);
    const runs = unquote(before[0] ?? '').split('/').pop();
    if (runs === 'eval') runString(withoutRedirects(before.slice(1)).map(dq).join(' '), 'eval', state.vars);
    else if (runs === 'source' || runs === '.') runFile(withoutRedirects(before.slice(1)).map(dq)[0], runs);
    if (follow(state, opened, how)) return;
    const ws = unwrap(opened);
    const cmd = unquote(ws[0] ?? '').split('/').pop();
    const args = withoutRedirects(ws.slice(1)).map(dq);
    const files = args.filter((w) => !w.startsWith('-'));
    const o = OPTIONS[cmd] ? options(args, OPTIONS[cmd]) : null;
    // A long option that starts more than one of the tool's (`cp --p`: --parents or --preserve): the tool refuses the
    // command, and which option was meant, so what it would write, is not known (it was read as a file: `cp --p a d`
    // named d).
    if (o?.ambiguous.length) missing({ part: `${cmd} ${o.ambiguous[0]}`, word: `${cmd} ${o.ambiguous[0]}`, why: `${o.ambiguous[0]} starts more than one of ${cmd}'s long options, so ${cmd} refuses it and which was meant is not known`, prefix: '' });
    // sed and perl write only in place; the script is the first file argument unless -e/-f gave it.
    // With a suffix (`sed -i.bak`), each file is kept under its name and the suffix too.
    else if ((cmd === 'sed' || cmd === 'perl') && o.inPlace) {
      const edited = (o.script ? o.files : o.files.slice(1)).map(operand);
      const suffix = inPlaceSuffix(args, OPTIONS[cmd]);
      edited.forEach(add);
      if (suffix) edited.forEach((f) => add(`${f}${suffix}`));
    } else if (cmd === 'tee' || cmd === 'truncate') o.files.map(operand).forEach(add);
    // patch: the file named first, or, with none (`patch -p1 < fix.diff`, missed until 2026-11-14), the files the
    // patch it reads names. -d DIR (--directory) moves it into DIR before anything else, so every path it is given
    // (the file, -o, -i, a second operand: the patch) and every name in the patch is under DIR; a patch on stdin was
    // opened by the shell, where the command runs. Until 2026-11-15 -d was left out: `patch -d sub -p1 < fix.diff`
    // named a.txt where patch changed sub/a.txt, and `--directory sub` named sub as the file.
    // --dry-run, or any prefix patch takes for it (`--dry`), changes nothing (until 2026-11-15 only the whole word was
    // read so, and `--dry` named the files the patch would change); after `--` it is a file.
    else if (cmd === 'patch' && !o.given.includes('dry-run')) {
      // Each -d moves on from the folder the one before it moved to (`-d sub -d b` is sub/b), an absolute one from /
      // (review of #236: only the last was taken, so `-d sub -d b` named b/a.txt where patch changed sub/b/a.txt).
      const dir = foldDirs(o.values.d ?? []);
      const at = (w) => (isAbsolute(w) ? w : foldDirs([dir, w]));
      const file = o.files[0];
      if (o.values.o) add(at(o.values.o.at(-1)));
      else if (file !== undefined) add(at(file));
      else {
        const strip = o.values.p?.at(-1);
        const input = o.values.i?.at(-1);
        const text = input !== undefined ? readText(at(input)) : stdinFile(ws) ? readText(dq(stdinFile(ws))) : null;
        applyPatch('patch', text, strip === undefined || !/^\d+$/u.test(strip) ? undefined : Number(strip), dir);
      }
    }
    // touch and rm write (or take away) the files they are given; sort -o writes its output file.
    else if (cmd === 'touch' || cmd === 'rm' || cmd === 'unlink') o.files.map(operand).forEach(cmd === 'touch' ? add : takeAway);
    else if (cmd === 'sort' && o.values.o) add(operand(o.values.o.at(-1)));
    else if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') packages(cmd, args);
    else if (['cp', 'mv', 'install'].includes(cmd) && (o.values.t || o.files.length >= 2)) copies(cmd, args, o);
    else if (cmd === 'rsync' && (args.some((w) => w === '--dry-run' || /^-[a-zA-Z]*n[a-zA-Z]*$/u.test(w)) || /^(?:[\w.@-]+:|rsync:\/\/)/u.test(o.files.at(-1) ?? ''))) { /* a dry run or a remote destination */ }
    // rsync into a folder (more than one source, a destination ending in `/` or a folder here) writes each source's name
    // in it; a source ending in `/` copies what is in it, which is not looked up: the folder is named.
    else if (cmd === 'rsync' && o.files.length >= 2) {
      const into = operand(o.files.at(-1));
      const sources = o.files.slice(0, -1).map(operand);
      const folder = sources.length > 1 || into.endsWith('/') || isFolder(into);
      for (const s of sources) add(folder && !s.endsWith('/') ? operand(join(into, basename(s))) : into);
    }
    else if (cmd === 'git') {
      // git's own options before the subcommand: -C <dir> runs it in that folder, -c <k=v> and --no-pager change nothing.
      let i = 0;
      let dir = '.';
      const cs = []; // the -C folders as given, for foldDirs
      while (i < args.length && args[i].startsWith('-')) {
        if (args[i] === '-C') { cs.push(args[i + 1] ?? ''); i += 2; } else if (args[i] === '-c') i += 2; else i++;
      }
      // An absolute -C folder is where git runs, not a folder under this one: join made `git -C /w checkout -- f` a
      // write to ./w/f, which once variables were followed showed this repository's notes for a path that does not
      // exist (2026-11-13). One known only when it runs may be absolute too (foldDirs): `git -C a -C $X` was placed
      // under a/, and `git -C $X checkout -- ../f` named ./f, until 2026-11-15.
      dir = foldDirs(cs);
      if (/^(?:checkout|restore)$/u.test(args[i] ?? '')) gitPaths(args.slice(i), (w) => here(foldDirs([dir, w]))).forEach((p) => add(operand(foldDirs([dir, p]))));
      // A checkout the command makes (worktree add, clone, init): a write below it lands in a repository, though none
      // is there yet when the hook runs (`git worktree add $S/w-$rev` then a write into $S/w-$rev).
      const sub = args[i];
      const rest = args.slice(i + 1).filter((w, k, all) => !w.startsWith('-') && !/^-(?:b|B|-reason|-template|-separate-git-dir|-origin|o|-branch|-depth|c|-config)$/u.test(all[k - 1] ?? ''));
      const made = sub === 'worktree' && rest[0] === 'add' ? rest[1] : sub === 'clone' ? rest[1] ?? (rest[0] ?? '').replace(/\/$/u, '').split(/[/:]/u).pop().replace(/\.git$/u, '') : sub === 'init' ? rest[0] ?? '.' : undefined;
      // git apply writes the files its patches name (-p1 unless -p gives another; --directory puts them under a
      // folder); --check, --stat, --numstat, --summary and --cached write no file. A patch it reads from stdin is read
      // from the file there; from a pipe, it is not known.
      if (sub === 'apply') {
        const ap = args.slice(i + 1);
        if (!ap.some((w) => /^--(?:check|stat|numstat|summary|cached)$/u.test(w))) {
          const p = ap.find((w) => /^-p\d+$/u.test(w));
          const into = ap.find((w) => w.startsWith('--directory='))?.slice(12) ?? '';
          const patches = ap.filter((w, k) => !w.startsWith('-') && !/^-[pCx]$/u.test(ap[k - 1] ?? ''));
          const input = patches.length ? patches : stdinFile(ws) ? [dq(stdinFile(ws))] : [null];
          for (const f of input) applyPatch('git apply', f == null ? null : readText(f), p === undefined ? 1 : Number(p.slice(2)), foldDirs([dir, into]));
        }
      } else if (sub === 'rm' || sub === 'mv') {
        // git rm takes its paths away (not with --cached: the index only); git mv names where they were and go.
        const gr = args.slice(i + 1);
        if (!(sub === 'rm' && gr.includes('--cached')) && !gr.some((w) => /^(?:-n|--dry-run)$/u.test(w))) {
          const dd = gr.indexOf('--');
          const paths = gr.filter((w, k) => (dd >= 0 ? k > dd : !w.startsWith('-'))).map((p) => operand(foldDirs([dir, p])));
          // git mv into a folder (more than one source, or a folder here) puts each source's name in it, as mv does.
          const into = paths.at(-1);
          const folder = sub === 'mv' && paths.length >= 2 && (paths.length > 2 || into.endsWith('/') || isFolder(into));
          (folder ? [...paths.slice(0, -1), ...paths.slice(0, -1).map((p) => operand(join(into, basename(p))))] : paths).forEach(takeAway);
        }
      } else if (sub !== undefined) gitMoves(sub, args.slice(i + 1), dir);
      for (const m of made ? perTurn(made) ?? [made] : []) {
        const at = !m.includes(HOLE) && (state.base != null || isAbsolute(m)) ? resolve(state.base ?? '/', ...cs, m) : null;
        repos.add(at ?? (m.includes(HOLE) ? knownPrefix(m.slice(0, m.indexOf(HOLE))) : ''));
        if (at) madeAt.add(at);
      }
      // A worktree it adds is a checkout of the repository git runs in (`from`), on what its words say: -b/-B a new
      // branch, --detach (-d) the commit, else the commit or branch given, or with none the branch named as its folder
      // (the hook works out which: newWorktree in src/cli.mjs). Kept only when its folder, the folder git runs in and
      // those words are known in full: with a part not known, a write into it stays one readfirst cannot place.
      if (sub === 'worktree' && rest[0] === 'add' && made) {
        const words = args.slice(i + 1);
        const said = { branch: null, detach: false, places: [] };
        for (let k = words.indexOf('add') + 1; k < words.length; k++) {
          const w = words[k];
          if (w === '--') { said.places.push(...words.slice(k + 1)); break; }
          if (w === '-b' || w === '-B') said.branch = words[++k] ?? null;
          else if (/^-[bB]./u.test(w)) said.branch = w.slice(2);
          else if (w === '-d' || w === '--detach') said.detach = true;
          else if (w === '--reason') k++;
          else if (!w.startsWith('-')) said.places.push(w);
        }
        const [place, commit = null] = said.places;
        const lastAbsolute = cs.findLastIndex((c) => isAbsolute(c));
        const from = cs.some((c) => c.includes(HOLE)) ? null : state.base != null ? resolve(state.base, ...cs) : lastAbsolute >= 0 ? resolve(...cs.slice(lastAbsolute)) : null;
        if (place === made && from != null && ![place, commit, said.branch].some((v) => v?.includes(HOLE))) worktrees.push({ at: resolve(from, place), from, branch: said.branch, commit, detach: said.detach });
      }
    }
    // `bash -c '...'`, `sh -lc "..."`: the string is commands, read the same way, by a new shell that sees only the
    // exported variables (what "..." held was expanded before it started).
    else if (SHELLS.test(cmd) && args.findIndex((w) => /^-[a-z]*c[a-z]*$/u.test(w)) >= 0) {
      const script = args[args.findIndex((w) => /^-[a-z]*c[a-z]*$/u.test(w)) + 1];
      if (script !== undefined) runString(script, `${cmd} -c`, exportedOnly(state.vars));
    }
    // `bash x.sh`, `sh -e ./x.sh a`: the first word after the shell's options is a script file it runs. With none (or
    // -s) it reads its commands from stdin: a file (`bash < build.sh`) or the command before it in a pipeline
    // (`cat build.sh | sh`), whose text is not read either (a here-document fed to it is read: docsIn).
    // -n (read, run nothing), --version and --help run no commands at all.
    else if (SHELLS.test(cmd) && !args.some((w) => /^-[a-zA-Z]*n/u.test(w) || w === '--version' || w === '--help')) {
      const file = args.some((w) => /^-[a-zA-Z]*s/u.test(w)) ? undefined : shellScript(args);
      const input = file === undefined ? stdinFile(ws) : undefined;
      if (file !== undefined) runFile(file, cmd);
      else if (input !== undefined) runFile(dq(input), cmd, { part: `${cmd} < ${dq(input).replaceAll(HOLE, '')}`, path: false });
      else if (piped) missing({ part: `| ${cmd}`, word: cmd, why: `${cmd} runs the commands the command before it prints, and readfirst does not read them`, prefix: '' });
    }
    // A path in the command's place runs that file (`./build.sh`, `exec ./build.sh`): a script, as `bash x.sh` does.
    else if (cmd === 'find') findRun(withoutRedirects(ws.slice(1)), args);
    else if (AWKS.test(cmd)) awkRun(cmd, args);
    else if (RUNNER.test(cmd) && !SHELLS.test(cmd) && runnerScripts(cmd, args)) {
      const { scripts, rest } = runnerScripts(cmd, args);
      scripts.forEach((w) => runScript(cmd, w, rest));
    } else if (dq(ws[0] ?? '').includes('/')) runFile(dq(ws[0]), 'the command', { part: dq(ws[0]).replaceAll(HOLE, ''), script: true });
    // The code is the word after -c / -e as the shell gives it, read whole: CODE_WRITES on the command's raw text missed
    // python's `open('{}','w')` inside `find -exec`, whose quotes are written `'\''` there (2026-11-15).
    else if (RUNNER.test(cmd) && args.some((w) => w === '-c' || w === '-e')) {
      const i = args.findIndex((w) => w === '-c' || w === '-e');
      codeWrites(args[i + 1] ?? '', cmd, args.slice(i + 2).filter((w) => !w.startsWith('-')), `${cmd} ${args[i]}`, `${cmd} ${args[i]} runs code that writes files whose names are known only when it runs`);
    }
  };
  // A cd inside ( ) ends at its `)`, and a redirect after the `)` is the outer shell's: in
  // `cd a && (cd b && make) > log && echo x > f` log and f are in a. The cd once carried on past the `)`, so the hook
  // showed another repository's notes for a write in this one, and the `)` stuck to the last word made `f.txt)` the
  // file (2026-11-09).
  // Variables set inside ( ) end there too: in `(S=/a; ...); echo > $S/g` the second $S is not the command's.
  // The commands inside each $( ), backtick, <( ) and >( ) (lift) run in a subshell of their own, where the command
  // around them stands: each body is read after the command, from a copy of the state at that point, and what it
  // changes does not stay. One after another from a list, never by a call per level: thousands nested do not run out
  // of stack. Until 2026-11-14 the command was split at a ; or | inside them, so `(echo $(cd /a; pwd) > f)` and
  // `cp $(cat l; echo x) dest` lost their writes, and a > in them was read as the outer command's.
  const pending = [];
  const sub = (text) => { for (const id of bodiesIn(text)) pending.push({ id, at: snapshot(state) }); };
  // A command's here-documents are read first, with the state before it (bash expands them before the command runs).
  // lastOp: the operator before the command, so a command after `|` knows its stdin is a pipe (each walk starts anew).
  let lastOp = '';
  // A function's definition and its body where they are written run nothing (eachCommand reads the body where the
  // function is called): only follow, which keeps the function; their here-documents (`kept`) are read at a call, or
  // not at all. A call whose body is not read (`how.unread`: it calls itself, or too many bodies) is not known.
  const kept = new Set();
  const visit = (p, raw, how, op) => {
    const piped = lastOp === '|' || lastOp === '|&';
    lastOp = op ?? '';
    const opened = opening(raw);
    if (how.body || definition(opened)) {
      if (mark) for (const w of raw) if (w.startsWith(mark)) kept.add(Number(w.slice(mark.length)));
      follow(state, opened, how);
      return;
    }
    if (how.unread) { const name = unquote(unwrap(opened)[0] ?? ''); missing({ part: name, word: name, why: `${name} is a function this command defines, and its body is not read here: ${how.unread}`, prefix: '' }); }
    docsIn(raw);
    sub(p.body);
    // A { } group's redirect (`{ cd a; }>o`) opens before the group runs: read in the state from before it.
    const text = unmark(p.body);
    const k = how.groupAt ? blank(text).lastIndexOf('}') : -1;
    if (k >= 0 && text.slice(k + 1).trim()) {
      const now = { base: state.base, why: state.why, vars: state.vars };
      Object.assign(state, { base: how.groupAt.base, why: how.groupAt.why, vars: how.groupAt.vars });
      redirects(text.slice(k + 1));
      Object.assign(state, now);
      writesIn(text.slice(0, k + 1), how, piped);
    } else writesIn(text, how, piped);
  };
  const after = (text) => { if (mark && text.includes(mark)) docsIn(words(text)); sub(text); redirects(unmark(text)); };
  eachCommand(shell, state, visit, after, { calls: true });
  for (let k = 0; k < pending.length; k++) {
    const { id, at } = pending[k];
    Object.assign(state, at, { blocks: [], chain: null, fnDepth: 0, fnAwait: false, paren: 0 });
    lastOp = '';
    eachCommand(BODIES.get(id).text, state, visit, after, { calls: true });
  }
  // Not reached (no mark free, or a mark the walks did not reach): the text before it is walked, as before 2026-11-14.
  // One in a function's body that no call read runs nothing.
  docs.forEach((d, k) => {
    if (done.has(k) || kept.has(k)) return;
    Object.assign(state, stateAt(bare.slice(0, d.at)));
    const hw = words(segments(lift(withoutComments(bare.slice(d.line, d.at)))).at(-1) ?? '').map(dq);
    const at = hw.findIndex(isRunner);
    readDoc(d, at < 0 ? null : hw[at], at < 0 ? [] : hw.slice(at + 1).filter((w) => w !== '-' && !w.startsWith('-') && !/^[<>|&]/u.test(w)));
  });
  repos.delete('');
  // A file in a checkout the command itself makes is not there when the hook runs, so its notes cannot be read yet: it
  // is listed as not known, in that checkout (`git worktree add $S/w-a main && cp t.js $S/w-a/test/`), with the checkout
  // and the file, so the hook can place it when the checkout is a worktree of a repository it knows (newWorktree in
  // src/cli.mjs). Only a checkout whose folder is known: `$S/w-$rev` is somewhere below $S, and a file elsewhere there
  // is not in it. `below` compares by path.relative: compared as text, no file was below a checkout on Windows.
  for (const f of found) {
    const r = [...madeAt].find((x) => below(f, x));
    if (r) { found.delete(f); missing({ part: r, word: f, why: 'it is in a checkout this command makes, not there yet', prefix: `${r.replace(/\/$/u, '')}/`, checkout: r, file: f, ...(gone.has(f) && !wrote.has(f) ? { removed: true } : {}) }); }
  }
  // What the command said where each $( ) stands, put back for whoever reads the unknown parts (the hook names them),
  // and each here-document's opener where its mark stands: since #211 the mark itself was shown (`$(cat  0 )` with a
  // private-use character, where the command said `$(cat <<E ...)`).
  const opener = (t) => (mark && t.includes(mark) ? t.replace(markWord, (m) => { const d = docs[Number(m.slice(mark.length))]; return d ? `<<${d.quote ? `'${d.tag}'` : d.tag}` : m; }) : t);
  return { files: [...found], unknown: unknown.map((u) => ({ ...u, part: opener(unlift(u.part)), word: opener(unlift(u.word)) })), repos: [...repos], noEditTool: [...found].filter((f) => gone.has(f) && !wrote.has(f)), worktrees };
}
