// The direct listener's own process (server.ts, EDGE_ROLE=direct) starts again after it was stopped, as every deploy
// does, and after it was killed. It exits without its close socket, whose file the one before it could leave behind
// (unixListener.ts). It has no certificate here, so it opens no port: the close socket answering is all there is to see.
import { test, expect, afterAll } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

/** How long one may take to come up: well under a second on an idle machine, many on a busy one. */
const BOOT_MS = 20_000;
const LIMIT_MS = 3 * BOOT_MS;
const onLinux = test.skipIf(process.platform !== 'linux');
const started: ReturnType<typeof start>[] = [];
afterAll(() => { for (const p of started) p.kill('SIGKILL'); });

const start = (sock: string) => Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
  env: {
    PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp', EDGE_ROLE: 'direct', EDGE_HOST_ID: 'host_01KDRSTRT0TEST0HOST00000A',
    DATABASE_URL: 'postgres://edge:edge@127.0.0.1:9/none', EDGE_HMAC_SECRET: 'restart-test-edge-hmac-key-0123456789abcdef',
    CONTROL_PLANE_URL: 'http://127.0.0.1:9', ADMIN_TOKEN: 'restart-test-host-key',
    EDGE_DIRECT_PORT: '8443', EDGE_DIRECT_SUFFIX: 'h.sbx.example.com', EDGE_DIRECT_TLS_FROM_CP: '0',
    EDGE_DIRECT_TLS_CERT_FILE: '/nonexistent/tls.crt', EDGE_DIRECT_TLS_KEY_FILE: '/nonexistent/tls.key', EDGE_DIRECT_CONTROL_SOCKET: sock,
  },
  stdout: 'ignore', stderr: 'pipe',
});
const answers = (sock: string) => fetch('http://direct-control.pt.invalid/health', { unix: sock, headers: { connection: 'close' } } as any).then((r) => r.ok, () => false);
/** Start one, and wait until its close socket answers. */
async function up(sock: string) {
  const proc = start(sock);
  started.push(proc);
  const deadline = performance.now() + BOOT_MS;
  while (proc.exitCode === null && performance.now() < deadline) { if (await answers(sock)) return proc; await Bun.sleep(20); }
  const how = proc.exitCode === null ? `is not up after ${BOOT_MS / 1000} s` : `exited with ${proc.exitCode}`;
  proc.kill('SIGKILL');
  throw new Error(`the direct listener ${how}:\n${await new Response(proc.stderr).text()}`);
}

test('stopped: it takes its file away, and the next one starts', async () => {
  const sock = join(mkdtempSync('/tmp/edr-'), 'c.sock');   // short: a unix socket path is at most ~108 bytes
  const first = await up(sock);
  first.kill('SIGTERM');
  expect(await first.exited).toBe(0);
  expect(existsSync(sock)).toBe(false);
  await up(sock);
}, LIMIT_MS);

onLinux('killed: the next one starts all the same, and a second one beside it ends and leaves it alone', async () => {
  const sock = join(mkdtempSync('/tmp/edr-'), 'c.sock');
  const first = await up(sock);
  first.kill('SIGKILL');
  await first.exited;
  expect(existsSync(sock)).toBe(true);
  const next = await up(sock);
  const beside = start(sock);
  started.push(beside);
  expect(await beside.exited).toBe(1);
  expect(await new Response(beside.stderr).text()).toContain('the close socket could not be bound');
  expect(next.exitCode).toBeNull();
  expect(await answers(sock)).toBe(true);
}, LIMIT_MS);
