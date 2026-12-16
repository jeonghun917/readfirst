// `readfirst hook`: the PreToolUse hook (`runHook`), the read list for what a call is about to change.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { MAP_PATH } from './map.mjs';
import { bashReads, below, readfirstCommands, shellWrites, VALUES } from './bash-writes.mjs';
import { ANSWER_HOW, ANSWER_KINDS_LINE, answered, answersIn, givenAnswers, NOT_JUDGED_KINDS, readfirstAt } from './answers.mjs';
import { definitions, meets, words } from './find.mjs';
import { isTest } from './readlist.mjs';
import { itemState } from './notes.mjs';
import { addSeen, BATCH_LINE, callBody, callSig, callWhat, commandKey, headOf, lastCall, markHead, physical, readSeen, repoIdOf } from './hook-state.mjs';
import { clip, errorText, repoOf, rootOf } from './repo.mjs';
import { branchOf, couldLandIn, newWorktree, notesFor, pendingNotes, refuses } from './hook-notes.mjs';


// `readfirst find` before new code (2026-11-10: CLAUDE.md asked for it, a session wrote seven new functions without it;
// read was enforced by the gate, find only written). A Bash call that runs find marks find:<root> and the words it
// asked (findwords:<root>:<words>); an Edit, Write or MultiEdit that declares a function or type its file did not
// have, in a repository with a map, with no find that asked about it, is refused once by the gate
// (nofind:<sig>:<names>) with the names and the command, and goes through when made again; written so, it is kept as
// nofindwrite:<sig> and counted by the Stop hook.
// Which find counts for a new name (until 0.31.0 any find, once, opened the gate for the rest of the session, so one
// search at the start covered every function written afterwards): one whose query shares a word with the name
// (`find "retry a payment"` for retryPayment, by find's own words and meets), so searching first and then writing
// passes without a refusal; or any find run after the gate asked about these very names, so a name the query does
// not happen to share a word with costs one refusal and never more.
// What a find asked, read as the shell runs the command (commandWords; until 2026-11-14 a pattern took the first find
// of the command and the text after it as written, so a second find was not read and a loop's `$q` was the query):
// each query of every find in the command, in a list or a pipeline, options left out. A word the command does not give
// as written is left out, but a for loop's variable stands for each of the loop's values written out
// (`for q in "a" "b"; do readfirst find "$q"; done` asks "a" and "b"). An option that takes a value (`VALUES`, the
// options parse() reads a value for) takes its value with it: `--lang python` asks nothing of python. Each query comes
// with the folder its find runs in (`at`, after the command's cd's); a find whose folder readfirst cannot tell, or that
// asks nothing, gives none, so it opens nothing (review of 1552438: both counted as a find in the starting folder).
export function findQueries(command, cwd) {
  const text = String(command ?? '');
  if (!/readfirst/u.test(text) || !/\bfind\b/u.test(text)) return [];
  const loops = new Map();
  const out = [];
  for (const c of readfirstCommands(text, cwd)) {
    const w = c.words;
    if (w[0]?.known && w[0].text === 'for' && w[2]?.text === 'in') { loops.set(w[1]?.text, w.slice(3).filter((x) => x.known).map((x) => x.text)); continue; }
    if (c.body || c.at == null) continue;
    const run = readfirstAt(w, 'find');
    if (!run) continue;
    let runs = [[]];
    // --root: find searches that folder (from the command's), so its query counts there; a value not written out
    // leaves the folder not known.
    let root = c.at;
    // readfirst's own options before `find` (`readfirst --root d find q`) count as those after it.
    for (let i = run.program + 1; i < w.length; i++) {
      if (i === run.sub) continue;
      const x = w[i];
      // An option is told by the word as written, before it is known: `--root=$D` is an option whose value is not
      // known (review of 099df6e: it was read as neither, and the find counted in the command's folder).
      const flag = x.known ? x.text : String(x.raw ?? '').replace(/^["']/u, '');
      if (flag.startsWith('-')) {
        const [name, value] = flag.replace(/^--?/u, '').split(/=(.*)/su);
        const given = value !== undefined ? x : VALUES.has(name) ? w[++i] : null;
        if (name === 'root') root = given?.known ? resolve(c.at, value ?? given.text) : null;
        continue;
      }
      if (x.known) { runs.forEach((r) => r.push(x.text)); continue; }
      const values = loops.get(String(x.raw).match(/^"?\$\{?([A-Za-z_]\w*)\}?"?$/u)?.[1]);
      if (values?.length) runs = runs.flatMap((r) => values.map((v) => [...r, v]));
    }
    if (root != null) out.push(...runs.map((r) => r.join(' ')).filter((q) => q.trim()).map((query) => ({ query, at: root })));
  }
  return out;
}
// The plain lowercase words of a text, camelCase split, nothing dropped.
const plainWords = (text) => String(text).replace(/([a-z0-9])([A-Z])/gu, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
// The words a find query is kept by: find's own (words), and, marked `=`, each word find drops (a stop word such as
// make or build), so a name made only of such words can still be asked about (findAsked).
const askedWords = (query) => [...new Set([...words(query), ...plainWords(query).filter((t) => !words(t).length).map((t) => `=${t}`)])];
// Whether a find of this session asked about `name` under any of `keys` (the repository's id, and its top level, which
// older state files used). A name whose words find all drops counts when a find asked one of them as written.
function findAsked(seen, keys, name) {
  return keys.some((key) => {
    const prefix = `findwords:${key}:`;
    return Object.keys(seen).some((k) => k.startsWith(prefix) && asksAbout(k.slice(prefix.length), name));
  });
}
// Whether the words a find asked (askedWords, space-separated) ask about `name`.
function asksAbout(asked, name) {
  const mine = words(name);
  const plain = mine.length ? [] : plainWords(name);
  return asked.split(' ').some((q) => (q.startsWith('=') ? plain.includes(q.slice(1)) : mine.some((w) => meets(q, w))));
}
// The folders where a find of this session asked about `name`, for a name no find of its own repository asked about
// (findAsked): another repository (`findwords:<its id>:`, shown as the folder its .git is in) or a folder in no
// repository (`findat:<folder>:`). Such a find searched other files, so it does not count for the name; the refusal
// says where it ran, so the agent runs it here instead of being told no find asked (2026-11-15: a find run from a
// scratch folder was refused as if none had).
function findsElsewhere(seen, name) {
  const out = new Set();
  for (const k of Object.keys(seen)) {
    const m = /^(findwords|findat):(.+):([^:]*)$/su.exec(k);
    if (!m || !asksAbout(m[3], name)) continue;
    out.add(m[1] === 'findwords' && basename(m[2]) === '.git' ? dirname(m[2]) : m[2]);
  }
  return [...out];
}
// Only names another file could use count (2026-11-14: a const local to a function, an inner function and a test's own
// helper were asked about too): what definitions reads as reusable (the file's top level, a class's member, an export),
// and in a test file (isTest, on `rel`, the path in its repository) only what it exports. A language read by line
// patterns alone says neither, and all its names count, as before.
export function newCode(tool, input, abs, rel = abs) {
  const texts = editTexts(tool, input, abs);
  if (!texts) return [];
  const test = isTest(rel);
  const was = new Set(definitions(abs, texts.before).map((d) => d.name));
  const asked = definitions(abs, texts.after).filter((d) => d.reusable !== false && (!test || d.exported !== false));
  return [...new Set(asked.map((d) => d.name))].filter((n) => !was.has(n));
}
// The file an Edit, MultiEdit or Write is about to change, before and after it: { before, after }, or null for any
// other tool. An edit's old and new strings are fragments (a method's lines without its class, half a statement, a
// line of a template): read alone, a function only moved looked new and a word in a string looked like a declaration,
// so the edit is applied to the file as it is on disk, as Claude Code applies it (replace_all: every occurrence; an
// old text not in the file: no change). A new file was ''.
export function editTexts(tool, input, abs) {
  if (!/^(?:Edit|MultiEdit|Write)$/u.test(tool)) return null;
  let before = '';
  try { before = readFileSync(abs, 'utf8'); } catch { /* a new file */ }
  const apply = (text, e) => { const [from, to] = [String(e?.old_string ?? ''), String(e?.new_string ?? '')]; return !from ? text : e?.replace_all ? text.split(from).join(to) : text.replace(from, () => to); };
  const after = tool === 'Edit' ? apply(before, input) : tool === 'MultiEdit' ? (input?.edits ?? []).reduce(apply, before) : String(input?.content ?? '');
  return { before, after };
}

// Claude Code PreToolUse hook. Reads the hook's JSON on stdin; for an Edit, Write or MultiEdit of a file, or a Bash
// command that writes files (src/bash-writes.mjs), prints the read list of the files as additionalContext, once per file
// per session: every file the call writes, each repository's lines once, nothing cut (0.27.1; before, the first 10 files
// and 12 lines per file). Never blocks by default; with --gate (`hook --gate`) the first call that touches a file it has
// not shown is refused with the read list as the reason, and the same call goes through when made again, as a
// map gate does. Any problem means no output.
// budget: how long it may spend looking up (the hook has 15 s). Files it had no time for are named, marked for the Stop
// hook's checks, and looked up on the next call that writes them; with --gate the call is refused so it is made again.
// A call that writes nothing readfirst can name (a script, a build) still marks when the session started in that
// repository, so the Stop hook checks the files changed after it.
// readers: the shell readers, which a test may replace with one that throws.
export function runHook(input, { now = Date.now(), stateDir = tmpdir(), gate = false, budget = 10_000, readers = { shellWrites, bashReads } } = {}) {
  let event = null;
  try {
    event = JSON.parse(input);
    const cwd = event.cwd ?? process.cwd();
    // The checkout the session's folder is in, only to name another checkout's files as such (filesSaid); each file's
    // repository is still found from the file.
    const here = rootOf(physical(join(resolve(cwd), '.here'))); // rootOf looks in the folder a path is in
    const tool = event.tool_name ?? '';
    // NotebookEdit names its file notebook_path (2026-11-14: until then it was not read at all).
    const file = tool === 'NotebookEdit' ? event.tool_input?.notebook_path : event.tool_input?.file_path;
    // A variable the command does not set has the value Claude Code's environment gives it, which the hook shares:
    // $TMPDIR and $HOME are known paths, not unknown ones.
    // Not OLDPWD: the hook's own is not the folder the Bash shell was in before (review of 2026-11-13); the command's cd
    // sets it, and before that it is not known.
    const env = new Map(Object.entries(process.env).filter(([k]) => k !== 'OLDPWD').map(([k, v]) => [k, { value: v, exported: true }]));
    // A reader that throws on a command is a write readfirst cannot place: refused once with --gate like any unknown
    // write (until 2026-11-13 the throw reached the catch below and the command went through with no word), and kept as
    // misread:<hash of the command> for the Stop hook and `hook --report`.
    let misread = null;
    const readSafely = (read) => { try { return read(); } catch (e) { misread ??= errorText(e); return null; } };
    const command = String(event.tool_input?.command ?? '');
    let written = tool === 'Bash' ? readSafely(() => readers.shellWrites(event.tool_input?.command, cwd, { vars: env })) : null;
    // The worktrees the command adds (`git worktree add ../w -b x`), by folder, with the repository each is added to and
    // the branch it will be on (newWorktree). A file the command writes in one is a file of that repository: judged with
    // its map and files, and marked for the new checkout's path and branch (`placed`, by path). Until 2026-12-12 it was
    // a write readfirst cannot place, refused once naming no notes, and a `readfirst read` of one in the same command
    // was not counted (the folder was in no repository when the hook ran).
    const made = new Map();
    for (const w of written?.worktrees ?? []) { const t = newWorktree(w); if (t) made.set(w.at, t); }
    const placed = new Map();
    if (made.size) {
      const left = [];
      for (const u of written.unknown) {
        const t = u.file ? made.get(u.checkout) : null;
        if (t) placed.set(physical(u.file), { ...t, removed: Boolean(u.removed) }); else left.push(u);
      }
      const gone = [...placed].filter(([, t]) => t.removed).map(([f]) => f);
      written = { ...written, files: [...written.files, ...placed.keys()], unknown: left, noEditTool: [...(written.noEditTool ?? []), ...gone] };
    }
    const targets = [...new Set((/^(?:Edit|Write|MultiEdit|NotebookEdit)$/u.test(tool) && file ? [isAbsolute(file) ? file : resolve(cwd, file)]
      : written ? written.files : []).map(physical))];
    const seen = readSeen(stateDir, event.session_id) ?? {};
    const before = { ...seen };
    const save = () => { try { addSeen(stateDir, event.session_id, before, seen); return true; } catch { return false; } };
    const sig = callSig(tool, targets);
    // The call with what it changes (callBody): `call:` and `denied:` are kept by it.
    const same = createHash('sha1').update(`${sig}\0${callBody(tool, event.tool_input)}`).digest('hex').slice(0, 12);
    const prev = lastCall(seen);
    // The same call made again right after the gate refused it, with nothing in between: what the refusal asked to be
    // made again goes through (the files it had no time for, below). Kept as resent:, except a retry for files it had
    // no time for, which is what that refusal asked for, not a sign its notes went unread (review of readfirst#208).
    const resentNow = Boolean(prev && prev[0] === `call:${same}` && seen[`denied:${same}`] === prev[1]);
    const markResent = () => { if (resentNow) seen[`resent:${sig}:${now}`] = now; };
    seen[`call:${same}`] = now;
    // Each find is marked in the repository it runs in, and only when it asked something. One run in a folder in no
    // repository is kept as `findat:<folder>:<words>`, which counts for nothing: the refusal names it (findsElsewhere).
    for (const { query, at } of tool === 'Bash' ? findQueries(event.tool_input?.command, cwd) : []) {
      const id = repoIdOf(at);
      const asked = askedWords(query);
      if (!asked.length) continue;
      if (id) { seen[`find:${id}`] = now; seen[`findwords:${id}:${asked.join(' ')}`] = now; }
      // A folder that is not there searched nothing (`--root /gone`): find failed, and it asked nothing anywhere.
      else if (existsSync(at)) seen[`findat:${physical(at)}:${asked.join(' ')}`] = now;
    }
    // `readfirst read` run in Bash shows the same notes the hook would (2026-11-13: the gate did not count it, so a
    // file read that way was refused all the same). It counts for the branch it ran on, and only when its whole
    // output came back: one sent to /dev/null, a file or a pipe, or cut by --limit, is not marked.
    // The marks count from the next call on, and only when this call is let through: the hook runs before the
    // command, so in `readfirst read f; sed -i ... f` nobody has seen the notes when sed writes (2026-11-13: that
    // command went through), and a refused call runs no read at all.
    const reads = {};
    if (tool === 'Bash') {
      const known = new Map();
      const branches = new Map();
      for (const r of readSafely(() => readers.bashReads(event.tool_input?.command, cwd, { vars: env })) ?? []) {
        if (!r.seen) continue;
        for (const abs of r.files.map(physical)) {
          // A file in a worktree the command adds counts for the branch it will be on there: it is in no repository yet,
          // or in the one around its folder.
          const t = [...made.values()].find((w) => below(abs, w.at));
          const root = t ? null : rootOf(abs, known);
          if (t || root) reads[`read:${t ? t.branch : branchOf(root, branches)}:${abs}`] = now;
        }
      }
    }
    // With --gate, `readfirst answer '<json>'` answers what the gate asked (src/answers.mjs). Kept as the reads are:
    // only when this call is let through, from the next call on, so `readfirst answer ... && sed -i ... f` is refused for
    // f's items. An answer readfirst cannot read or check is refused with what is wrong, and nothing of it is kept.
    const given = gate && tool === 'Bash' ? readSafely(() => answersIn(command, cwd, seen)) : null;
    if (given?.problems.length) {
      markResent();
      const saved = save();
      const reason = `readfirst: nothing of this answer is kept:\n- ${given.problems.join('\n- ')}\nGive it again as one quoted argument: ${ANSWER_HOW}`;
      return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...(saved ? { permissionDecision: 'deny', permissionDecisionReason: reason } : { additionalContext: reason }) } });
    }
    for (const k of Object.keys(given?.keys ?? {})) reads[k] = now;
    // Writes whose place the command cannot tell before it runs (a variable from outside it, a $( ), a loop variable;
    // shellWrites): named, never dropped (until 2026-11-13 they were left out without a word), unless they are known to
    // be outside every repository (couldLandIn). With --gate the call is refused once with them
    // (`unknown:<hash of the command and its folder>`, commandKey) and goes through when made again there. Each
    // repository they could land in gets the session's start mark, so the Stop hook checks the files that change there.
    let keys = null;
    const keysOnce = () => (keys ??= commandKey(command, cwd));
    if (misread) {
      const whole = { part: 'the whole command', word: command, why: `readfirst hit an error reading it (${misread})`, prefix: '' };
      written = { files: written?.files ?? [], unknown: [...(written?.unknown ?? []), whole], repos: written?.repos ?? [], noEditTool: written?.noEditTool ?? [] };
      seen[`misread:${keysOnce().here}`] = now;
    }
    const unplaced = written?.unknown.length ? couldLandIn(written.unknown, seen, cwd, written.repos, Date.now() + budget / 5) : [];
    // Asked once per command and folder (commandKey): the same text run in another folder or repository is asked again.
    const unknownKey = unplaced.length ? `unknown:${keysOnce().here}` : null;
    const newUnknown = Boolean(unknownKey) && !before[unknownKey] && !before[`unknown:${keys.old}`];
    const askUnknown = newUnknown && refuses(unplaced);
    if (unknownKey) { seen[unknownKey] = now; for (const r of new Set(unplaced.flatMap((u) => u.roots))) { if (!seen[`start:${r}`]) seen[`start:${r}`] = now; markHead(seen, r, now); } }
    // Said once per command: made again, it goes through without the line.
    // Five repositories are named for a write and the rest counted with where they are (below its folder, or the ones
    // this session used): hundreds made a line no one reads (2026-11-13). All of them get the start mark above.
    const landIn = (u) => {
      const where = u.prefix ? `below ${u.prefix}` : 'that this session used';
      // cut: five named, the rest counted with where they are (`where`)
      const some = u.roots.length > 5 ? `${u.roots.slice(0, 5).join(', ')} and ${u.roots.length - 5} more ${where}` : u.roots.join(', ');
      if (u.looked) return `could be in a repository below ${u.prefix}${u.roots.length ? ` (${some} and more: readfirst stopped looking at ${u.looked})` : ` (readfirst stopped looking at ${u.looked})`}`;
      return u.roots.length ? `could be in ${some}` : 'could be in any repository: none is known to this session';
    };
    // A script outside every repository run from a folder outside every repository (couldLandIn's `outside`) has a line
    // of its own and is not refused: the refusal named no file to read, and made again the command went through anyway.
    const inside = unplaced.filter((u) => !u.outside);
    const outside = unplaced.filter((u) => u.outside);
    const insideLine = !inside.length ? null : askUnknown ? `readfirst: this command writes where readfirst cannot tell before it runs: ${inside.map((u) => `\`${clip(u.word)}\` (${clip(u.part)}: ${u.why}; ${landIn(u)})`).join('; ')}. If one of these is a file in a repository, read its notes first (\`npx readfirst read <file>\`)${gate ? ', then make the same call again' : ''}; the Stop hook checks the files that change.`
      : `readfirst: this command changes files readfirst cannot name before it runs: ${inside.map((u) => `\`${clip(u.part)}\` (${u.why}; ${landIn(u)})`).join('; ')}. Not refused: what it brings from a commit is committed code, not this session's edit, and the Stop hook does not check it (its checks are that commit's); what it leaves changed in the working tree (a stash pop, an install) is checked at the stop, and an edit made on top of either is asked about as usual.`;
    const outsideLine = !outside.length ? null : `readfirst: this command runs ${outside.length === 1 ? 'a script' : 'scripts'} outside every repository, from a folder outside every repository, whose text readfirst does not read: ${outside.map((u) => `\`${clip(u.part)}\` (${landIn(u)})`).join('; ')}. Not refused: the Stop hook checks the files that change in the repositories named.`;
    const unknownLine = !newUnknown ? null : [insideLine, outsideLine].filter(Boolean).join('\n\n');
    if (!targets.length) {
      const root = repoOf(cwd);
      if (root && !seen[`start:${root}`]) seen[`start:${root}`] = now;
      markHead(seen, root, now);
      markResent();
      if (!(gate && askUnknown)) Object.assign(seen, reads);
      const saved = save();
      if (!unknownLine) return null;
      if (gate && askUnknown && saved) return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `readfirst refused this ${callWhat(tool, event.tool_input, targets, here)}${event.tool_use_id ? ` (call ${event.tool_use_id})` : ''}. ${BATCH_LINE}\n\n${unknownLine}` } });
      return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: unknownLine } });
    }
    // A worktree the command adds starts at the commit it checks out, with nothing changed and no file untracked: kept as
    // markHead keeps a start (git cannot be asked in a folder that is not there yet), so the stop compares not-this
    // answers there from that commit.
    {
      const roots = new Map();
      for (const abs of targets) {
        const t = placed.get(abs);
        if (!t) markHead(seen, rootOf(abs, roots), now);
        else if (headOf(seen, t.at) === null) { seen[`head:${t.commit}:${t.at}`] = now; seen[`base:${JSON.stringify([t.at, t.commit, [], 0, null])}`] = now; }
      }
    }
    const deadline = Date.now() + budget;
    const edited = new Map(targets.flatMap((abs) => { const e = editTexts(tool, event.tool_input, abs); return e ? [[abs, e]] : []; }));
    const { notes, late, items } = notesFor(targets, seen, now, { deadline, stateDir, edited, gate, here, placed });
    // The gate asks each item the change touches, or that readfirst cannot judge against it, until it has an answer that
    // holds (answered: the item touched by no other names than when it was answered). Until the answers, the same call
    // made again was let through whether the notes had been read or not. An item not touched is one line, not asked.
    const answers = gate ? givenAnswers(seen) : [];
    const asks = gate ? items.filter((i) => i.need && !answered(answers, i.id, i.by)) : [];
    for (const i of asks) seen[`ask:${JSON.stringify([i.id, i.by])}`] = now;
    // A file a Bash command writes has no edit to judge, so every item of it is asked; said, so a code change is made
    // with the edit tools, which are judged and ask only what they touch (2026-11-15: a sed over src/cli.mjs asked 23).
    // Only when it changes a file's content: a file it only removes or moves (rm, unlink, git rm, mv, git mv: shellWrites'
    // `noEditTool`) is nothing an edit tool can do, so the hint would be wrong there (review of #243).
    const edits = Boolean(written?.files.some((f) => !written.noEditTool?.includes(f)));
    const bashAsks = tool === 'Bash' && edits && asks.some((i) => i.state === itemState(null));
    const bashLine = bashAsks ? '\nA file a Bash command writes gives readfirst no edit to judge, so each of its items is asked; the same change made with Edit, MultiEdit or Write is judged, and asks only the items it touches.' : '';
    const askLine = asks.length ? `readfirst: answer each of these before this change, as one quoted JSON argument, then make the same call again: ${ANSWER_HOW} (answer: ${ANSWER_KINDS_LINE}). An answer holds for this session while the change touches the item by the same names.\n- ${asks.map((i) => `\`${i.id}\` (${i.state}${i.by.length ? '' : NOT_JUDGED_KINDS})${i.shown ? '' : `: ${i.text}`}`).join('\n- ')}${bashLine}` : null;
    const waiting = pendingNotes(targets, seen, now);
    const known = new Map();
    const added = /^(?:Edit|Write|MultiEdit)$/u.test(tool) ? targets.map((abs) => { const root = rootOf(abs, known); return { abs, root, names: newCode(tool, event.tool_input, abs, root ? relative(root, abs) : abs) }; })
      .filter((f) => f.names.length && f.root && existsSync(join(f.root, MAP_PATH))) : [];
    // The names no find asked about; the ask is kept with them, so the same file given other new names later is asked again.
    // A find is looked for by the repository's id (repoIdOf) and by the file's top level, which state files kept until
    // 2026-11-14.
    const marks = new Map();
    const marksOf = (root) => { if (!marks.has(root)) marks.set(root, [repoIdOf(root), root].filter(Boolean)); return marks.get(root); };
    const open = added.map((f) => ({ ...f, names: f.names.filter((n) => !findAsked(seen, marksOf(f.root), n)) })).filter((f) => f.names.length);
    const askKey = `nofind:${sig}:${open.flatMap((f) => f.names).sort().join(',')}`;
    const askedAt = before[askKey];
    const fresh = open.filter((f) => !(askedAt && marksOf(f.root).some((k) => seen[`find:${k}`] > askedAt)));
    const askFind = fresh.length > 0 && !askedAt;
    // A find that asked about a name somewhere else is said with where it ran (findsElsewhere), else the agent is told
    // no find asked when one did.
    const elsewhere = fresh.flatMap((f) => {
      const by = f.names.map((n) => [n, findsElsewhere(seen, n)]).filter(([, at]) => at.length);
      return by.length ? [{ root: f.root, names: by.map(([n]) => n), at: [...new Set(by.flatMap(([, at]) => at))] }] : [];
    });
    // cut: three folders named, the rest counted (each is a find of this session that asked a word of the name)
    const places = (at) => (at.length === 1 ? `in ${at[0]}, which is` : `in ${at.length > 3 ? `${at.slice(0, 3).join(', ')} and ${at.length - 3} more` : `${at.slice(0, -1).join(', ')} and ${at.at(-1)}`}, which are`);
    const elsewhereLine = elsewhere.map((e) => ` A \`readfirst find\` of this session asked about ${e.names.map((n) => `\`${n}\``).join(', ')} ${places(e.at)} not this repository (${e.root}), so it searched other files: run it here, or with \`--root ${e.root}\`.`).join('');
    const findLine = fresh.length ? `readfirst: this adds ${fresh.map((f) => `${f.names.map((n) => `\`${n}\``).join(', ')} to ${relative(f.root, f.abs)}`).join('; ')}, and no \`readfirst find\` in this session asked about ${fresh.flatMap((f) => f.names).length === 1 ? 'it' : 'them'}${elsewhere.length ? ' in this repository' : ''}.${elsewhereLine} Run \`npx readfirst find "<what it does>"\` first and reuse what already exists${gate && askFind ? ', then make the same call again' : ''}.` : null;
    if (fresh.length) seen[gate && askFind ? askKey : `nofindwrite:${sig}`] = now;
    // Files it had no time for refuse the call once: made again at once it goes through, the files named and still
    // marked for the stop. Until 2026-11-14 it was refused each time the lookup ran out of time again, so in a
    // repository too slow for the budget the agent was told to make the same call forever (test/retry-goes-through.test.mjs).
    const askLate = late.length > 0 && !resentNow;
    if (!(late.length && !asks.length && !askFind && !askUnknown)) markResent();
    if (gate && (asks.length || askLate || askFind || askUnknown)) seen[`denied:${same}`] = now;
    if (!(gate && (asks.length || askLate || askFind || askUnknown))) Object.assign(seen, reads);
    // A refusal is kept with what was refused (`refused:<sig>:<call>`), so the stop can name a refused call never made
    // again: the others of its response went in without it.
    // A call let through that writes a file of a refused one, by any tool, makes that change again (`redone:<sig>`):
    // the same edit is often made again as a MultiEdit, a Write or a `sed -i` (review of readfirst#212).
    const what = callWhat(tool, event.tool_input, targets, here);
    if (gate && (asks.length || askLate || askFind || askUnknown)) seen[`refused:${sig}:${JSON.stringify([what, targets])}`] = now;
    else {
      for (const k of Object.keys(before)) {
        const m = k.match(/^refused:([0-9a-f]{12}):(.+)$/su);
        let files = [];
        try { files = JSON.parse(m?.[2] ?? 'null')?.[1] ?? []; } catch { files = []; }
        if (m && files.some((f) => targets.includes(f))) seen[`redone:${m[1]}`] = now;
      }
    }
    const saved = save();
    const lateLine = late.length ? `readfirst: no time left in this call (the hook has ${Math.round(budget / 1000)} s) to look up ${late.join(', ')}. ${gate && askLate ? 'Make the same call again and readfirst goes on with them;' : 'The next call that writes them gets their notes, and'} the Stop hook checks them all the same; \`npx readfirst read ${late.join(' ')}\` gives them now.` : null;
    if (!notes.length && !waiting.length && !lateLine && !findLine && !unknownLine && !askLine) return null;
    // Waiting map edits are a word to pass on, never a reason to refuse an edit: --gate denies for items not answered
    // and, once per call, for files it had no time for, new code written before `readfirst find` and writes it cannot
    // place. Notes with nothing to answer (every item not touched) go through as context.
    const text = [...notes, ...(askLine ? [askLine] : []), ...(lateLine ? [lateLine] : []), ...(findLine ? [findLine] : []), ...(unknownLine ? [unknownLine] : []), ...waiting].join('\n\n');
    // A gate whose state cannot be saved would refuse the same call forever (a full or read-only temp folder): it passes
    // the notes as context instead.
    if (gate && (asks.length || askLate || askFind || askUnknown) && saved) return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `readfirst refused this ${what}${event.tool_use_id ? ` (call ${event.tool_use_id})` : ''}. ${BATCH_LINE}\nRead this before changing these files, then make the same call again.\n\n${text}` } });
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } });
  } catch (e) {
    // Never fails closed (the call goes through), but what failed is kept (failed:<tool>:<error>) for the Stop hook and
    // `hook --report`: until 2026-11-13 a bug here looked the same as nothing to say.
    // Quoted values and numbers are left out of the key (`open '/a/b'`, `reading 'x'`), so one kind of error is one key
    // and the state does not grow by a line for each call it fails on.
    const kind = errorText(e).replace(/(['"`]).*?\1/gu, '$1…$1').replace(/\d+/gu, 'N');
    try { if (event?.session_id) addSeen(stateDir, event.session_id, {}, { [`failed:${event.tool_name ?? ''}:${kind}`]: now }); } catch { /* nothing more to do */ }
    return null;
  }
}
