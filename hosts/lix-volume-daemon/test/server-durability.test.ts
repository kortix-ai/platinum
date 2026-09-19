import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLix } from "@lix-js/sdk";
import { createVolume, startHarness, vol, TOKEN, type Harness } from "./harness.js";

/**
 * End-to-end tests against a REAL lix-server.
 *
 * Skipped unless both are set:
 *   PT_LIX_TEST_SERVER_URL         base URL of a reachable lix-server
 *   PT_LIX_TEST_SERVER_TOKEN_FILE  file holding its bearer token (never logged)
 *
 * These are the only tests that can exercise `proven: true`; everything else in the
 * suite can only pin the honest failure modes.
 */
const SERVER_URL = process.env.PT_LIX_TEST_SERVER_URL;
const TOKEN_FILE = process.env.PT_LIX_TEST_SERVER_TOKEN_FILE;
const ENABLED = Boolean(SERVER_URL && TOKEN_FILE && existsSync(TOKEN_FILE));

const ORG = "org-live";

/** Reads the token only where a header is unavoidable. Never printed. */
function authHeaders(): Record<string, string> {
  return { authorization: `Bearer ${readFileSync(TOKEN_FILE!, "utf8").trim()}` };
}

/** Independent ground truth: is this commit readable on the server right now? */
async function commitIsOnServer(lixId: string, commitId: string): Promise<boolean> {
  const remote = await openLix({
    server: { mode: "remote", url: `${SERVER_URL}/lix/${lixId}`, headers: authHeaders() },
  });
  try {
    const found = await remote.execute("SELECT id FROM lix_commit WHERE id = $1", [commitId]);
    return found.rows.length > 0;
  } finally {
    await remote.close().catch(() => undefined);
  }
}

describe.skipIf(!ENABLED)("against a real lix-server", () => {
  let h: Harness;
  const created: string[] = [];

  beforeAll(async () => {
    h = await startHarness({
      PT_LIX_SERVER_URL: SERVER_URL,
      PT_LIX_SERVER_TOKEN_FILE: TOKEN_FILE,
    });
  });

  afterAll(async () => {
    await h.stop();
  });

  /** Runs last: hosted repositories must not be left behind on a shared server. */
  async function deleteAllCreated(): Promise<Array<{ volumeId: string; remoteDeleted: unknown }>> {
    const results = await Promise.all(
      created.map(async (volumeId) => {
        const { body } = await h.json<{ remoteDeleted: unknown }>(vol(ORG, volumeId), { method: "DELETE" });
        return { volumeId, remoteDeleted: body.remoteDeleted };
      }),
    );
    created.length = 0;
    return results;
  }

  async function liveVolume(volumeId: string): Promise<{ V: string; lixId: string; mode: string }> {
    const body = (await createVolume(h, ORG, volumeId)) as { lixId: string; mode: string };
    created.push(volumeId);
    return { V: vol(ORG, volumeId), lixId: body.lixId, mode: body.mode };
  }

  test("a volume is created on the server and attaches as a real partial replica", async () => {
    const { V, lixId, mode } = await liveVolume("live-attach");
    expect(lixId).toMatch(/^[0-9a-f-]{36}$/);
    expect(mode).toBe("partial_replica");

    const { status, body } = await h.json<{
      mode: string;
      state: string;
      appliedCursor: number | null;
      observedCursor: number | null;
      localHeadCommitId: string;
      lastProvenRemoteCommitId: string | null;
      unprovenCommits: number;
      serverAttachError: unknown;
      failures: Record<string, unknown>;
    }>(`${V}/sync`);
    expect(status).toBe(200);
    expect(body.mode).toBe("partial_replica");
    expect(body.serverAttachError).toBeNull();
    expect(body.localHeadCommitId).toBeTruthy();
    // Nothing has been proven yet: attaching is not durability.
    expect(body.lastProvenRemoteCommitId).toBeNull();
    console.log(
      `[live] attached sync status: state=${body.state} applied=${body.appliedCursor} observed=${body.observedCursor}` +
        ` unproven=${body.unprovenCommits} failures=${JSON.stringify(body.failures)}`,
    );
  }, 180_000);

  test("the barrier proves a real write, and the proof is a genuine server read-back", async () => {
    const { V, lixId } = await liveVolume("live-proof");
    const written = await h.request(`${V}/files?path=%2Fproof.txt`, { method: "PUT", body: "proven bytes" });
    expect(written.status).toBe(201);
    const commitId = ((await written.json()) as { commitId: string }).commitId;

    const startedAt = Date.now();
    const { status, body } = await h.json<{
      proven: boolean;
      commitId: string;
      method: string;
      elapsedMs: number;
      verifiedFiles: number;
      attempts: number;
      serverUrl: string;
    }>(`${V}/sync/barrier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commitId, path: "/proof.txt", timeoutMs: 60_000 }),
    });
    const wallClockMs = Date.now() - startedAt;

    if (status !== 200) {
      const diag = await h.json(`${V}/sync`);
      console.log(`[live] barrier FAILED: ${JSON.stringify(body)}`);
      console.log(`[live] sync after failed barrier: ${JSON.stringify(diag.body)}`);
      console.log(`[live] independent read-back sees commit: ${await commitIsOnServer(lixId, commitId)}`);
    }
    expect(status).toBe(200);
    expect(body.proven).toBe(true);
    expect(body.commitId).toBe(commitId);
    expect(body.method).toBe("remote_read_back");
    expect(body.verifiedFiles).toBe(1);
    console.log(
      `[live] PROVEN commit in ${body.elapsedMs} ms (wall clock ${wallClockMs} ms) after ${body.attempts} attempt(s)`,
    );

    // The proof is not self-reported: an independent remote handle sees the commit.
    expect(await commitIsOnServer(lixId, commitId)).toBe(true);
  }, 180_000);

  test("a proven barrier updates the sync status and clears the unproven backlog", async () => {
    const { V } = await liveVolume("live-status");
    const written = await h.request(`${V}/files?path=%2Fa.txt`, { method: "PUT", body: "a" });
    const commitId = ((await written.json()) as { commitId: string }).commitId;
    const barrier = await h.json<{ proven: boolean }>(`${V}/sync/barrier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commitId, timeoutMs: 60_000 }),
    });
    expect(barrier.status).toBe(200);

    const { body } = await h.json<{
      lastProvenRemoteCommitId: string | null;
      lastProvenAt: string | null;
      unprovenCommits: number;
    }>(`${V}/sync`);
    expect(body.lastProvenRemoteCommitId).toBe(commitId);
    expect(new Date(body.lastProvenAt!).toString()).not.toBe("Invalid Date");
    expect(body.unprovenCommits).toBe(0);

    // A further write is immediately visible as unproven again.
    await h.request(`${V}/files?path=%2Fb.txt`, { method: "PUT", body: "b" });
    const after = await h.json<{ unprovenCommits: number }>(`${V}/sync`);
    expect(after.body.unprovenCommits).toBe(1);
  }, 180_000);

  test("the barrier still refuses a commit id the real server does not have", async () => {
    const { V, lixId } = await liveVolume("live-absent");
    await h.request(`${V}/files?path=%2Fa.txt`, { method: "PUT", body: "a" });
    const fabricated = "01a0b6de-0000-7000-8000-0000000000ff";
    expect(await commitIsOnServer(lixId, fabricated)).toBe(false);

    const { status, body } = await h.json<{ proven: boolean; code: string; commitId: string }>(
      `${V}/sync/barrier`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ commitId: fabricated, timeoutMs: 3000 }),
      },
    );
    expect(status).toBe(504);
    expect(body.proven).toBe(false);
    expect(body.code).toBe("lix_durability_unproven");
    expect(body.commitId).toBe(fabricated);
  }, 180_000);

  test("deleting a volume deletes the hosted repository too", async () => {
    const { V } = await liveVolume("live-delete");
    await h.request(`${V}/files?path=%2Fa.txt`, { method: "PUT", body: "a" });
    const { status, body } = await h.json<{ deleted: boolean; remoteDeleted: boolean; remoteDeleteError: string | null }>(
      V,
      { method: "DELETE" },
    );
    expect(status).toBe(200);
    expect(body.deleted).toBe(true);
    expect(body.remoteDeleted).toBe(true);
    expect(body.remoteDeleteError).toBeNull();
    created.splice(created.indexOf("live-delete"), 1);
  }, 180_000);

  test("cleanup: every hosted repository created by these tests is removed", async () => {
    const results = await deleteAllCreated();
    for (const result of results) expect(result.remoteDeleted).toBe(true);
    console.log(`[live] cleaned up ${results.length} hosted repositories`);
  }, 300_000);

  test("a locally acknowledged write lost to SIGKILL is reported UNPROVEN, never proven", async () => {
    // A daemon in its own process, so it can be killed the way a crash kills it.
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
    const port = probe.port!;
    probe.stop(true);

    const dataDir = mkdtempSync(join(tmpdir(), "lixvold-kill-"));
    const child = Bun.spawn(
      [process.execPath, "src/index.ts"],
      {
        cwd: import.meta.dir.replace(/\/test$/, ""),
        env: {
          ...process.env,
          PT_LIX_DATA_DIR: dataDir,
          PT_LIX_DAEMON_TOKEN: TOKEN,
          PT_LIX_DAEMON_PORT: String(port),
          PT_LIX_SERVER_URL: SERVER_URL,
          PT_LIX_SERVER_TOKEN_FILE: TOKEN_FILE,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const childBase = `http://127.0.0.1:${port}/lixvol/v1`;
    const auth = { authorization: `Bearer ${TOKEN}` };

    let lixId = "";
    let commitId = "";
    try {
      for (let i = 0; i < 100; i++) {
        try {
          if ((await fetch(`${childBase}/health`)).ok) break;
        } catch {
          // not up yet
        }
        await Bun.sleep(200);
      }
      const createdResponse = await fetch(`${childBase}/orgs/${ORG}/volumes`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ volumeId: "live-sigkill" }),
      });
      expect(createdResponse.status).toBe(201);
      lixId = ((await createdResponse.json()) as { lixId: string }).lixId;

      const write = await fetch(`${childBase}/orgs/${ORG}/volumes/live-sigkill/files?path=%2Fdoomed.txt`, {
        method: "PUT",
        headers: auth,
        body: "acknowledged locally, maybe never sent",
      });
      expect(write.status).toBe(201);
      commitId = ((await write.json()) as { commitId: string }).commitId;
    } finally {
      // The write was acknowledged by lix.execute(); kill without any grace period.
      child.kill("SIGKILL");
      await child.exited;
    }

    // Ground truth at this instant, read straight off the server.
    const onServerBeforeBarrier = await commitIsOnServer(lixId, commitId);
    console.log(
      `[live] after SIGKILL the acknowledged commit was ${onServerBeforeBarrier ? "ALREADY ON" : "NOT ON"} the server`,
    );

    // A fresh daemon on the same data directory answers for that volume.
    const restarted = await startHarness({
      PT_LIX_DATA_DIR: dataDir,
      PT_LIX_SERVER_URL: SERVER_URL,
      PT_LIX_SERVER_TOKEN_FILE: TOKEN_FILE,
    });
    try {
      const { status, body } = await restarted.json<{ proven: boolean; code?: string }>(
        `${vol(ORG, "live-sigkill")}/sync/barrier`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ commitId, timeoutMs: 4000 }),
        },
      );
      if (status === 200) {
        // Only acceptable if the commit really is observable on the server.
        expect(body.proven).toBe(true);
        expect(await commitIsOnServer(lixId, commitId)).toBe(true);
      } else {
        expect(status).toBe(504);
        expect(body.proven).toBe(false);
        expect(body.code).toBe("lix_durability_unproven");
      }
      console.log(
      `[live] barrier after SIGKILL returned HTTP ${status} (proven=${body.proven}) —` +
        ` the commit was ${onServerBeforeBarrier ? "already" : "NOT"} on the server at kill time,` +
        " so a locally acknowledged write can exist only on this host until the replica uploads it",
    );
    } finally {
      // Delete through the daemon that knows the volume, so the hosted repository goes too.
      await restarted.request(vol(ORG, "live-sigkill"), { method: "DELETE" }).catch(() => undefined);
      await restarted.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 300_000);
});
