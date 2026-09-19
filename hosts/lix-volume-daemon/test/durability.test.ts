import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { createVolume, startHarness, vol, type Harness } from "./harness.js";

/**
 * The barrier must never report success from a sleep, from syncHealth(), or from
 * anything other than reading the exact commit id back off the lix-server. These
 * tests pin both honest failure modes. A `proven: true` path cannot be tested here:
 * it requires a real ghcr.io/opral/lix-server, which is container-only.
 */

describe("barrier with no server configured", () => {
  let h: Harness;
  const ORG = "org-dur";
  const VOL = "vol-dur";
  const V = vol(ORG, VOL);

  beforeAll(async () => {
    h = await startHarness();
    await createVolume(h, ORG, VOL);
    await h.request(`${V}/files?path=%2Fa.txt`, { method: "PUT", body: "a" });
  });
  afterAll(async () => {
    await h.stop();
  });

  test("the barrier refuses with 409 lix_no_remote_configured, never proven:true", async () => {
    const { status, body } = await h.json<{ code: string; proven?: boolean }>(`${V}/sync/barrier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timeoutMs: 500 }),
    });
    expect(status).toBe(409);
    expect(body.code).toBe("lix_no_remote_configured");
    expect(body.proven).toBeUndefined();
  });

  test("sync status reports local_only with nothing ever proven", async () => {
    const { status, body } = await h.json<{
      mode: string;
      state: string;
      localHeadCommitId: string;
      lastProvenRemoteCommitId: string | null;
      lastProvenAt: string | null;
      unprovenCommits: number;
      appliedCursor: number | null;
    }>(`${V}/sync`);
    expect(status).toBe(200);
    expect(body.mode).toBe("local_only");
    expect(body.localHeadCommitId).toBeTruthy();
    expect(body.lastProvenRemoteCommitId).toBeNull();
    expect(body.lastProvenAt).toBeNull();
    expect(body.unprovenCommits).toBeGreaterThan(0);
  });

  test("sync status reports no stall for a local-only volume", async () => {
    const { body } = await h.json<{ uploadStalled: boolean; stalledForMs: number | null; stallSignature: string | null }>(
      `${V}/sync`,
    );
    expect(body.uploadStalled).toBe(false);
    expect(body.stallSignature).toBeNull();
    expect(body.stalledForMs).toBeNull();
  });

  test("reattach reopens the repository and keeps serving the same data", async () => {
    await h.request(`${V}/files?path=%2Freattach.txt`, { method: "PUT", body: "survives" });
    const { status, body } = await h.json<{ reattached: boolean; mode: string; serverAttachError: unknown }>(
      `${V}/sync/reattach`,
      { method: "POST" },
    );
    expect(status).toBe(200);
    expect(body.reattached).toBe(true);
    expect(body.mode).toBe("local_only");
    expect(body.serverAttachError).toBeNull();
    const read = await h.request(`${V}/files?path=%2Freattach.txt`);
    expect(await read.text()).toBe("survives");
  });

  test("unprovenCommits grows as commits are made", async () => {
    const before = await h.json<{ unprovenCommits: number }>(`${V}/sync`);
    await h.request(`${V}/files?path=%2Fb.txt`, { method: "PUT", body: "b" });
    await h.request(`${V}/files?path=%2Fc.txt`, { method: "PUT", body: "c" });
    const after = await h.json<{ unprovenCommits: number }>(`${V}/sync`);
    expect(after.body.unprovenCommits).toBe(before.body.unprovenCommits + 2);
  });
});

describe("barrier against a server that never observes the commit", () => {
  let h: Harness;
  let stub: ReturnType<typeof Bun.serve>;
  let requests: string[] = [];
  const ORG = "org-dur2";
  const VOL = "vol-dur2";
  const V = vol(ORG, VOL);

  beforeAll(async () => {
    stub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        requests.push(new URL(request.url).pathname);
        // A server that is reachable but never serves the repository.
        return Response.json({ error: "unavailable" }, { status: 503 });
      },
    });
    // The volume is created while no server is configured (the stub cannot speak the
    // Lix server protocol), then the daemon is restarted on the same data directory
    // with the stub configured: a real head commit that the server will never serve.
    const seed = await startHarness();
    await createVolume(seed, ORG, VOL);
    await seed.request(`${V}/files?path=%2Fa.txt`, { method: "PUT", body: "a" });
    const dataDir = seed.dataDir;
    await seed.server.stop();
    h = await startHarness({
      PT_LIX_DATA_DIR: dataDir,
      PT_LIX_SERVER_URL: `http://127.0.0.1:${stub.port}`,
    });
  });
  afterAll(async () => {
    const dataDir = h.dataDir;
    await h.stop();
    stub.stop(true);
    await rm(dataDir, { recursive: true, force: true });
  });
  afterEach(() => {
    requests = [];
  });

  test("the barrier returns 504 lix_durability_unproven with proven:false", async () => {
    const started = Date.now();
    const { status, body } = await h.json<{
      code: string;
      proven: boolean;
      commitId: string;
      method: string;
      reason: string;
      attempts: number;
      lastError: { code: string } | null;
    }>(`${V}/sync/barrier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timeoutMs: 1200 }),
    });
    expect(status).toBe(504);
    expect(body.code).toBe("lix_durability_unproven");
    expect(body.proven).toBe(false);
    expect(body.method).toBe("remote_read_back");
    expect(body.commitId).toBeTruthy();
    expect(body.reason).toContain("not observable");
    expect(body.attempts).toBeGreaterThan(0);
    expect(body.lastError).not.toBeNull();
    // It really waited for the deadline rather than failing fast and claiming success.
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    // It really talked to the server.
    expect(requests.length).toBeGreaterThan(0);
  }, 20_000);

  test("a failed barrier records nothing as proven", async () => {
    const { body } = await h.json<{ lastProvenRemoteCommitId: string | null; lastProvenAt: string | null }>(
      `${V}/sync`,
    );
    expect(body.lastProvenRemoteCommitId).toBeNull();
    expect(body.lastProvenAt).toBeNull();
  });

  test("a barrier for an explicit commit id fails for that id, not for the head", async () => {
    const written = await h.request(`${V}/files?path=%2Fexplicit.txt`, { method: "PUT", body: "e" });
    const commitId = ((await written.json()) as { commitId: string }).commitId;
    const { status, body } = await h.json<{ commitId: string; proven: boolean }>(`${V}/sync/barrier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commitId, timeoutMs: 600 }),
    });
    expect(status).toBe(504);
    expect(body.commitId).toBe(commitId);
    expect(body.proven).toBe(false);
  }, 20_000);

  test("creating a volume against a server that refuses fails loudly, with no half-made volume", async () => {
    const { status, body } = await h.json<{ code: string }>(`/orgs/${ORG}/volumes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ volumeId: "never-created" }),
    });
    expect(status).toBe(502);
    expect(body.code).toBe("lix_server_create_failed");
    expect((await h.json(vol(ORG, "never-created"))).status).toBe(404);
  }, 20_000);

  test("reattach against an unreachable server reports the attach failure, not success", async () => {
    const { status, body } = await h.json<{ mode: string; serverAttachError: { code: string } | null }>(
      `${V}/sync/reattach`,
      { method: "POST" },
    );
    expect(status).toBe(200);
    expect(body.mode).toBe("local_only");
    expect(body.serverAttachError).not.toBeNull();
  }, 30_000);

  test("sync status surfaces the failed replica attach instead of implying replication", async () => {
    const { body } = await h.json<{ mode: string; serverAttachError: { code: string; message: string } | null }>(
      `${V}/sync`,
    );
    expect(body.mode).toBe("local_only");
    expect(body.serverAttachError).not.toBeNull();
    expect(typeof body.serverAttachError?.code).toBe("string");
  });
});
