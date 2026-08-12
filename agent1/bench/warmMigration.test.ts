import { describe, expect, test } from "bun:test";
import { compatibleMigrationTargets, migrationDowntimeHeld } from "./warmMigration.ts";

const base = [
  { id: "host_B", state: "ready", proxy_reachable: true, family: "amd-grado-fr-par", metadata: { cpuModel: "AMD EPYC 4245P 6-Core Processor", s3Configured: true } },
  { id: "host_A", state: "ready", proxy_reachable: true, family: "amd-grado-fr-par", metadata: { cpuModel: "AMD EPYC 4245P 6-Core Processor", s3Configured: true } },
];

describe("B2 migration preconditions", () => {
  test("returns an exact compatible pair in stable order", () => {
    expect(compatibleMigrationTargets(base).map((host) => host.id)).toEqual(["host_A", "host_B"]);
  });

  test("fails closed on unclassified or cross-model hosts", () => {
    expect(() => compatibleMigrationTargets([{ ...base[0], family: "" }, base[1]])).toThrow("unclassified");
    expect(() => compatibleMigrationTargets([base[0], { ...base[1], metadata: { ...base[1].metadata, cpuModel: "different" } }])).toThrow("CPU-model");
  });

  test("the customer-path downtime ceiling is fixed and fail-closed", () => {
    expect(migrationDowntimeHeld(null)).toBe(false);
    expect(migrationDowntimeHeld(60)).toBe(true);
    expect(migrationDowntimeHeld(60.1)).toBe(false);
  });
});
