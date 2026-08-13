import { afterEach, describe, expect, test } from "bun:test";
import { diagnosticSnapshot, PlatinumProvider } from "./provider.ts";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("PlatinumProvider.stopStart", () => {
  test("waits through the REST query contract before starting", async () => {
    const requests: Array<{ url: string; body: string | undefined }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: init?.body?.toString() });
      const state = url.includes("/stop?") ? "stopped" : "running";
      return new Response(JSON.stringify({ id: "sbx_test", state }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const provider = new PlatinumProvider("https://agent1-api.platinum.dev", "test-token");
    await provider.stopStart("sbx_test");

    expect(requests.map((request) => request.url)).toEqual([
      "https://agent1-api.platinum.dev/v1/sandboxes/sbx_test/stop?wait_for_state=stopped&wait_timeout_ms=60000",
      "https://agent1-api.platinum.dev/v1/sandboxes/sbx_test/start?wait_for_state=running&wait_timeout_ms=60000",
    ]);
    expect(requests.map((request) => request.body)).toEqual(["{}", "{}"]);
  });

  test("rejects a successful response that did not reach the target state", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ state: "stopping" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

    const provider = new PlatinumProvider("https://agent1-api.platinum.dev", "test-token");
    await expect(provider.stopStart("sbx_test")).rejects.toThrow("stop ended in stopping");
  });
});

describe("PlatinumProvider failure census", () => {
  test("retains edge HTTP failures without retrying", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("SSL handshake failed", { status: 525 });
    }) as typeof fetch;

    const provider = new PlatinumProvider("https://agent1-api.platinum.dev", "test-token");
    await expect(provider.create({ cpu: 1 })).rejects.toThrow("create 525");

    expect(calls).toBe(1);
    expect(provider.failureCensus()).toEqual({ http_525: 1 });
  });

  test("retains transport failures without retrying", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    }) as typeof fetch;

    const provider = new PlatinumProvider("https://agent1-api.platinum.dev", "test-token");
    await expect(provider.create({ cpu: 1 })).rejects.toThrow("fetch failed");

    expect(calls).toBe(1);
    expect(provider.failureCensus()).toEqual({ network: 1 });
  });

  test("retains a bounded semantic code for graceful capacity refusal", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "no capacity" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

    const provider = new PlatinumProvider("https://agent1-api.platinum.dev", "test-token");
    await expect(provider.create({ cpu: 1 })).rejects.toThrow("create 503");

    expect(provider.failureCensus()).toEqual({ http_503_no_capacity: 1 });
  });
});

describe("PlatinumProvider diagnostics", () => {
  test("retains root-cause signals while discarding public IPs and audit details", () => {
    const snapshot = diagnosticSnapshot({
      now: "2026-08-12T00:00:00.000Z",
      cluster: { cpu_allocated: 12, ram_allocated_mb: 12288, disk_allocated_gb: 60, running_sbx: 12 },
      hosts: [{
        id: "host_agent1", state: "ready", publicIp: "192.0.2.1", cpuTotal: 60,
        cpuAllocated: 12, ramAllocatedMb: 12288, diskAllocatedGb: 60,
        cpuUsedPct: 87.5, load1: 54.2,
      }],
      recent_no_capacity: [{ orgId: "must-not-survive" }],
    }, [
      'aec_sandboxes{state="running"} 12',
      'aec_sandboxes{state="stopped"} 1',
      'aec_sandboxes{state="archived"} 2',
      'aec_sandboxes{state="failed-start"} 3',
      'aec_commands{status="pending"} 19',
      'aec_commands{status="in_progress"} 4',
      'aec_commands{status="failed"} 62',
      'aec_commands_oldest_in_progress_age_s 7',
      'aec_host_heartbeat_age_s{host_id="host_agent1",ip="192.0.2.1"} 2',
    ].join("\n"));

    expect(snapshot).toMatchObject({
      observedAt: "2026-08-12T00:00:00.000Z",
      cluster: { cpuAllocated: 12, runningSandboxes: 12, recentNoCapacity: 1 },
      sandboxStates: { running: 12, stopped: 1, archived: 2, failedStart: 3 },
      commands: { pending: 19, inProgress: 4, failed: 62, oldestInProgressAgeSec: 7 },
      hosts: [{ id: "host_agent1", cpuUsedPct: 87.5, load1: 54.2, heartbeatAgeSec: 2 }],
    });
    expect(JSON.stringify(snapshot)).not.toContain("192.0.2.1");
    expect(JSON.stringify(snapshot)).not.toContain("must-not-survive");
  });
});
