// The one place that takes credentials out of text a build or an app printed,
// before it is kept or shown: the secret values it is given, and whatever
// credential a URL carries.
//
// The text and the secrets are both a tenant's, and this runs on the control
// plane's own thread, so its cost must not depend on what is in them. Every
// step is linear in the text and in the secrets. The one factor on top is the
// number of different needle lengths, which PIECE caps.
//
// What it does not find: a secret printed in another encoding (base64, JSON
// escapes, percent-encoding); a piece shorter than PART_MIN that a cut left; and
// a value of 1 to 3 characters with a letter or a digit right next to it, so the
// secret `abc` stays visible in `prefixabc`.

/** A secret shorter than this goes only where no letter or digit touches it: "1" is not cut out of "v18". */
const ANYWHERE_MIN = 4;
/** A part of a secret (a line of it, or what a cut left) shorter than this is not looked for: "}" is no secret. */
const PART_MIN = 6;
export const MARK = '[REDACTED]';
/** A longer secret is looked for in pieces of this length, so part of one is found too. */
const PIECE = 64;

/** Whether a query or fragment parameter's name says it carries a credential. */
const isCredentialParam = (name: string): boolean =>
  /token|secret|passw|passphrase|pwd|auth(?!or(?!iz))|credential|signature|(api|access)[_-]?key|bearer|session|^(pass|pat|jwt|sig|key)$|[_-](key|sig|pat)$/i.test(name);
const decoded = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };

/** What to look for: each secret, less the space around it, and each line of one, as a log is cut between lines. */
type Needles = {
  bare: Set<string>;
  /** Secrets too short to be found anywhere without the space around them, and long enough with it: how much of each end is space. */
  padded: Map<string, { before: number; after: number }>;
};
function needlesOf(secrets: Iterable<string>): Needles {
  const out = new Set<string>(), padded: Needles['padded'] = new Map();
  for (const s of secrets) {
    const bare = s.trim();
    if (!bare) continue; // nothing but space: there is nothing to see
    out.add(bare);
    if (bare.length < ANYWHERE_MIN && s.length >= ANYWHERE_MIN) {
      const before = Math.min(s.indexOf(bare), ANYWHERE_MIN), whole = s.slice(s.indexOf(bare) - before).slice(0, PIECE);
      padded.set(whole, { before, after: whole.length - before - bare.length });
    }
    for (const line of bare.split(/[\r\n]+/)) if (line.trim().length >= PART_MIN) out.add(line.trim());
  }
  return { bare: out, padded };
}

const standsAlone = (text: string, from: number, to: number): boolean =>
  !/[\p{L}\p{N}]/u.test(`${text[from - 1] ?? ''}${text[to] ?? ''}`);

/** For each of the first `n` characters of `b`: how long an end of what comes up to it is a beginning of `b`. */
function borders(b: string, n: number): Int32Array {
  const back = new Int32Array(Math.max(n, 0));
  for (let i = 1, k = 0; i < n; i++) {
    while (k && b[k] !== b[i]) k = back[k - 1]!;
    if (b[k] === b[i]) k++;
    back[i] = k;
  }
  return back;
}
/** Length of the longest end of `a` that is a beginning of `b`, short of all of `b`. */
export function overlap(a: string, b: string): number {
  const n = Math.min(a.length, b.length - 1), back = borders(b, n);
  let k = 0;
  for (let i = a.length - n; i < a.length; i++) {
    while (k && b[k] !== a[i]) k = back[k - 1]!;
    if (b[k] === a[i]) k++;
  }
  return k;
}
/** Whether `text` is a part of `whole` (or all of it). */
function isPartOf(text: string, whole: string): boolean {
  if (!text || text.length > whole.length) return false;
  const back = borders(text, text.length);
  for (let i = 0, k = 0; i < whole.length; i++) {
    while (k && text[k] !== whole[i]) k = back[k - 1]!;
    if (text[k] === whole[i] && ++k === text.length) return true;
  }
  return false;
}

/** Picked per process, so a text cannot be made to collide with a needle it does not hold. */
const BASE = (Math.random() * 2 ** 32) | 1;

/** The needles, a long one as the pieces that cover it. */
function piecesOf(needles: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const s of needles) {
    for (let i = 0; i + PIECE < s.length; i += PIECE) out.add(s.slice(i, i + PIECE));
    out.add(s.slice(-PIECE));
  }
  return out;
}

/**
 * Mark every occurrence of the pieces, overlapping ones too: one rolling hash per
 * length. Of a text that grows, a short one at its very end is not marked, as
 * what comes next decides whether it stands alone; the first such place is
 * returned (else the text's length). Of a padded one, only the secret is marked.
 */
function markPieces(text: string, pieces: Set<string>, padded: Needles['padded'], hit: Uint8Array, growing: boolean): number {
  let open = text.length;
  const byLength = new Map<number, Set<string>>();
  for (const s of [...pieces, ...padded.keys()]) {
    if (s.length > text.length) continue;
    const same = byLength.get(s.length);
    if (same) same.add(s); else byLength.set(s.length, new Set([s]));
  }
  const seen = new Uint8Array(1 << 16);
  for (const [len, same] of [...byLength].sort((a, b) => b[0] - a[0])) {
    seen.fill(0);
    for (const s of same) {
      let h = 0;
      for (let i = 0; i < len; i++) h = (Math.imul(h, BASE) + s.charCodeAt(i)) | 0;
      seen[(h ^ (h >>> 16)) & 0xffff] = 1;
    }
    let first = 1;
    for (let i = 1; i < len; i++) first = Math.imul(first, BASE);
    // `run`: how many characters up to and including i are already marked. A
    // window inside a marked run is not compared again.
    for (let i = 0, h = 0, run = 0; i < text.length; i++) {
      if (i >= len) h = (h - Math.imul(text.charCodeAt(i - len), first)) | 0;
      h = (Math.imul(h, BASE) + text.charCodeAt(i)) | 0;
      run = hit[i] ? run + 1 : 0;
      if (i + 1 < len || run >= len || !seen[(h ^ (h >>> 16)) & 0xffff]) continue;
      const found = text.slice(i + 1 - len, i + 1), pad = padded.get(found);
      if (!same.has(found)) continue;
      if (pad) { hit.fill(1, i + 1 - len + pad.before, i + 1 - pad.after); continue; }
      if (len < ANYWHERE_MIN) {
        if (!standsAlone(text, i + 1 - len, i + 1)) continue;
        if (growing && i + 1 === text.length) { open = Math.min(open, i + 1 - len); continue; }
      }
      hit.fill(1, i + 1 - len, i + 1);
      run = len;
    }
  }
  return open;
}

/**
 * Mark the credentials of every URL: `user:password@`, for http(s) `token@` as
 * well (ssh://git@ is no secret), and credential parameters of a query or a
 * fragment. Each scan ends where the next can begin, so together they are one.
 * An http(s) URL may have more slashes before its host, as a URL parser allows.
 */
function markUrls(text: string, hit: Uint8Array): void {
  const end = /[\s/?#"<>`]/g;
  for (let at = text.indexOf('://'); at >= 0; at = text.indexOf('://', at + 3)) {
    const http = /https?$/i.test(text.slice(Math.max(0, at - 5), at));
    let from = at + 3;
    if (http) while (text[from] === '/' || text[from] === '\\') from++;
    end.lastIndex = from;
    const stop = end.exec(text)?.index ?? text.length;
    const user = text.slice(from, stop);
    const to = user.lastIndexOf('@');
    if (to > 0 && (http || user.lastIndexOf(':', to) >= 0)) hit.fill(1, from, from + to);
  }
  for (const m of text.matchAll(/[?&#;]([\w.%[\]-]{1,100})=([^\s&#;"'<>`]+)/g)) {
    if (isCredentialParam(decoded(m[1]!))) hit.fill(1, m.index + m[0].length - m[2]!.length, m.index + m[0].length);
  }
}

/**
 * A build's error as its host words it: `what failed — a line of the output…`,
 * where that line can have been cut at either end (build_failure_detail.go).
 * What a cut left of a secret is looked for there as well.
 */
export function redactError(said: string, secrets: string[]): string {
  const text = redact(said, secrets);
  const from = text.indexOf('— ') < 0 ? 0 : text.indexOf('— ') + 2, to = Math.max(from, text.lastIndexOf('…'));
  return [text.slice(0, from), text.slice(from, to), text.slice(to)].map((part) => redact(part, secrets)).join('');
}

/**
 * `text` with every credential in it replaced by [REDACTED]. The text may have
 * been cut anywhere, so the end of a secret it opens with, the start of one it
 * closes with, or a part of one that is all there is, goes too.
 *
 * `growing`: more of the same text is to come. The contract, for whoever
 * follows a stream (log.ts newLogText):
 *   - the answer is only the part that is settled. It ends at a space, and
 *     before anything that more text could still turn into a credential, so it
 *     can be shorter than expected, or empty. When in doubt it is shorter;
 *   - for the same `secrets`, the answer for a text is how the answer for any
 *     longer one begins. Keep it, and what is new is what comes after it;
 *   - that holds only while the text begins at the same place and `secrets`
 *     stays the same. A caller whose text slides has to line the two up itself,
 *     and one that adds a secret half way gets a different beginning;
 *   - call it once without `growing` when the text is complete, or its settled
 *     part is all that is ever seen.
 * For the secret `tok-1234`:
 *   redact('key=tok-12', s, true)               -> ''
 *   redact('key=tok-1234 ok\nne', s, true)      -> 'key=[REDACTED] ok\n'
 *   redact('key=tok-1234 ok\nnext', s)          -> 'key=[REDACTED] ok\nnext'
 */
export function redact(text: string, secrets: Iterable<string>, growing = false): string {
  const marked = mark(text, secrets, growing);
  return marked.slice(0, marked.settled);
}

/** A text whose credentials are found, and not yet taken out. */
export type Marked = {
  /** How much of the text can be told already: all of it, or of a `growing` one what its answer covers. */
  settled: number;
  /** The text between two places, with [REDACTED] for what it holds of each credential. */
  slice(from: number, to: number): string;
};
/**
 * The same search, for a caller that wants the answer in parts. A search costs
 * much the same for a line as for a long text, and a credential can go over
 * several lines: so mark the whole text once, then cut it. Of a credential that
 * is cut, each part is [REDACTED].
 */
export function mark(text: string, secrets: Iterable<string>, growing = false): Marked {
  const hit = new Uint8Array(text.length);
  const marked = (settled: number): Marked => ({ settled, slice: (from, to) => masked(text, hit, from, to) });
  if (!text) return marked(0);
  const { bare: needles, padded } = needlesOf(secrets), pieces = piecesOf(needles);
  let stop = markPieces(text, pieces, padded, hit, growing);
  markUrls(text, hit);
  // A URL's credential has no space in it: a finished word is a finished URL.
  if (growing) while (stop > 0 && !/\s/.test(text[stop - 1]!)) stop--;
  for (const s of needles) {
    if (isPartOf(text, s)) {
      // All there is may be the inside of a secret; more of it will tell.
      if (growing) return marked(0);
      if (text.length >= PART_MIN) { hit.fill(1); return marked(text.length); }
    }
    const head = overlap(s, text), tail = overlap(text, s);
    if (head >= PART_MIN) hit.fill(1, 0, head);
    if (growing) stop = Math.min(stop, text.length - tail);
    else if (tail >= PART_MIN) hit.fill(1, text.length - tail);
  }
  if (growing) for (const p of [...pieces, ...padded.keys()]) stop = Math.min(stop, text.length - overlap(text, p));
  // A mark that is there already stays one, whatever is looked for in it.
  for (let i = text.indexOf(MARK); i >= 0; i = text.indexOf(MARK, i + MARK.length)) hit.fill(0, i, i + MARK.length);
  return marked(stop);
}

/** `text` between two places, a run of what `hit` marks in it as one MARK. It looks at nothing outside of them, so all the lines of a text cost what the text does. */
function masked(text: string, hit: Uint8Array, from: number, to: number): string {
  const here = hit.subarray(from, to);
  let out = '';
  for (let i = 0; i < here.length;) {
    const end = here.indexOf(here[i] ? 0 : 1, i), next = end < 0 ? here.length : end;
    out += here[i] ? MARK : text.slice(from + i, from + next);
    i = next;
  }
  return out;
}
