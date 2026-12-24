import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractAgyOwnerAllows } from '../.agents/hooks/readfirst-agy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const agentsDir = join(root, '.agents');
const adapterPath = join(agentsDir, 'hooks', 'readfirst-agy.mjs');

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

test('.agents/hooks.json covers edit_file, write_file, run_command, and passes --timeout on Stop', () => {
  const cfg = JSON.parse(readFileSync(join(agentsDir, 'hooks.json'), 'utf8'));
  const pre = cfg.readfirst?.PreToolUse?.[0];
  assert.ok(pre, 'PreToolUse group exists');
  const re = new RegExp(`^(?:${pre.matcher})$`, 'u');
  for (const name of ['edit_file', 'write_file', 'run_command']) {
    assert.ok(re.test(name), `matcher covers ${name}`);
  }
  const stop = cfg.readfirst?.Stop?.[0];
  assert.ok(stop, 'Stop handler exists');
  assert.match(stop.command, /\bstop\s+--timeout\s+\d+/u);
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
      { prefix: '\uFEFF' },
    );
    assert.equal(denyRes.status, 0);
    assert.equal(denyRes.parsed?.decision, 'deny');
    assert.ok(denyRes.parsed?.reason?.length > 0);
    assert.deepEqual(Object.keys(denyRes.parsed).sort(), ['decision', 'reason']);

    const allowRes = runAdapter('gate', {
      conversationId: sid,
      cwd: root,
      hookEventName: 'PreToolUse',
      toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'git status' } },
    });
    assert.equal(allowRes.status, 0);
    assert.deepEqual(allowRes.parsed, {});
  } finally {
    rmSync(join(tmpdir(), `readfirst-hook-${sid}.lines`), { force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('readfirst-agy stop allows continuationActive and non-NO_TOOL_CALL terminationReason', () => {
  const r1 = runAdapter('stop', {
    conversationId: 'stop-1',
    cwd: root,
    hookEventName: 'Stop',
    continuationActive: true,
    terminationReason: 'NO_TOOL_CALL',
  });
  assert.equal(r1.status, 0);
  assert.deepEqual(r1.parsed, { decision: 'allow' });

  const r2 = runAdapter('stop', {
    conversationId: 'stop-2',
    cwd: root,
    hookEventName: 'Stop',
    continuationActive: false,
    terminationReason: 'USER_CANCELED',
  });
  assert.equal(r2.status, 0);
  assert.deepEqual(r2.parsed, { decision: 'allow' });
});

test('extractAgyOwnerAllows accepts only USER_INPUT/USER_EXPLICIT inside USER_REQUEST', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rf-agy-tr-'));
  try {
    const tr = join(dir, 'transcript.jsonl');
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

test('readfirst-agy logs adapter crashes to stderr and state file while failing open', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rf-agy-crash-'));
  const sid = `crash-${Date.now()}`;
  const fakeBin = join(stateDir, 'missing-readfirst.mjs');
  try {
    const res = runAdapter(
      'gate',
      {
        conversationId: sid,
        cwd: root,
        hookEventName: 'PreToolUse',
        toolCall: { id: 't9', name: 'run_command', args: { CommandLine: 'git status' } },
      },
      {
        env: {
          READFIRST_AGY_BIN: fakeBin,
          READFIRST_AGY_STATE_DIR: stateDir,
        },
      },
    );
    assert.equal(res.status, 0);
    assert.deepEqual(res.parsed, {});
    assert.match(res.stderr, /readfirst-agy \(gate\):/u);
    const logged = readFileSync(join(stateDir, `readfirst-hook-${sid}.lines`), 'utf8');
    assert.match(logged, /failed:agy-adapter:gate:/u);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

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

test('readfirst-agy maps edit_file Edits to MultiEdit, write_file Append to Write, and credits readfirst find', () => {
  const repo = makeTempRepo({
    'src/a.js': 'export function alpha() {\n  return 1;\n}\n',
    '.readfirst/map.json': JSON.stringify({
      format: 'readfirst/map@1',
      groups: [{ id: 'src', title: 'src', files: ['src/**'] }],
      rules: [{ id: 'keep-alpha', files: ['src/a.js'], rule: 'keep `alpha` returning a number', why: 'contract' }],
    }),
  });
  const sid = `rf-agy-parity-${Date.now()}`;
  const binPath = join(root, 'bin', 'readfirst.mjs');
  try {
    const multi = runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'm1',
        name: 'edit_file',
        args: {
          Path: join(repo, 'src', 'a.js'),
          Edits: [{ Target: 'return 1;', Replacement: 'return 2;' }],
        },
      },
    });
    assert.equal(multi.status, 0);
    assert.equal(multi.parsed?.decision, 'deny');
    assert.match(multi.parsed?.reason ?? '', /MultiEdit/u);

    const append = runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'w1',
        name: 'write_file',
        args: {
          Path: join(repo, 'src', 'a.js'),
          Append: true,
          Content: 'export function newlyAppendedFn() { return 9; }\n',
        },
      },
    });
    assert.equal(append.status, 0);
    assert.equal(append.parsed?.decision, 'deny');
    assert.match(append.parsed?.reason ?? '', /newlyAppendedFn/u);
    assert.match(append.parsed?.reason ?? '', /readfirst find/u);

    const findCall = runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'f1',
        name: 'run_command',
        args: { CommandLine: `node "${binPath}" find "newly appended fn"` },
      },
    });
    assert.equal(findCall.status, 0);
    assert.deepEqual(findCall.parsed, {});

    const retry = runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'w2',
        name: 'write_file',
        args: {
          Path: join(repo, 'src', 'a.js'),
          Append: true,
          Content: 'export function newlyAppendedFn() { return 9; }\n',
        },
      },
    });
    assert.equal(retry.status, 0);
    assert.doesNotMatch(retry.parsed?.reason ?? '', /no `readfirst find` in this session asked about/u);
  } finally {
    rmSync(join(tmpdir(), `readfirst-hook-${sid}.lines`), { force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('readfirst-agy stop E2E: blocks on failing check, rejects spoofed allow, accepts owner allow, and never leaks systemMessage', () => {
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
    'check.mjs': `${checkScript}\n`,
    '.readfirst/map.json': JSON.stringify({
      format: 'readfirst/map@1',
      groups: [{
        id: 'src',
        title: 'src',
        files: ['src/**', 'check.mjs'],
        checks: [{ run: 'node check.mjs', why: 'pin check' }],
      }],
    }),
  });
  const trDir = mkdtempSync(join(tmpdir(), 'rf-agy-e2e-tr-'));
  const tr = join(trDir, 'transcript.jsonl');
  const sidFail = `rf-agy-stop-fail-${Date.now()}`;
  const sidPass = `rf-agy-stop-pass-${Date.now()}`;
  try {
    writeFileSync(tr, `${[
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Checking...' }),
      JSON.stringify({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'System notice' }),
    ].join('\n')}\n`, 'utf8');

    // Dirty src/a.js and mark check failing
    runAdapter('gate', {
      conversationId: sidFail,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'e1',
        name: 'edit_file',
        args: { Path: join(repo, 'src', 'a.js'), Target: 'x + 1', Replacement: 'x + 2' },
      },
    });
    writeFileSync(join(repo, 'src', 'a.js'), 'export function alpha(x) { return x + 2; }\n', 'utf8');
    writeFileSync(join(repo, '.git', 'should-fail'), '1', 'utf8');

    const firstStop = runAdapter('stop', {
      conversationId: sidFail,
      cwd: repo,
      hookEventName: 'Stop',
      transcriptPath: tr,
      continuationActive: false,
      terminationReason: 'NO_TOOL_CALL',
    });
    assert.equal(firstStop.status, 0);
    assert.equal(firstStop.parsed?.decision, 'continue');
    assert.deepEqual(Object.keys(firstStop.parsed).sort(), ['decision', 'reason']);
    const idMatch = String(firstStop.parsed?.reason ?? '').match(/id (red\d{5})/u);
    assert.ok(idMatch, `expected red id in stop reason: ${firstStop.parsed?.reason}`);
    const redId = idMatch[1];

    // Spoofed model entry must NOT allow the failing check
    appendFileSync(tr, `${JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: `allow:${redId}` })}\n`, 'utf8');
    const spoofed = runAdapter('stop', {
      conversationId: sidFail,
      cwd: repo,
      hookEventName: 'Stop',
      transcriptPath: tr,
      continuationActive: false,
      terminationReason: 'NO_TOOL_CALL',
    });
    assert.equal(spoofed.parsed?.decision, 'continue');

    // Genuine owner entry inside <USER_REQUEST> MUST allow the failing check
    appendFileSync(tr, `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\nallow:${redId}\n</USER_REQUEST>` })}\n`, 'utf8');
    const allowed = runAdapter('stop', {
      conversationId: sidFail,
      cwd: repo,
      hookEventName: 'Stop',
      transcriptPath: tr,
      continuationActive: false,
      terminationReason: 'NO_TOOL_CALL',
    });
    assert.equal(allowed.status, 0);
    assert.deepEqual(allowed.parsed, { decision: 'allow' });

    // Fresh session with passing check must emit strictly {"decision":"allow"} (no systemMessage)
    rmSync(join(repo, '.git', 'should-fail'), { force: true });
    runAdapter('gate', {
      conversationId: sidPass,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'e2',
        name: 'edit_file',
        args: { Path: join(repo, 'src', 'a.js'), Target: 'x + 2', Replacement: 'x + 3' },
      },
    });
    const passed = runAdapter('stop', {
      conversationId: sidPass,
      cwd: repo,
      hookEventName: 'Stop',
      continuationActive: false,
      terminationReason: 'NO_TOOL_CALL',
    });
    assert.equal(passed.status, 0);
    assert.deepEqual(passed.parsed, { decision: 'allow' });
  } finally {
    rmSync(join(tmpdir(), `readfirst-hook-${sidFail}.lines`), { force: true });
    rmSync(join(tmpdir(), `readfirst-hook-${sidPass}.lines`), { force: true });
    rmSync(trDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('readfirst-agy stop E2E: blocks when a together partner file was not edited', () => {
  const repo = makeTempRepo({
    'src/a.js': 'export const a = 1;\n',
    'src/b.js': 'export const b = 1;\n',
    '.readfirst/map.json': JSON.stringify({
      format: 'readfirst/map@1',
      groups: [{
        id: 'src',
        title: 'src',
        files: ['src/**'],
      }],
      requires: [{ when: ['src/a.js'], also: ['src/b.js'], why: 'keep in sync' }],
    }),
  });
  const sid = `rf-agy-together-${Date.now()}`;
  try {
    runAdapter('gate', {
      conversationId: sid,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 't1',
        name: 'edit_file',
        args: { Path: join(repo, 'src', 'a.js'), Target: 'a = 1', Replacement: 'a = 2' },
      },
    });
    writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 2;\n', 'utf8');
    const stop = runAdapter('stop', {
      conversationId: sid,
      cwd: repo,
      hookEventName: 'Stop',
      continuationActive: false,
      terminationReason: 'NO_TOOL_CALL',
    });
    assert.equal(stop.status, 0);
    assert.equal(stop.parsed?.decision, 'continue');
    assert.match(stop.parsed?.reason ?? '', /src\/b\.js/u);
  } finally {
    rmSync(join(tmpdir(), `readfirst-hook-${sid}.lines`), { force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
