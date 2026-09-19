/**
 * lixvold — EXPERIMENTAL Lix-backed volume daemon.
 *
 * Single owning process of every Lix volume repository on this host. See README.md
 * for what this backend can and cannot guarantee.
 */
import { loadConfig } from "./config.js";
import { startServer } from "./server.js";

const config = loadConfig();
const server = await startServer(config);

// Never log the token, the server headers, or any file content.
console.log(
  `[lixvold] listening on http://${config.host}:${server.port} data_dir=${config.dataDir} ` +
    `max_open_repos=${config.maxOpenRepos} remote=${config.server ? "configured" : "none"}`,
);

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[lixvold] ${signal} received, closing repositories`);
  await server.stop();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
