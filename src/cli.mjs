// readfirst: what to read and check before changing a file.
//   readfirst init [--agent] [--ci] write a first .readfirst/map.json from the file tree (and, with --agent, what setup does; the Action)
//   readfirst setup [--for a,b]    wire the agents this repository uses: the agent-notes line, the Claude Code hook, MCP configs
//   readfirst setup --git          add `readfirst check` to the pre-commit hook and `readfirst verify` to pre-push
//   readfirst prompt               the brief for a coding agent to fill in titles, checks, risks and rules
//   readfirst prompt --labels <lang>  the brief for personal labels (a translation and plain notes) for the view
//   readfirst check                the map covers every tracked file and is well formed
//   readfirst fix                  place new files and drop patterns for deleted ones, move evidence lines git traces
//   readfirst export --cursor      the map as Cursor rules (.cursor/rules/readfirst-<group>.mdc); --check: fail if stale
//   readfirst audit                the whole repository against the map, as a report: stale rules, moved hot spots,
//                                  what was never filled in, code no test reaches, what readfirst could not see
//   readfirst scan                 published bug shapes across the code (a QuerySet .filter() whose result is dropped, an
//                                  expect(...).resolves nobody awaits); no map needed, no model, writes nothing
//   readfirst find <words>...      before writing something new: functions, files and map entries that may already do it
//   readfirst read <file>...       the read list for files you are about to change
//   readfirst diff [--base <ref>] [--lang <code>]  the read list for the files changed since <ref> (default: origin/main,
//                                  else main), under a verdict in the language given (en, ko)
//   readfirst verify [--base <ref>] run the checks the read list names for the changed files; exit 1 if one fails
//                                  (--record: write the rules whose checks all passed to .readfirst/held.json, with the commit)
//   readfirst hook [--install]     a Claude Code PreToolUse hook: the read list for the file an Edit or Write is about to change
//                                  (--install --verify also adds a Stop hook, `hook --stop`, that runs verify before Claude Code finishes)
//   readfirst mcp                  an MCP server on stdio: read_list, changed_read_list and check_map as tools for any agent
//   readfirst pending              map edits waiting on an unmerged upkeep branch (from local refs, as of the last fetch)
//   readfirst view [--out <file>]  the map as a city in one HTML page (default .readfirst/local/view.html)
// Options: --root <dir> (default: the current git repository), --json, --limit <n>, --version; --name=value works too.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { importEdges } from './imports.mjs';
import { scan, scanTextReport } from './scan.mjs';
import { MAP_PATH, draftChecks, draftMap, fixMap, mapProblems, migrateMap, settleMap, unshownRisks } from './map.mjs';
import { agentBrief } from './prompt.mjs';
import { pendingDue, pendingLine, pendingUpkeep } from './pending.mjs';
import { VALUES } from './bash-writes.mjs';
import { ANSWER_HOW, parseAnswer, wideItems } from './answers.mjs';
import { pinFiles, pinnedReadfirst, pinProblems } from './pins.mjs';
import { audit, auditText, parseBlame, parseLog } from './audit.mjs';
import { find, findText } from './find.mjs';
import { CURSOR_DIR, cursorPlan } from './export.mjs';
import { outsideRepo } from './agents.mjs';
import { gitHooksReport, setupGitHooks } from './git-hooks.mjs';
import { evidenceDrift, judge, moveEvidence, parseGitDiff } from './trigger.mjs';
import { HELD_PATH, heldInRun, parseHeld, recordHeld } from './held.mjs';
import { keepLocal, labelsBrief, LOCAL_DIR, readLabels } from './labels.mjs';
import { viewData } from './view.mjs';
import { mcpHandler, serveMcp } from './mcp.mjs';
import { cityData, viewHtmlCity } from './view-city.mjs';
import { emptyList, readList, toMarkdown } from './readlist.mjs';
import { brokeBefore, readScarLog } from './history.mjs';
import { asWritten, changedFiles, edgesWith, git, loadMap, loadMapLenient, mustBeInside, onBaseItself, readMapFile, readText, repoFiles, VERSION } from './repo.mjs';
import { HOOK_TOOLS, hookSnippet, installHook, setup, setupReport, WORKFLOW_PATH, writeWorkflow } from './install.mjs';
import { doneReport, verifyChecks, verifyText } from './verify.mjs';
import { diffLang, itemId } from './notes.mjs';
import { physical } from './hook-state.mjs';
import { runHook } from './hook-gate.mjs';
import { actedSessions, hookReport, runStopHook } from './hook-stop.mjs';
export { VERSION, repoFiles, readText, readMapFile, edgesWith } from './repo.mjs';
export { AGENT_LINE, WORKFLOW_PATH, writeWorkflow, HOOK_COMMAND, readfirstHookOf, STOP_HOOK_COMMAND, installHook } from './install.mjs';
export { dependencyHint, verifyChecks, doneReport } from './verify.mjs';
export { diffLang, itemId, noteItems, brief, noteStates } from './notes.mjs';
export { ACTED_LOG } from './hook-state.mjs';
export { findQueries, newCode, editTexts, runHook } from './hook-gate.mjs';
export { runStopHook, actedLine, hookReport } from './hook-stop.mjs';

const HELP = `readfirst — what to read and check before changing a file

  readfirst init [--agent] [--ci] write a first ${MAP_PATH} from the file tree
  readfirst setup [--for a,b]    wire the agents this repository uses: the read-first line, the Claude Code hook,
                                 the MCP server for Cursor, VS Code, Gemini CLI, Codex and OpenCode (project files only)
  readfirst setup --git          git hooks every agent goes through: pre-commit runs check, pre-push runs verify
                                 (one line added to the hooks there; --no-verify skips them once)
  readfirst prompt               brief for your coding agent to fill in the map
  readfirst check [--strict]     check the map covers every tracked file (new files beside placed ones pass; --strict fails on them)
  readfirst fix                  place new files, drop patterns for deleted ones, move evidence lines git traces
  readfirst audit                the whole repository against the map: stale rules, risks no change can judge, moved hot
                                 spots, code no test reaches
  readfirst export --cursor      write the map as Cursor rules, one .mdc per group (--check: fail if they are out of date)
  readfirst scan                 look for known bug shapes: results thrown away, test assertions nobody awaits (no map needed)
  readfirst find <words>...      before writing something new: what in the code may already do it
  readfirst read <file>...       read list for files you are about to change
  readfirst answer '<json>'      answer the items hook --gate asked: [{"item","answer","because","symbols"}], answer one of
                                 keeps, not-this, done, unsure (the hook keeps them; this command writes nothing)
  readfirst diff [--base <ref>] [--lang <code>]  read list for files changed since <ref>, each risk and rule judged against
                                 the change, under a verdict (to do, blocked, not checked) in en or ko
  readfirst verify [--base <ref>]  run the checks for the files changed since <ref> (--dry-run lists them;
                                 --record notes in .readfirst/held.json which rules held, at which commit)
  readfirst hook [--install]     Claude Code hook: the read list before each edit (--install adds it to .claude/settings.json;
                                 --install --verify also runs the checks for edited files before Claude Code finishes;
                                 --report: what each session was asked and did, from the Stop hook's lines)
  readfirst view [--out <file>]  the map as a city in one HTML page
  readfirst mcp                  MCP server on stdio for Cursor, Codex, Windsurf and other agents
  readfirst pending              map edits waiting on an unmerged upkeep branch (local refs, as of the last fetch)
  readfirst prompt --labels <lang>  brief for your agent to write personal labels for the view (e.g. ko, en)

Options: --root <dir>, --json, --limit <n>, --timeout <s> (verify, per check; default 900; hook --stop: default 600), --force (init: replace the map),
         --version; an option's value can also follow an = (--base=main),
         --agent (init: also run setup), --for (setup: the agents to wire, e.g. cursor,codex),
         --ci (init: add .github/workflows/readfirst.yml, the Action with auto-fix)`;

// The on/off flags (name -> key in args); the options that take a value are `VALUES`, kept in src/bash-writes.mjs
// with the readers of a readfirst command that skip their values. Anything else that starts with `--` is an
// error: an unknown option used to take the next word as its value, so `hook --new-flag --stop` quietly ran the wrong hook.
const FLAGS = { json: 'json', force: 'force', agent: 'agent', install: 'install', 'dry-run': 'dryRun', record: 'record', cursor: 'cursor', check: 'check', strict: 'strict', verify: 'verify', git: 'git', ci: 'ci', stop: 'stop', gate: 'gate', report: 'report', help: 'help', version: 'version' };
// The options each command reads (by their key in args), besides --root, --help and --version, which every command
// takes. parse() takes every option for every command, so one a command did not read did nothing with no word: `fix
// --dry-run` wrote the map (2026-11-14). main() refuses an option the command does not read, naming it. The plain
// `hook` is not checked here: a hook never fails on its own arguments (letThrough).
const COMMAND_OPTIONS = {
  hook: ['install', 'verify'],
  mcp: [],
  answer: [],
  init: ['force', 'agent', 'for', 'ci'],
  prompt: ['labels'],
  view: ['out'],
  pending: ['json'],
  check: ['strict', 'json'],
  setup: ['git', 'for'],
  fix: ['json', 'dryRun'],
  find: ['limit', 'json'],
  export: ['cursor', 'check'],
  scan: ['json'],
  audit: ['json'],
  read: ['base', 'json', 'limit', 'lang'],
  diff: ['base', 'json', 'limit', 'lang'],
  verify: ['base', 'dryRun', 'json', 'timeout', 'record'],
};
export function parse(argv) {
  const args = { _: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // Everything after `--` is a name, never an option: the MCP server passes file names and words from the agent.
    if (a === '--') { args._.push(...argv.slice(i + 1)); break; }
    if (a === '-h') { args.help = true; continue; }
    if (!a.startsWith('--')) { args._.push(a); continue; }
    // --name=value is the same as --name value.
    const eq = a.indexOf('=');
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (Object.hasOwn(FLAGS, name)) {
      if (eq >= 0) throw new Error(`--${name} takes no value`);
      args[FLAGS[name]] = true;
    } else if (VALUES.has(name)) {
      const v = eq < 0 ? argv[++i] : a.slice(eq + 1);
      if (v === undefined || v === '') throw new Error(`--${name} needs a value`);
      args[name] = v;
    } else throw new Error(`unknown option --${name} (\`readfirst --help\` lists them)`);
  }
  return args;
}
// The command word: the first argument that is not an option or an option's value.
function firstWord(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') return argv[i + 1];
    if (!a.startsWith('-')) return a;
    if (VALUES.has(a.slice(2))) i++;
  }
  return undefined;
}

// The changes to `path` since the commit that last wrote `ref` into the map (git log -S), to the working tree, for
// evidenceDrift; null when git cannot tell (no history, a shallow clone, the reference never committed).
function evidenceHistory(root) {
  return (path, ref) => {
    try {
      const c = git(root, 'log', '-1', '--format=%H', `-S${ref}`, '--', MAP_PATH).trim();
      if (!c) return null;
      return parseGitDiff(git(root, 'diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', c, '--', path)).get(path) ?? { lines: new Set(), text: [], hunks: [], whole: false };
    } catch { return null; }
  };
}

export function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }, stdin = () => readFileSync(0, 'utf8')) {
  // A hook that cannot read its own command line, or fails before it starts, warns and lets the call through: exit 2
  // from a PreToolUse hook refuses the tool call, so one option this readfirst did not know (an older one under a newer
  // settings.json) stopped every Edit and Bash call of the session, including the ones that would fix it (2026-11-08).
  const hookCall = firstWord(argv) === 'hook' && !argv.includes('--install');
  const letThrough = (e) => {
    io.out(`${JSON.stringify({ systemMessage: `readfirst ${VERSION()} hook: ${e.message}. The hook did nothing and let this call through; fix the hook command in .claude/settings.json.` })}\n`);
    return 0;
  };
  let args;
  try { args = parse(argv); } catch (e) { if (hookCall) return letThrough(e); throw e; }
  const [cmd, ...rest] = args._;
  if (args.version) { io.out(`${VERSION()}\n`); return 0; }
  if (args.help || !cmd) { io.out(`${HELP}\n`); return cmd || args.help ? 0 : 2; }
  // An option the command does not read is refused by its name (COMMAND_OPTIONS), never ignored.
  const takes = cmd === 'hook' && !args.install ? null : COMMAND_OPTIONS[cmd];
  if (takes) {
    const nameOf = Object.fromEntries(Object.entries(FLAGS).map(([n, k]) => [k, n]));
    const extra = Object.keys(args).filter((k) => k !== '_' && k !== 'root' && args[k] !== false && args[k] !== undefined && !takes.includes(k));
    if (extra.length) throw new Error(`${extra.map((k) => `--${nameOf[k] ?? k}`).join(', ')} does nothing for readfirst ${cmd}${takes.length ? ` (it takes ${takes.map((k) => `--${nameOf[k] ?? k}`).join(', ')})` : ''}`);
  }
  if (cmd === 'hook' && !args.install) {
    try {
      // --timeout (seconds per check) reaches the Stop hook too: it was accepted and ignored until 0.29.0, so a check
      // longer than 600 s (a browser test chain of 1,065 s) was cut off and reported as failed. A bad value is said, not
      // taken as the default.
      const timeout = args.timeout === undefined ? undefined : Number(args.timeout);
      if (timeout !== undefined && !(timeout > 0)) return letThrough(new Error('--timeout needs a number of seconds above 0'));
      if (args.report) { io.out(`${hookReport()}\n`); return 0; }
      const out = args.stop ? runStopHook(stdin(), timeout ? { timeout } : {}) : runHook(stdin(), { gate: args.gate });
      if (out) io.out(`${out}\n`);
    } catch (e) { return letThrough(e); }
    return 0;
  }
  if (cmd === 'mcp') {
    // The server starts and answers initialize and tools/list anywhere, also outside a git repository (directories
    // start it in an empty container to check it). The repository is looked up at each tool call.
    const version = VERSION();
    const run = (argv) => {
      let out = ''; let err = ''; let code;
      try {
        const root = args.root ?? (() => {
          try { return git(process.cwd(), 'rev-parse', '--show-toplevel').trim(); } catch { throw new Error(`not inside a git repository (${process.cwd()}): start the server in your repository, or pass --root <dir>`); }
        })();
        code = main(['--root', root, ...argv], { out: (s) => { out += s; }, err: (s) => { err += s; } });
      } catch (e) { code = 2; err += e.message; }
      return { code, out, err };
    };
    serveMcp({ handle: mcpHandler({ run, version }), input: process.stdin, output: process.stdout });
    return 0;
  }
  // `readfirst answer '<json>'`: what the gate asked, answered. The PreToolUse hook reads the answer from the command
  // line before it runs and keeps it (src/answers.mjs); the command itself only says what it was given and what is
  // wrong with it, and writes nothing. It needs no repository.
  if (cmd === 'answer') {
    if (rest.length !== 1) throw new Error(`give the answers as one quoted JSON argument: ${ANSWER_HOW}`);
    const { answers, problems } = parseAnswer(rest[0]);
    if (problems.length) { io.out(`readfirst answer: not kept, nothing of it:\n- ${problems.join('\n- ')}\n`); return 1; }
    io.out(`readfirst answer: ${answers.length} answer(s):\n${answers.map((a) => `- ${a.item}: ${a.answer}${a.symbols.length ? ` (${a.symbols.join(', ')})` : ''}, because ${a.because}`).join('\n')}\nUnder \`readfirst hook --gate\` the hook checks them against what it asked and keeps them when this command is let through; this command writes nothing.\n`);
    return 0;
  }
  const root = args.root ?? git(process.cwd(), 'rev-parse', '--show-toplevel').trim();
  const files = repoFiles(root);
  const commit = (() => { try { return git(root, 'rev-parse', 'HEAD').trim(); } catch { return null; } })();

  if (cmd === 'init') {
    const at = join(root, MAP_PATH);
    if (existsSync(at) && args.force !== true) throw new Error(`${MAP_PATH} already exists (pass --force to replace it)`);
    mustBeInside(root, MAP_PATH);
    // The agent notes, agent configs and the workflow are written first and the files listed again, so the map places
    // them: written after it, they were in no group and the very next step (prompt, check) stopped there (2026-11-08).
    const later = [];
    if (args.agent) later.push(setupReport(setup(root, args.for)));
    if (args.ci) later.push(writeWorkflow(root) ? `wrote ${WORKFLOW_PATH}: a PR comment with the read list, and new files placed in the map on the PR branch.\n` : outsideRepo(root, WORKFLOW_PATH) && !existsSync(join(root, WORKFLOW_PATH)) ? `${WORKFLOW_PATH} was left alone: it is outside the repository, at ${outsideRepo(root, WORKFLOW_PATH)}.\n` : `${WORKFLOW_PATH} already exists; left as it is.\n`);
    const now = later.length ? repoFiles(root) : files;
    const map = draftMap(now, readText(root));
    mkdirSync(join(root, '.readfirst'), { recursive: true });
    writeFileSync(at, `${JSON.stringify(map, null, 2)}\n`);
    const repoChecks = draftChecks(now, readText(root)).map((c) => c.run);
    const scoped = map.groups.filter((g) => g.checks.length && g.checks.some((c) => !repoChecks.includes(c.run))).length;
    io.out(`wrote ${MAP_PATH}: ${map.groups.length} group${map.groups.length === 1 ? '' : 's'}${repoChecks.length ? `, checks found: ${repoChecks.join(', ')}` : ''}${scoped ? `; ${scoped} workspace package${scoped === 1 ? '' : 's'} got ${scoped === 1 ? 'its' : 'their'} own checks` : ''}.\n`);
    for (const line of later) io.out(line);
    const next = [
      'run `readfirst prompt` and give the brief to your coding agent (or fill in titles, risks and rules by hand)',
      ...(args.agent ? [] : ['`readfirst setup` wires the agents this repository uses (Claude Code, Cursor, VS Code, Gemini CLI, Codex, OpenCode) to readfirst']),
      'Claude Code: `readfirst hook --install` gives it the read list before each edit (`--verify` also runs the checks before it finishes)',
      ...(args.ci ? [] : ['`readfirst init --ci` would add the GitHub Action that comments on PRs and keeps the map in step']),
    ];
    io.out(`Next:\n${next.map((n) => `- ${n}`).join('\n')}\n`);
    return 0;
  }
  if (cmd === 'prompt') {
    const map = loadMap(root, files);
    if (args.labels) {
      if (!/^[a-z]{2,3}(-[A-Za-z0-9]+)?$/u.test(args.labels)) throw new Error('--labels needs a language code, e.g. ko or en');
      io.out(labelsBrief(map, args.labels));
      return 0;
    }
    io.out(agentBrief(map));
    return 0;
  }
  if (cmd === 'view') {
    const map = loadMapLenient(root, files, io);
    const imports = importEdges(files, readText(root));
    keepLocal(root);
    const out = args.out ? (isAbsolute(args.out) ? args.out : join(process.cwd(), args.out)) : join(root, LOCAL_DIR, 'view.html');
    const labels = readLabels(root, io.err);
    if (!args.out) mustBeInside(root, `${LOCAL_DIR}/view.html`); // --out is where the person asked for it
    mkdirSync(join(out, '..'), { recursive: true });
    writeFileSync(out, viewHtmlCity(cityData(viewData({ map, files, imports, name: basename(root) }), imports, labels)));
    const langs = Object.keys(labels);
    io.out(`wrote ${relative(process.cwd(), out) || out}${langs.length ? ` with labels: ${langs.join(', ')}` : ''}. Open it in a browser (it loads three.js from a CDN).\n`);
    if (!langs.length) io.out('Tip: `readfirst prompt --labels ko` (or en) gives your agent a brief for a translation and plain notes, seen only on this machine.\n');
    return 0;
  }
  if (cmd === 'pending') {
    const p = pendingUpkeep(root);
    if (args.json) io.out(`${JSON.stringify({ pending: p, due: pendingDue(p) }, null, 2)}\n`);
    else io.out(p ? `${pendingLine(p)}.\n` : 'No map edits waiting on an upkeep branch (as of the last fetch).\n');
    return 0;
  }
  if (cmd === 'check') {
    // Placing new files next to their neighbours and dropping patterns for deleted files is what `fix` does; check
    // settles those the same way and passes. --strict fails on them too.
    const map = readMapFile(root);
    const settledMap = args.strict ? { problems: mapProblems(map, files), settled: [] } : settleMap(map, files);
    const { settled } = settledMap;
    // The map must also pass the readfirst the repository's CI runs, which may be older than this one.
    const read = readText(root);
    // Risks that name a file which does not show them (0.27.2): those about it first, and with --strict a problem; those
    // that only mention it after them. All are said.
    const unshown = unshownRisks(map, files);
    const line = (u) => `groups.${u.group}.risks[${u.index}] ${u.about ? 'is about' : 'mentions'} ${u.path}, but reading ${u.path} does not show it: add ${u.path} to its files (with the paths it should keep showing for), or write it where ${u.path} is`;
    const about = unshown.filter((u) => u.about).map(line);
    const mentions = unshown.filter((u) => !u.about).map(line);
    // Evidence lines outside what their item names (2026-11-10): the line judges the item against a change, so
    // one the code moved away from judges by the wrong code. Listed, failed with --strict; `fix` moves those git traces.
    const { drift, unanchored } = evidenceDrift(map, { files, read, history: evidenceHistory(root) });
    // A line still inside one declaration the item names, written for another (`inside`), is said as that.
    const driftLine = (d) => (d.inside ? `${d.where}: ${d.ref} is in \`${d.inside}\`, but the line it was written for moved with \`${d.movedWith}\` to ${d.path}:${d.now}, \`readfirst fix\` writes that` : `${d.where}: ${d.ref} is outside ${d.names.map((n, i) => `\`${n}\` (line ${d.lines[i]})`).join(', ')}${d.now ? `: it moved to ${d.path}:${d.now} with \`${d.movedWith}\`, \`readfirst fix\` writes that` : ': git does not show it moving there, so check it by hand (wrong from the start, or pointing elsewhere on purpose)'}`);
    const problems = [...settledMap.problems, ...pinProblems(map, pinnedReadfirst(new Map(pinFiles(files).map((f) => [f, read(f)])))), ...(args.strict ? [...about, ...drift.map(driftLine)] : [])];
    if (args.json) io.out(`${JSON.stringify({ ok: !problems.length, problems, settled, unshown, drift, unanchored }, null, 2)}\n`);
    else {
      if (problems.length) io.out(`${MAP_PATH} has ${problems.length} problem(s):\n- ${problems.join('\n- ')}\n`);
      else io.out(`${MAP_PATH} is good: ${files.length} files.\n`);
      if (settled.length) io.out(`settled without writing (\`readfirst fix\` writes it down):\n- ${settled.join('\n- ')}\n`);
      if (about.length && !args.strict) io.out(`risks about a file that does not show them (it gets nothing when it is read; --strict fails on them):\n- ${about.join('\n- ')}\n`);
      if (mentions.length) io.out(`risks that mention a file which does not show them (often a consequence; add the file to their files if whoever changes it should read them):\n- ${mentions.join('\n- ')}\n`);
      if (drift.length && !args.strict) io.out(`evidence lines outside what their risk or rule names (a change is judged by that line; --strict fails on them):\n- ${drift.map(driftLine).join('\n- ')}\n`);
      if (unanchored.length) io.out(`evidence lines in a code file where their risk or rule names nothing declared, so a move cannot be seen (name the function in backticks):\n- ${unanchored.map((u) => `${u.where}: ${u.ref}`).join('\n- ')}\n`);
    }
    return problems.length ? 1 : 0;
  }
  // setup and hook --install may add files (.claude/settings.json, AGENTS.md, .cursor/mcp.json) that an existing map
  // does not place yet, and then `check` fails on them. They do not write the map (only-init-and-fix-write): they say
  // how to place them (2026-11-08).
  const placeHint = () => {
    if (!existsSync(join(root, MAP_PATH))) return '';
    try {
      const missing = mapProblems(readMapFile(root), repoFiles(root)).length;
      return missing ? 'the map does not place every file yet (`npx readfirst check` lists them): run `npx readfirst fix`, or commit and let the Action\'s auto-fix do it.\n' : '';
    } catch { return ''; }
  };
  if (cmd === 'setup') {
    // --git: only the git hooks (opt-in); the agents are wired by setup without it. Without a map the hooks would fail
    // every commit, so it stops before writing them.
    if (args.git) {
      if (!existsSync(join(root, MAP_PATH))) throw new Error(`no ${MAP_PATH} here: the hooks would fail every commit; \`readfirst init\` writes a first map, then run setup --git again`);
      io.out(gitHooksReport(setupGitHooks(root, (...a) => git(root, ...a))));
      return 0;
    }
    io.out(setupReport(setup(root, args.for)) + placeHint());
    return 0;
  }
  if (cmd === 'hook') {
    let added;
    try { added = installHook(root, { verify: args.verify }); } catch (e) { throw new Error(`${e.message}; ${hookSnippet(args.verify)}`); }
    io.out((added === 'matcher'
      ? `added what the readfirst hook's matcher in .claude/settings.json did not cover of the tools it reads (${HOOK_TOOLS.join(', ')}): it now also sees files a Bash command writes, the \`readfirst read\` and \`find\` runs, and notebook cell edits; its command was left as it was.\n`
      : added
      ? `added the readfirst hook to .claude/settings.json: Claude Code now sees the read list before each edit${args.verify ? ', and cannot finish while a check for a file it edited fails (it gets one try to fix it)' : ''}.\n`
      : '.claude/settings.json already has the readfirst hook.\n') + placeHint());
    return 0;
  }
  if (cmd === 'fix') {
    // A map with the old vocabulary is rewritten as models and rules first (0.22.0).
    const migrated = migrateMap(readMapFile(root));
    const fixed = fixMap(migrated.map, files);
    const { map, problems } = fixed;
    const changes = [...migrated.changes, ...fixed.changes];
    // Evidence lines git shows moving with the code are written where they are now.
    for (const d of evidenceDrift(map, { files, read: readText(root), history: evidenceHistory(root) }).drift.filter((x) => x.now)) {
      const [, gid, i] = d.where.match(/^groups\.(.+)\.risks\[(\d+)\]$/u) ?? [];
      const item = gid !== undefined ? map.groups.find((g) => g.id === gid)?.risks?.[Number(i)] : map.rules?.find((r) => `rules.${r.id}` === d.where);
      const key = gid !== undefined ? 'text' : 'rule';
      if (!item || typeof item[key] !== 'string') continue;
      item[key] = moveEvidence(item[key], d.ref, d.path, d.now);
      changes.push(`${d.where}: ${d.ref} -> ${d.path}:${d.now} (\`${d.movedWith}\` moved)`);
    }
    // --dry-run: what fix would change, and nothing written (until 2026-11-14 it was taken and ignored: the map was written).
    if (changes.length && !args.dryRun) { mustBeInside(root, MAP_PATH); writeFileSync(join(root, MAP_PATH), `${JSON.stringify(map, null, 2)}\n`); }
    if (args.json) io.out(`${JSON.stringify({ ok: !problems.length, changes, problems, ...(args.dryRun ? { dryRun: true } : {}) }, null, 2)}\n`);
    else {
      io.out(changes.length ? `${args.dryRun ? 'would update' : 'updated'} ${MAP_PATH}:\n- ${changes.join('\n- ')}\n` : 'nothing to fix automatically.\n');
      io.out(problems.length ? `still to fix by hand:\n- ${problems.join('\n- ')}\n` : `${MAP_PATH} is good: ${files.length} files.\n`);
    }
    return problems.length ? 1 : 0;
  }
  if (cmd === 'find') {
    const query = rest.join(' ').trim();
    if (!query) throw new Error('say what you are about to write, e.g. `readfirst find payment retry`');
    const limit = Number(args.limit ?? 15);
    if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit needs a whole number of 1 or more');
    // The map adds its groups, rules and risks to the search; without one (or with a broken one) the code alone is searched.
    let map = null;
    try { const m = readMapFile(root); if (!mapProblems(m, files, { placement: false }).length) map = m; } catch { map = null; }
    const report = find({ query, files, imports: importEdges(files, readText(root)), read: readText(root), map, limit });
    io.out(args.json ? `${JSON.stringify(report, null, 2)}\n` : findText(report));
    return 0;
  }
  if (cmd === 'export') {
    if (!args.cursor) throw new Error('say what to export: `readfirst export --cursor`');
    const map = loadMapLenient(root, files, io);
    const dir = join(root, CURSOR_DIR);
    const existing = existsSync(dir) ? readdirSync(dir).map((f) => `${CURSOR_DIR}/${f}`) : [];
    const plan = cursorPlan(map, files, readText(root), existing);
    if (args.check) {
      const stale = [...plan.write, ...plan.remove];
      io.out(stale.length ? `${stale.length} Cursor rule file(s) no longer match ${MAP_PATH}: ${stale.join(', ')}. Run \`readfirst export --cursor\`.\n` : `Cursor rules match ${MAP_PATH} (${Object.keys(plan.want).length} file(s)).\n`);
      return stale.length ? 1 : 0;
    }
    mustBeInside(root, ...plan.write, ...plan.remove);
    if (plan.write.length) mkdirSync(dir, { recursive: true });
    for (const p of plan.write) writeFileSync(join(root, p), plan.want[p]);
    for (const p of plan.remove) unlinkSync(join(root, p));
    io.out(plan.write.length || plan.remove.length
      ? `${plan.write.length ? `wrote ${plan.write.join(', ')}` : ''}${plan.write.length && plan.remove.length ? '; ' : ''}${plan.remove.length ? `removed ${plan.remove.join(', ')}` : ''}.\nCommit them; \`readfirst export --cursor --check\` in CI keeps them in step with the map.\n`
      : `Cursor rules already match ${MAP_PATH} (${Object.keys(plan.want).length} file(s)).\n`);
    return 0;
  }
  if (cmd === 'scan') {
    const report = scan(files, readText(root));
    io.out(args.json ? `${JSON.stringify(report, null, 2)}\n` : scanTextReport(report));
    return 0;
  }
  if (cmd === 'audit') {
    // Without a map the audit still lists where the code broke most, from git history alone.
    const noMap = !existsSync(join(root, MAP_PATH));
    const broke = readScarLog(root);
    if (noMap) {
      const report = audit({ map: null, files, imports: [], commit, broke });
      io.out(args.json ? `${JSON.stringify(report, null, 2)}\n` : auditText(report));
      return 0;
    }
    const map = readMapFile(root);
    const broken = mapProblems(map, files, { placement: false });
    const { map: settled, problems } = broken.length ? { map, problems: broken } : settleMap(map, files);
    if (broken.length) {
      io.out(args.json ? `${JSON.stringify({ format: 'readfirst/audit@1', commit, files: files.length, problems: broken }, null, 2)}\n` : `${MAP_PATH} has problems; fix them first (\`readfirst check\`):\n- ${broken.join('\n- ')}\n`);
      return 1;
    }
    // Who last wrote each line of the map, and every commit since the oldest of those lines with the files it changed.
    let blame = [];
    let history = [];
    try {
      blame = parseBlame(git(root, 'blame', '--line-porcelain', '--', MAP_PATH));
      const heldTimes = Object.values(parseHeld(readText(root)(HELD_PATH))?.rules ?? {}).map((h) => Date.parse(h.date) / 1000 - 86400).filter(Number.isFinite);
      const oldest = Math.min(...blame.filter(Boolean).map((b) => b.time), ...heldTimes);
      if (Number.isFinite(oldest)) history = parseLog(git(root, 'log', '--no-merges', `--since=${new Date((oldest - 1) * 1000).toISOString()}`, '--format=%x01%H %ct', '--name-only', 'HEAD'));
    } catch { /* the map is not committed yet, or no history: nothing is stale */ }
    const report = audit({ map: settled, problems, files, imports: importEdges(files, readText(root)), read: readText(root), blame, history, commit, held: parseHeld(readText(root)(HELD_PATH)), broke });
    // The rules and risks of this map that most sessions answered not-this at the gate (plan 2.8), from the Stop hook's
    // lines on this machine (ACTED_LOG in the temp folder; read, never written): each is wider than what it is about.
    const ofMap = new Map([...(settled.rules ?? []).map((r) => [itemId('rule', r.id, r.rule), `rule ${r.id}: ${r.rule}`]), ...(settled.groups ?? []).flatMap((g) => (g.risks ?? []).map((r) => [itemId('risk', g.id, r.text), `risk in group ${g.id}: ${r.text}`]))]);
    report.wide = wideItems((actedSessions() ?? []).map((r) => r.items)).filter((w) => ofMap.has(w.id)).map((w) => ({ ...w, text: ofMap.get(w.id) }));
    io.out(args.json ? `${JSON.stringify(report, null, 2)}\n` : auditText(report));
    return 0;
  }
  if (cmd === 'read' || cmd === 'diff') {
    const map = loadMapLenient(root, files, io, { allowNone: true });
    // A path is taken as the shell gives it: an absolute path, or one from the current folder (`read math.js` inside
    // src/). It used to be read from the repository root only, so both came back "not a tracked file". With --root (the
    // MCP server, scripts) a relative path stays relative to the root, as before.
    const top = (() => { try { return realpathSync(root); } catch { return resolve(root); } })();
    const fromHere = (given) => {
      const p = given.replace(/\\/gu, '/');
      if (!isAbsolute(p) && args.root) return p;
      const rel = relative(top, physical(isAbsolute(p) ? p : resolve(process.cwd(), p))).replace(/\\/gu, '/');
      return rel && !rel.startsWith('../') && rel !== '..' && !isAbsolute(rel) ? rel : p;
    };
    let targets = rest.map(fromHere);
    // read looks at HEAD; diff at the commit where the branch left its base, so the branch's own "fix: ..." commits are not
    // counted as the file having broken before.
    let rev = 'HEAD';
    let changes = null;
    if (cmd === 'diff') {
      const changed = changedFiles(root, args.base);
      onBaseItself(changed, io);
      rev = changed.since;
      targets = changed.files;
      // What each file's change is, for judging risks and rules against it (src/trigger.mjs): the commits since the base
      // and what is not committed yet; a new file not added yet counts as changed all through.
      changes = parseGitDiff(git(root, 'diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', changed.since));
      for (const f of changed.files) if (!changes.has(f)) changes.set(f, { lines: new Set(), text: [], whole: true });
      if (!targets.length) {
        io.out(args.json ? `${JSON.stringify(emptyList(commit), null, 2)}\n` : `no files changed since ${changed.ref}.\n`);
        return 0;
      }
    }
    // No limit unless asked for: a cut list says how many it left out.
    const limit = args.limit === undefined ? Infinity : Number(args.limit);
    if (limit !== Infinity && (!Number.isInteger(limit) || limit < 1)) throw new Error('--limit needs a whole number of 1 or more');
    const broke = brokeBefore(root, targets, new Set(files), rev);
    const imports = edgesWith(files, targets, readText(root));
    const list = readList({ map, files, imports, targets, commit, limit, read: readText(root), held: parseHeld(readText(root)(HELD_PATH)), broke, before: map && asWritten.get(map) });
    if (changes) judge(list, { changes, read: readText(root), files, imports });
    // diff opens with the verdict (src/verdict.mjs) in --lang, else the one language of this clone's labels, else English.
    const verdict = changes ? { lang: diffLang(args.lang, () => Object.keys(readLabels(root, io.err))), where: 'diff' } : null;
    io.out(args.json ? `${JSON.stringify(list, null, 2)}\n` : `${toMarkdown(list, { verdict })}\n`);
    return 0;
  }
  if (cmd === 'verify') {
    const map = loadMapLenient(root, files, io);
    const changed = changedFiles(root, args.base);
    onBaseItself(changed, io);
    const list = changed.files.length
      ? readList({ map, files, imports: edgesWith(files, changed.files, readText(root)), targets: changed.files, commit, limit: 1, before: asWritten.get(map) })
      : emptyList(commit);
    const timeout = Number(args.timeout ?? 900);
    if (!(timeout > 0)) throw new Error('--timeout needs a number of seconds above 0');
    const result = verifyChecks(root, list.checks, { dryRun: args.dryRun, timeout, progress: args.json ? () => {} : io.out });
    const done = doneReport(map, list);
    const report = { format: 'readfirst/verify@1', commit, base: changed.ref, files: changed.files, ok: result.every((c) => c.status === 'pass' || c.status === 'listed') && !done.missing.length, checks: result, ...done };
    // --record: the rules whose checks all passed in this run, written to .readfirst/held.json at this commit.
    if (args.record && !args.dryRun && commit && changed.files.length) {
      const ids = heldInRun(map, changed.files, result);
      if (ids.length) {
        const dirty = git(root, 'status', '--porcelain', '--untracked-files=no').split('\n').some((l) => l.trim() && !l.endsWith(HELD_PATH));
        const next = recordHeld(parseHeld(readText(root)(HELD_PATH)), ids, { commit, date: new Date().toISOString().slice(0, 10), dirty, map });
        mustBeInside(root, HELD_PATH);
        writeFileSync(join(root, HELD_PATH), `${JSON.stringify(next, null, 2)}\n`);
      }
      report.recorded = ids;
    }
    if (args.json) io.out(`${JSON.stringify(report, null, 2)}\n`);
    else {
      io.out(verifyText(report, args.dryRun));
      if (report.recorded) io.out(report.recorded.length ? `recorded in ${HELD_PATH}: ${report.recorded.join(', ')} held at ${commit.slice(0, 7)}. Commit it so the team sees it.\n` : `nothing recorded: no rule had all of its checks pass in this run.\n`);
    }
    return report.ok ? 0 : 1;
  }
  throw new Error(`unknown command ${cmd}\n\n${HELP}`);
}
