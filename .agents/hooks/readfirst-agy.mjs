#!/usr/bin/env node
// Antigravity (AGY) lifecycle hook adapter for this checkout's bin/readfirst.mjs.
// Translates AGY camelCase protojson payloads (PreToolUse / Stop) into the hook
// JSON readfirst expects, invokes `node bin/readfirst.mjs hook --gate|--stop`,
// and emits strict AGY protojson back on stdout.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const nativeReal = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
const normPath = (p) => {
  if (!p) return p;
  try { if (existsSync(p)) return nativeReal(p); } catch { /* fall through */ }
  let dir = dirname(p);
  const parts = [];
  while (!existsSync(dir) && dir !== dirname(dir)) { parts.unshift(dir.slice(dirname(dir).length).replace(/^[\\/]+/u, '')); dir = dirname(dir); }
  const base = p.slice(dirname(p).length).replace(/^[\\/]+/u, '');
  parts.push(base);
  try { return join(nativeReal(dir), ...parts); } catch { return p; }
};

const repoRoot = normPath(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const binPath = process.env.READFIRST_AGY_BIN || resolve(repoRoot, 'bin', 'readfirst.mjs');
const stateDir = process.env.READFIRST_AGY_STATE_DIR || tmpdir();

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

function recordFailure(sessionId, mode, msg) {
  const kind = normalizeError(msg);
  process.stderr.write(`readfirst-agy (${mode}): ${String(msg ?? 'unknown error').replace(/\r?\n/gu, ' ').trim()}\n`);
  try {
    const safeSession = String(sessionId ?? 'none').replace(/[^\w-]/gu, '');
    const stateFile = join(stateDir, `readfirst-hook-${safeSession}.lines`);
    appendFileSync(stateFile, `${JSON.stringify([`failed:agy-adapter:${mode}:${kind}`, Date.now()])}\n`);
  } catch { /* never fail closed on state logging */ }
}

/**
 * Extracts owner-explicit `allow:red12345` tokens from an Antigravity transcript.jsonl.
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

function mapToolCall(toolCall) {
  const name = String(toolCall?.name ?? '');
  const args = toolCall?.args ?? {};

  if (name === 'run_command') {
    const command = args.CommandLine ?? args.commandLine ?? args.command;
    if (typeof command !== 'string') return null;
    return { tool_name: 'Bash', tool_input: { command } };
  }

  if (name === 'edit_file') {
    const filePath = args.Path ?? args.path;
    if (typeof filePath !== 'string') return null;
    if (Array.isArray(args.Edits)) {
      return {
        tool_name: 'MultiEdit',
        tool_input: {
          file_path: filePath,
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
        file_path: filePath,
        old_string: String(args.Target ?? ''),
        new_string: String(args.Replacement ?? ''),
        replace_all: true,
      },
    };
  }

  if (name === 'replace_file_content') {
    const filePath = args.TargetFile ?? args.Path ?? args.path;
    if (typeof filePath !== 'string') return null;
    return {
      tool_name: 'Edit',
      tool_input: {
        file_path: filePath,
        old_string: String(args.TargetContent ?? ''),
        new_string: String(args.ReplacementContent ?? ''),
        replace_all: Boolean(args.AllowMultiple),
      },
    };
  }

  if (name === 'multi_replace_file_content') {
    const filePath = args.TargetFile ?? args.Path ?? args.path;
    if (typeof filePath !== 'string') return null;
    const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
    return {
      tool_name: 'MultiEdit',
      tool_input: {
        file_path: filePath,
        edits: chunks.map((c) => ({
          old_string: String(c?.TargetContent ?? ''),
          new_string: String(c?.ReplacementContent ?? ''),
          replace_all: Boolean(c?.AllowMultiple),
        })),
      },
    };
  }

  if (name === 'write_file' || name === 'write_to_file') {
    const filePath = args.Path ?? args.TargetFile ?? args.path;
    if (typeof filePath !== 'string') return null;
    let content = String(args.Content ?? args.CodeContent ?? args.content ?? '');
    if (args.Append && existsSync(filePath)) {
      try { content = readFileSync(filePath, 'utf8') + content; } catch { /* treat as new */ }
    }
    return {
      tool_name: 'Write',
      tool_input: { file_path: filePath, content },
    };
  }

  return null;
}

function invokeReadfirst(flags, payload, cwd, sessionId, mode) {
  const res = spawnSync(process.execPath, [binPath, 'hook', ...flags], {
    cwd,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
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
    recordFailure('none', mode || 'unknown', `invalid stdin JSON: ${e.message}`);
    emit(mode === 'stop' ? { decision: 'allow' } : {});
    process.exit(0);
  }

  const cwd = normPath(agy.cwd || agy.workspacePaths?.[0] || repoRoot);
  const sessionId = agy.conversationId ?? 'none';

  if (mode === 'gate') {
    const mapped = mapToolCall(agy.toolCall);
    if (!mapped) { emit({}); process.exit(0); }
    if (typeof mapped.tool_input?.file_path === 'string') {
      const fp = mapped.tool_input.file_path;
      mapped.tool_input.file_path = normPath(isAbsolute(fp) ? fp : resolve(cwd, fp));
    }
    const payload = {
      session_id: sessionId,
      cwd,
      tool_use_id: agy.toolCall?.id,
      ...mapped,
    };
    const res = invokeReadfirst(['--gate'], payload, cwd, sessionId, 'gate');
    const out = res?.hookSpecificOutput;
    if (out?.permissionDecision === 'deny') {
      emit({ decision: 'deny', reason: String(out.permissionDecisionReason ?? 'Blocked by readfirst gate.') });
    } else if (typeof out?.additionalContext === 'string' && out.additionalContext.trim()) {
      emit({ decision: 'allow', reason: out.additionalContext });
    } else {
      emit({});
    }
    process.exit(0);
  }

  if (mode === 'stop') {
    if (agy.continuationActive || (agy.terminationReason && agy.terminationReason !== 'NO_TOOL_CALL')) {
      emit({ decision: 'allow' });
      process.exit(0);
    }
    const timeout = parseTimeoutArg(process.argv.slice(3));
    const flags = timeout ? ['--stop', '--timeout', String(timeout)] : ['--stop'];
    const allows = extractAgyOwnerAllows(agy.transcriptPath);
    let tempDir = null;
    try {
      const payload = {
        session_id: sessionId,
        cwd,
        stop_hook_active: Boolean(agy.continuationActive),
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
      const res = invokeReadfirst(flags, payload, cwd, sessionId, 'stop');
      if (res?.decision === 'block') {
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

  emit(mode === 'stop' ? { decision: 'allow' } : {});
  process.exit(0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
