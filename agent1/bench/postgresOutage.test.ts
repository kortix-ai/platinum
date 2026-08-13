import { describe, expect, test } from "bun:test";
import { gracefulDatabaseRefusal, runPostgresOutage } from "./postgresOutage.ts";

describe("E1 PostgreSQL outage guard", () => {
  test("is agent1-only", async () => {
    await expect(runPostgresOutage({} as any, "dev", "https://api-dev.platinum.dev", "token"))
      .rejects.toThrow("agent1-only");
  });

  test("requires every failed create to carry the fixed graceful DB refusal", () => {
    expect(gracefulDatabaseRefusal({
      attempts: 2,
      statuses: { "503": 2 },
      codes: { database_unavailable: 2 },
    })).toBe(true);
    expect(gracefulDatabaseRefusal({
      attempts: 2,
      statuses: { "500": 1, "503": 1 },
      codes: { database_unavailable: 1, internal_error: 1 },
    })).toBe(false);
    expect(gracefulDatabaseRefusal({ attempts: 0, statuses: {}, codes: {} })).toBe(false);
  });
});
