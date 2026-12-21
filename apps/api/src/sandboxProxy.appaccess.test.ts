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
/** Set: the next query reads the row, then waits here before it answers. */
let hold: Promise<void> | null = null;
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: async (strings: TemplateStringsArray) => {
    if (!strings.join('').includes('FROM apps')) return [];
    queries++;
    if (down) throw new Error('write CONNECT_TIMEOUT');
    const read = { ...row };
    const wait = hold; hold = null;
    await wait;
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
const { evictAppRoute, openSandboxProxyUpstream, proxySandboxRequest, ROUTE_CACHE_TTL_MS } = await import('./sandboxProxy');
const { routeReadSeq } = await import('./previewRouteCache');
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

beforeEach(() => { evictAppRoute(APP, 'test'); row = OPEN; down = false; hold = null; });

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
  expect(await early).toBe('in');                  // it arrived before the change
  // Not cached: what it read does not serve the next visitor.
  expect(await visit()).toBe('out');
});

test('with the database down, an app whose route has expired answers 503, never its last known access', async () => {
  expect(await visit()).toBe('in');
  down = true;
  expect(await visit()).toBe('in');                // cached for its second
  await Bun.sleep(ROUTE_CACHE_TTL_MS + 50);
  expect(await visit()).toBe('unavailable');
  row = SHUT; down = false;
  expect(await visit()).toBe('out');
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
