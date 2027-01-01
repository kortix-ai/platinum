// A create forwarded to its owner region (regionalCreate.ts) whose caller disconnects: the hop is
// closed too, so the owner's own request ends and a browser create there stops and cleans up
// (browsers/service.ts abandon). Before, the hop ran on and the owner made a browser no one held.
import { afterAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { forwardCreateToRegion } from './crossRegionProxy';

let ownerSawAbortAfterMs = -1;
let ownerStarted = 0;
// The owner region: holds the create (as a browser create waits for Chromium) and records whether
// its request was aborted, as Bun aborts it when the connection closes.
const owner = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  ownerStarted = Date.now();
  await req.text();
  const aborted = await new Promise<boolean>((resolve) => {
    const t = setTimeout(() => resolve(false), 4000);
    req.signal.addEventListener('abort', () => { clearTimeout(t); resolve(true); }, { once: true });
  });
  ownerSawAbortAfterMs = aborted ? Date.now() - ownerStarted : -1;
  return Response.json({ id: 'brw_owner' }, { status: 201 });
} });
const app = new Hono();
app.post('/v1/browsers', async (c) => { await c.req.json(); return forwardCreateToRegion(c, owner.url.origin); });
const here = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
afterAll(() => { here.stop(true); owner.stop(true); });

test('a caller that disconnects from a forwarded create ends the request in the owner region too', async () => {
  const ac = new AbortController();
  const sent = fetch(`${here.url.origin}/v1/browsers`, {
    method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
    body: JSON.stringify({ region: 'us-east' }), signal: ac.signal,
  }).catch(() => null);
  for (let i = 0; i < 100 && !ownerStarted; i++) await Bun.sleep(10);
  expect(ownerStarted).toBeGreaterThan(0);
  ac.abort();
  await sent;
  for (let i = 0; i < 300 && ownerSawAbortAfterMs < 0; i++) await Bun.sleep(10);
  expect(ownerSawAbortAfterMs).toBeGreaterThanOrEqual(0);
  expect(ownerSawAbortAfterMs).toBeLessThan(2000);
}, 10_000);
