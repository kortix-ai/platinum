import { afterEach, describe, expect, test } from "bun:test";
import { PlatinumProvider } from "./provider.ts";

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
