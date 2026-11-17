// GET /v1/volumes/:v/wait and /mounts/:m/wait: at most PT_VOL_WAIT_PER_ORG_MAX
// (default 8) waits in flight per org on one CP process.
//
// One wait holds its request for up to 50 s and reads the main pool every
// 250 ms while it does, and nothing bounded how many an org ran at once. Past
// the cap a wait is refused at once with a retryable 429; a slot is released
// when its wait ends, however it ends. The wait itself (vol/handoff.ts) is
// stubbed so a test holds it open; vol/handoff.wait.test.ts covers its reads.
// Run: `bun test src/api/volumes.handoffwait.test.ts`
import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

type Held = { resolve: (applied: boolean) => void; reject: (e: unknown) => void; signal?: AbortSignal; mountId: string | null };
const held: Held[] = [];
mock.module('../vol/handoff', () => ({
  HANDOFF_MAX_WAIT_MS: 50_000,
  containingSeq: async () => null,
  waitApplied: (_volumeId: string, commitId: string, mountId: string | null, _ms: number, signal?: AbortSignal) =>
    new Promise((resolve, reject) => {
      held.push({
        mountId, signal, reject,
        resolve: (applied) => resolve({ commit_id: commitId, head_commit_id: applied ? commitId : null, applied, mounts: [] }),
      });
    }),
}));

const { handoffWait, handoffWaitsPerOrg } = await import('./volumes');

const app = new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: c.req.header('x-org') ?? 'org_a', role: 'org' }); await next(); })
  .get('/v/wait', (c) => handoffWait(c, 'vol_1', null))
  .get('/v/mounts/:m/wait', (c) => handoffWait(c, 'vol_1', c.req.param('m')));
app.onError((e: any, c) => c.json({ error: String(e?.message ?? e) }, 500));

const COMMIT = 'vc_01JDZ8Q3S7M5X2N4P6R8T0V1W3';
const wait = (org = 'org_a', q = `commit=${COMMIT}`) => app.request(`/v/wait?${q}`, { headers: { 'x-org': org } });
const settle = () => Bun.sleep(20);

afterEach(async () => {
  for (const h of held.splice(0)) h.resolve(true);
  await settle();
  delete process.env.PT_VOL_WAIT_PER_ORG_MAX;
});

test('the ninth wait of one org is refused at once with a retryable 429; another org is not', async () => {
  expect(handoffWaitsPerOrg()).toBe(8);
  const open = Array.from({ length: 8 }, () => wait());
  await settle();
  expect(held.length).toBe(8);

  const res = await wait();
  expect(res.status).toBe(429);
  expect(res.headers.get('retry-after')).toBe('1');
  const body = await res.json() as any;
  expect(body).toEqual({ error: 'this organization already has 8 volume waits in flight on this server; retry when one finishes', code: 'rate_limited', retry_after: 1 });
  expect(held.length).toBe(8);   // the refused one never started a wait

  const other = wait('org_b');
  await settle();
  expect(held.length).toBe(9);
  held[8]!.resolve(true);
  expect((await other).status).toBe(200);

  for (const h of held.splice(0)) h.resolve(true);
  expect((await Promise.all(open)).map((r) => r.status)).toEqual(Array(8).fill(200));
});

test('a slot comes back when its wait ends: applied, timed out, or failed', async () => {
  process.env.PT_VOL_WAIT_PER_ORG_MAX = '2';
  const a = wait(); const b = wait();
  await settle();
  expect((await wait()).status).toBe(429);

  held.shift()!.resolve(false);            // ran out: 408, the slot is free
  expect((await a).status).toBe(408);
  const c = wait();
  await settle();
  expect(held.length).toBe(2);
  expect((await wait()).status).toBe(429);

  held.shift()!.reject(new Error('commit_not_found'));   // threw: still freed
  expect((await b).status).toBe(500);
  const d = wait();
  await settle();
  expect(held.length).toBe(2);

  for (const h of held.splice(0)) h.resolve(true);
  expect([(await c).status, (await d).status]).toEqual([200, 200]);
  // Nothing left in flight: two more fit.
  const e = wait(); const f = wait();
  await settle();
  expect(held.length).toBe(2);
  for (const h of held.splice(0)) h.resolve(true);
  expect([(await e).status, (await f).status]).toEqual([200, 200]);
});

test('the per-mount wait shares the cap and the wait gets the request signal', async () => {
  process.env.PT_VOL_WAIT_PER_ORG_MAX = '1';
  const a = app.request(`/v/mounts/vm_01JDZ8Q3S7M5X2N4P6R8T0V1W3/wait?commit=${COMMIT}`, { headers: { 'x-org': 'org_a' } });
  await settle();
  expect(held[0]!.mountId).toBe('vm_01JDZ8Q3S7M5X2N4P6R8T0V1W3');
  expect(held[0]!.signal).toBeInstanceOf(AbortSignal);
  expect((await wait()).status).toBe(429);
  held.shift()!.resolve(true);
  expect((await a).status).toBe(200);
});

test('a bad request is still a 400 at the cap, and is not counted', async () => {
  process.env.PT_VOL_WAIT_PER_ORG_MAX = '1';
  const a = wait();
  await settle();
  const bad = await wait('org_a', 'commit=not-an-id');
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as any).code).toBe('bad_request');
  expect((await wait('org_a', `commit=${COMMIT}&timeout=-1`)).status).toBe(400);
  held.shift()!.resolve(true);
  expect((await a).status).toBe(200);
});

test('PT_VOL_WAIT_PER_ORG_MAX is read per call; junk keeps the default, and the floor is 1', () => {
  process.env.PT_VOL_WAIT_PER_ORG_MAX = '3';
  expect(handoffWaitsPerOrg()).toBe(3);
  process.env.PT_VOL_WAIT_PER_ORG_MAX = 'lots';
  expect(handoffWaitsPerOrg()).toBe(8);
  process.env.PT_VOL_WAIT_PER_ORG_MAX = '0';
  expect(handoffWaitsPerOrg()).toBe(1);
});
