// browsers.events / browsers.allEvents: the routes and the query.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index';

test('browsers.events and browsers.allEvents read the events routes with limit, cursor and since', async () => {
  const urls: string[] = [];
  const page = { rows: [], has_more: false, next_cursor: null, retention_days: 7 };
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    expect(init?.method).toBe('GET');
    urls.push(String(url));
    return new Response(JSON.stringify(page), { status: 200 });
  }) as typeof globalThis.fetch;
  const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch });
  expect(await dn.browsers.events('brw_1')).toEqual(page);
  await dn.browsers.events('brw_1', { limit: 2, cursor: 'c1', since: new Date('2026-12-01T00:00:00Z') });
  await dn.browsers.allEvents({ since: '2026-12-01T00:00:00Z' });
  expect(urls.map((u) => { const x = new URL(u); return `${x.pathname}?${x.searchParams}`; })).toEqual([
    '/v1/browsers/brw_1/events?',
    '/v1/browsers/brw_1/events?limit=2&cursor=c1&since=2026-12-01T00%3A00%3A00.000Z',
    '/v1/browsers/events?since=2026-12-01T00%3A00%3A00Z',
  ]);
  await expect(dn.browsers.events('../x')).rejects.toThrow();
});
