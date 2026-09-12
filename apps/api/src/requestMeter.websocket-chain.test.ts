// Real local TCP chain: WebSocket client -> CP proxy -> edge admission -> guest.
// It pins the classification boundary that matters to billing: CP counts only
// after the edge has itself accepted the guest connection.
import { afterAll, expect, test } from 'bun:test';
import { makeWsProxyHandlers, prepareWsProxy, type WsProxyData } from '../../edge/src/wsProxy';
import { openSandboxProxyUpstream, closeSandboxProxyUpstream, forwardSandboxProxyMessage, type SandboxProxyWSData } from './sandboxProxy';
import { pendingRequests } from './requestMeter';
import { __setConfigLoadedForTest } from './config';

// THE PRECONDITION THIS FILE NEEDS STATED. The request meter admits nothing
// until the configuration has been read once — capturing against an unloaded
// cache would freeze OUR default price and OUR default write mode into a
// receipt, permanently. server.ts awaits loadConfig() before it serves, so a
// real request always arrives after that; this file builds its own servers and
// never boots the control plane, so it declares the precondition instead of
// inheriting it. Nothing else about the chain under test involves config.
__setConfigLoadedForTest(true);

const guest = Bun.serve<{ path: string }>({
  hostname: '127.0.0.1', port: 0,
  fetch(req, srv) {
    const path = new URL(req.url).pathname;
    if (path === '/refuse') return new Response('no', { status: 403 });
    return srv.upgrade(req, { data: { path } }) ? undefined : new Response('upgrade failed', { status: 500 });
  },
  websocket: {
    open(ws) { if (ws.data.path === '/immediate-close') ws.close(4001, 'guest immediate close'); },
    message(ws, message) { ws.send(`echo:${message}`); },
  },
});

const edge = Bun.serve<WsProxyData>({
  hostname: '127.0.0.1', port: 0,
  async fetch(req, srv) {
    const target = new URL(req.url).pathname === '/tcp-refused'
      ? 'ws://127.0.0.1:1/' : `ws://127.0.0.1:${guest.port}${new URL(req.url).pathname}`;
    try {
      const prepared = await prepareWsProxy({ upstreamUrl: target, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 }, { pendingBufferBytes: 1024 }, req.signal);
      if (!srv.upgrade(req, { data: { upstreamUrl: target, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0, prepared } })) {
        prepared.close(1011, 'edge client upgrade failed');
        return new Response('upgrade failed', { status: 500 });
      }
      return undefined as any;
    } catch { return new Response('guest unavailable', { status: 502, headers: { 'x-pt-edge-verdict': 'upstream-websocket-unavailable' } }); }
  },
  websocket: makeWsProxyHandlers({ pendingBufferBytes: 1024, log: () => {} }) as any,
});

const cp = Bun.serve<SandboxProxyWSData>({
  hostname: '127.0.0.1', port: 0,
  fetch(req, srv) {
    const id = new URL(req.url).searchParams.get('id')!;
    return srv.upgrade(req, { data: { kind: 'sandbox-proxy', upstreamUrl: `ws://127.0.0.1:${edge.port}${new URL(req.url).pathname}`, sbxId: id, orgId: 'org_ws_chain', userId: null, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 } }) ? undefined : new Response('upgrade failed', { status: 500 });
  },
  websocket: {
    open(ws) { openSandboxProxyUpstream(ws as any); },
    message(ws, message) { forwardSandboxProxyMessage(ws as any, message as any); },
    close(ws, code, reason) { closeSandboxProxyUpstream(ws as any, code, reason); },
  },
});

function connect(path: string, id: string) {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${cp.port}${path}?id=${id}`);
    ws.onopen = () => resolve(ws); ws.onerror = () => reject(new Error('client websocket error before open'));
  });
}
const closed = (ws: WebSocket) => new Promise<CloseEvent>(resolve => { ws.onclose = resolve; });
const pause = (ms = 120) => new Promise(r => setTimeout(r, ms));

test('accepted guest echo counts once, relays an early client message, and reconnects count once each', async () => {
  const id = `sbx_ws_chain_${Date.now()}`;
  const before = pendingRequests().get(id) ?? 0;
  const first = await connect('/echo', id);
  const echoed = new Promise<string>(resolve => { first.onmessage = e => resolve(String(e.data)); });
  first.send('early');
  expect(await echoed).toBe('echo:early');
  const firstClosed = closed(first); first.close(); await firstClosed;
  const second = await connect('/echo', id); await pause(); const secondClosed = closed(second); second.close(); await secondClosed;
  await pause();
  expect(pendingRequests().get(id)).toBe(before + 2);
});

test('guest refusal and TCP refusal never reach CP acceptance or the meter', async () => {
  for (const path of ['/refuse', '/tcp-refused']) {
    const id = `sbx_ws_reject_${path}_${Date.now()}`;
    const before = pendingRequests().get(id) ?? 0;
    const ws = new WebSocket(`ws://127.0.0.1:${cp.port}${path}?id=${id}`);
    await closed(ws);
    await pause();
    expect(pendingRequests().get(id) ?? 0).toBe(before);
  }
});

test('guest acceptance followed by an immediate close still counts exactly once', async () => {
  const id = `sbx_ws_immediate_${Date.now()}`;
  const before = pendingRequests().get(id) ?? 0;
  const ws = await connect('/immediate-close', id);
  await closed(ws); await pause();
  expect(pendingRequests().get(id)).toBe(before + 1);
});

afterAll(() => { cp.stop(true); edge.stop(true); guest.stop(true); });
