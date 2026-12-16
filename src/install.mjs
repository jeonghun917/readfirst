// What `setup`, `init --ci` and `hook --install` write into a repository: the agent-notes line, the workflow, the hook.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { unBom } from './map.mjs';
import { readfirstCommands, readfirstRun } from './bash-writes.mjs';
import { AGENTS, detectAgents, outsideRepo, setupAgents } from './agents.mjs';


// The one line that makes a coding agent use readfirst, added to the agent notes the project already has (CLAUDE.md,
// AGENTS.md, .cursorrules), or to a new AGENTS.md when it has none. A file that already mentions readfirst is left alone.
export const AGENT_LINE = 'Before changing a file, run `npx readfirst read <file>` and follow what it says: keep the rules, read the risks, run the checks it lists. Before writing a new function or module, run `npx readfirst find <what it does>` and reuse what already exists. Before you finish, run `npx readfirst verify`: it runs the checks the map lists for everything you changed; fix what fails. When you learn something a newcomer would get wrong, add it as a risk in .readfirst/map.json.';
// Adds the line to one notes file (created when missing). Returns whether it wrote, or, for a file that is really
// outside the repository (a symlink), the line for the user to add it by hand.
function addLineTo(root, f) {
  const away = outsideRepo(root, f);
  if (away) return `${f} was left alone (it is outside the repository, at ${away}); add this line to it by hand: ${AGENT_LINE}`;
  const at = join(root, f);
  const now = existsSync(at) ? readFileSync(at, 'utf8') : '';
  if (/readfirst/u.test(now)) return false;
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, `${now}${now && !now.endsWith('\n') ? '\n' : ''}${now ? '\n' : ''}${AGENT_LINE}\n`);
  return true;
}
function addAgentLine(root) {
  const notes = ['CLAUDE.md', 'AGENTS.md', '.cursorrules', 'GEMINI.md', '.windsurfrules', '.github/copilot-instructions.md'].filter((f) => existsSync(join(root, f)));
  const results = (notes.length ? notes : ['AGENTS.md']).map((f) => [f, addLineTo(root, f)]);
  return { wrote: results.filter(([, r]) => r === true).map(([f]) => f), manual: results.map(([, r]) => r).filter((r) => typeof r === 'string') };
}

// The agent notes line, plus each detected (or named) agent wired to readfirst: the Claude Code hook, and the MCP server
// in the project's own config for Cursor, VS Code, Gemini CLI, Codex and OpenCode (src/agents.mjs).
export function setup(root, only) {
  const agents = only ? only.split(',').map((a) => a.trim().toLowerCase()).filter(Boolean) : detectAgents(root);
  const unknown = agents.filter((a) => !AGENTS.includes(a));
  if (unknown.length) throw new Error(`unknown agent: ${unknown.join(', ')} (one of ${AGENTS.join(', ')})`);
  const { wrote, manual } = addAgentLine(root);
  // A settings file setup cannot rewrite (comments, not an object, outside the repository) is left alone and the hook
  // printed, as for the other agents' configs: throwing here stopped init --agent half-way, after the notes were written.
  if (agents.includes('claude')) {
    try { if (installHook(root)) wrote.push('.claude/settings.json'); } catch (e) { manual.push(`${e.message}; ${hookSnippet()}`); }
  }
  const done = setupAgents(root, agents, { addLine: (f) => addLineTo(root, f) });
  return { agents, wrote: [...new Set([...wrote, ...done.wrote])], manual: [...new Set([...manual, ...done.manual])] };
}
export function setupReport({ agents, wrote, manual }) {
  return [
    agents.length ? `agents found: ${agents.join(', ')}.` : 'no agent settings found in this repository; added the line to the agent notes only (name them with --for, e.g. --for cursor,codex).',
    wrote.length ? `wrote: ${wrote.join(', ')}.` : 'everything was already set up.',
    ...manual.map((m) => `by hand: ${m}`),
    ...(agents.includes('codex') ? ['Codex reads .codex/config.toml only in a project you have marked as trusted.'] : []),
  ].join('\n') + '\n';
}

export const WORKFLOW_PATH = '.github/workflows/readfirst.yml';
// The Action as `init --ci` writes it: on each PR, the read-list comment, and new files placed in the map on the PR's
// branch (auto-fix). Never over a workflow that is already there.
// Returns whether it wrote; a path that is really outside the repository (a symlinked .github) is left alone.
export function writeWorkflow(root) {
  const at = join(root, WORKFLOW_PATH);
  if (existsSync(at) || outsideRepo(root, WORKFLOW_PATH)) return false;
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, [
    '# readfirst: one comment per PR with the rules, risks and checks for the files it changes,',
    '# and new files placed in .readfirst/map.json on the PR branch (auto-fix). https://github.com/jeonghun917/readfirst',
    'name: readfirst',
    'on: pull_request',
    'permissions:',
    '  contents: write       # auto-fix commits the map update to the PR branch',
    '  pull-requests: write  # the comment',
    'jobs:',
    '  readfirst:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0',
    '        with:',
    '          fetch-depth: 200  # the comment lists files that broke before, from git history',
    '      - uses: jeonghun917/readfirst@v0',
    '        with:',
    '          auto-fix: true',
    '',
  ].join('\n'));
  return true;
}

export const HOOK_COMMAND = 'npx --yes readfirst hook';
// The tools the PreToolUse hook reads: the edits, a notebook cell's edit (NotebookEdit, since 2026-11-14), and Bash
// (the files a command writes, the `readfirst read` and `find` it runs).
// One list: the matcher install writes, and the tools it adds to an older readfirst entry that lacks them (its MultiEdit
// too: an `Edit|Write` matcher stayed without it until 2026-11-14).
export const HOOK_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash'];
const HOOK_MATCHER = HOOK_TOOLS.join('|');
// A readfirst hook command however readfirst is run: `npx --yes readfirst hook`, `readfirst@1.2.3 hook`, or a
// checkout's own `node "$CLAUDE_PROJECT_DIR/bin/readfirst.mjs" hook` (this repository's; until 2026-11-14 install did
// not see it and added a second entry, so the hook ran twice).
// Read by the command's words (commandWords), never by its spelling (review of #218: a pattern missed
// `readfirst@^1.2 hook`, `node C:\x\readfirst.mjs hook` and `readfirst --no-color hook`, and took `readfirst hook-x`):
// readfirst run as `readfirstRun` (src/bash-writes.mjs) reads it, the reader the gate's read, answer and find readers
// share, with `hook` as its subcommand; a -c string (sh -c, bash -lc, npx -c / --call) is read the same way, as a
// command of its own (readfirstCommands). { stop } says whether it is the Stop hook (`--stop`); null: no readfirst hook.
export function readfirstHookOf(command) {
  for (const c of readfirstCommands(String(command ?? ''), process.cwd())) {
    const run = readfirstRun(c.words);
    if (run && 'sub' in run && c.words[run.sub]?.text === 'hook') return { stop: c.words.slice(run.sub + 1).some((w) => w.text === '--stop') };
  }
  return null;
}
export const STOP_HOOK_COMMAND = 'npx --yes readfirst hook --stop';
// Adds the hook to the project's .claude/settings.json, keeping everything already there. With verify, also the Stop
// hook that runs the checks before Claude Code finishes.
// What to add by hand when installHook leaves the file alone.
export const hookSnippet = (verify = false) => `add ${JSON.stringify({ hooks: { PreToolUse: [{ matcher: HOOK_MATCHER, hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 15 }] }], ...(verify ? { Stop: [{ hooks: [{ type: 'command', command: STOP_HOOK_COMMAND, timeout: 1800 }] }] } : {}) } })} to it by hand`;
export function installHook(root, { verify = false } = {}) {
  const at = join(root, '.claude', 'settings.json');
  const away = outsideRepo(root, '.claude/settings.json');
  if (away) throw new Error(`.claude/settings.json was left alone (it is outside the repository, at ${away})`);
  let settings = {};
  if (existsSync(at)) {
    try { settings = JSON.parse(unBom(readFileSync(at, 'utf8'))); } catch { throw new Error('.claude/settings.json was left alone (it is not plain JSON: comments or a trailing comma?)'); }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('.claude/settings.json was left alone (it is not a JSON object)');
  }
  const pre = ((settings.hooks ??= {}).PreToolUse ??= []);
  // The hook of each kind: a PreToolUse entry that only runs `readfirst hook --stop` is no PreToolUse hook (until
  // 2026-11-14 it counted, so install said the hook was there and added none).
  const isHook = (h, stop) => readfirstHookOf(h.command)?.stop === stop;
  const has = (list, stop) => list.some((m) => (m.hooks ?? []).some((h) => isHook(h, stop)));
  let added = false;
  if (!has(pre, false)) { pre.push({ matcher: HOOK_MATCHER, hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 15 }] }); added = true; }
  if (verify) {
    const stop = (settings.hooks.Stop ??= []);
    if (!has(stop, true)) { stop.push({ hooks: [{ type: 'command', command: STOP_HOOK_COMMAND, timeout: 1800 }] }); added = true; }
  }
  // A readfirst hook installed before it read Bash commands (matcher Edit|Write|MultiEdit) never sees a file a command
  // writes, nor a `readfirst read` or `find` run in Bash, and installing again left it so (2026-11-13). Bash is added
  // to the matcher of each such entry; its command is left as it is (--gate stays the user's choice), and so is every
  // other entry. A matcher is a pattern of tool names: none, '' or '*' already covers Bash. Every other tool of HOOK_TOOLS
  // is added the same way (2026-11-14: NotebookEdit, whose cell edits got no notes and were never checked at the stop,
  // and MultiEdit, which an `Edit|Write` matcher lacked).
  const sees = (m, tool) => {
    if (typeof m !== 'string' || m === '' || m === '*') return true;
    try { return new RegExp(`^(?:${m})$`, 'u').test(tool); } catch { return m.split('|').map((s) => s.trim()).includes(tool); }
  };
  const lacks = (m) => HOOK_TOOLS.filter((tool) => !sees(m.matcher, tool));
  const narrow = pre.filter((m) => lacks(m).length && (m.hooks ?? []).some((h) => isHook(h, false)));
  // A matcher that is no valid pattern cannot be widened into a valid one (until 2026-11-14 the tools were added to it
  // and it stayed invalid): nothing is written, and the person is told.
  const valid = (m) => { try { new RegExp(`^(?:${m})$`, 'u'); return true; } catch { return false; } };
  const bad = narrow.find((m) => typeof m.matcher === 'string' && !valid(m.matcher));
  if (bad) throw new Error(`.claude/settings.json was left alone (the readfirst hook's matcher \`${bad.matcher}\` is not a valid pattern, so ${lacks(bad).join(', ')} cannot be added to it: fix the matcher by hand)`);
  const widened = narrow.map((m) => [m.matcher, [m.matcher, ...lacks(m)].join('|')]);
  narrow.forEach((m, i) => { m.matcher = widened[i][1]; });
  if (!added && !widened.length) return false;
  if (!added) {
    // Only the matcher changes: the file keeps its own layout (and a byte order mark) when each old matcher is
    // written once in it; otherwise it is written out as JSON, as for a new hook.
    let text = readFileSync(at, 'utf8');
    const once = widened.every(([from]) => text.split(JSON.stringify(from)).length === 2);
    if (once) {
      for (const [from, to] of widened) text = text.replace(JSON.stringify(from), () => JSON.stringify(to));
      writeFileSync(at, text);
      return 'matcher';
    }
  }
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(at, `${JSON.stringify(settings, null, 2)}\n`);
  return added || 'matcher';
}
