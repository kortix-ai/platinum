// THE CONTROL PLANE'S CLOUDFLARE DNS WRITES, FOR DIRECT ROUTING ONLY (directCert.ts).
//
// A host's direct name `*.<label>.<direct suffix>` is a DNS-only A record to the host's public
// address, and its certificate's DNS-01 proof is a TXT record at `_acme-challenge.<label>.<…>`.
// The CP writes both with PT_CLOUDFLARE_DNS_TOKEN (Zone:DNS:Edit); hosts never hold it.
//
// The suffix is a registrable domain of its own (directSuffix.ts) in its own Cloudflare zone, and
// the token is scoped to that zone. Every write here is fenced all the same: a name must sit
// strictly under the suffix, and a delete removes only a record this module just looked up by that
// exact name and type (or listed under the suffix). Nothing here can touch another name.
//
// Each A record's comment names the installation (PT_DIRECT_INSTALLATION_ID, one per lane and
// deployment), region, suffix and host it was made for (directRecordComment): a zone can be shared
// by regions, and by installations whose suffixes nest (one's equal to or under another's), and a
// reconciler (directCert.ts) touches only records it made.
//
// The CP also keeps a CAA record at the suffix (ensureCaa): only its ACME account, only DNS-01, so
// no one else (whoever later holds a host's released address included) can get a certificate for a
// name under it.

const API = 'https://api.cloudflare.com/client/v4';

export type CfDeps = {
  token: string; zone: string; suffix: string; fetchImpl?: typeof fetch;
  /** Epoch ms no call may run past (each call's timeout is cut to what is left; none starts after). */
  deadline?: number;
};

/** A Cloudflare API refusal, with its error codes (81058: an identical record already exists). */
export class CfError extends Error {
  constructor(m: string, readonly status: number, readonly codes: number[]) { super(m); this.name = 'CfError'; }
}

export class DnsRefused extends Error { constructor(m: string) { super(m); this.name = 'DnsRefused'; } }

/** Whether `name` sits strictly under the direct suffix: the only names this module writes. */
export function underSuffix(name: string, suffix: string): boolean {
  const n = name.toLowerCase(), s = suffix.toLowerCase().replace(/^\.+/, '');
  return !!s && n.endsWith(`.${s}`) && n.length > s.length + 1 && /^[a-z0-9*_.-]+$/.test(n) && !n.includes('..');
}

export type RecordTag = { install: string; region: string; suffix: string; hostId: string };
const tagPart = (v: string, dflt: string) => (v || dflt).toLowerCase().replace(/[^a-z0-9.-]/g, '-').slice(0, 63) || dflt;

/** The comment on a host's A record: the installation, region and suffix it was made under, and the host. */
export function directRecordComment(t: RecordTag): string {
  return `platinum direct routing install=${tagPart(t.install, 'none')} region=${tagPart(t.region, 'single')} suffix=${t.suffix.toLowerCase()} host=${t.hostId}`;
}
/** What a record's comment names, or null for a record this code did not tag (or tagged before
 *  installations and suffixes were named: left alone, never deleted). */
export function parseRecordComment(comment: string | null | undefined): RecordTag | null {
  const m = /^platinum direct routing install=([a-z0-9.-]+) region=([a-z0-9.-]+) suffix=([a-z0-9.-]+) host=([A-Za-z0-9_-]+)$/.exec(comment ?? '');
  return m ? { install: m[1]!, region: m[2]!, suffix: m[3]!, hostId: m[4]! } : null;
}
/** The comment on the CAA records one installation's region keeps at the suffix (ensureCaa): each
 *  region removes only its own outdated pair, never another region's (which may use another
 *  ACME account) or another installation's. */
export const caaComment = (install: string, region: string): string =>
  `platinum direct routing caa install=${tagPart(install, 'none')} region=${tagPart(region, 'single')}`;
/** The installation a CAA record's comment names (any region), or null. */
export const caaCommentInstall = (comment: string | null | undefined): string | null =>
  /^platinum direct routing caa install=([a-z0-9.-]+) region=[a-z0-9.-]+$/.exec(comment ?? '')?.[1] ?? null;

/** Where an installation claims its id under a suffix (claimInstallation, directCert.ts), and the
 *  record's value: the id and the claimant (a fingerprint of its ACME account key). */
export const claimName = (suffix: string): string => `_platinum-direct.${suffix.toLowerCase()}`;
export const claimValue = (install: string, owner: string): string => `platinum-direct-install id=${install} owner=${owner}`;
export function parseClaim(v: string): { install: string; owner: string } | null {
  const m = /^platinum-direct-install id=([a-z0-9-]{3,40}) owner=([A-Za-z0-9_-]{16,64})$/.exec(v.replace(/^"|"$/g, ''));
  return m ? { install: m[1]!, owner: m[2]! } : null;
}

/** The CAA value that lets only this ACME account issue, and only with DNS-01 (RFC 8659, 8657). */
export function caaValue(issuer: string, accountUri: string): string {
  return `${issuer}; accounturi=${accountUri}; validationmethods=dns-01`;
}

export type DnsRecord = { id: string; name: string; content: string; type: string; comment?: string | null; data?: { flags?: number; tag?: string; value?: string } };

export function makeCloudflareDns(deps: CfDeps) {
  const doFetch = deps.fetchImpl ?? fetch;
  let zoneId: string | null = null;

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const left = deps.deadline === undefined ? 15_000 : Math.min(15_000, deps.deadline - Date.now());
    if (left <= 0) throw new CfError(`Cloudflare ${method} ${path.split('?')[0]}: deadline passed`, 0, []);
    const r = await doFetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${deps.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(left),
    });
    const j = await r.json().catch(() => null) as { success?: boolean; result?: unknown; errors?: { code?: number; message?: string }[] } | null;
    if (!r.ok || !j?.success) {
      const errs = j?.errors ?? [];
      throw new CfError(`Cloudflare ${method} ${path.split('?')[0]}: ${r.status} ${errs.map((e) => e.message).join('; ').slice(0, 200)}`, r.status, errs.map((e) => Number(e.code)).filter(Number.isFinite));
    }
    return j.result;
  }

  async function zone(): Promise<string> {
    if (zoneId) return zoneId;
    const z = await call('GET', `/zones?name=${encodeURIComponent(deps.zone)}`) as { id: string; name: string }[];
    const hit = z.find((x) => x.name === deps.zone);
    if (!hit) throw new Error(`Cloudflare has no zone ${deps.zone} for this token`);
    zoneId = hit.id;
    return zoneId;
  }

  function fence(name: string): void {
    if (!underSuffix(name, deps.suffix)) throw new DnsRefused(`refusing a DNS write for ${name}: not under ${deps.suffix}`);
  }

  async function find(type: 'A' | 'TXT', name: string): Promise<DnsRecord[]> {
    fence(name);
    const z = await zone();
    const rows = await call('GET', `/zones/${z}/dns_records?type=${type}&name=${encodeURIComponent(name)}&per_page=50`) as DnsRecord[];
    // Exact name and type only, whatever the API's matching does.
    return rows.filter((r) => r.name.toLowerCase() === name.toLowerCase() && r.type === type);
  }

  /** `name` A `ip`, DNS-only, with `comment` (directRecordComment): created, or the one record of
   *  that name moved to `ip`. */
  async function upsertA(name: string, ip: string, comment = 'platinum direct routing (apps/api/src/directCert.ts)'): Promise<'created' | 'updated' | 'unchanged'> {
    fence(name);
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new DnsRefused(`not an IPv4 address: ${ip}`);
    const z = await zone();
    const rows = await find('A', name);
    const body = { type: 'A', name, content: ip, ttl: 300, proxied: false, comment };
    if (!rows.length) { await call('POST', `/zones/${z}/dns_records`, body); return 'created'; }
    if (rows.length === 1 && rows[0]!.content === ip && (rows[0] as DnsRecord).comment === comment) return 'unchanged';
    await call('PUT', `/zones/${z}/dns_records/${rows[0]!.id}`, body);
    for (const extra of rows.slice(1)) await call('DELETE', `/zones/${z}/dns_records/${extra.id}`);
    return 'updated';
  }

  async function removeA(name: string): Promise<number> {
    const z = await zone();
    const rows = await find('A', name);
    for (const r of rows) await call('DELETE', `/zones/${z}/dns_records/${r.id}`);
    return rows.length;
  }

  /** Every A record strictly under the suffix (the reconciler's view), page by page. */
  async function listA(): Promise<DnsRecord[]> {
    const z = await zone();
    const out: DnsRecord[] = [];
    for (let page = 1; page <= 100; page++) {
      const rows = await call('GET', `/zones/${z}/dns_records?type=A&per_page=100&page=${page}`) as DnsRecord[];
      out.push(...rows.filter((r) => r.type === 'A' && underSuffix(r.name, deps.suffix)));
      if (rows.length < 100) break;
    }
    return out;
  }

  /** Delete one record listed by listA (fenced by its name like every write). */
  async function deleteA(r: DnsRecord): Promise<void> {
    fence(r.name);
    if (r.type !== 'A') throw new DnsRefused(`refusing to delete a ${r.type} record with deleteA`);
    await call('DELETE', `/zones/${await zone()}/dns_records/${r.id}`);
  }

  /**
   * CAA `issue` and `issuewild` records at the suffix itself (inherited by every name under it)
   * carrying `value` (caaValue), under this installation's comment: made when missing ("an identical
   * record already exists" counts as made), and this installation's records for any other value (an
   * account or CA it no longer uses) removed. Records of other installations or regions, and any not
   * written by this code, are left: authorizedCaa (directCert.ts) reports any that lets someone else
   * issue. Returns how many records it added and removed.
   */
  async function ensureCaa(value: string, install: string, region: string): Promise<{ added: number; removed: number }> {
    const name = deps.suffix.toLowerCase().replace(/^\.+/, '');
    if (!/^[a-z0-9.-]+$/.test(name) || !name.includes('.')) throw new DnsRefused(`not a suffix: ${name}`);
    if (!/^[a-z0-9.-]+; accounturi=https:\/\/[!-~]+; validationmethods=dns-01$/.test(value)) throw new DnsRefused('not a CAA value this module writes');
    const comment = caaComment(install, region);
    const z = await zone();
    const rows = (await call('GET', `/zones/${z}/dns_records?type=CAA&name=${encodeURIComponent(name)}&per_page=50`) as DnsRecord[])
      .filter((r) => r.type === 'CAA' && r.name.toLowerCase() === name);
    let added = 0, removed = 0;
    for (const tag of ['issue', 'issuewild']) {
      if (rows.some((r) => r.data?.tag === tag && r.data?.value === value)) continue;
      try {
        await call('POST', `/zones/${z}/dns_records`, { type: 'CAA', name, ttl: 300, data: { flags: 0, tag, value }, comment });
        added++;
      } catch (e) {
        if (!(e instanceof CfError && e.codes.includes(81058))) throw e;
      }
    }
    for (const r of rows) {
      if (r.comment !== comment || r.data?.value === value) continue;
      await call('DELETE', `/zones/${z}/dns_records/${r.id}`);
      removed++;
    }
    return { added, removed };
  }

  /** The CAA records at the suffix itself, as the API lists them (comments included). */
  async function listCaa(): Promise<DnsRecord[]> {
    const name = deps.suffix.toLowerCase().replace(/^\.+/, '');
    const z = await zone();
    return (await call('GET', `/zones/${z}/dns_records?type=CAA&name=${encodeURIComponent(name)}&per_page=100`) as DnsRecord[])
      .filter((r) => r.type === 'CAA' && r.name.toLowerCase() === name);
  }

  /** The installation claims at claimName(suffix): their values, unquoted. */
  async function listClaims(): Promise<string[]> {
    const rows = await find('TXT', claimName(deps.suffix));
    return rows.map((r) => r.content.replace(/^"|"$/g, ''));
  }
  /** Add one installation claim (claimValue only). */
  async function addClaim(value: string): Promise<void> {
    if (!parseClaim(value)) throw new DnsRefused('not an installation claim');
    const name = claimName(deps.suffix);
    fence(name);
    try {
      await call('POST', `/zones/${await zone()}/dns_records`, { type: 'TXT', name, content: `"${value}"`, ttl: 300, proxied: false, comment: 'platinum direct routing installation claim' });
    } catch (e) {
      if (!(e instanceof CfError && e.codes.includes(81058))) throw e;
    }
  }

  /** Remove the installation claims holding exactly `value` (a takeover of this installation's own). */
  async function removeClaim(value: string): Promise<number> {
    if (!parseClaim(value)) throw new DnsRefused('not an installation claim');
    const z = await zone();
    const rows = (await find('TXT', claimName(deps.suffix))).filter((r) => r.content.replace(/^"|"$/g, '') === value);
    for (const r of rows) await call('DELETE', `/zones/${z}/dns_records/${r.id}`);
    return rows.length;
  }

  /** Change one A record's comment, by its id, and nothing else about it (a migration of its tag). */
  async function setComment(r: DnsRecord, comment: string): Promise<void> {
    fence(r.name);
    if (r.type !== 'A' || !/^[A-Za-z0-9]{1,64}$/.test(r.id)) throw new DnsRefused('not an A record listed by listA');
    await call('PATCH', `/zones/${await zone()}/dns_records/${r.id}`, { comment });
  }

  async function addTxt(name: string, value: string): Promise<void> {
    fence(name);
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(value)) throw new DnsRefused('not an ACME DNS-01 value');
    await call('POST', `/zones/${await zone()}/dns_records`, { type: 'TXT', name, content: value, ttl: 60, proxied: false });
  }

  /** Remove the TXT records at `name` holding `value` (only those). */
  async function removeTxt(name: string, value: string): Promise<number> {
    const z = await zone();
    const rows = (await find('TXT', name)).filter((r) => r.content.replace(/^"|"$/g, '') === value);
    for (const r of rows) await call('DELETE', `/zones/${z}/dns_records/${r.id}`);
    return rows.length;
  }

  return { upsertA, removeA, listA, deleteA, setComment, ensureCaa, listCaa, listClaims, addClaim, removeClaim, addTxt, removeTxt };
}

/**
 * Until `value` is served at `name` by the zone's own nameservers, or `maxMs` passes. Asked
 * directly (their addresses, not a public resolver): a resolver that looked the name up before the
 * record existed keeps the negative answer for the zone's SOA minimum, and on the first Dev order
 * (2026-12-07) 1.1.1.1 had not shown the record after 90 s while Let's Encrypt already saw it.
 */
export async function waitForTxt(name: string, value: string, opts: { zone?: string; maxMs?: number; firstWaitMs?: number; sleep?: (ms: number) => Promise<void>; resolver?: { resolveTxt(n: string): Promise<string[][]> } } = {}): Promise<boolean> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = Date.now() + (opts.maxMs ?? 90_000);
  let resolver = opts.resolver;
  if (!resolver) {
    const { Resolver, promises: dnsp } = await import('node:dns');
    const zone = opts.zone ?? name.split('.').slice(-2).join('.');
    const ips: string[] = [];
    for (const ns of await dnsp.resolveNs(zone)) ips.push(...await dnsp.resolve4(ns).catch(() => [] as string[]));
    if (!ips.length) throw new Error(`no nameserver address for ${zone}`);
    const r = new Resolver({ timeout: 3_000, tries: 1 });
    r.setServers(ips);
    resolver = { resolveTxt: (n: string) => new Promise((ok, no) => r.resolveTxt(n, (e, v) => (e ? no(e) : ok(v)))) };
  }
  // A query made before the record exists is answered NXDOMAIN, and Bun's resolver kept that answer:
  // the Dev order of 2026-12-07 never saw a record that `dig` against the same server returned. So
  // the first query waits a moment, and each one asks with the name's letters in a new random case:
  // DNS names are case-insensitive (RFC 4343) and the nameserver answers it, a cache keyed on the
  // string does not.
  await sleep(opts.firstWaitMs ?? 5_000);
  while (Date.now() < end) {
    try {
      if ((await resolver.resolveTxt(randomCase(name))).some((chunks) => chunks.join('') === value)) return true;
    } catch {}
    await sleep(2_000);
  }
  return false;
}

/** `name` with each letter upper or lower case at random. */
export function randomCase(name: string): string {
  return [...name].map((ch) => (/[a-z]/i.test(ch) && Math.random() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('');
}
