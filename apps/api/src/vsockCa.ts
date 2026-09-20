// Where this control plane keeps the vsock trust bundle: the PEM file every
// host's self-signed :18048 certificate is appended to by POST
// /internal/hosts/:id/vsock-cert, and the file the CP's TLS client pins.
//
// It used to exist only if an operator set PT_VSOCK_PROXY_CA. A fresh control
// plane without it answered every host's cert publish with 503 "CP has no
// PT_VSOCK_PROXY_CA configured" — and a host whose cert is not pinned registers,
// heartbeats and is never scheduled, which is indistinguishable from a healthy
// idle host on every dashboard we have. Seen on the first US control plane.
//
// Leaf module (no imports) so api/hosts.ts and invmAgent.ts can share it
// without a cycle.
import { existsSync, mkdirSync, closeSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_VSOCK_CA_PATH = '/etc/platinum/vsock-ca.pem';

/** The bundle path: PT_VSOCK_PROXY_CA when set, else the default. Never empty. */
export function vsockCaPath(): string {
  const p = process.env.PT_VSOCK_PROXY_CA?.trim();
  return p || DEFAULT_VSOCK_CA_PATH;
}

/**
 * Make sure the bundle file exists (empty is fine: "trust nobody yet"), so the
 * first host's publish appends to a file rather than failing on a missing
 * directory. Best effort — a read-only filesystem or a non-root CP logs and
 * moves on; the publish route reports the real error then.
 */
export function ensureVsockCaFile(): void {
  const p = vsockCaPath();
  try {
    if (existsSync(p)) return;
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    closeSync(openSync(p, 'a', 0o600));
    console.log(`[vsock] created empty trust bundle at ${p} — hosts append their certs via /vsock-cert`);
  } catch (e: any) {
    console.warn(`[vsock] could not create trust bundle at ${p}: ${e?.message ?? e} — set PT_VSOCK_PROXY_CA to a writable path`);
  }
}
