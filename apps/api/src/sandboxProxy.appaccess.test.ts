// A change to who may open an app holds against a lookup that was already
// running, a socket still opening, and a database that stops answering.
//
// The database is a stub that can be held or broken at the moment that matters.
// Run on its own (CI does: xargs -n1 bun test): env and module mocks are process-global.
import { beforeEach, expect, mock, test } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx-access.example';
process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'app-access-hint-secret';

const APP = { id: 'app_a', slug: 'shop' };
/** The app's row, as the database holds it now. */
let row: { access_mode: string; access_secret_enc: unknown };
let queries = 0;
let down = false;
/** Set: the next query reads the row, then waits here before it answers (or fails). */
let hold: Promise<void> | null = null;
/** Set: runs while each query is under way. */
let during: (() => void) | null = null;
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: async (strings: TemplateStringsArray) => {
    if (!strings.join('').includes('FROM apps')) return [];
    queries++;
    const read = { ...row }, fails = down;
    const wait = hold; hold = null;
    await wait;
    during?.();
    if (fails) throw new Error('write CONNECT_TIMEOUT');
    // public_ip null: a visitor who is let in gets 503 not-placed, and nothing is dialled.
    return [{ sbx_id: 'sbx_01TESTAAAAAAAAAAAAAAAAAAAA', public_ip: null, state: 'running', internal_ip: null, org_id: 'org_a', user_id: null,
      internal_org: false, deleted_at: null, app_port: 80, app_stopped: false, app_org_id: 'org_a', app_id: APP.id, ...read }];
  },
  db: { execute: () => Promise.resolve([]) },
}));
const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgBool: (key: string) => (key === realConfig.K.APPS_ENABLED ? true : realConfig.cfgBool(key)),
  appsEnabled: () => true,
}));
const { evictAppRoute, openSandboxProxyUpstream, proxySandboxRequest, refreshAppAccess, ROUTE_CACHE_TTL_MS, ROUTE_STALE_MAX_MS } = await import('./sandboxProxy');
const { appRouteKey, routeCache, routeReadSeq } = await import('./previewRouteCache');
const { encrypt } = await import('./secrets');

const host = `${APP.slug}.apps.sbx-access.example`;
/** 'in' past the gate, 'out' turned away by it, 'unavailable' when it could not be judged. */
async function visit(): Promise<string> {
  const r = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } }));
  const text = await r.text();
  if (r.status === 401) return 'out';
  return text.includes('route-lookup-unavailable') ? 'unavailable' : text.includes('not-placed') ? 'in' : `${r.status}`;
}
const OPEN = { access_mode: 'public', access_secret_enc: null };
const SHUT = { access_mode: 'token', access_secret_enc: encrypt(['made', 'up', 'token'].join('-')) };

beforeEach(() => { evictAppRoute(APP, 'test'); row = OPEN; down = false; hold = null; during = null; });

test('a lookup that began before the change is neither joined nor cached after it', async () => {
  let answer!: () => void;
  hold = new Promise((r) => { answer = r; });
  const before = queries;
  const early = visit();
  while (queries === before) await Bun.sleep(1);   // it has read `public` and not answered yet
  row = SHUT;
  evictAppRoute(APP, 'test');
  // Not joined: this visitor's own read sees the change while the early one still runs.
  expect(await visit()).toBe('out');
  expect(queries).toBe(before + 2);
  evictAppRoute(APP, 'test');                      // an empty cache for the early one to fill
  answer();
  expect(await early).toBe('out');                 // what it read is out of date: it read again
  // Nor is the first read cached for the next visitor.
  expect(await visit()).toBe('out');
});

test('changed while a lookup that knew the app as public still runs, and then no database: nobody is let in by what was known', async () => {
  expect(await visit()).toBe('in');
  expire();
  let answer!: () => void;
  hold = new Promise((r) => { answer = r; });
  const before = queries, running = visit();
  while (queries === before) await Bun.sleep(1);
  row = SHUT; evictAppRoute(APP, 'test'); down = true;
  answer();                                        // this read worked, and is out of date; the next one fails
  expect(await running).toBe('unavailable');
  expect(queries).toBe(before + 2);
});

test('changed each time it is read: nobody is let in by a rule that no longer was one', async () => {
  during = () => evictAppRoute(APP, 'test');
  const before = queries;
  expect(await visit()).toBe('unavailable');
  expect(queries).toBe(before + 4);
  during = null;
  expect(await visit()).toBe('in');
});

/** Age the cached route, so the next visitor's request asks the database. */
const expire = (ms = ROUTE_CACHE_TTL_MS + 1) => { routeCache.get(appRouteKey(APP.slug))!.until -= ms; };

test('with the database down, a public app keeps serving, for as long as a sandbox would', async () => {
  expect(await visit()).toBe('in');
  down = true; expire();
  const before = queries;
  expect(await visit()).toBe('in');
  expect(queries).toBe(before + 1);                // it asked, and fell back
  expire(ROUTE_STALE_MAX_MS);
  expect(await visit()).toBe('unavailable');
});

test('with the database down, a protected app answers 503, never by its last known rule', async () => {
  row = SHUT;
  expect(await visit()).toBe('out');
  down = true; expire();
  expect(await visit()).toBe('unavailable');
});

test('with the database down, an app just made private answers 503, however this process learned of it', async () => {
  const learn = {
    'changed here': () => { evictAppRoute(APP, 'test'); },
    'told by another process': () => refreshAppAccess(APP),
  };
  for (const [how, change] of Object.entries(learn)) {
    down = false; row = OPEN; evictAppRoute(APP, 'test');
    expect(await visit()).toBe('in');
    expire(); row = SHUT; down = true;
    await change();
    expect(`${how}: ${await visit()}`).toBe(`${how}: unavailable`);

    // The change lands while a read that is about to fail still runs: its public row is not used either.
    down = false; row = OPEN; evictAppRoute(APP, 'test');
    expect(await visit()).toBe('in');
    expire(); down = true;
    let fail!: () => void;
    hold = new Promise((r) => { fail = r; });
    const before = queries, running = visit();
    while (queries === before) await Bun.sleep(1);
    await change();
    fail();
    expect(`${how}, mid-read: ${await running}`).toBe(`${how}, mid-read: unavailable`);
  }
});

test('a socket judged before the change and opened after it is closed as it opens', async () => {
  const socket = (judgedSeq: number) => {
    const closed: [number, string][] = [];
    const ws: any = { data: { kind: 'sandbox-proxy', sbxId: 'sbx_x', appId: APP.id, judgedSeq, pendingFromClient: [], pendingBytes: 0, upstreamHeaders: {}, upstreamUrl: 'ws://127.0.0.1:9/', prepared: { attach() {}, close() {} } }, close: (c: number, r: string) => { closed.push([c, r]); }, send() {} };
    return { ws, closed };
  };
  const late = socket(routeReadSeq());
  expect(evictAppRoute(APP, 'test')).toBe(0);      // not open yet, so not among those closed
  const fresh = socket(routeReadSeq());
  for (const s of [late, fresh]) try { openSandboxProxyUpstream(s.ws); } catch { /* the stub has no edge leg */ }
  await Bun.sleep(5);
  expect(late.closed).toEqual([[1008, "the app's access changed"]]);
  expect(fresh.closed).toEqual([]);
  expect(evictAppRoute(APP, 'the rule changed')).toBe(1);
  expect(fresh.closed).toEqual([[1008, 'the rule changed']]);
});
