// A HOST'S DIRECT-ROUTING CERTIFICATE AND DNS NAME, ISSUED BY THE CONTROL PLANE.
//
// The host edge (apps/edge/src/directCert.ts) makes its own key and sends a CSR for exactly
// `*.<host label>.<PT_DIRECT_SUFFIX>` to POST /internal/hosts/self/direct-cert with the host's key.
// The suffix is a registrable domain of its own, never the dashboard's (directSuffix.ts): with one
// that is not, nothing is ordered and no DNS is written.
// This module answers it:
//
//   - 403 direct-certs-off unless flags.direct_routing_certs; 503 direct-certs-unconfigured
//     without PT_CLOUDFLARE_DNS_TOKEN (and so on: directCertConfig says which);
//   - a CSR for any other name is refused: a host asks for its own wildcard and nothing else;
//   - the certificate on record for that host, for the same key, with more than 30 days left:
//     200 with it (and the A record moved if the host's address changed);
//   - otherwise this process claims the host's order (one at a time, region-wide, through a
//     conditional upsert of its region_state row) and answers 202; the order runs in the
//     background: the DNS-only A record `*.<label>.<suffix>` → the host's public address, then
//     ACME DNS-01 (acme.ts) with the TXT record up only while the authorization needs it, finalized
//     with the host's CSR. The certificate is kept only if it names that wildcard and that key.
//
// The private key is never here: a certificate is public, and is all the row holds. At most
// ORDERS_PER_DAY orders per host per day (Let's Encrypt allows 5 for one name set a week).
//
// A host's A record never outlives the host or its address (a released address's next owner could
// prove HTTP-01 for any name under the wildcard):
//   - a host deleted from the fleet (api/cluster.ts) loses its A record FIRST, retried, and only
//     then its row (forgetDirectHost); a removal that fails keeps the row for the reconciler;
//   - a host that registers with a new address moves its record at once (followHostAddress);
//   - the region leader reconciles the zone every DIRECT_DNS_RECONCILE_MS (reconcileDirectDns):
//     this region's records of hosts that are gone are deleted, those pointing at an old address
//     are moved, and rows of hosts that are gone are forgotten.

import { createECDH, createHash, createPrivateKey, hkdfSync, X509Certificate, type KeyObject } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db/client';
import { hosts } from './db/schema';
import { cfgBool, K } from './config';
import { accountKeyFromPem, LETS_ENCRYPT, makeAcme, type Dns01 } from './acme';
import { getDomain } from 'tldts';
import { caaValue, directRecordComment, makeCloudflareDns, parseRecordComment, waitForTxt, type DnsRecord, type RecordTag } from './cloudflareDns';
import { directSuffixConfig } from './directSuffix';
import { PT_REGION } from './cpRegion';
import { directHostLabel, directWildcard } from '../../edge/src/directRouting';

export const CERT_KEY_PREFIX = 'edge.direct.cert.';
export const RENEW_BEFORE_MS = 30 * 24 * 3600_000;
export const ORDER_STALE_MS = 15 * 60_000;
export const ORDERS_PER_DAY = 3;

/** The lane this CP serves (PT_ENV: production, staging, dev): with the region and the suffix, what
 *  each record it makes is tagged with (cloudflareDns.ts directRecordComment). */
export const currentLane = (): string => (process.env.PT_ENV || process.env.NODE_ENV || 'dev').trim().toLowerCase();
const tagFor = (hostId: string, suffix: string, over: { lane?: string; region?: string } = {}): RecordTag =>
  ({ lane: over.lane ?? currentLane(), region: (over.region ?? PT_REGION) || 'single', suffix, hostId });

export type CertRecord = {
  name: string; status: 'pending' | 'issued' | 'failed'; spki: string; ip?: string;
  certificate?: string; not_after?: string; error?: string;
  started_at: string; finished_at?: string; orders: string[];
};

// ── configuration ────────────────────────────────────────────────────────────

const P256_N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

/** The ACME account key: PT_ACME_ACCOUNT_KEY (PEM), else derived from the CP-only PT_SECRETS_KEY
 *  (HKDF, `pt-acme-account/v1`), so no lane needs another secret. Hosts hold neither. */
export function acmeAccountKey(env: Record<string, string | undefined>): KeyObject | null {
  const pem = env.PT_ACME_ACCOUNT_KEY?.trim();
  if (pem) return accountKeyFromPem(pem.replace(/\\n/g, '\n'));
  const root = env.PT_SECRETS_KEY?.trim();
  if (!root) return null;
  let d = BigInt('0x' + Buffer.from(hkdfSync('sha256', root, '', 'pt-acme-account/v1', 32)).toString('hex')) % P256_N;
  if (d === 0n) d = 1n;
  const dBuf = Buffer.from(d.toString(16).padStart(64, '0'), 'hex');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(dBuf);
  const pub = ecdh.getPublicKey();
  const b = (x: Buffer) => x.toString('base64url');
  return createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: b(dBuf), x: b(pub.subarray(1, 33)), y: b(pub.subarray(33, 65)) }, format: 'jwk' });
}

export type DirectCertConfig =
  | { ok: true; token: string; zone: string; suffix: string; directoryUrl: string; accountKey: KeyObject; contact?: string[] }
  | { ok: false; why: string };

export function directCertConfig(env: Record<string, string | undefined> = process.env): DirectCertConfig {
  // Its own registrable domain, or nothing at all (directSuffix.ts says why).
  const dom = directSuffixConfig(env);
  if (dom.problem !== null) return { ok: false, why: dom.problem };
  const suffix = dom.suffix;
  // The zone the token edits is the suffix's own: its registrable domain unless PT_CLOUDFLARE_ZONE
  // names a zone delegated further down, and never one the suffix is not inside.
  const zone = (env.PT_CLOUDFLARE_ZONE?.trim().toLowerCase().replace(/^\.+|\.+$/g, '')) || getDomain(suffix) || '';
  if (!zone || (suffix !== zone && !suffix.endsWith(`.${zone}`)) || getDomain(zone) !== getDomain(suffix)) {
    return { ok: false, why: `PT_CLOUDFLARE_ZONE ${zone || '(none)'} is not the zone of PT_DIRECT_SUFFIX ${suffix}` };
  }
  const token = env.PT_CLOUDFLARE_DNS_TOKEN?.trim();
  if (!token) return { ok: false, why: 'PT_CLOUDFLARE_DNS_TOKEN is unset' };
  let accountKey: KeyObject | null = null;
  try { accountKey = acmeAccountKey(env); } catch (e) { return { ok: false, why: `PT_ACME_ACCOUNT_KEY: ${(e as Error).message}` }; }
  if (!accountKey) return { ok: false, why: 'no ACME account key (PT_ACME_ACCOUNT_KEY, or PT_SECRETS_KEY to derive one)' };
  const contact = env.PT_ACME_EMAIL?.trim() ? [`mailto:${env.PT_ACME_EMAIL.trim()}`] : undefined;
  return { ok: true, token, zone, suffix, directoryUrl: env.PT_ACME_DIRECTORY?.trim() || LETS_ENCRYPT, accountKey, ...(contact ? { contact } : {}) };
}

// ── the CSR's public key ─────────────────────────────────────────────────────

/** One DER TLV at `at`: its tag, where its content starts and ends. */
function der(b: Uint8Array, at: number): { tag: number; start: number; end: number } {
  const tag = b[at]!;
  let n = b[at + 1]!, start = at + 2;
  if (n & 0x80) {
    const k = n & 0x7f;
    if (k < 1 || k > 3) throw new Error('bad DER length');
    n = 0;
    for (let i = 0; i < k; i++) n = (n << 8) | b[start + i]!;
    start += k;
  }
  if (start + n > b.length) throw new Error('truncated DER');
  return { tag, start, end: start + n };
}

/** SHA-256 (hex) of the SubjectPublicKeyInfo inside a PKCS#10 request: what ties the certificate
 *  to the key the host asked with. Throws on anything that is not shaped like one. */
export function csrSpkiSha256(csr: Uint8Array): string {
  const outer = der(csr, 0);
  if (outer.tag !== 0x30 || outer.end !== csr.length) throw new Error('not a CSR');
  const info = der(csr, outer.start);
  if (info.tag !== 0x30) throw new Error('not a CSR');
  const version = der(csr, info.start);
  const subject = der(csr, version.end);
  const spki = der(csr, subject.end);
  if (version.tag !== 0x02 || subject.tag !== 0x30 || spki.tag !== 0x30) throw new Error('not a CSR');
  return createHash('sha256').update(csr.subarray(subject.end, spki.end)).digest('hex');
}

// ── the record ───────────────────────────────────────────────────────────────

const rowsOf = (r: unknown): any[] => (Array.isArray(r) ? r : ((r as { rows?: any[] })?.rows ?? []));

export async function readCertRecord(hostId: string): Promise<CertRecord | null> {
  const [r] = rowsOf(await db.execute(sql`SELECT value FROM region_state WHERE key = ${CERT_KEY_PREFIX + hostId}`));
  const v = typeof r?.value === 'string' ? JSON.parse(r.value) : r?.value;
  return v && typeof v === 'object' ? v as CertRecord : null;
}

async function writeCertRecord(hostId: string, rec: CertRecord): Promise<void> {
  await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${CERT_KEY_PREFIX + hostId}, ${JSON.stringify(rec)}::jsonb, 'direct-cert', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
}

/** This process takes the host's order, unless another one holds a fresh claim. */
async function claimOrder(hostId: string, rec: CertRecord): Promise<boolean> {
  const won = rowsOf(await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${CERT_KEY_PREFIX + hostId}, ${JSON.stringify(rec)}::jsonb, 'direct-cert', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()
      WHERE region_state.value->>'status' IS DISTINCT FROM 'pending'
         OR region_state.updated_at < now() - ${sql.raw(`interval '${ORDER_STALE_MS} milliseconds'`)}
    RETURNING key`));
  return won.length > 0;
}

// ── the request ──────────────────────────────────────────────────────────────

export const DirectCertBody = z.object({ name: z.string().min(3).max(253), csr: z.string().min(16).max(8192).regex(/^[A-Za-z0-9_-]+$/) });

export type CertDeps = {
  config?: DirectCertConfig;
  /** Runs the order (tests replace ACME and DNS). Default: issueWith(Cloudflare, ACME). */
  issue?: (args: { hostId: string; name: string; ip: string; csr: Uint8Array; config: Extract<DirectCertConfig, { ok: true }> }) => Promise<string>;
  now?: () => number;
  /** Moves the A record (tests replace Cloudflare). */
  moveA?: (name: string, ip: string, config: Extract<DirectCertConfig, { ok: true }>, comment: string) => Promise<void>;
  /** Tests await the background order. */
  onOrder?: (p: Promise<void>) => void;
};

export type CertAnswer = { status: number; body: Record<string, unknown> };
const refuse = (status: number, reason: string, more: Record<string, unknown> = {}): CertAnswer => ({ status, body: { reason, ...more } });

export async function requestDirectCert(hostId: string, raw: unknown, deps: CertDeps = {}): Promise<CertAnswer> {
  const now = deps.now ?? (() => Date.now());
  const parsed = DirectCertBody.safeParse(raw);
  if (!parsed.success) return refuse(400, 'bad-request');
  if (!cfgBool(K.DIRECT_ROUTING_CERTS)) return refuse(403, 'direct-certs-off');
  const config = deps.config ?? directCertConfig();
  if (!config.ok) return refuse(503, 'direct-certs-unconfigured', { why: config.why });
  const label = directHostLabel(hostId);
  if (!label) return refuse(409, 'host-label-unusable');
  const name = directWildcard(label, config.suffix);
  if (parsed.data.name !== name) return refuse(400, 'wrong-name', { expected: name });
  const csr = new Uint8Array(Buffer.from(parsed.data.csr, 'base64url'));
  let spki: string;
  try { spki = csrSpkiSha256(csr); } catch { return refuse(400, 'bad-csr'); }
  const [host] = await db.select({ ip: hosts.publicIp }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
  if (!host?.ip) return refuse(409, 'host-has-no-public-address');

  const rec = await readCertRecord(hostId);
  if (rec?.status === 'issued' && rec.spki === spki && rec.name === name && rec.certificate
      && Date.parse(rec.not_after ?? '') - now() > RENEW_BEFORE_MS) {
    // The host moved address: its A record follows, the certificate stays.
    if (rec.ip !== host.ip) {
      try {
        await (deps.moveA ?? defaultMoveA)(name, host.ip, config, directRecordComment(tagFor(hostId, config.suffix)));
        await writeCertRecord(hostId, { ...rec, ip: host.ip });
      } catch (e) { return refuse(503, 'direct-dns-unavailable', { why: (e as Error).message.slice(0, 200) }); }
    }
    return { status: 200, body: { certificate: rec.certificate, not_after: rec.not_after, name } };
  }
  if (rec?.status === 'pending' && rec.spki === spki && now() - Date.parse(rec.started_at) < ORDER_STALE_MS) {
    return { status: 202, body: { status: 'pending', retry_after_s: 30 } };
  }
  const recent = (rec?.orders ?? []).filter((t) => now() - Date.parse(t) < 24 * 3600_000);
  if (recent.length >= ORDERS_PER_DAY) return refuse(429, 'direct-cert-rate-limited', { orders_24h: recent.length });
  const started = new Date(now()).toISOString();
  const pending: CertRecord = { name, status: 'pending', spki, ip: host.ip, started_at: started, orders: [...recent, started] };
  if (!(await claimOrder(hostId, pending))) return { status: 202, body: { status: 'pending', retry_after_s: 30 } };
  const run = (async () => {
    try {
      const pem = await (deps.issue ?? issueWith)({ hostId, name, ip: host.ip!, csr, config });
      const leaf = new X509Certificate(pem);
      const leafSpki = createHash('sha256').update(leaf.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
      if (leafSpki !== spki || (leaf.subjectAltName ?? '') !== `DNS:${name}`) throw new Error('the issued certificate is not for the requested key and name');
      await writeCertRecord(hostId, { ...pending, status: 'issued', certificate: pem, not_after: new Date(leaf.validTo).toISOString(), finished_at: new Date().toISOString() });
      console.log(`[direct-cert] ${hostId}: ${name} issued, valid until ${leaf.validTo}`);
    } catch (e) {
      const error = (e as Error).message.slice(0, 500);
      console.warn(`[direct-cert] ${hostId}: ${name} not issued: ${error}`);
      await writeCertRecord(hostId, { ...pending, status: 'failed', error, finished_at: new Date().toISOString() }).catch(() => {});
    }
  })();
  deps.onOrder?.(run);
  return { status: 202, body: { status: 'pending', retry_after_s: 30 } };
}

/** The order itself, on Cloudflare and ACME: the A record first, then DNS-01 with the TXT record up
 *  only for as long as the authorization needs it. */
/** The CAA issuer domain for the configured ACME directory: PT_ACME_CAA_ISSUER, else Let's Encrypt's
 *  for its directories (production and staging alike), else none (no CAA record is kept). */
export function caaIssuer(config: Extract<DirectCertConfig, { ok: true }>, env: Record<string, string | undefined> = process.env): string | null {
  const v = env.PT_ACME_CAA_ISSUER?.trim();
  if (v) return v;
  try { return new URL(config.directoryUrl).hostname.endsWith('letsencrypt.org') ? 'letsencrypt.org' : null; } catch { return null; }
}

export type IssueDeps = {
  dns?: Pick<ReturnType<typeof makeCloudflareDns>, 'upsertA' | 'ensureCaa' | 'addTxt' | 'removeTxt'>;
  acme?: Pick<ReturnType<typeof makeAcme>, 'account' | 'issue'>;
  waitTxt?: typeof waitForTxt;
};

/** The order itself, on Cloudflare and ACME: the CAA record that lets only this account issue (and
 *  only by DNS-01) first, then the A record, then DNS-01 with the TXT record up only for as long as
 *  the authorization needs it. */
export async function issueWith(a: { hostId: string; name: string; ip: string; csr: Uint8Array; config: Extract<DirectCertConfig, { ok: true }> }, deps: IssueDeps = {}): Promise<string> {
  const dns = deps.dns ?? makeCloudflareDns({ token: a.config.token, zone: a.config.zone, suffix: a.config.suffix });
  const acme = deps.acme ?? makeAcme({ directoryUrl: a.config.directoryUrl, accountKey: a.config.accountKey, contact: a.config.contact, log: (l) => console.warn(l) });
  const issuer = caaIssuer(a.config);
  if (issuer) {
    const made = await dns.ensureCaa(caaValue(issuer, await acme.account()));
    if (made) console.log(`[direct-cert] CAA at ${a.config.suffix}: only ${issuer}, this account, DNS-01 (${made} record(s) added)`);
  } else console.warn(`[direct-cert] no CAA kept at ${a.config.suffix}: set PT_ACME_CAA_ISSUER for ${a.config.directoryUrl}`);
  await dns.upsertA(a.name, a.ip, directRecordComment(tagFor(a.hostId, a.config.suffix)));
  const wait = deps.waitTxt ?? waitForTxt;
  return acme.issue(a.name, a.csr, {
    present: async (c: Dns01) => {
      await dns.addTxt(c.txtName, c.value);
      if (!(await wait(c.txtName, c.value, { zone: a.config.zone }))) throw new Error(`${c.txtName} not served by the ${a.config.zone} nameservers after 90 s`);
    },
    cleanup: async (c: Dns01) => { await dns.removeTxt(c.txtName, c.value); },
  });
}

const defaultMoveA = (n: string, ip: string, c: Extract<DirectCertConfig, { ok: true }>, comment: string) =>
  makeCloudflareDns({ token: c.token, zone: c.zone, suffix: c.suffix }).upsertA(n, ip, comment).then(() => {});

type Dns = Pick<ReturnType<typeof makeCloudflareDns>, 'upsertA' | 'removeA' | 'listA' | 'deleteA'>;
export type DnsDeps = { config?: DirectCertConfig; dns?: Dns; sleep?: (ms: number) => Promise<void>; attempts?: number; region?: string; lane?: string };
const dnsFor = (c: Extract<DirectCertConfig, { ok: true }>, deps: DnsDeps): Dns => deps.dns ?? makeCloudflareDns({ token: c.token, zone: c.zone, suffix: c.suffix });

/** `f`, up to `attempts` times, 1 s then 4 s then 16 s apart. */
async function retried<T>(f: () => Promise<T>, deps: DnsDeps): Promise<T> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = Math.max(1, deps.attempts ?? 3);
  for (let i = 1; ; i++) {
    try { return await f(); } catch (e) {
      if (i >= attempts) throw e;
      await sleep(1000 * 4 ** (i - 1));
    }
  }
}

/**
 * A host left the fleet. Its A record goes FIRST, retried; only once it is gone does the row that
 * says it exists. 'none': the host never had a direct name here. 'kept': the record could not be
 * removed (no DNS configuration, or Cloudflare kept failing): the row stays, and the region's
 * reconciler removes both once it can. Never throws.
 */
export async function forgetDirectHost(hostId: string, deps: DnsDeps = {}): Promise<'removed' | 'kept' | 'none'> {
  const rec = await readCertRecord(hostId).catch(() => null);
  if (!rec) return 'none';
  const config = deps.config ?? directCertConfig();
  const label = directHostLabel(hostId);
  if (label && config.ok) {
    try {
      const removed = await retried(() => dnsFor(config, deps).removeA(directWildcard(label, config.suffix)), deps);
      if (removed) console.log(`[direct-cert] ${hostId}: removed ${removed} A record(s) for ${directWildcard(label, config.suffix)}`);
    } catch (e) {
      console.error(`[direct-cert] ${hostId}: its A record could not be removed (${(e as Error).message.slice(0, 200)}): the row stays, the reconciler retries`);
      return 'kept';
    }
  } else if (label) {
    console.error(`[direct-cert] ${hostId}: its A record ${rec.name} cannot be removed without DNS configuration (${config.ok ? '' : config.why}): the row stays, the reconciler removes both once configured`);
    return 'kept';
  }
  await db.execute(sql`DELETE FROM region_state WHERE key = ${CERT_KEY_PREFIX + hostId}`);
  return 'removed';
}

/**
 * The host registered (api/hosts.ts): if it has a direct name and its address changed, the A record
 * follows at once, and the row with it, so direct URLs (certServes) wait for the record. Never throws.
 */
export async function followHostAddress(hostId: string, deps: DnsDeps = {}): Promise<'moved' | 'unchanged' | 'none' | 'failed'> {
  try {
    const rec = await readCertRecord(hostId);
    if (!rec || rec.status !== 'issued') return 'none';
    const [host] = await db.select({ ip: hosts.publicIp }).from(hosts).where(eq(hosts.id, hostId)).limit(1);
    if (!host?.ip || host.ip === rec.ip) return 'unchanged';
    const config = deps.config ?? directCertConfig();
    if (!config.ok) { console.error(`[direct-cert] ${hostId}: address changed to ${host.ip} but DNS is not configured (${config.why})`); return 'failed'; }
    await retried(() => dnsFor(config, deps).upsertA(rec.name, host.ip!, directRecordComment(tagFor(hostId, config.suffix, deps))), deps);
    await writeCertRecord(hostId, { ...rec, ip: host.ip });
    console.log(`[direct-cert] ${hostId}: ${rec.name} moved to ${host.ip}`);
    return 'moved';
  } catch (e) {
    console.error(`[direct-cert] ${hostId}: moving its A record failed (${(e as Error).message.slice(0, 200)}); the reconciler retries`);
    return 'failed';
  }
}

export const DIRECT_DNS_RECONCILE_MS = 2 * 60_000;
/** At most this many records deleted in one pass: a bug or an empty read never wipes the zone. */
export const RECONCILE_MAX_DELETES = 20;

export type ReconcileResult = { deleted: string[]; moved: string[]; created: string[]; forgotten: string[]; foreign: number; untagged: number; odd: number; skipped?: string };

/**
 * One pass over the direct zone, for this lane, region and suffix. A record is this CP's only when
 * its comment names all three (another lane's suffix can equal or sit under this one's); every other
 * record is counted and never touched, and so is one of this CP's that is not exactly a host's
 * wildcard, one label under the suffix. Of this CP's:
 *   - a host that no longer exists, or has no address: the record is deleted;
 *   - a host whose address differs: the record is moved, and its row with it;
 * then a host with an issued certificate of this suffix and no record gets one again, and rows of
 * hosts that no longer exist are forgotten (record first, forgetDirectHost).
 */
export async function reconcileDirectDns(deps: DnsDeps = {}): Promise<ReconcileResult> {
  const out: ReconcileResult = { deleted: [], moved: [], created: [], forgotten: [], foreign: 0, untagged: 0, odd: 0 };
  const config = deps.config ?? directCertConfig();
  if (!config.ok) return { ...out, skipped: config.why };
  const me = tagFor('', config.suffix, deps);
  const hostRows = rowsOf(await db.execute(sql`SELECT id, public_ip FROM hosts`)) as { id: string; public_ip: string | null }[];
  if (!hostRows.length) return { ...out, skipped: 'no hosts read: nothing is deleted on an empty answer' };
  const byId = new Map(hostRows.map((h) => [h.id, h.public_ip]));
  const dns = dnsFor(config, deps);
  const records: DnsRecord[] = await dns.listA();
  const present = new Set(records.map((r) => r.name.toLowerCase()));
  for (const r of records) {
    const tag = parseRecordComment(r.comment);
    if (!tag) { out.untagged++; continue; }
    if (tag.lane !== me.lane || tag.region !== me.region || tag.suffix !== config.suffix) { out.foreign++; continue; }
    const label = directHostLabel(tag.hostId);
    // Exactly the tagged host's wildcard, one label under the suffix; anything else is skipped.
    if (!label || r.name.toLowerCase() !== directWildcard(label, config.suffix)) { out.odd++; continue; }
    const ip = byId.get(tag.hostId);
    if (!ip) {
      if (out.deleted.length >= RECONCILE_MAX_DELETES) continue;
      await dns.deleteA(r);
      out.deleted.push(r.name);
      console.log(`[direct-cert] reconcile: deleted ${r.name} → ${r.content} (host ${tag.hostId} ${ip === undefined ? 'is gone' : 'has no address'})`);
    } else if (r.content !== ip) {
      await dns.upsertA(r.name, ip, directRecordComment({ ...me, hostId: tag.hostId }));
      const rec = await readCertRecord(tag.hostId);
      if (rec) await writeCertRecord(tag.hostId, { ...rec, ip });
      out.moved.push(r.name);
      console.log(`[direct-cert] reconcile: moved ${r.name} ${r.content} → ${ip}`);
    }
  }
  const rows = rowsOf(await db.execute(sql`SELECT key, value FROM region_state WHERE key LIKE ${CERT_KEY_PREFIX + '%'}`)) as { key: string; value: unknown }[];
  for (const { key, value } of rows) {
    const hostId = key.slice(CERT_KEY_PREFIX.length);
    if (!byId.has(hostId)) {
      if ((await forgetDirectHost(hostId, { ...deps, config, dns })) === 'removed') out.forgotten.push(hostId);
      continue;
    }
    // An issued certificate for this suffix whose record is missing (deleted by hand, or by an
    // earlier reconciler): the host's name points nowhere until it is made again.
    const rec = (typeof value === 'string' ? JSON.parse(value) : value) as CertRecord | null;
    const label = directHostLabel(hostId);
    const ip = byId.get(hostId);
    if (!rec || rec.status !== 'issued' || !label || !ip || rec.name !== directWildcard(label, config.suffix) || present.has(rec.name)) continue;
    await dns.upsertA(rec.name, ip, directRecordComment({ ...me, hostId }));
    if (rec.ip !== ip) await writeCertRecord(hostId, { ...rec, ip });
    out.created.push(rec.name);
    console.log(`[direct-cert] reconcile: re-created ${rec.name} → ${ip}`);
  }
  if (out.untagged || out.odd) console.warn(`[direct-cert] reconcile: ${out.untagged} untagged and ${out.odd} unexpected record(s) under ${config.suffix}: left alone`);
  return out;
}

let reconciling = false;
/** The region leader's loop (server.ts): a pass every DIRECT_DNS_RECONCILE_MS while it leads. */
export function startDirectDnsReconciler(isLeader: () => boolean): void {
  const tick = async () => {
    if (reconciling || !isLeader()) return;
    reconciling = true;
    try {
      const r = await reconcileDirectDns();
      if (r.deleted.length || r.moved.length || r.forgotten.length) console.log(`[direct-cert] reconcile: ${JSON.stringify(r)}`);
    } catch (e) {
      console.error(`[direct-cert] reconcile failed: ${(e as Error).message.slice(0, 300)}`);
    } finally { reconciling = false; }
  };
  const t = setInterval(() => { void tick(); }, DIRECT_DNS_RECONCILE_MS);
  t.unref?.();
  void tick();
}

/** The host's direct name is usable now: a certificate issued for it with more than a day left,
 *  for the host's current address (PR 3 offers direct URLs only then). */
export function certServes(rec: CertRecord | null, hostIp: string | null, now = Date.now()): boolean {
  return !!rec && rec.status === 'issued' && !!rec.certificate && !!hostIp && rec.ip === hostIp && Date.parse(rec.not_after ?? '') - now > 24 * 3600_000;
}
