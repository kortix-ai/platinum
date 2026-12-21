// The one place that takes credentials out of text a build or an app printed,
// before it is kept or shown: the secret values it is given, and whatever
// credential a URL carries.
//
// The text and the secrets are both a tenant's, and this runs on the control
// plane's own thread, so its cost must not depend on what is in them. Every
// step is linear in the text and in the secrets. The one factor on top is the
// number of different needle lengths, which PIECE caps.

/** A secret shorter than this goes only where it stands as a whole token: "1" is not cut out of "v18". */
const ANYWHERE_MIN = 4;
/** A part of a secret (a line of it, or what a cut left) shorter than this is not looked for: "}" is no secret. */
const PART_MIN = 6;
const MARK = '[REDACTED]';
/** A longer secret is looked for in pieces of this length, so part of one is found too. */
const PIECE = 64;

/** Whether a query or fragment parameter's name says it carries a credential. */
const isCredentialParam = (name: string): boolean =>
  /token|secret|passw|passphrase|pwd|auth(?!or(?!iz))|credential|signature|(api|access)[_-]?key|bearer|session|^(pass|pat|jwt|sig|key)$|[_-](key|sig|pat)$/i.test(name);
const decoded = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };

/** What to look for: each secret, less the space around it, and each line of one, as a log is cut between lines. */
function needlesOf(secrets: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const s of secrets) {
    const bare = s.trim();
    if (!bare) continue; // nothing but space: there is nothing to see
    out.add(bare);
    for (const line of bare.split(/[\r\n]+/)) if (line.trim().length >= PART_MIN) out.add(line.trim());
  }
  return out;
}

const kind = (c: string | undefined): string => !c || /\s/.test(c) ? 'space' : /[\p{L}\p{N}_]/u.test(c) ? 'word' : 'mark';
/** Whether text[from, to) is a token of its own, not part of a longer word or run of marks. */
const isToken = (text: string, from: number, to: number): boolean =>
  kind(text[from - 1]) !== kind(text[from]) && kind(text[to]) !== kind(text[to - 1]);

/** Length of the longest end of `a` that is a beginning of `b`, short of all of `b`. */
function overlap(a: string, b: string): number {
  const n = Math.min(a.length, b.length - 1);
  const back = new Int32Array(Math.max(n, 0));
  for (let i = 1, k = 0; i < n; i++) {
    while (k && b[k] !== b[i]) k = back[k - 1]!;
    if (b[k] === b[i]) k++;
    back[i] = k;
  }
  let k = 0;
  for (let i = a.length - n; i < a.length; i++) {
    while (k && b[k] !== a[i]) k = back[k - 1]!;
    if (b[k] === a[i]) k++;
  }
  return k;
}

/** Picked per process, so a text cannot be made to collide with a needle it does not hold. */
const BASE = (Math.random() * 2 ** 32) | 1;

/** Mark every occurrence of the needles, overlapping ones too: one rolling hash per needle length. */
function markNeedles(text: string, needles: Set<string>, hit: Uint8Array): void {
  const byLength = new Map<number, Set<string>>();
  const add = (s: string) => {
    if (s.length > text.length) return;
    const same = byLength.get(s.length);
    if (same) same.add(s); else byLength.set(s.length, new Set([s]));
  };
  for (const s of needles) {
    for (let i = 0; i + PIECE < s.length; i += PIECE) add(s.slice(i, i + PIECE));
    add(s.slice(-PIECE));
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
      if (!same.has(text.slice(i + 1 - len, i + 1)) || (len < ANYWHERE_MIN && !isToken(text, i + 1 - len, i + 1))) continue;
      hit.fill(1, i + 1 - len, i + 1);
      run = len;
    }
  }
}

/**
 * Mark the credentials of every URL: `user:password@`, for http(s) `token@` as
 * well (ssh://git@ is no secret), and credential parameters of a query or a
 * fragment. Each scan ends where the next can begin, so together they are one.
 */
function markUrls(text: string, hit: Uint8Array): void {
  const end = /[\s/?#"<>`]/g;
  for (let at = text.indexOf('://'); at >= 0; at = text.indexOf('://', at + 3)) {
    const from = at + 3;
    end.lastIndex = from;
    const stop = end.exec(text)?.index ?? text.length;
    const user = text.slice(from, stop);
    const to = user.lastIndexOf('@');
    if (to > 0 && (user.lastIndexOf(':', to) >= 0 || /https?$/i.test(text.slice(Math.max(0, at - 5), at)))) hit.fill(1, from, from + to);
  }
  for (const m of text.matchAll(/[?&#;]([\w.%[\]-]{1,100})=([^\s&#;"'<>`]+)/g)) {
    if (isCredentialParam(decoded(m[1]!))) hit.fill(1, m.index + m[0].length - m[2]!.length, m.index + m[0].length);
  }
}

/**
 * `text` with every credential in it replaced by [REDACTED]. The text may have
 * been cut anywhere, so the end of a secret it opens with, or the start of one
 * it closes with, goes too.
 *
 * `growing`: more of the same text is to come, and the answer stops before
 * anything it could still turn into a credential. What was answered for a text
 * is then how the answer for a longer one begins.
 */
export function redact(text: string, secrets: Iterable<string>, growing = false): string {
  if (!text) return '';
  const hit = new Uint8Array(text.length);
  const needles = needlesOf(secrets);
  markNeedles(text, needles, hit);
  markUrls(text, hit);
  let stop = text.length;
  // A URL's credential has no space in it: a finished word is a finished URL.
  if (growing) while (stop > 0 && !/\s/.test(text[stop - 1]!)) stop--;
  for (const s of needles) {
    const head = overlap(s, text), tail = overlap(text, s);
    if (head >= PART_MIN) hit.fill(1, 0, head);
    if (growing) stop = Math.min(stop, text.length - tail);
    else if (tail >= PART_MIN) hit.fill(1, text.length - tail);
  }
  while (stop > 0 && stop < text.length && hit[stop - 1] && hit[stop]) stop--;
  let out = '';
  for (let i = 0; i < stop;) {
    const marked = hit[i];
    let to = hit.indexOf(marked ? 0 : 1, i);
    if (to < 0 || to > stop) to = stop;
    out += marked ? MARK : text.slice(i, to);
    i = to;
  }
  return out;
}

/**
 * A repository URL as it may be kept and shown: no credentials, query or
 * fragment. A clone address has no use for the last two (the ref lookup and the
 * clone append to it), and a parameter's name does not have to say that it is a
 * credential. Not parsed: one that does not parse is cut the same way.
 */
export function plainRepoUrl(repo: string): string {
  // A URL parser drops tabs and line breaks, takes `\` for `/`, and skips extra slashes before the host.
  const bare = repo.replace(/[\t\r\n]/g, '').replace(/[?#].*$/s, '').replace(/^([a-z][a-z0-9+.-]*:)[/\\]*[^/\\]*@/i, '$1//');
  return redact(bare, []);
}
