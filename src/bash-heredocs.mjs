// Here-documents and redirections in a command's text.
import { arithEnd, OPERATOR } from './bash-text.mjs';

// The here-documents of some shell text, read as bash reads them: `text`, the text without their bodies, their end
// lines and the `<<TAG` that opens each; and `docs`, in order, { at, line, quote, tag, body }: `at` is where in `text`
// the here-document opens and `line` where that line starts (so `text.slice(0, at)` is the text before it, and
// `text.slice(line, at)` the part of its line before it), `quote` whether the tag was quoted (the body is then not
// expanded). Places, not copies: a copy of the text so far for each of 16,000 here-documents ran Node out of memory
// (review of 2026-11-14). A << opens one where the shell reads code (at the top, in $( ), ( ) or backticks, also
// inside "..." when in a $( ) there), never inside quotes, a comment or arithmetic ($(( )), (( )), $[ ]: a shift), and
// never as part of <<< (a here-string). Its body starts after the line that opens it and ends at a line that is exactly
// the tag (after leading tabs with <<-); with no such line it runs to the end, as bash reads it. Each walk of the
// segments reads the text without them (eachCommand), so text in a document is never a command.
// Until 2026-11-14 one regex found them: `$((1<<x))` took the lines up to one starting with x for a body, `<<< EOF` was
// a here-document, and a line only starting with the tag (`END of the doc`) ended one, so a cd after it was followed.
// It also joins the lines a backslash continues, in the same walk, as bash does: a backslash and a newline are taken
// out where the shell reads code, in "...", $( ) and backticks, and in the body of a here-document whose tag is not
// quoted; not inside '...', in a comment (it ends at the newline) or in the body under a quoted tag. `\\` and a newline
// is an escaped backslash and a line end. Until then every reader joined them first, with a regex over the whole text:
// `# note \` ran on into the next command, which was lost, a body under <<'E' lost its tag line after a line ending in
// \, and `\\` or a CR before the newline joined lines bash keeps apart (review of #202).
const joinRun = (t) => t.replace(/\\(\\|\n)/gu, (m, x) => (x === '\n' ? '' : m));
export function hereDocs(s) {
  // The text is kept as parts with its length and where its last line starts (lineAt), so nothing is copied per
  // here-document.
  const parts = [];
  let len = 0;
  let lineAt = 0;
  const put = (chunk) => { parts.push(chunk); const k = chunk.lastIndexOf('\n'); if (k >= 0) lineAt = len + k + 1; len += chunk.length; };
  const docs = [];
  let pending = [];
  const stack = []; // 'dq' inside "...", 'dsub' in $( ), 'sub' in ( ), 'bt' in backticks
  let wordStart = true;
  for (let i = 0; i < s.length;) {
    const c = s[i];
    const mode = stack.at(-1);
    if (c === '\\') { if (s[i + 1] === '\n') { i += 2; continue; } put(s.slice(i, i + 2)); i += 2; wordStart = false; continue; }
    // Arithmetic is copied whole: a << in it is a shift.
    if ((s.startsWith('$((', i) || s.startsWith('$[', i) || (mode !== 'dq' && s.startsWith('((', i))) && arithEnd(s, i) >= 0) {
      const e = arithEnd(s, i);
      put(joinRun(s.slice(i, e)));
      i = e;
      wordStart = false;
      continue;
    }
    if (mode === 'dq') {
      if (c === '"') stack.pop();
      else if (c === '`') stack.push('bt');
      else if (c === '$' && s[i + 1] === '(') { stack.push('dsub'); put('$('); i += 2; wordStart = true; continue; }
      put(c);
      i++;
      continue;
    }
    // A $( ) is part of the word it stands in ('dsub'): after its ) the word goes on, so a # there starts no comment
    // (`"$(echo z)"#'a` is one word; read as a comment, the ' in it opened no quote, and a here-document after
    // `$(true)#<<E` was not found, review of #203). After the ) of a ( ) subshell a word starts.
    if (c === '$' && s[i + 1] === '(') { stack.push('dsub'); put('$('); i += 2; wordStart = true; continue; }
    if (c === ')' && mode === 'dsub') { stack.pop(); put(c); i++; wordStart = false; continue; }
    if (c === "'") {
      const k = s.indexOf("'", i + 1);
      if (k >= 0) { put(s.slice(i, k + 1)); i = k + 1; wordStart = false; continue; }
    } else if (c === '"') stack.push('dq');
    else if (c === '`') { if (mode === 'bt') stack.pop(); else stack.push('bt'); } else if (c === '(') stack.push('sub');
    else if (c === ')' && mode === 'sub') stack.pop();
    else if (c === '#' && wordStart) {
      const k = s.indexOf('\n', i);
      const e = k < 0 ? s.length : k;
      put(s.slice(i, e));
      i = e;
      continue;
    } else if (s.startsWith('<<<', i)) { put('<<<'); i += 3; wordStart = true; continue; } else if (s.startsWith('<<', i)) {
      let j = i + 2;
      const dash = s[j] === '-';
      if (dash) j++;
      while (s[j] === ' ' || s[j] === '\t') j++;
      let k = j;
      while (k < s.length && !/[\s;&|<>()]/u.test(s[k])) {
        if (s[k] === '\\') k += 2;
        else if (s[k] === "'" || s[k] === '"') { const q = s.indexOf(s[k], k + 1); k = q < 0 ? s.length : q + 1; } else k++;
      }
      // A backslash and a newline in the tag are taken out too (`<<E\` + newline + `X` is the tag EX, not quoted).
      const word = joinRun(s.slice(j, k));
      if (word) {
        pending.push({ at: len, line: lineAt, quote: /['"\\]/u.test(word), tag: word.replace(/\\(.)/gu, '$1').replace(/['"]/gu, ''), dash });
        put(' ');
        i = k;
        wordStart = true;
        continue;
      }
    } else if (c === '\n' && pending.length) {
      put(c);
      let at = i + 1;
      for (const p of pending) {
        const lines = [];
        while (at < s.length) {
          const e = s.indexOf('\n', at);
          let piece = s.slice(at, e < 0 ? s.length : e);
          at = e < 0 ? s.length : e + 1;
          // Under a tag not quoted, a line ending in an odd count of backslashes goes on in the next, before the tag
          // is looked for (`a\` + newline + `E` is the line aE, as bash reads it); under a quoted tag it stays as it is.
          // Kept as pieces and joined once: one line of many continued ones is not copied for each.
          const pieces = [];
          const odd = (t) => { let n = 0; while (n < t.length && t[t.length - 1 - n] === '\\') n++; return n % 2 === 1; };
          while (!p.quote && at < s.length && odd(piece)) {
            pieces.push(piece.slice(0, -1));
            const f = s.indexOf('\n', at);
            piece = s.slice(at, f < 0 ? s.length : f);
            at = f < 0 ? s.length : f + 1;
          }
          pieces.push(piece);
          const line = pieces.join('');
          if ((p.dash ? line.replace(/^\t+/u, '') : line) === p.tag) break;
          lines.push(line);
        }
        docs.push({ at: p.at, line: p.line, quote: p.quote, tag: p.tag, body: lines.join('\n') });
      }
      pending = [];
      i = at;
      wordStart = true;
      continue;
    }
    put(c);
    wordStart = /[\s;&|()<>]/u.test(c);
    i++;
  }
  // A here-document opened on the last line has no body.
  for (const p of pending) docs.push({ at: p.at, line: p.line, quote: p.quote, tag: p.tag, body: '' });
  return { text: parts.join(''), docs };
}
export const REDIRECT = new RegExp(String.raw`^\d*(?:${OPERATOR})`, 'u');
export const OPERATOR_AT = new RegExp(OPERATOR, 'uy');
export function withoutRedirects(ws) {
  const out = [];
  for (let i = 0; i < ws.length; i++) {
    const m = ws[i].match(REDIRECT);
    if (!m) out.push(ws[i]);
    else if (ws[i].length === m[0].length) i++;
  }
  return out;
}
