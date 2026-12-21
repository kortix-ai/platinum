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

const standsAlone = (text: string, from: number, to: number): boolean =>
  !/[\p{L}\p{N}]/u.test(`${text[from - 1] ?? ''}${text[to] ?? ''}`);

/** Length of the longest end of `a` that is a beginning of `b`, short of all of `b`. */
export function overlap(a: string, b: string): number {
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
      if (!same.has(text.slice(i + 1 - len, i + 1)) || (len < ANYWHERE_MIN && !standsAlone(text, i + 1 - len, i + 1))) continue;
      hit.fill(1, i + 1 - len, i + 1);
      run = len;
    }
  }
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
 * `text` with every credential in it replaced by [REDACTED]. The text may have
 * been cut anywhere, so the end of a secret it opens with, or the start of one
 * it closes with, goes too.
 *
 * `growing`: more of the same text is to come. The contract, for whoever
 * follows a stream (log.ts newLogText):
 *   - the answer is only the part that is settled. It ends at a space, and
 *     before anything that more text could still turn into a credential, so it
 *     can be shorter than expected, or empty;
 *   - for the same `secrets`, the answer for a text is how the answer for any
 *     longer one begins. Keep it, and what is new is what comes after it;
 *   - that holds only while the text begins at the same place and `secrets`
 *     stays the same. A caller whose text slides has to line the two up itself,
 *     and one that adds a secret half way gets a different beginning;
 *   - call it once without `growing` when the text is complete, or its settled
 *     part is all that is ever seen.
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
 * A repository URL as it may be shown: no credentials, query or fragment. A
 * clone address has no use for the last two (the ref lookup and the clone append
 * to it), and a parameter's name does not have to say that it is a credential.
 * Not parsed: one that does not parse is cut the same way.
 */
export function plainRepoUrl(repo: string): string {
  const bare = tidy(repo).replace(/[?#].*$/s, '').replace(/^([a-z][a-z0-9+.-]*:)[/\\]*[^/\\]*@/i, '$1//');
  return redact(bare, []);
}
/** As a URL parser reads it: without tabs and line breaks. */
const tidy = (repo: string): string => repo.replace(/[\t\r\n]/g, '');

/** Names a git host has clients put beside the token: no secret, and words a log is full of. */
const NO_SECRET = new Set(['git', 'oauth2', 'x-access-token', 'x-oauth-basic', 'x-token-auth']);

/**
 * What plainRepoUrl takes out of a URL, to be looked for wherever else it was
 * printed: the user, the password, each parameter's value, and the query and
 * the fragment as a whole; as written, and decoded as a client sends them.
 */
export function repoUrlSecrets(repo: string): string[] {
  const url = tidy(repo);
  const [, query = ''] = /\?([^#]*)/.exec(url) ?? [], [, fragment = ''] = /#(.*)$/s.exec(url) ?? [];
  const user = /^[a-z][a-z0-9+.-]*:[/\\]*([^/\\?#]*)@/i.exec(url)?.[1] ?? '';
  const colon = user.indexOf(':');
  const parts = [query, fragment, ...(colon < 0 ? [user] : [user.slice(0, colon), user.slice(colon + 1)]),
    ...[query, fragment].flatMap((q) => q.split(/[&;]/)).flatMap((p) => p.includes('=') ? [p.slice(p.indexOf('=') + 1)] : [])];
  return [...new Set(parts.flatMap((p) => [p, decoded(p)]))].filter((p) => p && !NO_SECRET.has(p));
}
