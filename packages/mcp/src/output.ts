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

/** Snap [offset, offset+limit) to UTF-8 sequence boundaries (mirrors capBytes'
 *  continuation-byte convention: a byte is a continuation iff (b & 0xc0) === 0x80).
 *  Forward-lossless: `end` always lands on a sequence start (unless it hits the
 *  end of the buffer), so paging with next_offset=end never splits a character
 *  and never drops bytes. `start` skips a split character's trailing bytes so a
 *  read that begins mid-character resumes cleanly at the next whole char. The
 *  ONLY case a partial sequence can survive is end===total — a file that itself
 *  ends mid-sequence, where there is no further byte to snap to. */
export function utf8Window(bytes: Uint8Array, offset: number, limit: number):
  { start: number; end: number; startAdjusted: boolean } {
  const total = bytes.length;
  let start = Math.min(Math.max(offset, 0), total);
  const s0 = start;
  while (start < total && (bytes[start] & 0xc0) === 0x80) start++;         // skip a split char's tail (≤3 steps)
  let end = Math.min(start + limit, total);
  while (end > start && end < total && (bytes[end] & 0xc0) === 0x80) end--; // never cut mid-character
  // A limit smaller than the character at `start` would leave nothing, and a
  // pager following next_offset=end would ask for the same window forever:
  // take that one whole character instead (at most 3 bytes over the limit).
  if (end === start && start < total && limit > 0) {
    end = start + 1;
    while (end < total && (bytes[end] & 0xc0) === 0x80) end++;
  }
  return { start, end, startAdjusted: start !== s0 };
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
