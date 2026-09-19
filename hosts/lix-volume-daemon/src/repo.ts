import { mkdir } from "node:fs/promises";
import { openLix, type Lix } from "@lix-js/sdk";
import { FilesystemStorage } from "@lix-js/storage-filesystem";
import type { DaemonConfig } from "./config.js";
import { LixvolError, errorMessage, lixErrorCode } from "./errors.js";
import { logNotice } from "./log.js";
import { Mutex } from "./mutex.js";
import { repoPathFor, type VolumeRecord } from "./tenancy.js";

export type OpenMode = "partial_replica" | "local_only";

export type RepoHandle = {
  lix: Lix;
  /**
   * The id the SERVER knows this repository by, which is what addresses it at
   * `<base>/lix/<lixId>`. It is NOT always the id the local replica reports: a
   * partial replica of a hosted repository keeps its own local `lix_id`, and using
   * that one makes every remote call fail with `LIX_NOT_FOUND` (reproduced against a
   * real lix-server). The registered id wins whenever there is one.
   */
  lixId: string;
  /** The id the local replica reports, for diagnostics only. */
  localLixId: string;
  repoPath: string;
  mode: OpenMode;
  /** Populated when a partial-replica attach was configured but failed. */
  serverError: { code: string; message: string } | null;
};

type Entry = RepoHandle & { key: string; lastUsed: number; mutex: Mutex };

/**
 * Owner of every open Lix repository in this process.
 *
 * Lix's filesystem storage takes a cross-process exclusive RocksDB lock, so exactly
 * one process may hold a repository open. lixvold is that process. Inside the
 * process, every operation on a volume runs under that volume's mutex, so a
 * read-modify-write (which a Lix `UPDATE` of whole-file content always is) cannot
 * interleave with another caller's.
 */
export class RepoRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly mutexes = new Map<string, Mutex>();
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly config: DaemonConfig) {}

  startIdleSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      void this.closeIdle();
    }, Math.max(1000, Math.floor(this.config.idleCloseMs / 2)));
    this.sweeper.unref?.();
  }

  stopIdleSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  get openCount(): number {
    return this.entries.size;
  }

  openKeys(): string[] {
    return [...this.entries.keys()];
  }

  private keyOf(record: VolumeRecord): string {
    return `${record.orgId}/${record.volumeId}`;
  }

  private mutexFor(key: string): Mutex {
    let mutex = this.mutexes.get(key);
    if (!mutex) {
      mutex = new Mutex();
      this.mutexes.set(key, mutex);
    }
    return mutex;
  }

  /** Runs `fn` against the volume's repository with the volume's mutex held. */
  async withRepo<T>(record: VolumeRecord, fn: (handle: RepoHandle) => Promise<T>): Promise<T> {
    const key = this.keyOf(record);
    const mutex = this.mutexFor(key);
    return mutex.run(async () => {
      const entry = await this.acquire(record, key, mutex);
      entry.lastUsed = Date.now();
      try {
        return await fn(entry);
      } finally {
        entry.lastUsed = Date.now();
        await this.enforceCap();
      }
    });
  }

  private async acquire(record: VolumeRecord, key: string, mutex: Mutex): Promise<Entry> {
    const existing = this.entries.get(key);
    if (existing) return existing;

    const repoPath = repoPathFor(this.config.dataDir, record.orgId, record.volumeId);
    await mkdir(repoPath, { recursive: true });

    // `syncAllFiles: true` is REQUIRED, not cosmetic: with `syncAllFiles: false`,
    // Lix 0.17.1 does NOT take the cross-process RocksDB lock, and a second process
    // opening the same path silently re-initializes it and destroys the repository
    // (reproduced on 0.17.1). See README "Verified Lix behaviour".
    const storage = new FilesystemStorage({ path: repoPath, syncAllFiles: true });

    let lix: Lix | undefined;
    let mode: OpenMode = "local_only";
    let serverError: Entry["serverError"] = null;

    const server = this.config.server;
    if (server && record.lixId) {
      try {
        lix = await openLix({
          storage,
          server: {
            mode: "partial_replica",
            url: `${server.baseUrl}/lix/${record.lixId}`,
            headers: server.headers,
          },
        });
        mode = "partial_replica";
      } catch (error) {
        // Never pretend the replica attached. Fall back to a local-only handle and
        // report the failure through GET /sync; the durability barrier will still
        // refuse to prove anything.
        serverError = { code: lixErrorCode(error) ?? "lix_server_attach_failed", message: errorMessage(error) };
        lix = undefined;
      }
    }

    if (!lix) {
      // A partial-replica open that failed may still be releasing the RocksDB lock it
      // took before the transport error, so the local fallback is retried briefly.
      let lastError: unknown;
      for (let attempt = 0; attempt < 4 && !lix; attempt++) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        try {
          lix = await openLix({ storage: new FilesystemStorage({ path: repoPath, syncAllFiles: true }) });
        } catch (error) {
          lastError = error;
          if (lixErrorCode(error) !== "LIX_STORAGE_IN_USE") break;
        }
      }
      if (!lix) {
        const code = lixErrorCode(lastError);
        if (code === "LIX_STORAGE_IN_USE") {
          if (serverError) {
            // Do not blame a phantom second process: the real cause is the attach that
            // failed and is still holding the storage.
            throw new LixvolError(
              503,
              "lix_server_attach_failed",
              `the partial replica could not attach and the repository at ${repoPath} is still held by that attempt`,
              { attach_error: serverError },
            );
          }
          throw LixvolError.conflict(
            "lix_storage_in_use",
            `the repository at ${repoPath} is held by another process; lixvold must be its only owner`,
          );
        }
        throw LixvolError.internal(`failed to open Lix repository: ${errorMessage(lastError)}`, {
          lix_code: code ?? null,
        });
      }
    }

    await recoverHiddenActiveBranch(lix, record);
    const localLixId = await readLixId(lix);
    const lixId = record.lixId || localLixId;
    const entry: Entry = {
      key,
      lix,
      lixId,
      localLixId,
      repoPath,
      mode,
      serverError,
      lastUsed: Date.now(),
      mutex,
    };
    this.entries.set(key, entry);
    await this.enforceCap();
    return entry;
  }

  /** Evicts least-recently-used idle repositories down to the configured cap. */
  private async enforceCap(): Promise<void> {
    if (this.entries.size <= this.config.maxOpenRepos) return;
    const candidates = [...this.entries.values()]
      .filter((entry) => !entry.mutex.busy)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const entry of candidates) {
      if (this.entries.size <= this.config.maxOpenRepos) break;
      await this.closeEntry(entry);
    }
  }

  private async closeIdle(): Promise<void> {
    const cutoff = Date.now() - this.config.idleCloseMs;
    for (const entry of [...this.entries.values()]) {
      if (entry.mutex.busy) continue;
      if (entry.lastUsed <= cutoff) await this.closeEntry(entry);
    }
  }

  private async closeEntry(entry: Entry): Promise<void> {
    this.entries.delete(entry.key);
    try {
      await entry.lix.close();
    } catch {
      // A close failure must not take the daemon down; the handle is dropped either way.
    }
  }

  /**
   * Closes and reopens a volume's handle. MUST be called with the volume's mutex
   * held (i.e. from inside `withRepo`).
   *
   * A remedy for a partial replica whose upload has stalled — not the only one, and
   * usually not needed: a held-open replica has been measured reconnecting and
   * delivering its during-outage commit 9 ms after the server returned. What a fresh
   * handle definitely does is upload what an earlier process never got out: after a
   * SIGKILL the acknowledged commit was not on the server, and a new handle on the
   * same data directory delivered it.
   */
  async reattach(record: VolumeRecord): Promise<RepoHandle> {
    const key = this.keyOf(record);
    const mutex = this.mutexFor(key);
    const existing = this.entries.get(key);
    if (existing) await this.closeEntry(existing);
    return this.acquire(record, key, mutex);
  }

  /** Closes a specific volume's handle (used by DELETE /volumes/:id). */
  async close(record: VolumeRecord): Promise<void> {
    const entry = this.entries.get(this.keyOf(record));
    if (entry) await this.closeEntry(entry);
  }

  async closeAll(): Promise<void> {
    this.stopIdleSweeper();
    for (const entry of [...this.entries.values()]) await this.closeEntry(entry);
  }
}

/**
 * A volume must never sit on one of Lix's internal hidden branches: while it does,
 * every read path reports an empty volume (usage 0, no files, no history) and there
 * is no request that moves it back. A failed merge used to be able to leave it there.
 * That is fixed at the source, but a repository already in that state is repaired
 * here, loudly, when it is opened.
 */
async function recoverHiddenActiveBranch(lix: Lix, record: VolumeRecord): Promise<void> {
  const activeId = await lix.activeBranchId();
  const active = await lix.execute<{ id: string; name: string; hidden: boolean }>(
    "SELECT id, name, hidden FROM lix_branch WHERE id = $1",
    [activeId],
  );
  const row = active.rows[0];
  if (!row || !row.hidden) return;

  const visible = await lix.execute<{ id: string; name: string }>(
    "SELECT id, name FROM lix_branch WHERE hidden = false ORDER BY name",
  );
  const target =
    visible.rows.find((branch) => branch.name === "main") ?? visible.rows[0];
  if (!target) return;

  await lix.switchBranch({ branchId: target.id });
  logNotice(
    { operation: "open_repository", orgId: record.orgId, volumeId: record.volumeId },
    `recovered active branch from internal hidden branch ${row.id} (${row.name}) to ${target.id} (${target.name})`,
  );
}

export async function readLixId(lix: Lix): Promise<string> {
  const result = await lix.execute<{ value: string }>(
    "SELECT value FROM lix_key_value WHERE key = $1",
    ["lix_id"],
  );
  const value = result.rows[0]?.value;
  if (typeof value !== "string") throw LixvolError.internal("repository has no lix_id");
  return value;
}
