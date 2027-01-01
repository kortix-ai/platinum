// A change to who may open an app holds against a lookup that was already
// running, a socket still opening, and a database that stops answering.
//
// The database is a stub that can be held or broken at the moment that matters.
// Run on its own (CI does: xargs -n1 bun test): env and module mocks are process-global.
import { beforeEach, expect, mock, test } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx-access.example';
process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'app-access-hint-secret';
/** The edge of the VM's host: it takes every WebSocket. */
const edge = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response(null, { status: 400 })), websocket: { message() {} } });
process.env.PT_EDGE_PORT = `${edge.port}`;

const APP = { id: 'app_a', slug: 'shop' };
/** The app's row, as the database holds it now. */
let row: { access_mode: string; access_secret_enc: unknown };
let queries = 0;
let down = false;
/** Set: the next query reads the row, then waits here before it answers (or fails). */
let hold: Promise<void> | null = null;
/** Set: runs while each query is under way. */
let during: (() => void) | null = null;
/** Where the VM is. Null: a visitor who is let in gets 503 not-placed, and nothing is dialled. */
let publicIp: string | null = null;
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
    return [{ sbx_id: 'sbx_01TESTAAAAAAAAAAAAAAAAAAAA', public_ip: publicIp, state: 'running', internal_ip: null, org_id: 'org_a', user_id: null,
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
const { closeSandboxProxyUpstream, evictAppRoute, openSandboxProxyUpstream, prepareSandboxProxyUpstream, proxySandboxRequest, refreshAppAccess, resolveSandboxWebSocketUpgrade, ROUTE_CACHE_TTL_MS, ROUTE_STALE_MAX_MS } = await import('./sandboxProxy');
const { appRouteChanged, appRouteKey, routeCache, routeReadSeq } = await import('./previewRouteCache');
const { APP_ACCESS_CHANGED, accessRule } = await import('./apps/access');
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
const TOKEN = ['made', 'up', 'token'].join('-');
const SHUT = { access_mode: 'token', access_secret_enc: encrypt(TOKEN) };

beforeEach(() => { evictAppRoute(APP, 'test'); row = OPEN; down = false; hold = null; during = null; publicIp = null; });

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

/** A visitor's WebSocket, as server.ts takes it: let in, then `meanwhile` happens, then it opens. `closed`: with what, if it was. */
async function visitor(meanwhile: () => unknown = () => {}, headers: Record<string, string> = {}) {
  publicIp = '127.0.0.1';
  const r = await resolveSandboxWebSocketUpgrade(new Request(`http://${host}/`, { headers: { host, upgrade: 'websocket', ...headers } }));
  if (r.kind !== 'upgrade') throw new Error(`not let in: ${r.response.status}`);
  await meanwhile();
  expect(await prepareSandboxProxyUpstream(r.data)).toMatchObject({ ok: true });
  const closed: [number, string][] = [];
  const ws: any = { data: r.data, close: (c: number, why: string) => { closed.push([c, why]); }, send: () => 1, getBufferedAmount: () => 0 };
  openSandboxProxyUpstream(ws);
  await Bun.sleep(1);
  return { closed, leave: () => closeSandboxProxyUpstream(ws, 1000) };
}

test('a socket whose app changed while it was being opened stays if the rule that let it in is the app\'s still, and only then', async () => {
  const cases: [string, () => unknown, stays: boolean][] = [
    ['nothing changed', () => {}, true],
    ['something else serves it now', () => appRouteChanged(APP), true],
    ['the news of the rule that let it in comes late', () => evictAppRoute(APP, 'test'), true],
    ['and so from another process', () => refreshAppAccess(APP), true],
    ['the rule is another now', () => { row = SHUT; evictAppRoute(APP, 'test'); }, false],
    ['and so by another process', () => { row = SHUT; return refreshAppAccess(APP); }, false],
    ['and a new release serves it as well', () => { row = SHUT; evictAppRoute(APP, 'test'); appRouteChanged(APP); }, false],
    ['and here it is only known that something changed', () => { row = SHUT; appRouteChanged(APP); }, false],
    ['the app cannot be read', () => { down = true; appRouteChanged(APP); }, false],
    ['the app changes each time it is read', () => { during = () => appRouteChanged(APP); appRouteChanged(APP); }, false],
  ];
  for (const [what, meanwhile, stays] of cases) {
    row = OPEN; down = false; during = null; evictAppRoute(APP, 'test');
    const { closed, leave } = await visitor(meanwhile);
    expect([what, closed]).toEqual([what, stays ? [] : [[1008, APP_ACCESS_CHANGED]]]);
    leave();
  }
});

test('a change closes the open sockets, but not one that the new rule let in before this process was told', async () => {
  const before = await visitor();
  row = SHUT; appRouteChanged(APP);                // the change is written, and evictAppRoute comes after it
  const after = await visitor(undefined, { 'x-pt-app-token': TOKEN });
  expect(evictAppRoute(APP, 'test', accessRule({ mode: 'token', secretEnc: SHUT.access_secret_enc }))).toBe(1);
  expect([before.closed, after.closed]).toEqual([[[1008, 'test']], []]);
  expect(evictAppRoute(APP, 'the app is gone')).toBe(1);
  expect(after.closed).toEqual([[1008, 'the app is gone']]);
});
