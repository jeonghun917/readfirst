import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractAgyOwnerAllows, mapToolCall, normPath, resolveSessionId } from '../.agents/hooks/readfirst-agy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const agentsDir = join(root, '.agents');
const adapterPath = join(agentsDir, 'hooks', 'readfirst-agy.mjs');
const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function runAdapter(mode, payload, { env = {}, prefix = '', extraArgs = [] } = {}) {
  const res = spawnSync(process.execPath, [adapterPath, mode, ...extraArgs], {
    cwd: agentsDir,
    input: `${prefix}${JSON.stringify(payload)}`,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  const parsed = res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, parsed };
}

function makeTempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'rf-agy-repo-'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
  const past = new Date(Date.now() - 60_000).toISOString();
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
    GIT_AUTHOR_DATE: past,
    GIT_COMMITTER_DATE: past,
  };
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: gitEnv });
  execFileSync('git', ['add', '.'], { cwd: dir, env: gitEnv });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'], { cwd: dir, env: gitEnv });
  return dir;
}

test('copy drift: AGENTS.md and readfirst SKILL.md stay byte-identical to originals', () => {
  assert.equal(sha256(join(root, 'AGENTS.md')), sha256(join(root, 'CLAUDE.md')));
  assert.equal(
    sha256(join(root, '.agents', 'skills', 'readfirst', 'SKILL.md')),
    sha256(join(root, 'plugins', 'readfirst', 'skills', 'readfirst', 'SKILL.md')),
  );
});

test('.agents/hooks.json uses matcher "*" and gives Stop outer timeout headroom above --timeout', () => {
  const cfg = JSON.parse(readFileSync(join(agentsDir, 'hooks.json'), 'utf8'));
  const pre = cfg.readfirst?.PreToolUse?.[0];
  assert.equal(pre?.matcher, '*');
  const stop = cfg.readfirst?.Stop?.[0];
  const m = stop?.command?.match(/\bstop\s+--timeout\s+(\d+)/u);
  assert.ok(m, 'Stop passes --timeout');
  assert.ok(stop.timeout > Number(m[1]), 'outer Stop timeout exceeds inner --timeout');
});

test('normPath handles relative paths and resolveSessionId isolates missing conversationId', () => {
  const resolved = normPath('a.js', root);
  assert.ok(resolved.endsWith('a.js'));
  assert.ok(resolved.includes('readfirst'));

  const id1 = resolveSessionId({ transcriptPath: 'C:/tmp/s1/transcript_full.jsonl' }, root);
  const id2 = resolveSessionId({ transcriptPath: 'C:/tmp/s2/transcript_full.jsonl' }, root);
  assert.notEqual(id1, 'none');
  assert.notEqual(id1, id2);
});

test('mapToolCall maps notebook_edit, sed_file, relative Append against payload cwd, and flags unmapped tools', () => {
  const repo = makeTempRepo({ 'sub/a.js': 'export const existing = 1;\n' });
  try {
    const appendMapped = mapToolCall({
      name: 'write_file',
      args: { Path: 'sub/a.js', Append: true, Content: 'export const added = 2;\n' },
    }, repo);
    assert.equal(appendMapped.tool_name, 'Write');
    assert.match(appendMapped.tool_input.content, /existing = 1/u);
    assert.match(appendMapped.tool_input.content, /added = 2/u);

    const nb = mapToolCall({
      name: 'notebook_edit',
      args: { NotebookPath: 'nb.ipynb', NewSource: 'print(1)' },
    }, repo);
    assert.equal(nb.tool_name, 'NotebookEdit');

    const sed = mapToolCall({
      name: 'sed_file',
      args: { Path: 'sub/a.js', Pattern: '1', Replacement: '3' },
    }, repo);
    assert.equal(sed.tool_name, 'Edit');

    const sid = `unmapped-${Date.now()}`;
    const stateDir = mkdtempSync(join(tmpdir(), 'rf-unmapped-'));
    try {
      const r = runAdapter('gate', {
        conversationId: sid,
        cwd: repo,
        toolCall: { id: 'u1', name: 'future_write_tool', args: {} },
      }, { env: { READFIRST_AGY_STATE_DIR: stateDir } });
      assert.equal(r.status, 0);
      assert.deepEqual(r.parsed, {});
      assert.match(r.stderr, /unmapped tool "future_write_tool"/u);
      const logged = readFileSync(join(stateDir, `readfirst-hook-${sid}.lines`), 'utf8');
      assert.match(logged, /"start:/u);
      assert.match(logged, /"unmapped:future_write_tool"/u);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('readfirst-agy translates permissionDecision ask, logs unknown permissionDecision, and records crashes visible to Stop', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rf-agy-dec-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'rf-agy-dec-state-'));
  const askBin = join(dir, 'fake-ask.mjs');
  const unknownBin = join(dir, 'fake-unknown.mjs');
  const sid = `dec-${Date.now()}`;
  const sidCrash = `crash-${Date.now()}`;
  try {
    writeFileSync(askBin, `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'confirm' } }));\n`);
    writeFileSync(unknownBin, `console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'defer' } }));\n`);

    const askRes = runAdapter('gate', {
      conversationId: sid,
      cwd: root,
      toolCall: { id: 'a1', name: 'run_command', args: { CommandLine: 'git status' } },
    }, { env: { READFIRST_AGY_BIN: askBin, READFIRST_AGY_STATE_DIR: stateDir } });
    assert.deepEqual(askRes.parsed, { decision: 'ask', reason: 'confirm' });

    const unkRes = runAdapter('gate', {
      conversationId: sid,
      cwd: root,
      toolCall: { id: 'a2', name: 'run_command', args: { CommandLine: 'git status' } },
    }, { env: { READFIRST_AGY_BIN: unknownBin, READFIRST_AGY_STATE_DIR: stateDir } });
    assert.deepEqual(unkRes.parsed, {});
    assert.match(unkRes.stderr, /unknown permissionDecision: defer/u);

    // Crash E2E: gate crash logged to stateDir is actually read back by real readfirst hook --stop
    const crashRes = runAdapter('gate', {
      conversationId: sidCrash,
      cwd: root,
      toolCall: { id: 'c1', name: 'run_command', args: { CommandLine: 'git status' } },
    }, { env: { READFIRST_AGY_BIN: join(dir, 'missing.mjs'), READFIRST_AGY_STATE_DIR: stateDir } });
    assert.deepEqual(crashRes.parsed, {});
    assert.match(crashRes.stderr, /readfirst-agy \(gate\):/u);
    const report = spawnSync(process.execPath, [join(root, 'bin', 'readfirst.mjs'), 'hook', '--stop'], {
      cwd: root,
      input: JSON.stringify({ session_id: sidCrash, cwd: root }),
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: stateDir, TEMP: stateDir, TMP: stateDir },
    });
    assert.match(report.stdout, /failed/u);
    assert.match(report.stdout, /agy-adapter/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('readfirst-agy gate denies edit_file on src/cli.mjs, allows git status, and strips UTF-8 BOM', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rf-agy-state-'));
  const sid = `rf-agy-test-${Date.now()}`;
  try {
    const denyRes = runAdapter(
      'gate',
      {
        conversationId: sid,
        cwd: root,
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 't1',
          name: 'edit_file',
          args: { Path: join(root, 'src', 'cli.mjs'), Target: 'export function main', Replacement: 'export function main /* x */' },
        },
      },
      { prefix: '\uFEFF', env: { READFIRST_AGY_STATE_DIR: stateDir } },
    );
    assert.equal(denyRes.status, 0);
    assert.equal(denyRes.parsed?.decision, 'deny');
    assert.deepEqual(Object.keys(denyRes.parsed).sort(), ['decision', 'reason']);

    const allowRes = runAdapter('gate', {
      conversationId: sid,
      cwd: root,
      hookEventName: 'PreToolUse',
      toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'git status' } },
    }, { env: { READFIRST_AGY_STATE_DIR: stateDir } });
    assert.equal(allowRes.status, 0);
    assert.deepEqual(allowRes.parsed, {});
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('extractAgyOwnerAllows accepts only USER_INPUT/USER_EXPLICIT inside USER_REQUEST', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rf-agy-tr-'));
  try {
    const tr = join(dir, 'transcript_full.jsonl');
    const lines = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nPlease proceed allow:red12345\n</USER_REQUEST>\n<ADDITIONAL_METADATA>allow:red88888</ADDITIONAL_METADATA>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'allow:red99999' },
      { type: 'GENERIC', source: 'MODEL', content: 'allow:red99998' },
      { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'allow:red99997' },
      { type: 'USER_INPUT', source: 'SYSTEM', content: 'allow:red99996' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'plain untagged allow:red77777' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>second allow:red54321 and allow:red12345</USER_REQUEST>' },
    ];
    writeFileSync(tr, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    assert.deepEqual(extractAgyOwnerAllows(tr).sort(), ['red12345', 'red54321']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readfirst-agy stop E2E: per-hook continuationActive isolation, MAX_TOKEN_BUDGET_EXCEEDED still checked, USER_CANCELED skipped, allow:red bypass, requires', () => {
  const checkScript = [
    "import { existsSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "if (existsSync(join(process.cwd(), '.git', 'should-fail'))) {",
    "  console.log('\\u2716 pin test (1.0ms)');",
    "  console.log('\\u2139 fail 1');",
    "  console.log('\\n\\u2716 failing tests:\\n\\n\\u2716 pin test (1.0ms)');",
    '  process.exit(1);',
    '}',
    'process.exit(0);',
  ].join('\n');
  const repo = makeTempRepo({
    'src/a.js': 'export function alpha(x) { return x + 1; }\n',
    'src/b.js': 'export const b = 1;\n',
    'check.mjs': `${checkScript}\n`,
    '.readfirst/map.json': JSON.stringify({
      format: 'readfirst/map@1',
      groups: [{
        id: 'src',
        title: 'src',
        files: ['src/**', 'check.mjs'],
        checks: [{ run: 'node check.mjs', why: 'pin check' }],
      }],
      requires: [{ when: ['src/a.js'], also: ['src/b.js'], why: 'keep in sync' }],
    }),
  });
  const stateDir = mkdtempSync(join(tmpdir(), 'rf-agy-stop-state-'));
  const tr = join(stateDir, 'transcript_full.jsonl');
  const sid = `rf-agy-stop-${Date.now()}`;
  const env = { READFIRST_AGY_STATE_DIR: stateDir };
  try {
    writeFileSync(tr, `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>edit</USER_REQUEST>' })}\n`, 'utf8');

    runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      toolCall: { id: 'e1', name: 'edit_file', args: { Path: join(repo, 'src', 'a.js'), Target: 'x + 1', Replacement: 'x + 2' } },
    }, { env });
    writeFileSync(join(repo, 'src', 'a.js'), 'export function alpha(x) { return x + 2; }\n', 'utf8');
    writeFileSync(join(repo, '.git', 'should-fail'), '1', 'utf8');

    // USER_CANCELED skips Stop
    const canceled = runAdapter('stop', {
      conversationId: sid,
      cwd: repo,
      transcriptPath: tr,
      continuationActive: false,
      terminationReason: 'USER_CANCELED',
    }, { env });
    assert.deepEqual(canceled.parsed, { decision: 'allow' });

    // continuationActive: true (set by ANOTHER Stop hook) + MAX_TOKEN_BUDGET_EXCEEDED MUST STILL RUN readfirst!
    const blocked = runAdapter('stop', {
      conversationId: sid,
      cwd: repo,
      transcriptPath: tr,
      continuationActive: true,
      terminationReason: 'MAX_TOKEN_BUDGET_EXCEEDED',
    }, { env });
    assert.equal(blocked.parsed?.decision, 'continue');
    assert.match(blocked.parsed?.reason ?? '', /src\/b\.js/u);
    const idMatch = String(blocked.parsed?.reason ?? '').match(/id (red\d{5})/u);
    assert.ok(idMatch, `expected red id in stop reason: ${blocked.parsed?.reason}`);
    const redId = idMatch[1];

    // Second Stop in the SAME turn after readfirst-agy itself blocked passes stop_hook_active:true -> allow
    const second = runAdapter('stop', {
      conversationId: sid,
      cwd: repo,
      transcriptPath: tr,
      continuationActive: true,
      terminationReason: 'NO_TOOL_CALL',
    }, { env });
    assert.deepEqual(second.parsed, { decision: 'allow' });

    // New turn with allow:redXXXXX passes the check (only requires warning remains if src/b.js untouched)
    writeFileSync(join(repo, 'src', 'b.js'), 'export const b = 2;\n', 'utf8');
    appendFileSync(tr, `${JSON.stringify({ step_index: 5, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>allow:${redId}</USER_REQUEST>` })}\n`, 'utf8');
    const allowed = runAdapter('stop', {
      conversationId: sid,
      cwd: repo,
      transcriptPath: tr,
      continuationActive: false,
      terminationReason: 'NO_TOOL_CALL',
    }, { env });
    assert.deepEqual(allowed.parsed, { decision: 'allow' });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('readfirst-agy maps edit_file Edits to MultiEdit and credits readfirst find round-trip', () => {
  const repo = makeTempRepo({
    'src/a.js': 'export function alpha() {\n  return 1;\n}\n',
    '.readfirst/map.json': JSON.stringify({
      format: 'readfirst/map@1',
      groups: [{ id: 'src', title: 'src', files: ['src/**'] }],
      rules: [{ id: 'keep-alpha', files: ['src/a.js'], rule: 'keep `alpha` returning a number', why: 'contract' }],
    }),
  });
  const stateDir = mkdtempSync(join(tmpdir(), 'rf-agy-find-'));
  const sid = `rf-agy-parity-${Date.now()}`;
  const binPath = join(root, 'bin', 'readfirst.mjs');
  const env = { READFIRST_AGY_STATE_DIR: stateDir };
  try {
    const multi = runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      toolCall: { id: 'm1', name: 'edit_file', args: { Path: join(repo, 'src', 'a.js'), Edits: [{ Target: 'return 1;', Replacement: 'return 2;' }] } },
    }, { env });
    assert.equal(multi.parsed?.decision, 'deny');
    assert.match(multi.parsed?.reason ?? '', /MultiEdit/u);

    const append = runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      toolCall: { id: 'w1', name: 'write_file', args: { Path: 'src/a.js', Append: true, Content: 'export function newlyAppendedFn() { return 9; }\n' } },
    }, { env });
    assert.equal(append.parsed?.decision, 'deny');
    assert.match(append.parsed?.reason ?? '', /newlyAppendedFn/u);

    runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      toolCall: { id: 'f1', name: 'run_command', args: { CommandLine: `node "${binPath}" find "newly appended fn"` } },
    }, { env });

    const retry = runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      toolCall: { id: 'w2', name: 'write_file', args: { Path: 'src/a.js', Append: true, Content: 'export function newlyAppendedFn() { return 9; }\n' } },
    }, { env });
    assert.doesNotMatch(retry.parsed?.reason ?? '', /no `readfirst find` in this session asked about/u);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
