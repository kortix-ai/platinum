// Apps: the files that a push has to change to be deployed.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index.js';

test('watch_paths is sent on a create, and is an edit by itself, also when it is emptied', async () => {
  const sent: unknown[] = [];
  const pt = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: (async (_url: any, init?: any) => {
    sent.push([init.method, JSON.parse(init.body)]);
    return Response.json({});
  }) as typeof fetch });
  await pt.apps.create({ slug: 'a', port: 1, watch_paths: ['apps/web'] });
  await pt.apps.update('app_1', { watch_paths: [] });
  expect(sent).toEqual([['POST', { slug: 'a', port: 1, watch_paths: ['apps/web'] }], ['PATCH', { watch_paths: [] }]]);
});
