// Apps: how many VMs run one.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index.js';

test('replicas is sent on a create, and is an edit by itself', async () => {
  const sent: unknown[] = [];
  const pt = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: (async (_url: any, init?: any) => {
    sent.push([init.method, JSON.parse(init.body)]);
    return Response.json({});
  }) as typeof fetch });
  await pt.apps.create({ slug: 'a', port: 1, replicas: 2 });
  await pt.apps.update('app_1', { replicas: 3 });
  expect(sent).toEqual([['POST', { slug: 'a', port: 1, replicas: 2 }], ['PATCH', { replicas: 3 }]]);
});
