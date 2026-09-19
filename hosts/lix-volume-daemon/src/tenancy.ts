import { timingSafeEqual } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { LixvolError } from "./errors.js";
import { readJsonIfExists, writeJsonDurable } from "./jsonfile.js";

/**
 * Multi-tenancy, authorization and quota.
 *
 * Lix provides none of these: a repository has no owner, no size limit and no
 * notion of a caller. lixvold is therefore the only enforcement point, and it
 * enforces before the write reaches Lix.
 */
export type VolumeRecord = {
  volumeId: string;
  orgId: string;
  /** Byte quota. 0 means "unlimited", which is only ever set explicitly. */
  sizeBytes: number;
  /** Maximum number of files + directories. 0 means unlimited. */
  inodeQuota: number;
  lixId: string;
  repoPath: string;
  createdAt: string;
};

type RegistryFile = { version: 1; volumes: VolumeRecord[] };

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertId(value: unknown, field: string): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw LixvolError.badRequest(
      `${field} must match ${ID_PATTERN.source} (no path separators, no traversal)`,
    );
  }
  if (value === "." || value === "..") throw LixvolError.badRequest(`${field} is invalid`);
  return value;
}

/** Constant-time bearer-token check. */
export function checkToken(expected: string | undefined, presented: string | undefined): boolean {
  if (!expected) return false;
  if (!presented) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  if (a.length !== b.length) {
    // Still compare to keep the timing independent of the length mismatch.
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

export function repoPathFor(dataDir: string, orgId: string, volumeId: string): string {
  const path = resolve(join(dataDir, orgId, volumeId, "repo"));
  const root = resolve(dataDir);
  if (path !== root && !path.startsWith(root + sep)) {
    throw LixvolError.badRequest("resolved repository path escapes PT_LIX_DATA_DIR");
  }
  return path;
}

export class VolumeRegistry {
  private readonly file: string;
  private volumes = new Map<string, VolumeRecord>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly dataDir: string) {
    this.file = join(dataDir, "registry.json");
  }

  async load(): Promise<void> {
    const data = await readJsonIfExists<RegistryFile>(this.file);
    this.volumes = new Map((data?.volumes ?? []).map((v) => [v.volumeId, v]));
  }

  list(): VolumeRecord[] {
    return [...this.volumes.values()];
  }

  /**
   * Resolves a volume for an org. A volume owned by a different org is reported as
   * 404, identically to a volume that does not exist, so the API cannot be used to
   * probe for other tenants' volume ids.
   */
  resolve(orgId: string, volumeId: string): VolumeRecord {
    const record = this.volumes.get(volumeId);
    if (!record || record.orgId !== orgId) throw LixvolError.notFound();
    return record;
  }

  peek(volumeId: string): VolumeRecord | undefined {
    return this.volumes.get(volumeId);
  }

  async create(record: VolumeRecord): Promise<void> {
    if (this.volumes.has(record.volumeId)) {
      throw LixvolError.conflict("lix_volume_exists", `volume ${record.volumeId} already exists`);
    }
    this.volumes.set(record.volumeId, record);
    await this.persist();
  }

  async remove(volumeId: string): Promise<void> {
    this.volumes.delete(volumeId);
    await this.persist();
  }

  private persist(): Promise<void> {
    const snapshot: RegistryFile = { version: 1, volumes: this.list() };
    this.writeChain = this.writeChain.then(() => writeJsonDurable(this.file, snapshot));
    return this.writeChain;
  }
}

export type Usage = { usageBytes: number; inodeCount: number; objectCount: number };

/**
 * Rejects a write that would take the volume past its quota. Called *before* the
 * statement that would commit it, so a rejected write leaves no commit behind.
 */
export function assertQuota(
  record: VolumeRecord,
  usage: Usage,
  deltaBytes: number,
  deltaInodes: number,
): void {
  const nextBytes = usage.usageBytes + deltaBytes;
  const nextInodes = usage.inodeCount + deltaInodes;
  if (record.sizeBytes > 0 && nextBytes > record.sizeBytes) {
    throw LixvolError.conflict("lix_quota_exceeded", "volume byte quota exceeded", {
      limit_bytes: record.sizeBytes,
      usage_bytes: usage.usageBytes,
      requested_bytes: nextBytes,
    });
  }
  if (record.inodeQuota > 0 && nextInodes > record.inodeQuota) {
    throw LixvolError.conflict("lix_quota_exceeded", "volume inode quota exceeded", {
      limit_inodes: record.inodeQuota,
      usage_inodes: usage.inodeCount,
      requested_inodes: nextInodes,
      limit_bytes: record.sizeBytes,
      usage_bytes: usage.usageBytes,
    });
  }
}
