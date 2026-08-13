// End-to-end through the REAL dial: statFile -> rpcJSON -> rpcJSONViaProxy ->
// bun's fetch -> a port with nothing on it. Everything else about this fix is
// unit-tested; this is the one that proves the pieces are actually connected —
// that the error bun raises on the CP's own https dial arrives at the retry
// unwrapped, and that the liveness verdict from the host lookup reaches it.
//
// It runs the not-heartbeating arm on purpose: the heartbeating arm would spend
// the full 12s restart budget, which is correct in production and useless in a
// test. The budget itself is exercised against the real loop in
// hostAgentRestartRetry.test.ts.
//
// No Postgres needed despite the DB lookup — ./db/client is mocked. mock.module()
// is PROCESS-GLOBAL and replaces the module wholesale, which is why this lives in
// its own file (same reason invmAgent.crossregion.test.ts does). CI runs one file
// per process.

import { test, expect, describe, mock, beforeAll } from 'bun:test';
import { createServer } from 'node:net';

let hostAlive = false;
let lookups = 0;

mock.module('./db/client', () => ({
  db: {
    execute: async () => {
      lookups++;
      return [{ public_ip: '127.0.0.1', internal_ip: null, region: null, host_alive: hostAlive }];
    },
  },
  sql: {}, url: '',
}));

let statFile: (id: string, path: string) => Promise<unknown>;

beforeAll(async () => {
  // Bind, read the port, close it — now :port refuses, exactly as a host whose
  // agent has exited but whose box is still up.
  const tmp = createServer();
  await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
  const port = (tmp.address() as { port: number }).port;
  await new Promise<void>((r) => tmp.close(() => r()));
  // Read at import time in invmAgent.ts, so it must be set before the import.
  process.env.PT_VSOCK_PROXY_PORT = String(port);
  ({ statFile } = await import('./invmAgent'));
});

describe('a refused dial, all the way through the real client', () => {
  test('reaches the restart retry and reports the host, not the guest', async () => {
    hostAlive = false;
    const started = Date.now();
    const caught = await statFile('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', '/workspace/x')
      .then(() => null, (e) => e);

    expect(lookups).toBeGreaterThan(0);           // the host lookup really ran
    expect(caught).toBeInstanceOf(Error);
    // Our error, not bun's: the retry saw it, classified it, and gave up on
    // purpose because the host is silent.
    expect(caught.message).toContain('has not heartbeated');
    expect(caught.message).toContain('Check the machine, not the sandbox');
    // The original is preserved, and it is the one the customer saw at 12:42:05.
    expect(caught.cause?.code).toBe('ConnectionRefused');
    // And it gave up immediately rather than spending the restart budget.
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
