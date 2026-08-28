// Shared Volume host compatibility contract.
//
// The fingerprint deliberately excludes credentials. It binds only the four
// non-secret values that decide which object namespace a host mounts. A host
// with valid credentials for a different bucket/prefix is not compatible: it
// would present an empty or wrong filesystem while the CP reported success.

import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { hosts } from './db/schema';
import { sharedVolumeS3Cfg, type SharedVolumeS3Cfg } from './sharedVolumeStorage';

export const SHARED_VOLUME_HOST_WIRE_VERSION = 1;
export const SHARED_VOLUME_WRITE_GATEWAY_WIRE_VERSION = 1;
export const SHARED_VOLUME_WRITE_GATEWAY_ATTACHMENT_SPOOL_BYTES = 1_073_741_824;
export const SHARED_VOLUME_WRITE_GATEWAY_PART_MAX_BYTES = 268_435_456;
export const SHARED_VOLUME_WRITE_GATEWAY_HOST_SPOOL_BYTES = 4_294_967_296;
export const SHARED_VOLUME_WRITE_GATEWAY_HOST_MAX_UPLOADS = 8;

export function canonicalSharedVolumeEndpoint(endpoint: string): string | null {
  const raw = endpoint.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      || parsed.username || parsed.password || !parsed.hostname || parsed.search || parsed.hash) return null;
    const scheme = parsed.protocol.toLowerCase();
    // WHATWG URL keeps brackets in `.hostname` for IPv6, while Go net/url and
    // Python urllib expose the bare address. Strip before applying the one
    // canonical bracket pair shared by all three implementations.
    const parsedHostname = parsed.hostname.toLowerCase();
    const hostname = parsedHostname.startsWith('[') && parsedHostname.endsWith(']')
      ? parsedHostname.slice(1, -1)
      : parsedHostname;
    const host = hostname.includes(':') ? `[${hostname}]` : hostname;
    const defaultPort = (scheme === 'https:' && parsed.port === '443') || (scheme === 'http:' && parsed.port === '80');
    const port = parsed.port && !defaultPort ? `:${parsed.port}` : '';
    const path = parsed.pathname.replace(/\/+$/g, '');
    return `${scheme}//${host}${port}${path}`;
  } catch {
    return null;
  }
}

/** Stable SHA-256 over length-framed UTF-8 fields; no secret enters the input. */
export function sharedVolumeConfigFingerprintFromCfg(cfg: Pick<SharedVolumeS3Cfg, 'endpoint' | 'region' | 'bucket' | 'prefix'>): string | null {
  const endpoint = canonicalSharedVolumeEndpoint(cfg.endpoint);
  if (!endpoint) return null;
  const fields = [endpoint, cfg.region.trim(), cfg.bucket.trim(), cfg.prefix.replace(/^\/+|\/+$/g, '')];
  if (fields.some((field) => !field || field.includes('\0'))) return null;
  const framed = fields.map((field) => `${new TextEncoder().encode(field).byteLength}:${field}`).join('|');
  return createHash('sha256').update(framed, 'utf8').digest('hex');
}

export function configuredSharedVolumeFingerprint(env: Record<string, string | undefined> = process.env): string | null {
  const cfg = sharedVolumeS3Cfg(env);
  return cfg ? sharedVolumeConfigFingerprintFromCfg(cfg) : null;
}

export type SharedVolumeHostCapability = {
  sharedVolumeV?: number | null;
  sharedVolumeConfigFingerprint?: string | null;
  sharedVolumeWriteGatewayV?: number | null;
  sharedVolumeWriteGatewayFingerprint?: string | null;
};

export function sharedVolumeWriteGatewayFingerprint(storageFingerprint: string | null): string | null {
  if (!storageFingerprint || !/^[0-9a-f]{64}$/.test(storageFingerprint)) return null;
  const material = `sv-write-gateway-v=1|storage=${storageFingerprint}|loopback=1|virtual-multipart=1|vfs=off|upload-cutoff=0|transfers=1|upload-concurrency=1|attachment-spool=${SHARED_VOLUME_WRITE_GATEWAY_ATTACHMENT_SPOOL_BYTES}|part-max=${SHARED_VOLUME_WRITE_GATEWAY_PART_MAX_BYTES}|host-spool=${SHARED_VOLUME_WRITE_GATEWAY_HOST_SPOOL_BYTES}|host-uploads=${SHARED_VOLUME_WRITE_GATEWAY_HOST_MAX_UPLOADS}`;
  return createHash('sha256').update(material, 'utf8').digest('hex');
}

export function hostSupportsSharedVolumeWriteGateway(
  host: SharedVolumeHostCapability | null | undefined,
  storageFingerprint: string | null,
): boolean {
  const expected = sharedVolumeWriteGatewayFingerprint(storageFingerprint);
  return !!expected
    && hostSupportsSharedVolumeConfig(host, storageFingerprint)
    && host?.sharedVolumeWriteGatewayV === SHARED_VOLUME_WRITE_GATEWAY_WIRE_VERSION
    && host?.sharedVolumeWriteGatewayFingerprint === expected;
}

export type SharedVolumeStorageBinding = {
  storageConfigFingerprint?: string | null;
};

export function sharedVolumeStorageBindingMatches(
  volume: SharedVolumeStorageBinding | null | undefined,
  expectedFingerprint: string | null,
): boolean {
  return !!expectedFingerprint && volume?.storageConfigFingerprint === expectedFingerprint;
}

export function hostSupportsSharedVolumeConfig(
  host: SharedVolumeHostCapability | null | undefined,
  expectedFingerprint: string | null,
): boolean {
  return !!expectedFingerprint
    // This is a wire protocol, not a minimum feature tier.  A future version
    // must be explicitly reviewed before it can receive an attachment.
    && host?.sharedVolumeV === SHARED_VOLUME_HOST_WIRE_VERSION
    && host?.sharedVolumeConfigFingerprint === expectedFingerprint;
}

/** SQL gate shared by free-choice and named-host placement. */
export function sharedVolumeHostSqlGate(expectedFingerprint: string | null) {
  if (!expectedFingerprint) return sql`false`;
  return sql`${hosts.sharedVolumeV} = ${SHARED_VOLUME_HOST_WIRE_VERSION}
    AND ${hosts.sharedVolumeConfigFingerprint} = ${expectedFingerprint}`;
}

/** Placement gate for the enabled RW datapath. RO callers deliberately use
 * only sharedVolumeHostSqlGate so legacy compatible RO capacity is preserved. */
export function sharedVolumeWriteGatewayHostSqlGate(storageFingerprint: string | null) {
  const gatewayFingerprint = sharedVolumeWriteGatewayFingerprint(storageFingerprint);
  if (!gatewayFingerprint) return sql`false`;
  return sql`${sharedVolumeHostSqlGate(storageFingerprint)}
    AND ${hosts.sharedVolumeWriteGatewayV} = ${SHARED_VOLUME_WRITE_GATEWAY_WIRE_VERSION}
    AND ${hosts.sharedVolumeWriteGatewayFingerprint} = ${gatewayFingerprint}`;
}
