// Reads pasted .env text into key/value pairs, for every key/value editor (New sandbox, templates, apps).
//
//   KEY=value            → { key: 'KEY', value: 'value' }
//   export KEY="a b"     → { key: 'KEY', value: 'a b' }      (export prefix and matching quotes dropped)
//   KEY='x' # note       → { key: 'KEY', value: 'x' }        (a comment after a quoted value is dropped)
//   KEY="a\nb"           → a line break; \" is a quote and \\ a backslash, in double quotes only
//   A=1 B=2              → two pairs (one line, every word KEY=value)
//   # comment / blank    → skipped
//
// A line without `=` makes the whole paste "not .env" (null), so pasting a plain value into a field still pastes.
// Values keep everything after the first `=`, so `URL=a=b` stays `a=b`. Later duplicates win, like a shell would.

export type EnvPair = { key: string; value: string };

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** Index of the first closing quote that is not escaped (`\"` inside double quotes), or -1. */
function closingQuote(value: string, q: string): number {
  for (let i = 1; i < value.length; i++) {
    if (q === '"' && value[i] === '\\') { i++; continue; }
    if (value[i] === q) return i;
  }
  return -1;
}

/** `A=1 B=2` on one line: split into lines only when every space-separated word is itself KEY=value (what a shell
 *  does with that line too). A word without `=` keeps the line whole, so `NOTE=hello world` stays one pair. */
const PAIR_WORD = /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*=\S*$/;
function spreadLine(line: string): string[] {
  const t = line.trim();
  if (!t || t.startsWith('#') || /["']/.test(t)) return [line];
  const words = t.split(/\s+/);
  return words.length > 1 && words.every((w) => PAIR_WORD.test(w)) ? words : [line];
}

export function parseDotenv(text: string): EnvPair[] | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').flatMap(spreadLine);
  const out = new Map<string, string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice(7).trimStart() : line;
    const eq = body.indexOf('=');
    if (eq <= 0) return null;
    const key = body.slice(0, eq).trim();
    if (!KEY_RE.test(key)) return null;
    let value = body.slice(eq + 1).trim();
    const q = value[0];
    const close = q === '"' || q === "'" ? closingQuote(value, q) : -1;
    if ((q === '"' || q === "'") && close < 0) return null;   // an unterminated quote: not .env, paste as text
    if (close > 0) {
      // Only whitespace or a comment may follow the closing quote; anything else is not .env.
      const after = value.slice(close + 1).trim();
      if (after && !after.startsWith('#')) return null;
      value = value.slice(1, close);
      // In one pass: the backslash of "C:\\new" is one that is written, and its n is a letter.
      if (q === '"') value = value.replace(/\\([\\n"])/g, (_, c) => (c === 'n' ? '\n' : c));
    } else {
      // An unquoted value ends at an inline comment (" #").
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trimEnd();
    }
    out.delete(key);
    out.set(key, value);
  }
  return out.size ? [...out].map(([key, value]) => ({ key, value })) : null;
}

/**
 * Merges pasted pairs into the editor rows: a key that already exists is updated in place, the first new pair fills
 * the row being edited when it is empty, the rest go after it. Always leaves one empty row at the end to keep typing.
 */
export function mergeEnvPairs(rows: EnvPair[], at: number, pasted: EnvPair[]): { rows: EnvPair[]; added: number; updated: number } {
  const next = rows.map(r => ({ ...r }));
  let added = 0, updated = 0;
  const fresh: EnvPair[] = [];
  for (const p of pasted) {
    // Every row with that key takes the pasted value: submission keeps the last duplicate, so updating only the
    // first one would leave the old value active.
    const hits = next.filter(r => r.key.trim() === p.key);
    if (hits.length) { for (const r of hits) r.value = p.value; updated++; } else fresh.push(p);
  }
  if (fresh.length) {
    const target = next[at];
    const targetEmpty = target && !target.key.trim() && !target.value;
    next.splice(targetEmpty ? at : at + 1, targetEmpty ? 1 : 0, ...fresh);
    added = fresh.length;
  }
  const cleaned = next.filter((r, i) => r.key.trim() || r.value || i === next.length - 1);
  if (!cleaned.length || cleaned[cleaned.length - 1].key.trim() || cleaned[cleaned.length - 1].value) cleaned.push({ key: '', value: '' });
  return { rows: cleaned, added, updated };
}

/**
 * The text a key/value field should spread into rows, or null to let it paste or type as usual. Into a key field any
 * KEY=value text counts; into a value field only several pairs (lines, or `A=1 B=2`), so one value that happens to
 * contain `=` (a URL, a base64 token) stays as written.
 */
export function envPairsFrom(text: string, field: 'key' | 'value'): EnvPair[] | null {
  if (!text || !text.includes('=')) return null;
  const pairs = parseDotenv(text);
  if (!pairs) return null;
  return field === 'key' || pairs.length > 1 ? pairs : null;
}

/**
 * A key field whose text is KEY=value (typed, then Enter or leaving the field): the pairs it holds, else null.
 * Shares envPairsFrom's rules, so typing and pasting agree.
 */
export const envPairsInKey = (key: string): EnvPair[] | null => envPairsFrom(key, 'key');
