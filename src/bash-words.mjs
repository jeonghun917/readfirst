// One shell word: its value with what is known of the variables in it, quotes, wrappers, the paths git and diff name.
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { arithEnd, BODIES, closeOf, HOLE, PLACE, words } from './bash-text.mjs';

export function shellWord(word, vars = new Map()) {
  const s = String(word);
  const unknown = [];
  // text: what stands in the word; part: what is not known (for a variable set from something not known, that
  // something: `S=$(mktemp -d)` makes $S's part `$(mktemp -d)`); under: for a path mktemp makes, the folder it is made
  // in (a new name there, so nothing below it yet); values: for a loop over a literal list (`for r in a b`), the
  // values it takes, one per turn.
  const hole = (text, why, part = text, under, values) => { unknown.push({ text, part, why, ...(under !== undefined ? { under } : {}), ...(values ? { values } : {}) }); return `${HOLE}${text}${HOLE}`; };
  // The expansion that starts with the $ at i: [its text, the index past it]. quoted: inside "...", where $' and $" are
  // a plain $ (the `"` after it closes the quote: `"a$"` is a$; it was read as $"..." and the $ dropped, 2026-11-13).
  const dollar = (i, quoted = false) => {
    // $(( )) and $[ ] are arithmetic, worked out when it runs (arithEnd: where it ends).
    const end = s.startsWith('$((', i) || s.startsWith('$[', i) ? arithEnd(s, i) : -1;
    if (end >= 0 || s.startsWith('$[', i)) {
      const e = end < 0 ? s.length : end;
      return [hole(s.slice(i, e), 'it is arithmetic, worked out when it runs'), e];
    }
    if (s[i + 1] === '(') {
      const end = closeOf(s, i);
      const e = end < 0 ? s.length : end;
      // A $( ) the command around it holds stands as a placeholder (lift): mktemp is looked for in its body, and the
      // placeholder is put back only in what shellWrites returns (put back here, each level of `$(echo $(echo ...`
      // held all the levels below it: 3,000 of them ran out of memory, 2026-11-14).
      const inner = s.slice(i + 2, e - 1);
      const placed = inner.startsWith(PLACE) && /^\d+$/u.test(inner.slice(PLACE.length)) ? BODIES.get(Number(inner.slice(PLACE.length))) : undefined;
      const under = end < 0 ? undefined : mktempUnder(placed?.text ?? inner, vars);
      // One that never closes is shown with … for the rest.
      const part = end < 0 ? `${s.slice(i, e).trimEnd()} …)` : s.slice(i, e);
      return [hole(s.slice(i, e), under === undefined ? 'it is the output of a command, known only when it runs' : 'a new name mktemp makes when it runs', part, under ?? undefined), e];
    }
    // $'...' (escapes worked out by the shell) is not read here; $"..." is "..." translated, read as "...".
    if (!quoted && s[i + 1] === "'") { let k = i + 2; while (k < s.length && s[k] !== "'") k += s[k] === '\\' ? 2 : 1; const e = Math.min(k + 1, s.length); return [hole(s.slice(i, e), "a $'...' string is not worked out here"), e]; }
    if (!quoted && s[i + 1] === '"') return ['', i + 1];
    // $1 to $9: a function's arguments while its body is read at a call (eachCommand sets them); otherwise the script's.
    const pm = s.slice(i).match(/^\$(?:\{([1-9])\}|([1-9]))/u);
    if (pm && vars.has(pm[1] ?? pm[2])) {
      const v = vars.get(pm[1] ?? pm[2]);
      if (v.value != null) return [v.value, i + pm[0].length];
      return [hole(pm[0], v.why, v.part ?? pm[0]), i + pm[0].length];
    }
    const m = s.slice(i).match(/^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/u);
    if (m) {
      const name = m[1] ?? m[2];
      const v = vars.get(name);
      if (v && v.value != null) return [v.value, i + m[0].length];
      return [hole(m[0], v ? v.why : `${name} is not set by the command`, v?.part ?? m[0], v?.under, v?.values), i + m[0].length];
    }
    if (s[i + 1] === '{') { const k = s.indexOf('}', i); const e = k < 0 ? s.length : k + 1; return [hole(s.slice(i, e), 'a ${ } with an operator is not worked out here'), e]; }
    if (/[0-9@*#?$!-]/u.test(s[i + 1] ?? '')) return [hole(s.slice(i, i + 2), 'it is set by whoever runs the command'), i + 2];
    return ['$', i + 1];
  };
  const tick = (i) => { const k = s.indexOf('`', i + 1); const e = k < 0 ? s.length : k + 1; return [hole(s.slice(i, e), 'it is the output of a command, known only when it runs', k < 0 ? `${s.slice(i, e).trimEnd()} …\`` : s.slice(i, e)), e]; };
  let text = '';
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === "'") {
      const k = s.indexOf("'", i + 1);
      if (k < 0) { text += c; i++; continue; } // a quote that never closes is a plain character
      text += s.slice(i + 1, k);
      i = k + 1;
    } else if (c === '"') {
      const end = closeOf(s, i);
      if (end < 0) { text += c; i++; continue; }
      // Inside "...", a backslash escapes only $ ` " \ and a newline; $ and ` still expand.
      for (let j = i + 1; j < end - 1;) {
        if (s[j] === '\\' && /[$`"\\\n]/u.test(s[j + 1] ?? '')) { text += s[j + 1]; j += 2; } else if (s[j] === '$') { const [t, n] = dollar(j, true); text += t; j = n; } else if (s[j] === '`') { const [t, n] = tick(j); text += t; j = n; } else { text += s[j]; j++; }
      }
      i = end;
    } else if (c === '\\') { text += s[i + 1] ?? ''; i += 2; } else if (c === '$') { const [t, n] = dollar(i); text += t; i = n; } else if (c === '`') { const [t, n] = tick(i); text += t; i = n; } else { text += c; i++; }
  }
  return { text, unknown };
}
// The text of a word with no variables known: for command names and options.
export const unquote = (w) => shellWord(w).text;

// The folder `mktemp` makes its new file or folder in, for the text of a $( ) that runs it, or undefined when the $( )
// runs something else; null when that folder is not known either. -p DIR and --tmpdir=DIR: DIR; -t, a bare --tmpdir,
// or no template: $TMPDIR, else the system's temporary folder; a template with a / in it: its folder; a template
// without one: where the command is ('.').
function mktempUnder(inner, vars) {
  const ws = words(inner.trim());
  // A command named by an expansion is not mktemp here (unquote leaves it not known): it is not expanded to find out,
  // which read each level of `"$("$(...` again from inside the one before and ran out of stack (2026-11-14).
  if (/[$`]/u.test(ws[0] ?? '') || unquote(ws[0] ?? '').split('/').pop() !== 'mktemp') return undefined;
  const value = (w) => { const r = shellWord(w, vars); return r.unknown.length ? null : r.text; };
  const tmp = () => vars.get('TMPDIR')?.value || tmpdir();
  let dir;
  let template;
  for (let k = 1; k < ws.length; k++) {
    const w = ws[k];
    if (w === '--tmpdir') dir = tmp();
    else if (w.startsWith('--tmpdir=')) dir = value(w.slice(9));
    else if (/^-[a-zA-Z]*p$/u.test(w)) dir = value(ws[++k] ?? '');
    else if (/^-[a-zA-Z]*t[a-zA-Z]*$/u.test(w)) dir ??= tmp();
    else if (!w.startsWith('-')) template = value(w);
  }
  if (dir !== undefined) return dir;
  if (template === undefined) return tmp();
  if (template === null) return null;
  return template.includes('/') ? dirname(template) : '.';
}

// Words that only set up the command after them: `FOO=1 sed -i ...`, `sudo tee f`, `env -i X=1 cp a b`,
// `timeout 10 sed -i ...`, `nohup cp ...`. The command is the first word past them; each wrapper's options that take a
// value are listed so the value is not read as the command (2026-11-09: every one of these hid its write).
const WRAPPERS = new Map([
  ['sudo', /^(?:-[ugpCDhRrT]|--(?:user|group|prompt|chdir|close-from|host|role|type))$/u],
  ['env', /^(?:-[uCS]|--(?:unset|chdir|split-string))$/u],
  ['nice', /^(?:-n|--adjustment)$/u],
  ['timeout', /^(?:-[sk]|--(?:signal|kill-after))$/u],
  ['ionice', /^-[cnp]$/u],
  ['exec', /^-a$/u],
  ['time', null], ['nohup', null], ['command', null], ['stdbuf', null], ['chronic', null],
]);
// A subshell or group opens with `(` or `{`: `(cd d && ...)` runs cd. The words that open a loop's or an if's body
// (`do`, `then`, `else`, ...) come before the command too: `for f in x; do sed -i ... f; done` runs sed (its write
// was not seen until 2026-11-13).
export const KEYWORDS = /^(?:do|then|else|elif|if|while|until|!)$/u;
// A ( or { after such a word opens a subshell or group too: `do (cd h && ...)` runs cd (it ran nothing known until
// 2026-11-13, so ../s.txt after it was named from the folder before the cd). A (( opens arithmetic, not two
// subshells, and stays on its word, so every walk sees the command it is (`((n++))` made n not known only in
// shellWrites, and stateAt and bashReads kept n's old value, until 2026-11-13).
// A word that was only ( or { is dropped and the next is read the same way: `( (cd d; ...) )` and `{ (cd d; ...); }`
// left `(cd` as the command name, so the cd was not followed (2026-11-14).
export function opening(ws) {
  let out = ws;
  for (;;) {
    if (!out.length) return out;
    const first = out[0].startsWith('((') ? out[0] : out[0].replace(/^[({]+/u, '');
    if (!first) { out = out.slice(1); continue; }
    out = [first, ...out.slice(1)];
    if (!KEYWORDS.test(out[0])) return out;
    out = out.slice(1);
  }
}
// The files a unified diff changes, made, or removes, from its `--- ` and `+++ ` lines (the new name; the old one when
// the new is /dev/null, as for a removal), each with its first `strip` folders taken off as patch -pN and git apply
// -pN take them (git's default is 1: `b/src/x.js` is src/x.js). A name with fewer folders than that stays out, as
// patch skips it. Its own reader: trigger.mjs's parsePatch reads one file's hunks, not the names.
export function diffPaths(text, strip) {
  const out = new Set();
  let old = null;
  for (const line of String(text).split('\n')) {
    // A git diff that only renames or copies a file, or changes a binary one, has no ---/+++ lines: its
    // `diff --git a/x b/y` header names both (a rename-only patch was missed, review of #225). The names in it are
    // taken as git takes them, with strip folders off.
    const g = line.match(/^diff --git ("[^"]*"|\S+) ("[^"]*"|\S+)\s*$/u);
    if (g) {
      for (const n of [g[1], g[2]]) { const parts = n.replace(/^"|"$/gu, '').split('/'); if (parts.length > strip) out.add(parts.slice(strip).join('/')); }
      continue;
    }
    const m = line.match(/^(---|\+\+\+) ("[^"]*"|[^\t\n]+?)(?:\t.*)?\s*$/u);
    if (!m) continue;
    const name = m[2].replace(/^"|"$/gu, '');
    if (m[1] === '---') { old = name; continue; }
    const path = name === '/dev/null' ? old : name;
    old = null;
    if (!path || path === '/dev/null') continue;
    const parts = path.split('/').filter((p, k) => p !== '' || k === 0);
    if (parts.length <= strip) continue;
    out.add(parts.slice(strip).join('/'));
  }
  return [...out];
}
export function unwrap(ws) {
  let i = 0;
  for (;;) {
    while (i < ws.length && /^[A-Za-z_]\w*=/u.test(ws[i])) i++;
    const name = unquote(ws[i] ?? '').split('/').pop();
    if (!WRAPPERS.has(name)) return ws.slice(i);
    const value = WRAPPERS.get(name);
    i++;
    while (i < ws.length && ws[i].startsWith('-') && ws[i] !== '--') { if (value?.test(ws[i])) i++; i++; }
    if (ws[i] === '--') i++;
    if (name === 'timeout' && i < ws.length) i++; // the duration
  }
}

// The working-tree files `git checkout` / `git restore` overwrite. After `--` every word is a path. `restore` takes
// paths only; `checkout` without `--` takes a branch, tag or commit too, so there a word counts only when it is a file
// here (`git checkout release-0.26` or `-B name.x` read as a write, 2026-11-09). `restore --staged` without
// --worktree changes only the index.
const GIT_VALUE = /^(?:-[bBs]|--orphan|--source|--conflict|--pathspec-from-file)$/u;
export function gitPaths(args, exists) {
  const [sub, ...rest] = args;
  const flag = (long, short) => rest.some((w) => w === long || (/^-[a-zA-Z]+$/u.test(w) && w.includes(short)));
  if (sub === 'restore' && flag('--staged', 'S') && !flag('--worktree', 'W')) return [];
  const dd = rest.indexOf('--');
  if (dd >= 0) return rest.slice(dd + 1);
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    if (GIT_VALUE.test(rest[i])) { i++; continue; }
    if (rest[i].startsWith('-')) continue;
    if (sub === 'restore' || exists(rest[i])) out.push(rest[i]);
  }
  return out;
}
