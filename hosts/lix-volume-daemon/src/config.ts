import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type LixServerConfig = {
  /** Base URL of the lix-server. The repository URL is `<baseUrl>/lix/<lixId>`. */
  baseUrl: string;
  headers: Record<string, string>;
  /** How the owning handle relates to the server. */
  mode: "partial_replica";
};

export type DaemonConfig = {
  dataDir: string;
  port: number;
  host: string;
  token: string | undefined;
  maxOpenRepos: number;
  idleCloseMs: number;
  /** Hard ceiling on a single file body, independent of the volume quota. */
  maxFileBytes: number;
  defaultBarrierTimeoutMs: number;
  server: LixServerConfig | undefined;
};

/** Paths lixvold must never write into, whatever the configuration says. */
const FORBIDDEN_PREFIXES = ["/var/lib/platinum/juicefs", "/mnt/pt-share", "/var/platinum/juicefs"];

/**
 * Reads a secret from `<KEY>` or, preferably, from the file named by `<KEY>_FILE`.
 * The file form keeps the token out of the process environment and out of `ps`.
 * The value is never logged.
 */
function secretFromEnv(env: Record<string, string | undefined>, key: string): string | undefined {
  const file = env[`${key}_FILE`];
  if (file) {
    const value = readFileSync(file, "utf8").trim();
    if (value === "") throw new Error(`${key}_FILE is empty`);
    return value;
  }
  const direct = env[key];
  return direct === "" ? undefined : direct;
}

function intFromEnv(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): DaemonConfig {
  const dataDir = resolve(env.PT_LIX_DATA_DIR ?? "/var/platinum/lix");
  for (const forbidden of FORBIDDEN_PREFIXES) {
    if (dataDir === forbidden || dataDir.startsWith(`${forbidden}/`)) {
      throw new Error(
        `PT_LIX_DATA_DIR ${dataDir} is inside ${forbidden}; the Lix backend must never share storage with the JuiceFS data path`,
      );
    }
  }

  const serverUrl = env.PT_LIX_SERVER_URL;
  const headers: Record<string, string> = {};
  const serverToken = secretFromEnv(env, "PT_LIX_SERVER_TOKEN");
  if (serverToken) headers.authorization = `Bearer ${serverToken}`;

  return {
    dataDir,
    port: intFromEnv(env, "PT_LIX_DAEMON_PORT", 3094),
    host: "127.0.0.1",
    token: secretFromEnv(env, "PT_LIX_DAEMON_TOKEN"),
    maxOpenRepos: intFromEnv(env, "PT_LIX_MAX_OPEN_REPOS", 32),
    idleCloseMs: intFromEnv(env, "PT_LIX_REPO_IDLE_CLOSE_MS", 300_000),
    maxFileBytes: intFromEnv(env, "PT_LIX_MAX_FILE_BYTES", 256 * 1024 * 1024),
    defaultBarrierTimeoutMs: intFromEnv(env, "PT_LIX_BARRIER_TIMEOUT_MS", 30_000),
    server: serverUrl ? { baseUrl: serverUrl.replace(/\/+$/, ""), headers, mode: "partial_replica" } : undefined,
  };
}
