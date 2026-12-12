// A command that adds a git worktree and writes into it (`git worktree add ../w -b x && cp src/b.js ../w/src/a.js`,
// 2026-12-12). Until then the gate could not place the write: the worktree is not there when the hook runs, so the
// command was refused once as a write readfirst cannot tell, with no notes to read, and went through when made again
// with none read; a `readfirst read` in the same command was not counted either, so the next edit there was shown the
// notes all over again. Now the file is one of the repository the worktree is added to: judged with its map, marked for
// the worktree's path and the branch it will be on (worked out as git does), and its start kept for the stop.
// Also here: a script outside every repository, run from a folder outside every repository, is not refused (that
// refusal named no file to read either), while one run from a repository, or kept in one, still is.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { itemId, runHook, runStopHook } from '../src/cli.mjs';

const RISK = 'alpha returns 1 and callers rely on it';
let n = 0;
function session() {
  // realpath: the marks keep paths through symlinks (macOS /var -> /private/var), as git gives them.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'readfirst-new-wt-')));
  const root = join(base, 'repo');
  const files = {
    'src/a.js': 'export function alpha() {\n  return 1;\n}\n',
    'src/b.js': 'x\n',
    '.readfirst/map.json': JSON.stringify({ format: 'readfirst/map@1', groups: [{ id: 'src', title: 'the code', files: ['src/**'], risks: [{ text: RISK, files: ['src/a.js'] }], checks: [{ run: 'node -e 0', why: 'nothing' }] }] }),
  };
  for (const [p, body] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), body); }
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'start');
  const stateDir = mkdtempSync(join(tmpdir(), 'readfirst-new-wt-state-'));
  const id = `new-wt-${process.pid}-${++n}`;
  // After the repository's first commit, so the stop does not count that commit as the session's.
  let now = Date.now() + 2000;
  const call = (tool, input, { cwd = root } = {}) => {
    const out = runHook(JSON.stringify({ session_id: id, cwd, tool_name: tool, tool_input: input }), { stateDir, gate: true, now: (now += 1000) });
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };
  const marks = () => readFileSync(join(stateDir, `readfirst-hook-${id}.lines`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)[0]);
  const stop = () => { const out = runStopHook(JSON.stringify({ session_id: id, cwd: root }), { stateDir, timeout: 60 }); return out ? JSON.parse(out) : null; };
  return { base, root, git, call, marks, stop };
}
const refused = (out) => out?.permissionDecision === 'deny';
// A path as a word of a shell command: the hook reads the command as bash does, where \ escapes.
const word = (p) => p.replaceAll('\\', '/');

test('a file a command writes into a worktree it adds is judged with the notes of the repository it is added to', () => {
  const { base, root, git, call, marks, stop } = session();
  const c = { command: 'git worktree add ../wt -b x && cp src/b.js ../wt/src/a.js' };
  const first = call('Bash', c);
  assert.ok(refused(first));
  const why = first.permissionDecisionReason;
  assert.match(why, /readfirst notes for src\/a\.js in .*wt, a worktree this command adds to .*repo \(from \.readfirst\/map\.json in .*repo: the worktree is not there yet\)/u);
  const id = itemId('risk', 'src', RISK);
  assert.match(why, new RegExp(`\`${id}\``, 'u'));
  assert.doesNotMatch(why, /in a checkout this command makes/u, 'not a write readfirst cannot place');
  // Answered as the refusal says, the same call goes through.
  assert.equal(call('Bash', { command: `npx readfirst answer '${JSON.stringify([{ item: id, answer: 'keeps', because: 'the copy into the new worktree keeps what alpha returns' }])}'` }), null);
  assert.ok(!refused(call('Bash', c)), 'answered: made again, through');
  // Marked for the worktree's own path and branch, with where it starts for the stop.
  const wt = join(base, 'wt');
  const file = join(wt, 'src', 'a.js');
  const keys = marks();
  assert.ok(keys.includes(file), 'its notes shown');
  assert.ok(keys.includes(`shown:x:${file}`), 'shown on branch x');
  const head = git('rev-parse', 'HEAD').trim();
  assert.ok(keys.includes(`head:${head}:${wt}`), 'the worktree starts at HEAD');
  assert.ok(keys.includes(`base:${JSON.stringify([wt, head, [], 0, null])}`), 'with nothing changed or untracked');
  // The command run, the stop finds the worktree's file and checks it.
  git('worktree', 'add', '-q', '-b', 'x', wt);
  copyFileSync(join(root, 'src/b.js'), file);
  assert.doesNotMatch(JSON.stringify(stop() ?? {}), /could not check|was not recorded|not tracked by git when the session began/u);
});

test('the branch a new worktree will be on is worked out as git does', () => {
  const { base, git, call, marks } = session();
  const head = git('rev-parse', 'HEAD').trim();
  git('branch', 'side');
  git('tag', 'v1');
  git('update-ref', 'refs/remotes/origin/feat', 'HEAD');
  const cases = [
    ['git worktree add ../w1', 'w1', 'no commit given: the branch named as its folder'],
    ['git worktree add --detach ../w2', head, 'detached: the commit'],
    ['git worktree add ../w3 side', 'side', 'a local branch'],
    ['git worktree add ../w4 v1', head, 'another commit: detached there'],
    ['git worktree add ../w5 feat', 'feat', "a name only one remote's branch has: a new branch"],
    ['git worktree add -B y ../w6 v1', 'y', '-B: that branch'],
  ];
  for (const [add, branch, why] of cases) {
    const dir = add.match(/\.\.\/(w\d)/u)[1];
    call('Bash', { command: `${add} && cp src/b.js ../${dir}/src/a.js` });
    assert.ok(marks().includes(`shown:${branch}:${join(base, dir, 'src', 'a.js')}`), `${add}: ${why}`);
  }
  // A name that resolves to nothing: git adds no worktree, and the write stays one readfirst cannot place.
  const none = call('Bash', { command: 'git worktree add ../w7 nowhere && cp src/b.js ../w7/src/a.js' });
  assert.ok(refused(none));
  assert.match(none.permissionDecisionReason, /in a checkout this command makes, not there yet/u);
});

test('a readfirst read in the command that adds the worktree counts for the branch it will be on', () => {
  const { base, git, call, marks } = session();
  const file = join(base, 'wr', 'src', 'a.js');
  assert.equal(call('Bash', { command: 'git worktree add ../wr -b r && npx readfirst read ../wr/src/a.js' }), null);
  assert.ok(marks().includes(`read:r:${file}`));
  // The command run, the next edit there is asked what it touches, without the notes shown again.
  git('worktree', 'add', '-q', '-b', 'r', join(base, 'wr'));
  const edit = call('Edit', { file_path: file, old_string: 'return 1;', new_string: 'return 2;' });
  assert.ok(refused(edit), 'the risk it touches is asked');
  assert.doesNotMatch(edit.permissionDecisionReason, /readfirst notes for/u, 'the notes were read in the command that added it');
});

test('a script outside every repository, run from a folder outside every repository, is not refused', () => {
  const { base, root, call } = session();
  const tools = join(base, 'tools');
  mkdirSync(tools);
  writeFileSync(join(tools, 'fetch.sh'), 'echo hi > got.txt\n');
  writeFileSync(join(tools, 'gen.js'), "require('node:fs').writeFileSync(process.env.OUT, 'a');\n");
  writeFileSync(join(root, 'gen.sh'), 'echo hi > got.txt\n');
  const out = call('Bash', { command: 'bash fetch.sh > fetch.log' }, { cwd: tools });
  assert.ok(!refused(out));
  assert.match(out.additionalContext, /runs a script outside every repository, from a folder outside every repository, whose text readfirst does not read: `bash fetch\.sh`/u);
  assert.ok(!refused(call('Bash', { command: 'node gen.js' }, { cwd: tools })), 'a node script there too');
  // Run from the repository, or kept in it: refused once, as before.
  assert.ok(refused(call('Bash', { command: `bash ${word(join(tools, 'fetch.sh'))}` })), 'run from the repository');
  assert.ok(refused(call('Bash', { command: `bash ${word(join(root, 'gen.sh'))}` }, { cwd: tools })), 'kept in the repository');
});
