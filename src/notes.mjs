// The notes of a read list as the hook shows them: one id per item, what state each is in, the brief form.
import { createHash } from 'node:crypto';
import { VERDICT_LANGS } from './verdict.mjs';


// The language of diff's verdict: --lang (a language code; one readfirst has no words for is said in the verdict), else
// the one language of this clone's personal labels (`prompt --labels ko`) that the verdict has words for, else English.
export function diffLang(asked, labelLangs) {
  if (asked !== undefined) {
    if (!/^[a-z]{2,3}(-[A-Za-z0-9]+)?$/u.test(String(asked))) throw new Error('--lang needs a language code, e.g. ko or en');
    return asked;
  }
  const known = [...new Set(labelLangs().map((l) => String(l).toLowerCase().split(/[-_]/u)[0]))].filter((l) => VERDICT_LANGS.includes(l) && l !== 'en');
  return known.length === 1 ? known[0] : 'en';
}

// The read list as factual lines for an agent's context, in the PR comment's order (src/verdict.mjs): what to do first
// (being replaced, change together, checks; a broken map, which blocks, is put before these by the caller), what
// readfirst could not see or fetch, other repositories, then what to know (rules, risks, where it broke, tests). Every
// line is given (0.27.1: no "N more"); with several files, a line for only some of them names them.
// The fixed id of a rule or risk, which an answer names: `rule:<id>` for a rule (its id is the map's), and
// `risk:<group>:<first 8 hex of the SHA-1 of its text>` for a risk (a risk has no id of its own; the same text in the
// same group is the same risk, and an edited text is a new one to answer).
export const itemId = (kind, key, text) => (kind === 'rule' ? `rule:${key}` : `risk:${key ?? 'none'}:${createHash('sha1').update(String(text)).digest('hex').slice(0, 8)}`);
// ids (the PreToolUse hook): each rule and risk also carries its fixed id (itemId) and what the change does to it, from
// judge's `trigger` on its row: touched (by the names or lines given), not touched, or not judged (it names nothing
// readfirst can find; there is no change to judge it against: a file a Bash command writes; or noteStates gave the
// reason in `unjudged`: judging failed, or the edit was too large to place).
export const itemState = (t) => (!t ? 'not judged: no edit to judge it against' : t.unjudged ? `not judged: ${t.unjudged}` : !t.triggered ? `not touched: ${t.why}` : t.about?.length ? `touched by ${t.by.join(', ')}` : 'not judged: it names nothing readfirst can find in the code');
// The rules and risks of a judged read list as the gate asks them: { id, need, by, state, text }. `need`: touched or
// not judged (only those are answered); `by`: the names it is touched by, none when it is not judged.
export function noteItems(list) {
  const out = new Map();
  const rows = [...(list.rules ?? []).map((r) => [itemId('rule', r.id, r.rule), r, `Rule ${r.id}: ${r.rule}`]), ...(list.risks ?? []).map((r) => [itemId('risk', r.group, r.text), r, `Risk: ${r.text}`])];
  for (const [id, row, text] of rows) {
    const t = row.trigger;
    const need = !(t && !t.unjudged && !t.triggered);
    // judge gives a name in backticks (`alpha`), a line as path:line and a file as its path; the answer names them bare.
    const by = t && !t.unjudged && t.triggered && t.about?.length ? t.by.map((s) => String(s).replace(/^`(.*)`$/su, '$1')) : [];
    const was = out.get(id);
    if (was) { was.need ||= need; was.by = [...new Set([...was.by, ...by])].sort(); continue; }
    out.set(id, { id, need, by: [...new Set(by)].sort(), state: itemState(t), text });
  }
  return [...out.values()];
}
export function brief(list, { ids = false } = {}) {
  const lines = [];
  const all = (list.targets ?? []).length;
  const forSome = (row) => (all > 1 && row.for && row.for.length < all ? ` [${row.for.join(', ')}]` : '');
  const tag = (id, row) => (ids ? ` [${id} · ${itemState(row.trigger)}]` : '');
  for (const d of list.deprecated ?? []) lines.push(`Being replaced: group ${d.group}${d.use ? `; use ${d.use} instead` : ''} (${d.why}). Do not add to it.${forSome(d)}`);
  for (const t of list.together ?? []) lines.push(`Change together: when this file changes, also change ${t.also.join(' or ')} (${t.why}). verify fails otherwise.${forSome(t)}`);
  for (const c of list.checks) lines.push(`Check to run after the change: ${c.run}${c.why ? ` (${c.why})` : ''}${forSome(c)}`);
  const known = [];
  for (const r of list.rules) known.push(`Rule ${r.id}${tag(itemId('rule', r.id, r.rule), r)}: ${r.rule}${r.why ? ` (why: ${r.why})` : ''}${forSome(r)}`);
  for (const r of list.risks) known.push(`Risk${tag(itemId('risk', r.group, r.text), r)}: ${r.text}${forSome(r)}`);
  for (const t of list.targets ?? []) {
    const b = t.brokeBefore;
    if (b && !b.notFetched) known.push(`Broke before: ${b.count} fix${b.count === 1 ? '' : 'es'} in ${t.path}, last ${b.last.date} ${b.last.sha} "${b.last.subject}"`);
    else if (b) lines.push(`Broke before: history not fetched for ${t.path} (shallow clone)`);
  }
  if (list.tests.length) known.push(`Tests that reach ${all > 1 ? 'these files' : 'this file'}: ${list.tests.map((t) => `${t.path}${forSome(t)}`).join(', ')}`);
  // What readfirst could not see is said only beside something it did say: alone it would be a note about nothing.
  if (lines.length || known.length || (list.dependents ?? []).length) for (const u of list.unseen ?? []) lines.push(`Not seen by readfirst: ${u.why}`);
  for (const d of list.dependents ?? []) lines.push(`Another repository depends on this: ${d.repo}${d.paths.length ? ` (${d.paths.join(', ')})` : ''} (${d.why}).${forSome(d)}`);
  return [...lines, ...known];
}

// The states the hook's notes give (brief with ids), from `judge`, run by `run`. A judge that throws leaves every item
// "not judged" with that reason, never "no edit" (there was one) and never without notes. `unplaced`: files whose edit
// textChange could not place in its budget; an item it did not find touched elsewhere is not judged, with that reason.
export function noteStates(list, run, unplaced = []) {
  const rows = [...(list.rules ?? []), ...(list.risks ?? [])];
  try { run(); } catch (e) {
    const why = `judging the edit failed (${String(e?.message ?? e).split('\n')[0]})`;
    for (const r of rows) r.trigger = { unjudged: why };
    return list;
  }
  if (unplaced.length) {
    const why = `the edit changes too much of ${unplaced.join(', ')} to place within the hook's budget`;
    for (const r of rows) if (!r.trigger || !r.trigger.triggered) r.trigger = { unjudged: why };
  }
  return list;
}
