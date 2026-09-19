import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { Lix } from "@lix-js/sdk";
import { mergeIntoBranch } from "../src/history.js";
import { rm, writeFile } from "node:fs/promises";
import { createVolume, startHarness, vol, type Harness } from "./harness.js";

/**
 * Regressions for a merge that stranded a volume on Lix's internal `global` branch:
 * while a volume sits there every read path reports it empty, and no request moves it
 * back.
 */
const HIDDEN_GLOBAL = "ffffffff-ffff-7fff-bfff-ffffffffffff";

let h: Harness;
const ORG = "org-merge";

beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.stop();
});

async function fresh(name: string): Promise<string> {
  await createVolume(h, ORG, name);
  const V = vol(ORG, name);
  await h.request(`${V}/files?path=%2Fdata.txt`, { method: "PUT", body: "tenant data" });
  return V;
}

async function branchesOf(V: string, includeHidden = false): Promise<Array<{ branchId: string; name: string; hidden: boolean; active: boolean }>> {
  const { body } = await h.json<{ branches: Array<{ branchId: string; name: string; hidden: boolean; active: boolean }> }>(
    `${V}/branches${includeHidden ? "?includeHidden=true" : ""}`,
  );
  return body.branches;
}

/** Everything a tenant reads must still show the volume's data. */
async function expectVolumeVisible(V: string): Promise<void> {
  const info = await h.json<{ usageBytes: number; objectCount: number; branchId: string }>(V);
  expect(info.body.objectCount).toBeGreaterThan(0);
  expect(info.body.usageBytes).toBeGreaterThan(0);
  expect(info.body.branchId).not.toBe(HIDDEN_GLOBAL);
  const file = await h.request(`${V}/files?path=%2Fdata.txt`);
  expect(file.status).toBe(200);
  expect(await file.text()).toBe("tenant data");
  const history = await h.json<{ entries: unknown[] }>(`${V}/history?limit=10`);
  expect(history.body.entries.length).toBeGreaterThan(0);
}

describe("internal branches are not volume branches", () => {
  test("GET /branches hides Lix's internal global branch by default", async () => {
    const V = await fresh("merge-list");
    const listed = await branchesOf(V);
    expect(listed.some((branch) => branch.branchId === HIDDEN_GLOBAL)).toBe(false);
    expect(listed.some((branch) => branch.name === "global")).toBe(false);
    expect(listed.every((branch) => branch.hidden === false)).toBe(true);
  });

  test("includeHidden=true shows it, marked hidden", async () => {
    const V = await fresh("merge-list-hidden");
    const listed = await branchesOf(V, true);
    const global = listed.find((branch) => branch.branchId === HIDDEN_GLOBAL);
    expect(global).toBeDefined();
    expect(global?.hidden).toBe(true);
  });

  test("merging INTO the internal branch is refused, and the volume stays visible", async () => {
    const V = await fresh("merge-into-global");
    const before = await branchesOf(V);
    const main = before.find((branch) => branch.active)!;
    const topic = await h.json<{ branchId: string }>(`${V}/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "topic" }),
    });

    const { status, body } = await h.json<{ code: string; branchId: string; role: string }>(
      `${V}/branches/${HIDDEN_GLOBAL}/merge`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceBranchId: topic.body.branchId }),
      },
    );
    expect(status).toBe(409);
    expect(body.code).toBe("lix_hidden_branch");
    expect(body.branchId).toBe(HIDDEN_GLOBAL);
    expect(body.role).toBe("target");

    // The active branch did not move and nothing became invisible.
    const after = await branchesOf(V);
    expect(after.find((branch) => branch.active)?.branchId).toBe(main.branchId);
    await expectVolumeVisible(V);
  });

  test("merging FROM the internal branch is refused too", async () => {
    const V = await fresh("merge-from-global");
    const main = (await branchesOf(V)).find((branch) => branch.active)!;
    const { status, body } = await h.json<{ code: string; role: string }>(
      `${V}/branches/${main.branchId}/merge`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceBranchId: HIDDEN_GLOBAL }),
      },
    );
    expect(status).toBe(409);
    expect(body.code).toBe("lix_hidden_branch");
    expect(body.role).toBe("source");
    await expectVolumeVisible(V);
  });

  test("a volume already stranded on the internal branch is repaired when reopened", async () => {
    const V = await fresh("merge-stranded");
    const record = h.server.daemon.volumes.resolve(ORG, "merge-stranded");

    // Put the volume exactly where the bug left it.
    await h.server.daemon.repos.withRepo(record, async (handle) => {
      await handle.lix.switchBranch({ branchId: HIDDEN_GLOBAL });
    });
    const stranded = await h.json<{ objectCount: number; branchId: string }>(V);
    expect(stranded.body.branchId).toBe(HIDDEN_GLOBAL);
    expect(stranded.body.objectCount).toBe(0);

    // Reopening the repository repairs it.
    await h.server.daemon.repos.close(record);
    await expectVolumeVisible(V);
  });
});

describe("a failed merge never moves the active branch", () => {
  /** A Lix stand-in whose merge throws, to exercise the unwind deterministically. */
  function stubLix(state: { active: string; switches: string[] }): Lix {
    const branches = [
      { id: "b-main", name: "main", hidden: false, commit_id: "c1", working_base_commit_id: "c1" },
      { id: "b-topic", name: "topic", hidden: false, commit_id: "c1", working_base_commit_id: "c1" },
    ];
    return {
      execute: async () => ({ columns: [], rows: branches, rowsAffected: 0, notices: [], commit: null }),
      activeBranchId: async () => state.active,
      switchBranch: async ({ branchId }: { branchId: string }) => {
        state.switches.push(branchId);
        state.active = branchId;
        return { branchId };
      },
      mergeBranch: async () => {
        throw new Error("merge exploded");
      },
      mergeBranchPreview: async () => {
        throw new Error("preview exploded");
      },
    } as unknown as Lix;
  }

  test("a merge that throws switches back to the original branch", async () => {
    const state = { active: "b-main", switches: [] as string[] };
    await expect(mergeIntoBranch(stubLix(state), "b-topic", "b-main", false)).rejects.toThrow(
      "merge exploded",
    );
    expect(state.switches).toEqual(["b-topic", "b-main"]);
    expect(state.active).toBe("b-main");
  });

  test("a preview that throws switches back too", async () => {
    const state = { active: "b-main", switches: [] as string[] };
    await expect(mergeIntoBranch(stubLix(state), "b-topic", "b-main", true)).rejects.toThrow(
      "preview exploded",
    );
    expect(state.active).toBe("b-main");
  });
});

describe("a preview never claims it committed", () => {
  test("the outcome of a preview is phrased as a would-be outcome and says it wrote nothing", async () => {
    const V = await fresh("merge-preview-wording");
    const main = (await branchesOf(V)).find((branch) => branch.active)!;
    const topic = await h.json<{ branchId: string }>(`${V}/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "topic" }),
    });
    await h.request(`${V}/files?path=%2Fmore.txt`, { method: "PUT", body: "more" });

    const { status, body } = await h.json<{
      preview: boolean;
      outcome: string;
      lixOutcome: string;
      wrote: boolean;
    }>(`${V}/branches/${main.branchId}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceBranchId: topic.body.branchId, preview: true }),
    });
    expect(status).toBe(200);
    expect(body.preview).toBe(true);
    expect(body.wrote).toBe(false);
    expect(body.outcome).not.toBe("mergeCommitted");
    expect(["alreadyUpToDate", "wouldFastForward", "wouldCommitMerge"]).toContain(body.outcome);
    // The raw Lix wording is still available, just never on its own.
    expect(typeof body.lixOutcome).toBe("string");
  });

  test("a real merge says it wrote", async () => {
    const V = await fresh("merge-real-wording");
    const main = (await branchesOf(V)).find((branch) => branch.active)!;
    const topic = await h.json<{ branchId: string }>(`${V}/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "topic" }),
    });
    const { status, body } = await h.json<{ preview: boolean; wrote: boolean; outcome: string }>(
      `${V}/branches/${main.branchId}/merge`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceBranchId: topic.body.branchId }),
      },
    );
    expect(status).toBe(200);
    expect(body.preview).toBe(false);
    expect(body.wrote).toBe(true);
    expect(["alreadyUpToDate", "fastForward", "mergeCommitted"]).toContain(body.outcome);
  });
});

describe("unexpected failures are logged", () => {
  test("a malformed commit id is a 400, not a 500, and is not logged as a failure", async () => {
    const V = await fresh("merge-badcommit");
    const spy = spyOn(console, "error");
    try {
      const { status, body } = await h.json<{ code: string }>(`${V}/restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ commitId: "definitely-not-a-commit-id" }),
      });
      expect(status).toBe(400);
      expect(body.code).toBe("lix_invalid_request");
      const logged = spy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logged).not.toContain("[lixvold] ERROR");
    } finally {
      spy.mockRestore();
    }
  });

  test("a 5xx logs the volume, the org and the operation", async () => {
    const volumeId = "merge-brokenrepo";
    const V = await fresh(volumeId);
    const record = h.server.daemon.volumes.resolve(ORG, volumeId);
    await h.server.daemon.repos.close(record);

    // Make the repository path impossible to open, the way a broken disk would.
    await rm(record.repoPath, { recursive: true, force: true });
    await writeFile(record.repoPath, "not a directory");

    const spy = spyOn(console, "error");
    try {
      const { status } = await h.json(V);
      expect(status).toBeGreaterThanOrEqual(500);
      const logged = spy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logged).toContain("[lixvold] ERROR");
      expect(logged).toContain(volumeId);
      expect(logged).toContain(ORG);
      expect(logged).toContain("GET");
    } finally {
      spy.mockRestore();
    }
  });
});
