import { describe, expect, test } from "bun:test";
import { managedFailoverPreconditions, runPostgresFailover } from "./postgresFailover.ts";

describe("E2 PostgreSQL failover guard", () => {
  test("is agent1-only", async () => {
    await expect(runPostgresFailover({} as any, "dev", "https://api-dev.platinum.dev", "token")).rejects.toThrow("agent1-only");
  });

  test("requires a ready encrypted managed HA cluster with backups and one stable endpoint", () => {
    const ready = {
      instanceId: "11111111-1111-1111-1111-111111111111",
      status: "ready",
      managedHa: true,
      encryptedAtRest: true,
      backupsEnabled: true,
      stableEndpointCount: 1,
    };
    expect(managedFailoverPreconditions(ready)).toBe(true);
    expect(managedFailoverPreconditions({ ...ready, status: "restarting" })).toBe(false);
    expect(managedFailoverPreconditions({ ...ready, managedHa: false })).toBe(false);
    expect(managedFailoverPreconditions({ ...ready, encryptedAtRest: false })).toBe(false);
    expect(managedFailoverPreconditions({ ...ready, backupsEnabled: false })).toBe(false);
    expect(managedFailoverPreconditions({ ...ready, stableEndpointCount: 2 })).toBe(false);
  });
});
