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
// With PT_SHAREDFS_TLS_PINS set, every address is reached over TLS: an http:// one is upgraded to
// https:// (sfsUpgradeUrl, as the Go clients do), so a list that still names one, or a failover to it,
// never sends the bearer (the secret that keys every volume credential) in clear. An https:// address
// with no usable pins is never tried in clear and never against the public CAs: the call fails
// (sharedfsTlsFor throws). Without pins an http:// address is plaintext, as before.
//
// A pins file (a path, not inline PEM) is read again when it changes (stat at most every
// SFS_PINS_RECHECK_MS), so a new metad certificate added before that metad switches to it, or a removed
// one, applies without a restart; a file that turns unreadable or invalid keeps the last good set.
//
// Bun: checkServerIdentity must THROW to refuse (a returned Error is ignored by Bun 1.3.14), and it
// replaces the default name check, so it checks the name too. Bun 1.3.14 also sends the request before
// that check refuses a leaf that merely chains to a pin (measured), so the pinned path refuses to run on
// a Bun older than 1.4 (the control plane runs 1.4.2, infra/deploy-bundle.sh). Such a leaf needs a pinned
// metad's private key, which could impersonate that metad anyway; the guard keeps "exactly the pins" true.

import { X509Certificate } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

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
  // as the Go parser: anything outside the blocks (a half-written file, a torn last block) is refused
  if (text.replace(/-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g, '').trim() !== '') {
    throw new Error('text outside the certificates (a partly written file?)');
  }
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

export const SFS_PINS_RECHECK_MS = 2_000;
let recheckMs = SFS_PINS_RECHECK_MS;
let loaded: { raw: string; pins: SfsPins | null; error: string | null; stat: string; checkedAt: number } | null = null;
const warned = new Set<string>();

/** What tells a pins file changed: inode, size, mtime, and mode and ctime (a chmod that fixes a refused file). */
function fileKey(path: string): string {
  try { const s = statSync(path); return `${s.ino}:${s.size}:${s.mtimeMs}:${s.mode}:${s.ctimeMs}`; } catch (e) { return `error:${(e as Error)?.message}`; }
}

function warnOnce(msg: string): void {
  if (warned.has(msg)) return;
  warned.add(msg);
  console.error(`[sharedfs-tls] ${msg}`);
}

/** Pins are configured: every shared volume service address is reached over TLS. */
export function sfsPinsConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return (env.PT_SHAREDFS_TLS_PINS ?? '').trim() !== '';
}

/** With pins configured, http:// becomes https:// (never a plaintext leg once TLS is on). */
export function sfsUpgradeUrl(url: string, env: Record<string, string | undefined> = process.env): string {
  return sfsPinsConfigured(env) ? url.replace(/^http:\/\//i, 'https://') : url;
}

/** PT_SHAREDFS_TLS_PINS parsed (inline PEM or a file path, read again when it changes), or why it cannot be used. */
export function sfsPins(env: Record<string, string | undefined> = process.env): { pins: SfsPins } | { error: string } {
  const raw = (env.PT_SHAREDFS_TLS_PINS ?? '').trim();
  const inline = raw.startsWith('-----BEGIN');
  const now = Date.now();
  if (loaded && loaded.raw === raw && (inline || !raw || now - loaded.checkedAt < recheckMs)) {
    return loaded.pins ? { pins: loaded.pins } : { error: loaded.error! };
  }
  const stat = inline || !raw ? '' : fileKey(raw);
  if (loaded && loaded.raw === raw && loaded.stat === stat) {
    loaded.checkedAt = now;
    return loaded.pins ? { pins: loaded.pins } : { error: loaded.error! };
  }
  let pins: SfsPins | null = null;
  let error: string | null = null;
  if (!raw) error = 'PT_SHAREDFS_TLS_PINS is unset';
  else {
    try {
      if (!inline) {
        const st = statSync(raw);
        if ((st.mode & 0o022) !== 0) throw new Error(`${raw} is writable by group or others: chmod go-w`);
        const me = process.geteuid?.();
        if (me !== undefined && st.uid !== 0 && st.uid !== me) throw new Error(`${raw} is owned by uid ${st.uid}, not root or this user`);
      }
      pins = parseSfsPins(inline ? raw : readFileSync(raw, 'utf8'));
    } catch (e) {
      error = `PT_SHAREDFS_TLS_PINS: ${(e as Error)?.message ?? e}`;
    }
  }
  if (!pins && loaded && loaded.raw === raw && loaded.pins) {
    // a pins file that turned unreadable or invalid keeps the last good set (never widens trust)
    warnOnce(`${error}; keeping the ${loaded.pins.fingerprints.size} certificate(s) read before`);
    loaded.stat = stat;
    loaded.checkedAt = now;
    return { pins: loaded.pins };
  }
  if (pins && loaded && loaded.raw === raw && loaded.pins) console.log(`[sharedfs-tls] PT_SHAREDFS_TLS_PINS changed: ${pins.fingerprints.size} certificate(s) now`);
  loaded = { raw, pins, error, stat, checkedAt: now };
  return pins ? { pins } : { error: error! };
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
  if (!/^https:\/\//i.test(url)) {
    legs.plain++;
    return {};
  }
  if (!bunKeepsExactPins()) {
    const msg = `shared volume service ${new URL(url).host}: Bun ${bunVersion()} cannot keep the pins exact (needs 1.4 or later)`;
    warnOnce(`${msg} (calls to it fail)`);
    legs.refused++;
    throw new Error(msg);
  }
  const p = sfsPins(env);
  if ('error' in p) {
    const msg = `shared volume service ${new URL(url).host}: an https:// address needs pins; ${p.error}`;
    warnOnce(`${msg} (calls to it fail; none goes out unverified)`);
    legs.refused++;
    throw new Error(msg);
  }
  legs.tls++;
  return { tls: sfsFetchTls(p.pins) };
}

// Calls from this process to metad (file API, /stats) by how they went out: pinned TLS, plaintext, or
// refused before connecting (an https:// address without usable pins, or a Bun that cannot keep them).
const legs = { tls: 0, plain: 0, refused: 0 };

/** /metrics lines (server.ts): whether pins are set, and the legs by scheme. */
export function sharedfsTlsMetricLines(env: Record<string, string | undefined> = process.env): string[] {
  return [
    '# HELP platinum_sharedfs_tls_pins PT_SHAREDFS_TLS_PINS is set on this process (1): every call to metad is TLS pinned to it.',
    '# TYPE platinum_sharedfs_tls_pins gauge',
    `platinum_sharedfs_tls_pins ${sfsPinsConfigured(env) ? 1 : 0}`,
    '# HELP platinum_sharedfs_leg_total Calls from this control plane to metad (file API, /stats) by scheme: tls (pinned), plain, refused (never sent).',
    '# TYPE platinum_sharedfs_leg_total counter',
    `platinum_sharedfs_leg_total{scheme="tls"} ${legs.tls}`,
    `platinum_sharedfs_leg_total{scheme="plain"} ${legs.plain}`,
    `platinum_sharedfs_leg_total{scheme="refused"} ${legs.refused}`,
  ];
}

function bunVersion(): string {
  return (globalThis as { Bun?: { version?: string } }).Bun?.version ?? 'none';
}

/** Bun 1.4 or later (see the top of this file). */
export function bunKeepsExactPins(v = bunVersion()): boolean {
  const m = /^(\d+)\.(\d+)/.exec(v);
  return !!m && (Number(m[1]) > 1 || (Number(m[1]) === 1 && Number(m[2]) >= 4));
}

/** Test seam: forget the parsed pins and the warnings; optionally set the file recheck interval. */
export function __resetSfsTlsForTests(recheck = SFS_PINS_RECHECK_MS): void {
  loaded = null;
  warned.clear();
  recheckMs = recheck;
  legs.tls = legs.plain = legs.refused = 0;
}
