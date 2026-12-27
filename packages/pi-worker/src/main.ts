// Worker entry point. On Platinum it boots knowing three things, all in its
// environment, and fetches the rest from the control plane:
//
//   PT_AGENT_API         the control plane's base URL
//   PT_AGENT_SESSION_ID  its session
//   PT_AGENT_TOKEN       the session's worker token (both directions)
//
// Run by hand, PI_WORKER_BOOT_FILE names a WorkerBoot JSON file instead.
// PI_WORKER_COMPUTER_DIR roots the computer at a local directory (by hand, and
// the control plane's local provisioner).
//
// On Platinum the computer is this sandbox: PI_WORKER_RUN_AS names the user the
// agent's tools run as (the image sets it), and the worker itself runs as root.
//
// Also read: PI_WORKER_STATE_DIR (default /state), PI_WORKER_PORT (default
// 7700), PI_WORKER_MODEL_API_KEY (local runs; on Platinum the egress proxy
// injects the key), PI_WORKER_TEST_MODEL=1 (allow the scripted test model).

import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { LocalComputer, type Computer } from './computer.ts';
import type { WorkerBoot } from './protocol.ts';
import { Journal } from './journal.ts';
import { WorkerLog } from './log.ts';
import { WorkerRuntime } from './runtime.ts';
import { createHandler } from './server.ts';

const env = process.env;

/** What this session is now, as the control plane has it. */
async function readBoot(): Promise<WorkerBoot> {
  if (env.PI_WORKER_BOOT_FILE) return JSON.parse(readFileSync(env.PI_WORKER_BOOT_FILE, 'utf8'));
  const res = await fetch(`${required('PT_AGENT_API').replace(/\/$/, '')}/agent-worker/v1/boot`, {
    headers: { authorization: `Bearer ${required('PT_AGENT_TOKEN')}` }, signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`boot: HTTP ${res.status} ${await res.text()}`);
  return await res.json() as WorkerBoot;
}

async function boot(): Promise<{ boot: WorkerBoot; computer: Computer | null; token: string; heartbeat?: () => Promise<void>; api?: string }> {
  if (env.PI_WORKER_BOOT_FILE) {
    const b = await readBoot();
    const computer = b.computer && env.PI_WORKER_COMPUTER_DIR ? new LocalComputer(env.PI_WORKER_COMPUTER_DIR) : null;
    return { boot: b, computer, token: required('PT_AGENT_TOKEN') };
  }
  const api = required('PT_AGENT_API').replace(/\/$/, '');
  const token = required('PT_AGENT_TOKEN');
  // The control plane may still be committing the session row: retry briefly.
  for (let attempt = 1; ; attempt++) {
    try {
      const b = await readBoot();
      const heartbeat = async () => { await fetch(`${api}/agent-worker/v1/heartbeat`, { method: 'POST', headers: { authorization: `Bearer ${token}` } }); };
      const user = env.PI_WORKER_RUN_AS;
      // The control plane's local provisioner gives it a directory instead.
      const computer = new LocalComputer(env.PI_WORKER_COMPUTER_DIR ?? '/', user ? { runAs: { user, home: `/home/${user}` } } : {});
      return { boot: b, computer, token, heartbeat, api };
    } catch (e) {
      if (attempt >= 10) throw e;
      await Bun.sleep(Math.min(250 * 2 ** attempt, 5000));
    }
  }
}

function required(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

const stateDir = env.PI_WORKER_STATE_DIR ?? '/state';
mkdirSync(stateDir, { recursive: true });
const logger = new WorkerLog(stateDir);
// A worker that cannot boot says why in its log, then exits (and the sandbox's
// supervisor or the next request brings it back).
process.on('uncaughtException', (e) => { logger.error('uncaught', e); process.exit(1); });
process.on('unhandledRejection', (e) => { logger.error('unhandled_rejection', e); });

let booted: Awaited<ReturnType<typeof boot>>;
try { booted = await boot(); }
catch (e) { logger.error('boot', e); process.exit(1); }
const { boot: b, computer, token, heartbeat, api } = booted;
if (env.PI_WORKER_RUN_AS) {
  // The transcript and the worker's credentials are root's alone. The files the
  // guest keeps the sandbox's create-time env in hold the worker token: best
  // effort, as the worker also refuses requests from inside its own sandbox.
  chmodSync(stateDir, 0o700);
  for (const f of ['/etc/pt-env', '/run/pt/env', '/etc/environment']) {
    try { if (existsSync(f)) chmodSync(f, 0o600); } catch { /* not ours to change */ }
  }
  // The workspace is a volume, mounted over the image's directory: its root is
  // the agent's. (What the agent writes in it is the agent's already.)
  // So is each writable shared mount's root: a session's agent may write there.
  for (const dir of [b.computer?.cwd, ...(b.mounts ?? []).filter((m) => !m.read_only).map((m) => m.path)]) {
    if (!dir) continue;
    const r = Bun.spawnSync(['chown', `${env.PI_WORKER_RUN_AS}:`, dir]);
    if (r.exitCode !== 0) logger.write('error', { where: 'chown', path: dir, message: r.stderr.toString().trim() });
  }
}
const runtime = new WorkerRuntime({
  logger,
  boot: b,
  stateDir,
  computer,
  modelApiKey: env.PI_WORKER_MODEL_API_KEY,
  testModel: env.PI_WORKER_TEST_MODEL === '1',
  workerBundle: env.PI_WORKER_BUNDLE,
  heartbeat,
});
try { await runtime.start(); }
catch (e) { logger.error('start', e); process.exit(1); }

// The control plane's copy of the log, so it serves history without this
// sandbox (journal.ts). Not when run by hand from a boot file.
const journal = api ? new Journal({ apiUrl: api, token, stateDir, log: runtime.log, blobs: runtime.blobs, logger }) : null;
journal?.start();

const server = Bun.serve({
  port: Number(env.PI_WORKER_PORT ?? 7700),
  hostname: '0.0.0.0',
  idleTimeout: 0, // event streams stay open; keepalives come every 15 s
  fetch: createHandler(runtime, token, { refuseLocal: !!env.PI_WORKER_RUN_AS, reboot: readBoot }),
});
logger.write('listening', { port: server.port });

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    const t0 = Date.now();
    server.stop(true);
    await journal?.close();
    await runtime.dispose();
    logger.write('shutdown', { signal: sig, journal_acked: journal?.ackedSeq ?? null, last_seq: runtime.log.lastSeq, ms: Date.now() - t0 });
    process.exit(0);
  });
}
