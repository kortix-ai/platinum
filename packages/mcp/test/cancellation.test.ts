// P2-14: an MCP request cancellation must propagate into the in-flight SDK
// fetch, so the client stops WAITING on a run/create it no longer wants. The
// tool callback's 2nd arg (extra.signal) fires when the client cancels; the
// handlers forward it into the SDK, which unions it with its own timeout
// controller. These tests drive the real MCP protocol over the in-memory pair
// and prove the abort reaches the HTTP layer.
//
// (Cancellation stops the client-side wait only — it does NOT kill the guest
// process or undo a create already in flight server-side. Not asserted here.)

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

function pt(fetchImpl: typeof fetch): Platinum {
  return new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: fetchImpl });
}

/** A fetch that answers `ready` routes instantly but HANGS on any request whose
 *  path matches `hangOn` until that request's signal aborts — recording that the
 *  abort reached the SDK's fetch. This is the seam that proves MCP cancellation
 *  (extra.signal) is threaded all the way down to the outbound HTTP call. */
function hangingFetch(hangOn: RegExp, ready: Array<{ test: RegExp; json: unknown }> = []) {
  const state = { aborted: false, calls: 0 };
  let resolveStarted!: () => void;
  const started = new Promise<void>((r) => { resolveStarted = r; });
  const fetchImpl = (async (url: any, init: any) => {
    const path = new URL(String(url)).pathname;
    if (hangOn.test(path)) {
      state.calls++;
      return await new Promise<Response>((_res, reject) => {
        const fail = () => { state.aborted = true; reject(new DOMException('aborted', 'AbortError')); };
        resolveStarted();
        if (init?.signal?.aborted) return fail();
        init.signal.addEventListener('abort', fail);
      });
    }
    for (const r of ready) if (r.test.test(path)) {
      return new Response(JSON.stringify(r.json), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('hangingFetch: no route for ' + path);
  }) as typeof fetch;
  return { fetch: fetchImpl, state, started };
}

/** Poll until the SDK fetch observed the abort (or time out the test). */
async function waitAborted(state: { aborted: boolean }): Promise<void> {
  for (let i = 0; i < 100 && !state.aborted; i++) await new Promise((r) => setTimeout(r, 5));
}

describe('cancellation propagation (extra.signal → SDK fetch)', () => {
  it('run_command threads an MCP cancellation into the exec HTTP call', async () => {
    const h = hangingFetch(/\/exec$/);
    const { client, close } = await connectServer(pt(h.fetch));
    const ac = new AbortController();
    const p = client.callTool(
      { name: 'run_command', arguments: { sandbox_id: 'sbx1', command: 'sleep 100' } },
      undefined, { signal: ac.signal });
    await h.started;                          // handler has fired the exec fetch
    ac.abort();                               // cancel the MCP request
    await expect(p).rejects.toBeTruthy();     // client-side call rejects (does NOT hang)
    await waitAborted(h.state);
    expect(h.state.aborted).toBe(true);       // the SDK fetch's signal DID abort → forwarding proven
    expect(h.state.calls).toBe(1);            // exactly one exec, never retried on cancel
    await close();
  });

  it('run_code threads an MCP cancellation into the run-code HTTP call', async () => {
    const h = hangingFetch(/\/run-code$/);
    const { client, close } = await connectServer(pt(h.fetch));
    const ac = new AbortController();
    const p = client.callTool(
      { name: 'run_code', arguments: { sandbox_id: 'sbx1', code: 'while True: pass', lang: 'python' } },
      undefined, { signal: ac.signal });
    await h.started;
    ac.abort();
    await expect(p).rejects.toBeTruthy();
    await waitAborted(h.state);
    expect(h.state.aborted).toBe(true);
    expect(h.state.calls).toBe(1);
    await close();
  });

  it('sandbox_create threads an MCP cancellation into the create HTTP call', async () => {
    const h = hangingFetch(/\/v1\/sandboxes$/);
    const { client, close } = await connectServer(pt(h.fetch), { permissions: ALL_PERMISSIONS });
    const ac = new AbortController();
    const p = client.callTool(
      { name: 'sandbox_create', arguments: { template: 'pt-base' } },
      undefined, { signal: ac.signal });
    await h.started;
    ac.abort();
    await expect(p).rejects.toBeTruthy();
    await waitAborted(h.state);
    expect(h.state.aborted).toBe(true);
    expect(h.state.calls).toBe(1);            // create is not retried on cancel
    await close();
  });

  it('a pre-aborted MCP signal surfaces a cancellation, not a hang (handler never fires the call)', async () => {
    const h = hangingFetch(/\/exec$/);
    const { client, close } = await connectServer(pt(h.fetch));
    const ac = new AbortController();
    ac.abort();                               // already aborted BEFORE the call
    await expect(
      client.callTool({ name: 'run_command', arguments: { sandbox_id: 'sbx1', command: 'x' } },
        undefined, { signal: ac.signal }),
    ).rejects.toBeTruthy();                    // rejects promptly instead of hanging
    expect(h.state.calls).toBe(0);            // client short-circuited before sending → no HTTP call
    await close();
  });
});

describe('cancellation: no signal → unchanged (regression)', () => {
  const okExec: Route = { method: 'POST', path: /\/exec$/, respond: () => ({ json: { result: { stdout: 'ok', stderr: '', exit_code: 0 } } }) };
  const okRunCode: Route = { method: 'POST', path: /\/run-code$/, respond: () => ({ json: { stdout: '42', stderr: '', exit_code: 0 } }) };

  it('run_command with no signal still runs to completion', async () => {
    const m = routeMock([okExec]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_command', { sandbox_id: 'sbx1', command: 'echo ok' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.exit_code).toBe(0);
    expect(res.text).toContain('ok');
    await close();
  });

  it('run_code with no signal still runs to completion', async () => {
    const m = routeMock([okRunCode]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'run_code', { sandbox_id: 'sbx1', code: 'print(42)', lang: 'python' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.exit_code).toBe(0);
    expect(res.text).toContain('42');
    await close();
  });

  it('sandbox_create with no signal still runs to completion', async () => {
    const m = routeMock([
      { method: 'POST', path: '/v1/sandboxes', respond: () => ({ json: { id: 'sbx_new', state: 'running', host_id: 'h1' } }) },
      { method: 'GET', path: /^\/v1\/sandboxes\/[^/]+$/, respond: () => ({ json: { id: 'sbx_new', state: 'running', name: null } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_create', { template: 'pt-base' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.sandbox_id).toBe('sbx_new');
    await close();
  });
});
