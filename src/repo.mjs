// The repository as the commands read it: git, the tracked files, a file's text, the map, the changed files.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { importEdges } from './imports.mjs';
import { MAP_PATH, mapProblems, settleMap, unBom } from './map.mjs';
import { outsideRepo } from './agents.mjs';


export const VERSION = () => JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// stderr is captured, not shown: a repository with no commits yet makes `rev-parse HEAD` complain, and that is expected.
// GIT_OPTIONAL_LOCKS=0: readfirst runs beside the user's own git (in hooks, at the same time as their commands), so its
// `git status` neither refreshes nor locks their index, as git asks of background tools.
// Read at each call, as git inherited process.env before: a variable set after this module loaded still reaches git.
export const gitEnv = (more = {}) => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0', ...more });
// A git that exits 0 but says error: or fatal: on stderr gave no answer to trust: a cut index makes `git status` list
// files as deleted and untracked with rc 0 and only "error: cache entry has null sha1" (review of readfirst#207).
// Both throw, and the error keeps git's own error:/fatal: lines whole (`gitErrors`), for the reasons said at the stop.
export const git = (root, ...a) => {
  const r = spawnSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv() });
  if (r.error) throw r.error;
  const said = String(r.stderr ?? '').split('\n').map((l) => l.trim()).filter((l) => /^(?:error|fatal): /u.test(l));
  if (r.status === 0 && !said.length) return r.stdout;
  const e = new Error(`Command failed: git ${a.join(' ')}${said.length ? `: ${said.join('; ')}` : r.stderr?.trim() ? `: ${r.stderr.trim()}` : ''}`);
  Object.assign(e, { status: r.status, stdout: r.stdout, stderr: r.stderr, gitErrors: said });
  throw e;
};

export function repoFiles(root) {
  // Tracked files plus new files not ignored by .gitignore, so a file being added can be looked up before its commit.
  return git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean)
    .filter((f) => existsSync(join(root, f))).sort();
}

export const readText = (root) => (path) => {
  try { return unBom(readFileSync(join(root, path), 'utf8')); } catch { return null; }
};

export function readMapFile(root) {
  const at = join(root, MAP_PATH);
  if (!existsSync(at)) throw new Error(`no ${MAP_PATH} here: run \`readfirst init\` first`);
  try { return JSON.parse(unBom(readFileSync(at, 'utf8'))); } catch (e) { throw new Error(`${MAP_PATH} is not valid JSON: ${e.message}`); }
}

// prompt's map: what `check` passes, prompt takes. New files beside placed ones and patterns for deleted files are
// settled the way fix would (settleMap), as check does; what check fails on still stops it. It used to take only a map
// with nothing to settle, so `check` passed and `prompt` refused the same tree (a new TODO.md, init --agent's files).
export function loadMap(root, files) {
  const { map, problems } = settleMap(readMapFile(root), files);
  if (problems.length) throw new Error(`${MAP_PATH} has problems (\`readfirst check\` lists them, \`readfirst fix\` repairs most):\n- ${problems.join('\n- ')}`);
  return map;
}

// A file readfirst writes in the checkout must be in it: a symlinked .readfirst or .cursor/rules, or a symlinked file,
// carries the write outside the repository (export, init and fix did, 2026-11-09). setup prints what to add instead;
// these stop before writing anything.
export function mustBeInside(root, ...paths) {
  const away = paths.map((p) => [p, outsideRepo(root, p)]).filter(([, a]) => a);
  if (away.length) throw new Error(`${away.map(([p, a]) => `${p} leads outside the repository (to ${a})`).join('; ')}: nothing was written`);
}

// Import edges over the tracked files plus the targets that are gone (deleted or moved away): a file that still imports a
// deleted one then shows as its user, the break that matters most (2026-11-09: diff and verify listed no users at all).
export const edgesWith = (files, targets, read) => importEdges([...new Set([...files, ...targets])].sort(), read);

// read and diff keep working while the map is only behind the code (new files in no group, patterns for deleted files):
// they warn and point at `readfirst fix`. A map that is broken in itself still stops them.
// Without a map, read and diff still work: `readfirst read` then shows where the code broke before, from git history, and
// loadMapLenient gives null (the read list leaves map entries out). With allowNone false a missing map throws as before.
export function loadMapLenient(root, files, io, { allowNone = false } = {}) {
  if (allowNone && !existsSync(join(root, MAP_PATH))) {
    io.err(`note: no ${MAP_PATH} here, so only git history is shown; \`readfirst init\` writes a first map.\n`);
    return null;
  }
  const map = readMapFile(root);
  const broken = mapProblems(map, files, { placement: false });
  if (broken.length) throw new Error(`${MAP_PATH} has problems:\n- ${broken.join('\n- ')}`);
  const { map: settled, problems: behind, settled: placed } = settleMap(map, files);
  if (behind.length) io.err(`note: ${MAP_PATH} is behind the code (${behind.length} problem${behind.length > 1 ? 's' : ''}); \`readfirst fix\` repairs most of it.\n`);
  else if (placed.length) io.err(`note: ${placed.length} change${placed.length > 1 ? 's' : ''} not yet written in ${MAP_PATH} (new files placed by their neighbours); \`readfirst fix\` writes ${placed.length > 1 ? 'them' : 'it'} down.\n`);
  if (settled !== map) asWritten.set(settled, map);
  return settled;
}
// The map as written, for a map loadMapLenient settled (readList's `before`).
export const asWritten = new WeakMap();

// The files changed since the branch left its base. `here` is true when the base found is the branch you are on (main
// with no origin/main): then only uncommitted changes show, and commits you made read as nothing changed, so verify
// and diff say so instead of passing.
const exists = (root, ref) => { try { git(root, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`); return true; } catch { return false; } };
// What diff and verify say on the base branch itself: a note when there are uncommitted changes, an error when there are
// none (it cannot tell your commits from the base, and "nothing to verify" would pass a failing check).
export function onBaseItself(changed, io) {
  if (!changed.here) return;
  const why = `you are on ${changed.ref}, the base branch itself, and there is no origin/${changed.ref}: readfirst cannot tell your commits from the base`;
  const how = 'pass --base <ref> (the commit you started from, or HEAD~1)';
  if (!changed.files.length) throw new Error(`${why}, and nothing is uncommitted; ${how}`);
  io.err(`note: ${why}, so only uncommitted changes are counted; ${how} to count your commits too.\n`);
}
export function changedFiles(root, base) {
  if (base !== undefined && !exists(root, base)) throw new Error(`no branch or commit named ${base} here (\`git branch -a\` lists them)`);
  const ref = base ?? ['origin/main', 'main', 'origin/master', 'master'].find((r) => exists(root, r));
  if (!ref) {
    // A base branch whose ref is there but names no commit git can read (a broken ref file) is not "no base branch"
    // (review of readfirst#207): say which one, and what git says of it.
    for (const [name, full] of [['origin/main', 'refs/remotes/origin/main'], ['main', 'refs/heads/main'], ['origin/master', 'refs/remotes/origin/master'], ['master', 'refs/heads/master']]) {
      let at = '';
      try { at = git(root, 'rev-parse', '--git-path', full).trim(); } catch { continue; }
      if (!existsSync(resolve(root, at))) continue;
      let said = 'it names no commit';
      try { git(root, 'rev-parse', '--verify', `${full}^{commit}`); } catch (e) { said = errorText(e); }
      throw Object.assign(new Error(`the base branch ${name} is there but git cannot read it (${said}): repair the ref, or pass --base <ref>`), { ours: true });
    }
    throw new Error('no base branch found: pass --base <ref>');
  }
  let current = null;
  try { current = git(root, 'symbolic-ref', '--quiet', '--short', 'HEAD').trim(); } catch { /* detached */ }
  const here = base === undefined && ref === current;
  let since;
  try { since = git(root, 'merge-base', ref, 'HEAD').trim(); } catch {
    throw new Error(`cannot find where this branch left ${ref}, often because the clone is shallow: fetch more history (git fetch --deepen=100, or fetch-depth: 0 in actions/checkout) or pass --base <ref>`);
  }
  const names = new Set([
    // -z: without it git quotes names with non-ASCII characters ("src/caf\303\251.js"), which then match nothing.
    // --no-renames: a moved file is its old path and its new one, so the group it left still runs its checks.
    ...git(root, 'diff', '--name-only', '--no-renames', '-z', since).split('\0'),
    ...git(root, 'ls-files', '-z', '--others', '--exclude-standard').split('\0'),
  ].filter(Boolean));
  return { ref, since, here, current, files: [...names].sort() };
}
export const repoOf = (dir) => { try { return git(dir, 'rev-parse', '--show-toplevel').trim() || null; } catch { return null; } };
// A command or a word of one in the hook's line: the first CLIP characters and, on the same line, how many were left
// out (a command readfirst could not read was quoted whole: 64,404 characters in one refusal, 2026-11-13).
const CLIP = 200;
export const clip = (text) => {
  const s = String(text);
  return s.length <= CLIP ? s : `${s.slice(0, CLIP)}… (${s.length} characters, ${s.length - CLIP} left out)`; // cut: says how many it left out
};
// An error in one line, short enough for a state key and a report line.
// git's error: and fatal: lines are kept whole, with the command (the reason a stop gives: cut mid-word, "fatal: index
// file corru" said nothing; review of readfirst#207), and so is a sentence readfirst throws itself (`ours`). Another
// error is cut at a word, with "…".
export const errorText = (e) => {
  const text = `${e?.name ?? 'Error'}: ${String(e?.message ?? e)}`.replace(/\s+/gu, ' ');
  if (e?.gitErrors?.length || e?.ours || text.length <= 160) return text;
  // cut: the first 160 characters of an error that is not git's, to the last whole word, marked with "…"; the rest is in no state.
  return `${text.slice(0, 160).replace(/\s+\S*$/u, '')}…`;
};

// The repository of a path: that of its nearest existing folder (a new file's folder may not exist yet). `known` keeps
// the answers of one call, so a command writing many files in one folder asks git once.
export function rootOf(abs, known = new Map()) {
  let dir = dirname(abs);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  if (!known.has(dir)) known.set(dir, repoOf(dir));
  return known.get(dir);
}
