import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createVolume, startHarness, vol, type Harness } from "./harness.js";

let h: Harness;
const ORG = "org-history";

beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.stop();
});

async function fresh(name: string): Promise<string> {
  await createVolume(h, ORG, name);
  return vol(ORG, name);
}

async function put(V: string, path: string, body: string): Promise<Response> {
  return h.request(`${V}/files?path=${encodeURIComponent(path)}`, { method: "PUT", body });
}

async function read(V: string, path: string): Promise<{ status: number; text: string }> {
  const response = await h.request(`${V}/files?path=${encodeURIComponent(path)}`);
  return { status: response.status, text: await response.text() };
}

describe("history", () => {
  test("history lists the change that a write produced", async () => {
    const V = await fresh("hist-basic");
    const written = await put(V, "/note.txt", "first");
    const commitId = ((await written.json()) as { commitId: string }).commitId;
    const { status, body } = await h.json<{ entries: Array<{ changeType: string; path: string; commitId: string; sizeBytes: number }> }>(
      `${V}/history?limit=50&path=${encodeURIComponent("/note.txt")}`,
    );
    expect(status).toBe(200);
    const entry = body.entries.find((e) => e.commitId === commitId);
    expect(entry).toBeDefined();
    expect(entry?.changeType).toBe("added");
    expect(entry?.path).toBe("/note.txt");
    expect(entry?.sizeBytes).toBe(5);
  });

  test("history records a modification after an overwrite", async () => {
    const V = await fresh("hist-modify");
    await put(V, "/m.txt", "one");
    await put(V, "/m.txt", "two");
    const { body } = await h.json<{ entries: Array<{ changeType: string }> }>(
      `${V}/history?limit=50&path=${encodeURIComponent("/m.txt")}`,
    );
    const kinds = body.entries.map((e) => e.changeType);
    expect(kinds).toContain("modified");
    expect(kinds).toContain("added");
  });
});

describe("checkpoints and restore", () => {
  test("a checkpoint is created and listed", async () => {
    const V = await fresh("cp-list");
    await put(V, "/a.txt", "a");
    const created = await h.json<{ commitId: string }>(`${V}/checkpoints`, { method: "POST" });
    expect(created.status).toBe(201);
    expect(created.body.commitId).toBeTruthy();
    const listed = await h.json<{ checkpoints: Array<{ commitId: string; createdAt: string }> }>(`${V}/checkpoints`);
    expect(listed.status).toBe(200);
    expect(listed.body.checkpoints.map((c) => c.commitId)).toContain(created.body.commitId);
  });

  test("restore actually restores the old content", async () => {
    const V = await fresh("cp-restore");
    await put(V, "/doc.txt", "version-one");
    await put(V, "/keep.txt", "kept");
    const checkpoint = await h.json<{ commitId: string }>(`${V}/checkpoints`, { method: "POST" });

    await put(V, "/doc.txt", "version-two-changed");
    await put(V, "/added-later.txt", "should disappear");
    expect((await read(V, "/doc.txt")).text).toBe("version-two-changed");

    const restored = await h.json<{ restoredFiles: number; removedFiles: number; commitId: string }>(
      `${V}/restore`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ commitId: checkpoint.body.commitId }),
      },
    );
    expect(restored.status).toBe(200);
    expect(restored.body.commitId).toBeTruthy();

    expect((await read(V, "/doc.txt")).text).toBe("version-one");
    expect((await read(V, "/keep.txt")).text).toBe("kept");
    expect((await read(V, "/added-later.txt")).status).toBe(404);
  });

  test("restore brings back a deleted file", async () => {
    const V = await fresh("cp-undelete");
    await put(V, "/gone.txt", "still here");
    const checkpoint = await h.json<{ commitId: string }>(`${V}/checkpoints`, { method: "POST" });
    await h.request(`${V}/files`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/gone.txt" }),
    });
    expect((await read(V, "/gone.txt")).status).toBe(404);

    await h.json(`${V}/restore`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commitId: checkpoint.body.commitId }),
    });
    expect((await read(V, "/gone.txt")).text).toBe("still here");
  });

  test("restoring an unknown commit is 404, not a silent no-op", async () => {
    const V = await fresh("cp-unknown");
    await put(V, "/x.txt", "x");
    const { status, body } = await h.json<{ code: string }>(`${V}/restore`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commitId: "01a0b6de-0000-7000-8000-000000000000" }),
    });
    expect(status).toBe(404);
    expect(body.code).toBe("lix_not_found");
    expect((await read(V, "/x.txt")).text).toBe("x");
  });
});

describe("branches", () => {
  test("branches are listed with the active one marked", async () => {
    const V = await fresh("br-list");
    await put(V, "/a.txt", "a");
    const { body } = await h.json<{ branches: Array<{ name: string; active: boolean; branchId: string }> }>(
      `${V}/branches`,
    );
    const active = body.branches.filter((b) => b.active);
    expect(active).toHaveLength(1);
    expect(active[0]?.name).toBe("main");
  });

  test("a branch is created and appears in the list", async () => {
    const V = await fresh("br-create");
    await put(V, "/a.txt", "a");
    const created = await h.json<{ branchId: string; name: string }>(`${V}/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "feature" }),
    });
    expect(created.status).toBe(201);
    const { body } = await h.json<{ branches: Array<{ branchId: string; name: string }> }>(`${V}/branches`);
    expect(body.branches.map((b) => b.name)).toContain("feature");
  });

  test("merge preview reports the outcome without changing the active branch", async () => {
    const V = await fresh("br-merge");
    await put(V, "/base.txt", "base");
    const branches = await h.json<{ branches: Array<{ branchId: string; name: string; active: boolean }> }>(
      `${V}/branches`,
    );
    const main = branches.body.branches.find((b) => b.name === "main")!;
    const feature = await h.json<{ branchId: string }>(`${V}/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "topic" }),
    });

    const preview = await h.json<{ preview: boolean; outcome: string }>(
      `${V}/branches/${main.branchId}/merge`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceBranchId: feature.body.branchId, preview: true }),
      },
    );
    expect(preview.status).toBe(200);
    expect(preview.body.preview).toBe(true);
    expect(typeof preview.body.outcome).toBe("string");

    const after = await h.json<{ branches: Array<{ name: string; active: boolean }> }>(`${V}/branches`);
    expect(after.body.branches.find((b) => b.active)?.name).toBe("main");
  });

  test("merging a branch into the active branch reports a receipt", async () => {
    const V = await fresh("br-merge-real");
    await put(V, "/base.txt", "base");
    const branches = await h.json<{ branches: Array<{ branchId: string; name: string }> }>(`${V}/branches`);
    const main = branches.body.branches.find((b) => b.name === "main")!;
    const topic = await h.json<{ branchId: string }>(`${V}/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "topic2" }),
    });
    const merged = await h.json<{ outcome: string; targetBranchId: string; activeBranchId: string }>(
      `${V}/branches/${main.branchId}/merge`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceBranchId: topic.body.branchId }),
      },
    );
    expect(merged.status).toBe(200);
    expect(merged.body.targetBranchId).toBe(main.branchId);
    expect(merged.body.activeBranchId).toBe(main.branchId);
    expect(["alreadyUpToDate", "fastForward", "mergeCommitted"]).toContain(merged.body.outcome);
  });

  test("merging an unknown branch is 404", async () => {
    const V = await fresh("br-unknown");
    await put(V, "/a.txt", "a");
    const branches = await h.json<{ branches: Array<{ branchId: string; name: string }> }>(`${V}/branches`);
    const main = branches.body.branches.find((b) => b.name === "main")!;
    const { status } = await h.json(`${V}/branches/${main.branchId}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceBranchId: "00000000-0000-7000-8000-000000000000" }),
    });
    expect(status).toBe(404);
  });
});
