#!/usr/bin/env node
// Antigravity (AGY) lifecycle hook adapter for this checkout's bin/readfirst.mjs.
// Translates AGY camelCase protojson payloads (PreToolUse / Stop) into the hook
// JSON readfirst expects, invokes `node bin/readfirst.mjs hook --gate|--stop`,
// and emits strict AGY protojson back on stdout.
//
// Live-verified AGY 2026-12-24 fields:
//   PreToolUse: conversationId, rootConversationId, cwd, workspacePaths, hookEventName,
//               modelName, stepIdx, transcriptPath (transcript_full.jsonl),
//               artifactDirectoryPath, lastUserInput, toolCall.{id,name,args}
//   write_file.args:  { Path, Content, Overwrite, (assumed: Append) }
//   edit_file.args:   { Path, Target, Replacement, (assumed: Edits) }
//   run_command.args: { CommandLine, WaitMsBeforeAsync, toolSummary, (assumed: Cwd) }
//   Stop: continuationActive, terminationReason ("NO_TOOL_CALL"), executionNum,
//         fullyIdle, error, conversationId, cwd, transcriptPath, lastUserInput
//
// Assumed / unverified:
//   - Non-NO_TOOL_CALL values of terminationReason (only "NO_TOOL_CALL" captured live)
//   - Args casing for notebook_edit / sed_file / IDE-surface aliases
//   - UI rendering of PreToolUse decision:"allow" with reason field
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const nativeReal = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

export function normPath(p, baseCwd = process.cwd()) {
  if (!p) return p;
  const abs = isAbsolute(p) ? p : resolve(baseCwd, p);
  try { if (existsSync(abs)) return nativeReal(abs); } catch { /* fall through */ }
  const parts = [];
  let dir = abs;
  while (!existsSync(dir) && dir !== dirname(dir)) {
    parts.unshift(basename(dir));
    dir = dirname(dir);
  }
  try {
    return parts.length ? join(nativeReal(dir), ...parts) : nativeReal(dir);
  } catch {
    return abs;
  }
}

const repoRoot = normPath(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const binPath = process.env.READFIRST_AGY_BIN || resolve(repoRoot, 'bin', 'readfirst.mjs');
const stateDir = process.env.READFIRST_AGY_STATE_DIR || tmpdir();

const READ_ONLY_TOOLS = new Set([
  'read_file', 'search_web', 'update_focus', 'update_steps', 'ask_question',
  'list_plugin_accounts', 'search_marketplace', 'list_resources', 'read_resource',
  'send_message', 'schedule', 'define_subagent', 'manage_subagents',
  'exit_plan_mode', 'enter_plan_mode', 'view_file', 'grep_search',
  'find_by_name', 'list_dir', 'list_dir_contents',
]);

const readStdin = () => {
  try { return readFileSync(0, 'utf8').replace(/^\uFEFF/u, ''); } catch { return ''; }
};

const emit = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

const normalizeError = (msg) =>
  String(msg ?? 'unknown error')
    .replace(/\r?\n/gu, ' ')
    .replace(/(['"`]).*?\1/gu, '$1…$1')
    .replace(/\d+/gu, 'N')
    .trim()
    .slice(0, 120);

const stateFileFor = (sessionId) => {
  const safeSession = String(sessionId ?? 'none').replace(/[^\w-]/gu, '');
  return join(stateDir, `readfirst-hook-${safeSession}.lines`);
};

function appendStateEntry(sessionId, key, now = Date.now()) {
  try {
    appendFileSync(stateFileFor(sessionId), `${JSON.stringify([key, now])}\n`);
  } catch { /* never fail closed on state logging */ }
}

function readStateKeys(sessionId) {
  const keys = new Set();
  const file = stateFileFor(sessionId);
  if (!existsSync(file)) return keys;
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/u)) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line);
        if (Array.isArray(entry) && typeof entry[0] === 'string') keys.add(entry[0]);
      } catch { /* ignore partial line */ }
    }
  } catch { /* ignore */ }
  return keys;
}

function recordFailure(sessionId, mode, msg) {
  const kind = normalizeError(msg);
  process.stderr.write(`readfirst-agy (${mode}): ${String(msg ?? 'unknown error').replace(/\r?\n/gu, ' ').trim()}\n`);
  appendStateEntry(sessionId, `failed:agy-adapter:${mode}:${kind}`);
}

export function resolveSessionId(agy, cwd) {
  if (typeof agy?.conversationId === 'string' && agy.conversationId.trim()) {
    return agy.conversationId.trim();
  }
  const basis = String(agy?.transcriptPath || `${cwd}:${process.ppid}`);
  const id = `fallback-${createHash('sha1').update(basis).digest('hex').slice(0, 12)}`;
  process.stderr.write(`readfirst-agy: missing conversationId; using isolated fallback session id ${id}\n`);
  return id;
}

function lastTurnKey(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return 'turn-0';
  try {
    const lines = readFileSync(transcriptPath, 'utf8').split(/\r?\n/u);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i]) continue;
      let entry;
      try { entry = JSON.parse(lines[i]); } catch { continue; }
      if (entry?.type === 'USER_INPUT' && entry?.source === 'USER_EXPLICIT') {
        return `turn-${entry.step_index ?? i}`;
      }
    }
  } catch { /* fall back */ }
  return 'turn-0';
}

function gitRootFor(dir) {
  const res = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
  });
  if (res.status === 0 && res.stdout.trim()) return normPath(res.stdout.trim());
  return normPath(repoRoot);
}

/**
 * Extracts owner-explicit `allow:red12345` tokens from an Antigravity transcript.
 * Strictly accepts only entries with type === 'USER_INPUT' && source === 'USER_EXPLICIT',
 * and inspects only content inside `<USER_REQUEST>...</USER_REQUEST>` tags.
 * Entries without `<USER_REQUEST>...</USER_REQUEST>` tags are ignored.
 */
export function extractAgyOwnerAllows(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return [];
  const ids = new Set();
  let text = '';
  try { text = readFileSync(transcriptPath, 'utf8'); } catch { return []; }
  for (const line of text.split(/\r?\n/u)) {
    if (!line || !line.includes('allow:')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'USER_INPUT' || entry?.source !== 'USER_EXPLICIT') continue;
    if (typeof entry.content !== 'string') continue;
    const blocks = [...entry.content.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gu)].map((m) => m[1]);
    if (!blocks.length) continue;
    const haystack = blocks.join('\n');
    for (const m of haystack.matchAll(/\ballow:(red\d{5})\b/gu)) ids.add(m[1]);
  }
  return [...ids];
}

export function mapToolCall(toolCall, cwd = repoRoot) {
  const name = String(toolCall?.name ?? '');
  const args = toolCall?.args ?? {};

  if (!name || READ_ONLY_TOOLS.has(name)) return { skip: true };

  if (name === 'run_command') {
    const command = args.CommandLine ?? args.commandLine ?? args.command;
    if (typeof command !== 'string') return { unmapped: `${name}:missing-CommandLine` };
    const effectiveCwd = normPath(args.Cwd ?? args.cwd ?? cwd, cwd);
    return { tool_name: 'Bash', tool_input: { command }, cwd: effectiveCwd };
  }

  if (name === 'edit_file') {
    const filePath = args.Path ?? args.path;
    if (typeof filePath !== 'string') return { unmapped: `${name}:missing-Path` };
    const resolved = normPath(filePath, cwd);
    // AGY's edit_file replaces every occurrence of Target in the file, so replace_all is true.
    if (Array.isArray(args.Edits)) {
      return {
        tool_name: 'MultiEdit',
        tool_input: {
          file_path: resolved,
          edits: args.Edits.map((e) => ({
            old_string: String(e?.Target ?? ''),
            new_string: String(e?.Replacement ?? ''),
            replace_all: true,
          })),
        },
      };
    }
    return {
      tool_name: 'Edit',
      tool_input: {
        file_path: resolved,
        old_string: String(args.Target ?? ''),
        new_string: String(args.Replacement ?? ''),
        replace_all: true,
      },
    };
  }

  if (name === 'write_file' || name === 'write_to_file') {
    const filePath = args.Path ?? args.TargetFile ?? args.path;
    if (typeof filePath !== 'string') return { unmapped: `${name}:missing-Path` };
    // Resolve relative paths against payload cwd BEFORE reading for Append (hook cwd is .agents).
    const resolved = normPath(filePath, cwd);
    let content = String(args.Content ?? args.CodeContent ?? args.content ?? '');
    if (args.Append && existsSync(resolved)) {
      try { content = readFileSync(resolved, 'utf8') + content; } catch { /* treat as new */ }
    }
    return {
      tool_name: 'Write',
      tool_input: { file_path: resolved, content },
    };
  }

  // Assumed schema (not observed live yet): notebook_edit & sed_file
  if (name === 'notebook_edit') {
    const nbPath = args.NotebookPath ?? args.Path ?? args.notebook_path ?? args.path;
    if (typeof nbPath !== 'string') return { unmapped: `${name}:missing-NotebookPath` };
    return {
      tool_name: 'NotebookEdit',
      tool_input: {
        notebook_path: normPath(nbPath, cwd),
        cell_id: args.CellId ?? args.cell_id,
        cell_type: args.CellType ?? args.cell_type,
        edit_mode: args.EditMode ?? args.edit_mode,
        new_source: String(args.NewSource ?? args.Content ?? args.new_source ?? ''),
      },
    };
  }

  if (name === 'sed_file') {
    const filePath = args.Path ?? args.path ?? args.FilePath;
    if (typeof filePath !== 'string') return { unmapped: `${name}:missing-Path` };
    return {
      tool_name: 'Edit',
      tool_input: {
        file_path: normPath(filePath, cwd),
        old_string: String(args.Pattern ?? args.Target ?? ''),
        new_string: String(args.Replacement ?? ''),
        replace_all: true,
      },
    };
  }

  // IDE-surface legacy aliases (kept for compatibility outside Antigravity 2.0)
  if (name === 'replace_file_content') {
    const filePath = args.TargetFile ?? args.Path ?? args.path;
    if (typeof filePath !== 'string') return { unmapped: `${name}:missing-TargetFile` };
    return {
      tool_name: 'Edit',
      tool_input: {
        file_path: normPath(filePath, cwd),
        old_string: String(args.TargetContent ?? ''),
        new_string: String(args.ReplacementContent ?? ''),
        replace_all: Boolean(args.AllowMultiple),
      },
    };
  }

  if (name === 'multi_replace_file_content') {
    const filePath = args.TargetFile ?? args.Path ?? args.path;
    if (typeof filePath !== 'string') return { unmapped: `${name}:missing-TargetFile` };
    const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
    return {
      tool_name: 'MultiEdit',
      tool_input: {
        file_path: normPath(filePath, cwd),
        edits: chunks.map((c) => ({
          old_string: String(c?.TargetContent ?? ''),
          new_string: String(c?.ReplacementContent ?? ''),
          replace_all: Boolean(c?.AllowMultiple),
        })),
      },
    };
  }

  return { unmapped: name };
}

function invokeReadfirst(flags, payload, cwd, sessionId, mode, timeoutMs) {
  const childEnv = process.env.READFIRST_AGY_STATE_DIR
    ? { ...process.env, TMPDIR: stateDir, TEMP: stateDir, TMP: stateDir }
    : process.env;
  const res = spawnSync(process.execPath, [binPath, 'hook', ...flags], {
    cwd,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
    timeout: timeoutMs,
  });
  if (res.error) {
    recordFailure(sessionId, mode, res.error.message);
    return null;
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || `exit ${res.status}`).trim();
    recordFailure(sessionId, mode, `exit ${res.status}: ${detail}`);
    return null;
  }
  const raw = String(res.stdout ?? '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    recordFailure(sessionId, mode, `invalid JSON output: ${e.message}`);
    return null;
  }
}

function parseTimeoutArg(argv) {
  const idx = argv.indexOf('--timeout');
  if (idx < 0 || idx + 1 >= argv.length) return null;
  const val = Number(argv[idx + 1]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

function main() {
  const mode = process.argv[2];
  let agy = {};
  try { agy = JSON.parse(readStdin() || '{}'); } catch (e) {
    const fallbackId = `fallback-stdin-${process.ppid}`;
    recordFailure(fallbackId, mode || 'unknown', `invalid stdin JSON: ${e.message}`);
    emit(mode === 'stop' ? { decision: 'allow' } : {});
    process.exit(0);
  }

  const cwd = normPath(agy.cwd || agy.workspacePaths?.[0] || repoRoot);
  const sessionId = resolveSessionId(agy, cwd);

  if (mode === 'gate') {
    const mapped = mapToolCall(agy.toolCall, cwd);
    if (mapped.skip) { emit({}); process.exit(0); }
    if (mapped.unmapped) {
      const root = gitRootFor(cwd);
      process.stderr.write(`readfirst-agy (gate): unmapped tool "${mapped.unmapped}" — marking repo start for Stop check\n`);
      appendStateEntry(sessionId, `start:${root}`);
      appendStateEntry(sessionId, `unmapped:${mapped.unmapped}`);
      emit({});
      process.exit(0);
    }
    const effectiveCwd = mapped.cwd ?? cwd;
    const payload = {
      session_id: sessionId,
      cwd: effectiveCwd,
      tool_use_id: agy.toolCall?.id,
      tool_name: mapped.tool_name,
      tool_input: mapped.tool_input,
    };
    const res = invokeReadfirst(['--gate'], payload, effectiveCwd, sessionId, 'gate', 12_000);
    const out = res?.hookSpecificOutput;
    if (out?.permissionDecision === 'deny') {
      emit({ decision: 'deny', reason: String(out.permissionDecisionReason ?? 'Blocked by readfirst gate.') });
    } else if (out?.permissionDecision === 'ask') {
      emit({ decision: 'ask', reason: String(out.permissionDecisionReason ?? 'readfirst asks for confirmation.') });
    } else if (typeof out?.permissionDecision === 'string' && out.permissionDecision) {
      recordFailure(sessionId, 'gate', `unknown permissionDecision: ${out.permissionDecision}`);
      emit({});
    } else if (typeof out?.additionalContext === 'string' && out.additionalContext.trim()) {
      emit({ decision: 'allow', reason: out.additionalContext });
    } else {
      emit({});
    }
    process.exit(0);
  }

  if (mode === 'stop') {
    // Only skip Stop on explicit USER_CANCELED (assumed enum name; live capture only observed NO_TOOL_CALL).
    // Do NOT skip on global continuationActive so another Stop hook blocking cannot silence readfirst.
    if (agy.terminationReason === 'USER_CANCELED') {
      emit({ decision: 'allow' });
      process.exit(0);
    }
    const timeout = parseTimeoutArg(process.argv.slice(3));
    const flags = timeout ? ['--stop', '--timeout', String(timeout)] : ['--stop'];
    const timeoutMs = timeout ? Math.max(10_000, (timeout - 20) * 1000) : 580_000;
    const turnKey = lastTurnKey(agy.transcriptPath);
    const blockedKey = `agy-stop-blocked:${turnKey}`;
    const alreadyBlocked = readStateKeys(sessionId).has(blockedKey);
    const allows = extractAgyOwnerAllows(agy.transcriptPath);
    let tempDir = null;
    try {
      const payload = {
        session_id: sessionId,
        cwd,
        stop_hook_active: alreadyBlocked,
      };
      if (allows.length) {
        tempDir = mkdtempSync(join(tmpdir(), 'readfirst-agy-allows-'));
        const tempTranscript = join(tempDir, 'transcript.jsonl');
        writeFileSync(
          tempTranscript,
          `${JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { content: allows.map((id) => `allow:${id}`).join(' ') } })}\n`,
          'utf8',
        );
        payload.transcript_path = tempTranscript;
      }
      const res = invokeReadfirst(flags, payload, cwd, sessionId, 'stop', timeoutMs);
      if (res?.decision === 'block') {
        appendStateEntry(sessionId, blockedKey);
        emit({ decision: 'continue', reason: String(res.reason ?? 'readfirst checks failed.') });
      } else {
        emit({ decision: 'allow' });
      }
    } finally {
      if (tempDir) {
        try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore cleanup failure */ }
      }
    }
    process.exit(0);
  }

  recordFailure(sessionId, mode || 'unknown', `unknown adapter mode: ${mode}`);
  emit(mode === 'stop' ? { decision: 'allow' } : {});
  process.exit(0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
