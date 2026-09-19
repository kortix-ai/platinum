import { createHash } from "node:crypto";
import type { Lix } from "@lix-js/sdk";
import { LixvolError, lixErrorCode } from "./errors.js";
import { LIX_RESERVED_PREFIX, basename, dirPrefix, isReserved } from "./paths.js";
import { assertQuota, type Usage, type VolumeRecord } from "./tenancy.js";

export type EntryType = "file" | "directory";

export type StatResult = {
  path: string;
  type: EntryType;
  sizeBytes: number;
  /** sha256 of the content, hex. Deterministic: same bytes -> same etag. */
  etag: string | null;
  lastModified: string | null;
};

export type ListEntry = {
  name: string;
  path: string;
  type: EntryType;
  sizeBytes: number | null;
  lastModified: string | null;
};

/**
 * Lix returns BYTEA either as a real `Uint8Array` (native binding) or as an
 * index->byte object map, depending on the transport. Both are handled.
 */
export function toBytes(content: unknown): Uint8Array {
  if (content === null || content === undefined) return new Uint8Array(0);
  if (content instanceof Uint8Array) return content;
  if (ArrayBuffer.isView(content)) {
    const view = content as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (typeof content === "object") {
    return Uint8Array.from(Object.values(content as Record<string, number>));
  }
  throw LixvolError.internal(`unexpected lix_file.content representation: ${typeof content}`);
}

export function etagOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 1-based offset for DataFusion `substr` immediately after `prefix`. */
function substrOffset(prefix: string): number {
  return [...prefix].length + 1;
}

export async function usageOf(lix: Lix): Promise<Usage> {
  const files = await lix.execute<{ n: number; bytes: number }>(
    "SELECT count(*) AS n, coalesce(sum(octet_length(content)), 0) AS bytes FROM lix_file WHERE NOT starts_with(path, $1)",
    [LIX_RESERVED_PREFIX],
  );
  const dirs = await lix.execute<{ n: number }>(
    "SELECT count(*) AS n FROM lix_directory WHERE NOT starts_with(path, $1)",
    [LIX_RESERVED_PREFIX],
  );
  const objectCount = Number(files.rows[0]?.n ?? 0);
  const dirCount = Number(dirs.rows[0]?.n ?? 0);
  return {
    usageBytes: Number(files.rows[0]?.bytes ?? 0),
    objectCount,
    inodeCount: objectCount + dirCount,
  };
}

async function fileRow(
  lix: Lix,
  path: string,
): Promise<{ id: string; size: number; updatedAt: string | null } | undefined> {
  const result = await lix.execute<{ id: string; size: number; lixcol_updated_at: string | null }>(
    "SELECT id, octet_length(content) AS size, lixcol_updated_at FROM lix_file WHERE path = $1",
    [path],
  );
  const row = result.rows[0];
  return row ? { id: row.id, size: Number(row.size ?? 0), updatedAt: row.lixcol_updated_at } : undefined;
}

async function directoryRow(
  lix: Lix,
  path: string,
): Promise<{ id: string; updatedAt: string | null } | undefined> {
  const result = await lix.execute<{ id: string; lixcol_updated_at: string | null }>(
    "SELECT id, lixcol_updated_at FROM lix_directory WHERE path = $1",
    [path],
  );
  const row = result.rows[0];
  return row ? { id: row.id, updatedAt: row.lixcol_updated_at } : undefined;
}

export async function readFileBytes(lix: Lix, path: string): Promise<Uint8Array> {
  const result = await lix.execute<{ content: unknown }>(
    "SELECT content FROM lix_file WHERE path = $1",
    [path],
  );
  const row = result.rows[0];
  if (!row) {
    if (await directoryRow(lix, path)) {
      throw LixvolError.conflict("lix_is_a_directory", `${path} is a directory`);
    }
    throw LixvolError.notFound(`no such file: ${path}`);
  }
  return toBytes(row.content);
}

export async function statPath(lix: Lix, path: string): Promise<StatResult> {
  if (path !== "/") {
    const file = await lix.execute<{ content: unknown; lixcol_updated_at: string | null }>(
      "SELECT content, lixcol_updated_at FROM lix_file WHERE path = $1",
      [path],
    );
    const row = file.rows[0];
    if (row) {
      const bytes = toBytes(row.content);
      return {
        path,
        type: "file",
        sizeBytes: bytes.byteLength,
        etag: etagOf(bytes),
        lastModified: row.lixcol_updated_at,
      };
    }
  }
  const dir = path === "/" ? { id: "/", updatedAt: null } : await directoryRow(lix, path);
  if (!dir) throw LixvolError.notFound(`no such path: ${path}`);
  return { path, type: "directory", sizeBytes: 0, etag: null, lastModified: dir.updatedAt };
}

export type PutResult = { path: string; sizeBytes: number; commitId: string; created: boolean };

/**
 * Whole-file write. Lix stores `content` as whole bytes per row: there is no partial
 * write, append or truncate at the SQL layer, so every write replaces the file.
 * The quota is checked before the statement that would commit.
 */
export async function putFile(
  lix: Lix,
  record: VolumeRecord,
  path: string,
  bytes: Uint8Array,
): Promise<PutResult> {
  if (await directoryRow(lix, path)) {
    throw LixvolError.conflict("lix_is_a_directory", `${path} is a directory`);
  }
  const existing = await fileRow(lix, path);
  const usage = await usageOf(lix);
  const deltaBytes = bytes.byteLength - (existing?.size ?? 0);
  const newDirs = existing ? 0 : await countMissingParents(lix, path);
  assertQuota(record, usage, deltaBytes, existing ? 0 : 1 + newDirs);

  const result = existing
    ? await lix.execute("UPDATE lix_file SET content = $1 WHERE path = $2", [bytes, path])
    : await lix.execute("INSERT INTO lix_file (path, content) VALUES ($1, $2)", [path, bytes]);

  return {
    path,
    sizeBytes: bytes.byteLength,
    commitId: commitIdOf(result.commit),
    created: !existing,
  };
}

/** Parent directories Lix will have to materialize for `path`. */
async function countMissingParents(lix: Lix, path: string): Promise<number> {
  const segments = path.split("/").filter(Boolean);
  if (segments.length <= 1) return 0;
  const parents: string[] = [];
  let current = "";
  for (let i = 0; i < segments.length - 1; i++) {
    current += `/${segments[i]}`;
    parents.push(current);
  }
  const placeholders = parents.map((_, i) => `$${i + 1}`).join(",");
  const existing = await lix.execute<{ n: number }>(
    `SELECT count(*) AS n FROM lix_directory WHERE path IN (${placeholders})`,
    parents,
  );
  return parents.length - Number(existing.rows[0]?.n ?? 0);
}

export function commitIdOf(commit: { before: string; after: string } | null): string {
  if (!commit) throw LixvolError.internal("write did not report a commit");
  return commit.after;
}

export async function mkdir(lix: Lix, record: VolumeRecord, path: string): Promise<{ path: string }> {
  if (path === "/") throw LixvolError.badRequest("cannot create the root directory");
  if (await directoryRow(lix, path)) return { path };
  if (await fileRow(lix, path)) {
    throw LixvolError.conflict("lix_not_a_directory", `${path} already exists as a file`);
  }
  const usage = await usageOf(lix);
  assertQuota(record, usage, 0, 1 + (await countMissingParents(lix, path)));
  try {
    await lix.execute("INSERT INTO lix_directory (path) VALUES ($1)", [path]);
  } catch (error) {
    const code = lixErrorCode(error);
    if (code === "LIX_ERROR_UNIQUE") return { path };
    throw error;
  }
  return { path };
}

export type DeleteResult = { path: string; deleted: number; recursive: boolean; commitId: string | null };

export async function deletePath(
  lix: Lix,
  path: string,
  recursive: boolean,
): Promise<DeleteResult> {
  if (path === "/") {
    throw LixvolError.badRequest("refusing to delete the volume root");
  }
  const file = await fileRow(lix, path);
  if (file) {
    const result = await lix.execute("DELETE FROM lix_file WHERE id = $1", [file.id]);
    return { path, deleted: result.rowsAffected, recursive: false, commitId: commitIdOf(result.commit) };
  }

  const dir = await directoryRow(lix, path);
  if (!dir) throw LixvolError.notFound(`no such path: ${path}`);

  const prefix = dirPrefix(path);
  const childFiles = await lix.execute<{ id: string }>(
    "SELECT id FROM lix_file WHERE starts_with(path, $1) ORDER BY path",
    [prefix],
  );
  const childDirs = await lix.execute<{ id: string }>(
    "SELECT id FROM lix_directory WHERE starts_with(path, $1) ORDER BY path DESC",
    [prefix],
  );
  if (!recursive && (childFiles.rows.length > 0 || childDirs.rows.length > 0)) {
    throw LixvolError.conflict("lix_directory_not_empty", `${path} is not empty; pass recursive: true`);
  }

  // One transaction -> one commit for the whole subtree.
  const tx = await lix.beginTransaction();
  let deleted = 0;
  try {
    for (const row of childFiles.rows) {
      deleted += (await tx.execute("DELETE FROM lix_file WHERE id = $1", [row.id])).rowsAffected;
    }
    for (const row of childDirs.rows) {
      deleted += (await tx.execute("DELETE FROM lix_directory WHERE id = $1", [row.id])).rowsAffected;
    }
    deleted += (await tx.execute("DELETE FROM lix_directory WHERE id = $1", [dir.id])).rowsAffected;
    const receipt = await tx.commit();
    return { path, deleted, recursive, commitId: receipt.commit ? receipt.commit.after : null };
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

export async function copyFile(
  lix: Lix,
  record: VolumeRecord,
  sourcePath: string,
  destinationPath: string,
): Promise<PutResult> {
  if (sourcePath === destinationPath) {
    throw LixvolError.badRequest("sourcePath and destinationPath are identical");
  }
  if (await directoryRow(lix, sourcePath)) {
    throw LixvolError.unsupported(
      "copy_directory",
      "Lix 0.17.1 has no directory copy: lix_file rows carry whole-file content and a directory copy would have to be synthesised row by row without transactional path uniqueness guarantees",
    );
  }
  const bytes = await readFileBytes(lix, sourcePath);
  return putFile(lix, record, destinationPath, bytes);
}

/**
 * Move is a single `UPDATE lix_file SET path`, which Lix applies as one commit:
 * the file is never absent from both paths, and never present at both.
 */
export async function movePath(
  lix: Lix,
  sourcePath: string,
  destinationPath: string,
): Promise<{ commitId: string; path: string }> {
  if (sourcePath === destinationPath) {
    throw LixvolError.badRequest("sourcePath and destinationPath are identical");
  }
  if (await directoryRow(lix, sourcePath)) {
    throw LixvolError.unsupported(
      "move_directory",
      "Lix 0.17.1 rejects a multi-row DML predicate other than equality/LIKE on lix_file, so a directory rename cannot be expressed as one atomic statement; only single-file move is atomic",
    );
  }
  if (!(await fileRow(lix, sourcePath))) throw LixvolError.notFound(`no such file: ${sourcePath}`);
  if (await fileRow(lix, destinationPath)) {
    throw LixvolError.conflict("lix_destination_exists", `${destinationPath} already exists`);
  }
  if (await directoryRow(lix, destinationPath)) {
    throw LixvolError.conflict("lix_is_a_directory", `${destinationPath} is a directory`);
  }
  const result = await lix.execute("UPDATE lix_file SET path = $1 WHERE path = $2", [
    destinationPath,
    sourcePath,
  ]);
  if (result.rowsAffected !== 1) {
    throw LixvolError.internal(`move affected ${result.rowsAffected} rows`);
  }
  return { commitId: commitIdOf(result.commit), path: destinationPath };
}

export type ListResult = { path: string; entries: ListEntry[]; nextCursor: string | null };

/**
 * Lists the immediate children of a directory. Directories come from `lix_directory`
 * (Lix materializes a row for every parent of a written file) and are additionally
 * synthesised from file paths, so a listing is correct even if a directory row is
 * missing. Paging is a keyset cursor over the child path.
 */
export async function listDirectory(
  lix: Lix,
  path: string,
  cursor: string | null,
  limit: number,
): Promise<ListResult> {
  if (path !== "/" && !(await directoryRow(lix, path))) {
    if (await fileRow(lix, path)) {
      throw LixvolError.conflict("lix_not_a_directory", `${path} is a file`);
    }
    throw LixvolError.notFound(`no such directory: ${path}`);
  }
  const prefix = dirPrefix(path);
  const offset = substrOffset(prefix);
  const after = cursor ?? "";
  const fetch = limit + 1;

  const files = await lix.execute<{ path: string; size: number; lixcol_updated_at: string | null }>(
    "SELECT path, octet_length(content) AS size, lixcol_updated_at FROM lix_file" +
      " WHERE starts_with(path, $1) AND strpos(substr(path, $2), '/') = 0 AND path > $3" +
      " ORDER BY path LIMIT $4",
    [prefix, offset, after, fetch],
  );
  const dirs = await lix.execute<{ path: string; lixcol_updated_at: string | null }>(
    "SELECT path, lixcol_updated_at FROM lix_directory" +
      " WHERE starts_with(path, $1) AND strpos(substr(path, $2), '/') = 0 AND path > $3" +
      " ORDER BY path LIMIT $4",
    [prefix, offset, after, fetch],
  );
  // Directories implied by deeper file paths, in case a directory row is absent.
  const implied = await lix.execute<{ path: string }>(
    "SELECT DISTINCT substr(path, 1, $2 + strpos(substr(path, $2), '/') - 2) AS path FROM lix_file" +
      " WHERE starts_with(path, $1) AND strpos(substr(path, $2), '/') > 0" +
      " ORDER BY path LIMIT $3",
    [prefix, offset, fetch * 4],
  );

  const merged = new Map<string, ListEntry>();
  for (const row of dirs.rows) {
    if (isReserved(row.path)) continue;
    merged.set(row.path, {
      name: basename(row.path),
      path: row.path,
      type: "directory",
      sizeBytes: null,
      lastModified: row.lixcol_updated_at,
    });
  }
  for (const row of implied.rows) {
    if (!row.path || isReserved(row.path) || merged.has(row.path) || row.path <= after) continue;
    merged.set(row.path, {
      name: basename(row.path),
      path: row.path,
      type: "directory",
      sizeBytes: null,
      lastModified: null,
    });
  }
  for (const row of files.rows) {
    if (isReserved(row.path)) continue;
    merged.set(row.path, {
      name: basename(row.path),
      path: row.path,
      type: "file",
      sizeBytes: Number(row.size ?? 0),
      lastModified: row.lixcol_updated_at,
    });
  }

  const sorted = [...merged.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const page = sorted.slice(0, limit);
  const nextCursor = sorted.length > limit ? (page[page.length - 1]?.path ?? null) : null;
  return { path, entries: page, nextCursor };
}
