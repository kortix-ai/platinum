// A handoff's own live link ends the handoff itself (the person presses Done: Platinum.completeHandoff).
// endHandoff tells the relay the handoff ended before it resolves, and the relay then closed the
// handoff's own link at once: the answer to the call went to a closed socket, so a viewer of the
// customer's own that awaited it never got one (Dev, 2026-12-05: "socket closed 1000" instead of
// the result). endHandoff here stands in for the real one (live.ts), which needs a database; it
// does what the real one does in that order: the relay hears of the end first, then it resolves.

import { beforeEach, expect, mock, test } from 'bun:test';
import type { HandoffRecord, LiveClaims } from './live';

const realLive = { ...(await import('./live')) };
let endResult: 'ended' | 'already' | 'throws' = 'ended';
mock.module('./live', () => ({
  ...realLive,
  endHandoff: async (sandboxId: string, handoffId: string | null, result: 'done' | 'failed', note?: string) => {
    if (endResult === 'throws') throw new Error('database unavailable');
    if (endResult === 'already') return null;
    const r = handoff({ id: handoffId ?? 'hnd_A', sandbox_id: sandboxId, status: result, ended_at: new Date().toISOString(), note: note ?? null });
    relay._test.ended(r);
    return r;
  },
}));
const relay = await import('./liveRelay');
const { _test, cdpMessage, tagCdpSocket } = relay;

type Sent = { toGuest: string[]; toClient: string[]; closed?: [number, string] };
/** A socket that drops what is sent after it closed, as Bun's does. */
function socket(sbx = 'sbx_A') {
  const s: Sent = { toGuest: [], toClient: [] };
  const data: any = {
    kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0,
    upstream: { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m: string) => s.toGuest.push(m) },
  };
  const ws: any = {
    data, readyState: 1,
    send: (m: string) => { if (ws.readyState !== 1) return 0; s.toClient.push(m); return m.length; },
    close: (code: number, reason: string) => { s.closed = [code, reason]; ws.readyState = 3; },
    getBufferedAmount: () => 0,
  };
  return { ws, s };
}
const link = (over: Partial<LiveClaims> = {}): LiveClaims => ({
  s: 'sbx_A', b: 'brw_A', o: 'org_a', m: 'control', k: 'lvl_H', h: 'hnd_A', g: 0, x: Math.floor(Date.now() / 1000) + 600, ...over,
});
function handoff(over: Partial<HandoffRecord> = {}): HandoffRecord {
  return {
    id: 'hnd_A', browser_id: 'brw_A', org_id: 'org_a', sandbox_id: 'sbx_A', status: 'active', block: 'input',
    instructions: 'Enter the code', link_id: 'lvl_H', started_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 600_000).toISOString(), ended_at: null, note: null, ...over,
  };
}
const msg = (m: object) => JSON.stringify(m);
/** A live link's client once the relay's own target discovery is answered, as Chromium answers it. */
function openLive(ws: any, s: Sent) {
  const client = ws.data.wrapClient(ws);
  const d = s.toGuest.findIndex((m) => JSON.parse(m).method === 'Target.setDiscoverTargets');
  if (d >= 0) { const id = JSON.parse(s.toGuest[d]!).id; s.toGuest.splice(d, 1); client.send(msg({ id, result: {} })); }
  return client;
}
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => { _test.reset(); _test.setPolling(false); endResult = 'ended'; });

test('Done on the handoff\'s own link: the page hears the end, gets its answer, then the link closes', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  openLive(ws, s);
  _test.started(handoff());
  const before = s.toClient.length;
  expect(cdpMessage(ws, msg({ id: 8, method: 'Platinum.completeHandoff', params: { result: 'done' } }))).toBe(true);
  await settle();
  const got = s.toClient.slice(before).map((m) => JSON.parse(m));
  expect(got).toEqual([
    { method: 'Platinum.handoffEnded', params: { id: 'hnd_A', status: 'done', note: null } },
    { id: 8, result: { id: 'hnd_A', status: 'done' } },
  ]);
  expect(s.closed).toEqual([1000, 'handoff done']);
  expect(_test.gates.has('sbx_A')).toBe(false);
});

test('another link of the browser still hears the end; only the handoff\'s own link closes', async () => {
  const own = socket(), viewer = socket();
  await tagCdpSocket(own.ws.data, link());
  await tagCdpSocket(viewer.ws.data, link({ m: 'view', k: 'lvl_V', h: undefined }));
  openLive(own.ws, own.s); openLive(viewer.ws, viewer.s);
  _test.started(handoff());
  cdpMessage(own.ws, msg({ id: 3, method: 'Platinum.completeHandoff', params: { result: 'failed', note: 'no code' } }));
  await settle();
  expect(JSON.parse(own.s.toClient.at(-1)!)).toEqual({ id: 3, result: { id: 'hnd_A', status: 'failed' } });
  expect(own.s.closed).toEqual([1000, 'handoff failed']);
  expect(JSON.parse(viewer.s.toClient.at(-1)!)).toEqual({ method: 'Platinum.handoffEnded', params: { id: 'hnd_A', status: 'failed', note: 'no code' } });
  expect(viewer.s.closed).toBeUndefined();
});

test('a handoff that ended elsewhere first: the answer says so, and the link still closes', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  openLive(ws, s);
  // Ended on another process (or by the API) and not yet heard here: the gate is gone, the row is not active.
  endResult = 'already';
  cdpMessage(ws, msg({ id: 9, method: 'Platinum.completeHandoff', params: { result: 'done' } }));
  await settle();
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 9, error: { code: -32000, message: 'this handoff has already ended' } });
  expect(s.closed?.[0]).toBe(1000);
});

test('a completion that fails leaves the handoff on and the link open, with the reason', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  openLive(ws, s);
  _test.started(handoff());
  endResult = 'throws';
  cdpMessage(ws, msg({ id: 10, method: 'Platinum.completeHandoff', params: { result: 'done' } }));
  await settle();
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('the handoff could not be completed: database unavailable');
  expect(s.closed).toBeUndefined();
  expect(_test.gates.get('sbx_A')?.id).toBe('hnd_A');
});
