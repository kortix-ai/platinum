import { describe, expect, test } from "bun:test";
import { failoverPreconditions, runPostgresFailover } from "./postgresFailover.ts";

describe("E2 PostgreSQL failover guard", () => {
  test("is agent1-only", async () => {
    await expect(runPostgresFailover("dev")).rejects.toThrow("agent1-only");
  });

  test("requires synchronous replication, a slot, and an HA controller", () => {
    const ready = {
      primaryInRecovery: false,
      streamingStandbys: 1,
      remoteStreamingStandbys: 1,
      synchronousStandbys: 1,
      replicationSlots: 1,
      patroniActive: true,
      repmgrActive: false,
    };
    expect(failoverPreconditions(ready)).toBe(true);
    expect(failoverPreconditions({ ...ready, streamingStandbys: 0 })).toBe(false);
    expect(failoverPreconditions({ ...ready, remoteStreamingStandbys: 0 })).toBe(false);
    expect(failoverPreconditions({ ...ready, synchronousStandbys: 0 })).toBe(false);
    expect(failoverPreconditions({ ...ready, replicationSlots: 0 })).toBe(false);
    expect(failoverPreconditions({ ...ready, patroniActive: false })).toBe(false);
    expect(failoverPreconditions({ ...ready, primaryInRecovery: true })).toBe(false);
  });
});
