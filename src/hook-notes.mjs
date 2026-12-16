// What the gate and the Stop hook both ask of a call: where it could land, and the notes for the files it changes.
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { MAP_PATH, mapProblems } from './map.mjs';
import { pendingDue, pendingLine, pendingUpkeep } from './pending.mjs';
import { judge, textChange } from './trigger.mjs';
import { HELD_PATH, parseHeld } from './held.mjs';
import { readList } from './readlist.mjs';
import { cachedBrokeBefore, cachedEdges } from './hook-cache.mjs';
import { git, readMapFile, readText, repoFiles, repoOf, rootOf, VERSION } from './repo.mjs';
import { physical } from './hook-state.mjs';
import { brief, noteItems, noteStates } from './notes.mjs';


// The branch a repository is on, or the commit when none is checked out; '' when git cannot say. `known` keeps the
// answers of one call.
export function branchOf(root, known = new Map()) {
  if (!known.has(root)) {
    let b = '';
    try { b = git(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim(); if (b === 'HEAD') b = git(root, 'rev-parse', 'HEAD').trim(); } catch { b = ''; }
    known.set(root, b);
  }
  return known.get(root);
}

// The checkout a `git worktree add` will make (shellWrites' worktrees), worked out as git does, before it runs: the
// repository it is added to (`from`, as git gives its top level), its folder (`at`, as physical gives it), the branch it
// will be on (as branchOf will say it there: the commit when detached) and the commit it starts at. -b/-B: that new
// branch, at the commit given or HEAD; --detach: the commit given, or HEAD; no commit given: the branch named as its
// folder, made from HEAD when there is none; a local branch: that branch; another commit: that commit, detached; a name
// no commit has but one remote's branch has: a new branch of that name there (git's guess). null when git cannot tell (no
// repository there, a name that resolves to nothing) or the folder is there and not empty, where git adds none.
export function newWorktree(w) {
  const from = repoOf(w.from);
  if (!from) return null;
  const at = physical(w.at);
  try { if (readdirSync(at).length) return null; } catch { /* not there yet */ }
  const commitOf = (ref) => { try { return git(from, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`).trim() || null; } catch { return null; } };
  const local = (name) => { try { git(from, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`); return true; } catch { return false; } };
  const made = (branch, ref) => { const commit = commitOf(ref); return commit ? { at, from, branch: branch ?? commit, commit } : null; };
  if (w.branch) return made(w.branch, w.commit ?? 'HEAD');
  if (w.detach) return made(null, w.commit ?? 'HEAD');
  const name = w.commit ?? basename(at);
  if (local(name)) return made(name, `refs/heads/${name}`);
  if (w.commit == null) return made(name, 'HEAD');
  if (commitOf(w.commit)) return made(null, w.commit);
  let remotes = [];
  try { remotes = git(from, 'for-each-ref', '--format=%(refname)', 'refs/remotes/').split('\n').filter((r) => r.split('/').slice(3).join('/') === w.commit); } catch { remotes = []; }
  return remotes.length === 1 ? made(w.commit, remotes[0]) : null;
}

// The repositories each write a Bash command cannot place could land in (shellWrites' unknown), whatever folder the
// session runs in. With no known start (`prefix` ''), any repository the session knows (the call folder's and those of
// the files it marked), or any at all when it knows none. With a prefix: the repository holding that folder; else the
// repositories below it, which a partly known path (`$S/w-$rev/f`) can reach: those the session knows, those the
// command itself makes (`made`: git worktree add, clone, init) and those found on disk (reposUnder). A new path mktemp
// makes (`fresh`) has nothing below it: only the repository holding its folder counts. A write with none is outside
// every repository and dropped: a temporary folder, a scratch folder with no checkout in it. Until 2026-11-13 the
// repository was the call's folder alone, so a session started above its repositories (`cd $R/repo && echo > src/f`)
// was never asked, and every write to $TMPDIR or a mktemp folder was.
// A part not known inside one folder name (`within`: `/tmp/zz-$r/f`) narrows that to the folders whose name fits its
// known letters (/tmp/zz-*) and what is below them: it walked all of /tmp, 12 s, and named every repository there
// (2026-11-13). The walks share 2000 folders and the time until `until`.
// Whether writes readfirst cannot place make the gate refuse the call once. Not those that only move between commits
// or install packages (`moves`, from shellWrites: git checkout of a branch, merge, rebase, pull, a stash, npm
// install...): the refusal could name no file to read. What a checkout, merge, reset or pull brings is committed code,
// whose checks are the PR of its commit: the Stop hook does not check it (after the move the tree is clean against the
// new HEAD; the HEAD reflog tells it from the session's own commits). What a move leaves changed in the working tree (a
// stash pop) is checked at the stop, and an edit on top is asked about as any edit. Their line is shown, without
// refusing (review of readfirst#225: `git checkout -q main` and `git pull` were each refused once, naming no file). Not
// asked either: a cherry-pick or `stash branch`, which brings in changes no PR reviewed.
// Nor a script file outside every repository run from a folder outside every repository (`outside`, couldLandIn:
// `cd ~/tools && bash fetch.sh > fetch.log`): the refusal could name no file to read either, and made again the command
// went through anyway (2026-12-12). The repositories it could land in still get the start mark, so the Stop hook checks
// what it changes there. One run from a repository, or kept in one, is still refused.
export function refuses(unplaced) {
  return unplaced.some((u) => !u.moves && !u.outside);
}
// Returns [{ ...unknown, roots }], roots empty when no repository is known at all (it could be any).
export function couldLandIn(unknown, seen, cwd, made = [], until = Infinity) {
  const walk = { left: 2000, until };
  const known = new Map();
  const roots = new Set();
  const here = repoOf(cwd);
  if (here) roots.add(here);
  for (const k of Object.keys(seen)) {
    const m = k.match(/^(?:start:(.+)|touched:(.+)|(?:shown|read):[^:]*:(.+)|(\/.+))$/su);
    if (!m) continue;
    if (m[1]) { roots.add(m[1]); continue; }
    const root = rootOf(m[2] ?? m[3] ?? m[4], known);
    if (root) roots.add(root);
  }
  const out = [];
  for (const u of unknown) {
    // A script file in no repository, run from a folder in no repository (shellWrites' `script` and `runsIn`), both there
    // as paths this process can read (a folder it cannot read is not known to be outside): `outside`, which refuses()
    // lets through.
    const outside = Boolean(u.script && u.runsIn && existsSync(u.script) && existsSync(u.runsIn) && !rootOf(u.script, known) && !repoOf(u.runsIn));
    if (!u.prefix) { out.push({ ...u, roots: [...roots], ...(outside ? { outside } : {}) }); continue; }
    const dir = u.prefix.endsWith('/') ? u.prefix : `${u.prefix}/`;
    const own = rootOf(join(dir, 'x'), known);
    if (own) { out.push({ ...u, roots: [own] }); continue; }
    // A new mktemp path, or a file whose name alone is not known (`$S/out-$k.txt`), is in that folder: nothing below.
    if (u.fresh || u.direct) continue;
    // The first folder name below dir a repository is in ('' for dir itself: a checkout the command makes whose own name
    // is not known), and whether it fits `within`.
    const w = u.within;
    const fits = (name) => !w || name === '' || (name.length >= w.pre.length + w.post.length && name.startsWith(w.pre) && name.endsWith(w.post));
    const under = (r) => `${r}/`.startsWith(dir) && fits(`${r}/`.slice(dir.length).split('/')[0]);
    let starts = [dir];
    if (w) { try { starts = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && fits(e.name)).map((e) => join(dir, e.name)); } catch { starts = []; } }
    const disk = { found: [], cut: null };
    for (const s of starts) { const r = reposUnder(s, walk); disk.found.push(...r.found); if (r.cut) { disk.cut = r.cut; break; } }
    const where = [...new Set([...[...roots].filter(under), ...made.filter(under), ...disk.found])];
    if (where.length || disk.cut) out.push({ ...u, roots: where, ...(disk.cut ? { looked: disk.cut } : {}) });
  }
  return out;
}

// The checkouts (a folder with a .git in it) in a folder and below it, five deep, from a walk of at most `walk.left`
// folders (shared by the walks of one call) and until `walk.until`; node_modules and .git are not entered. cut: the
// folder the walk stopped in when it reached either, so the caller counts a repository as possible there rather than
// none.
function reposUnder(dir, walk = { left: 2000, until: Infinity }) {
  const found = [];
  // The root stays `/`: stripped to '' it could not be read, and a write under `/$D` was dropped without a word (review
  // of 2026-11-13).
  const queue = [[dir === '/' ? '/' : dir.replace(/\/$/u, ''), 0]];
  while (queue.length) {
    const [d, depth] = queue.shift();
    // cut: the walk stops after `walk.left` folders or at `walk.until`; `cut` names where, and couldLandIn then keeps
    // the write as possible
    if (--walk.left < 0 || Date.now() > walk.until) return { found, cut: d };
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    if (entries.some((e) => e.name === '.git')) { found.push(d); continue; }
    if (depth >= 5) continue;
    for (const e of entries) if (e.isDirectory() && e.name !== 'node_modules') queue.push([join(d, e.name), depth + 1]);
  }
  return { found, cut: null };
}

// Once per session for each repository edited: map edits waiting a week or ten merges on its upkeep branch
// (src/pending.mjs). The repository is found from the file, as in notesFor.
export function pendingNotes(targets, seen, now) {
  const out = [];
  const known = new Map();
  for (const root of new Set(targets.map((abs) => rootOf(abs, known)))) {
    const key = `pending:${root}`;
    if (!root || seen[key]) continue;
    seen[key] = now;
    const p = pendingUpkeep(root, { now });
    if (pendingDue(p)) out.push(`readfirst: ${pendingLine(p)}.`);
  }
  return out;
}

// What a repository's notes are read from, worked out once per call: its files, map, import graph (kept between calls
// by src/hook-cache.mjs) and the commit its clean files are at.
function hookContext(root, stateDir) {
  const files = repoFiles(root);
  // Without a map the hook still says where the file broke before. A map broken in itself (a rule naming a renamed file,
  // bad JSON) used to make the hook silent for the whole repository: now it says so, with what the map still gives.
  let map = null;
  let broken = [];
  if (existsSync(join(root, MAP_PATH))) {
    try { map = readMapFile(root); broken = mapProblems(map, files, { placement: false }); } catch (e) { map = null; broken = [e.message]; }
  }
  let head = null;
  try { head = git(root, 'rev-parse', '--verify', '-q', 'HEAD').trim() || null; } catch { head = null; }
  let dirty = new Set();
  try { dirty = new Set(git(root, 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all').split('\0').filter(Boolean).map((l) => l.slice(3))); } catch { head = null; }
  let imports = null;
  const edges = () => (imports ??= cachedEdges({ root, files, read: readText(root), head, dirty, stateDir, version: VERSION() }));
  return { files, map, broken, head, edges };
}

// The read lists of the files a call writes, one block per repository (its lines once, each marked with the files it is
// for when there are several), or nothing for a repository with nothing to say. Files shown in the last six hours,
// outside a repository, the map itself and .git/ are left out. Marks each file looked up as seen; a file it had no time
// for is marked `touched:` (the Stop hook checks it) and returned in `late`.
// edited: absolute path -> { before, after } for the files an Edit, MultiEdit or Write is about to change (editTexts):
// their notes are judged against that change (judge in src/trigger.mjs) and each says whether it is touched.
// gate: the files already shown are judged too (their notes are not shown again) and `items` gives each rule and risk
// of every file with the repository it is in and whether its notes were shown in this call (noteItems): the gate asks
// what a change touches every time, not once per file.
// placed: absolute path -> the worktree a Bash command adds that the file is in (newWorktree): its notes are those of
// the repository the worktree is added to, and its marks are kept for its path there and the branch it will be on.
export function notesFor(targets, seen, now, { deadline = Infinity, stateDir, edited = new Map(), gate = false, here = undefined, placed = new Map() } = {}) {
  const known = new Map();
  const branches = new Map();
  // By checkout: the repository whose map and files give the notes (for a worktree the command adds, the repository it
  // is added to), the branch the marks are kept for, and the files whose notes are shown now and those shown before.
  const byAt = new Map();
  const groupOf = (at, root, branch) => { if (!byAt.has(at)) byAt.set(at, { root, branch, shownNow: [], again: [] }); return byAt.get(at); };
  for (const abs of targets) {
    const t = placed.get(abs);
    const root = t ? t.from : rootOf(abs, known);
    if (!root) continue;
    const at = t ? t.at : root;
    const path = relative(at, abs).replace(/\\/gu, '/');
    if (path.startsWith('..') || path === MAP_PATH || path.startsWith('.git/')) continue;
    const key = join(at, path);
    // Notes shown or read on another branch do not count: the map and the file there may say something else
    // (2026-11-13: a mark left from the previous branch let an edit through on the next one without its notes).
    const branch = t ? t.branch : branchOf(root, branches);
    const fresh = (k) => seen[k] && now - seen[k] < 6 * 3600_000;
    // A file read with `readfirst read` and not shown by the hook is still a file this call edits: `touched:` has the
    // Stop hook check it (without it, the read let the edit through and the stop never checked the file).
    // A bare path with no `shown:` mark at all was written by an older readfirst, which kept no branch: it still counts.
    const legacy = fresh(key) && !Object.keys(seen).some((k) => k.startsWith('shown:') && k.endsWith(`:${key}`));
    if (legacy || fresh(`shown:${branch}:${key}`) || fresh(`read:${branch}:${key}`)) {
      if (!seen[key]) seen[`touched:${key}`] ??= now;
      if (!gate) continue;
      const g = groupOf(at, root, branch);
      if (!g.again.includes(path)) g.again.push(path);
      continue;
    }
    const g = groupOf(at, root, branch);
    if (!g.shownNow.includes(path)) g.shownNow.push(path);
  }
  const notes = [];
  const late = [];
  const items = [];
  for (const [at, { root, branch, shownNow, again }] of byAt) {
    const paths = [...shownNow, ...again.filter((p) => !shownNow.includes(p))];
    const later = (rest) => { for (const p of rest) { seen[`touched:${join(at, p)}`] = now; late.push(p); } };
    if (Date.now() > deadline) { later(paths); continue; }
    const ctx = hookContext(root, stateDir);
    const all = [...new Set([...ctx.files, ...paths])].sort();
    const tracked = new Set(all);
    const done = [];
    const broke = {};
    for (const [i, path] of paths.entries()) {
      if (Date.now() > deadline) { later(paths.slice(i)); break; }
      Object.assign(broke, cachedBrokeBefore({ root, paths: [path], tracked, head: ctx.head, stateDir }));
      done.push(path);
    }
    if (!done.length) continue;
    const listFor = (m) => readList({ map: m, files: all, imports: m ? ctx.edges() : [], targets: done, read: readText(root), held: parseHeld(readText(root)(HELD_PATH)), broke });
    let map = ctx.map;
    let list;
    try { list = listFor(map); } catch { map = null; list = listFor(null); }
    // The change each edited file is about to get, judged as `readfirst diff` judges a commit: the file is read as it
    // will be. A judge that fails leaves the notes, each item saying judging failed (noteStates): the hook must not
    // drop the notes.
    // An edit too large to place in the time left (textChange's budget) is not judged by guessing: its items say so.
    const changes = new Map(done.flatMap((p) => { const e = edited.get(join(at, p)); return e ? [[p, textChange(e.before, e.after, { deadline })]] : []; }));
    const unplaced = [...changes].filter(([, c]) => c.unplaced).map(([p]) => p);
    for (const p of unplaced) changes.delete(p);
    const after = (p) => { const e = edited.get(join(at, p)); return e ? e.after : readText(root)(p); };
    noteStates(list, () => { if (changes.size) judge(list, { changes, read: after, files: all, imports: map ? ctx.edges() : [] }); }, unplaced);
    const shown = done.some((p) => shownNow.includes(p));
    if (gate) items.push(...noteItems(list).map((i) => ({ ...i, root, shown })));
    if (!shown) continue;
    const lines = brief(list, { ids: true });
    // A map that cannot be read at all gives no rules or risks: said, so notes with nothing asked are not taken for a
    // map with nothing to say (the gate then asks nothing and lets the call through with these notes).
    if (ctx.broken.length && !map) lines.unshift(`${MAP_PATH} could not be read, so these notes hold none of its rules and risks${gate ? ' and the gate asks none of them' : ''}: fix the map to see them.`);
    if (ctx.broken.length) lines.unshift(brokenMapLine(ctx.broken));
    for (const p of done) { seen[join(at, p)] = now; seen[`shown:${branch}:${join(at, p)}`] = now; }
    if (!lines.length) continue;
    // A worktree the command adds is named with the repository whose notes these are: it is not there yet.
    const where = at !== root ? ` in ${at}, a worktree this command adds to ${root}` : here !== undefined && root !== here ? ` in ${root}` : '';
    const from = at !== root ? ` (from ${MAP_PATH} in ${root}: the worktree is not there yet)` : ` (from ${MAP_PATH})`;
    notes.push(`readfirst notes for ${done.join(', ')}${where}${map ? from : ''}:\n- ${lines.join('\n- ')}`);
  }
  return { notes, late, items };
}

// The line that says the map is broken in itself, for both hooks.
// `ran`: the stop read the map and used what it gives (its checks, run or said not run beside this line), so the line
// does not say only that verify stops (review of readfirst#214: it stood beside "1 check(s) passed").
export const brokenMapLine = (broken, ran = false) => `${MAP_PATH} is broken (${broken.length} problem${broken.length === 1 ? '' : 's'}; first: ${broken[0]})${ran ? ': the stop still read it and used what it gives; read, diff and verify stop until it is fixed' : ', so read, diff and verify stop until it is fixed'}: \`npx readfirst check\` lists the problems and \`npx readfirst fix\` repairs most.`;
