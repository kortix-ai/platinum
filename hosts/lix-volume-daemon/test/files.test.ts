import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createVolume, startHarness, vol, type Harness } from "./harness.js";

let h: Harness;
const ORG = "org-files";
const VOL = "vol-files";
const V = vol(ORG, VOL);

beforeAll(async () => {
  h = await startHarness();
  await createVolume(h, ORG, VOL);
});
afterAll(async () => {
  await h.stop();
});

async function put(path: string, body: string | Uint8Array): Promise<Response> {
  return h.request(`${V}/files?path=${encodeURIComponent(path)}`, { method: "PUT", body });
}

describe("file operations", () => {
  test("put then get round-trips the exact bytes", async () => {
    const bytes = new Uint8Array([0, 1, 2, 255, 128, 10, 13]);
    const created = await put("/bin/blob.dat", bytes);
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { commitId: string; sizeBytes: number };
    expect(createdBody.sizeBytes).toBe(bytes.byteLength);
    expect(createdBody.commitId).toBeTruthy();

    const got = await h.request(`${V}/files?path=${encodeURIComponent("/bin/blob.dat")}`);
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
  });

  test("overwriting an existing file returns 200 and the new content", async () => {
    await put("/over.txt", "first");
    const second = await put("/over.txt", "second-longer");
    expect(second.status).toBe(200);
    const got = await h.request(`${V}/files?path=${encodeURIComponent("/over.txt")}`);
    expect(await got.text()).toBe("second-longer");
  });

  test("stat reports a deterministic sha256 etag and the size", async () => {
    await put("/stat.txt", "hello etag");
    const { status, body } = await h.json<{ type: string; sizeBytes: number; etag: string; lastModified: string }>(
      `${V}/files/stat?path=${encodeURIComponent("/stat.txt")}`,
    );
    expect(status).toBe(200);
    expect(body.type).toBe("file");
    expect(body.sizeBytes).toBe(10);
    expect(body.etag).toBe(createHash("sha256").update("hello etag").digest("hex"));
    expect(new Date(body.lastModified).toString()).not.toBe("Invalid Date");
  });

  test("mkdir creates a directory that stats as one", async () => {
    const created = await h.json(`${V}/files/mkdir`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/empty/dir" }),
    });
    expect(created.status).toBe(200);
    const { body } = await h.json<{ type: string }>(`${V}/files/stat?path=${encodeURIComponent("/empty/dir")}`);
    expect(body.type).toBe("directory");
  });

  test("list returns immediate children only, with directories synthesised", async () => {
    await put("/tree/a.txt", "a");
    await put("/tree/b.txt", "b");
    await put("/tree/sub/c.txt", "c");
    const { body } = await h.json<{ entries: Array<{ name: string; type: string }> }>(
      `${V}/files/list?path=${encodeURIComponent("/tree")}`,
    );
    const names = body.entries.map((e) => `${e.name}:${e.type}`).sort();
    expect(names).toEqual(["a.txt:file", "b.txt:file", "sub:directory"]);
  });

  test("list never exposes the reserved /.lix namespace", async () => {
    const { body } = await h.json<{ entries: Array<{ name: string }> }>(`${V}/files/list?path=%2F`);
    expect(body.entries.some((e) => e.name === ".lix")).toBe(false);
  });

  test("list pages with a cursor and covers every entry exactly once", async () => {
    for (let i = 0; i < 7; i++) await put(`/page/f${i}.txt`, `x${i}`);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const query: string = `${V}/files/list?path=${encodeURIComponent("/page")}&limit=3${cursor ? `&cursor=${cursor}` : ""}`;
      const { body } = await h.json<{ entries: Array<{ name: string }>; nextCursor: string | null }>(query);
      seen.push(...body.entries.map((e) => e.name));
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(seen.sort()).toEqual(["f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt", "f6.txt"]);
  });

  test("copy duplicates content without touching the source", async () => {
    await put("/copy/src.txt", "copy me");
    const { status, body } = await h.json<{ commitId: string }>(`${V}/files/copy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourcePath: "/copy/src.txt", destinationPath: "/copy/dst.txt" }),
    });
    expect(status).toBe(200);
    expect(body.commitId).toBeTruthy();
    expect(await (await h.request(`${V}/files?path=${encodeURIComponent("/copy/dst.txt")}`)).text()).toBe("copy me");
    expect(await (await h.request(`${V}/files?path=${encodeURIComponent("/copy/src.txt")}`)).text()).toBe("copy me");
  });

  test("move is a single commit: the file is at the new path and gone from the old", async () => {
    await put("/move/src.txt", "move me");
    const { status, body } = await h.json<{ commitId: string }>(`${V}/files/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourcePath: "/move/src.txt", destinationPath: "/move/dst.txt" }),
    });
    expect(status).toBe(200);
    expect(body.commitId).toBeTruthy();
    expect((await h.request(`${V}/files?path=${encodeURIComponent("/move/src.txt")}`)).status).toBe(404);
    expect(await (await h.request(`${V}/files?path=${encodeURIComponent("/move/dst.txt")}`)).text()).toBe("move me");
  });

  test("move never leaves the file at both paths or neither: history shows one renaming commit", async () => {
    await put("/atomic/one.txt", "atomic");
    const before = await h.json<{ headCommitId: string }>(`${V}`);
    const moved = await h.json<{ commitId: string }>(`${V}/files/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourcePath: "/atomic/one.txt", destinationPath: "/atomic/two.txt" }),
    });
    const after = await h.json<{ headCommitId: string }>(`${V}`);
    // Exactly one commit separates the two heads, and it is the move's commit.
    expect(moved.body.commitId).toBe(after.body.headCommitId);
    expect(after.body.headCommitId).not.toBe(before.body.headCommitId);

    const history = await h.json<{ entries: Array<{ changeType: string; path: string; previousPath: string; commitId: string }> }>(
      `${V}/history?limit=10`,
    );
    const entry = history.body.entries.find((e) => e.commitId === moved.body.commitId);
    expect(entry).toBeDefined();
    expect(entry?.path).toBe("/atomic/two.txt");
    expect(entry?.previousPath).toBe("/atomic/one.txt");
  });

  test("move refuses to clobber an existing destination", async () => {
    await put("/clash/a.txt", "a");
    await put("/clash/b.txt", "b");
    const { status, body } = await h.json<{ code: string }>(`${V}/files/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourcePath: "/clash/a.txt", destinationPath: "/clash/b.txt" }),
    });
    expect(status).toBe(409);
    expect(body.code).toBe("lix_destination_exists");
    expect(await (await h.request(`${V}/files?path=${encodeURIComponent("/clash/a.txt")}`)).text()).toBe("a");
  });

  test("delete removes a single file", async () => {
    await put("/del/one.txt", "bye");
    const { status, body } = await h.json<{ deleted: number; commitId: string }>(`${V}/files`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/del/one.txt" }),
    });
    expect(status).toBe(200);
    expect(body.deleted).toBe(1);
    expect((await h.request(`${V}/files?path=${encodeURIComponent("/del/one.txt")}`)).status).toBe(404);
  });

  test("delete of a non-empty directory needs recursive, then removes the subtree", async () => {
    await put("/rec/a.txt", "a");
    await put("/rec/sub/b.txt", "b");
    const refused = await h.json<{ code: string }>(`${V}/files`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/rec" }),
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("lix_directory_not_empty");

    const done = await h.json<{ deleted: number }>(`${V}/files`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/rec", recursive: true }),
    });
    expect(done.status).toBe(200);
    expect(done.body.deleted).toBeGreaterThanOrEqual(3);
    expect((await h.request(`${V}/files/stat?path=${encodeURIComponent("/rec")}`)).status).toBe(404);
    expect((await h.request(`${V}/files?path=${encodeURIComponent("/rec/sub/b.txt")}`)).status).toBe(404);
  });

  test("path traversal and the reserved namespace are rejected", async () => {
    for (const bad of ["/../escape.txt", "/a/../../b.txt", "/.lix/README.md", "relative.txt"]) {
      const response = await put(bad, "nope");
      expect(response.status).toBe(400);
    }
  });

  test("unsupported operations are refused with the Lix limitation, never no-op'd", async () => {
    for (const op of ["append", "truncate", "symlink", "link", "chmod", "xattr", "lock"]) {
      const { status, body } = await h.json<{ code: string; reason: string; operation: string }>(
        `${V}/files/${op}`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      );
      expect(status).toBe(409);
      expect(body.code).toBe("lix_unsupported_operation");
      expect(body.reason.length).toBeGreaterThan(20);
    }
    const ranged = await h.request(`${V}/files?path=${encodeURIComponent("/over.txt")}`, {
      headers: { range: "bytes=0-3" },
    });
    expect(ranged.status).toBe(409);
  });

  test("volume usage reflects the stored bytes and excludes Lix's own namespace", async () => {
    const fresh = "vol-usage";
    await createVolume(h, ORG, fresh);
    const empty = await h.json<{ usageBytes: number; objectCount: number }>(vol(ORG, fresh));
    expect(empty.body.usageBytes).toBe(0);
    expect(empty.body.objectCount).toBe(0);
    await h.request(`${vol(ORG, fresh)}/files?path=%2Fu.txt`, { method: "PUT", body: "12345" });
    const used = await h.json<{ usageBytes: number; objectCount: number; inodeCount: number }>(vol(ORG, fresh));
    expect(used.body.usageBytes).toBe(5);
    expect(used.body.objectCount).toBe(1);
  });
});
