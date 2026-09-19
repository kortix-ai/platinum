import { rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { createLix, deleteLix } from "@lix-js/sdk";
import type { DaemonConfig } from "./config.js";
import { DurabilityTracker, localHeadCommitId } from "./durability.js";
import { LixvolError, errorMessage, lixErrorCode } from "./errors.js";
import {
  copyFile,
  deletePath,
  listDirectory,
  mkdir,
  movePath,
  putFile,
  readFileBytes,
  statPath,
  usageOf,
} from "./files.js";
import {
  createBranch,
  createCheckpoint,
  listBranches,
  listCheckpoints,
  listHistory,
  mergeIntoBranch,
  restoreToCommit,
} from "./history.js";
import { logFailure, logRefusal, type LogContext } from "./log.js";
import { normalizePath } from "./paths.js";
import { RepoRegistry, readLixId, type RepoHandle } from "./repo.js";
import { VolumeRegistry, assertId, checkToken, repoPathFor, type VolumeRecord } from "./tenancy.js";
import { refuse } from "./unsupported.js";

const BASE = "/lixvol/v1";
const STREAM_CHUNK_BYTES = 64 * 1024;

export type Daemon = {
  config: DaemonConfig;
  volumes: VolumeRegistry;
  repos: RepoRegistry;
  durability: DurabilityTracker;
  fetch: (request: Request) => Promise<Response>;
  shutdown: () => Promise<void>;
};

export async function createDaemon(config: DaemonConfig): Promise<Daemon> {
  if (!config.token) {
    throw new Error("PT_LIX_DAEMON_TOKEN is required; lixvold refuses to serve unauthenticated");
  }
  const volumes = new VolumeRegistry(config.dataDir);
  await volumes.load();
  const repos = new RepoRegistry(config);
  repos.startIdleSweeper();
  const durability = new DurabilityTracker(config);

  const daemon: Daemon = {
    config,
    volumes,
    repos,
    durability,
    fetch: (request) => handle(daemon, request),
    shutdown: async () => {
      await repos.closeAll();
    },
  };
  return daemon;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function errorResponse(error: unknown, context: LogContext): Response {
  const response = buildErrorResponse(error, context);
  return response;
}

function reportUnexpected(context: LogContext, status: number, code: string, error: unknown): void {
  // Anything the daemon did not deliberately refuse is logged with its stack. A 500
  // with no trace is the worst outcome for an experimental backend.
  if (status >= 500) logFailure(context, status, code, error);
}

function buildErrorResponse(error: unknown, context: LogContext): Response {
  if (error instanceof LixvolError) {
    // Deliberate, including a deliberate 5xx: one line, no stack.
    if (error.status >= 500) logRefusal(context, error.status, error.code, error);
    return json(error.toBody(), error.status);
  }
  const code = lixErrorCode(error);
  if (code === "LIX_PARTIAL_REPLICA_OFFLINE") {
    reportUnexpected(context, 503, "lix_replica_offline", error);
    // The replica needs its authority for this read and cannot reach it. This is a
    // dependency failure, not a bug in the request.
    return json(
      {
        error: errorMessage(error),
        code: "lix_replica_offline",
        lix_code: code,
        reason:
          "the partial replica cannot reach its authority; a replica is bound to the server origin it was created against and cannot be pointed at another URL",
      },
      503,
    );
  }
  if (code) {
    const status = code === "LIX_ERROR_UNIQUE" ? 409 : 500;
    reportUnexpected(context, status, "lix_engine_error", error);
    return json({ error: errorMessage(error), code: "lix_engine_error", lix_code: code }, status);
  }
  reportUnexpected(context, 500, "lix_internal_error", error);
  return json({ error: errorMessage(error), code: "lix_internal_error" }, 500);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.trim() === "") return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw LixvolError.badRequest("request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof LixvolError) throw error;
    throw LixvolError.badRequest("request body is not valid JSON");
  }
}

function requiredString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value === "") {
    throw LixvolError.badRequest(`${field} is required`);
  }
  return value;
}

function optionalNonNegativeInt(body: Record<string, unknown>, field: string, fallback: number): number {
  const value = body[field];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw LixvolError.badRequest(`${field} must be a non-negative integer`);
  }
  return value;
}

function boundedLimit(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw === "") return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) throw LixvolError.badRequest("limit must be a positive integer");
  return Math.min(value, max);
}

function streamBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + STREAM_CHUNK_BYTES, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

async function handle(daemon: Daemon, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(BASE)) {
    return json({ error: "not found", code: "lix_not_found" }, 404);
  }
  const rest = url.pathname.slice(BASE.length) || "/";
  const segments = rest.split("/").filter(Boolean);
  // Filled in as the request is resolved, so a failure anywhere can be logged with
  // the volume it was about.
  const context: LogContext = { operation: `${request.method} ${rest}` };

  try {
    if (segments[0] === "health" && segments.length === 1) {
      return json({
        ok: true,
        service: "lixvold",
        experimental: true,
        dataDir: daemon.config.dataDir,
        openRepos: daemon.repos.openCount,
        maxOpenRepos: daemon.config.maxOpenRepos,
        volumes: daemon.volumes.list().length,
        remoteConfigured: Boolean(daemon.config.server),
      });
    }

    const presented = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (!checkToken(daemon.config.token, presented)) throw LixvolError.unauthorized();

    // Both shapes are accepted: the tenancy-explicit
    // /lixvol/v1/orgs/:orgId/volumes/... and the short /lixvol/v1/volumes/...
    // where the org must be supplied in the x-pt-org-id header.
    let orgId: string | undefined;
    let tail = segments;
    if (segments[0] === "orgs") {
      orgId = assertId(segments[1], "orgId");
      tail = segments.slice(2);
    } else {
      const header = request.headers.get("x-pt-org-id");
      if (header) orgId = assertId(header, "x-pt-org-id");
    }
    context.orgId = orgId;

    if (tail[0] !== "volumes") throw LixvolError.notFound("unknown route");

    if (tail.length === 1) {
      if (request.method === "POST") return await createVolume(daemon, request, orgId);
      if (request.method === "GET") return listVolumes(daemon, orgId);
      throw LixvolError.badRequest(`method ${request.method} not allowed on ${url.pathname}`);
    }

    const volumeId = assertId(tail[1], "volumeId");
    context.volumeId = volumeId;
    if (!orgId) {
      throw LixvolError.badRequest(
        "the owning org must be given either in the path (/lixvol/v1/orgs/:orgId/...) or in the x-pt-org-id header",
      );
    }
    const record = daemon.volumes.resolve(orgId, volumeId);
    return await volumeRoute(daemon, request, url, record, tail.slice(2));
  } catch (error) {
    return errorResponse(error, context);
  }
}

function listVolumes(daemon: Daemon, orgId: string | undefined): Response {
  if (!orgId) throw LixvolError.badRequest("orgId is required to list volumes");
  return json({
    volumes: daemon.volumes
      .list()
      .filter((record) => record.orgId === orgId)
      .map(({ volumeId, orgId: owner, sizeBytes, inodeQuota, lixId, createdAt }) => ({
        volumeId,
        orgId: owner,
        sizeBytes,
        inodeQuota,
        lixId,
        createdAt,
      })),
  });
}

async function createVolume(
  daemon: Daemon,
  request: Request,
  pathOrgId: string | undefined,
): Promise<Response> {
  const body = await readJsonBody(request);
  const orgId = assertId(pathOrgId ?? body.orgId, "orgId");
  const volumeId = assertId(body.volumeId, "volumeId");
  const sizeBytes = optionalNonNegativeInt(body, "sizeBytes", 0);
  const inodeQuota = optionalNonNegativeInt(body, "inodeQuota", 0);

  const existing = daemon.volumes.peek(volumeId);
  if (existing) {
    // Do not disclose that the id belongs to another org.
    if (existing.orgId !== orgId) throw LixvolError.notFound();
    throw LixvolError.conflict("lix_volume_exists", `volume ${volumeId} already exists`);
  }

  const repoPath = repoPathFor(daemon.config.dataDir, orgId, volumeId);
  const provisional: VolumeRecord = {
    volumeId,
    orgId,
    sizeBytes,
    inodeQuota,
    lixId: "",
    repoPath,
    createdAt: new Date().toISOString(),
  };
  const server = daemon.config.server;
  let lixId: string;
  let mode = "local_only";

  if (server) {
    // The repository has to exist on the lix-server before a local partial replica
    // can attach to it, and the server owns the id. A local repository would get a
    // locally generated lix_id the server has never heard of.
    let hosted;
    try {
      hosted = await createLix({ server: { url: server.baseUrl, headers: server.headers } });
    } catch (error) {
      throw new LixvolError(
        502,
        "lix_server_create_failed",
        `the lix-server refused to create the repository: ${errorMessage(error)}`,
        { lix_code: lixErrorCode(error) ?? null },
      );
    }
    lixId = hosted.id;
    // Materialize the local replica now, so a create that cannot attach fails loudly
    // here instead of at the first write.
    mode = await daemon.repos.withRepo({ ...provisional, lixId }, async (handle) => handle.mode);
  } else {
    lixId = await daemon.repos.withRepo(provisional, async (handle) => readLixId(handle.lix));
    // The repository was opened before its lix_id was known, so it could not have been
    // attached as a partial replica. Drop the handle so the next open uses the
    // recorded lix_id (and reports honestly if the attach fails).
    await daemon.repos.close(provisional);
  }

  const record: VolumeRecord = { ...provisional, lixId };
  await daemon.volumes.create(record);
  return json({ volumeId, orgId, repoPath, lixId, mode }, 201);
}

async function volumeRoute(
  daemon: Daemon,
  request: Request,
  url: URL,
  record: VolumeRecord,
  segments: string[],
): Promise<Response> {
  const method = request.method.toUpperCase();
  const route = segments.join("/");

  if (route === "" && method === "DELETE") {
    await daemon.repos.close(record);
    // The hosted repository is separate state: deleting only the local replica would
    // leak it on the server forever. A failure here is reported, never swallowed.
    let remoteDeleted: boolean | null = null;
    let remoteDeleteError: string | null = null;
    const server = daemon.config.server;
    if (server && record.lixId) {
      try {
        await deleteLix({ server: { url: `${server.baseUrl}/lix/${record.lixId}`, headers: server.headers } });
        remoteDeleted = true;
      } catch (error) {
        remoteDeleted = false;
        remoteDeleteError = errorMessage(error);
      }
    }
    await daemon.volumes.remove(record.volumeId);
    const volumeDir = resolve(join(daemon.config.dataDir, record.orgId, record.volumeId));
    const root = resolve(daemon.config.dataDir);
    if (volumeDir.startsWith(root + sep)) await rm(volumeDir, { recursive: true, force: true });
    return json({ volumeId: record.volumeId, deleted: true, remoteDeleted, remoteDeleteError });
  }

  if (route === "" && method === "GET") {
    return daemon.repos.withRepo(record, async (handle) => {
      const usage = await usageOf(handle.lix);
      return json({
        volumeId: record.volumeId,
        orgId: record.orgId,
        usageBytes: usage.usageBytes,
        objectCount: usage.objectCount,
        inodeCount: usage.inodeCount,
        limitBytes: record.sizeBytes,
        inodeQuota: record.inodeQuota,
        branchId: await handle.lix.activeBranchId(),
        headCommitId: await localHeadCommitId(handle.lix),
        lixId: handle.lixId,
        localLixId: handle.localLixId,
        mode: handle.mode,
      });
    });
  }

  // Operations Lix cannot perform are refused explicitly, never no-op'd.
  if (route === "files/append" || route === "files/truncate") refuse(segments[1]!);
  if (route === "files/symlink") refuse("symlink");
  if (route === "files/link") refuse("hardlink");
  if (route === "files/chmod") refuse("chmod");
  if (route === "files/chown") refuse("chown");
  if (route === "files/xattr") refuse("xattr");
  if (route === "files/lock") refuse("lock");

  if (route === "files") {
    if (method === "PUT") return putRoute(daemon, request, url, record);
    if (method === "GET") return getRoute(daemon, request, url, record);
    if (method === "DELETE") return deleteRoute(daemon, request, url, record);
    throw LixvolError.badRequest(`method ${method} not allowed on ${url.pathname}`);
  }

  if (route === "files/stat" && method === "GET") {
    const path = normalizePath(url.searchParams.get("path"));
    return daemon.repos.withRepo(record, async (handle) => json(await statPath(handle.lix, path)));
  }

  if (route === "files/list" && method === "GET") {
    const path = normalizePath(url.searchParams.get("path") ?? "/");
    const limit = boundedLimit(url.searchParams.get("limit"), 1000, 10_000);
    const rawCursor = url.searchParams.get("cursor");
    const cursor = rawCursor ? decodeCursor(rawCursor) : null;
    return daemon.repos.withRepo(record, async (handle) => {
      const result = await listDirectory(handle.lix, path, cursor, limit);
      return json({
        path: result.path,
        entries: result.entries,
        nextCursor: result.nextCursor ? encodeCursor(result.nextCursor) : null,
      });
    });
  }

  if (route === "files/mkdir" && method === "POST") {
    const body = await readJsonBody(request);
    const path = normalizePath(requiredString(body, "path"));
    return daemon.repos.withRepo(record, async (handle) => {
      await mkdir(handle.lix, record, path);
      return json({ path, type: "directory" });
    });
  }

  if (route === "files/copy" && method === "POST") {
    const body = await readJsonBody(request);
    const sourcePath = normalizePath(requiredString(body, "sourcePath"), "sourcePath");
    const destinationPath = normalizePath(requiredString(body, "destinationPath"), "destinationPath");
    return daemon.repos.withRepo(record, async (handle) => {
      const result = await copyFile(handle.lix, record, sourcePath, destinationPath);
      return json({ sourcePath, destinationPath, sizeBytes: result.sizeBytes, commitId: result.commitId });
    });
  }

  if (route === "files/move" && method === "POST") {
    const body = await readJsonBody(request);
    const sourcePath = normalizePath(requiredString(body, "sourcePath"), "sourcePath");
    const destinationPath = normalizePath(requiredString(body, "destinationPath"), "destinationPath");
    return daemon.repos.withRepo(record, async (handle) => {
      const result = await movePath(handle.lix, sourcePath, destinationPath);
      return json({ sourcePath, destinationPath, commitId: result.commitId });
    });
  }

  if (route === "sync" && method === "GET") {
    return daemon.repos.withRepo(record, async (handle) =>
      json(await daemon.durability.status(record, handle)),
    );
  }

  if (route === "sync/barrier" && method === "POST") {
    const body = await readJsonBody(request);
    const commitId = typeof body.commitId === "string" ? body.commitId : undefined;
    const verifyPath = typeof body.path === "string" ? normalizePath(body.path) : undefined;
    const timeoutMs = optionalNonNegativeInt(body, "timeoutMs", daemon.config.defaultBarrierTimeoutMs);
    return daemon.repos.withRepo(record, async (handle) =>
      json(
        await daemon.durability.barrier(record, handle, {
          commitId,
          timeoutMs,
          verifyPath,
          reattach: () => daemon.repos.reattach(record),
        }),
      ),
    );
  }

  if (route === "sync/reattach" && method === "POST") {
    // Explicit second chance for a stalled replica: close the handle and open it
    // again. A stalled replica usually resumes on its own, so this is a cheap way to
    // remove the doubt, not a repair for a known-permanent failure. It reports what
    // the reopen achieved and never claims anything about durability.
    return daemon.repos.withRepo(record, async () => {
      const handle = await daemon.repos.reattach(record);
      return json({
        volumeId: record.volumeId,
        mode: handle.mode,
        lixId: handle.lixId,
        serverAttachError: handle.serverError,
        reattached: true,
      });
    });
  }

  if (route === "history" && method === "GET") {
    const limit = boundedLimit(url.searchParams.get("limit"), 100, 1000);
    const rawPath = url.searchParams.get("path");
    const path = rawPath ? normalizePath(rawPath) : undefined;
    return daemon.repos.withRepo(record, async (handle) =>
      json({ entries: await listHistory(handle.lix, { limit, path }) }),
    );
  }

  if (route === "checkpoints") {
    if (method === "POST") {
      return daemon.repos.withRepo(record, async (handle) => json(await createCheckpoint(handle.lix), 201));
    }
    if (method === "GET") {
      const limit = boundedLimit(url.searchParams.get("limit"), 100, 1000);
      return daemon.repos.withRepo(record, async (handle) =>
        json({ checkpoints: await listCheckpoints(handle.lix, limit) }),
      );
    }
  }

  if (route === "restore" && method === "POST") {
    const body = await readJsonBody(request);
    const commitId = requiredString(body, "commitId");
    return daemon.repos.withRepo(record, async (handle) =>
      json(await restoreToCommit(handle.lix, record, commitId)),
    );
  }

  if (route === "branches") {
    if (method === "GET") {
      // Lix's internal branches (`global`) are hidden by default: they are not volume
      // branches, and offering one as a merge target strands the volume on it.
      const includeHidden = url.searchParams.get("includeHidden") === "true";
      return daemon.repos.withRepo(record, async (handle) =>
        json({ branches: await listBranches(handle.lix, { includeHidden }) }),
      );
    }
    if (method === "POST") {
      const body = await readJsonBody(request);
      const name = requiredString(body, "name");
      const from = typeof body.from === "string" ? body.from : undefined;
      return daemon.repos.withRepo(record, async (handle) =>
        json(await createBranch(handle.lix, { name, from }), 201),
      );
    }
  }

  if (segments[0] === "branches" && segments[2] === "merge" && method === "POST") {
    const targetBranchId = segments[1]!;
    const body = await readJsonBody(request);
    const sourceBranchId = requiredString(body, "sourceBranchId");
    const preview = body.preview === true;
    return daemon.repos.withRepo(record, async (handle) => {
      const result = await mergeIntoBranch(handle.lix, targetBranchId, sourceBranchId, preview);
      return json({ preview: result.preview, activeBranchId: result.activeBranchId, ...result.receipt });
    });
  }

  throw LixvolError.notFound(`unknown route ${url.pathname}`);
}

async function putRoute(
  daemon: Daemon,
  request: Request,
  url: URL,
  record: VolumeRecord,
): Promise<Response> {
  if (request.headers.get("content-range")) refuse("range_write");
  const path = normalizePath(url.searchParams.get("path"));
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > daemon.config.maxFileBytes) {
    throw LixvolError.conflict("lix_object_too_large", "object exceeds PT_LIX_MAX_FILE_BYTES", {
      limit_bytes: daemon.config.maxFileBytes,
      size_bytes: body.byteLength,
    });
  }
  return daemon.repos.withRepo(record, async (handle: RepoHandle) => {
    const result = await putFile(handle.lix, record, path, body);
    return json(
      { path: result.path, sizeBytes: result.sizeBytes, commitId: result.commitId },
      result.created ? 201 : 200,
    );
  });
}

async function getRoute(
  daemon: Daemon,
  request: Request,
  url: URL,
  record: VolumeRecord,
): Promise<Response> {
  if (request.headers.get("range")) refuse("range_read");
  const path = normalizePath(url.searchParams.get("path"));
  const bytes = await daemon.repos.withRepo(record, async (handle) => readFileBytes(handle.lix, path));
  return new Response(streamBytes(bytes), {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(bytes.byteLength),
    },
  });
}

async function deleteRoute(
  daemon: Daemon,
  request: Request,
  url: URL,
  record: VolumeRecord,
): Promise<Response> {
  const body = await readJsonBody(request);
  const rawPath = (body.path as string | undefined) ?? url.searchParams.get("path");
  const path = normalizePath(rawPath);
  const recursive = body.recursive === true || url.searchParams.get("recursive") === "true";
  return daemon.repos.withRepo(record, async (handle) => {
    const result = await deletePath(handle.lix, path, recursive);
    return json(result);
  });
}

function encodeCursor(path: string): string {
  return Buffer.from(path, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): string {
  try {
    return Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    throw LixvolError.badRequest("cursor is not a valid cursor value");
  }
}

export type RunningServer = { port: number; stop: () => Promise<void>; daemon: Daemon };

export async function startServer(config: DaemonConfig, overridePort?: number): Promise<RunningServer> {
  const daemon = await createDaemon(config);
  const server = Bun.serve({
    hostname: config.host,
    port: overridePort ?? config.port,
    // Whole-file writes: the body must be readable in one piece.
    maxRequestBodySize: config.maxFileBytes + 1024 * 1024,
    fetch: daemon.fetch,
  });
  const port = server.port;
  if (typeof port !== "number") throw new Error("Bun.serve did not report a listening port");
  return {
    port,
    daemon,
    stop: async () => {
      server.stop(true);
      await daemon.shutdown();
    },
  };
}

