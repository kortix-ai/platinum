// Outbound requests to addresses a customer names (webhook targets, a
// connected bucket's endpoint) must only ever reach the public internet.
// Without that, any org user can point one at 169.254.169.254 (cloud IMDS,
// IAM credentials) or an internal service and read the answer back.
//
// Two halves:
//   isBlockedIp     the address ranges that are never a customer's server:
//                   loopback, private, link-local, CGNAT, ULA, multicast,
//                   reserved, and v6 forms that embed one of those v4s.
//   pinnedFetch     resolve, refuse if ANY answer is blocked, and dial the
//                   vetted address itself (Host header and TLS SNI keep the
//                   name), so DNS cannot answer differently between the check
//                   and the connection. Redirects are never followed: a 3xx
//                   to an internal address would bypass the check.
//   firstBytes      the start of a reply, however long the server makes it.

// Expand an IPv6 literal to its eight 16-bit hextets, or null if it isn't a
// parseable v6 address. Handles `::` compression and an embedded dotted-quad
// tail (::ffff:1.2.3.4). Used so the guard can see THROUGH v6 wrappers that
// smuggle an internal v4 (mapped / NAT64 / 6to4).
export function v6Hextets(input: string): number[] | null {
  if (!input.includes(':')) return null;
  let s = input;
  const dq = s.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dq) {
    const p = [+dq[1], +dq[2], +dq[3], +dq[4]];
    if (p.some((n) => n > 255)) return null;
    s = s.slice(0, dq.index) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  let groups: string[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;   // '::' must stand in for at least one hextet
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  }
  // 1-4 hex digits per group, nothing else: parseInt alone reads '0x10' as 16
  // and '1zz' as 1, so a non-address would otherwise parse as some address.
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

// If a v6 address embeds an IPv4 (mapped ::ffff:0:0/96, translated
// ::ffff:0:0:0/96, v4-compat ::/96, NAT64 64:ff9b::/96, 6to4 2002::/16) return
// the dotted-quad so the v4 ranges get re-checked — otherwise
// `64:ff9b::a9fe:a9fe` (= 169.254.169.254) slips past.
export function embeddedV4(hx: number[]): string | null {
  const dot = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zero4 = hx[0] === 0 && hx[1] === 0 && hx[2] === 0 && hx[3] === 0;
  if (zero4 && hx[4] === 0 && (hx[5] === 0xffff || hx[5] === 0)) return dot(hx[6], hx[7]); // mapped / compat
  if (zero4 && hx[4] === 0xffff && hx[5] === 0) return dot(hx[6], hx[7]);                  // translated (SIIT)
  if (hx[0] === 0x64 && hx[1] === 0xff9b && hx[2] === 0 && hx[3] === 0 && hx[4] === 0 && hx[5] === 0)
    return dot(hx[6], hx[7]);                                                   // NAT64
  if (hx[0] === 0x2002) return dot(hx[1], hx[2]);                               // 6to4
  return null;
}

// IPv4 ranges a customer-named endpoint may never target. A superset of the
// host egress proxy's blockedPrefixes (hosts/host-agent/internal/egresspolicy/
// safeaddr.go) — which deliberately lets RFC 1918 through because a sandbox
// reaches it anyway; these endpoints are dialled FROM THE CONTROL PLANE, which
// reaches its own VPC, so all of RFC 1918 is refused here too.
const BLOCKED_V4: Array<[number, number]> = ([
  ['0.0.0.0', 8],        // "this network"
  ['10.0.0.0', 8],       // RFC 1918 (covers the 10.42/16 sandbox bridge)
  ['100.64.0.0', 10],    // CGNAT / tailnet peers
  ['127.0.0.0', 8],      // loopback
  ['169.254.0.0', 16],   // link-local: cloud metadata
  ['172.16.0.0', 12],    // RFC 1918
  ['192.0.0.0', 24],     // IETF protocol assignments (incl. 192.0.0.192 Oracle metadata)
  ['192.168.0.0', 16],   // RFC 1918
  ['198.18.0.0', 15],    // benchmarking
  ['224.0.0.0', 4],      // multicast
  ['240.0.0.0', 4],      // reserved, incl. 255.255.255.255 broadcast
] as Array<[string, number]>).map(([a, bits]) => [v4Int(a)!, bits]);

export function v4Int(ip: string): number | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const p = [+m[1], +m[2], +m[3], +m[4]];
  if (p.some((n) => n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

/** True for any address a customer-named endpoint must never reach. Unparseable is blocked. */
export function isBlockedIp(ip: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const n = v4Int(ip);
    if (n === null) return true;                                   // malformed octet → fail closed
    return BLOCKED_V4.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));
  }
  let l = ip.toLowerCase();
  const pct = l.indexOf('%'); if (pct >= 0) l = l.slice(0, pct);   // drop zone id (fe80::1%eth0)
  const hx = v6Hextets(l);
  if (!hx) return true;                                            // not a v4 or v6 literal → fail closed
  const v4 = embeddedV4(hx);
  if (v4) return isBlockedIp(v4);
  if (hx.every((h) => h === 0)) return true;                       // ::            (unspecified)
  if (hx[0] === 0 && hx[1] === 0 && hx[2] === 0 && hx[3] === 0
    && hx[4] === 0 && hx[5] === 0 && hx[6] === 0 && hx[7] === 1) return true; // ::1 (loopback)
  if (hx[0] === 0x100 && hx[1] === 0 && hx[2] === 0 && hx[3] === 0) return true; // 100::/64   discard-only
  if (hx[0] === 0x64 && hx[1] === 0xff9b && hx[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64
  if ((hx[0] & 0xffc0) === 0xfe80) return true;                    // fe80::/10     link-local
  if ((hx[0] & 0xffc0) === 0xfec0) return true;                    // fec0::/10     site-local (deprecated)
  if ((hx[0] & 0xfe00) === 0xfc00) return true;                    // fc00::/7      unique-local (incl. AWS IMDSv6, tailnet)
  if ((hx[0] & 0xff00) === 0xff00) return true;                    // ff00::/8      multicast
  return false;
}

// One spelling per address, so a resolved `::ffff:51.158.1.2` and a stored
// `51.158.1.2` compare equal. null for anything that is not an IP literal.
export function canonicalIp(ip: string): string | null {
  const s = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const n = v4Int(s);
  if (n !== null) return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  const pct = s.indexOf('%');
  const hx = v6Hextets(pct >= 0 ? s.slice(0, pct) : s);
  if (!hx) return null;
  const v4 = embeddedV4(hx);
  if (v4 && !(hx[0] === 0x2002)) return v4;   // mapped / translated / compat / NAT64 name the v4 itself
  return hx.map((h) => h.toString(16)).join(':');
}

/** The endpoint may not be dialed: it names, or resolves to, a blocked address. */
export class EgressRefused extends Error {
  constructor(public reason: 'blocked_address' | 'unresolvable' | 'bad_url', message: string) {
    super(message);
    this.name = 'EgressRefused';
  }
}

export type Lookup = (host: string) => Promise<string[]>;

const systemLookup: Lookup = async (host) => {
  const { lookup } = await import('node:dns/promises');
  const res = await lookup(host, { all: true }).catch(() => [] as { address: string }[]);
  return res.map((r) => r.address);
};

const isIpLiteral = (h: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');

/**
 * Every address `host` resolves to, when none of them is blocked. One blocked
 * answer refuses the lot: a name that resolves to both a public and an
 * internal address is a rebinding setup, not a server.
 */
export async function resolvePublic(host: string, lookup: Lookup = systemLookup): Promise<string[]> {
  const h = host.replace(/^\[|\]$/g, '');
  const addrs = isIpLiteral(h) ? [h] : await lookup(h);
  if (!addrs.length) throw new EgressRefused('unresolvable', `${h} does not resolve`);
  for (const a of addrs) {
    if (isBlockedIp(a)) throw new EgressRefused('blocked_address', `${h} resolves to an address that is not on the public internet`);
  }
  return addrs;
}

/** The connection never opened, so nothing was sent and another address may be tried. */
function neverConnected(e: any): boolean {
  const code = String(e?.code ?? '');
  return /^(ConnectionRefused|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ConnectionClosed)$/.test(code)
    || /Unable to connect|ConnectionRefused/i.test(String(e?.message ?? ''));
}

export type PinnedInit = Omit<RequestInit, 'redirect'> & {
  /** For all of it: the name lookup, every address tried, and the reply's body. */
  timeoutMs?: number;
  /** The only port that may be dialed. */
  port?: number;
  /** An address that is public and still not to be dialed: one of our own. Asked about every answer, as isBlockedIp is, and
   *  again about each right before it is dialed: what the caller goes by may have changed while the one before was tried. */
  refuse?: (address: string) => boolean;
};

/** `p`, or what `signal` was aborted for if that comes first. A name lookup takes no signal: it runs on, unheard. */
async function unless<T>(signal: AbortSignal | undefined, p: Promise<T>): Promise<T> {
  if (!signal) return p;
  let stop!: () => void;
  const aborted = new Promise<never>((_, no) => { stop = () => no(signal.reason); });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try { return await Promise.race([p, aborted]); } finally { signal.removeEventListener('abort', stop); }
}

/**
 * fetch(), dialed at a vetted address of the URL's host. HTTPS only. The
 * check runs on every call, so a name that turns internal later is refused
 * then. A 3xx comes back as it is: never followed.
 */
export async function pinnedFetch(url: string, init: PinnedInit = {}, lookup: Lookup = systemLookup): Promise<Response> {
  let u: URL;
  try { u = new URL(url); } catch { throw new EgressRefused('bad_url', 'not a URL'); }
  if (u.protocol !== 'https:') throw new EgressRefused('bad_url', 'only https endpoints are allowed');
  if (u.username || u.password) throw new EgressRefused('bad_url', 'an endpoint must not carry credentials in its URL');
  const { timeoutMs, port, refuse, ...rest } = init;
  if (port && Number(u.port || 443) !== port) throw new EgressRefused('bad_url', `only port ${port} is allowed`);
  const signals = [init.signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : null].filter((s) => !!s);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  const addrs = await unless(signal, resolvePublic(u.hostname, lookup));
  const refused = () => new EgressRefused('blocked_address', `${u.hostname} resolves to an address that is not called`);
  if (refuse && addrs.some(refuse)) throw refused();
  const host = u.host;
  const serverName = u.hostname.replace(/^\[|\]$/g, '');
  const headers = new Headers(init.headers);
  headers.set('host', host);
  const replayable = !(init.body instanceof ReadableStream);
  let last: unknown = null;
  for (const addr of addrs.slice(0, 4)) {
    const dial = new URL(u.toString());
    dial.hostname = addr.includes(':') ? `[${addr}]` : addr;
    if (refuse?.(addr)) throw refused();
    try {
      return await fetch(dial.toString(), {
        ...rest, headers, redirect: 'manual',
        ...(signal ? { signal } : {}),
        // Bun: verify the certificate against the name, not the address dialed.
        tls: { serverName },
        ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
      } as any);
    } catch (e) {
      last = e;
      if (!replayable || !neverConnected(e)) throw e;
    }
  }
  throw last;
}

/**
 * The first `max` bytes of a reply, or what came of them before it broke off.
 * The rest is never read, and the connection ends with it.
 */
export async function firstBytes(res: Response, max: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, max - total);
      chunks.push(take);
      total += take.byteLength;
    }
  } catch { /* reset or timed out: keep what arrived */ }
  reader.cancel().catch(() => {});
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}
