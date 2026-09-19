import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createVolume, startHarness, vol, type Harness } from "./harness.js";

/**
 * Lix's filesystem storage is single-owner across processes, and a whole-file write
 * is a read-modify-write, so lixvold serializes every operation on a volume under
 * that volume's mutex. These tests pin that the serialization actually holds.
 */
let h: Harness;
const ORG = "org-conc";

beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.stop();
});

async function fresh(name: string, quota: { sizeBytes?: number } = {}): Promise<string> {
  await createVolume(h, ORG, name, quota);
  return vol(ORG, name);
}

describe("concurrent writers on one volume", () => {
  test("parallel writes to distinct paths all land, each with its own commit", async () => {
    const V = await fresh("conc-distinct");
    const count = 24;
    const responses = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        h.request(`${V}/files?path=${encodeURIComponent(`/p/f${i}.txt`)}`, {
          method: "PUT",
          body: `payload-${i}`,
        }),
      ),
    );
    expect(responses.every((r) => r.status === 201)).toBe(true);

    const commitIds = new Set<string>();
    for (const response of responses) commitIds.add(((await response.json()) as { commitId: string }).commitId);
    expect(commitIds.size).toBe(count);

    const usage = await h.json<{ objectCount: number }>(V);
    expect(usage.body.objectCount).toBe(count);
    for (let i = 0; i < count; i++) {
      const read = await h.request(`${V}/files?path=${encodeURIComponent(`/p/f${i}.txt`)}`);
      expect(await read.text()).toBe(`payload-${i}`);
    }
  }, 30_000);

  test("parallel overwrites of one path serialize to one intact final value", async () => {
    const V = await fresh("conc-same-path");
    await h.request(`${V}/files?path=%2Fhot.txt`, { method: "PUT", body: "seed" });
    const payloads = Array.from({ length: 12 }, (_, i) => `writer-${i}`.padEnd(64, String(i % 10)));
    const responses = await Promise.all(
      payloads.map((body) => h.request(`${V}/files?path=%2Fhot.txt`, { method: "PUT", body })),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);

    const final = await (await h.request(`${V}/files?path=%2Fhot.txt`)).text();
    // Whatever won, the file holds exactly one writer's bytes — never a blend.
    expect(payloads).toContain(final);

    const usage = await h.json<{ objectCount: number; usageBytes: number }>(V);
    expect(usage.body.objectCount).toBe(1);
    expect(usage.body.usageBytes).toBe(64);
  }, 30_000);

  test("parallel moves of distinct files all complete without losing a file", async () => {
    const V = await fresh("conc-move");
    const count = 10;
    for (let i = 0; i < count; i++) {
      await h.request(`${V}/files?path=${encodeURIComponent(`/mv/a${i}.txt`)}`, { method: "PUT", body: `v${i}` });
    }
    const responses = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        h.request(`${V}/files/move`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sourcePath: `/mv/a${i}.txt`, destinationPath: `/mv/b${i}.txt` }),
        }),
      ),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const listing = await h.json<{ entries: Array<{ name: string }> }>(`${V}/files/list?path=%2Fmv&limit=100`);
    const names = listing.body.entries.map((e) => e.name).sort();
    expect(names).toEqual(Array.from({ length: count }, (_, i) => `b${i}.txt`).sort());
  }, 30_000);

  test("the quota check is not racy: parallel writes stop exactly at the limit", async () => {
    const V = await fresh("conc-quota", { sizeBytes: 100 });
    const body = "z".repeat(20);
    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        h.request(`${V}/files?path=${encodeURIComponent(`/q/${i}.bin`)}`, { method: "PUT", body }),
      ),
    );
    const accepted = responses.filter((r) => r.status === 201).length;
    const refused = responses.filter((r) => r.status === 409).length;
    expect(accepted).toBe(5);
    expect(refused).toBe(7);
    const usage = await h.json<{ usageBytes: number }>(V);
    expect(usage.body.usageBytes).toBe(100);
  }, 30_000);

  test("a reader interleaved with writers always sees a complete object", async () => {
    const V = await fresh("conc-read");
    await h.request(`${V}/files?path=%2Fr.txt`, { method: "PUT", body: "0".repeat(32) });
    const writes = Array.from({ length: 10 }, (_, i) =>
      h.request(`${V}/files?path=%2Fr.txt`, { method: "PUT", body: String(i % 10).repeat(32) }),
    );
    const reads = Array.from({ length: 10 }, () => h.request(`${V}/files?path=%2Fr.txt`));
    const [, readResponses] = await Promise.all([Promise.all(writes), Promise.all(reads)]);
    for (const response of readResponses) {
      const text = await response.text();
      expect(text.length).toBe(32);
      expect(new Set(text.split("")).size).toBe(1);
    }
  }, 30_000);
});

describe("volume isolation", () => {
  test("two volumes are separate repositories", async () => {
    const a = await fresh("iso-a");
    const b = await fresh("iso-b");
    await h.request(`${a}/files?path=%2Fsame.txt`, { method: "PUT", body: "from-a" });
    await h.request(`${b}/files?path=%2Fsame.txt`, { method: "PUT", body: "from-b" });
    expect(await (await h.request(`${a}/files?path=%2Fsame.txt`)).text()).toBe("from-a");
    expect(await (await h.request(`${b}/files?path=%2Fsame.txt`)).text()).toBe("from-b");
  });

  test("the LRU cap keeps the number of open repositories bounded", async () => {
    const small = await startHarness({ PT_LIX_MAX_OPEN_REPOS: "2" });
    try {
      for (let i = 0; i < 5; i++) {
        await createVolume(small, "org-lru", `lru-${i}`);
        await small.request(`${vol("org-lru", `lru-${i}`)}/files?path=%2Fx.txt`, {
          method: "PUT",
          body: `v${i}`,
        });
      }
      expect(small.server.daemon.repos.openCount).toBeLessThanOrEqual(2);
      // Evicted repositories still serve correctly when reopened.
      for (let i = 0; i < 5; i++) {
        const read = await small.request(`${vol("org-lru", `lru-${i}`)}/files?path=%2Fx.txt`);
        expect(await read.text()).toBe(`v${i}`);
      }
    } finally {
      await small.stop();
    }
  }, 60_000);
});
