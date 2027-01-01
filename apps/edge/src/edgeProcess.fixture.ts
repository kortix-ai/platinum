// The real edge (server.ts) as a process of its own, for the tests that talk to one.
// Test-only; never imported by a server.
import { join } from 'node:path';

/** `port` is its :80 listener's; 0 when it has none (EDGE_ROLE=direct). */
export type Edge = { port: number; proc: ReturnType<typeof Bun.spawn>; logs: () => string };

/** How long an edge may take to come up: 40 ms on an idle machine, many seconds on a busy one. */
const BOOT_MS = 20_000;
/** The limit of a hook or a test that starts edges: past BOOT_MS, so that a failure is startEdge's
 *  error, which says what is wrong, and not the test runner's "timed out". */
export const EDGE_BOOT_LIMIT_MS = BOOT_MS + 10_000;

const started: Edge['proc'][] = [];

/**
 * Start an edge with `env`, and wait until its output has `ready`. `name` says which one failed.
 *
 * It takes a free port itself (EDGE_PORT=0) and names it in its log. A test that finds a free port
 * and hands it over gives two edges that start together the same one, once in 7,000 pairs: the
 * second cannot bind, stays alive (server.ts, uncaughtException), and never comes up.
 */
export async function startEdge(name: string, env: Record<string, string>, ready = '[edge-proxy] listening on'): Promise<Edge> {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp', EDGE_PORT: '0', PT_DIRECT_TCP: '0', ...env },
    stdout: 'pipe', stderr: 'pipe',
  });
  started.push(proc);
  let out = '';
  const read = Promise.all([proc.stdout, proc.stderr].map(async (stream) => {
    const d = new TextDecoder(); for await (const c of stream) out += d.decode(c, { stream: true });
  }));
  const ended = () => proc.exitCode ?? proc.signalCode;
  const deadline = performance.now() + BOOT_MS;
  while (!out.includes(ready) && ended() === null && performance.now() < deadline) await Bun.sleep(10);
  if (!out.includes(ready)) {
    const how = ended() === null ? `is not up after ${BOOT_MS / 1000} s` : `exited with ${ended()}`;
    proc.kill('SIGKILL');
    await read;   // all it said
    throw new Error(`the edge "${name}" ${how}: no "${ready}" in its output, which ends:\n${out.slice(-4_000)}`);
  }
  return { port: Number(/\[edge-proxy\] listening on :(\d+)/.exec(out)?.[1] ?? 0), proc, logs: () => out };
}

/** Stop every edge started so far, also those whose hook failed: for afterAll. */
export function stopEdges(): void { for (const p of started.splice(0)) p.kill(); }

// Test runs side by side begin at different numbers.
let next = 20_000 + (process.pid * 16) % 12_000;
/**
 * A free port for a listener that must be told its number (the TLS ones). Never the same one twice,
 * and below the range the kernel gives out, so nobody else is given it before the edge binds it.
 */
export function freePort(): number {
  for (;;) {
    const port = next++;
    try { Bun.listen({ hostname: '0.0.0.0', port, socket: { data() {} } }).stop(true); return port; } catch { /* taken: the next one */ }
  }
}
