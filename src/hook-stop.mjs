// `readfirst hook --stop`: the Stop hook (`runStopHook`), the checks of what the session changed, and its report.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { MAP_PATH, mapProblems, matcher, unBom } from './map.mjs';
import { ANSWER_HOW, ANSWER_KINDS, givenAnswers, itemTally, lastAnswers, openUnsure } from './answers.mjs';
import { judge, parseGitDiff } from './trigger.mjs';
import { readList } from './readlist.mjs';
import { changedFiles, edgesWith, errorText, git, gitEnv, readMapFile, readText, repoFiles, repoOf, rootOf } from './repo.mjs';
import { ACTED_LOG, addSeen, baseOf, headOf, physical, PRE_MAX, readSeen, repoIdOf, sharedIndexOf } from './hook-state.mjs';
import { verifyChecks } from './verify.mjs';
import { itemId, noteItems } from './notes.mjs';
import { brokenMapLine } from './hook-notes.mjs';


// The check commands of the map as the base branch has it. The Stop hook runs a command without anyone asking, so it
// runs only these: a command a branch adds or changes in the map is repository content nobody has merged yet.
// Also why a command is not trusted, for the message.
// The base can move with the session's own commits: on main with no origin/main it is HEAD, and after the session
// pushes to main, origin/main is too. So the map is read at the last base commit older than the session's first mark,
// never one the session made: a check command the session committed to the map ran in 0.26.4 (2026-11-09). No such
// commit: nothing is trusted.
function trustedRuns(root, firstSeen) {
  let ref;
  let since;
  let here;
  let current;
  try { ({ ref, since, here, current } = changedFiles(root)); } catch (e) { return { runs: new Set(), why: /^no base branch/u.test(e.message) ? 'there is no base branch (main or master) to take trusted commands from' : `${e.message}; no trusted commands to take from it` }; }
  // Only when the base is the branch the session commits to (main itself, or origin/main while on main): a feature
  // branch's merge-base holds no commit of the session.
  const ownBase = here || (current && ref === `origin/${current}`);
  if (ownBase && Number.isFinite(firstSeen)) {
    let before = '';
    try { before = git(root, 'rev-list', '-1', `--before=@${Math.floor(firstSeen / 1000) - 1}`, since).trim(); } catch { /* no commits */ }
    if (!before) return { runs: new Set(), why: `no commit of ${ref} is older than this session's first edit` };
    since = before;
  } else if (ownBase) return { runs: new Set(), why: `you are on ${ref} itself, and this session's start is unknown` };
  try {
    const map = JSON.parse(unBom(git(root, 'show', `${since}:${MAP_PATH}`)));
    return { runs: new Set([...(map.groups ?? []), ...(map.rules ?? [])].flatMap((x) => (x.checks ?? []).map((c) => c.run))), why: "the base branch's map does not list them yet" };
  } catch {
    return { runs: new Set(), why: `the base branch (${ref}) has no ${MAP_PATH} yet` };
  }
}

// A failing check's id, `red` and five digits: from the repository (its git common folder, so every worktree of it
// gives the same), the command and the failing tests it names (failingTests; else its status and exit), so the same
// failure has the same id in every session and another failure, a new failing test among them, has another.
const redId = (repo, c) => `red${String(Number.parseInt(createHash('sha1').update([repo, c.run, ...(c.tests?.length ? c.tests : [`${c.status} ${c.code}`])].join('\0')).digest('hex').slice(0, 8), 16) % 100000).padStart(5, '0')}`;
// The failures the owner let pass in this session: `allow:red12345` in a message the owner wrote, read from the
// transcript Claude Code names in the hook's input (transcript_path). Only a prompt of the owner's counts: a user entry
// Claude Code marks as the person's (origin.kind human), or an owner's message queued while a turn ran (an attachment
// so marked), never a tool's result, a hook's feedback (isMeta: the stop's own words name the ids), a compact summary,
// a subagent's prompt or a task's notice. What the agent writes, in its text, a command or a file, allows nothing; so do
// a transcript that cannot be read and one from a Claude Code that does not mark who wrote an entry (no origin).
function ownerAllows(path) {
  const ids = new Set();
  let text = '';
  try { text = path ? readFileSync(path, 'utf8') : ''; } catch { return ids; }
  for (const line of text.split('\n')) {
    if (!line.includes('allow:')) continue;
    let e = null;
    try { e = JSON.parse(line); } catch { continue; }
    const human = (o) => o?.kind === 'human';
    let said = null;
    if (e?.type === 'attachment' && e.attachment?.type === 'queued_command' && human(e.attachment.origin)) said = e.attachment.prompt;
    else if (e?.type === 'user' && human(e.origin) && !e.isMeta && !e.isCompactSummary && !e.isSidechain) {
      const c = e.message?.content;
      said = typeof c === 'string' ? c : Array.isArray(c) && !c.some((p) => p?.type === 'tool_result') ? c.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') : null;
    }
    for (const m of String(said ?? '').matchAll(/\ballow:(red\d{5})\b/gu)) ids.add(m[1]);
  }
  return ids;
}

// Claude Code Stop hook (opt-in, `hook --install --verify`): before Claude Code ends its turn, run the map's checks for the
// files it edited in this session that are still changed. A failing check blocks the stop once, with the failure as the
// reason, so the agent fixes it; on the second stop of the same turn it lets go, so a check it cannot fix never traps
// the session. Only commands the base branch's map already lists run; others are named for `readfirst verify`, which
// someone runs on purpose. Nothing edited, nothing changed or no checks: no output.
export function runStopHook(input, { stateDir = tmpdir(), timeout = 600 } = {}) {
  let event;
  try { event = JSON.parse(input); } catch { return null; }
  if (event.stop_hook_active) return null;
  const seen = readSeen(stateDir, event.session_id);
  if (!seen) return null;
  // Edited files by repository: absolute paths by the repository that holds them, older relative ones by the session's.
  const byRoot = new Map();
  const firstSeen = new Map(); // the earliest time a file of each repository was marked
  const lost = []; // marked files whose repository git does not find now
  const gone = []; // marked files whose folder is gone, in no repository now
  const roots = new Map(); // rootOf's answers, by folder
  const unlooked = new Map(); // by repository: files let through with no time to look them up, never looked up since
  const here = repoOf(event.cwd ?? process.cwd());
  for (const recorded of Object.keys(seen)) {
    // `pending:` (upkeep said) and `notrun:` (checks said not run) are notes, not files; `start:<root>` is when the
    // session first wrote in a repository through a command readfirst cannot read; `touched:<file>` a file the hook had
    // no time to look up. The last two are checked like any edited file.
    const tag = recorded.match(/^(pending|notrun|start|touched|call|denied|resent|find|findwords|findat|nofind|nofindwrite|shown|read|unknown|misread|failed|ask|answer|unsure|untrue|head|base|unchecked|unasked|refused|redone|gone):(.*)$/su);
    if (tag && /^(?:pending|notrun|call|denied|resent|find|findwords|findat|nofind|nofindwrite|shown|read|unknown|misread|failed|ask|answer|unsure|untrue|head|base|unchecked|unasked|refused|redone|gone)$/u.test(tag[1])) continue;
    if (tag?.[1] === 'start') {
      if (!byRoot.has(tag[2])) byRoot.set(tag[2], []);
      firstSeen.set(tag[2], Math.min(firstSeen.get(tag[2]) ?? Infinity, seen[recorded]));
      continue;
    }
    // Keys recorded before paths were resolved through symlinks are resolved here.
    const raw = tag ? tag[2] : recorded;
    const key = isAbsolute(raw) ? physical(raw) : raw;
    // A file whose folder is gone is placed by its nearest existing folder (rootOf): a folder deleted inside a repository
    // that is still there is a change of that repository and is checked (until 2026-11-15 it was said as not checked),
    // when that repository tracks the file (in its index or HEAD). One it does not track was in a checkout that is gone
    // (a worktree or a nested repository kept inside it, ignored there), which that repository's checks never see.
    const folderThere = isAbsolute(key) && existsSync(dirname(key));
    let root = isAbsolute(key) ? rootOf(key, roots) : here;
    let broken = false;
    if (root && isAbsolute(key) && !folderThere) {
      const rel = relative(root, key).replace(/\\/gu, '/');
      // A git that fails here leaves the file not checked, said on every stop (lost), never dropped as gone. A repository
      // with no commit has no HEAD: its index is the answer.
      try {
        let tracked = Boolean(git(root, 'ls-files', '--cached', '--', rel).trim());
        let head = true;
        try { git(root, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'); } catch { head = false; }
        if (!tracked && head) tracked = Boolean(git(root, 'ls-tree', '-r', '--name-only', 'HEAD', '--', rel).trim());
        if (!tracked) root = null;
      } catch { root = null; broken = true; }
    }
    // The hook marks only files inside a repository, so a marked file whose repository git no longer finds (a .git file
    // pointing at a gitdir that is gone, a moved folder) is a file whose checks cannot run: said below, never dropped
    // (review of readfirst#207). One whose folder is gone and no repository holds what is left (a worktree removed in
    // the session) is said once and then dropped: `gone:<path>` keeps it from being said again, and is read only while the
    // path is still gone, so a checkout made again at that path is checked as any (review of readfirst#247: the mark
    // left a worktree added again at the same path unchecked). Until 2026-11-15 it was said on every stop.
    if (!root) { if (folderThere || broken) lost.push(key); else if (isAbsolute(key) && seen[`gone:${key}`] === undefined) gone.push(key); continue; }
    const path = isAbsolute(key) ? relative(root, key).replace(/\\/gu, '/') : key;
    if (path.startsWith('..')) continue;
    if (!byRoot.has(root)) byRoot.set(root, []);
    if (!byRoot.get(root).includes(path)) byRoot.get(root).push(path);
    firstSeen.set(root, Math.min(firstSeen.get(root) ?? Infinity, seen[recorded]));
    // A file the hook had no time to look up and never looked up later (no notes shown, no `readfirst read`): with the
    // gate on (a refusal was made), its rules and risks were asked nowhere, so the stop names them (review of
    // readfirst#208: in a repository always too slow for the budget the gate's questions were off with no word).
    if (tag?.[1] === 'touched' && isAbsolute(key) && seen[key] === undefined && !Object.keys(seen).some((k) => /^(?:shown|read):/u.test(k) && k.endsWith(`:${key}`))) {
      if (!unlooked.has(root)) unlooked.set(root, []);
      if (!unlooked.get(root).includes(path)) unlooked.get(root).push(path);
    }
  }
  const gated = Object.keys(seen).some((k) => k.startsWith('denied:'));
  // Every item asked or answered in this session, by any file.
  const idsOf = (re) => new Set(Object.keys(seen).filter((k) => re.test(k)).map((k) => { try { return JSON.parse(k.slice(k.indexOf(':') + 1))[0]; } catch { return null; } }));
  const asked = idsOf(/^(?:ask|answer):/u);
  // Asked by the gate and never answered at all (an unsure answer is an answer: openUnsure names it).
  const answeredIds = idsOf(/^answer:/u);
  const unanswered = new Set([...idsOf(/^ask:/u)].filter((id) => id && !answeredIds.has(id)));
  const passed = [];
  const blocks = [];
  // Checks that did not run block once for a state of the files: the mark says so to the next stop.
  const said = (key) => Boolean(seen[key]);
  const say = (key) => { try { addSeen(stateDir, event.session_id, {}, { [key]: Date.now() }); } catch { /* blocks again next time */ } };
  const tally = { asked: 0, acted: 0, notActed: [] };
  const found = [];
  const notes = [];
  const unchecked = [];
  // The failures the owner let pass (ownerAllows), read from the transcript once, and only by a stop where a check failed.
  let ownerOk = null;
  const allows = () => (ownerOk ??= ownerAllows(event.transcript_path));
  if (lost.length) {
    // Named with git's own words for the first folder, refused once for these files and that kind of error, as a
    // stopFor that throws is.
    const dirs = [...new Set(lost.map((f) => (existsSync(dirname(f)) ? dirname(f) : f)))].sort();
    let why = 'git finds no repository there';
    try { git(dirs[0], 'rev-parse', '--show-toplevel'); } catch (e) { why = errorText(e); }
    const kind = why.replace(/(['"`]).*?\1/gu, '$1…$1').replace(/\d+/gu, 'N');
    const key = `unchecked:${createHash('sha1').update(`${[...lost].sort().join('\0')}\0${kind}`).digest('hex').slice(0, 12)}`;
    const line = `readfirst: the stop could not check ${lost.sort().map((f) => `\`${f}\``).join(', ')}: git finds no repository holding ${lost.length === 1 ? 'it' : 'them'} now (${why}), so the checks the map lists for ${lost.length === 1 ? 'it' : 'them'} did not run and no answer was compared with the change. Fix what stopped it, or say why it cannot be fixed, before you finish.`;
    for (const d of dirs) unchecked.push(`${d}: ${why}`);
    if (said(key)) notes.push(line); else { say(key); blocks.push(line); }
  }
  if (gone.length) {
    // Refused once, as a file not checked is, then each file is marked gone and left out of every later stop: what is
    // gone cannot be checked again, and saying so on every stop refused the stop on every turn (2026-11-15).
    const files = [...gone].sort();
    const them = files.length === 1 ? 'it' : 'them';
    blocks.push(`readfirst: the stop could not check ${files.map((f) => `\`${f}\``).join(', ')}: ${files.length === 1 ? 'its folder is' : 'their folders are'} gone and no repository holds what is left of the path (a worktree or checkout removed in this session, or moved), so the checks the map lists for ${them} did not run. If the work in ${them} was kept (committed and pushed, or moved to another checkout), say where; if not, say so before you finish. Readfirst says this once: later stops leave ${them} out.`);
    // One for each folder removed (the topmost missing folder of the path), as the line counts repositories.
    const removed = (f) => { let d = dirname(f); while (!existsSync(dirname(d)) && dirname(d) !== d) d = dirname(d); return d; };
    for (const d of new Set(files.map(removed))) unchecked.push(`${d}: folder gone`);
    try { addSeen(stateDir, event.session_id, {}, Object.fromEntries(files.map((f) => [`gone:${f}`, Date.now()]))); } catch { /* said again next time */ }
  }
  for (const [root, edited] of [...byRoot].sort(([a], [b]) => a.localeCompare(b))) {
    const r = stopFor(root, edited, timeout, byRoot.size > 1, firstSeen.get(root), { said, say, answers: givenAnswers(seen), head: headOf(seen, root), start: baseOf(seen, root), unlooked: gated ? unlooked.get(root) ?? [] : [], asked, unanswered, allows });
    if (r?.note) notes.push(r.note);
    if (r?.unchecked) unchecked.push(r.unchecked);
    if (r?.found) found.push(...r.found);
    if (r?.pass) passed.push(r.pass);
    if (r?.block) blocks.push(r.block);
    if (r?.tally) { tally.asked += r.tally.asked; tally.acted += r.tally.acted; tally.notActed.push(...r.tally.notActed); }
  }
  // Calls the gate refused and that were never made again (no later `call:` with their sig): if one was among several
  // calls of a response, the others went in without it (ledger gate-refuses-one-edit-of-a-batch). Named once for that
  // set (`refused:said:<hash>`), when the session changed files at all.
  const dropped = byRoot.size ? Object.keys(seen).flatMap((k) => {
    const m = k.match(/^refused:([0-9a-f]{12}):(.+)$/su);
    if (!m || (seen[`redone:${m[1]}`] ?? 0) > seen[k]) return [];
    try { return [String(JSON.parse(m[2])[0])]; } catch { return [m[2]]; }
  }).sort() : [];
  const droppedKey = dropped.length ? `refused:said:${createHash('sha1').update(dropped.join('\0')).digest('hex').slice(0, 12)}` : null;
  if (droppedKey && !said(droppedKey)) {
    say(droppedKey);
    blocks.push(`readfirst: the gate refused these calls and they were never made again:\n- ${dropped.join('\n- ')}\nIf one was among several calls of a response, the others went in without it: check that the files still fit together (run the tests, read the change), make it again, or say why it is not needed, before you finish.`);
  }
  // Answers left unsure with no later answer of another kind block the stop once for that set of items (plan 2.6:
  // `unsure:<hash of their ids>`), named with what each said.
  const unsure = openUnsure(seen);
  const unsureKey = unsure.length ? `unsure:${createHash('sha1').update(unsure.map((a) => a.item).join('\0')).digest('hex').slice(0, 12)}` : null;
  if (unsureKey && !said(unsureKey)) {
    say(unsureKey);
    blocks.push(`readfirst: ${unsure.length} answer(s) of this session are still unsure:\n- ${unsure.map((a) => `\`${a.item}\`: ${a.because}`).join('\n- ')}\nAnswer each again with keeps, not-this or done (${ANSWER_HOW}) once you know, or say why it stays unsure.`);
  }
  const record = { session: String(event.session_id ?? 'none'), at: Date.now(), shown: Object.keys(seen).filter((k) => !/^[a-z]+:/u.test(k)).length, ...tally, resent: Object.keys(seen).filter((k) => k.startsWith('resent:')).length, noFind: Object.keys(seen).filter((k) => k.startsWith('nofindwrite:')).length, misread: Object.keys(seen).filter((k) => k.startsWith('misread:')).length, failed: Object.keys(seen).filter((k) => k.startsWith('failed:')).map((k) => k.slice('failed:'.length)), unsure: unsure.length, untrue: found.length, items: itemTally(seen, found), unchecked: unchecked.length };
  const line = actedLine(record);
  if (line) { try { appendFileSync(join(stateDir, ACTED_LOG), `${JSON.stringify(record)}\n`); } catch { /* the line is still said */ } }
  if (blocks.length) return JSON.stringify({ decision: 'block', reason: [...blocks, ...notes, ...(line ? [line] : [])].join('\n\n') });
  if (passed.length || notes.length || line) return JSON.stringify({ systemMessage: [...passed, ...notes, ...(line ? [line] : [])].join('\n') });
  return null;
}

// The Stop hook's last line (step 4): what the map asked for the files edited, what was done, what was not, and how
// often a refused edit was made again at once. Every item not done is named.
export function actedLine({ shown = 0, asked = 0, acted = 0, notActed = [], resent = 0, noFind = 0, misread = 0, failed = [], unsure = 0, untrue = 0, unchecked = 0 }) {
  if (!asked && !resent && !noFind && !misread && !failed.length && !unsure && !untrue && !unchecked) return null; // notes shown and nothing asked: the stop stays quiet, as before
  const unsureLine = `${unsure ? `; ${unsure} answer(s) left unsure` : ''}${untrue ? `; ${untrue} answer(s) the change does not bear out` : ''}`;
  const not = notActed.length ? `, not done: ${notActed.join('; ')}` : '';
  const again = resent ? `; ${resent} refused edit(s) made again at once with nothing in between, so their notes were likely not read` : '';
  const nofind = noFind ? `; ${noFind} edit(s) added new functions without \`readfirst find\` first` : '';
  const misreadLine = misread ? `; readfirst hit an error reading ${misread} command(s), each counted once per folder it ran in, refused once as writes it could not place` : '';
  // One failed: key per tool and error, so the same error on many calls is one.
  const failedLine = failed.length ? `; the hook failed and let calls through unchecked, with ${failed.length} different error(s) (${failed.join('; ')})` : '';
  return `readfirst, this session: notes shown for ${shown} file(s); asked ${asked} (checks to run, files that change together), done ${acted}${not}${again}${nofind}${misreadLine}${failedLine}${unsureLine}${unchecked ? `; the stop could not check ${unchecked} repository(ies), so their checks did not run` : ''}.`;
}

// The last line of each session in ACTED_LOG, or null when there is none (no session recorded, or no such file).
export function actedSessions(stateDir = tmpdir()) {
  let text = '';
  try { text = readFileSync(join(stateDir, ACTED_LOG), 'utf8'); } catch { return null; }
  const last = new Map();
  for (const l of text.split('\n')) { try { const r = JSON.parse(l); if (r && typeof r.session === 'string') last.set(r.session, r); } catch { /* a line cut short */ } }
  return [...last.values()];
}
// `readfirst hook --report`: the Stop hook's lines of every session kept in ACTED_LOG (the last one of each session),
// added up, with every item not done and how often.
export function hookReport({ stateDir = tmpdir() } = {}) {
  const rows = actedSessions(stateDir);
  if (!rows) return 'readfirst hook --report: no session has been recorded yet (the Stop hook writes one line per session).';
  // The gate's items over every session (plan 2.8): how often each was asked, each kind of answer, and how many the
  // Stop hook found the change did not bear out; most asked first, every one named.
  const items = new Map();
  for (const r of rows) {
    for (const [id, n] of Object.entries(r.items && typeof r.items === 'object' ? r.items : {})) {
      const t = items.get(id) ?? { sessions: 0, asked: 0, false: 0, ...Object.fromEntries(ANSWER_KINDS.map((k) => [k, 0])) };
      t.sessions++;
      for (const k of ['asked', 'false', ...ANSWER_KINDS]) t[k] += Number(n?.[k]) || 0;
      items.set(id, t);
    }
  }
  const itemRows = [...items].sort((a, b) => b[1].asked - a[1].asked || a[0].localeCompare(b[0])).map(([id, t]) => `- \`${id}\`: asked ${t.asked} time(s) in ${t.sessions} session(s); ${ANSWER_KINDS.map((k) => `${k} ${t[k]}`).join(', ')}; not borne out ${t.false}`);
  const sum = (k) => rows.reduce((n, r) => n + (Number(r[k]) || 0), 0);
  const counts = new Map();
  for (const r of rows) for (const x of r.notActed ?? []) counts.set(x, (counts.get(x) ?? 0) + 1);
  const failures = new Map();
  for (const r of rows) for (const x of Array.isArray(r.failed) ? r.failed : []) failures.set(x, (failures.get(x) ?? 0) + 1);
  const asked = sum('asked');
  return [
    `readfirst hook --report: ${rows.length} session(s)`,
    `- notes shown for ${sum('shown')} file(s)`,
    `- asked ${asked}, done ${sum('acted')}, not done ${asked - sum('acted')}`,
    `- refused edits made again at once with nothing in between: ${sum('resent')}, in ${rows.filter((r) => r.resent > 0).length} session(s)`,
    `- edits that added new functions without \`readfirst find\` first: ${sum('noFind')}, in ${rows.filter((r) => r.noFind > 0).length} session(s)`,
    `- commands readfirst hit an error reading, each counted once per folder it ran in (refused once as writes it could not place): ${sum('misread')}, in ${rows.filter((r) => r.misread > 0).length} session(s)`,
    `- errors the hook let calls through unchecked on: ${failures.size} different, in ${rows.filter((r) => Array.isArray(r.failed) && r.failed.length).length} session(s)`,
    `- answers left unsure at the stop: ${sum('unsure')}, in ${rows.filter((r) => r.unsure > 0).length} session(s)`,
    `- answers the change did not bear out at the stop: ${sum('untrue')}, in ${rows.filter((r) => r.untrue > 0).length} session(s)`,
    `- repositories the stop could not check (its checks did not run): ${sum('unchecked')}, in ${rows.filter((r) => r.unchecked > 0).length} session(s)`,
    ...(itemRows.length ? ['Items the gate asked, most asked first:', ...itemRows] : []),
    ...(failures.size ? ['Hook errors, in most sessions first:', ...[...failures].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([x, n]) => `- ${x} (${n})`)] : []),
    ...(counts.size ? ['Not done, most often first:', ...[...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([x, n]) => `- ${x} (${n})`)] : []),
  ].join('\n');
}

// The Stop hook for one repository: its map's checks for the files edited there that are still changed.
// answers: the session's answers to the gate (givenAnswers), compared with the change at the end; `found` in the result
// names the items whose last answer the change does not bear out.
// head: the commit the session started from there (headOf), null when the state does not say; start: what the working
// tree held then (baseOf), null when the state does not say.
function stopFor(root, edited, timeout, named, since, { said = () => false, say = () => {}, answers = [], head = null, start = null, unlooked = [], asked = new Set(), unanswered = new Set(), allows = () => new Set() } = {}) {
  try {
    if (!existsSync(join(root, MAP_PATH))) {
      // No map here means nothing to check, unless the commit has one that is not in the working tree (a sparse
      // checkout that leaves .readfirst/ out, or a map deleted in the session): then the checks could not run, said
      // like any stop that could not check (review of readfirst#207).
      let committed = false;
      try { git(root, 'cat-file', '-e', `HEAD:${MAP_PATH}`); committed = true; } catch { committed = false; }
      if (!committed) return null;
      throw Object.assign(new Error(`${MAP_PATH} is in the commit checked out but not in the working tree (a sparse checkout that leaves it out, or a map deleted in the session)`), { ours: true });
    }
    // git 2.43 reads a cut or damaged index without a word: `git status` exits 0 with files listed as deleted and
    // untracked (review of readfirst#207), so every answer below would rest on it. The index ends with the hash of all
    // before it (SHA-1 or SHA-256, as the repository's objects); one that does not match is a stop that could not
    // check. An all-zero end is an index written with index.skipHash, which keeps no hash to compare.
    {
      const at = resolve(root, git(root, 'rev-parse', '--git-path', 'index').trim());
      if (existsSync(at)) {
        const algo = git(root, 'rev-parse', '--show-object-format').trim() === 'sha256' ? 'sha256' : 'sha1';
        const size = algo === 'sha256' ? 32 : 20;
        const bytes = readFileSync(at);
        const end = bytes.subarray(Math.max(0, bytes.length - size));
        if (bytes.length <= size || (end.some((b) => b !== 0) && !createHash(algo).update(bytes.subarray(0, bytes.length - size)).digest().equals(end))) throw Object.assign(new Error(`the index file (${relative(root, at) || at}) does not match the hash at its end: it is cut or damaged, and git reads it without saying so, so its answers about this repository cannot be trusted`), { ours: true });
        // A split index keeps most entries in a sharedindex.<hash> file, named by the hash at its end, and git reads a
        // damaged one without a word too (review of readfirst#207). The one the index uses is named in its `link`
        // extension: that one is checked, as git reads it, never an old one left in the folder (that would refuse a
        // stop for a file nothing reads).
        let link = null;
        try { link = sharedIndexOf(bytes, size); } catch (e) { throw Object.assign(new Error(`the index file (${relative(root, at) || at}) could not be read to its extensions (${e.message}), so whether it uses a shared index, and that file's state, are not known`), { ours: true }); }
        const shared = dirname(resolve(root, git(root, 'rev-parse', '--git-path', 'sharedindex.x').trim()));
        const names = link ? [`sharedindex.${link}`].filter((f) => existsSync(join(shared, f))) : [];
        for (const f of names) {
          const b = readFileSync(join(shared, f));
          const tail = b.subarray(Math.max(0, b.length - size));
          if (b.length <= size || tail.toString('hex') !== f.slice('sharedindex.'.length) || !createHash(algo).update(b.subarray(0, b.length - size)).digest().equals(tail)) throw Object.assign(new Error(`the shared index file ${relative(root, join(shared, f)) || f} does not match the hash at its end and in its name: it is cut or damaged, and git reads it without saying so, so its answers about this repository cannot be trusted`), { ours: true });
        }
      }
    }
    const at = named ? ` in ${basename(root)}` : '';
    const dirty = new Set(git(root, 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all').split('\0').filter(Boolean).map((l) => l.slice(3)));
    // Files changed since the session first wrote here that no tool call named (a script, a generator, a build): a check
    // that never ran on them is a check skipped. Two seconds of slack for file systems that keep whole seconds.
    const unnamed = Number.isFinite(since)
      ? [...dirty].filter((f) => !edited.includes(f) && f !== MAP_PATH && (() => { try { return statSync(join(root, f)).mtimeMs >= since - 2000; } catch { return false; } })()).sort()
      : [];
    edited = [...edited, ...unnamed];
    // On the base branch itself (main with no origin/main), with no base branch, or after a push to main, a file committed in the session looks
    // unchanged, and committing before the stop skipped its checks: the files of commits made since the session first
    // marked a file in this repository count too.
    let changed = [];
    let known = true;
    try { const c = changedFiles(root); changed = c.files; known = !c.here; } catch { known = false; }
    // git keeps whole seconds: `committed` (files that count as edited) takes the mark's own second too, so nothing the
    // session committed is missed; `committedAfter` (files that satisfy a "change together") takes only commits from a
    // later second, so a commit made before the session never stands in for a partner it left behind.
    const committed = new Set();
    const committedAfter = new Set();
    if (Number.isFinite(since)) {
      try {
        for (const block of git(root, 'log', `--since=@${Math.floor(since / 1000)}`, '--format=%x01%ct', '--name-only', '-z', 'HEAD').split('\x01').filter(Boolean)) {
          const [ct, ...names] = block.split(/[\0\n]/u).filter(Boolean);
          for (const n of names) { committed.add(n); if (Number(ct) * 1000 > since) committedAfter.add(n); }
        }
      } catch { /* no commits */ }
    }
    const targets = edited.filter((f) => dirty.has(f) || changed.includes(f) || committed.has(f)).sort();
    if (!targets.length) return null;
    const files = repoFiles(root);
    // A map broken in itself blocks the stop once with what is wrong; whatever it still gives is checked.
    let map = null;
    let broken = [];
    try { map = readMapFile(root); broken = mapProblems(map, files, { placement: false }); } catch (e) { broken = [e.message]; }
    let list = null;
    const imports = edgesWith(files, targets, readText(root));
    if (map) try { list = readList({ map, files, imports, targets }); } catch { list = null; }
    // Refused once for the map as it is (`unchecked:<root>:<hash of the map file>`), then said as a note on every later
    // stop, and refused again when the map changes: until 2026-11-14 it refused every stop, so a session that could not
    // fix the map could not stop (ledger broken-map-refuses-every-stop).
    const brokenText = broken.length ? `readfirst${at}: ${brokenMapLine(broken, Boolean(list))}${list ? '' : ' The checks for the files you edited were not run.'} Fix it before you finish.` : null;
    let mapBytes = '';
    try { mapBytes = readFileSync(join(root, MAP_PATH)); } catch { mapBytes = broken.join('\n'); }
    const brokenKey = brokenText ? `unchecked:${root}:${createHash('sha1').update('map\0').update(mapBytes).digest('hex').slice(0, 12)}` : null;
    const brokenLine = brokenText && !said(brokenKey) ? brokenText : null;
    if (brokenLine) say(brokenKey);
    const brokenNote = brokenText && !brokenLine ? brokenText : null;
    const noteWith = (n) => [n, brokenNote].filter(Boolean).join('\n') || null;
    if (!list) return brokenLine ? { block: brokenLine } : brokenNote ? { note: brokenNote } : null;
    // The rules and risks of files the gate let through with no time to look them up, asked nowhere in the session:
    // named, once for that set (`unasked:<root>:<hash of the ids>`). An answer cannot be given for an item never asked,
    // so the agent is sent to the notes.
    let unaskedSaid = null;
    const lateHere = unlooked.filter((p) => targets.includes(p)).sort();
    if (lateHere.length) {
      const open = noteItems(readList({ map, files, imports: edgesWith(files, lateHere, readText(root)), targets: lateHere })).filter((i) => !asked.has(i.id));
      const key = open.length ? `unasked:${root}:${createHash('sha1').update(open.map((i) => i.id).sort().join('\0')).digest('hex').slice(0, 12)}` : null;
      if (key && !said(key)) {
        say(key);
        const one = lateHere.length === 1;
        unaskedSaid = `readfirst${at}: the gate had no time to look up ${lateHere.join(', ')}, so ${one ? 'its' : 'their'} rules and risks were never asked:\n- ${open.map((i) => `\`${i.id}\`: ${i.text}`).join('\n- ')}\nRead ${one ? 'its' : 'their'} notes (\`npx readfirst read ${lateHere.join(' ')}\`) and say how the change keeps each, before you finish.`;
      }
    }
    // The items of the changed files the gate asked and no answer came for: the edit it asked about was refused and the
    // file changed another way (a command, a script), so the question was left with nothing (review of 2026-11-14: the
    // stop passed with its checks). Named with the files, once for that set (an `unasked:` key too); an asked item can
    // still be answered.
    const rows = new Map();
    for (const [id, row, text] of [...list.rules.map((r) => [itemId('rule', r.id, r.rule), r, `Rule ${r.id}: ${r.rule}`]), ...list.risks.map((r) => [itemId('risk', r.group, r.text), r, `Risk: ${r.text}`])]) {
      if (!unanswered.has(id)) continue;
      const was = rows.get(id);
      rows.set(id, { id, text, for: [...new Set([...(was?.for ?? []), ...(row.for ?? []).filter((f) => targets.includes(f))])].sort() });
    }
    const silent = [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
    const silentKey = silent.length ? `unasked:${root}:${createHash('sha1').update(`asked\0${silent.map((i) => i.id).join('\0')}`).digest('hex').slice(0, 12)}` : null;
    if (silentKey && !said(silentKey)) {
      say(silentKey);
      const where = [...new Set(silent.flatMap((i) => i.for))].sort();
      unaskedSaid = [unaskedSaid, `readfirst${at}: the gate asked about ${where.join(', ')} and these were never answered, though the ${where.length === 1 ? 'file' : 'files'} changed:\n- ${silent.map((i) => `\`${i.id}\`: ${i.text}`).join('\n- ')}\nAnswer each (${ANSWER_HOW}), or say why it need not be, before you finish.`].filter(Boolean).join('\n');
    }
    // Answers the change does not bear out (plan 2.7), by each item's last answer: a not-this whose item the final diff
    // (judged again, as `readfirst diff` judges it) touches by a name outside its symbols; below, a done whose item's
    // checks did not all pass here. Said once for the same items, like every refusal of the stop.
    const last = lastAnswers(answers);
    const items = new Map([...list.rules.map((r) => [itemId('rule', r.id, r.rule), r]), ...list.risks.map((r) => [itemId('risk', r.group, r.text), r])]);
    const untrue = [];
    const notThis = [...items.keys()].filter((id) => last.get(id)?.answer === 'not-this');
    // Judged on the session's own diff: from the commit the repository was at before its first call (`head:`), to the
    // working tree, with files git does not track yet counted whole. A state from an older readfirst has no such commit:
    // nothing is compared, and the stop says so.
    // A starting commit no longer under HEAD (a branch switch, a rebase, a commit gone) would put another branch's
    // changes in the diff, and a diff git cannot make would say nothing at all: both say so instead (review of
    // readfirst#204).
    // The diff starts from what the working tree held at the start (`base:`, baseOf): changes already made then, and
    // files git did not track then, are not the session's. A start only partly known (more untracked files than
    // PRE_MAX, or no snapshot) compares nothing and says so.
    const notCompared = (why) => `readfirst${at}: ${notThis.length} not-this answer(s) were not compared with the change: ${why}.`;
    let noStart = notThis.length && (head === null || !start) ? notCompared("this session's starting commit was not recorded (a state from an older readfirst)") : null;
    if (notThis.length && head && !noStart) {
      // cut: head is a commit sha shortened for the message, not a list.
      try { git(root, 'merge-base', '--is-ancestor', head, 'HEAD'); } catch { noStart = notCompared(`this session started at ${head.slice(0, 12)}, which is not under the commit checked out now (a branch switch or a rebase)`); }
    }
    if (notThis.length && !noStart && start.snapshot === null) noStart = notCompared(`the working tree at the session's start could not be recorded (${start.why})`);
    if (notThis.length && !noStart && start.untracked === null) noStart = notCompared(start.count > PRE_MAX ? `the session started with ${start.count} untracked files, more than the ${PRE_MAX} readfirst records, so its starting point is only partly known` : 'the files git did not track at the session\'s start could not be listed');
    if (notThis.length && !noStart) {
      let changes = null;
      try {
        // A repository with no commit yet started from the empty tree, asked of git: its name differs between SHA-1 and
        // SHA-256 repositories (review of readfirst#204: a fixed SHA-1 name failed in a SHA-256 one).
        const from = start.snapshot || execFileSync('git', ['-C', root, 'hash-object', '-t', 'tree', '--stdin'], { encoding: 'utf8', input: '', stdio: ['pipe', 'pipe', 'pipe'], env: gitEnv() }).trim();
        changes = parseGitDiff(git(root, 'diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', from));
        const before = new Set(start.untracked);
        for (const f of git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) if (!changes.has(f) && !before.has(f)) changes.set(f, { lines: new Set(), text: [], whole: true });
        // readfirst keeps no copy of an untracked file from the start, so what the session changed in one is not judged:
        // said, never left out silently. One the session then added to git shows in the diff as new from its first line
        // (review of readfirst#204), so it leaves the diff too.
        const unkept = [...new Set([...targets, ...changes.keys()])].filter((f) => before.has(f)).sort();
        for (const f of unkept) changes.delete(f);
        if (unkept.length) noStart = `readfirst${at}: ${unkept.map((f) => `\`${f}\``).join(', ')} ${unkept.length === 1 ? 'was' : 'were'} not tracked by git when the session began; anything changed there since was not compared with its ${notThis.length} not-this answer(s).`;
        // Other people's commits reach the branch by more than merges: a pull that fast-forwards, a rebase, a
        // cherry-pick, a `merge --squash` then commit (review of readfirst#204: each refused a right not-this). git's
        // HEAD reflog says how HEAD moved since the start, read back to the last entry at the starting commit: a
        // `commit:`, `commit (amend):` or `commit (initial):` is the session's own (but not one with git's squash
        // message); every other move (pull, merge, rebase, cherry-pick, reset, checkout...) brought what changed between
        // its old and new commit, and those files leave the diff and are named as not compared, with the moves. Never by
        // dates: a clock is a guess. A reflog that does not reach back to the start (reflogs off, expired) compares no
        // not-this and says so.
        // No starting commit, no move to read (and rev-parse HEAD fails in a repository with no commit).
        const at0 = head ? git(root, 'rev-parse', '--verify', '-q', 'HEAD').trim() : '';
        if (head && at0 !== head) {
          const log = git(root, 'reflog', 'show', '--format=%H%x09%gs', 'HEAD').split('\n').filter(Boolean).map((l) => ({ sha: l.slice(0, l.indexOf('\t')), what: l.slice(l.indexOf('\t') + 1) }));
          const back = log.findIndex((e) => e.sha === head);
          if (back < 0) {
            changes = null;
            // cut: the commit shas are shortened for the message.
            noStart = notCompared(`HEAD moved since the session began (${head.slice(0, 12)} to ${at0.slice(0, 12)}), and git's HEAD reflog does not reach back to the start, so the session's own commits cannot be told from what came in (reflog unavailable)`);
          } else {
            const brought = new Set();
            const moves = new Set();
            for (let i = 0; i < back; i++) {
              const { what } = log[i];
              const squash = /^commit[^:]*: Squashed commit of the following/u.test(what);
              if (/^commit(?: \((?:amend|initial)\))?: /u.test(what) && !squash) continue;
              // A move made by `git update-ref` with no -m leaves an empty message: named as such, never as a blank.
              moves.add(squash ? 'merge --squash' : what.slice(0, what.indexOf(':') < 0 ? what.length : what.indexOf(':')).trim() || 'no reflog message');
              for (const f of git(root, 'diff', '--name-only', '-z', '--no-renames', log[i + 1].sha, log[i].sha).split('\0').filter(Boolean)) brought.add(f);
            }
            const broughtHere = [...brought].filter((f) => changes.has(f)).sort();
            for (const f of broughtHere) changes.delete(f);
            if (broughtHere.length) noStart = [noStart, `readfirst${at}: ${broughtHere.map((f) => `\`${f}\``).join(', ')} ${broughtHere.length === 1 ? 'was' : 'were'} changed since the session began by moves of HEAD it did not commit itself (${[...moves].join('; ')}); what changed there was not compared with its ${notThis.length} not-this answer(s).`].filter(Boolean).join('\n');
          }
        }
      } catch (e) { changes = null; noStart = notCompared(`the session's diff could not be read (${errorText(e)})`); }
      if (changes) try {
        judge(list, { changes, read: readText(root), files, imports });
        for (const it of noteItems(list)) {
          if (!notThis.includes(it.id)) continue;
          const given = new Set(last.get(it.id).symbols);
          const outside = it.by.filter((s) => !given.has(s));
          if (outside.length) untrue.push({ id: it.id, by: it.by, line: `\`${it.id}\` was answered not-this (${[...given].map((s) => `\`${s}\``).join(', ')}), but the change touches it by ${outside.map((s) => `\`${s}\``).join(', ')}` });
        }
      } catch (e) { noStart = [noStart, notCompared(`the session's diff could not be judged (${errorText(e)})`)].filter(Boolean).join('\n'); }
    }
    const answerLine = () => {
      if (!untrue.length) return null;
      const key = `untrue:${root}:${createHash('sha1').update(untrue.map((u) => u.id).sort().join('\0')).digest('hex').slice(0, 12)}`;
      if (said(key)) return null;
      say(key);
      // The names the session's diff touches a not-this's item by are kept as asked (`ask:`), so the gate takes an answer
      // that names them: it holds a not-this to the names the item was asked by, and the gate had asked it by one edit's
      // names only (2026-12-14: the stop named `bashReads` from an import line, and the gate refused a not-this naming it).
      for (const u of untrue) if (u.by?.length) say(`ask:${JSON.stringify([u.id, u.by])}`);
      return `readfirst${at}: ${untrue.length} answer(s) of this session the change does not bear out:\n- ${untrue.map((u) => u.line).join('\n- ')}\nAnswer them again (${ANSWER_HOW}; a not-this may name what the change touches each by, above), or say why, before you finish.`;
    };
    // Files left behind: what the map says changes together with an edited file, against everything changed so far,
    // the session's own commits included: they make a file count as edited, so its partner in the same commits counts
    // as changed too (a pair committed together was reported as left behind until 0.27.1).
    const all = [...new Set([...dirty, ...changed, ...committedAfter])];
    const missing = list.together.filter((t) => !all.some(matcher(t.also)));
    if (!list.checks.length && !missing.length) {
      const answersSaid = answerLine();
      const found = untrue.map((u) => u.id);
      if (!brokenLine && !answersSaid && !unaskedSaid) return found.length || noStart || brokenNote ? { found, note: noteWith(noStart) } : null;
      return { block: [brokenLine, answersSaid, unaskedSaid].filter(Boolean).join('\n'), found, note: noteWith(noStart) };
    }
    const trusted = trustedRuns(root, since);
    const skipped = list.checks.filter((c) => !trusted.runs.has(c.run)).map((c) => c.run);
    const result = verifyChecks(root, list.checks.filter((c) => trusted.runs.has(c.run)), { timeout });
    const failed = result.filter((c) => c.status !== 'pass');
    // A failure the owner let pass in this session (`allow:<its id>` in a message of theirs: ownerAllows, read only when
    // a check failed) is not refused, and is said with its id. Any other failure, the same check with another failing
    // test among them, has another id and is refused as before; the refusal gives each its id, for the owner to name.
    // Until 2026-12-12 a failure the owner knew and let stand refused every turn's stop (stop-repeats-known-red).
    const repo = failed.length ? repoIdOf(root) ?? root : root;
    for (const c of failed) c.red = redId(repo, c);
    const ok = failed.length ? allows() : new Set();
    const allowed = failed.filter((c) => ok.has(c.red));
    const blocking = failed.filter((c) => !ok.has(c.red));
    const allowedLine = allowed.length ? ` ${allowed.map((c) => `\`${c.run}\``).join(', ')} failed as the owner allowed in this session (${allowed.map((c) => `allow:${c.red}`).join(', ')}), so ${allowed.length === 1 ? 'it is' : 'they are'} not refused.` : '';
    // A done whose item has checks (a rule's own, a risk's group's) that did not all pass in this run. A failure the owner
    // allowed counts as passed here: it is the same failure, no new failing test.
    const passed = new Set(result.filter((c) => c.status === 'pass' || ok.has(c.red)).map((c) => c.run));
    for (const [id, row] of items) {
      if (last.get(id)?.answer !== 'done') continue;
      const own = id.startsWith('rule:') ? (map.rules ?? []).find((r) => r.id === row.id)?.checks : (map.groups ?? []).find((g) => g.id === row.group)?.checks;
      const open = (own ?? []).map((c) => c.run).filter((r) => !passed.has(r));
      if (open.length) untrue.push({ id, line: `\`${id}\` was answered done, but ${open.map((r) => `\`${r}\` ${result.find((c) => c.run === r)?.status ?? 'did not run'}`).join(', ')}` });
    }
    const answersSaid = answerLine();
    const found = untrue.map((u) => u.id);
    const notRun = skipped.length ? ` Not run, because ${trusted.why}: ${skipped.map((r) => `\`${r}\``).join(', ')}; run \`npx readfirst verify\` to run them on purpose.` : '';
    const byCommand = unnamed.filter((f) => targets.includes(f));
    const fromCommands = byCommand.length ? ` Changed in this session by commands readfirst could not read, so checked too: ${byCommand.join(', ')}.` : '';
    // Checks that did not run block the stop once for this state of the files (0.27.1: they used to pass it with a note).
    const state = skipped.length ? `notrun:${root}:${treeState(root, dirty)}` : null;
    const blockNotRun = state && !said(state);
    if (blockNotRun) say(state);
    const tally = {
      asked: list.checks.length + list.together.length,
      acted: result.length - failed.length + list.together.length - missing.length,
      notActed: [...failed.map((c) => `\`${c.run}\` ${c.status}${ok.has(c.red) ? ` (allowed: ${c.red})` : ''}`), ...skipped.map((r) => `\`${r}\` not run`), ...missing.map((t) => `${t.also.join(', ')} not changed with ${t.for.join(', ')}`)],
    };
    if (!blocking.length && !missing.length && !brokenLine && !blockNotRun && !answersSaid && !unaskedSaid) return { tally, found, note: noteWith(noStart), pass: `readfirst verify${at}: ${result.length - allowed.length} check(s) passed for ${targets.length} edited file(s).${allowedLine}${notRun}${fromCommands}` };
    return { tally, found, note: noteWith(noStart), block: [
      ...(brokenLine ? [brokenLine] : []),
      ...(answersSaid ? [answersSaid] : []),
      ...(unaskedSaid ? [unaskedSaid] : []),
      ...(blocking.length ? [`readfirst verify${at}: ${blocking.length} of ${result.length} check(s) the map lists for the files you edited failed. Fix them before you finish. If one is a failure the owner knows and lets stand, only the owner can let it pass, by writing \`allow:<its id>\` (${blocking.map((c) => c.red).join(', ')}) in a message of their own: an allow you write is not read.${allowedLine}${notRun}${fromCommands}`] : []),
      ...(blockNotRun && !blocking.length ? [`readfirst verify${at}: ${skipped.length} check(s) the map lists for the files you edited did not run (${result.length - allowed.length} ran and passed).${allowedLine}${notRun} Run it, or say why they need not run, before you finish.${fromCommands}`] : []),
      ...(allowed.length && !blocking.length && !blockNotRun ? [`readfirst verify${at}:${allowedLine}`] : []),
      ...missing.map((t) => `readfirst${at}: ${t.for.join(', ')} changed, but none of ${t.also.join(', ')} did. The map says they change together: ${t.why}. Change it too, or say why it does not apply, before you finish.`),
      ...blocking.map((c) => `\n--- ${c.run} (${c.status}${c.code != null ? `, exit ${c.code}` : ''}; id ${c.red})${c.why ? ` covers ${c.why}` : ''}; last lines:\n${c.output ?? ''}${c.hint ? `\nIt looks like ${c.hint}.` : ''}`),
    ].join('\n') };
  } catch (e) {
    // The stop could not check this repository (a broken index, a git that fails): until this said nothing at all, and
    // the checks were skipped silently. It is said, refused once for the repository and the kind of error (quoted
    // values and numbers left out, as for failed:), and counted in the session's line.
    const why = errorText(e);
    const kind = why.replace(/(['"`]).*?\1/gu, '$1…$1').replace(/\d+/gu, 'N');
    const key = `unchecked:${root}:${createHash('sha1').update(kind).digest('hex').slice(0, 12)}`;
    const line = `readfirst${named ? ` in ${basename(root)}` : ''}: the stop could not check this repository (${why}), so the checks the map lists for the files you edited did not run and no answer was compared with the change. Fix what stopped it, or say why it cannot be fixed, before you finish.`;
    if (said(key)) return { unchecked: why, note: line };
    say(key);
    return { unchecked: why, block: line };
  }
}

// The state of a repository's files, as a short hash: HEAD and each changed file with its size and time.
function treeState(root, dirty) {
  let head = '';
  try { head = git(root, 'rev-parse', '--verify', '-q', 'HEAD').trim(); } catch { head = ''; }
  const parts = [...dirty].sort().map((f) => { try { const st = statSync(join(root, f)); return `${f}\0${st.size}\0${st.mtimeMs}`; } catch { return `${f}\0gone`; } });
  return createHash('sha1').update([head, ...parts].join('\0')).digest('hex').slice(0, 16);
}
