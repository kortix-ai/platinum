// THE DIRECT LISTENER'S CERTIFICATE, KEPT CURRENT BY THE EDGE ITSELF (directRouting.ts).
//
// One wildcard per host, `*.<host label>.<suffix>`, issued by the control plane through ACME DNS-01
// (apps/api/src/directCert.ts): the CP holds the DNS token and the ACME account, the host never
// does. The key is the host's: made here (csr.ts), written 0600 beside the certificate, never sent.
// What crosses the host channel is the CSR (to the CP) and the certificate (back).
//
//   check()  the certificate on disk names this host's wildcard and has more than RENEW_BEFORE_MS
//            left: nothing to do. Otherwise a key and CSR are made (once: a pending one is reused
//            until it is answered, so the CP can match the request it already ordered) and sent to
//            POST /internal/hosts/self/direct-cert. 202: the CP is ordering; asked again at the
//            next check. 200: the certificate, accepted only when it is for this key and this
//            name, is installed: key, then certificate, each written to a temporary file and
//            renamed, and the listener is told (it binds the new pair beside the old one).
//   Anything else (issuance off, no DNS token, a refusal): said once per answer, tried again later.
//
// A certificate that does not match the key, or names anything else, is never installed: the CP is
// trusted to order, not to choose what this host serves.

import { X509Certificate, createPrivateKey, createPublicKey } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { newHostKey, spkiSha256, toB64u } from './csr';

export const RENEW_BEFORE_MS = 30 * 24 * 3600_000;

export type CertState = { name: string; notAfter: number; spki: string } | null;

/** What the certificate at `certFile` is: its wildcard name (when it is exactly one), expiry and key. */
export function readCertState(certFile: string): CertState {
  try {
    const pem = readFileSync(certFile, 'utf8');
    const c = new X509Certificate(pem);
    const names = (c.subjectAltName ?? '').split(',').map((s) => s.trim()).filter((s) => s.startsWith('DNS:')).map((s) => s.slice(4));
    return { name: names.length === 1 ? names[0]! : '', notAfter: Date.parse(c.validTo), spki: spkiSha256(c.publicKey) };
  } catch { return null; }
}

function writeAtomic(path: string, data: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

export function makeDirectCertManager(deps: {
  certFile: string; keyFile: string; name: string;
  cpBase: string; cpToken: string;
  fetchImpl?: typeof fetch; now?: () => number; log?: (l: string) => void;
  /** Told after a new pair is on disk (the listener rebinds). */
  onInstalled?: () => void;
}) {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((l: string) => console.log(l));
  const doFetch = deps.fetchImpl ?? fetch;
  const pendingFile = `${deps.keyFile}.pending`;
  let lastSaid = '';
  const say = (l: string) => { if (l !== lastSaid) { lastSaid = l; log(l); } };

  /** The key and CSR in flight: made once, reused until answered. */
  function pending(): { privatePem: string; csr: string; spki: string } {
    if (existsSync(pendingFile)) {
      try {
        const privatePem = readFileSync(pendingFile, 'utf8');
        const p = JSON.parse(readFileSync(`${pendingFile}.csr`, 'utf8')) as { csr: string; name: string };
        const spki = spkiSha256(createPublicKey(createPrivateKey(privatePem)));
        if (p.name === deps.name && typeof p.csr === 'string') return { privatePem, csr: p.csr, spki };
      } catch {}
    }
    const k = newHostKey(deps.name);
    writeAtomic(pendingFile, k.privatePem, 0o600);
    writeAtomic(`${pendingFile}.csr`, JSON.stringify({ name: deps.name, csr: toB64u(k.csrDer) }), 0o600);
    return { privatePem: k.privatePem, csr: toB64u(k.csrDer), spki: k.spkiSha256 };
  }

  /** One pass (module comment). What happened, for the log and the tests. */
  async function check(): Promise<'current' | 'pending' | 'installed' | 'refused' | 'unavailable'> {
    const cur = readCertState(deps.certFile);
    if (cur && cur.name === deps.name && cur.notAfter - now() > RENEW_BEFORE_MS) return 'current';
    const p = pending();
    let res: Response;
    try {
      res = await doFetch(`${deps.cpBase}/internal/hosts/self/direct-cert`, {
        method: 'POST',
        headers: { authorization: `Bearer ${deps.cpToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: deps.name, csr: p.csr }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e: any) {
      say(`[edge-direct] certificate: control plane unreachable (${e?.message ?? e}); trying again later`);
      return 'unavailable';
    }
    const body = await res.json().catch(() => null) as { certificate?: string; status?: string; reason?: string } | null;
    if (res.status === 202) { say(`[edge-direct] certificate for ${deps.name}: the control plane is ordering it`); return 'pending'; }
    if (res.status !== 200 || typeof body?.certificate !== 'string') {
      say(`[edge-direct] certificate for ${deps.name} refused: ${res.status} ${String(body?.reason ?? '').slice(0, 120)}`);
      return 'refused';
    }
    const got = (() => {
      try {
        const c = new X509Certificate(body.certificate!);
        const names = (c.subjectAltName ?? '').split(',').map((s) => s.trim());
        return { spki: spkiSha256(c.publicKey), names, notAfter: Date.parse(c.validTo) };
      } catch { return null; }
    })();
    if (!got || got.spki !== p.spki || got.names.join(',') !== `DNS:${deps.name}` || !(got.notAfter > now())) {
      say(`[edge-direct] certificate for ${deps.name} NOT installed: it is not for this host's key and name`);
      return 'refused';
    }
    // Key first: a reader between the two renames sees a pair that does not match, which the
    // listener refuses (the old pair keeps serving), never a certificate for a key it lacks.
    writeAtomic(deps.keyFile, p.privatePem, 0o600);
    writeAtomic(deps.certFile, body.certificate!, 0o644);
    try { unlinkSync(pendingFile); unlinkSync(`${pendingFile}.csr`); } catch {}
    lastSaid = '';
    log(`[edge-direct] certificate for ${deps.name} installed, valid until ${new Date(got.notAfter).toISOString()}`);
    deps.onInstalled?.();
    return 'installed';
  }

  return { check };
}
