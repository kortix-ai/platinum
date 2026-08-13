// The boundary this file defends: a connection that was never established may
// be re-sent; a connection that carried our request may not. Everything else
// about the retry is a consequence of that one line.
//
// PROD 2026-08-13 12:42:05, ams-3: /files/stat 500'd two seconds after a fleet
// roll restarted that host's agent. See hostAgentRestartRetry.ts for the full
// timeline and the 44-restart measurement behind the budget.

import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import {
  isConnectionRefused,
  retryWhileHostAgentRestarts,
  RESTART_RETRY_BUDGET_MS,
  RESTART_RETRY_DELAY_MS,
} from './hostAgentRestartRetry';
import { isRetryableExecFailure } from './api/sandboxes';

const err = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);
// Fast enough to run the REAL loop, not a mocked one.
const fast = { budgetMs: 60, delayMs: 5 };

// ───────────────────────────────────────────────────────────────────────────
// The runtime contract. These call bun's fetch for real, so an upgrade that
// renames the code — which would silently switch the retry off — fails here
// instead of on the next fleet roll.
// ───────────────────────────────────────────────────────────────────────────
describe('the error shape bun actually produces', () => {
  let closedPort = 0;
  let rstServer: Server;
  let rstPort = 0;
  let silentServer: Server;
  let silentPort = 0;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    // Bind, read the port, close it — now nothing is listening there.
    const tmp = createServer();
    await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
    closedPort = (tmp.address() as { port: number }).port;
    await new Promise<void>((r) => tmp.close(() => r()));

    // Accepts, reads the request, then RSTs: the connection carried our bytes.
    rstServer = createServer((sock) => {
      sockets.add(sock);
      sock.once('data', () => sock.resetAndDestroy());
    });
    await new Promise<void>((r) => rstServer.listen(0, '127.0.0.1', () => r()));
    rstPort = (rstServer.address() as { port: number }).port;

    // Accepts and never answers: the guest is thinking, and our deadline fires.
    silentServer = createServer((sock) => { sockets.add(sock); });
    await new Promise<void>((r) => silentServer.listen(0, '127.0.0.1', () => r()));
    silentPort = (silentServer.address() as { port: number }).port;
  });
  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => rstServer.close(() => r()));
    await new Promise<void>((r) => silentServer.close(() => r()));
  });

  it('THE INCIDENT: no listener ⇒ code ConnectionRefused, and we retry it', async () => {
    const caught = await fetch(`https://127.0.0.1:${closedPort}/v1/vsock-rpc/sbx_x`, {
      method: 'POST', body: 'frame',
    }).then(() => null, (e) => e);
    expect(caught).not.toBeNull();
    expect(caught.code).toBe('ConnectionRefused');
    // The exact string the customer got at 12:42:05.
    expect(caught.message).toContain('Unable to connect');
    expect(isConnectionRefused(caught)).toBe(true);
  });

  it('THE BOUNDARY: connected-then-reset ⇒ code ECONNRESET, and we do NOT retry it', async () => {
    // The guest may have received and executed this one. Re-sending an exec or
    // a proc_start here is how one build becomes two.
    const caught = await fetch(`http://127.0.0.1:${rstPort}/v1/vsock-rpc/sbx_x`, {
      method: 'POST', body: 'frame',
    }).then(() => null, (e) => e);
    expect(caught).not.toBeNull();
    expect(caught.code).toBe('ECONNRESET');
    expect(isConnectionRefused(caught)).toBe(false);
  });

  it('our own deadline abort is an AbortError, not a refusal', async () => {
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 5);
    const caught = await fetch(`http://127.0.0.1:${silentPort}/slow`, {
      method: 'POST', body: 'frame', signal: ctl.signal,
    }).then(() => null, (e) => e);
    expect(caught.name).toBe('AbortError');
    expect(isConnectionRefused(caught)).toBe(false);
  });
});

describe('isConnectionRefused', () => {
  it('matches the code and nothing else', () => {
    expect(isConnectionRefused(err('Unable to connect. Is the computer able to access the url?', { code: 'ConnectionRefused' }))).toBe(true);
    // Prose is not evidence: an error that merely talks about connections is not
    // proof that no connection happened.
    expect(isConnectionRefused(err('connection refused'))).toBe(false);
    expect(isConnectionRefused(err('ECONNREFUSED'))).toBe(false);
  });

  it('rejects everything that proves delivery, or proves nothing', () => {
    expect(isConnectionRefused(err('closed unexpectedly', { code: 'ECONNRESET' }))).toBe(false);
    expect(isConnectionRefused(err('broken pipe', { code: 'EPIPE' }))).toBe(false);
    expect(isConnectionRefused(err('bad cert', { code: 'UNKNOWN_CERTIFICATE_VERIFICATION_ERROR' }))).toBe(false);
    expect(isConnectionRefused(err('The operation was aborted.', { name: 'AbortError' }))).toBe(false);
    expect(isConnectionRefused(err('vsock-rpc proxy 502: vsock dial'))).toBe(false);
    expect(isConnectionRefused(null)).toBe(false);
    expect(isConnectionRefused(undefined)).toBe(false);
    expect(isConnectionRefused('ConnectionRefused')).toBe(false);
  });
});

const refused = () => err('Unable to connect. Is the computer able to access the url?', { code: 'ConnectionRefused' });

describe('riding out a restart', () => {
  it('re-sends until the listener is back, and returns the guest reply', async () => {
    let n = 0;
    const out = await retryWhileHostAgentRestarts(async () => {
      if (++n < 4) throw refused();
      return { ok: true, size: 12 };
    }, { what: 'stat_file sbx_x', hostHeartbeating: true, ...fast });
    expect(out).toEqual({ ok: true, size: 12 });
    expect(n).toBe(4);
  });

  it('a first-attempt success costs nothing extra', async () => {
    let n = 0;
    const started = Date.now();
    await retryWhileHostAgentRestarts(async () => { n++; return 'ok'; },
      { what: 'stat_file sbx_x', hostHeartbeating: true, ...fast });
    expect(n).toBe(1);
    expect(Date.now() - started).toBeLessThan(fast.delayMs * 2);
  });
});

describe('what must pass straight through', () => {
  // Each of these is an answer, not an absence of one. Turning any into a
  // multi-second stall would be a worse bug than the one being fixed.
  const passthrough: Array<[string, Error]> = [
    ['a guest-side reset — it may have run', err('closed unexpectedly', { code: 'ECONNRESET' })],
    ['our deadline while the guest is thinking', err('The operation was aborted.', { name: 'AbortError' })],
    ['a 502 the host agent returned', err('vsock-rpc proxy 502: vsock dial: no such file')],
    ['a 404 the host agent returned', err('vsock-rpc proxy 404: ')],
    ['a TLS trust failure', err('bad cert', { code: 'UNKNOWN_CERTIFICATE_VERIFICATION_ERROR' })],
    ['a truncated frame', err('truncated proxy reply 3 < 4+9')],
  ];
  for (const [label, e] of passthrough) {
    it(`does not retry ${label}`, async () => {
      let n = 0;
      const caught = await retryWhileHostAgentRestarts(async () => { n++; throw e; },
        { what: 'exec sbx_x', hostHeartbeating: true, ...fast }).then(() => null, (x) => x);
      expect(n).toBe(1);
      expect(caught).toBe(e);   // rethrown UNCHANGED — same object, same message
    });
  }
});

describe('a host that is gone for good', () => {
  it('fails on the FIRST refusal when the host stopped heartbeating', async () => {
    let n = 0;
    const started = Date.now();
    const caught = await retryWhileHostAgentRestarts(async () => { n++; throw refused(); },
      { what: 'exec sbx_x', hostHeartbeating: false, ...fast }).then(() => null, (e) => e);
    expect(n).toBe(1);
    expect(Date.now() - started).toBeLessThan(fast.delayMs * 2);
    expect(caught.message).toContain('has not heartbeated');
    expect(caught.cause).toBeInstanceOf(Error);
  });

  it('exhausts inside the budget and says so in a way a restart never would', async () => {
    let n = 0;
    // Coarse delay relative to the budget on purpose: it is the only way to see
    // whether the deadline accounts for the sleep it is about to take. With
    // 25ms steps the honest loop gives up at ~50ms and one that checks the clock
    // WITHOUT the pending sleep runs to ~75ms — i.e. past its own ceiling.
    const coarse = { budgetMs: 60, delayMs: 25 };
    const started = Date.now();
    const caught = await retryWhileHostAgentRestarts(async () => { n++; throw refused(); },
      { what: 'exec sbx_x', hostHeartbeating: true, ...coarse }).then(() => null, (e) => e);
    const elapsed = Date.now() - started;
    expect(n).toBeGreaterThan(1);
    // The budget is a ceiling on the CALLER's wait, sleeps included.
    expect(elapsed).toBeLessThanOrEqual(coarse.budgetMs);
    expect(caught.message).toContain('is NOT a restart');
    expect(caught.message).toContain('systemctl status platinum-host-agent');
    expect(caught.cause).toBeInstanceOf(Error);
  });
});

describe('no compounding with the exec-layer retry', () => {
  // sandboxes.ts wraps execInvm in one more retry keyed on transport-ish
  // strings. If either terminal error read as retryable there, an exec against
  // a dead agent would spend the budget TWICE.
  it('neither terminal error is classified retryable by isRetryableExecFailure', async () => {
    for (const hostHeartbeating of [true, false]) {
      const caught = await retryWhileHostAgentRestarts(async () => { throw refused(); },
        { what: 'exec sbx_x', hostHeartbeating, ...fast }).then(() => null, (e) => e);
      expect(isRetryableExecFailure(caught)).toBe(false);
    }
  });
});

describe('the numbers are the measured ones', () => {
  it('the budget covers the longest restart actually observed', () => {
    // 44 restarts, three prod hosts, 2026-08-10..13: max 11.492s.
    expect(RESTART_RETRY_BUDGET_MS).toBeGreaterThanOrEqual(11_492);
    // ...and is not allowed to drift into "stall the request for a minute".
    expect(RESTART_RETRY_BUDGET_MS).toBeLessThanOrEqual(15_000);
    expect(RESTART_RETRY_DELAY_MS).toBeGreaterThan(0);
    expect(RESTART_RETRY_DELAY_MS).toBeLessThanOrEqual(1_000);
  });
});

describe('SOURCE GUARD: the wiring in invmAgent.ts', () => {
  const src: string = require('fs').readFileSync(`${import.meta.dir}/invmAgent.ts`, 'utf8');
  const code: string = src.split('\n').filter((l: string) => !l.trim().startsWith('//')).join('\n');
  const rpc = code.slice(code.indexOf('async function rpcJSONViaProxy'));

  it('the retry wraps the dial, with the measured constants', () => {
    expect(rpc).toContain('retryWhileHostAgentRestarts(once');
    expect(rpc).toContain('budgetMs: RESTART_RETRY_BUDGET_MS');
    expect(rpc).toContain('delayMs: RESTART_RETRY_DELAY_MS');
  });

  it('ping bypasses the retry — the reconciler awaits its ping batches', () => {
    const bypass = rpc.indexOf("body?.op === 'ping'");
    expect(bypass).toBeGreaterThan(-1);
    expect(bypass).toBeLessThan(rpc.indexOf('retryWhileHostAgentRestarts('));
  });

  it('the host lookup stays OUTSIDE the loop, and feeds it liveness', () => {
    // Inside, a refused Postgres connection would wear the same shape.
    expect(rpc.indexOf('await vsockProxyURLFor(sandboxId)')).toBeLessThan(rpc.indexOf('const once ='));
    expect(rpc).toContain('hostHeartbeating: hostHeartbeating(sandboxId)');
    expect(code).toContain('host_alive');
  });

  it('liveness fails OPEN — only a definite false may switch the retry off', () => {
    // `=== true` would read a missing column, a driver that hands back 't', or
    // any future shape change as "host is gone" and silently disable the whole
    // fix fleet-wide, with nothing failing anywhere to say so.
    expect(code).toContain('host_alive !== false');
    expect(code).not.toContain('host_alive === true');
  });
});
