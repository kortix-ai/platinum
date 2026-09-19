import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createVolume, startHarness, vol, TOKEN, type Harness } from "./harness.js";

let h: Harness;
const OWNER = "org-owner";
const OTHER = "org-other";
const VOL = "shared-id";

beforeAll(async () => {
  h = await startHarness();
  await createVolume(h, OWNER, VOL, { sizeBytes: 1024, inodeQuota: 5 });
});
afterAll(async () => {
  await h.stop();
});

describe("authentication", () => {
  test("health needs no token", async () => {
    const response = await fetch(`${h.base}/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; experimental: boolean };
    expect(body.ok).toBe(true);
    expect(body.experimental).toBe(true);
  });

  test("a missing or wrong bearer token is 401", async () => {
    const none = await fetch(`${h.base}${vol(OWNER, VOL)}`);
    expect(none.status).toBe(401);
    const wrong = await fetch(`${h.base}${vol(OWNER, VOL)}`, {
      headers: { authorization: `Bearer ${TOKEN}x` },
    });
    expect(wrong.status).toBe(401);
  });
});

describe("tenancy", () => {
  test("the owning org can read the volume", async () => {
    const { status } = await h.json(vol(OWNER, VOL));
    expect(status).toBe(200);
  });

  test("another org gets 404, not 403: existence is never leaked", async () => {
    const { status, body } = await h.json<{ code: string; error: string }>(vol(OTHER, VOL));
    expect(status).toBe(404);
    expect(body.code).toBe("lix_not_found");
    // Identical to a volume that does not exist at all.
    const missing = await h.json<{ code: string; error: string }>(vol(OTHER, "definitely-absent"));
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe(body.error);
  });

  test("another org cannot write, read or delete through any route", async () => {
    const writes = [
      h.request(`${vol(OTHER, VOL)}/files?path=%2Fx.txt`, { method: "PUT", body: "x" }),
      h.request(`${vol(OTHER, VOL)}/files?path=%2Fx.txt`),
      h.request(`${vol(OTHER, VOL)}/files/list?path=%2F`),
      h.request(`${vol(OTHER, VOL)}`, { method: "DELETE" }),
      h.request(`${vol(OTHER, VOL)}/checkpoints`, { method: "POST" }),
    ];
    for (const response of await Promise.all(writes)) expect(response.status).toBe(404);
    // The volume is untouched.
    expect((await h.json(vol(OWNER, VOL))).status).toBe(200);
  });

  test("taking an existing volume id in another org is refused as 404", async () => {
    const { status } = await h.json(`/orgs/${OTHER}/volumes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ volumeId: VOL }),
    });
    expect(status).toBe(404);
  });

  test("the short route requires the x-pt-org-id header", async () => {
    const missing = await h.json<{ code: string }>(`/volumes/${VOL}`);
    expect(missing.status).toBe(400);
    const withHeader = await h.json(`/volumes/${VOL}`, { org: OWNER });
    expect(withHeader.status).toBe(200);
    const wrongOrg = await h.json(`/volumes/${VOL}`, { org: OTHER });
    expect(wrongOrg.status).toBe(404);
  });

  test("ids that could escape the data directory are rejected", async () => {
    for (const bad of ["..", "../x", "a/b"]) {
      const { status } = await h.json(`/volumes/${encodeURIComponent(bad)}`, { org: OWNER });
      expect(status === 400 || status === 404).toBe(true);
    }
  });
});

describe("quota", () => {
  test("a write past the byte quota is refused before it commits", async () => {
    const before = await h.json<{ usageBytes: number; headCommitId: string }>(vol(OWNER, VOL));
    const tooBig = await h.json<{ code: string; limit_bytes: number; usage_bytes: number }>(
      `${vol(OWNER, VOL)}/files?path=%2Fbig.bin`,
      { method: "PUT", body: "x".repeat(2000) },
    );
    expect(tooBig.status).toBe(409);
    expect(tooBig.body.code).toBe("lix_quota_exceeded");
    expect(tooBig.body.limit_bytes).toBe(1024);
    expect(tooBig.body.usage_bytes).toBe(before.body.usageBytes);

    const after = await h.json<{ usageBytes: number; headCommitId: string }>(vol(OWNER, VOL));
    // No commit was produced by the refused write.
    expect(after.body.headCommitId).toBe(before.body.headCommitId);
    expect(after.body.usageBytes).toBe(before.body.usageBytes);
    expect((await h.request(`${vol(OWNER, VOL)}/files?path=%2Fbig.bin`)).status).toBe(404);
  });

  test("a write inside the quota succeeds, and the next one that crosses it does not", async () => {
    const quotaVol = "quota-walk";
    await createVolume(h, OWNER, quotaVol, { sizeBytes: 100 });
    const ok = await h.request(`${vol(OWNER, quotaVol)}/files?path=%2Fa.bin`, {
      method: "PUT",
      body: "y".repeat(90),
    });
    expect(ok.status).toBe(201);
    const over = await h.json<{ code: string }>(`${vol(OWNER, quotaVol)}/files?path=%2Fb.bin`, {
      method: "PUT",
      body: "y".repeat(20),
    });
    expect(over.status).toBe(409);
    expect(over.body.code).toBe("lix_quota_exceeded");
    // Overwriting the existing file with something smaller is allowed: the delta counts.
    const shrink = await h.request(`${vol(OWNER, quotaVol)}/files?path=%2Fa.bin`, {
      method: "PUT",
      body: "y".repeat(10),
    });
    expect(shrink.status).toBe(200);
  });

  test("the inode quota is enforced for files and directories", async () => {
    const inodeVol = "quota-inode";
    await createVolume(h, OWNER, inodeVol, { inodeQuota: 3 });
    expect(
      (await h.request(`${vol(OWNER, inodeVol)}/files?path=%2Fd%2Fa.txt`, { method: "PUT", body: "a" })).status,
    ).toBe(201); // /d + /d/a.txt == 2 inodes
    expect(
      (await h.request(`${vol(OWNER, inodeVol)}/files?path=%2Fd%2Fb.txt`, { method: "PUT", body: "b" })).status,
    ).toBe(201); // 3 inodes
    const over = await h.json<{ code: string; limit_inodes: number }>(
      `${vol(OWNER, inodeVol)}/files?path=%2Fd%2Fc.txt`,
      { method: "PUT", body: "c" },
    );
    expect(over.status).toBe(409);
    expect(over.body.code).toBe("lix_quota_exceeded");
    expect(over.body.limit_inodes).toBe(3);
  });
});
