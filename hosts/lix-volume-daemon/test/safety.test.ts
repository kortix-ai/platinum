import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { normalizePath } from "../src/paths.js";
import { checkToken, repoPathFor } from "../src/tenancy.js";
import { startServer } from "../src/server.js";
import { createVolume, startHarness, vol, TOKEN, type Harness } from "./harness.js";

describe("storage confinement", () => {
  test("PT_LIX_DATA_DIR may never be inside the JuiceFS data path", () => {
    for (const bad of ["/var/lib/platinum/juicefs", "/var/lib/platinum/juicefs/vol", "/mnt/pt-share/x"]) {
      expect(() => loadConfig({ PT_LIX_DATA_DIR: bad })).toThrow();
    }
  });

  test("the default data directory is /var/platinum/lix", () => {
    expect(loadConfig({}).dataDir).toBe("/var/platinum/lix");
  });

  test("a repository path can never escape the data directory", () => {
    const root = "/var/platinum/lix";
    expect(repoPathFor(root, "org", "vol")).toBe("/var/platinum/lix/org/vol/repo");
    expect(() => repoPathFor(root, "..", "vol")).toThrow();
    expect(() => repoPathFor(root, "org", "../../../etc")).toThrow();
  });

  test("path normalization rejects traversal, empty segments and the reserved namespace", () => {
    expect(normalizePath("/a/b/c.txt")).toBe("/a/b/c.txt");
    expect(normalizePath("/a/b/")).toBe("/a/b");
    expect(normalizePath("/")).toBe("/");
    for (const bad of ["", "a.txt", "/a/../b", "/a//b", "/./a", "/.lix", "/.lix/README.md", "/a\0b"]) {
      expect(() => normalizePath(bad)).toThrow();
    }
  });

  test("the token comparison rejects a prefix, a suffix and an empty token", () => {
    expect(checkToken("secret-value", "secret-value")).toBe(true);
    expect(checkToken("secret-value", "secret-valu")).toBe(false);
    expect(checkToken("secret-value", "secret-values")).toBe(false);
    expect(checkToken("secret-value", "")).toBe(false);
    expect(checkToken("secret-value", undefined)).toBe(false);
    expect(checkToken(undefined, "anything")).toBe(false);
  });

  test("the daemon refuses to start without a token", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lixvold-notoken-"));
    try {
      await expect(startServer({ ...loadConfig({ PT_LIX_DATA_DIR: dataDir }), port: 0 }, 0)).rejects.toThrow(
        /PT_LIX_DAEMON_TOKEN/,
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("on-disk layout and restart", () => {
  let h: Harness;
  const ORG = "org-disk";
  const VOL = "vol-disk";

  beforeAll(async () => {
    h = await startHarness();
    await createVolume(h, ORG, VOL, { sizeBytes: 4096 });
    await h.request(`${vol(ORG, VOL)}/files?path=%2Fkeep.txt`, { method: "PUT", body: "persisted" });
  });
  afterAll(async () => {
    await h.stop();
  });

  test("everything is written under the volume's own repo directory", () => {
    expect(readdirSync(h.dataDir).sort()).toEqual([ORG, "registry.json"].sort());
    expect(existsSync(join(h.dataDir, ORG, VOL, "repo"))).toBe(true);
  });

  test("the registry and the volume survive a daemon restart", async () => {
    await h.server.stop();
    const restarted = await startServer(
      { ...loadConfig({ PT_LIX_DATA_DIR: h.dataDir, PT_LIX_DAEMON_TOKEN: TOKEN }), port: 0 },
      0,
    );
    try {
      const response = await fetch(
        `http://127.0.0.1:${restarted.port}/lixvol/v1${vol(ORG, VOL)}/files?path=%2Fkeep.txt`,
        { headers: { authorization: `Bearer ${TOKEN}` } },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("persisted");
    } finally {
      await restarted.stop();
    }
    // Reopen the harness server so afterAll has something to stop.
    h.server = await startServer(
      { ...loadConfig({ PT_LIX_DATA_DIR: h.dataDir, PT_LIX_DAEMON_TOKEN: TOKEN }), port: 0 },
      0,
    );
  }, 30_000);

  test("deleting a volume removes its data and forgets the registration", async () => {
    const gone = "vol-gone";
    const fresh = await startHarness();
    try {
      await createVolume(fresh, ORG, gone);
      await fresh.request(`${vol(ORG, gone)}/files?path=%2Fx.txt`, { method: "PUT", body: "x" });
      expect(existsSync(join(fresh.dataDir, ORG, gone, "repo"))).toBe(true);
      const deleted = await fresh.json<{ deleted: boolean }>(vol(ORG, gone), { method: "DELETE" });
      expect(deleted.status).toBe(200);
      expect(deleted.body.deleted).toBe(true);
      expect(existsSync(join(fresh.dataDir, ORG, gone))).toBe(false);
      expect((await fresh.json(vol(ORG, gone))).status).toBe(404);
    } finally {
      await fresh.stop();
    }
  }, 30_000);
});
