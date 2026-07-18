// Output discipline for tool results.
//
// Claude Code silently truncates MCP tool responses around ~25k tokens on the
// client side — the agent never learns data was lost. So every text payload is
// capped SERVER-side, well under that, with an explicit signposted tail telling
// the model what was cut and how to get the rest. Signposted truncation is the
// only defense that keeps the agent's world-model correct.

/** Per-payload byte budget. Two capped payloads (stdout+stderr) stay well
 *  under the client-side ceiling. */
export const MAX_TEXT_BYTES = 50_000;

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: false });

export interface Capped {
  text: string;
  truncated: boolean;
  totalBytes: number;
  shownBytes: number;
}

/** Cap `text` to `max` bytes on a UTF-8 boundary. No marker is appended here —
 *  callers add a context-appropriate signpost (offset hint, "narrow the
 *  pattern", …) so the guidance matches the tool. */
export function capBytes(text: string, max = MAX_TEXT_BYTES): Capped {
  const bytes = enc.encode(text);
  if (bytes.length <= max) {
    return { text, truncated: false, totalBytes: bytes.length, shownBytes: bytes.length };
  }
  // Back off to a UTF-8 sequence start so we never emit a replacement char.
  let end = max;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return {
    text: dec.decode(bytes.subarray(0, end)),
    truncated: true,
    totalBytes: bytes.length,
    shownBytes: end,
  };
}

/** Cap a list, reporting how many entries were dropped. */
export function capList<T>(items: T[], max: number): { items: T[]; truncated: boolean; total: number } {
  if (items.length <= max) return { items, truncated: false, total: items.length };
  return { items: items.slice(0, max), truncated: true, total: items.length };
}

/** Byte-budget a list of WHOLE strings for structuredContent: take entire
 *  entries in order until either `maxCount` entries are taken or the total
 *  (newline-joined) byte size would exceed `maxBytes`. Never splits an entry —
 *  except a single first entry that alone blows the budget is byte-capped so we
 *  never return empty on one huge match AND never carry materially more than
 *  `maxBytes`. `capped` = something was dropped or trimmed. This is the
 *  structured-side twin of capBytes(items.join('\n')) so structuredContent can't
 *  smuggle past the text cap. */
export function capStrings(items: string[], maxCount: number, maxBytes = MAX_TEXT_BYTES):
  { items: string[]; capped: boolean } {
  const out: string[] = [];
  let bytes = 0;
  let capped = items.length > maxCount;
  const take = Math.min(items.length, maxCount);
  for (let i = 0; i < take; i++) {
    const joiner = out.length ? 1 : 0; // the '\n' that would join this entry
    const size = enc.encode(items[i]).length;
    if (bytes + joiner + size <= maxBytes) {
      bytes += joiner + size;
      out.push(items[i]);
      continue;
    }
    // Over budget. If nothing fit yet, include a byte-capped slice of this first
    // (over-large) entry so the agent still sees data without blowing the cap.
    if (out.length === 0) out.push(capBytes(items[i], maxBytes).text);
    capped = true;
    break;
  }
  return { items: out, capped };
}

/** Standard signpost for a capped stream (stdout/stderr/file content). */
export function truncationNote(c: Capped, hint: string): string {
  if (!c.truncated) return '';
  return `\n[truncated — showing ${c.shownBytes} of ${c.totalBytes} bytes; ${hint}]`;
}
