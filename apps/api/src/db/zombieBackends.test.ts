import { afterAll, beforeAll, expect, test } from 'bun:test';
import { REGISTRY } from '../config';
import { flushSentry, initObservability } from '../observability';
import { reapZombieBackends } from './zombieBackends';
import { LISTEN_APP_NAME } from '../dbWake';

// Exercise the real reaper -> captureException -> Sentry transport boundary.
// Only the database is a fixture; no module under test is mocked.
const events: Array<{ extra: Record<string, unknown>; exception: { values: Array<{ value: string }> } }> = [];
const server = Bun.serve({ port: 0, async fetch(req) {
  const lines = (await req.text()).split('\n');
  for (let i = 1; i + 1 < lines.length; i += 2) {
    if (JSON.parse(lines[i] || '{}').type === 'event') events.push(JSON.parse(lines[i + 1]));
  }
  return new Response('ok');
} });
const key = 'flags.db_zombie_evidence';
const savedDefault = REGISTRY[key]?.default;

beforeAll(() => {
  process.env.PT_SENTRY_DSN = `http://deadbeef@127.0.0.1:${server.port}/1`;
  initObservability({ release: 'zombie-evidence-test' });
});
afterAll(() => {
  if (REGISTRY[key] && savedDefault !== undefined) REGISTRY[key].default = savedDefault;
  server.stop(true);
});

function backend(pid: number, overrides = {}) {
  return { pid, app: 'platinum-cp-ctl-123', state: 'active', wait_event: 'ClientRead', age_s: 61,
    connection_s: 97, wrote: false, query: "select 'PRIVATE_QUERY_MARKER'", terminated: true, ...overrides };
}
async function reap(rows: ReturnType<typeof backend>[], enabled: boolean) {
  events.length = 0;
  if (REGISTRY[key]) REGISTRY[key].default = enabled;
  const returned = await reapZombieBackends({ execute: async () => rows }, { reapIdleInTx: false });
  expect(returned).toBe(rows);
  await flushSentry(5000);
  return events;
}

test('evidence is off by default and the legacy aggregate context stays unchanged', async () => {
  expect(savedDefault).toBe(false);
  const [event] = await reap([backend(101)], false);
  expect(event.extra).toEqual({ kind: 'db_zombie_backend', pids: '101', reportOnly: '0' });
  expect(event.exception.values[0].value).toBe('1 of 1 stuck database backend(s) of the control plane terminated');
});

test('enabled evidence keeps distinct backend states, ages, nullable connection age and outcomes, never SQL or application names', async () => {
  const [event] = await reap([
    backend(101),
    backend(102, { app: 'platinum-cp-999', state: 'idle', wait_event: null, age_s: 301, connection_s: null }),
    backend(103, { app: 'platinum-cp-bg-456', state: 'idle in transaction (aborted)', age_s: 121, connection_s: 199, wrote: true }),
    backend(104, { app: 'platinum-cp-unrecognized-private-name', state: 'idle in transaction', age_s: 122, terminated: false }),
  ], true);
  expect(event.extra.backends).toEqual([
    { pid: 101, pool: 'ctl', state: 'active', wait_event: 'ClientRead', age_s: 61, connection_s: 97, wrote: false, terminated: true },
    { pid: 102, pool: 'req', state: 'idle', wait_event: null, age_s: 301, connection_s: null, wrote: false, terminated: true },
    { pid: 103, pool: 'bg', state: 'idle in transaction (aborted)', wait_event: 'ClientRead', age_s: 121, connection_s: 199, wrote: true, terminated: true },
    { pid: 104, pool: 'other', state: 'idle in transaction', wait_event: 'ClientRead', age_s: 122, connection_s: 97, wrote: false, terminated: false },
  ]);
  expect(event.extra.backendsOmitted).toBe(0);
  expect(event.extra.reportOnly).toBe('1');
  expect(event.extra.pids).toBe('101,102,103,104');
  expect(event.exception.values[0].value).toBe('3 of 4 stuck database backend(s) of the control plane terminated');
  expect(JSON.stringify(event.extra)).not.toContain('PRIVATE_QUERY_MARKER');
  expect(JSON.stringify(event.extra)).not.toContain('platinum-cp');
});

test('evidence retains at most 20 backends and gives the omitted count; toggling off takes effect next pass', async () => {
  const rows = Array.from({ length: 21 }, (_, i) => backend(200 + i));
  const [event] = await reap(rows, true);
  expect(event.extra.backends).toHaveLength(20);
  expect(event.extra.backendsOmitted).toBe(1);
  expect(event.extra.pids).toBe(rows.map((r) => r.pid).join(','));
  const [disabled] = await reap([backend(301)], false);
  expect(disabled.extra.backends).toBeUndefined();
  expect(disabled.extra.backendsOmitted).toBeUndefined();
});

test('a pass with no stuck backends sends no exception', async () => {
  expect(await reap([], true)).toEqual([]);
});

test('the long-lived db-wake LISTEN connection is outside the pool prefix the reaper owns', () => {
  // The idle rule assumes every platinum-cp* connection is a pool connection
  // that closes after 30 s idle. The LISTEN session stays idle for the life of
  // the process, so it must not match that prefix or every reaper pass kills it.
  expect(LISTEN_APP_NAME.startsWith('platinum-cp')).toBe(false);
  expect(LISTEN_APP_NAME.startsWith('platinum')).toBe(true);
});
