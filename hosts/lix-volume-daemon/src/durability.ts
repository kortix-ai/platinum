import { join } from "node:path";
import { openLix, type Lix } from "@lix-js/sdk";
import type { DaemonConfig } from "./config.js";
import { LixvolError, errorMessage, lixErrorCode } from "./errors.js";
import { readJsonIfExists, writeJsonDurable } from "./jsonfile.js";
import type { RepoHandle } from "./repo.js";
import type { VolumeRecord } from "./tenancy.js";

export type ProvenRecord = { commitId: string; provenAt: string; verifiedFiles: number };

export type DurabilityProof = {
  proven: true;
  commitId: string;
  method: "remote_read_back";
  elapsedMs: number;
  serverUrl: string;
  verifiedFiles: number;
  attempts: number;
  /** True when the barrier had to reopen a stalled replica to make progress. */
  reattached: boolean;
};

export type StallInfo = {
  /** True while the replica reports a condition that stops our writes reaching the
   * server AND there is something unproven to lose. */
  uploadStalled: boolean;
  /** How long that condition has been observed continuously, in ms. */
  stalledForMs: number | null;
  stallSignature: string | null;
};

export type SyncStatus = {
  mode: "partial_replica" | "remote" | "local_only";
  state: "inactive" | "running" | "stalled" | "failed" | "stopped";
  appliedCursor: number | null;
  observedCursor: number | null;
  failures: Record<string, { code: string; message: string }>;
  terminalError: { code: string; message: string } | null;
  localHeadCommitId: string | null;
  lastProvenRemoteCommitId: string | null;
  lastProvenAt: string | null;
  unprovenCommits: number;
  /** Set when a partial-replica attach was configured but could not be established. */
  serverAttachError: { code: string; message: string } | null;
} & StallInfo;

/**
 * A replica condition that means our writes are not reaching the server. This is a
 * WARNING signal only: its absence is never evidence of durability, and only the
 * barrier can prove a commit landed.
 */
export function stallSignatureOf(health: {
  state: string;
  failures: Record<string, unknown>;
  terminalError: { code: string } | null;
}): string | null {
  if (health.terminalError) return `terminal:${health.terminalError.code}`;
  const keys = Object.keys(health.failures ?? {}).sort();
  if (keys.length > 0) return `failures:${keys.join(",")}`;
  if (health.state === "stalled" || health.state === "failed") return `state:${health.state}`;
  return null;
}

/** How far back `unprovenCommits` will walk before reporting the cap. */
const UNPROVEN_SCAN_LIMIT = 1000;

export async function localHeadCommitId(lix: Lix): Promise<string | null> {
  const branchId = await lix.activeBranchId();
  const result = await lix.execute<{ commit_id: string }>(
    "SELECT commit_id FROM lix_branch WHERE id = $1",
    [branchId],
  );
  return result.rows[0]?.commit_id ?? null;
}

/**
 * Number of commits on the local branch newer than the last proven one.
 *
 * `lix_log()` returns the active branch's commit chain with `position` 0 at the head,
 * so the position of the proven commit is exactly the number of commits after it.
 */
export async function unprovenCommitCount(lix: Lix, provenCommitId: string | null): Promise<number> {
  if (provenCommitId) {
    const hit = await lix.execute<{ position: number }>(
      "SELECT position FROM lix_log() WHERE commit_id = $1 LIMIT 1",
      [provenCommitId],
    );
    const position = hit.rows[0]?.position;
    if (typeof position === "number") return position;
    // The proven commit is not on this branch's chain any more (branch switch,
    // restore). Fall through to the full count rather than reporting 0.
  }
  const all = await lix.execute<{ n: number }>(
    `SELECT count(*) AS n FROM (SELECT commit_id FROM lix_log() LIMIT ${UNPROVEN_SCAN_LIMIT})`,
  );
  return Number(all.rows[0]?.n ?? 0);
}

export class DurabilityTracker {
  /** volumeKey -> {signature, since} for the current continuous stall, if any. */
  private readonly stalls = new Map<string, { signature: string; since: number }>();

  constructor(private readonly config: DaemonConfig) {}

  private stallKey(record: VolumeRecord): string {
    return `${record.orgId}/${record.volumeId}`;
  }

  /** Records/clears the current stall and reports how long it has persisted. */
  private trackStall(record: VolumeRecord, signature: string | null, hasUnproven: boolean): StallInfo {
    const key = this.stallKey(record);
    if (!signature) {
      this.stalls.delete(key);
      return { uploadStalled: false, stalledForMs: null, stallSignature: null };
    }
    const previous = this.stalls.get(key);
    const since = previous && previous.signature === signature ? previous.since : Date.now();
    this.stalls.set(key, { signature, since });
    return {
      uploadStalled: hasUnproven,
      stalledForMs: Date.now() - since,
      stallSignature: signature,
    };
  }

  private provenFile(record: VolumeRecord): string {
    return join(this.config.dataDir, record.orgId, record.volumeId, "proven.json");
  }

  async lastProven(record: VolumeRecord): Promise<ProvenRecord | undefined> {
    return readJsonIfExists<ProvenRecord>(this.provenFile(record));
  }

  private async recordProven(record: VolumeRecord, proven: ProvenRecord): Promise<void> {
    await writeJsonDurable(this.provenFile(record), proven);
  }

  async status(record: VolumeRecord, handle: RepoHandle): Promise<SyncStatus> {
    const health = await handle.lix.syncHealth();
    const proven = await this.lastProven(record);
    const head = await localHeadCommitId(handle.lix);
    const unprovenCommits = await unprovenCommitCount(handle.lix, proven?.commitId ?? null);
    // A volume whose replica could not attach at all is as stalled as one whose
    // upload is failing: with a server configured, its writes are not leaving the
    // host either way.
    const signature =
      handle.mode === "partial_replica"
        ? stallSignatureOf(health)
        : this.config.server
          ? `attach:${handle.serverError?.code ?? "local_only"}`
          : null;
    const stall = this.trackStall(record, signature, unprovenCommits > 0);
    return {
      ...stall,
      mode: handle.mode === "partial_replica" ? "partial_replica" : "local_only",
      state: health.state,
      appliedCursor: health.appliedCursor,
      observedCursor: health.observedCursor,
      failures: health.failures as Record<string, { code: string; message: string }>,
      terminalError: health.terminalError,
      localHeadCommitId: head,
      lastProvenRemoteCommitId: proven?.commitId ?? null,
      lastProvenAt: proven?.provenAt ?? null,
      unprovenCommits,
      serverAttachError: handle.serverError,
    };
  }

  /**
   * The honest durability barrier.
   *
   * Lix 0.17.1 exposes no acknowledgement of our own writes: `syncHealth()` reports
   * only the INBOUND cursors of the local replica worker, so it can say "running"
   * while nothing of ours has reached the server. The only sound proof available is
   * therefore an out-of-band read-back of the exact commit id over a separate
   * `mode: "remote"` handle, which executes on the server and holds no local replica.
   *
   * There is no sleep-and-succeed path and no status-based success path. If the
   * commit cannot be read back before the deadline the barrier fails.
   */
  async barrier(
    record: VolumeRecord,
    handle: RepoHandle,
    options: {
      commitId?: string;
      timeoutMs?: number;
      verifyPath?: string;
      /**
       * Closes and reopens the replica. Called at most once per barrier, and only
       * when the replica reports a stall.
       *
       * A stalled replica usually DOES resume on its own: measured on the rig, a
       * handle held open across a full server stop/restart delivered its
       * during-outage commit 9 ms after the server came back. The reopen is a cheap
       * second chance for the cases that do not, not a fix for a known permanent
       * failure — and it never counts as proof either way.
       */
      reattach?: () => Promise<RepoHandle>;
    },
  ): Promise<DurabilityProof> {
    const server = this.config.server;
    if (!server) {
      throw LixvolError.conflict(
        "lix_no_remote_configured",
        "no lix-server is configured (PT_LIX_SERVER_URL); durability cannot be proven and is never assumed",
      );
    }

    const commitId = options.commitId ?? (await localHeadCommitId(handle.lix));
    if (!commitId) {
      throw LixvolError.internal("the volume has no local head commit to prove");
    }

    const timeoutMs = options.timeoutMs ?? this.config.defaultBarrierTimeoutMs;
    const url = `${server.baseUrl}/lix/${handle.lixId}`;
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let attempts = 0;
    let lastError: { code: string; message: string } | null = null;

    // One remote handle is reused across attempts. Opening a fresh one per attempt
    // costs a round trip each time and puts avoidable load on the same connection the
    // replica worker is trying to upload through.
    let active = handle;
    let reattached = false;
    let remote: Lix | undefined;
    const dropRemote = async (): Promise<void> => {
      if (remote) await closeQuietly(remote);
      remote = undefined;
    };

    try {
      while (Date.now() < deadline) {
        attempts++;
        try {
          if (!remote) {
            remote = await openLix({ server: { mode: "remote", url, headers: server.headers } });
          }
          const found = await remote.execute<{ id: string }>(
            "SELECT id FROM lix_commit WHERE id = $1",
            [commitId],
          );
          if (found.rows.length > 0) {
            let verifiedFiles = 0;
            if (options.verifyPath) {
              const file = await remote.execute<{ n: number }>(
                "SELECT length(content) AS n FROM lix_file WHERE path = $1",
                [options.verifyPath],
              );
              if (file.rows.length === 0) {
                // The commit is on the server but the named file is not readable
                // there yet: not proven.
                lastError = {
                  code: "lix_file_not_observable",
                  message: `commit ${commitId} is present on the server but ${options.verifyPath} is not readable there`,
                };
                await delay(nextDelay(attempts), deadline);
                continue;
              }
              verifiedFiles = file.rows.length;
            }
            const provenAt = new Date().toISOString();
            await this.recordProven(record, { commitId, provenAt, verifiedFiles });
            this.stalls.delete(this.stallKey(record));
            return {
              proven: true,
              commitId,
              method: "remote_read_back",
              elapsedMs: Date.now() - startedAt,
              serverUrl: url,
              verifiedFiles,
              attempts,
              reattached,
            };
          }
          lastError = {
            code: "lix_commit_not_observable",
            message: `commit ${commitId} is not yet readable on the server`,
          };
        } catch (error) {
          lastError = {
            code: lixErrorCode(error) ?? "lix_remote_read_failed",
            message: errorMessage(error),
          };
          // The handle may be poisoned by the failure; take a fresh one next round.
          await dropRemote();
        }

        // The replica is reporting that it is not pushing. It will probably resume by
        // itself, but a reopen costs one open and removes the doubt. This is a
        // recovery attempt, not a durability claim: the proof still has to be read
        // back off the server afterwards.
        if (!reattached && options.reattach && attempts >= 3) {
          const signature = stallSignatureOf(await active.lix.syncHealth().catch(() => ({
            state: "inactive",
            failures: {},
            terminalError: null,
          })));
          if (signature) {
            try {
              active = await options.reattach();
              reattached = true;
            } catch {
              // If the reopen fails the barrier simply keeps polling and, failing
              // that, reports unproven. It never reports success for a failed reopen.
            }
          }
        }
        await delay(nextDelay(attempts), deadline);
      }
    } finally {
      await dropRemote();
    }

    // The local replica worker's health is reported as DIAGNOSTICS only. It is never
    // a durability signal: `state: "running"` does not mean our commit was uploaded,
    // and `state: "stalled"` does not mean it was not.
    let localSyncHealth: unknown = null;
    try {
      localSyncHealth = await active.lix.syncHealth();
    } catch {
      // Diagnostics must never change the barrier's verdict.
    }

    throw new LixvolError(504, "lix_durability_unproven", "durability could not be proven", {
      proven: false,
      commitId,
      method: "remote_read_back",
      elapsedMs: Date.now() - startedAt,
      serverUrl: url,
      attempts,
      reason: "the commit was not observable on the server within the barrier timeout",
      reattached,
      lastError,
      localSyncHealthDiagnostics: localSyncHealth,
    });
  }
}

function nextDelay(attempt: number): number {
  return Math.min(2000, 100 * 2 ** Math.min(attempt - 1, 5));
}

async function delay(ms: number, deadline: number): Promise<void> {
  const remaining = Math.max(0, Math.min(ms, deadline - Date.now()));
  if (remaining === 0) return;
  await new Promise((resolve) => setTimeout(resolve, remaining));
}

async function closeQuietly(lix: Lix): Promise<void> {
  try {
    await lix.close();
  } catch {
    // A failed close of a throwaway remote handle must not mask the barrier result.
  }
}
