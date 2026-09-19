import type { Lix, MergeBranchPreview, MergeBranchReceipt } from "@lix-js/sdk";
import { LixvolError, errorMessage, lixErrorCode } from "./errors.js";
import { commitIdOf, toBytes, usageOf } from "./files.js";
import { LIX_RESERVED_PREFIX, isReserved } from "./paths.js";
import { assertQuota, type VolumeRecord } from "./tenancy.js";

export type HistoryEntry = {
  changeType: string;
  path: string | null;
  previousPath: string | null;
  sizeBytes: number | null;
  commitId: string | null;
  previousCommitId: string | null;
  createdAt: string | null;
  isCheckpoint: boolean;
};

export async function listHistory(
  lix: Lix,
  options: { limit: number; path?: string },
): Promise<HistoryEntry[]> {
  const columns =
    "diff_type, from_path, to_path, octet_length(to_content) AS to_size," +
    " lixcol_to_commit_id, lixcol_from_commit_id, lixcol_commit_created_at," +
    " lixcol_commit_is_checkpoint, lixcol_position";
  const result = options.path
    ? await lix.execute(
        `SELECT ${columns} FROM lix_history('lix_file') WHERE to_path = $1 OR from_path = $1 ORDER BY lixcol_position LIMIT $2`,
        [options.path, options.limit],
      )
    : await lix.execute(
        `SELECT ${columns} FROM lix_history('lix_file') ORDER BY lixcol_position LIMIT $1`,
        [options.limit],
      );

  return (result.rows as Array<Record<string, unknown>>)
    .filter((row) => {
      const to = row.to_path as string | null;
      const from = row.from_path as string | null;
      return !(to && isReserved(to)) && !(from && isReserved(from));
    })
    .map((row) => ({
      changeType: String(row.diff_type),
      path: (row.to_path as string | null) ?? null,
      previousPath: (row.from_path as string | null) ?? null,
      sizeBytes: row.to_size === null || row.to_size === undefined ? null : Number(row.to_size),
      commitId: (row.lixcol_to_commit_id as string | null) ?? null,
      previousCommitId: (row.lixcol_from_commit_id as string | null) ?? null,
      createdAt: (row.lixcol_commit_created_at as string | null) ?? null,
      isCheckpoint: Boolean(row.lixcol_commit_is_checkpoint),
    }));
}

export async function createCheckpoint(lix: Lix): Promise<{ commitId: string }> {
  // This exact statement form is the only supported way to create a checkpoint in
  // 0.17.1: `lix_commit` itself is read-only (LIX_ERROR_READ_ONLY on any DML).
  const result = await lix.execute<{ commit_id: string }>(
    "SELECT commit_id FROM lix_create_checkpoint()",
  );
  const commitId = result.rows[0]?.commit_id;
  if (!commitId) throw LixvolError.internal("lix_create_checkpoint() returned no commit id");
  return { commitId };
}

export type Checkpoint = { commitId: string; createdAt: string | null; parentCommitIds: string | null };

export async function listCheckpoints(lix: Lix, limit: number): Promise<Checkpoint[]> {
  const result = await lix.execute<{ id: string; created_at: string | null; parent_commit_ids: string | null }>(
    "SELECT id, created_at, parent_commit_ids FROM lix_commit WHERE is_checkpoint = true ORDER BY created_at DESC LIMIT $1",
    [limit],
  );
  return result.rows.map((row) => ({
    commitId: row.id,
    createdAt: row.created_at,
    parentCommitIds: row.parent_commit_ids,
  }));
}

export type RestoreResult = {
  restoredFiles: number;
  removedFiles: number;
  commitId: string | null;
  sourceCommitId: string;
};

/**
 * Restores the volume's file tree to the state at `commitId`.
 *
 * Lix 0.17.1 has no "reset branch to commit" operation, so the restore is a
 * write-back: the rows visible through `lix_as_of('lix_file', <commit>)` are written
 * onto the live branch, and live files that did not exist at that commit are deleted.
 * The whole write-back runs in one transaction, so it lands as a single commit and a
 * failure leaves the branch untouched.
 */
export async function restoreToCommit(
  lix: Lix,
  record: VolumeRecord,
  commitId: string,
): Promise<RestoreResult> {
  let asOf;
  try {
    asOf = await lix.execute<{ path: string; content: unknown }>(
      "SELECT path, content FROM lix_as_of('lix_file', $1) ORDER BY path",
      [commitId],
    );
  } catch (error) {
    const code = lixErrorCode(error);
    if (code === "LIX_SYNC_HISTORY_REQUIRED" || code === "LIX_NOT_FOUND") {
      throw LixvolError.notFound(`commit ${commitId} is not available in this repository's history`);
    }
    // A commit id that is not even well formed is the caller's mistake, not an
    // internal failure: it must not surface as a 500.
    if (code === "LIX_INVALID_PARAM" || /must be a UUID/i.test(errorMessage(error))) {
      throw LixvolError.badRequest(`commitId is not a valid commit id: ${commitId}`);
    }
    throw error;
  }

  const asOfDirs = await lix.execute<{ path: string }>(
    "SELECT path FROM lix_as_of('lix_directory', $1) ORDER BY path",
    [commitId],
  );
  const live = await lix.execute<{ id: string; path: string; size: number }>(
    "SELECT id, path, octet_length(content) AS size FROM lix_file WHERE NOT starts_with(path, $1)",
    [LIX_RESERVED_PREFIX],
  );
  const liveDirs = await lix.execute<{ id: string; path: string }>(
    "SELECT id, path FROM lix_directory WHERE NOT starts_with(path, $1)",
    [LIX_RESERVED_PREFIX],
  );

  const target = new Map<string, Uint8Array>();
  for (const row of asOf.rows) {
    if (isReserved(row.path)) continue;
    target.set(row.path, toBytes(row.content));
  }
  const liveByPath = new Map(live.rows.map((row) => [row.path, row]));

  const usage = await usageOf(lix);
  let deltaBytes = 0;
  let deltaInodes = 0;
  for (const [path, bytes] of target) {
    const existing = liveByPath.get(path);
    deltaBytes += bytes.byteLength - Number(existing?.size ?? 0);
    if (!existing) deltaInodes += 1;
  }
  for (const [path, row] of liveByPath) {
    if (!target.has(path)) {
      deltaBytes -= Number(row.size ?? 0);
      deltaInodes -= 1;
    }
  }
  assertQuota(record, usage, deltaBytes, deltaInodes);

  const targetDirs = new Set(asOfDirs.rows.map((row) => row.path).filter((path) => !isReserved(path)));

  const tx = await lix.beginTransaction();
  let restoredFiles = 0;
  let removedFiles = 0;
  try {
    for (const [path, row] of liveByPath) {
      if (!target.has(path)) {
        await tx.execute("DELETE FROM lix_file WHERE id = $1", [row.id]);
        removedFiles++;
      }
    }
    for (const [path, bytes] of target) {
      if (liveByPath.has(path)) {
        await tx.execute("UPDATE lix_file SET content = $1 WHERE path = $2", [bytes, path]);
      } else {
        await tx.execute("INSERT INTO lix_file (path, content) VALUES ($1, $2)", [path, bytes]);
      }
      restoredFiles++;
    }
    for (const path of [...targetDirs].sort()) {
      if (!liveDirs.rows.some((row) => row.path === path)) {
        await tx.execute("INSERT INTO lix_directory (path) VALUES ($1)", [path]).catch(() => undefined);
      }
    }
    for (const row of [...liveDirs.rows].sort((a, b) => (a.path < b.path ? 1 : -1))) {
      if (!targetDirs.has(row.path)) {
        await tx.execute("DELETE FROM lix_directory WHERE id = $1", [row.id]);
      }
    }
    const receipt = await tx.commit();
    return {
      restoredFiles,
      removedFiles,
      commitId: receipt.commit ? receipt.commit.after : null,
      sourceCommitId: commitId,
    };
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

export type BranchInfo = {
  branchId: string;
  name: string;
  hidden: boolean;
  commitId: string | null;
  workingBaseCommitId: string | null;
  active: boolean;
};

/**
 * Lix keeps internal branches (`global`, id `ffffffff-ffff-7fff-bfff-ffffffffffff`)
 * in `lix_branch` with `hidden = true`. They are not volume branches: they cannot be
 * a merge target, and a volume must never be left sitting on one — doing so makes
 * every read path report an empty volume.
 */
export function isHiddenBranch(branch: { hidden: boolean }): boolean {
  return branch.hidden;
}

export async function listBranches(
  lix: Lix,
  options: { includeHidden?: boolean } = {},
): Promise<BranchInfo[]> {
  const active = await lix.activeBranchId();
  const result = await lix.execute<{
    id: string;
    name: string;
    hidden: boolean;
    commit_id: string | null;
    working_base_commit_id: string | null;
  }>("SELECT id, name, hidden, commit_id, working_base_commit_id FROM lix_branch ORDER BY name");
  return result.rows
    .filter((row) => (options.includeHidden ? true : !row.hidden))
    .map((row) => ({
      branchId: row.id,
      name: row.name,
      hidden: Boolean(row.hidden),
      commitId: row.commit_id,
      workingBaseCommitId: row.working_base_commit_id,
      active: row.id === active,
    }));
}

/** The branch a volume should be sitting on: the first non-hidden one, `main` first. */
export async function defaultVisibleBranch(lix: Lix): Promise<BranchInfo | undefined> {
  const branches = await listBranches(lix);
  return branches.find((branch) => branch.name === "main") ?? branches[0];
}

export async function createBranch(
  lix: Lix,
  options: { name: string; from?: string },
): Promise<BranchInfo> {
  const receipt = await lix.createBranch(
    options.from ? { name: options.name, fromCommitId: options.from } : { name: options.name },
  );
  return {
    branchId: receipt.id,
    name: receipt.name,
    hidden: receipt.hidden,
    commitId: receipt.commitId,
    workingBaseCommitId: null,
    active: false,
  };
}

export type MergePreviewOutcome = "alreadyUpToDate" | "wouldFastForward" | "wouldCommitMerge";

export type MergeResult =
  | {
      preview: true;
      /** Deliberately NOT the raw Lix outcome: a preview writes nothing, so it must
       * never report "mergeCommitted". The raw value is kept as `lixOutcome`. */
      receipt: Omit<MergeBranchPreview, "outcome"> & {
        outcome: MergePreviewOutcome;
        lixOutcome: MergeBranchPreview["outcome"];
        wrote: false;
      };
      activeBranchId: string;
    }
  | { preview: false; receipt: MergeBranchReceipt & { wrote: true }; activeBranchId: string };

const PREVIEW_OUTCOME: Record<MergeBranchPreview["outcome"], MergePreviewOutcome> = {
  alreadyUpToDate: "alreadyUpToDate",
  fastForward: "wouldFastForward",
  mergeCommitted: "wouldCommitMerge",
};

/**
 * `lix.mergeBranch()` in 0.17.1 always merges INTO the active branch; there is no
 * target parameter. To merge into a branch that is not active, the daemon switches
 * the repository's active branch to the target first.
 *
 * That switch is unwound on EVERY path except a successful real merge: a preview
 * writes nothing, and a merge that throws must not leave the volume pointing
 * somewhere the caller never asked for. Only a merge that actually succeeded leaves
 * the target active, because the merge result is what the volume must now serve, and
 * the response says so in `activeBranchId`.
 */
export async function mergeIntoBranch(
  lix: Lix,
  targetBranchId: string,
  sourceBranchId: string,
  preview: boolean,
): Promise<MergeResult> {
  const branches = await listBranches(lix, { includeHidden: true });
  const target = branches.find((branch) => branch.branchId === targetBranchId);
  const source = branches.find((branch) => branch.branchId === sourceBranchId);
  if (!target) throw LixvolError.notFound(`no such branch: ${targetBranchId}`);
  if (!source) throw LixvolError.notFound(`no such branch: ${sourceBranchId}`);
  if (targetBranchId === sourceBranchId) {
    throw LixvolError.badRequest("sourceBranchId and the target branch are identical");
  }
  for (const [role, branch] of [
    ["target", target],
    ["source", source],
  ] as const) {
    if (isHiddenBranch(branch)) {
      throw LixvolError.conflict(
        "lix_hidden_branch",
        `branch ${branch.branchId} (${branch.name}) is an internal Lix branch and cannot be used as a merge ${role}`,
        { branchId: branch.branchId, name: branch.name, role },
      );
    }
  }

  const originalActive = await lix.activeBranchId();
  const mustSwitch = originalActive !== targetBranchId;
  if (mustSwitch) await lix.switchBranch({ branchId: targetBranchId });

  let keepTargetActive = false;
  try {
    if (preview) {
      const receipt = await lix.mergeBranchPreview({ sourceBranchId });
      const { outcome, ...rest } = receipt;
      return {
        preview: true,
        receipt: { ...rest, outcome: PREVIEW_OUTCOME[outcome], lixOutcome: outcome, wrote: false },
        activeBranchId: originalActive,
      };
    }
    const receipt = await lix.mergeBranch({ sourceBranchId });
    keepTargetActive = true;
    return { preview: false, receipt: { ...receipt, wrote: true }, activeBranchId: targetBranchId };
  } finally {
    // Unwound for a preview and for ANY failure, including a thrown one. Without this
    // a failed merge strands the volume on another branch with no way back.
    if (mustSwitch && !keepTargetActive) {
      await lix.switchBranch({ branchId: originalActive }).catch(() => undefined);
    }
  }
}

export { commitIdOf };
