// A command's options and operands: which take a value, which name a folder, an in-place suffix.
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { HOLE } from './bash-text.mjs';


// How each command reads its options. next: letters whose value is the rest of the cluster or the next word; attached:
// letters whose value is the rest of the cluster only; digits: letters whose value is the digits after them (perl -l,
// -0: `-lne` is -l, -n, -e); inPlace: -i (with any suffix after it) and --in-place edit in
// place; long: long options with a value (--name=v or --name v) by the letter they stand for.
export const OPTIONS = {
  // names: every long option the tool has (GNU sed 4.9, coreutils 9.4, from --help), so that a unique prefix of one is
  // read as it (`sed --in`, `sort --out=o`, `cp --t d`: GNU getopt_long takes any unique prefix), and one that starts
  // more than one is `ambiguous` (the tool refuses the command). takes: the ones that need a value readfirst does not
  // keep, so that value is not read as a file. A spec without names (perl, rsync, awk: not measured here) reads whole
  // long names only.
  sed: { next: 'efl', inPlace: true, long: { expression: 'e', file: 'f', 'line-length': 'l' }, names: ['debug', 'expression', 'file', 'follow-symlinks', 'help', 'in-place', 'line-length', 'null-data', 'posix', 'quiet', 'regexp-extended', 'sandbox', 'separate', 'silent', 'unbuffered', 'version'] },
  perl: { next: 'eE', attached: 'MmIxCdD', digits: 'l0', inPlace: true, long: {} },
  tee: { next: '', long: {}, names: ['append', 'help', 'ignore-interrupts', 'output-error', 'version'] },
  truncate: { next: 'sr', long: { size: 's', reference: 'r' }, names: ['help', 'io-blocks', 'no-create', 'reference', 'size', 'version'] },
  cp: { next: 'tS', long: { 'target-directory': 't', suffix: 'S' }, takes: ['no-preserve', 'sparse'], names: ['archive', 'attributes-only', 'backup', 'context', 'copy-contents', 'debug', 'dereference', 'force', 'help', 'interactive', 'link', 'no-clobber', 'no-dereference', 'no-preserve', 'no-target-directory', 'one-file-system', 'parents', 'preserve', 'recursive', 'reflink', 'remove-destination', 'sparse', 'strip-trailing-slashes', 'suffix', 'symbolic-link', 'target-directory', 'update', 'verbose', 'version'] },
  mv: { next: 'tS', long: { 'target-directory': 't', suffix: 'S' }, names: ['backup', 'context', 'debug', 'force', 'help', 'interactive', 'no-clobber', 'no-copy', 'no-target-directory', 'strip-trailing-slashes', 'suffix', 'target-directory', 'update', 'verbose', 'version'] },
  install: { next: 'tSmog', long: { 'target-directory': 't', suffix: 'S', mode: 'm', owner: 'o', group: 'g' }, takes: ['strip-program'], names: ['backup', 'compare', 'context', 'debug', 'directory', 'group', 'help', 'mode', 'no-target-directory', 'owner', 'preserve-context', 'preserve-timestamps', 'strip', 'strip-program', 'suffix', 'target-directory', 'verbose', 'version'] },
  rsync: { next: 'eTf', long: { rsh: 'e', 'temp-dir': 'T', filter: 'f', exclude: 'x', include: 'x' } },
  touch: { next: 'rdt', long: { reference: 'r', date: 'd' }, takes: ['time'], names: ['date', 'help', 'no-create', 'no-dereference', 'reference', 'time', 'version'] },
  rm: { next: '', long: {}, names: ['dir', 'force', 'help', 'interactive', 'no-preserve-root', 'one-file-system', 'preserve-root', 'recursive', 'verbose', 'version'] },
  unlink: { next: '', long: {}, names: ['help', 'version'] },
  sort: { next: 'oSTkt', long: { output: 'o', 'buffer-size': 'S', 'temporary-directory': 'T', key: 'k', 'field-separator': 't', parallel: 'p', 'files0-from': 'F' }, takes: ['batch-size', 'compress-program', 'random-source', 'sort'], names: ['batch-size', 'buffer-size', 'check', 'compress-program', 'debug', 'dictionary-order', 'field-separator', 'files0-from', 'general-numeric-sort', 'help', 'human-numeric-sort', 'ignore-case', 'ignore-leading-blanks', 'ignore-nonprinting', 'key', 'merge', 'month-sort', 'numeric-sort', 'output', 'parallel', 'random-sort', 'random-source', 'reverse', 'sort', 'stable', 'temporary-directory', 'unique', 'version', 'version-sort', 'zero-terminated'] },
  awk: { next: 'fEvFWil', long: { file: 'f', exec: 'E', assign: 'v', 'field-separator': 'F', include: 'i', load: 'l' } },
  // GNU patch 2.7.6: every option that takes a value (`--directory sub` named sub as the file it patches until
  // 2026-11-15); the long-only ones are put under letters patch does not use. names: from `patch --help` and, for the
  // two it does not list (--debug, --follow-symlinks), getopt's own list when a prefix is ambiguous (`patch --d`:
  // '--directory' '--debug' '--dry-run'); the ones that require a value are exactly those in long.
  patch: { next: 'BDdFgioprVYzx', long: { prefix: 'B', ifdef: 'D', directory: 'd', fuzz: 'F', get: 'g', input: 'i', output: 'o', strip: 'p', 'reject-file': 'r', 'version-control': 'V', 'basename-prefix': 'Y', suffix: 'z', debug: 'x', 'quoting-style': 'Q', 'reject-format': 'R', 'read-only': 'O' }, names: ['backup', 'backup-if-mismatch', 'basename-prefix', 'batch', 'binary', 'context', 'debug', 'directory', 'dry-run', 'ed', 'follow-symlinks', 'force', 'forward', 'fuzz', 'get', 'help', 'ifdef', 'ignore-whitespace', 'input', 'merge', 'no-backup-if-mismatch', 'normal', 'output', 'posix', 'prefix', 'quiet', 'quoting-style', 'read-only', 'reject-file', 'reject-format', 'remove-empty-files', 'reverse', 'set-time', 'set-utc', 'silent', 'strip', 'suffix', 'unified', 'verbose', 'version', 'version-control'] },
};
// The long option a word `--name` or `--name=value` stands for. A unique prefix of one of the tool's long names is that
// option, as GNU getopt_long reads it; one that starts several is refused by the tool: null (options() gives it as
// `ambiguous`, and what its value would be is not known). A spec without names reads the name as written.
function longName(word, spec) {
  const eq = word.indexOf('=');
  const given = word.slice(2, eq < 0 ? undefined : eq);
  const fits = spec.names && !spec.names.includes(given) ? spec.names.filter((n) => n.startsWith(given)) : [given];
  return fits.length > 1 ? null : fits[0] ?? given;
}
// { files: the words that are not options or option values, values: letter -> [values], inPlace, script: -e/-E/-f given,
// ambiguous: the long options written as a prefix of more than one of spec.names, given: the long options given, by the
// name each stands for (`--dry` is dry-run) }
export function options(args, spec) {
  const files = [];
  const values = {};
  const put = (k, v) => { (values[k] ??= []).push(v ?? ''); };
  const ambiguous = [];
  const named = [];
  let inPlace = false;
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (ended || a === '-' || !a.startsWith('-')) { if (a !== '') files.push(a); continue; } // '': BSD sed's `-i ''`
    if (a === '--') { ended = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = longName(a, spec);
      if (name === null) { ambiguous.push(a); continue; }
      named.push(name);
      if (spec.inPlace && name === 'in-place') inPlace = true;
      else if (spec.long[name]) put(spec.long[name], eq < 0 ? args[++i] : a.slice(eq + 1));
      else if (spec.takes?.includes(name) && eq < 0) i++;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if (spec.inPlace && c === 'i') { inPlace = true; break; } // the rest is the backup suffix
      if (spec.next.includes(c)) { put(c, a.slice(j + 1) || args[++i]); break; }
      if (spec.attached?.includes(c)) { put(c, a.slice(j + 1)); break; }
      if (spec.digits?.includes(c)) { const d = a.slice(j + 1).match(/^[0-7]*/u)[0]; put(c, d); j += d.length; }
    }
  }
  return { files, values, inPlace, script: Boolean(values.e || values.E || values.f), ambiguous, given: named };
}

// The folder a command works in after each of its change-folder options, in order (patch -d, git -C), dq'd: each
// moves on from the one before, an absolute one from /, and one that begins with a part known only when it runs
// (`-d $X`) may be absolute too, so from there on the folder starts with that part and is under nothing known; what
// follows is put after it as written, never joined (join's `..` would take the part away). Review of #236: `-d sub -d
// $X` was placed under sub/.
// A part not known inside a value is never joined through either: `sub/$X/..` keeps its `..` after $X (join made it
// sub, a sure folder, though $X may be empty).
export function foldDirs(dirs, start = '.') {
  return dirs.reduce((at, d) => {
    if (d.startsWith(HOLE) || isAbsolute(d)) return d;
    if (at.includes(HOLE)) return `${at}/${d}`;
    const cut = d.indexOf(HOLE);
    // join keeps the head's last /: `sub/` then $X stays sub/$X, `zz-` then $X stays zz-$X.
    return cut < 0 ? join(at, d) : `${join(at, d.slice(0, cut))}${d.slice(cut)}`;
  }, start);
}
// A file name options() gives that starts with a - is one after `--` (`rm -- -a.txt`), or an option's value
// (`sort -o -out.txt`): add() leaves out words that start with -, so it is given as ./-a.txt (they were missed until
// 2026-11-15). A lone - is stdin or stdout, as before.
export const operand = (w) => (w.length > 1 && w.startsWith('-') ? `./${w}` : w);
// The backup suffix of sed -i / perl -i (`-i.bak`, `-pi.orig`, `--in-place=.bak`; '' when none is kept), read by
// options() with i as a letter whose value is the rest of its word. A suffix with a * (the file's name goes there) or a
// / is not read here: null.
export function inPlaceSuffix(args, spec) {
  const end = args.indexOf('--');
  const before = end < 0 ? args : args.slice(0, end);
  // Read by longName, as options() reads it: `--in=.bak` is --in-place=.bak where the spec lists sed's names.
  const long = before.findLast((w) => w.startsWith('--') && w.includes('=') && longName(w, spec) === 'in-place')?.replace(/^[^=]*=/u, '');
  const suffix = long ?? options(before, { ...spec, inPlace: false, attached: `${spec.attached ?? ''}i` }).values.i?.at(-1) ?? '';
  return /[*/]/u.test(suffix) ? null : suffix;
}
// cp, mv and install keep a file they replace as NAME~ with -b, --backup or -S / --suffix (which GNU cp 9.4 takes for
// -b too), or NAME plus the -S suffix. --backup=numbered or t name NAME.~N~, whose N is not known here: { numbered }.
// none or off keep nothing: null. existing (the default) is taken for simple, which it is while no numbered backup is
// there.
// Whether a flag that takes no value is given before `--`: its letter in a cluster read as options() reads one (a
// value-taking letter before it ends the cluster: `-tb` gives t the value b), or its long name or a unique prefix of it
// (longName). `cp -bf`, `--no-target` (--no-target-directory), `install -d`.
export function flagGiven(args, spec, letter, long) {
  const end = args.indexOf('--');
  const before = end < 0 ? args : args.slice(0, end);
  // A letter with no value, read as a digits letter, is recorded; no digits follow these flags in these commands.
  if (letter && options(before, { ...spec, digits: letter }).values[letter]) return true;
  return Boolean(long) && before.some((w) => w.startsWith('--') && w !== '--' && longName(w, spec) === long);
}
export function backupSuffix(args, spec) {
  const end = args.indexOf('--');
  const before = end < 0 ? args : args.slice(0, end);
  const o = options(before, spec);
  // --backup or a unique prefix of it (`--back=t`), by longName as options() reads it; its value after an =.
  const word = before.findLast((w) => w.startsWith('--') && w !== '--' && longName(w, spec) === 'backup');
  const control = word === undefined ? undefined : word.includes('=') ? word.replace(/^[^=]*=/u, '') : '';
  if (control === undefined && !flagGiven(before, spec, 'b') && !o.values.S) return null;
  if (/^(?:none|off)$/u.test(control ?? '')) return null;
  if (/^(?:numbered|t)$/u.test(control ?? '')) return { numbered: true };
  return { suffix: o.values.S?.at(-1) || '~' };
}

// An absolute folder written as a prefix: one / at its end, so the root is `/` (`${resolve(...)}/` made it `//`, and
// the hook kept no repository it knew under it: none starts with `//`; 2026-11-15).
export const asFolder = (abs) => (abs.endsWith('/') ? abs : `${abs}/`);
// The folder a known start of a path stands for (text: what is known before the first part not known; base: the folder
// the command is in, null when not known): `/tmp/x/` and `/tmp/x/a` (part of a name) are under /tmp/x/, a relative
// start is under base (null when base is not known), an empty one under nothing known (''). The folders before the
// last / are resolved, `..` and `.` taken out, and what follows it is the start of a name, never a folder:
// `/a/b/../$X` is under /a/ (it was `/a/b/../`, under which no repository's path starts, so the hook left out those
// the command makes), `/r/..$X` under /r/, and `../$X` from /r under / (it was `//`; 2026-11-15).
export function knownFolder(text, base) {
  if (!text) return '';
  if (!isAbsolute(text) && base == null) return null;
  return asFolder(resolve(isAbsolute(text) ? '/' : base, text.slice(0, text.lastIndexOf('/') + 1)));
}
// A `..` after a part not known climbs from the folder known before it, as that part may be empty: `sub/$X/../f` may be
// ./f. ups: how many; '' (nothing known) stays ''; the root stays /.
export function climb(folder, ups) {
  let above = folder;
  for (let k = 0; k < ups && above; k++) { const t = above.replace(/\/+$/u, ''); above = t && dirname(t) !== '/' ? `${dirname(t)}/` : '/'; }
  return above;
}
export const upsAfter = (q) => q.slice(q.indexOf(HOLE)).split('/').filter((s) => s === '..').length;
