import { describe, expect, test } from "bun:test";
import { resolveDurabilityFaultHost } from "./durability.ts";

const hosts = [
  { id: "host_A1", state: "ready", proxy_reachable: true, public_ip: "192.0.2.10" },
  { id: "host_B2", state: "ready", proxy_reachable: true, public_ip: "192.0.2.11" },
];

describe("placement-aware durability fault routing", () => {
  test("resolves snake-case public sandbox placement to its exact live host", () => {
    expect(resolveDurabilityFaultHost({ host_id: "host_B2" }, hosts).public_ip).toBe("192.0.2.11");
  });

  test("accepts the internal camel-case representation", () => {
    expect(resolveDurabilityFaultHost({ hostId: "host_A1" }, hosts).id).toBe("host_A1");
  });

  test("fails closed for absent or unhealthy placement", () => {
    expect(() => resolveDurabilityFaultHost({ host_id: "host_missing" }, hosts)).toThrow("absent");
    expect(() => resolveDurabilityFaultHost({ host_id: "host_A1" }, [
      { ...hosts[0], state: "lost" },
    ])).toThrow("not ready");
  });
});
