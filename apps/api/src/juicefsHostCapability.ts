import { juicefsNamespace, juicefsEnvironmentEnabled } from './juicefsEnvironment';
// JuiceFS host capability contract.
//
// The control plane deliberately does not know how to mount JuiceFS. It owns
// only deployment enablement, a filesystem display name, and a precomputed
// non-secret bootstrap fingerprint. Metadata URLs/passwords, object-store
// endpoint/credentials, mount/cache paths and discovered UUIDs stay in the
// root-only host carrier. The first verified host bootstrap records the full
// config fingerprint; every scheduler decision thereafter compares that hash.

import { eq, sql } from 'drizzle-orm';
import { hosts, juicefsFilesystemBootstraps, juicefsHostEnrollments } from './db/schema';
import { db } from './db/client';

export const JUICEFS_VOLUME_WIRE_VERSION = 3;
export const JUICEFS_GIT_WIRE_VERSION = 1;
// v2 requires an acknowledged, generation-bound JuiceFS client seal/drain.
// A v1 fsfreeze/syncfs advertisement is not a live-writer checkpoint proof.
export const JUICEFS_SNAPSHOT_WIRE_VERSION = 2;
export const JUICEFS_BOOTSTRAP_WIRE_VERSION = 1;
// v1 accepts `volume.juicefs_usage_batch`: one command carrying many volumes.
// Deliberately its own version rather than a bump of the volume wire, because
// `hostSupportsJuicefs` requires EQUALITY on that one -- bumping it would make
// every not-yet-rolled host ineligible for all JuiceFS work mid-rollout.
export const JUICEFS_USAGE_BATCH_WIRE_VERSION = 1;
// v1 serves /v1/volume-files/<volume>/<op> on the host's :18048 proxy: direct
// file operations confined to one volume's `live` directory. v2 adds the
// mpu-* multipart upload operations. The gateway is additive, so it is gated
// on a MINIMUM version per operation: a v1 host keeps serving single-request
// transfers while the fleet rolls to v2. v3 serves the volumes API:
// volume create/resize/delete, recursive listing, ranged reads, multi-source
// copy and create-only batch uploads; every volumes API operation requires it.
export const JUICEFS_FILE_GATEWAY_WIRE_VERSION = 3;
export const JUICEFS_FILE_GATEWAY_MIN_WIRE_VERSION = 1;
export const JUICEFS_FILE_GATEWAY_MULTIPART_WIRE_VERSION = 2;
export const JUICEFS_FILE_GATEWAY_VOLUMES_WIRE_VERSION = 3;

const Hash = /^[0-9a-f]{64}$/;


/** CP-safe carrier input. This must be precomputed by the host-only carrier
 * renderer from the complete non-secret mount identity; the API process never
 * parses a metadata URL or object-store coordinate. */
export function juicefsBootstrapConfigFingerprint(env: Record<string, string | undefined> = process.env): string | null {
  if (!juicefsEnvironmentEnabled(env)) return null;
  const filesystemName = env.PT_JUICEFS_FILESYSTEM_NAME?.trim() ?? '';
  const fingerprint = env.PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT?.trim().toLowerCase() ?? '';
  if (!filesystemName || /[\r\n\0]/.test(filesystemName) || !Hash.test(fingerprint)) return null;
  return fingerprint;
}

/** Kept as a narrow non-secret helper for callers/tests. A scheduler must use
 * `readyJuicefsConfigFingerprint`, because the full value is host-discovered
 * and stored only after the one-winner format/bootstrap receipt succeeds. */
export function juicefsConfigFingerprint(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.PT_JUICEFS_CONFIG_FINGERPRINT?.trim().toLowerCase() ?? '';
  return Hash.test(value) ? value : null;
}

/** Ready bootstrap is the durable handoff from the host-only carrier. No raw
 * location, credential, role, UUID env value, or filesystem path is accepted
 * from the CP process. */
export async function readyJuicefsConfigFingerprint(): Promise<string | null> {
  const expectedBootstrapFingerprint = juicefsBootstrapConfigFingerprint();
  if (!expectedBootstrapFingerprint) return null;
  const [row] = await db.select({
    state: juicefsFilesystemBootstraps.state,
    filesystemUuid: juicefsFilesystemBootstraps.filesystemUuid,
    bootstrapConfigFingerprint: juicefsFilesystemBootstraps.bootstrapConfigFingerprint,
    configFingerprint: juicefsFilesystemBootstraps.configFingerprint,
    storageIdentityHash: juicefsFilesystemBootstraps.storageIdentityHash,
  }).from(juicefsFilesystemBootstraps).where(eq(juicefsFilesystemBootstraps.namespace, juicefsNamespace())).limit(1);
  if (!row || row.state !== 'ready' || !row.filesystemUuid
    || row.bootstrapConfigFingerprint !== expectedBootstrapFingerprint
    || !row.configFingerprint || !Hash.test(row.configFingerprint)
    || !row.storageIdentityHash || !Hash.test(row.storageIdentityHash)) return null;
  return row.configFingerprint;
}

export type JuicefsHostCapability = {
  juicefsVolumeV?: number | null;
  juicefsConfigFingerprint?: string | null;
  juicefsGitV?: number | null;
  juicefsSnapshotV?: number | null;
  juicefsBootstrapV?: number | null;
  juicefsBootstrapConfigFingerprint?: string | null;
  juicefsUsageBatchV?: number | null;
  juicefsFileGatewayV?: number | null;
};

/** A pre-mount carrier is sufficient only for the one formatter selection.
 * It never satisfies normal scheduler/mount eligibility: hosts remain v0/null
 * until they have joined and heartbeat the discovered filesystem fingerprint. */
export function hostSupportsJuicefsBootstrap(
  host: JuicefsHostCapability | null | undefined,
  bootstrapFingerprint: string | null,
): boolean {
  return !!bootstrapFingerprint
    && Hash.test(bootstrapFingerprint)
    && host?.juicefsBootstrapV === JUICEFS_BOOTSTRAP_WIRE_VERSION
    && host?.juicefsBootstrapConfigFingerprint === bootstrapFingerprint;
}

export function hostSupportsJuicefs(
  host: JuicefsHostCapability | null | undefined,
  fingerprint: string | null,
): boolean {
  return !!fingerprint
    && Hash.test(fingerprint)
    && host?.juicefsVolumeV === JUICEFS_VOLUME_WIRE_VERSION
    && host?.juicefsConfigFingerprint === fingerprint;
}

export function hostSupportsJuicefsSnapshots(host: JuicefsHostCapability | null | undefined, fingerprint: string | null): boolean {
  return hostSupportsJuicefs(host, fingerprint) && host?.juicefsSnapshotV === JUICEFS_SNAPSHOT_WIRE_VERSION;
}

export function hostSupportsJuicefsGit(host: JuicefsHostCapability | null | undefined, fingerprint: string | null): boolean {
  return hostSupportsJuicefs(host, fingerprint) && host?.juicefsGitV === JUICEFS_GIT_WIRE_VERSION;
}

/** Batched usage sampling. Strictly additive: a host that does not advertise it
 * keeps receiving one `volume.juicefs_usage` command per volume, unchanged. */
export function hostSupportsJuicefsUsageBatch(host: JuicefsHostCapability | null | undefined, fingerprint: string | null): boolean {
  return hostSupportsJuicefs(host, fingerprint) && host?.juicefsUsageBatchV === JUICEFS_USAGE_BATCH_WIRE_VERSION;
}

/** Scheduler-ready SQL gate. Every caller must additionally require the usual
 * fresh heartbeat; this helper is intentionally only the compatibility tuple. */
export function juicefsHostSqlGate(fingerprint: string | null) {
  if (!fingerprint || !Hash.test(fingerprint)) return sql`false`;
  return sql`${hosts.juicefsVolumeV} = ${JUICEFS_VOLUME_WIRE_VERSION}
    AND ${hosts.juicefsConfigFingerprint} = ${fingerprint}`;
}

/** SQL twin of hostSupportsJuicefsUsageBatch, for host selection. */
export function juicefsUsageBatchHostSqlGate(fingerprint: string | null) {
  if (!fingerprint || !Hash.test(fingerprint)) return sql`false`;
  return sql`${juicefsHostSqlGate(fingerprint)}
    AND ${hosts.juicefsUsageBatchV} = ${JUICEFS_USAGE_BATCH_WIRE_VERSION}`;
}

/** Receipt verification and exact lease unwind must still reach an enrolled
 * host after an incident retracts its normal mount capability. This gate does
 * not authorize new mounts/clones or move recovery to another host. */
export function juicefsRecoveryHostSqlGate(fingerprint: string | null) {
  if (!fingerprint || !Hash.test(fingerprint)) return sql`false`;
  return sql`(${juicefsHostSqlGate(fingerprint)} OR EXISTS (
    SELECT 1 FROM ${juicefsHostEnrollments} AS recovery_member
    JOIN ${juicefsFilesystemBootstraps} AS recovery_filesystem
      ON recovery_filesystem.namespace = recovery_member.namespace
    WHERE recovery_member.host_id = ${hosts.id} AND recovery_member.state = 'succeeded'
      AND recovery_filesystem.namespace = ${juicefsNamespace()} AND recovery_filesystem.state = 'ready'
      AND recovery_filesystem.config_fingerprint = ${fingerprint}
  ))`;
}

/** Carrier-only SQL gate used by the first formatter selector. It must never
 * be substituted for `juicefsHostSqlGate`, because it intentionally precedes
 * a mounted UUID/fingerprint. */
export function juicefsBootstrapHostSqlGate(bootstrapFingerprint: string | null) {
  if (!bootstrapFingerprint || !Hash.test(bootstrapFingerprint)) return sql`false`;
  return sql`${hosts.juicefsBootstrapV} = ${JUICEFS_BOOTSTRAP_WIRE_VERSION}
    AND ${hosts.juicefsBootstrapConfigFingerprint} = ${bootstrapFingerprint}`;
}

/** SQL gate for hosts that can serve the direct file gateway at `minVersion`
 * or later (multipart needs JUICEFS_FILE_GATEWAY_MULTIPART_WIRE_VERSION). */
export function juicefsFileGatewayHostSqlGate(fingerprint: string | null, minVersion = JUICEFS_FILE_GATEWAY_MIN_WIRE_VERSION) {
  if (!fingerprint || !Hash.test(fingerprint)) return sql`false`;
  return sql`${juicefsHostSqlGate(fingerprint)}
    AND ${hosts.juicefsFileGatewayV} >= ${minVersion}`;
}

export function juicefsSnapshotHostSqlGate(fingerprint: string | null) {
  return sql`${juicefsHostSqlGate(fingerprint)} AND ${hosts.juicefsSnapshotV} = ${JUICEFS_SNAPSHOT_WIRE_VERSION}`;
}

export function juicefsGitHostSqlGate(fingerprint: string | null) {
  return sql`${juicefsHostSqlGate(fingerprint)} AND ${hosts.juicefsGitV} = ${JUICEFS_GIT_WIRE_VERSION}`;
}
