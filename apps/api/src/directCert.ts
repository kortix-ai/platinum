// A HOST'S DIRECT-ROUTING CERTIFICATE AND DNS NAME, ISSUED BY THE CONTROL PLANE.
//
// The host edge (apps/edge/src/directCert.ts) makes its own key and sends a CSR for exactly
// `*.<host label>.h.<PT_SBX_DOMAIN>` to POST /internal/hosts/self/direct-cert with the host's key.
// This module answers it:
//
//   - 403 direct-certs-off unless flags.direct_routing_certs; 503 direct-certs-unconfigured
//     without PT_CLOUDFLARE_DNS_TOKEN (and so on: directCertConfig says which);
//   - a CSR for any other name is refused: a host asks for its own wildcard and nothing else;
//   - the certificate on record for that host, for the same key, with more than 30 days left:
//     200 with it (and the A record moved if the host's address changed);
//   - otherwise this process claims the host's order (one at a time, region-wide, through a
//     conditional upsert of its region_state row) and answers 202; the order runs in the
//     background: the DNS-only A record `*.<label>.h.<domain>` → the host's public address, then
//     ACME DNS-01 (acme.ts) with the TXT record up only while the authorization needs it, finalized
//     with the host's CSR. The certificate is kept only if it names that wildcard and that key.
//
// The private key is never here: a certificate is public, and is all the row holds. At most
// ORDERS_PER_DAY orders per host per day (Let's Encrypt allows 5 for one name set a week). A host
// deleted from the fleet (api/cluster.ts) loses its A record and its row (forgetDirectHost).

import { createECDH, createHash, createPrivateKey, hkdfSync, X509Certificate, type KeyObject } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db/client';
import { hosts } from './db/schema';
import { cfgBool, K } from './config';
import { accountKeyFromPem, LETS_ENCRYPT, makeAcme, type Dns01 } from './acme';
import { makeCloudflareDns, waitForTxt } from './cloudflareDns';
import { directHostLabel, directSuffix, directWildcard } from '../../edge/src/directRouting';

export const CERT_KEY_PREFIX = 'edge.direct.cert.';
export const RENEW_BEFORE_MS = 30 * 24 * 3600_000;
export const ORDER_STALE_MS = 15 * 60_000;
export const ORDERS_PER_DAY = 3;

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
  const suffix = directSuffix(env.PT_SBX_DOMAIN ?? '');
  if (!suffix) return { ok: false, why: 'PT_SBX_DOMAIN is unset' };
  const token = env.PT_CLOUDFLARE_DNS_TOKEN?.trim();
  if (!token) return { ok: false, why: 'PT_CLOUDFLARE_DNS_TOKEN is unset' };
  let accountKey: KeyObject | null = null;
  try { accountKey = acmeAccountKey(env); } catch (e) { return { ok: false, why: `PT_ACME_ACCOUNT_KEY: ${(e as Error).message}` }; }
  if (!accountKey) return { ok: false, why: 'no ACME account key (PT_ACME_ACCOUNT_KEY, or PT_SECRETS_KEY to derive one)' };
  const zone = env.PT_CLOUDFLARE_ZONE?.trim() || suffix.split('.').slice(-2).join('.');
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
  moveA?: (name: string, ip: string, config: Extract<DirectCertConfig, { ok: true }>) => Promise<void>;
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
        await (deps.moveA ?? ((n, ip, c) => makeCloudflareDns({ token: c.token, zone: c.zone, suffix: c.suffix }).upsertA(n, ip).then(() => {})))(name, host.ip, config);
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
export async function issueWith(a: { name: string; ip: string; csr: Uint8Array; config: Extract<DirectCertConfig, { ok: true }> }): Promise<string> {
  const dns = makeCloudflareDns({ token: a.config.token, zone: a.config.zone, suffix: a.config.suffix });
  await dns.upsertA(a.name, a.ip);
  const acme = makeAcme({ directoryUrl: a.config.directoryUrl, accountKey: a.config.accountKey, contact: a.config.contact, log: (l) => console.warn(l) });
  return acme.issue(a.name, a.csr, {
    present: async (c: Dns01) => {
      await dns.addTxt(c.txtName, c.value);
      if (!(await waitForTxt(c.txtName, c.value, { zone: a.config.zone }))) throw new Error(`${c.txtName} not served by the ${a.config.zone} nameservers after 90 s`);
    },
    cleanup: async (c: Dns01) => { await dns.removeTxt(c.txtName, c.value); },
  });
}

/** A host left the fleet: its A record and its certificate row go too (best effort, logged). */
export async function forgetDirectHost(hostId: string, config: DirectCertConfig = directCertConfig()): Promise<void> {
  const label = directHostLabel(hostId);
  await db.execute(sql`DELETE FROM region_state WHERE key = ${CERT_KEY_PREFIX + hostId}`);
  if (!label || !config.ok) return;
  const removed = await makeCloudflareDns({ token: config.token, zone: config.zone, suffix: config.suffix }).removeA(directWildcard(label, config.suffix));
  if (removed) console.log(`[direct-cert] ${hostId}: removed ${removed} A record(s) for ${directWildcard(label, config.suffix)}`);
}

/** The host's direct name is usable now: a certificate issued for it with more than a day left,
 *  for the host's current address (PR 3 offers direct URLs only then). */
export function certServes(rec: CertRecord | null, hostIp: string | null, now = Date.now()): boolean {
  return !!rec && rec.status === 'issued' && !!rec.certificate && !!hostIp && rec.ip === hostIp && Date.parse(rec.not_after ?? '') - now > 24 * 3600_000;
}
