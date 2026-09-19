import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { startServer, type RunningServer } from "../src/server.js";

export const TOKEN = "test-token-abcdefghijklmnop";

export type Harness = {
  base: string;
  dataDir: string;
  server: RunningServer;
  stop: () => Promise<void>;
  request: (path: string, init?: RequestInit & { org?: string }) => Promise<Response>;
  json: <T = Record<string, unknown>>(path: string, init?: RequestInit & { org?: string }) => Promise<{ status: number; body: T }>;
};

export async function startHarness(env: Record<string, string | undefined> = {}): Promise<Harness> {
  // Passing PT_LIX_DATA_DIR reuses an existing data directory (restart scenarios);
  // the harness then leaves it alone on stop.
  const reused = env.PT_LIX_DATA_DIR;
  const dataDir = reused ?? mkdtempSync(join(tmpdir(), "lixvold-test-"));
  const config = loadConfig({
    PT_LIX_DATA_DIR: dataDir,
    PT_LIX_DAEMON_TOKEN: TOKEN,
    ...env,
  });
  // Port 0 asks the OS for a free port.
  const server = await startServer({ ...config, port: 0 }, 0);
  const base = `http://127.0.0.1:${server.port}/lixvol/v1`;

  const request = async (path: string, init: RequestInit & { org?: string } = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (!headers.has("authorization")) headers.set("authorization", `Bearer ${TOKEN}`);
    if (init.org) headers.set("x-pt-org-id", init.org);
    return fetch(`${base}${path}`, { ...init, headers });
  };

  return {
    base,
    dataDir,
    server,
    request,
    json: async <T>(path: string, init: RequestInit & { org?: string } = {}) => {
      const response = await request(path, init);
      const text = await response.text();
      return {
        status: response.status,
        body: (text === "" ? {} : JSON.parse(text)) as T,
      };
    },
    stop: async () => {
      await server.stop();
      if (!reused) await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export async function createVolume(
  harness: Harness,
  orgId: string,
  volumeId: string,
  quota: { sizeBytes?: number; inodeQuota?: number } = {},
): Promise<Record<string, unknown>> {
  const { status, body } = await harness.json(`/orgs/${orgId}/volumes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ volumeId, ...quota }),
  });
  if (status !== 201) throw new Error(`create volume failed: ${status} ${JSON.stringify(body)}`);
  return body;
}

export function vol(orgId: string, volumeId: string): string {
  return `/orgs/${orgId}/volumes/${volumeId}`;
}
