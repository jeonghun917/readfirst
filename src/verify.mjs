// `readfirst verify`: the checks of a read list, run and reported.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';


// A check that fails because the dependencies are not installed reads as broken code (a fresh clone or a new worktree:
// ERR_MODULE_NOT_FOUND, "Cannot find package", ModuleNotFoundError; owner's plan B, 2026-11-09). What the output shows,
// said as what it looks like: a change that adds an import of a package not yet in the manifest fails the same way.
export function dependencyHint(root, output = '') {
  const pkg = output.match(/Cannot find package '([^']+)'/u)?.[1] ?? output.match(/Cannot find module '([^./][^']*)'/u)?.[1];
  const py = output.match(/ModuleNotFoundError: No module named '([^']+)'/u)?.[1];
  const file = output.match(/Cannot find module '([./][^']*)'/u)?.[1];
  const noModules = existsSync(join(root, 'package.json')) && !existsSync(join(root, 'node_modules'));
  if (pkg) return `the package ${pkg} is not installed${noModules ? ', and there is no node_modules here (a fresh clone or a new worktree?)' : ''}: install the dependencies (npm ci, or the project's own install step) and run it again; if this change added the import, add the package to package.json too`;
  if (py) return `the Python module ${py} is not installed here (no virtualenv active, or a fresh clone?): install the dependencies and run it again; if this change added the import, add it to the requirements too`;
  if (file) return `a file it imports is not there: ${file} (a wrong import path, or a build step that has not run)`;
  if (noModules && /ERR_MODULE_NOT_FOUND/u.test(output)) return 'there is no node_modules here (a fresh clone or a new worktree?): install the dependencies and run it again';
  return null;
}

// Runs each check with the shell in the repository root, one after another, and keeps the end of the output of the ones
// that fail. readfirst writes nothing itself; the commands are the map's own and may write, as they would by hand.
const OUTPUT_LINES = 30;
// The failing tests found above the last lines whose block (error, expected, actual, stack) is shown; the rest are
// shown by their line alone, and counted. A broken shared helper fails hundreds at once, about 50 lines each.
const FAILING_BLOCKS = 10;
export function verifyChecks(root, checks, { dryRun = false, timeout = 900, progress = () => {} } = {}) {
  const out = [];
  for (const c of checks) {
    const row = { run: c.run, why: c.why, for: c.for ?? [] };
    if (dryRun) { out.push({ ...row, status: 'listed' }); continue; }
    progress(`running ${c.run}\n`);
    const started = Date.now();
    const r = spawnSync(c.run, { cwd: root, shell: true, encoding: 'utf8', timeout: timeout * 1000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, CI: process.env.CI ?? '1' } });
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    const timedOut = r.error?.code === 'ETIMEDOUT';
    const status = timedOut ? 'timeout' : r.status === 0 ? 'pass' : 'fail';
    const all = status === 'pass' ? '' : `${r.stdout ?? ''}${r.stderr ?? ''}${r.error && !timedOut ? r.error.message : ''}`.trimEnd();
    const lines = all.split('\n');
    // The last OUTPUT_LINES lines of a failing check (readfirst watch on readfirst#139: it said only "last lines").
    // cut: a line before them says how many came before and that running the command itself shows them all.
    // A failing test is shown wherever it stands in the output: each TAP `not ok` line before the last lines, with the
    // block under it up to its `...` (the error, expected and actual). Until 2026-11-14 a test runner's summary filled
    // the last lines, and verify said a check failed without saying which test.
    // A block ends at the `...` as deep as its `---` (a `...` line in an error's text is deeper: review of #201, it cut
    // the message and the stack), or at the next test line no deeper than the `not ok`. What stands from the last lines
    // on is shown there, not twice. A todo or a skip is no failure: `# TODO` as TAP's directive, not `\# TODO` in a
    // test's name (node writes a # in a name as \#), which hid a failing test. Each failing test's line is shown; the
    // blocks of the first FAILING_BLOCKS of them.
    const from = Math.max(0, lines.length - OUTPUT_LINES);
    const failing = [];
    let failed = 0;
    for (let i = 0; i < from; i++) {
      const head = lines[i].match(/^(\s*)not ok \d+/u);
      if (!head || /(?<!\\)#\s*(?:TODO|SKIP)\b/u.test(lines[i])) continue;
      const deep = head[1].length;
      const open = (lines[i + 1] ?? '').match(/^(\s*)---\s*$/u);
      // end: the index past the block (past its `...`, or at the next test line).
      let end = i + 1;
      if (open) {
        let j = i + 2;
        while (j < lines.length && lines[j] !== `${open[1]}...` && !((lines[j].match(/^(\s*)(?:not )?ok \d+/u)?.[1].length ?? Infinity) <= deep)) j++;
        end = lines[j] === `${open[1]}...` ? j + 1 : j;
      }
      failed++;
      // cut: past FAILING_BLOCKS only the test's line; the line below says how many blocks are left out and where they are.
      failing.push(...lines.slice(i, failed > FAILING_BLOCKS ? i + 1 : Math.min(end, from)));
      i = Math.min(end, from) - 1;
    }
    const tests = failing.length ? ['(the failing tests, from the earlier lines:)', ...failing, ...(failed > FAILING_BLOCKS ? [`(the blocks under ${failed - FAILING_BLOCKS} of these ${failed} failing tests not shown; run \`${c.run}\` to see them)`] : [])] : [];
    const shown = lines.length > OUTPUT_LINES ? [...tests, `(${failing.length ? `${from - failing.length} of the ${from}` : from} earlier lines not shown; run \`${c.run}\` to see them all)`, ...lines.slice(from)] : lines;
    const tail = status === 'pass' ? undefined : shown.join('\n');
    const hint = status === 'fail' ? dependencyHint(root, all) : null;
    out.push({ ...row, status, code: r.status, seconds, ...(tail !== undefined ? { output: tail, tests: failingTests(all) } : {}), ...(hint ? { hint } : {}) });
  }
  return out;
}
// The failing tests a check's whole output names, sorted, for the failure's id (redId): TAP's `not ok` (not a todo or a
// skip), node's spec reporter, jest and vitest (✖ ✕ ×), pytest (FAILED a::b) and go (--- FAIL: Name), each without its
// time. None when the output names none (a build that fails, another runner): the id is then the command's exit alone.
const FAILING_TEST = [/^\s*not ok \d+\s*(?:-\s*)?(.+)$/u, /^\s*[✖✕×]\s+(.+)$/u, /^FAILED\s+(\S+)/u, /^\s*--- FAIL:\s+(\S+)/u];
function failingTests(text) {
  const names = new Set();
  for (const line of String(text).split('\n')) {
    if (/(?<!\\)#\s*(?:TODO|SKIP)\b/u.test(line)) continue;
    const m = FAILING_TEST.map((re) => line.match(re)).find(Boolean);
    const name = m?.[1].replace(/\s*\(?\d+(?:\.\d+)?\s*m?s\)?\s*$/u, '').trim();
    if (name && name !== 'failing tests:') names.add(name);
  }
  return [...names].sort();
}

export function verifyText(report, dryRun) {
  if (!report.files.length) return `no files changed since ${report.base}: nothing to verify.\n`;
  let s = '';
  if (!report.checks.length) s += `${report.files.length} changed file(s) since ${report.base}; the map lists no checks for them.\n`;
  else if (dryRun) s += `checks for ${report.files.length} changed file(s) since ${report.base}:\n${report.checks.map((c) => `- ${c.run}${c.why ? ` — ${c.why}` : ''}`).join('\n')}\n`;
  else {
    const mark = { pass: 'pass', fail: 'FAIL', timeout: 'TIMEOUT' };
    s += `\nverify: ${report.checks.length} check(s) for ${report.files.length} changed file(s) since ${report.base}\n`;
    for (const c of report.checks) s += `${mark[c.status]}  ${c.run}  (${c.seconds}s)\n`;
    for (const c of report.checks.filter((x) => x.status !== 'pass')) s += `\n--- ${c.run} (${c.status}${c.code != null ? `, exit ${c.code}` : ''}); last lines:\n${c.output}\n${c.hint ? `It looks like ${c.hint}.\n` : ''}`;
  }
  s += doneText(report);
  if (!dryRun) {
    const failed = report.checks.filter((c) => c.status !== 'pass').length;
    const left = report.missing.length;
    s += report.ok ? (report.checks.length || report.together.length ? '\nall checks passed.\n' : '') : `\n${[failed ? `${failed} check(s) failed` : null, left ? `${left} file(s) the map says change together were left out` : null].filter(Boolean).join('; ')}.\n`;
  }
  return s;
}

// The rest of what "done" means beyond the checks: files that change together, rules nothing checks, and other
// repositories that depend on what changed. Only the first fails verify; the others are said out loud.
export function doneReport(map, list) {
  const missing = list.together.filter((t) => !t.changed);
  const unverified = list.rules.filter((r) => !((map.rules ?? []).find((x) => x.id === r.id)?.checks ?? []).length).map((r) => r.id);
  return { together: list.together, missing, unverified, dependents: list.dependents };
}

function doneText(r) {
  let s = '';
  for (const t of r.missing) s += `\nNOT CHANGED TOGETHER: ${t.for.join(', ')} changed, but none of ${t.also.join(', ')} did — ${t.why}\n`;
  if (r.unverified.length) s += `\nno check covers rule(s) ${r.unverified.join(', ')}: nothing here shows they still hold. Give them a check in the map.\n`;
  for (const d of r.dependents) s += `\nother repository: ${d.repo}${d.paths.length ? ` (${d.paths.join(', ')})` : ''} depends on ${d.for.join(', ')} — ${d.why}. readfirst cannot see it from here: check it before you call this done.\n`;
  return s;
}
