// What the hook remembers of a session: the state file, the calls it saw, where the session started.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { clip, errorText, git, gitEnv, repoOf, rootOf } from './repo.mjs';


// Which files the PreToolUse hook has seen in a session, by absolute path: the Stop hook verifies those. A session can
// start in a folder above several repositories, so each file belongs to the repository that holds it, not to the
// session's folder. Older state files hold paths relative to the session's repository; they still read.
// Hooks of one session run at the same time (an agent's parallel edits), so the state is append-only: each call adds one
// line per file it marked ([key, time] as JSON) in a single write, and nobody rewrites what another call wrote. The
// whole-object .json file older versions wrote (last writer wins) is still read, never written.
const seenFile = (stateDir, session, ext = 'lines') => join(stateDir, `readfirst-hook-${String(session ?? 'none').replace(/[^\w-]/gu, '')}.${ext}`);
// The files marked in a session (key -> time), or null when it has no state at all.
export function readSeen(stateDir, session) {
  let seen = null;
  try { const old = JSON.parse(readFileSync(seenFile(stateDir, session, 'json'), 'utf8')); if (old && typeof old === 'object' && !Array.isArray(old)) seen = { ...old }; } catch { /* none */ }
  let text = null;
  try { text = readFileSync(seenFile(stateDir, session), 'utf8'); } catch { return seen; }
  seen ??= {};
  for (const line of text.split('\n')) {
    try {
      const [key, at] = JSON.parse(line);
      if (typeof key === 'string' && typeof at === 'number') seen[key] = Math.max(seen[key] ?? 0, at);
    } catch { /* a line cut short */ }
  }
  return seen;
}
export function addSeen(stateDir, session, before, seen) {
  const lines = Object.entries(seen).filter(([k, at]) => before[k] !== at).map((e) => `${JSON.stringify(e)}\n`);
  if (lines.length) appendFileSync(seenFile(stateDir, session), lines.join(''));
}
// The path with its folder resolved through symlinks, as git's top level is: the nearest existing folder is resolved and
// the rest (a new file, new folders) kept. Without it a file reached through a linked folder is outside its repository.
export function physical(abs) {
  let dir = dirname(abs);
  const rest = [basename(abs)];
  while (!existsSync(dir) && dirname(dir) !== dir) { rest.unshift(basename(dir)); dir = dirname(dir); }
  try { return join(realpathSync(dir), ...rest); } catch { return abs; }
}

// Step 4, whether the notes were acted on (2026-11-10): every call the hook sees is kept as call:<sig>, a refusal by the
// gate as denied:<sig> (both by the call's content too, since 2026-12-15: callBody), and the same call made again with
// no other edit or command in between as resent:<sig>:<time>
// (the notes were likely not read: nothing was done between the refusal and the retry). The Stop hook counts them with
// what the map asked and what was done (actedLine), and keeps one line per session in ACTED_LOG for `hook --report`.
export const callSig = (tool, targets) => createHash('sha1').update(`${tool}\0${targets.join('\0')}`).digest('hex').slice(0, 12);
// What a call changes, for `call:` and `denied:`, which tell a resend (resentNow): two Edits of one file sent in one
// response are two calls, and only the same call made again is one. Keyed by the tool and files alone, the second
// edit of a file in a refused batch counted as its first made again unread (ledger batched-edits-counted-as-unread-
// resends: 35 such in one session). A Bash call by its command, not its description. The other keys (`nofind:`,
// `refused:`, `redone:`, `resent:`) keep callSig.
export const callBody = (tool, input) => JSON.stringify(tool === 'Bash' ? [input?.command]
  : tool === 'Edit' ? [input?.old_string, input?.new_string, Boolean(input?.replace_all)]
    : tool === 'MultiEdit' ? (Array.isArray(input?.edits) ? input.edits : []).map((e) => [e?.old_string, e?.new_string, Boolean(e?.replace_all)])
      : tool === 'Write' ? [input?.content]
        : tool === 'NotebookEdit' ? [input?.cell_id, input?.cell_type, input?.edit_mode, input?.new_source]
          : [input ?? null]);
// A call as a refusal names it, so the agent can tell which of the calls it sent in one response was refused (an Edit
// by the first line of its old text; review of 2026-11-14: an error read against the wrong edit sent that edit twice).
export function callWhat(tool, input, targets, here = undefined) {
  const files = filesSaid(targets, here);
  const first = (text) => String(text ?? '').split('\n').find((l) => l.trim()) ?? '';
  if (tool === 'Edit') return `Edit of ${files} (the edit of \`${clip(first(input?.old_string))}\`)`;
  if (tool === 'MultiEdit') return `MultiEdit of ${files} (${input?.edits?.length ?? 0} edits)`;
  if (tool === 'NotebookEdit') return `NotebookEdit of ${files} (${clip(String(input?.edit_mode ?? 'replace'))} of cell ${clip(String(input?.cell_id ?? 'new'))})`;
  if (tool === 'Bash') return `Bash command \`${clip(first(input?.command))}\`${files ? ` (writing ${files})` : ''}`;
  return `${tool} of ${files}`;
}
// The files a call writes as the hook says them: each relative to its checkout, and that checkout named when it is not
// `here`, the one the session's folder is in (null when that folder is in none: then every checkout is named; not
// given, none is). Another worktree of the same repository has the same paths and the
// same notes, so its files read as this checkout's: a copy into a scratch worktree was said as "writing src, test,
// src/cli.mjs" (2026-11-15).
function filesSaid(targets, here, known = new Map()) {
  const by = new Map();
  for (const abs of targets) {
    const root = rootOf(abs, known) ?? '';
    if (!by.has(root)) by.set(root, []);
    by.get(root).push(root ? relative(root, abs) : abs);
  }
  return [...by].map(([root, files]) => `${files.join(', ')}${root && here !== undefined && root !== here ? ` in ${root}` : ''}`).join('; ');
}
// Said with every refusal: the hook sees one call, never the others of its response.
export const BATCH_LINE = 'If it was one of several calls in one response, the others were not refused by this: those before it ran, those after it are judged on their own. Check that what went in still fits without this one.';
// The key of a Bash command the gate asks about once (`unknown:`, `misread:`): the command with where it runs, the
// folder (through symlinks) and the repository holding it. Until 2026-11-14 it was the command's text alone, so a
// command refused once in one folder went through with no word in any other folder or repository, where the same
// text writes somewhere else. Returns the hash for the tag (`unknown:<here>`), worked out once per call (repoOf runs
// git), and `old`: the hash an older readfirst wrote, which a state file may still hold and which still counts as
// asked. So a session that spans the upgrade keeps the old gap for a command asked about before it: it goes through in
// other folders too.
export function commandKey(command, cwd) {
  let folder = cwd;
  try { folder = realpathSync(cwd); } catch { /* a folder that is gone: as given */ }
  const hash = (text) => createHash('sha1').update(text).digest('hex').slice(0, 12);
  return { here: hash(`${folder}\0${repoOf(folder) ?? ''}\0${command}`), old: hash(command) };
}
// Where the session started in a repository (plan 2.7, "the session's diff"): `head:<sha>:<root>`, the commit HEAD was
// at on the first call that wrote or could write there, before that call ran (the hook runs first). The Stop hook judges
// not-this answers on the diff from it, so a commit made on the branch before the session never counts against an
// answer. '' when the repository had no commit yet.
const HEAD_KEY = /^head:([0-9a-f]*):(.+)$/su;
// The repository is compared as a path, not as text: the start of a worktree a command adds is kept before git can give
// its top level, and on Windows git gives it with / where physical gives \.
const sameRoot = (a, b) => a === b || resolve(a) === resolve(b);
export function headOf(seen, root) {
  for (const k of Object.keys(seen)) { const m = k.match(HEAD_KEY); if (m && sameRoot(m[2], root)) return m[1]; }
  return null;
}
// With it, what the working tree already held then, so changes made before the session are not counted as its own:
// `base:<JSON [root, snapshot, untracked, count, why]>`. snapshot: `git stash create` (a commit of the tracked files as
// they were; it writes git objects nothing refers to, which gc removes, and no ref or stash entry), run on a copy of the
// index in the temp folder, because stash create rewrites the index it reads even with GIT_OPTIONAL_LOCKS=0; HEAD when
// nothing was changed, '' for a repository with no commit and nothing added, null when it could not be taken, with
// why saying what stopped it. untracked: the files git did not track
// then (not ignored), which the stop does not count as the session's; null when there were more than PRE_MAX, with
// count saying how many: the start is then only partly known and no not-this is compared there.
export const PRE_MAX = 2000;
// The hash of the shared index a split index uses, from its `link` extension, or null when it has none (git's index
// format: a 12-byte header, the entries, then extensions of a 4-byte name and a 4-byte length, before the hash at the
// end). Entries are read as git writes them: v2 and v3 padded to 8 bytes with the path's NUL, v3's extended flags,
// v4's paths with a varint of bytes to drop from the one before and no padding. size: the hash's length. Throws when
// the bytes do not follow that shape.
export function sharedIndexOf(bytes, size) {
  if (bytes.toString('latin1', 0, 4) !== 'DIRC') throw new Error('no DIRC header');
  const version = bytes.readUInt32BE(4);
  if (version < 2 || version > 4) throw new Error(`index version ${version}`);
  const entries = bytes.readUInt32BE(8);
  const stop = bytes.length - size;
  let p = 12;
  for (let i = 0; i < entries; i++) {
    const start = p;
    if (p + 40 + size + 2 > stop) throw new Error(`entry ${i + 1} of ${entries} runs past the end`);
    const flags = bytes.readUInt16BE(p + 40 + size);
    p += 40 + size + 2;
    if (flags & 0x4000) { if (version < 3) throw new Error(`entry ${i + 1} has extended flags in a version ${version} index`); p += 2; }
    if (version === 4) {
      let c = bytes[p++];
      while (c & 0x80) { if (p >= stop) throw new Error(`entry ${i + 1}'s path runs past the end`); c = bytes[p++]; }
    }
    const nul = bytes.indexOf(0, p);
    if (nul < 0 || nul >= stop) throw new Error(`entry ${i + 1}'s path runs past the end`);
    p = version === 4 ? nul + 1 : start + ((nul - start + 8) & ~7);
  }
  while (p + 8 <= stop) {
    const name = bytes.toString('latin1', p, p + 4);
    const length = bytes.readUInt32BE(p + 4);
    if (p + 8 + length > stop) throw new Error(`extension ${JSON.stringify(name)} runs past the end`);
    if (name === 'link') {
      const hash = bytes.subarray(p + 8, p + 8 + size);
      return hash.some((b) => b !== 0) ? hash.toString('hex') : null;
    }
    p += 8 + length;
  }
  if (p !== stop) throw new Error('the extensions do not end where the hash begins');
  return null;
}
export function baseOf(seen, root) {
  for (const k of Object.keys(seen)) {
    if (!k.startsWith('base:')) continue;
    let v = null;
    try { v = JSON.parse(k.slice('base:'.length)); } catch { v = null; }
    if (Array.isArray(v) && typeof v[0] === 'string' && sameRoot(v[0], root)) return { snapshot: typeof v[1] === 'string' ? v[1] : null, untracked: Array.isArray(v[2]) ? v[2] : null, count: Number(v[3]) || 0, why: typeof v[4] === 'string' ? v[4] : 'git stash create failed' };
  }
  return null;
}
export function markHead(seen, root, now) {
  if (!root || headOf(seen, root) !== null) return;
  let sha = '';
  try { sha = git(root, 'rev-parse', '--verify', '-q', 'HEAD').trim(); } catch { sha = ''; }
  seen[`head:${sha}:${root}`] = now;
  let snapshot = null;
  let why = null;
  if (!sha) {
    try { snapshot = git(root, 'ls-files', '-z') ? null : ''; } catch (e) { why = `git ls-files failed (${errorText(e)})`; }
    if (snapshot === null) why ??= 'the repository had no commit yet and files were already added';
  } else {
    let copy = null;
    try {
      const at = git(root, 'rev-parse', '--git-path', 'index').trim();
      copy = mkdtempSync(join(tmpdir(), 'readfirst-index-'));
      const index = join(copy, 'index');
      // No index to copy: stash create on an empty one would take every file for deleted.
      if (!existsSync(resolve(root, at))) throw new Error(`no index file at ${at}`);
      copyFileSync(resolve(root, at), index);
      snapshot = execFileSync('git', ['-C', root, 'stash', 'create'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv({ GIT_INDEX_FILE: index }) }).trim() || sha;
    } catch (e) { snapshot = null; why = `git stash create failed (${errorText(e)})`; }
    if (copy) try { rmSync(copy, { recursive: true, force: true }); } catch { /* the temp folder is cleaned by the system */ }
  }
  let untracked = null;
  let count = 0;
  try { const all = git(root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean); count = all.length; untracked = count > PRE_MAX ? null : all; } catch { untracked = null; }
  seen[`base:${JSON.stringify([root, snapshot, untracked, count, why])}`] = now;
}
export function lastCall(seen) {
  let best = null;
  for (const [k, at] of Object.entries(seen)) if (k.startsWith('call:') && (!best || at > best[1])) best = [k, at];
  return best;
}
export const ACTED_LOG = 'readfirst-acted.jsonl';
// The repository a folder is in, one for all its worktrees: its git common folder, resolved through symlinks. The find
// marks are kept by it (until 2026-11-14 by the checkout's top level, so a find run in one worktree did not count in
// another of the same repository).
export const repoIdOf = (dir) => { try { return realpathSync(resolve(dir, git(dir, 'rev-parse', '--git-common-dir').trim())); } catch { return null; } };
