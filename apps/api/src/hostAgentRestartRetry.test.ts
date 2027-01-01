// The boundary this file defends: a connection that was never established may
// be re-sent; a connection that carried our request may not. Everything else
// about the retry is a consequence of that one line.
//
// PROD 2026-08-13 12:42:05, ams-3: /files/stat 500'd two seconds after a fleet
// roll restarted that host's agent. See hostAgentRestartRetry.ts for the full
// timeline and the 72-restart measurement behind the budget.

import { describe, expect, it, beforeAll, beforeEach, afterAll, spyOn } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import {
  isConnectionRefused,
  retryWhileHostAgentRestarts,
  restartRetryStats,
  RESTART_RETRY_BUDGET_MS,
  RESTART_RETRY_DELAY_MS,
} from './hostAgentRestartRetry';
import { isRetryableExecFailure } from './api/sandboxes';
// A disposable self-signed cert with CA:TRUE and SAN IP:127.0.0.1 — the same
// shape a host agent serves and the CP pins in PT_VSOCK_PROXY_CA.
import { hostA_CERT, hostA_KEY } from './orgSecrets/testCerts';

const err = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);
// Fast enough to run the REAL loop, not a mocked one.
const fast = { budgetMs: 60, delayMs: 5 };
// For "it never slept": a retry delay no scheduler hiccup reaches. With
// delayMs 5 a 10 ms wall-clock bound failed on a loaded CI runner (24 ms,
// Dev deploy 41959450645) without any sleep taken; a real sleep here is 2 s.
const noSleep = { budgetMs: 60_000, delayMs: 2_000 };

/** A virtual clock: sleep() advances time instantly and is recorded, so tests
 *  assert on what the loop DID (sleeps taken, virtual time spent) and not on how
 *  long a loaded runner took to execute it. */
function fakeClock() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    elapsed: () => t - 1_000_000,
    now: () => t,
    sleep: async (ms: number) => { sleeps.push(ms); t += ms; },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// The runtime contract. These call bun's fetch for real, so an upgrade that
// renames the code — which would silently switch the retry off — fails here
// instead of on the next fleet roll.
// ───────────────────────────────────────────────────────────────────────────
describe('the error shape bun actually produces', () => {
  let rstServer: Server;
  let rstPort = 0;
  let silentServer: Server;
  let silentPort = 0;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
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

  // A port with nothing listening: bind, read the port, close it. Taken HERE,
  // after every listener this file starts, and never one of theirs. Taken in
  // beforeAll before rstServer's listen(0), the kernel handed the just-freed
  // port to rstServer, and this "no listener" fetch reached its RST
  // (Dev deploy 42015758319: Received "ECONNRESET").
  async function closedPort(): Promise<number> {
    const taken = new Set([rstPort, silentPort]);
    for (;;) {
      const tmp = createServer();
      await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
      const port = (tmp.address() as { port: number }).port;
      await new Promise<void>((r) => tmp.close(() => r()));
      if (!taken.has(port)) return port;
    }
  }

  it('THE INCIDENT: no listener ⇒ a code that says refused, and we retry it', async () => {
    const caught = await fetch(`https://127.0.0.1:${await closedPort()}/v1/vsock-rpc/sbx_x`, {
      method: 'POST', body: 'frame',
    }).then(() => null, (e) => e);
    expect(caught).not.toBeNull();
    expect(['ConnectionRefused', 'ECONNREFUSED']).toContain(caught.code);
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

// ───────────────────────────────────────────────────────────────────────────
// THE ASSUMPTION THE WHOLE FIX RESTS ON.
//
// "A refusal means the request never arrived" is a property of bun's connection
// POOLING, not a law. If bun re-dialled after a pooled keep-alive socket died,
// the re-dial's refusal would arrive after the original request had already been
// delivered, read and executed — and the retry would then run an exec twice.
// Measured: that is exactly what bun 1.3.9 does over plain http (20/20
// 'ConnectionRefused' in this shape). It is one transport away, so it is pinned
// here rather than assumed.
//
// The options below mirror rpcJSONViaProxy EXACTLY, and the tls one is
// load-bearing: on bun 1.3.9 https+tls{ca} is not pooled at all (3 requests ->
// 3 connections) while plain http is, so a fixture on the wrong transport would
// either fail on a config prod never uses or prove nothing. pt-cp and
// .github/workflows/tests.yml both run bun 1.3.14, where this configuration IS
// pooled (3 requests -> 1 connection) and this test therefore exercises the real
// stale-pooled-socket path. An older local bun runs the same assertions through
// a fresh dial instead — that is a weaker check of the same property, and the
// runtime it matters on is the one CI and prod share.
// ───────────────────────────────────────────────────────────────────────────
describe('a keep-alive socket that dies WITH its listener', () => {
  const realFetchOpts = (signal: AbortSignal) => ({
    method: 'POST',
    headers: { authorization: 'Bearer t', 'content-type': 'application/octet-stream' },
    body: new Uint8Array([0, 0, 0, 2, 0x7b, 0x7d]), // the 4-byte-framed frame jsonHeader builds
    signal,
    // @ts-ignore Bun-specific, same as the call site: pin the agent's self-signed cert
    tls: { ca: Buffer.from(hostA_CERT) },
  });

  /** Warm a connection, let the server READ a second request, then reap the
   *  agent: listener closed and socket killed in the same instant, which is what
   *  the kernel does when the host-agent process exits. */
  async function reapedAfterDelivery(how: 'fin' | 'rst'): Promise<{ caught: any; served: number }> {
    let served = 0;
    const server: HttpsServer = createHttpsServer({ cert: hostA_CERT, key: hostA_KEY }, (req, res) => {
      served++;
      req.on('data', () => {});
      req.on('end', () => {
        if (served === 1) { res.end('warm'); return; }
        // Request 2 is delivered AND fully read. Past this line a re-send is a
        // SECOND execution, so anything but 'ConnectionRefused' is required.
        server.close();
        if (how === 'rst') req.socket.resetAndDestroy(); else req.socket.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const url = `https://127.0.0.1:${port}/v1/vsock-rpc/sbx_01KZXGKYQDPMXXYCYV8ESH2MCR`;
    try {
      const warm = new AbortController();
      const warmTimer = setTimeout(() => warm.abort(), 5_000);
      const body = await fetch(url, realFetchOpts(warm.signal) as any).then((r) => r.text());
      clearTimeout(warmTimer);
      // Without a warmed connection there is no pooled socket and the test is
      // vacuous, so this is an assertion and not a setup step.
      expect(body).toBe('warm');

      // A deadline, because "no error at all" is one of the measured answers: on
      // both bun 1.3.14 and 1.3.9 an RST here surfaces nothing and the request
      // hangs. Production has the same deadline (the op's own AbortController),
      // and an AbortError is not retried either.
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 1_500);
      const caught = await fetch(url, realFetchOpts(ctl.signal) as any).then(() => null, (e) => e);
      clearTimeout(timer);
      return { caught, served };
    } finally {
      if (server.listening) server.close();
    }
  }

  for (const how of ['fin', 'rst'] as const) {
    it(`a request the agent already READ does not come back refused (socket ${how})`, async () => {
      const { caught, served } = await reapedAfterDelivery(how);
      // The precondition that makes the assertion mean anything: the server
      // accepted and fully read request 2 before dying.
      expect(served).toBe(2);
      expect(caught).not.toBeNull();
      expect(caught.code).not.toBe('ConnectionRefused');
      expect(isConnectionRefused(caught)).toBe(false);
    });
  }
});

describe('isConnectionRefused', () => {
  it.each(['ConnectionRefused', 'ECONNREFUSED'])('matches %s, as one Bun or another says it', async (code) => {
    const e = err('Unable to connect. Is the computer able to access the url?', { code });
    expect(isConnectionRefused(e)).toBe(true);
    let n = 0;
    expect(await retryWhileHostAgentRestarts(async () => { if (++n < 2) throw e; return 'reply'; }, { ...fast, what: 'exec sbx_1', hostHeartbeating: true })).toBe('reply');
  });

  it('matches the code and nothing else', () => {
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
    const clock = fakeClock();
    await retryWhileHostAgentRestarts(async () => { n++; return 'ok'; },
      { what: 'stat_file sbx_x', hostHeartbeating: true, ...noSleep, ...clock });
    expect(n).toBe(1);
    expect(clock.sleeps).toEqual([]);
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
    const clock = fakeClock();
    const caught = await retryWhileHostAgentRestarts(async () => { n++; throw refused(); },
      { what: 'exec sbx_x', hostHeartbeating: false, ...noSleep, ...clock }).then(() => null, (e) => e);
    expect(n).toBe(1);
    expect(clock.sleeps).toEqual([]);
    expect(caught.message).toContain('has not heartbeated');
    expect(caught.cause).toBeInstanceOf(Error);
  });

  it('exhausts inside the budget and says so in a way a restart never would', async () => {
    let n = 0;
    // Coarse delay relative to the budget on purpose: it is the only way to see
    // whether the deadline accounts for the sleep it is about to take. With 80ms
    // steps the honest loop gives up at 160ms of virtual time (a third sleep would
    // end at 240ms, past the 200ms ceiling); one that checks the clock WITHOUT the
    // pending sleep would take that third sleep. The clock is virtual, so this is
    // exact rather than a margin against scheduler jitter.
    const coarse = { budgetMs: 200, delayMs: 80 };
    const clock = fakeClock();
    const caught = await retryWhileHostAgentRestarts(async () => { n++; throw refused(); },
      { what: 'exec sbx_x', hostHeartbeating: true, ...coarse, ...clock }).then(() => null, (e) => e);
    expect(n).toBe(3);
    expect(clock.sleeps).toEqual([80, 80]);
    // The budget is a ceiling on the CALLER's wait, sleeps included.
    expect(clock.elapsed()).toBeLessThanOrEqual(coarse.budgetMs);
    expect(caught.message).toContain('an ORDINARY restart is ruled out');
    expect(caught.message).toContain('systemctl status platinum-host-agent');
    // It must not overclaim: 58.7s restarts exist (ams-3, 2026-08-08), so the
    // message names that shape instead of telling the operator at 3am that a
    // restart is impossible.
    expect(caught.message).toContain('58.7s');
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

describe('the counters, so host-agent flap is a number and not a log grep', () => {
  beforeEach(() => {
    restartRetryStats.retries = 0;
    restartRetryStats.recovered = 0;
    restartRetryStats.exhausted = 0;
  });

  it('counts one retry per re-dial and one recovery per ride-out', async () => {
    const clock = spyOn(Date, 'now').mockReturnValue(0);
    try {
      let n = 0;
      await retryWhileHostAgentRestarts(async () => { if (++n < 3) throw refused(); return 'ok'; },
        { what: 'stat_file sbx_x', hostHeartbeating: true, ...fast });
      expect(restartRetryStats.retries).toBe(2);
      expect(restartRetryStats.recovered).toBe(1);
      expect(restartRetryStats.exhausted).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('a first-attempt success moves nothing', async () => {
    await retryWhileHostAgentRestarts(async () => 'ok',
      { what: 'stat_file sbx_x', hostHeartbeating: true, ...fast });
    expect(restartRetryStats).toEqual({ retries: 0, recovered: 0, exhausted: 0 });
  });

  it('an error we never retry moves nothing', async () => {
    await retryWhileHostAgentRestarts(async () => { throw err('closed unexpectedly', { code: 'ECONNRESET' }); },
      { what: 'exec sbx_x', hostHeartbeating: true, ...fast }).catch(() => {});
    expect(restartRetryStats).toEqual({ retries: 0, recovered: 0, exhausted: 0 });
  });

  it('spending the budget counts exhausted once, and the retries it took', async () => {
    let n = 0;
    await retryWhileHostAgentRestarts(async () => { n++; throw refused(); },
      { what: 'exec sbx_x', hostHeartbeating: true, ...fast }).catch(() => {});
    expect(restartRetryStats.exhausted).toBe(1);
    expect(restartRetryStats.retries).toBe(n - 1);  // every attempt but the last was re-dialled
    expect(restartRetryStats.recovered).toBe(0);
  });

  it('a dead host counts NOTHING — it never retried, and exhausted must not mean two things', async () => {
    await retryWhileHostAgentRestarts(async () => { throw refused(); },
      { what: 'exec sbx_x', hostHeartbeating: false, ...fast }).catch(() => {});
    expect(restartRetryStats).toEqual({ retries: 0, recovered: 0, exhausted: 0 });
  });
});

describe('the numbers are the measured ones', () => {
  it('the budget covers the longest restart actually observed', () => {
    // 72 restarts, three prod hosts, 2026-08-10..08-14 UTC: max 11.492s.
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
