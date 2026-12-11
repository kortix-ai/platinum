// The control plane's legs to metad over TLS: the file API (PT_SHAREDFS_FILES_URL, :7602), which
// carries customer file bytes, and the alert poller's /stats (PT_ALERT_SHAREDFS_METAD_STATS, :7601).
// The Go side is hosts/sharedfs/internal/sfstls; its package comment has the trust model.
//
// An https:// address is reached over TLS verified against PT_SHAREDFS_TLS_PINS: the lane's metad
// certificates (PEM), inline or as a file path. Each is self-signed for SHAREDFS_TLS_NAME (under
// .invalid, which no public CA issues), and the pins are the only trust anchors (`ca`). The name is
// the SNI and the name checked, and the certificate the metad presents must be one of the pins byte
// for byte (its SHA-256), so a pinned key cannot vouch for another certificate it signs.
//
// An https:// address with no usable pins is never tried in clear and never against the public CAs:
// the call fails (sharedfsTlsFor throws). An http:// address is plaintext, as before; a metad that runs
// `-tls require` refuses it.
//
// Bun: checkServerIdentity must THROW to refuse (a returned Error is ignored by Bun 1.3.14), and it
// replaces the default name check, so it checks the name too.

import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const SHAREDFS_TLS_NAME = 'metad.sharedfs.pt.invalid';

export type SfsPins = { ca: string; fingerprints: Set<string> };
export type SfsFetchTls = {
  ca: string;
  serverName: string;
  rejectUnauthorized: true;
  checkServerIdentity: (host: string, cert: { subjectaltname?: string; fingerprint256?: string }) => undefined;
};

/** Parse a pins bundle: CERTIFICATE blocks only, each for SHAREDFS_TLS_NAME and CA:TRUE. Throws why not. */
export function parseSfsPins(pem: string): SfsPins {
  const text = pem.includes('\\n') && !pem.includes('\n') ? pem.replace(/\\n/g, '\n') : pem;
  const blocks = [...text.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g)];
  if (blocks.length === 0) throw new Error('no certificate');
  const fingerprints = new Set<string>();
  const certs: string[] = [];
  for (const [block, type] of blocks) {
    if (type !== 'CERTIFICATE') throw new Error(`a ${type} block: a pins file holds certificates only`);
    const c = new X509Certificate(block);
    const names = (c.subjectAltName ?? '').split(',').map((s) => s.trim());
    if (!names.includes(`DNS:${SHAREDFS_TLS_NAME}`)) throw new Error(`certificate ${c.fingerprint256.slice(0, 23)} is not for ${SHAREDFS_TLS_NAME}`);
    // OpenSSL takes a depth-0 self-signed anchor only when it is a CA (`pt-sharedfs tls-cert` makes it so)
    if (!c.ca) throw new Error(`certificate ${c.fingerprint256.slice(0, 23)} is not CA:TRUE, so it cannot be a trust anchor here`);
    fingerprints.add(c.fingerprint256);
    certs.push(block);
  }
  return { ca: certs.join('\n'), fingerprints };
}

let loaded: { raw: string; pins: SfsPins | null; error: string | null } | null = null;
const warned = new Set<string>();

/** PT_SHAREDFS_TLS_PINS parsed (inline PEM or a file path), or why it cannot be used. Cached per value. */
export function sfsPins(env: Record<string, string | undefined> = process.env): { pins: SfsPins } | { error: string } {
  const raw = (env.PT_SHAREDFS_TLS_PINS ?? '').trim();
  if (!loaded || loaded.raw !== raw) {
    let pins: SfsPins | null = null;
    let error: string | null = null;
    if (!raw) error = 'PT_SHAREDFS_TLS_PINS is unset';
    else {
      try {
        pins = parseSfsPins(raw.startsWith('-----BEGIN') ? raw : readFileSync(raw, 'utf8'));
      } catch (e) {
        error = `PT_SHAREDFS_TLS_PINS: ${(e as Error)?.message ?? e}`;
      }
    }
    loaded = { raw, pins, error };
  }
  return loaded.pins ? { pins: loaded.pins } : { error: loaded.error! };
}

/** The fetch `tls` option that accepts exactly these pins. */
export function sfsFetchTls(pins: SfsPins): SfsFetchTls {
  return {
    ca: pins.ca,
    serverName: SHAREDFS_TLS_NAME,
    rejectUnauthorized: true,
    checkServerIdentity(_host, cert) {
      const names = (cert?.subjectaltname ?? '').split(',').map((s) => s.trim());
      if (!names.includes(`DNS:${SHAREDFS_TLS_NAME}`)) throw new Error(`metad certificate is not for ${SHAREDFS_TLS_NAME}`);
      if (!cert?.fingerprint256 || !pins.fingerprints.has(cert.fingerprint256)) {
        throw new Error(`metad certificate ${String(cert?.fingerprint256 ?? '').slice(0, 23)} is not pinned (PT_SHAREDFS_TLS_PINS)`);
      }
      return undefined;
    },
  };
}

/**
 * The extra fetch options for a call to `url`: `{}` for http://, `{ tls }` for https://. Throws for an
 * https:// address without usable pins, so the call fails instead of going out unverified.
 */
export function sharedfsTlsFor(url: string, env: Record<string, string | undefined> = process.env): { tls?: SfsFetchTls } {
  if (!/^https:\/\//i.test(url)) return {};
  const p = sfsPins(env);
  if ('error' in p) {
    const msg = `shared volume service ${new URL(url).host}: an https:// address needs pins; ${p.error}`;
    if (!warned.has(msg)) {
      warned.add(msg);
      console.error(`[sharedfs-tls] ${msg} (calls to it fail; none goes out unverified)`);
    }
    throw new Error(msg);
  }
  return { tls: sfsFetchTls(p.pins) };
}

/** Test seam: forget the parsed pins and the warnings. */
export function __resetSfsTlsForTests(): void {
  loaded = null;
  warned.clear();
}
