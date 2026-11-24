// Reads pasted .env text into key/value pairs, for the env-variable editors (New sandbox, template builder).
//
//   KEY=value            → { key: 'KEY', value: 'value' }
//   export KEY="a b"     → { key: 'KEY', value: 'a b' }      (export prefix and matching quotes dropped)
//   KEY='x' # note       → { key: 'KEY', value: 'x' }        (a comment after a quoted value is dropped)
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

export function parseDotenv(text: string): EnvPair[] | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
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
      if (q === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"');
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
