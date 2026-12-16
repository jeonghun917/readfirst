// Which commands run a script or code, and what file that is: shells, interpreters, runners.
import { closeSync, openSync, readSync, statSync } from 'node:fs';


const CODE_WRITES = /\bopen\([^)]*,\s*['"][wax]|\.write_text\(|\.write_bytes\(|writeFileSync\(|writeFile\(|appendFileSync\(|\.writelines?\(|createWriteStream\(|File\.write|>>?\s*\$|\bdump\(/u;
const CODE_WRITES_ALL = new RegExp(CODE_WRITES.source, 'gu');
export const PATHISH =/(?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]{1,6}\b/gu;
export const RUNNER = /^(?:python3?|node|ruby|perl|bash|sh|zsh|deno|bun)$/u;
export const SHELLS = /^(?:bash|sh|zsh|dash|ksh)$/u;
// The largest script file whose text is read (runScript); a larger one is not known, never read in part. Reading and
// lexing src/cli.mjs (157 KB) took 20 ms, and a script of 1,040,066 bytes 198 ms (2026-11-14), of the hook's 15 s.
export const SCRIPT_BYTES = 1024 * 1024;
// The most bytes of script files one command's reading reads, each file counted once (runScript).
export const SCRIPTS_BUDGET = 4 * 1024 * 1024;
// The variable a `{}` of find -exec stands for while its command is read (findRun): a name no command sets.
export const FOUND = '__readfirst_found_file';
export const AWKS = /^(?:awk|gawk|mawk|nawk)$/u;
// The script file a shell runs, from its arguments (dq'd, without -c): the first word after its options and their
// values (-o/-O/+o/+O NAME, --rcfile/--init-file FILE), or after `--`. None when it reads its commands from stdin (-s,
// no file) or runs none (-n, --version, --help).
export function shellScript(args) {
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === '--') return args[i + 1];
    if (/^(?:[-+][oO]|--rcfile|--init-file)$/u.test(w)) { i++; continue; }
    if (/^--(?:version|help)$/u.test(w) || /^-[a-zA-Z]*[sn]/u.test(w)) return undefined;
    if (/^[-+]/u.test(w)) continue;
    return w;
  }
  return undefined;
}
// The script files python, node, ruby, perl, deno or bun runs, from its words after the name (dq'd): { scripts, rest },
// rest being the script's arguments, or null when it runs no file (code from -c / -e / -p, a module from python -m,
// stdin `-` or no file at all, --version, --help, node --check). Each runner's options are read letter by letter, as
// it reads them: a code letter (python -Bc, perl -ne) means no file; a letter that takes a value takes the rest of
// the word or, with none, the next word (ruby -rjson, python -W ignore), and perl's only the rest of the word (`-l`,
// `-i` alone take nothing); long options that take the next word are
// listed. `node --test` runs every file it is given (its operands, no arguments). deno runs a file after `run`; bun
// runs one after `run` or as its first word when it has a dot or a slash (`bun test`, `bun install` are its own).
const RUNNER_OPTIONS = {
  python: { code: 'cm', value: 'WXQ', long: /^--(?:help|version)$/u },
  ruby: { code: 'e', value: 'IrCEFTxK', long: /^--(?:help|version)$/u },
  perl: { code: 'eE', value: '', attached: 'IMmxil0', long: /^--(?:help|version)$/u },
  node: { code: 'epc', value: 'rC', long: /^--(?:require|import|loader|experimental-loader|conditions|test-reporter|test-reporter-destination|test-name-pattern|test-skip-pattern|inspect-port|title|env-file|watch-path|input-type|stack-size)$/u },
  deno: { code: '', value: 'cLr', long: /^--(?:config|import-map|lock|cert|location|seed|env-file|log-level|reload)$/u },
  bun: { code: 'e', value: 'rc', long: /^--(?:preload|cwd|env-file|config)$/u },
};
const NO_FILE = /^--(?:eval|print|check|version|help|interactive)$/u;
export function runnerScripts(cmd, args) {
  const kind = /^python/u.test(cmd) ? 'python' : cmd;
  const spec = RUNNER_OPTIONS[kind];
  if (!spec) return null;
  let i = 0;
  if (kind === 'deno') { if (args[0] !== 'run') return null; i = 1; }
  if (kind === 'bun' && args[0] === 'run') i = 1;
  let test = false;
  for (; i < args.length; i++) {
    const w = args[i];
    if (w === '--') { i++; break; }
    if (w === '-' || !w.startsWith('-')) break;
    if (w.startsWith('--')) {
      if (NO_FILE.test(w.split('=')[0]) || (kind === 'node' && /^--(?:help|version|v8-options)$/u.test(w))) return null;
      if (kind === 'node' && w === '--test') test = true;
      if (!w.includes('=') && spec.long.test(w)) i++;
      continue;
    }
    for (let j = 1; j < w.length; j++) {
      if (spec.code.includes(w[j])) return null;
      if (w[j] === 'h' || w[j] === 'V' || (kind === 'node' && w[j] === 'v')) return null;
      if (spec.attached?.includes(w[j])) break;
      if (spec.value.includes(w[j])) { if (j === w.length - 1) i++; break; }
    }
  }
  if (i >= args.length || args[i] === '-') return null;
  if (kind === 'bun' && args[0] !== 'run' && !/[./]/u.test(args[i])) return null;
  return test ? { scripts: args.slice(i).filter((w) => !w.startsWith('-')), rest: [], test } : { scripts: [args[i]], rest: args.slice(i + 1), test };
}
// Whether running the file as a command runs it as a script: it can be run (an execute bit) and it is no program. A
// file without #! runs too: the kernel refuses it (ENOEXEC) and bash reads it as a shell script (`./plain.sh` with no
// #! wrote, and readfirst said nothing: review of #213). A program starts with its format's magic bytes (ELF, Mach-O,
// PE) or holds a NUL in its first 512 bytes. A file that cannot be read, or has no execute bit, runs nothing: false.
const BINARY = [[0x7f, 0x45, 0x4c, 0x46], [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe], [0x4d, 0x5a]];
export function runsAsScript(file) {
  let fd = null;
  try {
    if (!(statSync(file).mode & 0o111)) return false;
    fd = openSync(file, 'r');
    const b = Buffer.alloc(512);
    const n = readSync(fd, b, 0, 512, 0);
    return !BINARY.some((m) => m.length <= n && m.every((x, i) => b[i] === x)) && !b.subarray(0, n).includes(0);
  } catch { return false; } finally { if (fd !== null) closeSync(fd); }
}
// The file a command reads on stdin from its words as written (`< f`, `<f`; not <<, <<<, <( or <&), or undefined.
export function stdinFile(ws) {
  for (let i = 0; i < ws.length; i++) {
    if (ws[i] === '<' || ws[i] === '0<') return ws[i + 1];
    const m = ws[i].match(/^0?<(?![<(&>])(.+)$/u);
    if (m) return m[1];
  }
  return undefined;
}
